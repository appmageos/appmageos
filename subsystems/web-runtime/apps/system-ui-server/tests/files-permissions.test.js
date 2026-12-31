import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, stat, rm, chmod, symlink, link, unlink, mkdir, lstat } from "node:fs/promises";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";

// Gate 1 (host): the VALID behavior of FileManagerRpc.changePermissions on an owned regular file, with an exact independent stat.
// Malformed and special bit modes are deliberately NOT exercised here: they are reported as a separate production finding.
async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-files-permissions-"));
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home } });
  return { home, rpc, cleanup: () => rm(home, { recursive: true, force: true }) };
}
const modeOf = async file => (await stat(file)).mode & 0o7777;

test("changePermissions sets the exact octal mode of an owned regular file and the independent stat agrees", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const file = path.join(home, "owned.txt");
    await writeFile(file, "content");
    await chmod(file, 0o644);
    for (const mode of ["600", "640", "0644", "755", "444"]) {
      assert.deepEqual(await rpc.changePermissions({ filePath: file, mode }), { success: true, mode: parseInt(mode, 8).toString(8).padStart(3, "0") });
      assert.equal(await modeOf(file), parseInt(mode, 8), `mode ${mode}`);
    }
    // restore exactly, the way the installed gate does, and the file content is untouched
    await rpc.changePermissions({ filePath: file, mode: "644" });
    assert.equal(await modeOf(file), 0o644);
  } finally { await cleanup(); }
});

test("changePermissions refuses a missing path and changes nothing; a directory is a valid target for its own mode", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    await assert.rejects(rpc.changePermissions({ filePath: path.join(home, "missing.txt"), mode: "600" }), /does not exist/u);
    const folder = path.join(home, "folder");
    await (await import("node:fs/promises")).mkdir(folder, { mode: 0o755 });
    await rpc.changePermissions({ filePath: folder, mode: "700" });
    assert.equal(await modeOf(folder), 0o700);
    // the file manager is the session user's own authority: resolvePathSecurely resolves, it does not confine to the home folder
    assert.equal(rpc.resolvePathSecurely({ home }, "~/x"), path.join(home, "x"));
  } finally { await cleanup(); }
});

// ---- Strict ordinary modes, no special bits, no symlink following, same inode ------------------------------------------------
const rejectsWith = (promise, code, label) => assert.rejects(promise, error => error.code === code, label);

test("malformed modes are INVALID_MODE and change nothing", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const file = path.join(home, "a.txt");
    await writeFile(file, "x");
    await chmod(file, 0o644);
    for (const mode of ["644abc", "0o600", "1e3", "", "9", "rw-r--r--", " 600", "600\n", "-1", "64", "00644", "0x1a4"]) {
      await rejectsWith(rpc.changePermissions({ filePath: file, mode }), "INVALID_MODE", JSON.stringify(mode));
      assert.equal(await modeOf(file), 0o644, `${JSON.stringify(mode)} changed the file`);
    }
    // the ordinary shapes still work
    for (const mode of ["600", "0600"]) { await rpc.changePermissions({ filePath: file, mode }); assert.equal(await modeOf(file), 0o600); }
  } finally { await cleanup(); }
});

test("setuid, setgid and sticky are refused SPECIAL_BITS_NOT_SUPPORTED and change nothing", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const file = path.join(home, "a.txt");
    await writeFile(file, "x");
    await chmod(file, 0o644);
    for (const mode of ["4755", "2755", "1755", "7777", "1644", "6444"]) {
      await rejectsWith(rpc.changePermissions({ filePath: file, mode }), "SPECIAL_BITS_NOT_SUPPORTED", mode);
      assert.equal(await modeOf(file), 0o644);
    }
  } finally { await cleanup(); }
});

test("a symlink leaf is refused SYMLINK_NOT_SUPPORTED and its target is untouched; special entries are refused", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const target = path.join(home, "target.txt");
    await writeFile(target, "t");
    await chmod(target, 0o644);
    const linkPath = path.join(home, "link");
    await symlink(target, linkPath);
    await rejectsWith(rpc.changePermissions({ filePath: linkPath, mode: "600" }), "SYMLINK_NOT_SUPPORTED", "symlink");
    assert.equal(await modeOf(target), 0o644, "the target was not changed");
    const dangling = path.join(home, "dangling");
    await symlink(path.join(home, "nowhere"), dangling);
    await rejectsWith(rpc.changePermissions({ filePath: dangling, mode: "600" }), "SYMLINK_NOT_SUPPORTED", "dangling symlink");
  } finally { await cleanup(); }
});

test("a leaf replaced by a symlink between the open and the change cannot redirect the change: it lands on the inode that was opened", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const victim = path.join(home, "victim.txt");
    await writeFile(victim, "victim");
    await chmod(victim, 0o644);
    const file = path.join(home, "swap.txt");
    await writeFile(file, "original");
    await chmod(file, 0o644);
    const keep = path.join(home, "swap-keep");   // a second name for the SAME inode, so the opened inode stays observable
    await link(file, keep);
    rpc.permissionBeforeChange = async resolved => { await unlink(resolved); await symlink(victim, resolved); };
    await rpc.changePermissions({ filePath: file, mode: "600" });
    assert.equal(await modeOf(victim), 0o644, "the replacement's target was not changed");
    assert.equal(await modeOf(keep), 0o600, "the opened inode received the mode");
    assert.equal((await lstat(file)).isSymbolicLink(), true, "the leaf really was replaced during the call");
  } finally { await cleanup(); }
});

test("a folder takes an ordinary mode and a fifo is refused NOT_A_REGULAR_ENTRY", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const folder = path.join(home, "folder");
    await mkdir(folder, { mode: 0o755 });
    await rpc.changePermissions({ filePath: folder, mode: "750" });
    assert.equal(await modeOf(folder), 0o750);
    const fifo = path.join(home, "fifo");
    const { execFileSync } = await import("node:child_process");
    execFileSync("mkfifo", [fifo]);
    await rejectsWith(rpc.changePermissions({ filePath: fifo, mode: "600" }), "NOT_A_REGULAR_ENTRY", "fifo");
  } finally { await cleanup(); }
});

test("the properties panel's octal field takes exactly three digits and sends what it shows", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../../files/src/client/components/FilePropertiesPanel.js", import.meta.url)), "utf8");
  assert.ok(/\/\^\[0-7\]\{3\}\$\/\.test\(val\)/u.test(source), "the field validates exactly three octal digits");
  assert.ok(!/\[0-7\]\{3,4\}/u.test(source), "no three or four digit pattern remains");
  assert.ok(/octalInput\.maxLength = 3/u.test(source), "and cannot be typed longer");
});

test("an inode that already has setuid, setgid or sticky is refused and keeps every bit", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const setuid = path.join(home, "setuid.bin");
    await writeFile(setuid, "x");
    await chmod(setuid, 0o4755);
    await rejectsWith(rpc.changePermissions({ filePath: setuid, mode: "644" }), "SPECIAL_BITS_NOT_SUPPORTED", "setuid file");
    assert.equal(await modeOf(setuid), 0o4755, "the setuid bit and the mode are untouched");
    const sticky = path.join(home, "sticky");
    await mkdir(sticky);
    await chmod(sticky, 0o1777);
    await rejectsWith(rpc.changePermissions({ filePath: sticky, mode: "755" }), "SPECIAL_BITS_NOT_SUPPORTED", "sticky folder");
    assert.equal(await modeOf(sticky), 0o1777);
  } finally { await cleanup(); }
});

// ---- the real panel code on a small DOM stand in: behavior, not source text ------------------------------------------------------------
class FakeNode {
  constructor(tag, className = "", text = "") { this.tag = tag; this.className = className; this.textContent = text; this.children = []; this.listeners = {}; this.style = {}; this.dataset = {}; }
  setAttribute(name, value) { (this.attributes ||= {})[name] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
  fire(name) { for (const handler of this.listeners[name] || []) handler({ target: this, stopPropagation() {} }); }
  walk(visit) { visit(this); for (const child of this.children) child.walk?.(visit); }
}
async function renderPanel(mode) {
  const { FilePropertiesPanel, permissionPanelState } = await import("../../files/src/client/components/FilePropertiesPanel.js");
  const calls = [];
  const panel = Object.create(FilePropertiesPanel.prototype);
  Object.assign(panel, {
    container: new FakeNode("div"), t: text => text, el: (tag, className, text) => new FakeNode(tag, className, text),
    app: { browser: { getFileTypeDesc: () => "Text", formatBytes: value => `${value}`, formatDate: value => `${value}`, }, refreshWorkspace() {} },
    rpc: async (method, params) => { calls.push([method, params]); return method.includes("getAssociations") ? { apps: [], defaultAppId: null } : { success: true }; },
    alertDialog: async () => {}
  });
  await panel.showProperties({ path: "/h/f.txt", name: "f.txt", isDir: false, isSymlink: false, size: 1, mtime: 0, mode });
  const nodes = [];
  panel.container.walk(node => nodes.push(node));
  return { panel, nodes, calls, permissionPanelState };
}

test("the panel shows an ordinary entry editable and an entry with special bits read only with its real four digit mode", async () => {
  const normal = await renderPanel(0o100644);
  const checks = normal.nodes.filter(node => /ofm-perm-check/u.test(node.className));
  const octal = normal.nodes.find(node => /ofm-prop-octal/u.test(node.className));
  assert.equal(checks.length, 9);
  assert.equal(checks[0].attributes["aria-label"], "Owner: Read", "each box says whose right it is");
  assert.ok(checks.every(node => node.disabled !== true) && octal.disabled !== true && octal.value === "644");
  // an invalid or four digit entry is reset and nothing is sent
  octal.value = "4755"; octal.fire("change");
  assert.equal(octal.value, "644", "the field is reset to what the checkboxes show");
  assert.equal(normal.calls.filter(call => call[0] === "FileManagerRpc.changePermissions").length, 0, "nothing was sent");
  octal.value = "600"; octal.fire("change");
  assert.deepEqual(normal.calls.find(call => call[0] === "FileManagerRpc.changePermissions"), ["FileManagerRpc.changePermissions", { filePath: "/h/f.txt", mode: "600" }]);

  const special = await renderPanel(0o104755);
  const specialChecks = special.nodes.filter(node => /ofm-perm-check/u.test(node.className));
  const specialOctal = special.nodes.find(node => /ofm-prop-octal/u.test(node.className));
  assert.ok(specialChecks.every(node => node.disabled === true), "every checkbox is disabled");
  assert.equal(specialOctal.disabled, true);
  assert.equal(specialOctal.value, "4755", "the real mode is shown, not a masked one");
  assert.ok(special.nodes.some(node => /read only/u.test(node.textContent || "")), "and the reason is stated");
  assert.equal(special.calls.filter(call => call[0] === "FileManagerRpc.changePermissions").length, 0);
});

test("an owned chmod 000, write only or unsearchable entry is still recoverable by its owner (real non-root user)", async () => {
  const { home, rpc, cleanup } = await fixture();
  try {
    const root = process.getuid?.() === 0;
    const none = path.join(home, "none.txt");
    await writeFile(none, "x");
    await chmod(none, 0o000);
    if (!root) {
      // the precondition that made an O_RDONLY open a regression: the owner cannot even open it for reading
      await assert.rejects(fs.promises.open(none, "r"), error => error.code === "EACCES");
    }
    assert.deepEqual(await rpc.changePermissions({ filePath: none, mode: "600" }), { success: true, mode: "600" });
    assert.equal(await modeOf(none), 0o600);
    const writeOnly = path.join(home, "wo.txt");
    await writeFile(writeOnly, "w");
    await chmod(writeOnly, 0o200);
    await rpc.changePermissions({ filePath: writeOnly, mode: "644" });
    assert.equal(await modeOf(writeOnly), 0o644);
    const closed = path.join(home, "closed");
    await mkdir(closed);
    await chmod(closed, 0o000);
    await rpc.changePermissions({ filePath: closed, mode: "755" });
    assert.equal(await modeOf(closed), 0o755);
  } finally { await cleanup(); }
});
