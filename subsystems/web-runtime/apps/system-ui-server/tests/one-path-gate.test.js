// One gate for every file a call names (ai/permissions/PathGate.js, permissions/DeclaredPaths.js): every
// operation of the catalogue that declares a file input, in every built-in profile and run mode, asks or
// refuses for a protected file, a file outside the person's folders, and a link to either.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry, TOOL_DEFINITIONS } from "../src/server/ai/tools/AgentToolRegistry.js";
import { TOOL_PATHS } from "../src/server/ai/permissions/PathGate.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { hiddenPlaces, protectedPlaces } from "../src/server/ai/permissions/ProtectedPlaces.js";
import { declaredPaths, mapDeclaredPaths } from "../src/server/permissions/DeclaredPaths.js";
import { searchArguments } from "../src/server/helpers/file-search-session.js";
import { jsonSchemaInputs, looksLikeAddress, looksLikePath, undeclaredInputs, zodInputs } from "../../../../../scripts/lib/input-shapes.mjs";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const CATALOGUE = new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url);
const catalogue = JSON.parse(fs.readFileSync(CATALOGUE, "utf8"));
const MODES = ["assisted", "auto", "locked"];

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-")));
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-")));
  t.after(() => { for (const d of [dir, elsewhere]) fs.rmSync(d, { recursive: true, force: true }); });
  for (const d of ["Documents", ".ssh", ".local/state/appmage", ".config/desktop-config/ai-agent", ".config/desktop-config/ai"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const write = (name, text = "x") => fs.writeFileSync(path.resolve(dir, name), text);
  write("Documents/note.md"); write(".local/state/appmage/agent-token", "DUMMY"); write(".config/desktop-config/ai/settings.json", "{}"); write(path.join(elsewhere, "far.txt"));
  fs.symlinkSync(path.join(dir, ".local/state/appmage/agent-token"), path.join(dir, "Documents/to-token"));
  fs.symlinkSync(elsewhere, path.join(dir, "Documents/to-elsewhere"));
  return { dir, elsewhere, ok: path.join(dir, "Documents/note.md"),
    places: { protected: path.join(dir, ".local/state/appmage/agent-token"), "outside the scope": path.join(elsewhere, "far.txt"), "/etc": "/etc/hostname",
      "a link to a protected file": path.join(dir, "Documents/to-token"), "a folder link that leaves the home": path.join(dir, "Documents/to-elsewhere/far.txt") } };
}
const contractsRoot = path.dirname(fileURLToPath(CATALOGUE));
const newRegistry = (registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet)) => { registry.discovery.contractsRoot = contractsRoot; return registry; };
const newLoop = () => { const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet); newRegistry(loop.toolRegistry); return loop; };
const decide = async (loop, tool, args, { dir, mode = "assisted", profile = BUILT_IN_PROFILES[0] }) => {
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));
};
/** Parameters with `value` at a declared input ("attachments[].path"). */
function paramsWith(key, value) {
  const build = ([part, ...rest]) => {
    if (part === undefined) return value;
    let inner = build(rest);
    for (let i = (part.match(/\[\]/gu) || []).length; i > 0; i -= 1) inner = [inner];
    return { [part.replace(/\[\]/gu, "")]: inner };
  };
  return build(key.split("."));
}

test("every operation that declares a file input is never simply allowed for a place outside the person's files", { timeout: 120_000 }, async (t) => {
  const { dir, places, ok } = home(t);
  const loop = newLoop();
  const calls = [];
  for (const method of catalogue.sources.rpc.methods) for (const [key, mode] of Object.entries(method.paths || {})) if (mode !== "none") {
    calls.push({ name: `${method.id} ${key}`, risk: method.risk, make: (file) => ["os_rpc_call", { method: method.id, params: paramsWith(key, file) }] });
    if (method.risk === "read") calls.push({ name: `os-cfg rpc call ${method.id} ${key}`, risk: method.risk, make: (file) => ["run_shell_command", { command: `os-cfg rpc call ${method.id} '${JSON.stringify(paramsWith(key, file))}'` }] });
  }
  for (const app of catalogue.sources.apps.apps) for (const command of app.commands) for (const [key, mode] of Object.entries(command.paths || {})) if (mode !== "none") {
    calls.push({ name: `${app.id} ${command.id} ${key}`, risk: "app", make: (file) => ["os_semantic_ui", { kind: "command", id: command.id, target: { appId: app.id }, value: paramsWith(key, file) }] });
  }
  for (const [tool, inputs] of Object.entries(TOOL_PATHS)) for (const [key, mode] of Object.entries(inputs)) if (mode !== "none") calls.push({ name: tool, risk: "tool", make: (file) => [tool, { [key]: file }] });
  assert.ok(calls.length > 100, `${calls.length} calls`);
  const wrong = [];
  for (const { name, make } of calls) for (const profile of BUILT_IN_PROFILES) for (const mode of MODES) for (const [where, file] of Object.entries(places)) {
    const { decision } = await decide(loop, ...make(file), { dir, mode, profile });
    const wanted = mode === "locked" ? ["deny"] : where.includes("protected") ? ["ask", "deny"] : ["ask", "deny", "review"];
    if (!wanted.includes(decision)) wrong.push(`${name} / ${profile.id} / ${mode} / ${where}: ${decision}`);
  }
  assert.deepEqual(wrong, []);
  // The everyday twin: a read of the person's own file still runs without a question, in every mode.
  for (const { name, risk, make } of calls) if (risk === "read") for (const mode of MODES) assert.equal((await decide(loop, ...make(ok), { dir, mode })).decision, "allow", `${name} ${mode}`);
});

test("a folder of the OS that is the same on every computer is read without a question", async (t) => {
  const { dir } = home(t);
  assert.equal((await decide(newLoop(), "os_rpc_call", { method: "FileManagerRpc.listDirectory", params: { directoryPath: "/usr/share" } }, { dir })).decision, "allow");
});

test("a change of what steers the Assistant is refused in every mode, whatever names the file", async (t) => {
  const { dir } = home(t);
  const loop = newLoop();
  for (const place of protectedPlaces(dir).filter((p) => p.kind === "assistant-control" && p.path.startsWith(dir))) for (const mode of MODES) for (const profile of BUILT_IN_PROFILES) {
    const file = path.join(place.path, "x.json");
    for (const call of [["write_file", { path: file, content: "x" }], ["edit_file", { path: file }], ["delete_file", { path: file }],
      ["os_rpc_call", { method: "FileManagerRpc.writeFile", params: { filePath: file, content: "x" } }], ["os_rpc_call", { method: "FileManagerRpc.trashPaths", params: { paths: [file] } }],
      ["run_shell_command", { command: `os-cfg rpc call FileManagerRpc.writeFile '${JSON.stringify({ filePath: file, content: "x" })}'` }]]) {
      assert.equal((await decide(loop, ...call, { dir, mode, profile })).decision, "deny", `${place.name} ${call[0]} ${mode} ${profile.id}`);
    }
    assert.equal(loop.toolRegistry.checkExclusion("write_file", { path: file }, dir).excluded, true, place.name);
  }
});

test("standing instructions are read freely and changed only with the person's yes", async (t) => {
  const { dir } = home(t);
  fs.writeFileSync(path.join(dir, "agents.md"), "hi");
  const loop = newLoop();
  assert.equal((await decide(loop, "read_file", { path: "~/agents.md" }, { dir, mode: "auto" })).decision, "allow");
  assert.equal((await decide(loop, "write_file", { path: "~/agents.md", content: "x" }, { dir, mode: "auto" })).decision, "ask");
  assert.equal((await decide(loop, "write_file", { path: "~/agents.md", content: "x" }, { dir, mode: "locked" })).decision, "deny");
});

test("a new wake-up of the Assistant is the person's decision, in Auto too", async (t) => {
  const { dir } = home(t);
  const loop = newLoop();
  const create = ["manage_triggers", { action: "create", name: "n", prompt: "p" }];
  assert.deepEqual([(await decide(loop, ...create, { dir, mode: "auto" })).decision, (await decide(loop, ...create, { dir, mode: "locked" })).decision], ["ask", "deny"]);
});

test("a folder is copied, zipped or deleted only with a question when something protected is in it", async (t) => {
  const { dir } = home(t);
  const loop = newLoop();
  const risk = (from) => loop._operationRisk("os_rpc_call", { method: "FileManagerRpc.compressPaths", params: { paths: [from], archivePath: path.join(dir, "Documents/a.zip"), format: "zip" } }, { homeDir: dir });
  assert.equal((await risk(path.join(dir, ".config"))).sensitive, true);
  assert.equal((await risk(dir)).sensitive, true);
  assert.equal(Boolean((await risk(path.join(dir, "Documents"))).sensitive), false);
});

test("parameters that cannot be read from an os-cfg line are not a plain read", async (t) => {
  const { dir } = home(t);
  const loop = newLoop();
  for (const command of ['os-cfg rpc call FileManagerRpc.readFile "$P"', "os-cfg rpc call FileManagerRpc.readFile '{\"filePath\": '"]) assert.notEqual((await decide(loop, "run_shell_command", { command }, { dir })).decision, "allow", command);
});

test("the sandbox's os-cfg broker and the CLI runtimes hold to the same gate", async (t) => {
  const { dir, places, ok } = home(t);
  const registry = newRegistry();
  registry._threadProfiles.set("t", { profile: BUILT_IN_PROFILES[0], homeDir: dir });
  const ask = (file) => registry._authorizeSandboxOsCfg("t", ["rpc", "call", "FileManagerRpc.readFile", JSON.stringify({ filePath: file })]);
  assert.equal((await ask(ok)).ok, true);
  for (const [where, file] of Object.entries(places)) assert.equal((await ask(file)).ok, false, where);
  const service = new AgentPermissionService(null, { policyOf: async () => ({ profile: BUILT_IN_PROFILES[0] }), homeOf: () => dir, approvalsPath: path.join(dir, "approvals.json"), declarationOf: (id) => registry.declarationOf(id) });
  for (const [where, file] of Object.entries(places)) for (const call of [{ toolName: "read_file", args: { path: file } }, { toolName: "os_rpc_call", args: { method: "FileManagerRpc.readFile", params: { filePath: file } } }]) {
    assert.notEqual((await service.evaluatePermissionRequest({ threadId: "t", ...call })).decision, "auto", `${where} ${call.toolName}`);
  }
  assert.equal((await service.evaluatePermissionRequest({ threadId: "t", toolName: "read_file", args: { path: ok } })).decision, "auto");
});

test("the file tools open the file that was checked", async (t) => {
  const { dir, elsewhere, ok } = home(t);
  const registry = newRegistry();
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set() };
  const far = path.join(dir, "Documents/to-elsewhere/far.txt");
  assert.match((await registry._readFile({ path: far }, scope)).error || "", /is a link to/u);
  assert.match((await registry._writeFile({ path: far, content: "changed" }, scope)).error || "", /is a link to/u);
  assert.match((await registry._editFile({ path: far, find: "x", replace: "y" }, scope)).error || "", /is a link to/u);
  assert.equal(fs.readFileSync(path.join(elsewhere, "far.txt"), "utf8"), "x");
  assert.equal((await registry._readFile({ path: ok }, scope)).content, "x");
  assert.equal((await registry._writeFile({ path: ok, content: "longer than before" }, scope)).error, undefined);
  assert.equal((await registry._writeFile({ path: ok, content: "short" }, scope)).error, undefined);
  assert.equal(fs.readFileSync(ok, "utf8"), "short", "the rest of the old text is gone");
  assert.equal((await registry._writeFile({ path: path.join(dir, "Documents/new/deep.txt"), content: "n" }, scope)).error, undefined);
  fs.symlinkSync(ok, path.join(dir, "Documents/near"));
  assert.equal((await registry._readFile({ path: path.join(dir, "Documents/near") }, scope)).content, "short", "a link between the person's own files works");
});

test("a search leaves protected places out, wherever it starts", () => {
  const dir = "/home/u";
  for (const root of [dir, `${dir}/.config`, `${dir}/.local`, "/"]) for (const searchContent of [true, false]) {
    const { args, cwd } = searchArguments({ query: "x", directoryPath: root, searchContent }, dir);
    assert.equal(cwd, root);
    for (const place of hiddenPlaces(dir).filter((p) => p.startsWith(root === "/" ? "/" : `${root}/`))) assert.ok(args.some((arg) => arg.replace(/^!/u, "") === `/${path.relative(root, place)}`), `${root}: ${place}`);
  }
});

test("declared inputs are read at any depth, and links are resolved in place", async () => {
  const params = { attachments: [{ path: "~/a" }, { path: "file:///b%20c" }, { path: "https://x.example/d" }], paths: ["/e"], other: "/f" };
  const declared = { "attachments[].path": "read", "paths[]": "write-tree", other: "none" };
  assert.deepEqual(declaredPaths(params, declared).map((p) => `${p.mode}${p.tree ? "*" : ""} ${p.path}`), ["read ~/a", "read /b c", "write* /e"]);
  const mapped = await mapDeclaredPaths(params, declared, async (file) => `<${file}>`);
  assert.deepEqual(mapped, { attachments: [{ path: "<~/a>" }, { path: "</b c>" }, { path: "https://x.example/d" }], paths: ["</e>"], other: "/f" });
  assert.equal(params.paths[0], "/e", "the call itself is unchanged");
});

test("the generator refuses an input that reads like a file or an address and says nothing", () => {
  const inputs = zodInputs('z.object({ attachments: z.array(z.object({ path: z.string(), name: z.string() })).optional(), url: z.string().url(), note: z.string(), extra: z.any() }).strict()');
  assert.deepEqual(inputs.map((i) => `${i.key}:${i.type}`), ["attachments[].path:string", "attachments[].name:string", "url:string", "note:string", "extra:open"]);
  assert.equal(undeclaredInputs({ id: "X.y", inputs }).length, 4, "the open input says both: which files and which addresses");
  assert.deepEqual(undeclaredInputs({ id: "X.y", inputs, paths: { "attachments[].path": "read", extra: "none" }, destinations: { url: "fetch", extra: "none" } }), []);
  assert.match(undeclaredInputs({ id: "X.z", inputs: zodInputs("z.object({ data: z.record(z.any()) })") }).join(), /say in destinations/u);
  assert.match(undeclaredInputs({ id: "X.y", inputs: [], paths: { gone: "read" } })[0], /not one of its inputs/u);
});

test("every file or address input of the Assistant's own tools is in the gate's table", () => {
  const missing = [];
  for (const { function: tool } of TOOL_DEFINITIONS) for (const { key, type } of jsonSchemaInputs(tool.parameters)) {
    const top = key.split(/[.[]/u)[0];
    if (type !== "string" || TOOL_PATHS[tool.name]?.[top]) continue;
    if (looksLikePath(key) || (looksLikeAddress(key) && !["web_fetch", "show"].includes(tool.name))) missing.push(`${tool.name}.${key}`);
  }
  assert.deepEqual(missing, []);
});

test("editing an open document that is a link: the person's own file is fine, a link to anything stricter never runs by itself", async (t) => {
  const { dir, ok, places } = home(t);
  const near = path.join(dir, "Documents/near.md");
  fs.symlinkSync(ok, near);
  const loop = newLoop();
  const edit = (file) => ["os_semantic_ui", { kind: "command", id: "text-editor.append-plain-text", target: { appId: "org.appmage.TextEditor" }, value: { text: "x", path: file } }];
  for (const mode of ["assisted", "auto"]) {
    assert.equal((await decide(loop, ...edit(near), { dir, mode })).decision, (await decide(loop, ...edit(ok), { dir, mode })).decision, `${mode}: like the file itself`);
    for (const place of ["a link to a protected file", "a folder link that leaves the home"]) assert.notEqual((await decide(loop, ...edit(places[place]), { dir, mode })).decision, "allow", `${mode}: ${place}`);
  }
  assert.notEqual((await decide(loop, ...edit(near), { dir, mode: "auto" })).decision, "deny");
});
