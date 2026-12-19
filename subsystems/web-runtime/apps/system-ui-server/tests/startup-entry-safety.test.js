import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink, unlink, chmod, access } from "node:fs/promises";
import { writeAtomic } from "../../user-session-server/src/runtime-kit/index.js";
const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function method(name, inputDeclaration) {
  const start = source.indexOf(`  async ${name}(`);
  assert.ok(start >= 0);
  const opening = source.indexOf(" {\n", start) + 3;
  const closing = source.indexOf("\n  }", opening);
  return new AsyncFunction("path", "writeFile", "unlink", "chmod", "fileExistsSafe", "writeAtomic", "access", "input", `${inputDeclaration}\n${source.slice(opening, closing)}`);
}
const query = method("isAppAutostart", "const { appId } = input;");
const toggle = method("toggleAppAutostart", "const { appId, enable } = input;");
const remove = method("removeStartupApp", "const { id } = input;");
const exists = async value => { try { await access(value); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } };
const invoke = (fn, owner, input) => fn.call(owner, path, writeFile, unlink, chmod, exists, writeAtomic, access, input);

test("actual startup methods reject unsafe IDs before accessing a directory", async () => {
  let accessed = 0;
  const owner = { _getAutostartDir: async () => { accessed++; return "/owned"; } };
  for (const id of ["../owned", "/tmp/owned", "a/b", "a\\b", "a\0b", "a\nb", "a'quoted", "", "a".repeat(257)]) {
    await assert.rejects(invoke(query, owner, { appId: id }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(invoke(toggle, owner, { appId: id, enable: false }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(invoke(remove, owner, { id: `${id}.desktop` }), { code: "INVALID_COMMAND_INPUT" });
  }
  assert.equal(accessed, 0);
});

test("production startup enable publishes atomically without writing through a leaf symlink", async () => {
  const directory = await mkdtemp("/tmp/appmage-startup-host-");
  const entry = path.join(directory, "org.appmage.Calculator.desktop"), other = path.join(directory, "unrelated.txt");
  const owner = { _getAutostartDir: async () => directory, appServer: { getService: async () => ({
    getApps: async () => [{ id: "org.appmage.Calculator", name: "Calculator", route: "/calculator" }],
    resolveAppRoute: () => "http://localhost/calculator", buildUserCommand: command => command
  }) } };
  try {
    await writeFile(other, "original"); await symlink(other, entry);
    assert.equal((await invoke(toggle, owner, { appId: "org.appmage.Calculator", enable: true })).success, true);
    assert.equal(await readFile(other, "utf8"), "original");
    assert.match(await readFile(entry, "utf8"), /Name=Calculator\n/u);
    assert.equal(await invoke(query, owner, { appId: "org.appmage.Calculator" }), true);
    await invoke(toggle, owner, { appId: "org.appmage.Calculator", enable: false });
    assert.equal(await invoke(query, owner, { appId: "org.appmage.Calculator" }), false);
    assert.equal(await readFile(other, "utf8"), "original");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
