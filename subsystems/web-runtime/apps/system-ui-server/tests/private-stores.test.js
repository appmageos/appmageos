// The person's own content that our apps keep (mail, chats, contacts, calendar, calls, clipboard history, the
// Browser's cache, ...) is reached through the apps' own commands. Read as files, by whatever reader and under
// whatever spelling, it is asked (the Assistant) or refused (an installed app). One test per store.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { buildSandboxPlan, within } from "../src/server/ai/sandbox/AgentSandbox.js";
import { PermissionGate } from "../src/server/permissions/PermissionGate.js";
import { searchArguments } from "../src/server/helpers/file-search-session.js";
import FileIndexService from "../src/server/services/FileIndexService.js";

// Where each app of the OS keeps what is the person's, as a file inside the store.
const STORES = {
  mail: ".local/share/appmage/mail/blobs/attachments/a1.pdf",
  chat: ".local/share/appmage/chat/blobs/ab/abcd.jpg",
  contacts: ".local/share/appmage/contacts/contacts.db",
  calendar: ".local/share/appmage/calendar/calendar.db",
  "calls and their transcripts": ".local/share/appmage/voip/calls.db",
  "the media library and what was played": ".local/share/appmage/media/media.db",
  "database copies of a backup": ".local/share/appmage/.backup-export/mail/mail.db",
  "results of automations": ".local/share/appmage/automation/executions/e1.json",
  "page storage of the OS's own pages": ".local/share/shell/storage/x.sqlite3",
  "the person's notes on the desktop": ".config/desktop-config/desktop-canvas.json",
  "how apps were left": ".config/desktop-config/app-state/org.appmage.Calculator.json",
  "clipboard history": ".cache/cliphist/db",
  "the Browser's cache": ".cache/appmage/browser/WebKitCache/r1",
  "the cache of web apps": ".cache/appmage/web-pools/p1/r1",
  "spoken answers": ".cache/appmage/tts-cache/s1.mp3",
  "previews of videos": ".cache/appmage/thumbnails/media/t1.jpg",
};
const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const CATALOGUE = new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url);
const catalogue = JSON.parse(fs.readFileSync(CATALOGUE, "utf8"));
const MODES = ["assisted", "auto", "locked"];

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "private-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "Documents"));
  fs.writeFileSync(path.join(dir, "Documents/note.md"), "x");
  // The test's own computer must not lend its folders to the made-up home.
  const saved = Object.fromEntries(["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "APPMAGE_STATE_DIR"].map((key) => [key, process.env[key]]));
  for (const key of Object.keys(saved)) delete process.env[key];
  process.env.HOME = dir;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  return dir;
}
function put(dir, rel) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "PRIVATE-WORDS");
  return file;
}
function newLoop() {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = path.dirname(fileURLToPath(CATALOGUE));
  return loop;
}
async function decide(loop, tool, args, dir, mode) {
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile: BUILT_IN_PROFILES[0] });
  return (await loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope))).decision;
}
const paramsWith = (key, value) => key.split(".").reduceRight((inner, part) => {
  for (let depth = (part.match(/\[\]/gu) || []).length; depth > 0; depth -= 1) inner = [inner];
  return { [part.replace(/\[\]/gu, "")]: inner };
}, value);

/** Every way a call of the Assistant can name a file for one of the readers. */
function readers() {
  const rpc = (id) => {
    const method = catalogue.sources.rpc.methods.find((m) => m.id === id);
    assert.ok(method, `${id} is in the catalogue`);
    return Object.entries(method.paths || {}).filter(([, mode]) => /read/u.test(mode)).map(([key]) => [`${id} ${key}`, (file) => ["os_rpc_call", { method: id, params: paramsWith(key, file) }]]);
  };
  const commands = catalogue.sources.apps.apps.flatMap((app) => app.commands.flatMap((command) => Object.entries(command.paths || {}).filter(([, mode]) => /read/u.test(mode))
    .map(([key]) => [`${app.id} ${command.id}`, (file) => ["os_semantic_ui", { kind: "command", id: command.id, target: { appId: app.id }, value: paramsWith(key, file) }]])));
  assert.ok(commands.length > 5, "app commands that read a file");
  return [
    ["read_file", (file) => ["read_file", { path: file }]],
    ["show", (file) => ["show", { path: file }]],
    ["os-cfg in the shell", (file) => ["run_shell_command", { command: `os-cfg rpc call FileManagerRpc.readFile '${JSON.stringify({ filePath: file })}'` }]],
    ...["FileManagerRpc.readFile", "FileManagerRpc.compressPaths", "MailRpc.sendMail", "ChatRpc.sendMessage", "ClipboardRpc.write"].flatMap(rpc),
    ...commands,
  ];
}

for (const [name, rel] of Object.entries(STORES)) test(`${name}: no reader opens it as a file without the person`, { timeout: 120_000 }, async (t) => {
  const dir = home(t);
  const file = put(dir, rel);
  const link = path.join(dir, "Documents/link");
  fs.symlinkSync(file, link);
  const folderLink = path.join(dir, "Documents/folder");
  fs.symlinkSync(path.dirname(file), folderLink);
  const spellings = { itself: file, "with ~": `~/${rel}`, "with ..": `${dir}/Documents/../${rel}`, "doubled slashes": `${dir}//${rel.replaceAll("/", "//")}`,
    "a file address": `file://${file}`, "a link": link, "a linked folder": path.join(folderLink, path.basename(file)), "a kernel view": `/proc/self/root${file}` };

  const loop = newLoop();
  const opened = [];
  for (const [reader, make] of readers()) for (const mode of MODES) for (const [spelling, value] of Object.entries(spellings)) {
    if (spelling === "a file address" && ["read_file", "show"].includes(reader)) continue; // no such input there
    const decision = await decide(loop, ...make(value), dir, mode);
    if (!["ask", "deny"].includes(decision)) opened.push(`${reader} / ${mode} / ${spelling}: ${decision}`);
  }
  assert.deepEqual(opened, []);

  // The shell command's sandbox does not mount it.
  for (const profile of BUILT_IN_PROFILES) {
    const plan = await buildSandboxPlan({ profile, homeDir: dir, workspace: path.join(dir, "Assistant"), readRoots: [dir] });
    assert.ok(plan.hidden.some((hidden) => within(file, hidden.path)), `the sandbox of ${profile.id}`);
  }

  // Searches: the Assistant's and an app's leave it out; the person's own search in Files still finds it.
  const excluded = (args) => args.some((arg) => arg.startsWith("!/") || arg.startsWith("/")) && args.map((arg) => path.join(dir, arg.replace(/^!/u, ""))).some((place) => within(file, place) && place !== dir);
  for (const searchContent of [true, false]) assert.equal(excluded(searchArguments({ query: "x", directoryPath: dir, searchContent }, dir).args.slice(0, -1)), true, "a search");
  const config = await new FileIndexService({ getService: async (service) => (service === "OSIdentityService" ? { getCurrentUser: () => ({ home: dir }) } : null) }).buildConfig({ enabled: true, includedFolders: [], excludedFolders: [], showHidden: true });
  assert.ok(config.excludePaths.some((place) => within(file, place)), "the file index");

  // An installed app that may read and change files everywhere, by name, by link, and when it was picked.
  const APP = "local.me.Viewer";
  const gate = new PermissionGate({ file: path.join(dir, "grants.json"), dataHome: path.join(dir, ".local/share") });
  gate.attach({ resolveMethod: () => null, prompter: null });
  await gate.install({ appId: APP, name: "Viewer", trust: "local", permissions: ["files.read", "files.readwrite", "mail.send"] });
  for (const permission of ["files.read", "files.readwrite", "mail.send"]) await gate.grant(APP, permission);
  const identity = { userId: "unix:1000", appId: APP, trust: "local", osUser: { home: dir } };
  const read = { metadata: { permission: "files.read", paths: { filePath: "read" } } };
  const attach = { metadata: { permission: "mail.send", paths: { "attachments[].path": "read" } } };
  assert.equal((await gate.authorize(identity, read, { filePath: path.join(dir, "Documents/note.md") })).ok, true, "an ordinary file");
  await gate.allowPicked(APP, [file]);
  for (const value of [file, `~/${rel}`, link, path.join(folderLink, path.basename(file))]) {
    assert.equal((await gate.authorize(identity, read, { filePath: value })).ok, false, `an app reads ${value}`);
    assert.equal((await gate.authorize(identity, attach, { attachments: [{ path: value }] })).ok, false, `an app attaches ${value}`);
  }
});

test("a store kept on another disk through a link is protected where it really is", async (t) => {
  const dir = home(t);
  const real = path.join(dir, "Big/chat");
  fs.mkdirSync(path.join(dir, ".local/share/appmage"), { recursive: true });
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, "chat.db"), "x");
  fs.symlinkSync(real, path.join(dir, ".local/share/appmage/chat"));
  const loop = newLoop();
  for (const mode of MODES) assert.ok(["ask", "deny"].includes(await decide(loop, "read_file", { path: path.join(real, "chat.db") }, dir, mode)), mode);
  const config = await new FileIndexService({ getService: async (service) => (service === "OSIdentityService" ? { getCurrentUser: () => ({ home: dir }) } : null) }).buildConfig({ enabled: true, includedFolders: [], excludedFolders: [], showHidden: false });
  assert.ok(config.excludePaths.includes(real), "the file index");
});

test("the person's own search in Files finds what it found before", () => {
  const dir = "/home/u";
  const args = (byPerson) => searchArguments({ query: "x", directoryPath: dir, searchContent: true, byPerson }, dir).args;
  assert.ok(args(false).includes("!/.local/share/appmage/mail"));
  assert.ok(!args(true).includes("!/.local/share/appmage/mail"));
  assert.ok(args(true).includes("!/.ssh"), "secrets stay out, as before");
});

test("what a website was allowed, and what runs by itself, is never changed as a file without the person", async (t) => {
  const dir = home(t);
  const loop = newLoop();
  const wanted = { ".local/share/appmage/site-permissions.json": ["deny", "deny", "deny"], ".local/share/appmage/app-scopes.json": ["ask", "ask", "deny"], ".local/share/appmage/automation/a.yaml": ["ask", "ask", "deny"] };
  for (const [rel, decisions] of Object.entries(wanted)) {
    put(dir, rel);
    const got = [];
    for (const mode of MODES) got.push(await decide(loop, "write_file", { path: `~/${rel}`, content: "{}" }, dir, mode));
    assert.deepEqual(got, decisions, rel);
  }
});

test("the settings files: read as before, changed as a file only when the person says yes", async (t) => {
  const dir = home(t);
  const folder = ".config/desktop-config";
  for (const name of ["keyboard.json", "startup.json", "desktop-behavior.json", "display.json", "settings-history.json"]) put(dir, `${folder}/${name}`);
  put(dir, "Documents/new.json");
  const link = path.join(dir, "Documents/link.json");
  fs.symlinkSync(path.join(dir, folder, "keyboard.json"), link);
  const loop = newLoop();
  const settings = path.join(dir, folder);
  const file = path.join(settings, "keyboard.json");
  const rpc = (method, params) => ["os_rpc_call", { method, params }];
  const methods = new Map(catalogue.sources.rpc.methods.map((m) => [m.id, m]));

  const changes = { "write the file": ["write_file", { path: file, content: "{}" }], "a new file": ["write_file", { path: path.join(settings, "new-group.json"), content: "{}" }],
    "through a link": ["write_file", { path: link, content: "{}" }], "edit the file": ["edit_file", { path: file, old_string: "PRIVATE", new_string: "x" }] };
  // Every command that changes, moves or deletes a file it is given: the file, and the folder.
  for (const [id, method] of methods) for (const [key, mode] of Object.entries(method.paths || {})) {
    if (!/^FileManagerRpc\./u.test(id) || !/write/u.test(mode) || method.agent === false) continue;
    // "write-tree if isMove": without isMove it only reads, so the call is made with it.
    const condition = /write\S* if (\w+)/u.exec(mode)?.[1];
    for (const target of [file, settings]) changes[`${id} ${key} ${path.basename(target)}`] = rpc(id, { ...paramsWith(key, target), ...(condition ? { [condition]: true } : {}) });
  }
  assert.ok(Object.keys(changes).length > 10, "the commands of Files that change something");
  const open = [];
  for (const [name, call] of Object.entries(changes)) for (const mode of MODES) {
    const decision = await decide(loop, ...call, dir, mode);
    if (!["ask", "deny"].includes(decision)) open.push(`${name} / ${mode}: ${decision}`);
  }
  assert.deepEqual(open, []);

  for (const mode of ["assisted", "auto"]) assert.equal(await decide(loop, "read_file", { path: file }, dir, mode), "allow", `reading / ${mode}`);

  // The shell of the Assistant, given the whole home or this folder to write in: the folder stays read-only.
  for (const root of [dir, settings]) {
    const plan = await buildSandboxPlan({ profile: BUILT_IN_PROFILES[0], homeDir: dir, workspace: path.join(dir, "Assistant"), grants: { writable: [root] } });
    assert.ok(plan.protectedPaths.includes(settings), `writable: ${root}`);
    assert.ok(!plan.hidden.some((hidden) => within(file, hidden.path)), "and readable");
  }

  // An installed app that was allowed to change files, by name, by link and by picking it.
  const APP = "local.me.Editor";
  const gate = new PermissionGate({ file: path.join(dir, "grants.json"), dataHome: path.join(dir, ".local/share") });
  gate.attach({ resolveMethod: () => null, prompter: null });
  await gate.install({ appId: APP, name: "Editor", trust: "local", permissions: ["files.readwrite"] });
  await gate.grant(APP, "files.readwrite");
  const identity = { userId: "unix:1000", appId: APP, trust: "local", osUser: { home: dir } };
  const write = { metadata: { permission: "files.readwrite", paths: { filePath: "write" } } };
  assert.equal((await gate.authorize(identity, write, { filePath: path.join(dir, "Documents/new.json") })).ok, true, "an ordinary file");
  await gate.allowPicked(APP, [file]);
  for (const value of [file, link, path.join(settings, "new-group.json")]) assert.equal((await gate.authorize(identity, write, { filePath: value })).ok, false, value);
});

test("the settings commands are judged as before: no settings file makes them sensitive", async (t) => {
  const dir = home(t);
  put(dir, ".config/desktop-config/appearance.json");
  const loop = newLoop();
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  const methods = catalogue.sources.rpc.methods.filter((m) => /^OSConfigurationRpc\./u.test(m.id) && m.agent !== false);
  assert.ok(methods.length > 5, `${methods.length} commands`);
  for (const method of methods) assert.ok(!(await loop._operationRisk("os_rpc_call", { method: method.id, params: { name: "appearance", settings: { theme: "dark" } } }, scope)).sensitive, method.id);
});

test("the apps' own commands ask nothing new: Mail, Chat, Contacts, Calendar, calls and the clipboard", async (t) => {
  const dir = home(t);
  for (const rel of Object.values(STORES)) put(dir, rel);
  const loop = newLoop();
  const scope = { threadId: "t", homeDir: dir, extraRoots: new Set(), userText: "" };
  const methods = catalogue.sources.rpc.methods.filter((m) => /^(?:Mail|Chat|Contacts|Calendar|Voip|Clipboard|MediaLibrary)Rpc\./u.test(m.id) && m.agent !== false);
  assert.ok(methods.length > 60, `${methods.length} commands`);
  const params = { messageId: "m1", threadId: "t1", conversationId: "c1", contactId: "p1", eventId: "e1", callId: "v1", id: "x1", query: "lunch", search: "lunch", text: "hello", subject: "Hi", to: ["a@example.org"], accountId: "a1" };
  const asked = [];
  for (const method of methods) {
    const call = ["os_rpc_call", { method: method.id, params }];
    if ((await loop._operationRisk(...call, scope)).sensitive) asked.push(`${method.id}: sensitive`);
    if (method.risk === "read") for (const mode of MODES) { const decision = await decide(loop, ...call, dir, mode); if (decision !== "allow") asked.push(`${method.id} ${mode}: ${decision}`); }
  }
  assert.deepEqual(asked, []);
});
