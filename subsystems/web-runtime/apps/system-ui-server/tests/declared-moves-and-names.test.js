// What a call does to a file can follow from its other inputs: a move takes its sources away, and an entry gets a name in
// a folder. Both are read from the declaration (permissions/DeclaredPaths.js), so every way to the same operation, a
// direct call, an os-cfg line, an app command and a passed-on call, is held to the same places.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { checkCallPaths } from "../src/server/ai/permissions/PathGate.js";
import { inputDeclarationProblems } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { declaredPaths, pathMode } from "../src/server/permissions/DeclaredPaths.js";

const catalogueFile = fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
registry.discovery.contractsRoot = path.dirname(catalogueFile);
const declarationOf = (id) => registry.declarationOf(id);

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moves-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const each of ["Documents", "Downloads", ".ssh", ".config/desktop-config/ai-agent", ".local/share/Trash/files", ".local/share/Trash/info"]) fs.mkdirSync(path.join(dir, each), { recursive: true });
  for (const each of ["Documents/note.md", "Documents/.netrc", ".ssh/config", ".config/desktop-config/ai-agent/settings.json"]) fs.writeFileSync(path.join(dir, each), "x");
  return dir;
}
const FILES = "org.appmage.Files";
/** The same operation by every way in. */
const ways = (method, params, command, input) => ({
  "direct call": ["os_rpc_call", { method, params }],
  "os-cfg rpc call": ["run_shell_command", { command: `os-cfg rpc call ${method} '${JSON.stringify(params)}' --uid 1000` }],
  "app command": ["os_semantic_ui", { target: { appId: FILES }, kind: "command", id: command, value: input }],
  "passed-on call": ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target: { appId: FILES }, operation: { kind: "command", id: command, value: input } } }],
});
const levelOf = (result) => (result?.refused ? "refused" : result?.sensitive ? "asked" : result?.outside ? "outside" : "free");
const check = (dir, [tool, args]) => checkCallPaths(tool, args, { homeDir: dir, declarationOf });

test("a move is held to what it takes away, a copy to what it reads", async (t) => {
  const dir = home(t), source = path.join(dir, ".config/desktop-config/ai-agent/settings.json"), to = path.join(dir, "Documents");
  for (const [move, expected] of [[true, "refused"], [false, "asked"]]) {
    for (const [way, call] of Object.entries(ways("FileManagerRpc.copyOrMove", { sourcePaths: [source], targetDirectory: to, isMove: move }, "files.entry.transfer", { paths: [source], targetDirectory: to, move })))
      assert.equal(levelOf(await check(dir, call)), expected, `${way}, move ${move}`);
  }
  const cut = { filePaths: [source], cut: true };
  assert.equal(levelOf(await check(dir, ["os_rpc_call", { method: "ClipboardRpc.write", params: cut }])), "refused");
  assert.equal(levelOf(await check(dir, ["os_rpc_call", { method: "ClipboardRpc.write", params: { ...cut, cut: false } }])), "asked");
  assert.equal(levelOf(await check(dir, ["os_rpc_call", { method: "FileManagerRpc.renameOrMove", params: { sourcePath: source, targetPath: path.join(to, "a.json") } }])), "refused");
});

test("the name an entry gets counts, not only its folder", async (t) => {
  const dir = home(t), docs = path.join(dir, "Documents"), file = path.join(docs, ".netrc"), plain = path.join(docs, "note.md");
  const cases = [
    ["copy", (from) => ways("FileManagerRpc.copyOrMove", { sourcePaths: [from], targetDirectory: dir }, "files.entry.transfer", { paths: [from], targetDirectory: dir }), file, plain],
    ["copy, written the long way", (from) => ways("FileManagerRpc.copyOrMove", { sourcePaths: [`${from}/.`], targetDirectory: `${dir}/` }, "files.entry.transfer", { paths: [`${from}/`], targetDirectory: `${docs}/..` }), file, plain],
    ["rename", (name) => ways("FileManagerRpc.renameOrMove", { sourcePath: plain, targetPath: path.join(dir, name) }, "files.entry.rename", { path: path.join(dir, "note.md"), newName: name }), ".netrc", "list.md"],
    ["new folder", (name) => ways("FileManagerRpc.createDirectory", { parentPath: dir, name }, "files.entry.create", { kind: "folder", parentPath: dir, name }), ".gnupg", "Plans"],
    ["new file", (name) => ways("FileManagerRpc.createFile", { parentPath: dir, name }, "files.entry.create", { kind: "file", parentPath: dir, name }), ".netrc", "list.md"],
  ];
  for (const [what, build, held, free] of cases) for (const [input, expected] of [[held, "asked"], [free, "free"]]) {
    for (const [way, call] of Object.entries(build(input))) assert.equal(levelOf(await check(dir, call)), expected, `${what} ${input}, ${way}`);
  }
});

test("the Assistant's files commands end in the same check", async (t) => {
  const dir = home(t), commands = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });
  const at = (name) => path.join(dir, name);
  for (const [cmd, args, expected] of [
    ["files copy", { paths: [at("Documents/note.md")], to: at("Downloads") }, "free"], ["files copy", { paths: [at("Documents/.netrc")], to: dir }, "asked"],
    ["files move", { paths: [at(".config/desktop-config/ai-agent/settings.json")], to: at("Documents") }, "refused"], ["files move", { paths: [at("Documents/.netrc")], to: dir }, "asked"],
    ["files rename", { path: at("note.md"), name: ".netrc" }, "asked"], ["files rename", { path: at("Documents/note.md"), name: "list.md" }, "free"],
  ]) {
    const { ops } = await commands.resolve({ cmd, args });
    assert.ok(ops.length);
    for (const op of ops) assert.equal(levelOf(await check(dir, ["os_rpc_call", op.args])), expected, `${cmd} ${JSON.stringify(args)}`);
  }
});

test("extracting asks where any name could be a protected one, and nowhere else", async (t) => {
  const dir = home(t);
  const extract = (archive, to) => ways("FileManagerRpc.extractArchive", { archivePath: archive, targetPath: to || path.dirname(archive) }, "files.archive.extract", { archivePath: archive, ...(to ? { targetDirectory: to } : {}) });
  for (const [archive, to, expected] of [
    [path.join(dir, "Downloads/a.zip"), dir, "asked"], [path.join(dir, "a.zip"), null, "asked"],
    [path.join(dir, "Downloads/a.zip"), path.join(dir, "Downloads/a"), "free"], [path.join(dir, "Downloads/a.zip"), null, "free"], [path.join(dir, "a.zip"), path.join(dir, "Downloads"), "free"],
  ]) for (const [way, call] of Object.entries(extract(archive, to))) assert.equal(levelOf(await check(dir, call)), expected, `${archive} into ${to}, ${way}`);
});

test("an entry of the Trash is held to the place it goes back to", async (t) => {
  const dir = home(t), trash = path.join(dir, ".local/share/Trash");
  for (const [name, from, expected] of [["a", path.join(dir, ".ssh/config"), "asked"], ["b", path.join(dir, ".config/desktop-config/ai-agent/settings.json"), "refused"],
    ["c", path.join(dir, "Documents/c"), "free"], ["d", path.join(dir, ".ss%68/config"), "asked"]]) {
    fs.writeFileSync(path.join(trash, "files", name), "x");
    fs.writeFileSync(path.join(trash, "info", `${name}.trashinfo`), `[Trash Info]\nPath=${from}\nDeletionDate=2026-12-25T00:00:00\n`);
    const paths = [path.join(trash, "files", name)];
    for (const [way, call] of Object.entries(ways("FileManagerRpc.restorePaths", { paths }, "files.entry.restore", { paths }))) assert.equal(levelOf(await check(dir, call)), expected, `${from}, ${way}`);
  }
});

test("without a note an entry goes to the home folder under its own name; a note that can't be used gives no place", async (t) => {
  const dir = home(t), trash = path.join(dir, ".local/share/Trash");
  for (const [name, note, expected] of [[".netrc", null, "asked"], [".config", null, "refused"], ["plan.md", null, "free"], [".gnupg", "Path=not/absolute", "free"], [".pki", "nothing", "free"]]) {
    fs.writeFileSync(path.join(trash, "files", name), "x");
    if (note !== null) fs.writeFileSync(path.join(trash, "info", `${name}.trashinfo`), `[Trash Info]\n${note}\n`);
    const paths = [path.join(trash, "files", name)];
    for (const [way, call] of Object.entries(ways("FileManagerRpc.restorePaths", { paths }, "files.entry.restore", { paths }))) assert.equal(levelOf(await check(dir, call)), expected, `${name}, ${way}`);
  }
});

test("the names an archive may bring are looked at in the home folder's real place too", async (t) => {
  const dir = home(t), link = `${dir}-link`;
  fs.symlinkSync(dir, link); t.after(() => fs.rmSync(link, { force: true }));
  const call = ["os_rpc_call", { method: "FileManagerRpc.extractArchive", params: { archivePath: path.join(dir, "Downloads/a.zip"), targetPath: dir } }];
  assert.equal(levelOf(await checkCallPaths(...call, { homeDir: link, declarationOf })), "asked");
});

test("an entry that goes back to another place than when it was asked about is not restored", async (t) => {
  const dir = home(t), trash = path.join(dir, ".local/share/Trash"), item = path.join(trash, "files/a"), note = (to) => fs.writeFileSync(path.join(trash, "info/a.trashinfo"), `[Trash Info]\nPath=${to}\n`);
  fs.writeFileSync(item, "x"); note(path.join(dir, "Documents/a"));
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet), ran = [];
  loop.toolRegistry.discovery.contractsRoot = path.dirname(catalogueFile);
  loop.toolRegistry.execute = async (...call) => { ran.push(call); return { ok: true }; };
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  for (const [tool, args] of Object.values(ways("FileManagerRpc.restorePaths", { paths: [item] }, "files.entry.restore", { paths: [item] }))) {
    note(path.join(dir, "Documents/a"));
    await loop._operationRisk(tool, args, scope);
    assert.equal((await loop._executeInterruptible("t", tool, args, scope, null, null)).ok, true, tool);
    note(path.join(dir, ".ssh/config"));
    const count = ran.length;
    assert.equal((await loop._executeInterruptible("t", tool, args, scope, null, null)).code, "PLACE_CHANGED", tool);
    assert.equal(ran.length, count, "nothing ran");
  }
});

test("the Assistant's own decision follows: refused or asked, never simply allowed", async (t) => {
  const dir = home(t), loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = path.dirname(catalogueFile);
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  for (const mode of ["assisted", "auto", "locked"]) for (const profile of BUILT_IN_PROFILES) {
    loop.policyByThread.set("t", { mode, profile });
    for (const params of [{ sourcePaths: [path.join(dir, ".ssh/config")], targetDirectory: path.join(dir, "Documents"), isMove: true }, { sourcePaths: [path.join(dir, "Documents/.netrc")], targetDirectory: dir }]) {
      const args = { method: "FileManagerRpc.copyOrMove", params };
      const { decision } = await loop._decide("os_rpc_call", args, scope, await loop._operationRisk("os_rpc_call", args, scope));
      assert.notEqual(decision, "allow", `${mode}, ${profile.id}`);
    }
  }
});

test("a mode that is not understood is held to the strictest, and the additions are parsed as written", () => {
  assert.deepEqual(declaredPaths({ a: "/x" }, { a: "raed" }), [{ key: "a", mode: "write", tree: true, path: "/x" }]);
  for (const wrong of ["", "read-into", "read, write if", "read, named", "write, form trash", 3, null]) assert.equal(pathMode(wrong), null, String(wrong));
  for (const value of [true, "yes", 1]) assert.equal(declaredPaths({ a: ["/x"], m: value }, { "a[]": "read-tree, write-tree if m" })[0].mode, "write");
  for (const value of [false, null, undefined]) assert.equal(declaredPaths({ a: ["/x"], m: value }, { "a[]": "read-tree, write-tree if m" })[0].mode, "read");
});

test("the catalogue refuses a folder without the names in it, a move that says nothing of its sources, and an input that is not there", () => {
  const problems = (paths, schemaText) => inputDeclarationProblems([{ id: "X.y", inputs: Object.keys(paths).map((key) => ({ key, type: "string" })), paths, schemaText }]);
  const schema = 'z.object({ "files": z.array(z.string()), toFolder: z.string(), name: z.string(), isMove: z.boolean() })';
  assert.match(problems({ toFolder: "write" }, "").join(), /how the new entries are called/u);
  assert.match(problems({ "files[]": "read-tree" }, schema).join(), /are taken away/u);
  assert.match(problems({ toFolder: "write, named title" }, schema).join(), /"title", which is not one of its inputs/u);
  assert.deepEqual(problems({ "files[]": "read-tree, write-tree if isMove", toFolder: "write, named name" }, schema), []);
  assert.deepEqual(problems({ toFolder: "write, own names" }, schema), []);
});
