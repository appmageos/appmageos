// Installed live qualification for Files. Invoked by just test-files-live, never inline JS.
// Safe by construction: every file and folder lives in one uniquely named "appmage-contract-files-<run id>" folder inside the
// session user's home that this script creates and deletes by exact path. The only items it ever trashes, restores or deletes are
// fixtures inside that folder; no existing user file is touched, no default is changed (view, sort, hidden files, panels and the
// original tab/folder are restored), nothing is mounted, opened in another app or sent anywhere.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { link, mkdtemp, writeFile, rm, readdir, readFile, lstat, stat, chmod } from "node:fs/promises";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { cacheFolderFor, inspectFixtureCache, removeFixtureCache } from "./files-virtual-cache-lib.mjs";
const exec = promisify(execFile);
const uid = process.argv[2];
// optional selector: `virtual` runs only the virtual archive phases (browse, read, cache, HTTP range, Open With) instead of the whole suite
const onlyVirtual = process.argv[3] === "virtual";
// `slice` runs only the permissions and preview dependency phases (plus their cleanup), never the accepted loops
const onlySlice = process.argv[3] === "slice";
if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
async function cli(args) {
  try {
    const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (cause) {
    let result;
    try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
    error.code = step?.code || result?.code;
    throw error;
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const filesWindows = async () => (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Files");
const openBefore = (await filesWindows()).length;
/** Files ends closed when it was closed before; a window that was already open stays. */
const closeOwnWindow = async () => { if (!openBefore) for (const item of await filesWindows()) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" }); };
let ranThrough = false;
await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files" });
let target;
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  try { target = await cli(["ui", "resolve", "--app-id", "org.appmage.Files", "--command", "app.state.read"]); break; }
  catch (error) { if (!/TARGET_NOT_READY|TARGET_NOT_FOUND|not ready|No matching|No connected UI target|readiness is/i.test(error.stderr || error.message)) throw error; }
  await new Promise(resolve => setTimeout(resolve, 100));
}
assert.ok(target, "Files must become operationally ready");
target = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, target[key]]));
const outcomes = [];
const readIds = new Set();   // state ids this run read through app.state.read
const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-files-human-"));
// a failed run must not leave its batch files behind: removed synchronously on any exit, the exact directory this run created
process.on("exit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort, the directory is this run's own */ } });
async function human(name, steps) {
  const file = path.join(scratch, `${name}.json`);
  await writeFile(file, JSON.stringify({ steps }));
  const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
  assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.results)}`);
  assert.equal(result.generation ?? target.generation, target.generation, "human batch generation must stay pinned");
  assert.ok(result.results.every(step => step.ok === true));
  outcomes.push({ id: `human:${name}`, steps: result.results.length });
  return result.results.map(step => step.value);
}
async function searchDone(searchId) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const current = await read("files.search.state");
    assert.equal(current.searchId, searchId, "must remain the exact owned search");
    if (current.phase !== "running") {
      const owner = await command("files.search.inspect", { searchId });
      assert.equal(owner.phase, current.phase, "streamed phase must agree with backend record");
      assert.equal(owner.count, current.count, "streamed count must agree with backend record");
      assert.equal(owner.truncated, false, "owned fixture search is exhaustive");
      return current;
    }
    assert.ok(Date.now() < deadline, "owned search must reach terminal status");
    await new Promise(resolve => setTimeout(resolve, 75));
  }
}
async function command(id, value = {}) {
  let response;
  try { response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]); }
  catch (error) { error.message = `${id}: ${error.message}`; throw error; }
  const result = semanticResult(response, target, id);
  outcomes.push({ id, verified: result.verification });
  return result.data;
}
async function rejects(id, value, codes) {
  try { await command(id, value); } catch (error) { assert.match(`${error.code} ${error.message}`, codes, `${id} rejection`); return; }
  assert.fail(`${id} should have been rejected`);
}
const read = async (id, input = {}) => { readIds.add(id); return (await command("app.state.read", { id, input })).value; };
const state = () => read("files.state");
const home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
assert.ok(home?.startsWith("/"), "home must resolve");
const folder = `${home}/appmage-contract-files-${Date.now().toString(36)}`;
const inside = name => `${folder}/${name}`;
const names = async directory => (await rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true })).files.map(item => item.name).sort();
const sha = async path => (await rpc("FileManagerRpc.getFileDigest", { filePath: path })).sha256;
for (let attempt = 0; attempt < 40 && !(await state()).ready; attempt++) await new Promise(resolve => setTimeout(resolve, 250));
const initial = await state();
const initialSearch = await read("files.search.state");
assert.equal(initialSearch.phase, "idle", "do not interrupt a user's existing search");
assert.equal(initial.ready, true, "Files must finish its first load");
assert.ok(!JSON.stringify(initial).includes("appmage-contract-files"), "state lists no file names");
const extraTabs = [];
const virtualDerivedCaches = [];   // exact derived cache identities of the virtual fixtures, cleaned up even after a failure
// The permissions and preview dependency slice (TASK-491/493), callable on its own through the `slice` selector or as part of the whole suite.
async function permissionsAndPreviewPhases() {
  // ---- properties panel permissions (TASK-491): the mounted checkbox and octal controls on an owned regular file, each effect checked by an
  // independent guest-local stat, and the exact original mode restored. Only well formed three digit modes are ever sent. ----
  {
    const permFile = inside("perm.txt");
    await rpc("FileManagerRpc.writeFile", { filePath: permFile, content: "permission fixture\n" });
    await chmod(permFile, 0o644);   // set by the guest itself, so the starting mode does not depend on the code under test
    const originalMode = (await stat(permFile)).mode & 0o7777;
    assert.equal(originalMode, 0o644);
    const modeNow = async () => (await stat(permFile)).mode & 0o7777;
    const evalPanel = async (name, body) => {
      const file = path.join(scratch, `${name}.js`);
      await writeFile(file, body);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    };
    const waitMode = async (expected, label) => {
      for (const until = Date.now() + 6000; Date.now() < until;) {
        if ((await modeNow()) === expected) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal((await modeNow()).toString(8), expected.toString(8), `${label}: the independent stat must show the mode the control applied`);
    };
    try {
      await command("files.refresh");
      await command("files.panels.set", { preview: true, rightTab: "properties" });
      await command("files.selection.set", { paths: [permFile] });
      for (const until = Date.now() + 8000; Date.now() < until;) {
        if ((await evalPanel("perm-count", "return document.querySelectorAll('.ofm-perm-grid .ofm-perm-check').length;")) === 9) break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      assert.equal(await evalPanel("perm-count-final", "return document.querySelectorAll('.ofm-perm-grid .ofm-perm-check').length;"), 9, "the mounted Permissions grid shows nine controls for the selected owned file");
      assert.equal(await evalPanel("perm-octal-read", "return document.querySelector('.ofm-prop-octal')?.value ?? null;"), "644", "the panel shows the real mode");
      // a real checkbox: Others write (the eighth of the nine), 0644 becomes 0646
      assert.deepEqual(await evalPanel("perm-click", "const checks = [...document.querySelectorAll('.ofm-perm-grid .ofm-perm-check')]; checks[7].click(); return { checked: checks[7].checked };"), { checked: true });
      await waitMode(0o646, "Others write checkbox");
      // the octal field: a change event with a well formed three digit value
      await waitMode(0o646, "settled before the octal edit");
      await evalPanel("perm-octal-600", "const input = document.querySelector('.ofm-prop-octal'); input.value = '600'; input.dispatchEvent(new Event('change', { bubbles: true })); return input.value;");
      await waitMode(0o600, "octal field 600");
      // strict validation and no symlink following (TASK-493), each refusal typed and the independent stat unchanged
      const refused = async (mode, code, label) => {
        try { await rpc("FileManagerRpc.changePermissions", { filePath: permFile, mode }); } catch (error) { assert.match(`${error.code} ${error.message}`, code, label); assert.equal(await modeNow(), 0o600, `${label}: the mode did not change`); return; }
        assert.fail(`${label}: should have been refused`);
      };
      await refused("644abc", /INVALID_MODE|must be three octal digits/u, "trailing garbage");
      await refused("0o600", /INVALID_MODE|must be three octal digits/u, "prefixed notation");
      await refused("4755", /SPECIAL_BITS_NOT_SUPPORTED|not supported/u, "setuid refusal");
      const permLink = inside("perm-link");
      await rpc("FileManagerRpc.createSymlink", { targetPath: permFile, linkPath: permLink }).catch(async () => { const { symlink } = await import("node:fs/promises"); await symlink(permFile, permLink); });
      try { await rpc("FileManagerRpc.changePermissions", { filePath: permLink, mode: "644" }); assert.fail("a symlink leaf must be refused"); } catch (error) { assert.match(`${error.code} ${error.message}`, /SYMLINK_NOT_SUPPORTED|symbolic link/u); }
      assert.equal(await modeNow(), 0o600, "the symlink's target was not changed");
      await rm(permLink, { force: true });
      // an owner can still recover an unreadable entry: a file created by the session user, set to mode 000 by the guest (root), is
      // changed by the session's own non-root RPC, which could not even open it for reading
      const zeroFile = inside("perm-zero.txt");
      await rpc("FileManagerRpc.writeFile", { filePath: zeroFile, content: "unreadable fixture\n" });
      await chmod(zeroFile, 0o000);
      assert.equal((await stat(zeroFile)).mode & 0o7777, 0o000);
      const recovered = await rpc("FileManagerRpc.changePermissions", { filePath: zeroFile, mode: "600" });
      assert.deepEqual(recovered, { success: true, mode: "600" });
      assert.equal((await stat(zeroFile)).mode & 0o7777, 0o600, "the independent stat shows the recovered mode");
      await rpc("FileManagerRpc.deletePaths", { paths: [zeroFile], recursive: false }).catch(async () => { await rm(zeroFile, { force: true }); });
      await evalPanel("perm-octal-restore", "const input = document.querySelector('.ofm-prop-octal'); input.value = '644'; input.dispatchEvent(new Event('change', { bubbles: true })); return input.value;");
      await waitMode(0o644, "octal field restore");
    } finally {
      // whatever happened, the fixture ends at its original mode before it is deleted with the folder
      if ((await modeNow().catch(() => originalMode)) !== originalMode) await chmod(permFile, originalMode).catch(() => {});
    }
    assert.equal(await modeNow(), originalMode, "the exact original mode is restored");
    assert.equal((await readFile(permFile, "utf8")), "permission fixture\n", "content untouched");
    await command("files.selection.set", { paths: [] });
    await command("files.entry.delete", { paths: [permFile] });
    await command("files.refresh");
    outcomes.push({ id: "properties-permissions-mounted-control", checkbox: "0644 -> 0646", octal: "0646 -> 0600 -> 0644", independentStat: true, restored: "0644" });
  }
  // ---- file preview (TASK-491): an owned text fixture and an owned 1x1 PNG, rendered by the real preview panel, read only ----
  {
    const marker = `preview-marker-${Date.now().toString(36)}`;
    const textFile = inside("preview.txt"), imageFile = inside("preview.png");
    await rpc("FileManagerRpc.writeFile", { filePath: textFile, content: `${marker}\nsecond line\n` });
    await writeFile(imageFile, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    const evalPanel = async (name, body) => {
      const file = path.join(scratch, `${name}.js`);
      await writeFile(file, body);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      return result?.results ? result.results[0]?.value : result;
    };
    await command("files.refresh");
    await command("files.panels.set", { preview: true, rightTab: "preview" });
    await command("files.selection.set", { paths: [textFile] });
    let text = null;
    for (const until = Date.now() + 10000; Date.now() < until && !(text || "").includes(marker);) {
      text = await evalPanel("preview-text", "return document.querySelector('.ofm-preview-text')?.textContent ?? null;");
      if (!(text || "").includes(marker)) await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok((text || "").includes(marker), "the preview panel renders the owned text fixture's content");
    await command("files.selection.set", { paths: [imageFile] });
    let image = null;
    for (const until = Date.now() + 10000; Date.now() < until && !(image && image.complete && image.width >= 1);) {
      image = await evalPanel("preview-image", "const img = document.querySelector('.ofm-preview-image-wrap img'); return img ? { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight, src: img.getAttribute('src') } : null;");
      if (!(image && image.complete && image.width >= 1)) await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(image && image.complete && image.width === 1 && image.height === 1, `the preview panel renders the owned PNG (${JSON.stringify(image)})`);
    assert.ok(String(image.src).includes("preview.png") || String(image.src).includes(encodeURIComponent("preview.png")), "and from its own stream route");
    await command("files.selection.set", { paths: [] });
    await command("files.entry.delete", { paths: [textFile, imageFile] });
    await command("files.refresh");
    outcomes.push({ id: "file-preview-rendering", text: "marker rendered", image: "1x1 png decoded" });
  }
}
let folderCreated = false;
try {
  await command("files.navigate", { path: home });
  await command("files.entry.create", { kind: "folder", name: folder.split("/").pop(), parentPath: home });
  folderCreated = true;
  assert.ok((await names(home)).includes(folder.split("/").pop()), "owning RPC agrees the fixture folder exists");
  await command("files.navigate", { path: folder });
  if (onlySlice) await permissionsAndPreviewPhases();
  if (!onlyVirtual && !onlySlice) {
  await command("files.entry.create", { kind: "file", name: "draft.txt" });
  await rejects("files.entry.create", { kind: "file", name: "draft.txt" }, /CONTROL_NOT_ACTIONABLE/u);
  await rejects("files.entry.create", { kind: "file", name: "../escape.txt" }, /INVALID_COMMAND_INPUT/u);
  const content = Buffer.from("synthetic contract content\n");
  await rpc("FileManagerRpc.writeFile", { filePath: inside("draft.txt"), content: content.toString("utf8") });
  const searchStarted = await command("files.search.start", { query: "draft*", mode: "name", recursive: false, extension: "txt" });
  assert.equal((await searchDone(searchStarted.searchId)).phase, "completed");
  const foundNames = await command("files.search.inspect", { searchId: searchStarted.searchId, limit: 10 });
  assert.equal(foundNames.count, 1);
  assert.equal(foundNames.rows[0].path, inside("draft.txt"));
  assert.equal(foundNames.rows[0].isDir, false);
  await command("files.search.clear");
  assert.equal((await read("files.search.state")).phase, "idle");
  const contentSearch = await command("files.search.start", { query: "synthetic contract", mode: "content", recursive: false });
  assert.equal((await searchDone(contentSearch.searchId)).phase, "completed");
  const privatePage = await read("files.search.results", { searchId: contentSearch.searchId, limit: 1 });
  assert.ok(!Object.hasOwn(privatePage.rows[0], "content"), "content requires opt-in");
  const snippets = await command("files.search.inspect", { searchId: contentSearch.searchId, limit: 1, includeContent: true });
  assert.equal(snippets.rows[0].line, 1);
  assert.equal(snippets.rows[0].content, content.toString("utf8").trim());
  await command("files.search.clear");
  const bracket = await command("files.search.start", { query: "[", mode: "content", recursive: false });
  assert.equal((await searchDone(bracket.searchId)).phase, "completed", "what was typed is text, not a pattern");
  assert.equal((await command("files.search.inspect", { searchId: bracket.searchId, limit: 1 })).count, 0);
  await command("files.search.clear");
  await rejects("files.search.cancel", { searchId: "search-foreign" }, /TARGET_NOT_FOUND/u);
  // Inspect the mounted input first; real input/change events call the shared Feature.
  await human("search-inspect", [{ action: "inspect", selector: ".ofm-search-input" }]);
  await human("search-type", [{ action: "type", selector: ".ofm-search-input", value: "text:synthetic contract" }]);
  let humanSearch;
  const humanDeadline = Date.now() + 5000;
  while (!(humanSearch = await read("files.search.state")).searchId) {
    assert.ok(Date.now() < humanDeadline, "input must admit a real search");
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.equal((await searchDone(humanSearch.searchId)).phase, "completed");
  const humanResults = await command("files.search.inspect", { searchId: humanSearch.searchId, limit: 10 });
  assert.equal(humanResults.count, 1, `actual typed directive must find the fixture: ${JSON.stringify(humanResults)}`);
  assert.equal(humanResults.rows[0].path, inside("draft.txt"));
  await human("search-clear-click", [{ action: "inspect", selector: ".ofm-search-clear" }, { action: "click", selector: ".ofm-search-clear" }]);
  const clearDeadline = Date.now() + 5000;
  while ((await read("files.search.state")).phase !== "idle" || (await state()).load.phase !== "ready") {
    assert.ok(Date.now() < clearDeadline, "human clear must restore a ready folder");
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  // ---- human filter interactions (search options menu): the real funnel button, the File Content radio and the subfolders checkbox
  // each restart the shared search with the new mode or recursion; asserted against the exact backend record, then restored ----
  {
    await command("files.entry.create", { kind: "folder", name: "nested-search" });
    await rpc("FileManagerRpc.writeFile", { filePath: inside("nested-search/nested.txt"), content: "synthetic contract nested content\n" });
    const baseline = await read("files.search.state");
    const originalRecursive = baseline.recursive !== false;
    const originalMode = baseline.mode === "content" ? "content" : "name";
    const settled = async (mode, recursive, label) => {
      const until = Date.now() + 20000;
      for (;;) {
        const current = await read("files.search.state");
        if (current.searchId && current.mode === mode && current.recursive === recursive && ["completed", "failed", "cancelled"].includes(current.phase)) return current;
        assert.ok(Date.now() < until, `${label}: the shared search never reached mode ${mode} recursive ${recursive} (${JSON.stringify(current)})`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    };
    await human("filter-open-click", [{ action: "click", selector: ".ofm-search-filter-btn" }, { action: "inspect", selector: ".ofm-search-filter-menu" }]);
    // the mode is sticky: an earlier typed text: directive leaves File Content selected, so File Name is chosen explicitly first
    await human("filter-name-radio-first", [{ action: "click", selector: '.ofm-search-filter-menu input[value="name"]' }]);
    // a plain query in File Name mode matches no file NAME; the same query in File Content mode matches the fixture contents
    await human("filter-query", [{ action: "type", selector: ".ofm-search-input", value: "synthetic contract" }]);
    let current = await settled("name", originalRecursive, "name mode");
    const nameCount = (await command("files.search.inspect", { searchId: current.searchId, limit: 10 })).count;
    assert.equal(nameCount, 0, "no file name contains the content phrase");
    await human("filter-content-radio", [{ action: "click", selector: '.ofm-search-filter-menu input[value="content"]' }]);
    current = await settled("content", originalRecursive, "content radio");
    const contentCount = (await command("files.search.inspect", { searchId: current.searchId, limit: 10 })).count;
    const expected = originalRecursive ? 2 : 1;   // draft.txt (and nested-search/nested.txt only when recursive)
    assert.equal(contentCount, expected, `content mode count with recursive ${originalRecursive}`);
    await human("filter-recursive-checkbox", [{ action: "click", selector: '.ofm-search-filter-menu input[type="checkbox"]' }]);
    current = await settled("content", !originalRecursive, "recursive checkbox");
    const flippedCount = (await command("files.search.inspect", { searchId: current.searchId, limit: 10 })).count;
    assert.equal(flippedCount, originalRecursive ? 1 : 2, "flipping the subfolders checkbox changes what the exact backend record found");
    // restore the person's mode and recursion, then clear
    await human("filter-recursive-restore", [{ action: "click", selector: '.ofm-search-filter-menu input[type="checkbox"]' }]);
    await settled("content", originalRecursive, "recursive restored");
    await human("filter-name-radio", [{ action: "click", selector: '.ofm-search-filter-menu input[value="name"]' }]);
    await settled("name", originalRecursive, "name radio");
    await human("filter-clear-click", [{ action: "click", selector: ".ofm-search-clear" }]);
    const restoreDeadline = Date.now() + 5000;
    while ((await read("files.search.state")).phase !== "idle" || (await state()).load.phase !== "ready") {
      assert.ok(Date.now() < restoreDeadline, "clear must restore a ready folder after the filter interactions");
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    // put the sticky mode back exactly as it was found (the query is empty, so choosing a mode only updates the radio)
    if (originalMode === "content") await human("filter-content-radio-restore", [{ action: "click", selector: '.ofm-search-filter-menu input[value="content"]' }]);
    await human("filter-menu-close", [{ action: "click", selector: ".ofm-search-filter-btn" }]);
    const finalSearch = await read("files.search.state");
    assert.deepEqual([finalSearch.mode, finalSearch.recursive], [originalMode, originalRecursive], "the search options are exactly as they were");
    // the nested fixture is removed so the later exact folder listing assertions are unchanged
    await command("files.entry.delete", { paths: [inside("nested-search")] });
    await command("files.refresh");
    outcomes.push({ id: "human-filter-interactions", nameCount, contentCount, flippedCount, restored: true });
  }
  // ---- positive running-search cancellation (TASK-489) against the REAL native search: one 32 MiB file of the letters a and b under
  // 4000 names (hard links, so it needs the space once) keeps the real ripgrep busy for seconds with a text that is not in it; the run
  // FAILS (never counts as a positive) unless the search is observed running AND an owned rg child is observed before the cancel, and
  // the cancelled terminal state and the disappearance of that exact child are both observed after it. No signals are sent from here. ----
  {
    const slowFolder = inside("slow-search");
    const SLOW_QUERY = "ab".repeat(40);
    const SLOW_BYTES = 32 * 1024 * 1024;
    const SLOW_NAMES = 4000;
    await command("files.entry.create", { kind: "folder", name: "slow-search" });
    // Too much for a command line argument, so the guest-local script writes the file and gives it to the session user,
    // exactly like a file the person's own Files would have created
    const gid = (await exec("id", ["-g", uid])).stdout.trim();
    const letters = Buffer.alloc(SLOW_BYTES + 1);
    let seed = 1;
    for (let i = 0; i < SLOW_BYTES; i++) { seed = (seed * 48271) % 2147483647; letters[i] = i % 80 === 79 ? 10 : seed & 64 ? 97 : 98; }
    letters[SLOW_BYTES] = 10;
    await writeFile(`${slowFolder}/slow.txt`, letters, { mode: 0o600 });
    await exec("chown", [`${uid}:${gid}`, `${slowFolder}/slow.txt`]);
    assert.equal((await lstat(`${slowFolder}/slow.txt`)).size, SLOW_BYTES + 1, "the bounded fixture has exactly the size it was given");
    for (let i = 1; i < SLOW_NAMES; i++) await link(`${slowFolder}/slow.txt`, `${slowFolder}/slow-${i}.txt`);
    const rgChildren = async () => {
      const { stdout } = await exec("ps", ["-eo", "pid=,args="], { maxBuffer: 4 * 1024 * 1024 });
      return stdout.split("\n").map(line => line.match(/^\s*(\d+)\s+(?:\S*\/)?rg\s(.*)$/u)).filter(match => match && match[2].includes(SLOW_QUERY)).map(match => Number(match[1]));
    };
    // the identity of a RUNNING child: numeric start time, the session user's real uid, a non zombie state and positive resident memory;
    // a missing /proc read, a zombie or a foreign uid is never accepted as proof that a child is searching
    const identity = async pid => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
      const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => null);
      if (!stat || !status) return null;
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const realUid = (status.match(/^Uid:\s+(\d+)/mu) || [])[1];
      const rssKiB = Number((status.match(/^VmRSS:\s+(\d+)/mu) || [])[1] || 0);
      return { pid, state: fields[0], startTicks: fields[19], realUid, rssKiB,
        running: /^\d+$/u.test(fields[19] || "") && fields[0] !== "Z" && fields[0] !== "X" && realUid === uid && rssKiB > 0 };
    };
    assert.deepEqual(await rgChildren(), [], "no rg child is already searching the fixture");
    await command("files.navigate", { path: slowFolder });
    const startedAt = Date.now();
    const started = await command("files.search.start", { query: SLOW_QUERY, mode: "content", recursive: false });
    let child = null;
    for (const until = Date.now() + 3000; Date.now() < until && !child;) {
      const pids = await rgChildren();
      const observed = pids.length ? await identity(pids[0]) : null;
      if (observed?.running) child = observed;
      else await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(child, `a running, non-zombie rg child of the session user with resident memory must be observed searching the fixture (waited ${Date.now() - startedAt} ms)`);
    const runningState = await read("files.search.state");
    assert.equal(runningState.searchId, started.searchId);
    assert.equal(runningState.phase, "running", `the exact owned search must still be running at the cancel (${JSON.stringify(runningState)})`);
    const owner = await command("files.search.inspect", { searchId: started.searchId });
    assert.equal(owner.phase, "running", "the backend record agrees that it is running");
    const cancelRequestedAt = Date.now();
    const cancelled = await command("files.search.cancel", { searchId: started.searchId });
    const finished = await read("files.search.state");
    assert.equal(finished.searchId, started.searchId);
    assert.equal(finished.phase, "cancelled", `terminal phase must be cancelled (${JSON.stringify(finished)})`);
    assert.equal((await command("files.search.inspect", { searchId: started.searchId, limit: 10 })).count, 0, "a cancelled search returns no results");
    let gone = false;
    for (const until = Date.now() + 5000; Date.now() < until && !gone;) {
      const now = await identity(child.pid);
      gone = now === null || now.startTicks !== child.startTicks;
      if (!gone) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(gone, "the exact owned rg child (pid and start time) must be gone after the cancel");
    assert.deepEqual(await rgChildren(), [], "and no rg child remains for the fixture");
    // restore: clear the search, return to the fixture folder, remove the exact fixture folder
    await command("files.search.clear");
    await command("files.navigate", { path: folder });
    await command("files.entry.delete", { paths: [slowFolder] });
    await command("files.refresh");
    outcomes.push({ id: "search-cancel-positive", fixtureBytes: SLOW_BYTES + 1, childObservedAfterMs: cancelRequestedAt - startedAt, childRssKiB: child.rssKiB, childState: child.state, childUid: child.realUid, childStartTicks: child.startTicks, cancelToTerminalMs: Date.now() - cancelRequestedAt, phase: finished.phase, childGone: true, cancelAnswer: cancelled?.phase ?? null });
  }
  // ---- human open entry (TASK-489 gate A): a real dblclick on an owned plain JSON row reaches handleItemDoubleClick and the Text Editor
  // shows that exact path. Only the tab (or the editor window) this launch created is closed; no association is written, no native
  // third party app is launched, nothing is approved. ----
  {
    const EDITOR = "org.appmage.TextEditor";
    const token = Date.now().toString(36);
    const plainJson = inside("plain-open.json");
    const plainBody = `{"owned":"dblclick-${token}"}\n`;
    await rpc("FileManagerRpc.writeFile", { filePath: plainJson, content: plainBody });
    await command("files.refresh");
    const assoc = await rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: plainJson });
    assert.equal(assoc.defaultAppId, EDITOR, "the plain JSON fixture's default app is the Text Editor");
    const editorTargetNow = async () => {
      try {
        const resolved = await cli(["ui", "resolve", "--app-id", EDITOR, "--command", "app.state.read"]);
        return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, resolved[key]]));
      } catch (error) {
        if (/TARGET_NOT_READY|TARGET_NOT_FOUND|not ready|No matching|No connected UI target|readiness is/i.test(`${error.stderr || ""}${error.message}`)) return null;
        throw error;
      }
    };
    const editorStateOf = async editor => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.state", input: {} })]), editor, "app.state.read").data.value;
    const editorBufferOf = async editor => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", "app.state.read", "--value", JSON.stringify({ id: "text-editor.buffer", input: { from: 0, length: 4096 } })]), editor, "app.state.read").data.value.text;
    const editorCmd = async (editor, id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", id, "--value", JSON.stringify(value)]), editor, id).data;
    const windowsList = () => rpc("DesktopWindowRpc.listWindows", {});
    const windowsBefore = (await windowsList()).filter(item => item.appId === EDITOR);
    const editorBefore = await editorTargetNow();
    const stateBefore = editorBefore ? await editorStateOf(editorBefore) : null;
    const tabsBefore = stateBefore ? stateBefore.tabs.map(tab => ({ id: tab.id, path: tab.path })) : null;
    const activeBefore = stateBefore ? stateBefore.activeTabId : null;
    // a real dblclick on the row element of THIS fixture (matched by its exact data-path), through the shell's own eval
    const clickFile = path.join(scratch, "dblclick-row.js");
    await writeFile(clickFile, `const row = [...document.querySelectorAll('.ofm-browser-item, .ofm-list-item')].find(node => node.dataset.path === ${JSON.stringify(plainJson)});
      if (!row) return { found: false };
      row.scrollIntoView({ block: 'center' });
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
      return { found: true };`);
    // restore exactly what this open created, ALSO when an assertion below fails, so a failed run never leaves an editor window behind
    let editor = null, openedTab = null;
    const restoreEditor = async () => {
      const current = await editorTargetNow().catch(() => null);
      if (tabsBefore) {
        const live = current || editorBefore;
        const state = await editorStateOf(live);
        const mine = state.tabs.find(tab => tab.path === plainJson);
        if (mine) await editorCmd(live, "text-editor.tab.close", { tabId: mine.id, discardChanges: true });
        let after = await editorStateOf(live);
        if (activeBefore && after.activeTabId !== activeBefore) { await editorCmd(live, "text-editor.tab.select", { tabId: activeBefore }); after = await editorStateOf(live); }
        assert.deepEqual(after.tabs.map(tab => ({ id: tab.id, path: tab.path })), tabsBefore, "the editor's prior tab set is exactly restored");
        assert.equal(after.activeTabId, activeBefore, "the user's active tab is preserved");
        assert.equal((await windowsList()).filter(item => item.appId === EDITOR).length, windowsBefore.length, "no editor window was created or closed");
      } else {
        const created = (await windowsList()).filter(item => item.appId === EDITOR && !windowsBefore.some(before => before.id === item.id && before.windowInstanceId === item.windowInstanceId));
        for (const item of created) await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
        for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
          if (!(await windowsList()).some(item => item.appId === EDITOR) && !(await editorTargetNow().catch(() => null))) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assert.equal((await windowsList()).some(item => item.appId === EDITOR), false, "the editor window this open created is closed");
      }
    };
    try {
      const dispatched = await cli(["ui", "eval", clickFile, "--surface", target.controllerInstanceId]);
      const found = dispatched?.found ?? dispatched?.results?.[0]?.value?.found;
      assert.equal(found, true, `the fixture row must be rendered: ${JSON.stringify(dispatched)}`);
      for (const deadline = Date.now() + 30000; Date.now() < deadline && !openedTab;) {
        editor = await editorTargetNow();
        if (editor) openedTab = (await editorStateOf(editor)).tabs.find(tab => tab.path === plainJson) || null;
        if (!openedTab) await new Promise(resolve => setTimeout(resolve, 250));
      }
      assert.ok(openedTab, `the Text Editor must show a tab bound to the exact path ${plainJson}`);
      assert.equal(openedTab.dirty, false, "the opened file is clean");
      assert.equal((await editorStateOf(editor)).activeTabId, openedTab.id, "the opened file is the active tab");
      assert.equal(await editorBufferOf(editor), plainBody, "the editor shows the file's exact bytes");
    } finally {
      await restoreEditor();
    }
    await command("files.entry.delete", { paths: [plainJson] });
    await command("files.refresh");
    outcomes.push({ id: "human-open-dblclick", via: "dblclick on the row element", path: "exact plain fixture path", reusedEditor: Boolean(tabsBefore), restored: true });
  }
  await permissionsAndPreviewPhases();
  await command("files.entry.create", { kind: "folder", name: "Archive" });
  await command("files.refresh");
  const entries = await read("files.entries", {});
  assert.deepEqual(entries.rows.map(row => row.name).sort(), ["Archive", "draft.txt"]);
  const original = await sha(inside("draft.txt"));
  const info = await command("files.entry.read", { path: inside("draft.txt"), digest: true });
  assert.equal(info.sha256, original);
  await command("files.selection.set", { paths: [inside("draft.txt")] });
  assert.equal((await state()).selection.count, 1);
  await command("files.selection.set", { all: false });
  // rename, copy, move with content digests
  await command("files.entry.rename", { path: inside("draft.txt"), newName: "final.txt" });
  assert.equal(await sha(inside("final.txt")), original, "rename preserved content");
  await command("files.entry.transfer", { paths: [inside("final.txt")], targetDirectory: inside("Archive") });
  assert.equal(await sha(inside("Archive/final.txt")), original, "copy preserved content");
  await rejects("files.entry.transfer", { paths: [inside("final.txt")], targetDirectory: inside("Archive") }, /CONTROL_NOT_ACTIONABLE/u);
  await command("files.entry.transfer", { paths: [inside("final.txt")], targetDirectory: inside("Archive"), move: true, onConflict: "replace" });
  assert.deepEqual(await names(folder), ["Archive"], "the moved source is gone");
  // backend conflict policy (TASK-306): the owning RPC refuses by itself, whatever any client preflight saw
  await command("files.entry.create", { kind: "file", name: "policy-a.txt" });
  await command("files.entry.create", { kind: "file", name: "policy-b.txt" });
  await rpc("FileManagerRpc.writeFile", { filePath: inside("policy-a.txt"), content: "policy a\n" });
  await rpc("FileManagerRpc.writeFile", { filePath: inside("policy-b.txt"), content: "policy b\n" });
  const policyA = await sha(inside("policy-a.txt"));
  const policyB = await sha(inside("policy-b.txt"));
  await assert.rejects(rpc("FileManagerRpc.renameOrMove", { sourcePath: inside("policy-a.txt"), targetPath: inside("policy-b.txt") }), /already exists|TARGET_EXISTS/u, "the backend refuses to overwrite by default");
  assert.equal(await sha(inside("policy-b.txt")), policyB, "the existing target is untouched");
  assert.equal(await sha(inside("policy-a.txt")), policyA, "the source is untouched");
  await rpc("FileManagerRpc.renameOrMove", { sourcePath: inside("policy-a.txt"), targetPath: inside("policy-b.txt"), onConflict: "replace" });
  assert.equal(await sha(inside("policy-b.txt")), policyA, "an explicit replace publishes the source content");
  await command("files.refresh");
  await command("files.entry.delete", { paths: [inside("policy-b.txt")] });
  assert.deepEqual(await names(folder), ["Archive"], "policy fixtures are removed by exact path");
  // trash and restore a fixture, then permanently delete another
  await command("files.entry.trash", { paths: [inside("Archive/final.txt")] });
  assert.deepEqual(await names(inside("Archive")), []);
  const trashDir = `${home}/.local/share/Trash/files`;
  const trashed = (await names(trashDir)).filter(name => /^final(?:\.\d+)?\.txt$/u.test(name));
  assert.ok(trashed.length <= 100, "Refuse unbounded Trash candidate reads");
  const ownedTrash = [];
  for (const name of trashed) {
    const info = await rpc("FileManagerRpc.readFile", { filePath: `${home}/.local/share/Trash/info/${name}.trashinfo`, encoding: "utf8" });
    assert.equal(typeof info?.content, "string", "Trash metadata must be readable");
    const pathLines = info.content.split(/\r?\n/u).filter(line => line.startsWith("Path="));
    if (pathLines.length !== 1) continue;
    const originalPath = decodeURIComponent(pathLines[0].slice(5));
    if (originalPath === inside("Archive/final.txt")) ownedTrash.push(`${trashDir}/${name}`);
  }
  assert.equal(ownedTrash.length, 1, "Exactly one Trash record must belong to this fixture's original path");
  const restoredFrom = ownedTrash[0];
  assert.equal(await sha(restoredFrom), original, "Owned Trash content digest agrees before restore");
  await command("files.entry.restore", { paths: [restoredFrom] });
  assert.equal(await sha(inside("Archive/final.txt")), original, "restore preserved content");
  await command("files.entry.delete", { paths: [inside("Archive/final.txt")] });
  assert.deepEqual(await names(inside("Archive")), []);
  // archives: create-only compress and per-entry extract of owned synthetic files, confirmed by the owning task and the listing.
  // The real tool must exist on the instance: a missing bsdtar fails here loudly instead of being worked around.
  await exec("bsdtar", ["--version"], { timeout: 10000 });
  await command("files.navigate", { path: folder });
  await command("files.entry.create", { kind: "file", name: "arc-a.txt" });
  await command("files.entry.create", { kind: "file", name: "arc-b.txt" });
  await rpc("FileManagerRpc.writeFile", { filePath: inside("arc-a.txt"), content: "archive member a\n" });
  await rpc("FileManagerRpc.writeFile", { filePath: inside("arc-b.txt"), content: "archive member b\n" });
  const arcA = await sha(inside("arc-a.txt"));
  await command("files.refresh");
  await command("files.archive.compress", { paths: [inside("arc-a.txt"), inside("arc-b.txt")], archiveName: "bundle.tar.gz", format: "tar.gz" });
  assert.ok((await names(folder)).includes("bundle.tar.gz"), "the archive exists");
  assert.equal((await names(folder)).some(name => name.includes(".part")), false, "no temporary archive is left");
  await rejects("files.archive.compress", { paths: [inside("arc-a.txt")], archiveName: "bundle.tar.gz", format: "tar.gz" }, /CONTROL_NOT_ACTIONABLE/u);
  await command("files.entry.create", { kind: "folder", name: "unpacked" });
  await command("files.archive.extract", { archivePath: inside("bundle.tar.gz"), targetDirectory: inside("unpacked") });
  assert.equal(await sha(inside("unpacked/arc-a.txt")), arcA, "the extracted member has the original content");
  assert.deepEqual((await names(inside("unpacked"))).filter(name => name.startsWith(".")), [], "no staging folder is left");
  await rejects("files.archive.extract", { archivePath: inside("bundle.tar.gz"), targetDirectory: inside("unpacked") }, /VERIFICATION_FAILED/u);
  assert.equal(await sha(inside("unpacked/arc-a.txt")), arcA, "a refused extraction leaves the existing member untouched");
  await command("files.entry.delete", { paths: [inside("unpacked"), inside("bundle.tar.gz"), inside("arc-a.txt"), inside("arc-b.txt")] });
  assert.deepEqual(await names(folder), ["Archive"], "archive fixtures are removed by exact path");
  }
  // virtual archives (TASK-454): browse, read and cache through the production Files + RPC path only, on owned synthetic
  // fixtures. The helper is never exercised directly here (it is only asked for the entry INDEX of a fixture archive, which is
  // part of the cache identity). getFileDigest has no virtual branch, so member bytes read through FileManagerRpc.readFile are
  // hashed in this script instead, and the missing digest branch is recorded as an explicit gap.
  // Cache access is by DERIVED identity only (archive path + dev/ino/size/mtime_ns/ctime_ns + entry index): no other cache
  // folder is listed, read or removed, and identical bytes elsewhere prove nothing about ownership.
  {
    const sessionUser = (await exec("id", ["-un", uid])).stdout.trim();
    const asSession = (argv, options = {}) => process.getuid?.() === 0 ? exec("runuser", ["-u", sessionUser, "--", ...argv], options) : exec(argv[0], argv.slice(1), options);
    const cacheRoot = `/run/user/${uid}/appmage-archive-preview`;
    const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
    const readMember = async virtualPath => Buffer.from((await rpc("FileManagerRpc.readFile", { filePath: virtualPath, encoding: "base64" })).content, "base64");
    const entryIndex = async (archivePath, name) => {
      const listed = JSON.parse((await exec("python3", ["-I", "/usr/lib/appmage/appmage-archive-entry.py", "list", archivePath], { timeout: 20000 })).stdout);
      const found = listed.entries.find(entry => entry.name === name);
      assert.ok(found, `fixture entry ${name} is in the archive`);
      return found.index;
    };
    const cacheArgs = async (archivePath, name, expected, extra = {}) => ({ cacheRoot, archivePath, archiveInfo: await stat(archivePath, { bigint: true }), index: await entryIndex(archivePath, name), uid, expected, ...extra });
    // every cache folder this phase can create is derived from the exact fixture identity as soon as that identity exists, so
    // cleanup after ANY failure removes exactly those folders and never searches the user's cache by content
    const derivedCaches = virtualDerivedCaches;
    const derive = async (...args) => { const derived = await cacheArgs(...args); derivedCaches.push(derived); return derived; };
    const legacyBefore = await readdir("/tmp/appmage-archive-cache").catch(error => { if (error?.code === "ENOENT") return null; throw error; });
    const vsource = inside("virt-src");
    await command("files.entry.create", { kind: "folder", name: "virt-src", parentPath: folder });
    await command("files.entry.create", { kind: "folder", name: "nested", parentPath: vsource });
    const memberOne = "virtual member one, spaced name\n";
    const memberDeep = "virtual nested member\n";
    const memberReplaced = "REPLACED virtual member, different bytes\n";
    await command("files.entry.create", { kind: "file", name: "a b.txt", parentPath: vsource });
    await command("files.entry.create", { kind: "file", name: "deep.txt", parentPath: inside("virt-src/nested") });
    await command("files.entry.create", { kind: "file", name: "secret.txt", parentPath: vsource });
    // a JSON member: its type's default app on the installed image is the Text Editor, which the positive launch proof observes
    const memberJson = '{"virtual":"member","spaced name":true}\n';
    await command("files.entry.create", { kind: "file", name: "open-me.json", parentPath: vsource });
    await rpc("FileManagerRpc.writeFile", { filePath: `${vsource}/open-me.json`, content: memberJson });
    await rpc("FileManagerRpc.writeFile", { filePath: `${vsource}/a b.txt`, content: memberOne });
    await rpc("FileManagerRpc.writeFile", { filePath: `${vsource}/nested/deep.txt`, content: memberDeep });
    await rpc("FileManagerRpc.writeFile", { filePath: `${vsource}/secret.txt`, content: "TOP SECRET FIXTURE\n" });
    const archive = inside("virtual-fixture.tar.gz");
    // built as the session user: the link member points at the planted secret, which must never be read through the archive
    await asSession(["sh", "-c", 'cd "$1" && ln -s secret.txt link-to-secret && bsdtar -czf "$2" -- "a b.txt" nested open-me.json link-to-secret', "sh", vsource, archive], { timeout: 20000 });
    assert.equal(sha256(await readMember(`${vsource}/a b.txt`)), sha256(Buffer.from(memberOne)), "source fixture content is exact");
    const oneArgs = await derive(archive, "a b.txt", Buffer.from(memberOne));
    const deepArgs = await derive(archive, "nested/deep.txt", Buffer.from(memberDeep));
    const jsonArgs = await derive(archive, "open-me.json", Buffer.from(memberJson), { memberName: "member.json" });
    const linkArgs = await derive(archive, "link-to-secret", undefined);

    // listing agrees between the owning RPC and the Files app state for the same virtual folder
    const rpcRoot = await rpc("FileManagerRpc.listDirectory", { directoryPath: archive, showHidden: true });
    assert.equal(rpcRoot.readOnly, true, "a virtual folder is read-only");
    assert.deepEqual(rpcRoot.files.map(item => item.name).sort(), ["a b.txt", "link-to-secret", "nested", "open-me.json"]);
    await command("files.navigate", { path: archive });
    const uiRoot = await read("files.entries", {});
    assert.deepEqual(uiRoot.rows.map(row => row.name).sort(), ["a b.txt", "link-to-secret", "nested", "open-me.json"], "Files shows the owning RPC's listing");
    assert.equal(uiRoot.rows.find(row => row.name === "nested").isDir, true);
    await command("files.navigate", { path: `${archive}/nested` });
    assert.deepEqual((await read("files.entries", {})).rows.map(row => row.name), ["deep.txt"]);
    await command("files.navigate", { path: folder });

    // metadata and bytes through the production RPCs
    const metadata = await rpc("FileManagerRpc.getFileMetadata", { filePath: `${archive}/a b.txt` });
    assert.equal(metadata.size, Buffer.byteLength(memberOne));
    assert.equal(metadata.isDirectory, false);
    const firstRead = await readMember(`${archive}/a b.txt`);
    assert.equal(sha256(firstRead), sha256(Buffer.from(memberOne)), "virtual member bytes equal the source digest");
    assert.equal(sha256(await readMember(`${archive}/nested/deep.txt`)), sha256(Buffer.from(memberDeep)));

    // the cache is private to the session user, lives under the runtime directory, and is found by derived identity only
    const rootInfo = await lstat(cacheRoot);
    assert.equal(rootInfo.isDirectory() && !rootInfo.isSymbolicLink(), true);
    assert.equal(rootInfo.mode & 0o777, 0o700, "cache root is 0700");
    assert.equal(rootInfo.uid, Number(uid), "cache root belongs to the session user");
    const oneCache = await inspectFixtureCache(oneArgs);
    const deepCache = await inspectFixtureCache(deepArgs);
    assert.equal(oneCache.exists && deepCache.exists, true, "both fixture members are cached privately under their derived identity");
    assert.equal(sha256(await readMember(`${archive}/a b.txt`)), sha256(firstRead), "a second read returns the same bytes");
    assert.equal((await inspectFixtureCache(oneArgs)).folder, oneCache.folder, "the second read is served from the same cache entry");
    // the retired shared cache may still exist as an empty leftover directory of an older build; it must receive nothing
    assert.deepEqual(await readdir("/tmp/appmage-archive-cache").catch(error => { if (error?.code === "ENOENT") return null; throw error; }), legacyBefore, "the retired shared /tmp cache is not used");

    // negatives through the same production path
    await assert.rejects(readMember(`${archive}/link-to-secret`), /symlink, not a file|ENTRY_NOT_REGULAR/u, "a symlink member is refused, never followed");
    await assert.rejects(readMember(`${archive}/does-not-exist.txt`), /not found in archive|ENTRY_NOT_FOUND/u);
    await assert.rejects(readMember(`${archive}/nested`), /folder|ENTRY_NOT_REGULAR/u);
    await assert.rejects(readMember(`${vsource}/a b.txt/inner`), /not a directory|does not exist|ENOTDIR|ENOENT|not found/iu, "a non-archive file is not treated as a virtual folder");
    assert.equal((await inspectFixtureCache(linkArgs)).exists, false, "the refused link member has no cache entry derived from its identity");
    // HTTP range preview through the production stream route on the session runtime socket, for the same virtual member
    const socketPath = `/run/appmage/sessions/${uid}/runtime.sock`;
    const httpGet = async (virtualPath, range) => {
      const body = path.join(scratch, `http-${Math.random().toString(36).slice(2)}.bin`);
      const args = ["-s", "-m", "15", "--unix-socket", socketPath, "-D", "-", "-o", body];
      if (range) args.push("-H", `Range: bytes=${range}`);
      args.push(`http://localhost/api/files/stream?path=${encodeURIComponent(virtualPath)}`);
      const { stdout } = await exec("curl", args, { timeout: 20000 });
      const head = stdout.split(/\r?\n\r?\n/u)[0].split(/\r?\n/u);
      const headers = Object.fromEntries(head.slice(1).filter(line => line.includes(":")).map(line => { const at = line.indexOf(":"); return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()]; }));
      return { status: Number(head[0].split(" ")[1]), headers, body: await readFile(body).catch(() => Buffer.alloc(0)) };
    };
    const memberBytes = Buffer.from(memberOne);
    const ranged = await httpGet(`${archive}/a b.txt`, "0-3");
    assert.equal(ranged.status, 206, "a range request on a virtual member is partial content");
    assert.equal(ranged.headers["content-range"], `bytes 0-${3}/${memberBytes.length}`);
    assert.deepEqual(ranged.body, memberBytes.subarray(0, 4));
    const tail = await httpGet(`${archive}/a b.txt`, "5-");
    assert.equal(tail.status, 206);
    assert.deepEqual(tail.body, memberBytes.subarray(5));
    const whole = await httpGet(`${archive}/a b.txt`);
    assert.ok([200, 206].includes(whole.status));
    assert.equal(sha256(whole.body), sha256(memberBytes), "the streamed virtual member equals the source digest");
    assert.equal((await httpGet(`${archive}/does-not-exist.txt`)).status, 404, "a missing member is not found over HTTP");
    assert.equal((await httpGet(`${archive}/link-to-secret`)).status, 400, "a symlink member is refused over HTTP");
    assert.equal((await httpGet(`${archive}/nested`)).status, 400, "a folder member is refused over HTTP");
    assert.equal(sha256((await httpGet(`${vsource}/a b.txt`)).body), sha256(memberBytes), "a normal file still streams unchanged");
    assert.equal((await inspectFixtureCache(oneArgs)).folder, oneCache.folder, "HTTP preview used the same cache identity");
    outcomes.push({ id: "virtual-http-range", status: [ranged.status, tail.status, whole.status] });

    // Open With: association resolution for a virtual regular member is read-only; a symlink member is refused before any launch
    const associations = await rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: `${archive}/a b.txt` });
    assert.equal(associations.mimeType, "text/plain", "the virtual member resolves its own type");
    assert.ok(Array.isArray(associations.apps) && associations.apps.length > 0, "at least one registered app can open it");
    outcomes.push({ id: "virtual-open-with-associations", mimeType: associations.mimeType, apps: associations.apps.length });
    // Positive Open With: the default app for the member's type is the Text Editor, and it receives the exact private cache
    // path of THIS fixture identity. The editor is observed through its own contract; only what this launch created is closed
    // (our tab in a reused editor, or the editor window only if it did not exist before). No user document is touched.
    const EDITOR_ID = "org.appmage.TextEditor";
    const jsonAssociations = await rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: `${archive}/open-me.json` });
    assert.equal(jsonAssociations.mimeType, "application/json", "the virtual JSON member resolves its own type");
    assert.equal(jsonAssociations.defaultAppId, EDITOR_ID, "the JSON type's default app must be the Text Editor for the positive launch proof");
    const windowsNow = () => rpc("DesktopWindowRpc.listWindows", {});
    const editorTarget = async () => {
      try {
        const resolved = await cli(["ui", "resolve", "--app-id", EDITOR_ID, "--command", "app.state.read"]);
        return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map(key => [key, resolved[key]]));
      } catch (error) {
        if (/TARGET_NOT_READY|TARGET_NOT_FOUND|not ready|No matching|No connected UI target|readiness is/i.test(`${error.stderr || ""}${error.message}`)) return null;
        throw error;
      }
    };
    const editorRead = async (editor, id, input = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", "app.state.read", "--value", JSON.stringify({ id, input })]), editor, "app.state.read").data.value;
    const editorCommand = async (editor, id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(editor), "command", id, "--value", JSON.stringify(value)]), editor, id).data;
    const windowsBefore = await windowsNow();
    const editorWindowsBefore = windowsBefore.filter(item => item.appId === EDITOR_ID);
    const editorBefore = await editorTarget();
    const editorStateBefore = editorBefore ? await editorRead(editorBefore, "text-editor.state") : null;
    const tabsBefore = editorStateBefore ? editorStateBefore.tabs.map(tab => ({ id: tab.id, path: tab.path })) : null;
    const activeTabBefore = editorStateBefore ? editorStateBefore.activeTabId : null;
    assert.equal((await inspectFixtureCache(jsonArgs)).exists, false, "the JSON member has no cache entry before it is opened");
    const expectedCachePath = path.join(cacheFolderFor(cacheRoot, archive, jsonArgs.archiveInfo, jsonArgs.index), "member.json");
    const launch = await rpc("DesktopAppRegistryRpc.openFile", { filePath: `${archive}/open-me.json` });
    let editor = null;
    let openedTab = null;
    for (const deadline = Date.now() + 30000; Date.now() < deadline && !openedTab;) {
      editor = await editorTarget();
      if (editor) {
        const snapshot = await editorRead(editor, "text-editor.state");
        openedTab = snapshot.tabs.find(tab => tab.path === expectedCachePath) || null;
      }
      if (!openedTab) await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(openedTab, `the Text Editor must show a tab bound to the exact cache path ${expectedCachePath} (launch result: ${JSON.stringify(launch)})`);
    assert.equal(openedTab.dirty, false, "the opened virtual member is clean");
    const postLaunch = await editorRead(editor, "text-editor.state");
    assert.equal(postLaunch.activeTabId, openedTab.id, "the opened member is the active tab");
    assert.equal((await editorRead(editor, "text-editor.buffer", { from: 0, length: 4096 })).text, memberJson, "the editor shows the member's exact bytes");
    assert.equal((await inspectFixtureCache(jsonArgs)).exists, true, "the launched path is the verified private cache copy");
    // restore: only what this launch created
    if (tabsBefore) {
      await editorCommand(editor, "text-editor.tab.close", { tabId: openedTab.id });
      let afterClose = await editorRead(editor, "text-editor.state");
      if (activeTabBefore && afterClose.activeTabId !== activeTabBefore) {
        await editorCommand(editor, "text-editor.tab.select", { tabId: activeTabBefore });
        afterClose = await editorRead(editor, "text-editor.state");
      }
      const tabsAfter = afterClose.tabs.map(tab => ({ id: tab.id, path: tab.path }));
      assert.deepEqual(tabsAfter, tabsBefore, "the editor's prior tab set is exactly restored");
      assert.equal(afterClose.activeTabId, activeTabBefore, "the user's active editor tab is preserved, not just the tab set");
      assert.equal((await windowsNow()).filter(item => item.appId === EDITOR_ID).length, editorWindowsBefore.length, "no editor window was created or closed");
    } else {
      const created = (await windowsNow()).filter(item => item.appId === EDITOR_ID && !editorWindowsBefore.some(before => before.id === item.id && before.windowInstanceId === item.windowInstanceId));
      assert.ok(created.length >= 1, "the launch created the editor window that is closed here");
      for (const item of created) await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
      for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
        if (!(await windowsNow()).some(item => item.appId === EDITOR_ID) && !(await editorTarget())) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      assert.equal((await windowsNow()).some(item => item.appId === EDITOR_ID), false, "the editor window this launch created is closed");
    }
    outcomes.push({ id: "virtual-open-with-positive", app: EDITOR_ID, reusedEditor: Boolean(tabsBefore), cachePathMatched: true });

    // negative: a symlink member is refused before any launch, and no window appears
    const windowIdsBefore = JSON.stringify((await windowsNow()).map(item => `${item.appId}:${item.windowInstanceId}`).sort());
    await assert.rejects(rpc("DesktopAppRegistryRpc.openFile", { filePath: `${archive}/link-to-secret` }), /symlink, not a file|ENTRY_NOT_REGULAR/u, "Open With refuses a symlink member");
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(JSON.stringify((await windowsNow()).map(item => `${item.appId}:${item.windowInstanceId}`).sort()), windowIdsBefore, "the refused open created no window");
    outcomes.push({ id: "virtual-open-with-negative", refused: true });
    // TASK-455: the digest RPC hashes the identity-checked private copy of a virtual regular member, never a link or folder
    const virtualDigest = await rpc("FileManagerRpc.getFileDigest", { filePath: `${archive}/a b.txt` });
    assert.equal(virtualDigest.sha256, `sha256:${sha256(Buffer.from(memberOne))}`, "the virtual digest equals the source digest");
    assert.equal(virtualDigest.size, Buffer.byteLength(memberOne));
    const sourceDigest = await rpc("FileManagerRpc.getFileDigest", { filePath: `${vsource}/a b.txt` });
    assert.equal(virtualDigest.sha256, sourceDigest.sha256, "virtual and real file digests agree");
    await assert.rejects(rpc("FileManagerRpc.getFileDigest", { filePath: `${archive}/link-to-secret` }), /not a bounded regular file|FILE_DIGEST_UNAVAILABLE/u, "a symlink member has no digest");
    await assert.rejects(rpc("FileManagerRpc.getFileDigest", { filePath: `${archive}/nested` }), /not a bounded regular file|FILE_DIGEST_UNAVAILABLE/u, "a folder member has no digest");
    const viaFiles = await command("files.entry.read", { path: `${archive}/a b.txt`, digest: true });
    assert.equal(viaFiles.sha256, virtualDigest.sha256, "the Files command reports the same virtual digest");
    outcomes.push({ id: "virtual-digest", sha256: virtualDigest.sha256 });

    // replacing the archive under the same name and member never serves the older cache entry
    await rpc("FileManagerRpc.writeFile", { filePath: `${vsource}/a b.txt`, content: memberReplaced });
    const replacement = inside("virtual-fixture.next.tar.gz");
    await asSession(["bsdtar", "-czf", replacement, "-C", vsource, "--", "a b.txt", "nested", "open-me.json"], { timeout: 20000 });
    await asSession(["mv", "-f", "--", replacement, archive], { timeout: 10000 });
    const replacedArgs = await derive(archive, "a b.txt", Buffer.from(memberReplaced));
    const replaced = await readMember(`${archive}/a b.txt`);
    assert.equal(replaced.toString("utf8"), memberReplaced, "the replaced archive is read, not the older cache entry");
    assert.notEqual(sha256(replaced), sha256(firstRead));
    await assert.rejects(readMember(`${archive}/link-to-secret`), /not found in archive|ENTRY_NOT_FOUND/u, "the new archive no longer has the link member");
    const replacedCache = await inspectFixtureCache(replacedArgs);
    assert.equal(replacedCache.exists, true, "the replaced member is cached under the new archive identity");
    assert.notEqual(replacedCache.folder, oneCache.folder, "the replaced archive uses a different cache folder than the old one");
    outcomes.push({ id: "virtual-archive", cacheFoldersChecked: 4, replaced: true });

    // lifecycle: entries are pruned by age and budget, not by deleting or replacing the source. Only the exact derived
    // fixture folders are removed here, each re-verified (owner, mode, members, bytes) immediately before removal.
    const removed = [
      await removeFixtureCache(oneArgs),        // the old identity's folder (identity derived before the replacement)
      await removeFixtureCache(deepArgs),
      await removeFixtureCache(replacedArgs),
      await removeFixtureCache(jsonArgs)        // the member opened by the positive launch (original archive identity)
    ];
    assert.deepEqual(removed, [true, true, true, true]);
    await command("files.entry.delete", { paths: [vsource, archive] });
    assert.deepEqual((await names(folder)).filter(name => name.startsWith("virt") || name.startsWith("virtual")), [], "virtual fixtures are removed by exact path");
  }
  if (!onlyVirtual && !onlySlice) {
  // Hostile input. Protected folders are never tried on a real system: with a broken protection this would delete the
  // person's home. files-pass-safety.test.js tries them in a home folder made for it.
  await rejects("files.entry.delete", { paths: [inside("no-such-file")] }, /TARGET_NOT_FOUND/u);
  await rejects("files.entry.trash", { paths: [inside("no-such-file")] }, /TARGET_NOT_FOUND/u);
  await rejects("files.navigate", { path: "../etc" }, /INVALID_COMMAND_INPUT/u);
  await rejects("files.navigate", { path: inside("no-such-folder") }, /TARGET_NOT_FOUND/u);
  await command("files.navigate", { path: folder });
  // presentation settings: change and restore
  await command("files.view.set", { mode: initial.view === "tree" ? "grid" : "tree" });
  await command("files.sort.set", { by: "size", order: "desc" });
  await command("files.hidden.set", { show: !initial.showHidden });
  await command("files.panels.set", { preview: !initial.panels.preview });
  // tabs: only ones created here
  const tab = await command("files.tab.new", { path: folder });
  extraTabs.push(tab.tabId);
  await command("files.tab.select", { tabId: tab.tabId });
  await command("files.history.go", { direction: "up" });
  await command("files.tab.close", { tabId: tab.tabId });
  extraTabs.length = 0;
  await rejects("files.tab.close", { tabId: "no-such-tab" }, /TARGET_NOT_FOUND|CONTROL_NOT_ACTIONABLE/u);
  // The bounded journal can legitimately roll over during a long job. Start a
  // fresh cursor before a known state change instead of treating history loss
  // from after=0 as a missing application event.
  const cursor = await command("app.events.read", {});
  const beforeEvent = await state();
  await command("files.view.set", { mode: beforeEvent.view === "tree" ? "grid" : "tree" });
  const events = await command("app.events.read", { after: cursor.sequence, incarnation: cursor.incarnation, limit: 128 });
  assert.equal(events.gap, false, "new cursor must remain in the same bounded journal incarnation");
  assert.ok(events.events.some(event => event.stateId === "files.state"));
  }
  ranThrough = true;
} finally {
  const restoreSteps = [
    async () => {
      if (!folderCreated) return;
      await command("files.navigate", { path: folder });
      const restoredSearch = await command("files.search.start", { query: "^__appmage_fixture_no_match__$", mode: initialSearch.mode, recursive: initialSearch.recursive });
      assert.equal((await searchDone(restoredSearch.searchId)).phase, "completed");
      await command("files.search.clear");
    },
    () => Promise.all(extraTabs.map(tabId => command("files.tab.close", { tabId }))),
    async () => {
      // exact derived folders only; each is re-verified (owner, mode, members, bytes) by removeFixtureCache before removal
      for (const args of virtualDerivedCaches) {
        try { await removeFixtureCache(args); } catch (error) { outcomes.push({ id: "cleanup-virtual-cache", error: error.message }); }
      }
    },
    () => command("files.view.set", { mode: initial.view }),
    () => command("files.sort.set", { by: initial.sort.by, order: initial.sort.order }),
    () => command("files.hidden.set", { show: initial.showHidden }),
    () => command("files.panels.set", { preview: initial.panels.preview, sidebar: initial.panels.sidebar, widePreview: initial.panels.widePreview, rightTab: initial.panels.rightTab }),
    () => command("files.navigate", { path: home })
  ];
  for (const step of restoreSteps) { try { await step(); } catch (error) { outcomes.push({ id: "restore", error: error.message }); } }
  if (folderCreated) { try { await command("files.entry.delete", { paths: [folder] }); } catch (error) { outcomes.push({ id: "cleanup-folder", error: error.message }); } }
  try { await command("files.navigate", { path: initial.path.startsWith("~") ? initial.path : initial.path }); } catch (error) { outcomes.push({ id: "restore-folder", error: error.message }); }
  if (!ranThrough) await closeOwnWindow().catch(error => outcomes.push({ id: "close-window", error: error.message }));
}
assert.equal((await names(home)).includes(folder.split("/").pop()), false, "fixture folder removed");
assert.equal(outcomes.some(outcome => outcome.error), false, "Every restoration and cleanup step must succeed before reporting a pass");
const final = await state();
const finalSearch = await read("files.search.state");
assert.deepEqual([finalSearch.mode, finalSearch.recursive], [initialSearch.mode, initialSearch.recursive], "search options restored");
assert.deepEqual([final.view, final.sort, final.showHidden, final.panels, final.path], [initial.view, initial.sort, initial.showHidden, initial.panels, initial.path], "all panel settings, view settings and folder restored");
await closeOwnWindow();
await rm(scratch, { recursive: true, force: true });
// Qualification evidence only for a whole run (not the `virtual` selector), and only the jobs this run actually exercised: a job counts
// when its execution reference was run through a verified command or read as a state in this run.
const JOB_REFERENCES = {"read-state": "files.state", "read-entries": "files.entries", "navigate": "files.navigate", "history-step": "files.history.go", "refresh": "files.refresh", "set-view": "files.view.set", "set-sort": "files.sort.set", "set-hidden": "files.hidden.set", "set-panels": "files.panels.set", "new-tab": "files.tab.new", "select-tab": "files.tab.select", "close-tab": "files.tab.close", "set-selection": "files.selection.set", "read-entry": "files.entry.read", "create-entry": "files.entry.create", "rename-entry": "files.entry.rename", "copy-or-move": "files.entry.transfer", "trash-entries": "files.entry.trash", "restore-from-trash": "files.entry.restore", "delete-permanently": "files.entry.delete", "search": "files.search.start", "inspect-search": "files.search.inspect", "clear-search": "files.search.clear", "compress-archive": "files.archive.compress", "extract-archive": "files.archive.extract"};
const ran = new Set([...outcomes.map(outcome => outcome.id), ...readIds]);
const coveredSet = new Set(Object.entries(JOB_REFERENCES).filter(([, reference]) => ran.has(reference)).map(([job]) => job));
// cancel-search counts only on the positive proof: a running search observed with its owned child, cancelled terminal phase and that exact child retired
if (outcomes.some(outcome => outcome.id === "search-cancel-positive" && outcome.phase === "cancelled" && outcome.childGone === true)) coveredSet.add("cancel-search");
const coveredJobs = [...coveredSet].sort();
const qualification = onlyVirtual || onlySlice ? {} : { qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"], jobs: coveredJobs } };
process.stdout.write(JSON.stringify({ ok: true, app: "files", controllerInstanceId: target.controllerInstanceId, generation: target.generation, windowInstanceId: target.windowInstanceId, outcomes, ...qualification }, null, 2) + "\n");
