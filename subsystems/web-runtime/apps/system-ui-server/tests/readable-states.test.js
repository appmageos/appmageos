// What an app shows as its state (open files, tabs, settings) can be found and read by the Assistant only when the state says
// what it holds: a private kind, or why it holds nothing private, and whose words its answer is made of (app-spec 11.3.3).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { state } from "../src/client/core/ComponentCapabilities.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";
import { SOURCES, sourceOf } from "../src/server/ai/permissions/PrivateReads.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { narrowProfile } from "../src/server/ai/subagents/SubAgentScope.js";
import UiControllerService from "../src/server/services/UiControllerService.js";
import UiControllerRpc from "../src/server/rpc/UiControllerRpc.js";
import { UiController } from "../src/client/core/UiController.js";
import { AppCommandTarget } from "../src/server/ai/catalogue/AppCommandTarget.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { buildCatalogue } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

const root = path.resolve(import.meta.dirname, "../../../../..");
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const none = { none: "names of the open files, never what is in them" };
const empty = { type: "object", additionalProperties: false };
const says = (id, more) => ({ id, description: `Read what ${id} shows on the screen`, inputSchema: empty, ...more });
const refused = { code: "STATE_NOT_FOR_AGENTS" };

const BROWSER = "org.appmage.Browser", EDITOR = "org.appmage.TextEditor", MAIL = "org.appmage.Mail";
const apps = [
  { id: BROWSER, commands: [{ ...says("browser.history.search"), risk: "read", private: "history" }], states: [says("browser.tabs", { private: "history", returns: "others" }), says("browser.settings", { private: none, returns: "own" })] },
  { id: EDITOR, commands: [], states: [says("text-editor.state", { private: none, returns: "others" })] },
  { id: MAIL, commands: [], states: [says("mail.state")] },
];
const reading = (appId, id, input) => ["os_semantic_ui", { kind: "command", id: "app.state.read", target: { appId }, value: { id, ...(input ? { input } : {}) } }];
const overRpc = (appId, id) => ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target: { appId }, operation: { kind: "command", id: "app.state.read", value: { id } } } }];
const PAGE = ["web_fetch", { url: "https://www.example.com/a" }, { url: "https://www.example.com/a", content: "words" }];
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set() };

function makeLoop(mode = "assisted") {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.readShard = async (kind) => (kind === "apps" ? { apps } : { methods: [{ id: "UiControllerRpc.executeSemantic", risk: "local-write" }] });
  loop.toolRegistry.discovery.shellStates = async () => [says("desktop.panel.state", { private: none, returns: "others" })];
  loop.policyByThread.set("t", { ...GLOBAL_POLICY_DEFAULTS, mode, profile: BUILT_IN_PROFILES[0] });
  return loop;
}
const decide = async (loop, [tool, args]) => loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));

test("the page gives an agent no state that doesn't say what it holds; the desktop's own parts still read it", () => {
  const contract = new ApplicationContract();
  const of = (id, more) => ({ ...says(id, more), read: () => ({ tabs: 2 }) });
  contract.addFeature({ id: "f", states: [of("a.silent"), of("a.half", { private: none }), of("a.told", { private: none, returns: "own" })] });
  for (const actor of ["assistant", "automation"]) {
    assert.throws(() => contract.read("a.silent", {}, { actor }), refused);
    assert.throws(() => contract.read("a.half", {}, { actor }), refused);
    assert.deepEqual(contract.read("a.told", {}, { actor }).value, { tabs: 2 });
  }
  assert.deepEqual(contract.read("a.silent").value, { tabs: 2 });
});

test("a declaration says both things, or is refused", () => {
  const make = (more) => () => state({ id: "a.state", description: "Read it", ...more }, () => ({}));
  for (const more of [{ private: "history" }, { returns: "own" }, { private: { none: "no" }, returns: "own" }, { private: "none", returns: "own" }, { private: none, returns: "mine" }, { intents: ["what is open"] }]) assert.throws(make(more), { code: "INVALID_DEFINITION" }, JSON.stringify(more));
  for (const more of [{}, { private: "history", returns: "others" }, { private: none, returns: "own", intents: ["what is open"] }]) assert.doesNotThrow(make(more), JSON.stringify(more));
});

test("a state without a declaration is not in the catalogue, and the catalogue says so", async () => {
  const built = buildCatalogue({ apps });
  assert.deepEqual(built.entries.filter((e) => e.source === "app-state").map((e) => e.id), [`app:${BROWSER}:browser.settings`, `app:${BROWSER}:browser.tabs`, `app:${EDITOR}:text-editor.state`]);
  assert.deepEqual(built.coverage.statesNotListed, [`${MAIL}:mail.state`]);
  for (const wrong of [{ private: "secrets", returns: "own" }, { private: none }, { returns: "own" }, { private: { none: "" }, returns: "own" }]) {
    assert.throws(() => buildCatalogue({ apps: [{ id: EDITOR, commands: [], states: [says("a.state", wrong)] }] }), /State a\.state: /u, JSON.stringify(wrong));
  }
  const catalogue = await new AgentCatalogue({ document: built }).load();
  assert.equal(catalogue.get(`app:${MAIL}:mail.state`) ?? null, null);
  assert.ok(!catalogue.find("read what mail.state shows", { limit: 10 }).entries.some((e) => e.id.includes("mail.state")));
});

test("do opens a state that is listed, in the window that is there, and no other", async () => {
  const registry = createCommandRegistry({ catalogue: new AgentCatalogue({ document: buildCatalogue({ apps }) }) });
  const target = { surface: "app:text-editor", appId: EDITOR, windowInstanceId: "w", controllerInstanceId: "c", generation: 1 };
  const asked = [];
  const ctx = { appTarget: async (...args) => { asked.push(args); return { target }; } };
  const told = await registry.resolve({ cmd: `do app:${EDITOR}:text-editor.state`, args: {} }, ctx);
  assert.deepEqual(told.ops?.map((op) => op.args), [{ target, kind: "command", id: "app.state.read", value: { id: "text-editor.state", input: {} } }]);
  assert.deepEqual(asked, [[EDITOR, "app.state.read", null, { state: "text-editor.state" }]]);
  const silent = await registry.resolve({ cmd: `do app:${MAIL}:mail.state`, args: {} }, ctx);
  assert.equal(silent.ops, undefined);
  assert.equal(asked.length, 1);

  const launched = [];
  const appServer = (targets) => ({ getService: async (name) => (name === "UiControllerService" ? { allTargets: () => targets } : { launchApp: async (id) => launched.push(id) }) });
  const open = { ...target, readinessPhase: "ready", commands: [{ id: "app.state.read", stateIds: ["text-editor.state"] }] };
  assert.equal((await new AppCommandTarget(appServer([open])).resolve(EDITOR, "app.state.read", { state: "text-editor.state" })).target.surface, "app:text-editor");
  await assert.rejects(new AppCommandTarget(appServer([])).resolve(EDITOR, "app.state.read", { state: "text-editor.state" }), { code: "APP_NOT_OPEN" });
  assert.deepEqual(launched, []);
});

test("a private state asks exactly like the command of its kind, on both ways to it", { timeout: 120_000 }, async () => {
  const command = ["os_semantic_ui", { kind: "command", id: "browser.history.search", target: { appId: BROWSER }, value: { query: "tea" } }];
  for (const mode of ["assisted", "auto", "locked"]) for (const userText of ["summarize www.example.com/a", "which pages did I visit about tea?"]) {
    const answers = [];
    for (const call of [command, reading(BROWSER, "browser.tabs"), overRpc(BROWSER, "browser.tabs")]) {
      const loop = makeLoop(mode);
      await loop.openTrail("t", { userText });
      await loop._noteRead("t", ...PAGE);
      const { decision, privateRead } = await decide(loop, call);
      answers.push({ decision, privateRead });
    }
    assert.deepEqual(answers[1], answers[0], `${mode}: ${userText}`);
    assert.deepEqual(answers[2].privateRead, answers[0].privateRead, `${mode}, over the RPC: ${userText}`);
    if (userText.startsWith("summarize")) assert.deepEqual(answers[0].privateRead, { kind: "history", source: "example.com" });
  }
});

test("what a state answers marks the conversation by whose words it holds", async () => {
  const declarationOf = (id) => makeLoop().toolRegistry.declarationOf(id);
  const from = (call) => sourceOf(...call, { ok: true, data: { value: {} } }, { declarationOf });
  assert.equal(await from(reading(BROWSER, "browser.tabs")), SOURCES.history);
  assert.equal(await from(reading(EDITOR, "text-editor.state")), SOURCES.file);
  assert.equal(await from(reading(BROWSER, "browser.settings")), null);
  assert.ok(await from(reading(MAIL, "mail.state")), "a state that says nothing counts as somebody else's");
  assert.ok(await from(reading("com.example.notes", "notes.state")), "an installed app's state is somebody else's");
});

test("an installed app's states are not listed", async () => {
  const { catalogueFor } = await import("../src/server/app-runtime/AppCommands.js");
  const listed = JSON.stringify(catalogueFor({ id: "com.example.notes", name: "Notes", commands: [], states: [says("notes.state", { private: none, returns: "own" })] }) ?? null);
  assert.ok(!listed.includes("notes.state"));
});

// Every state an agent may read: the private kind it holds (or "none", with the reason at the state), and whose words it answers with.
const READABLE = {
  // private kind history; words of others
  "browser.bookmarks": ["history", "others"],
  "browser.downloads": ["history", "others"],
  "browser.site-permissions": ["history", "others"],
  "browser.state": ["history", "others"],
  "browser.tabs": ["history", "others"],
  // nothing private; words of others
  "appcenter.catalog": ["none", "others"],
  "appcenter.state": ["none", "others"],
  "appcenter.tasks": ["none", "others"],
  "camera.state": ["none", "others"],
  "desktop.panel.state": ["none", "others"],
  "desktop.widgets.state": ["none", "others"],
  "draw.elements": ["none", "others"],
  "draw.tabs": ["none", "others"],
  "files.state": ["none", "others"],
  "machines.inventory": ["none", "others"],
  "machines.state": ["none", "others"],
  "office.state": ["none", "others"],
  "open-with.state": ["none", "others"],
  "photos.folder": ["none", "others"],
  "photos.slideshow": ["none", "others"],
  "photos.state": ["none", "others"],
  "photos.tabs": ["none", "others"],
  "playback.state": ["none", "others"],
  "print-queue.jobs": ["none", "others"],
  "print-queue.printers": ["none", "others"],
  "scanner.devices": ["none", "others"],
  "scanner.state": ["none", "others"],
  "screenshot.edit.state": ["none", "others"],
  "screenshot.state": ["none", "others"],
  "studio.preview.frame": ["none", "others"],
  "studio.preview.state": ["none", "others"],
  "studio.state": ["none", "others"],
  "studio.timeline.state": ["none", "others"],
  "task-manager.list": ["none", "others"],
  "text-editor.state": ["none", "others"],
  "workspace.content": ["none", "others"],
  // nothing private; our own words
  "browser.profiles": ["none", "own"],
  "browser.settings": ["none", "own"],
  "calculator.state": ["none", "own"],
  "desktop.system-icons.state": ["none", "own"],
  "settings.panels": ["none", "own"],
  "settings.state": ["none", "own"],
  "task-manager.performance": ["none", "own"],
  // private kind terminal; words of others
  "terminal.state": ["terminal", "others"],
  "terminal.tabs": ["terminal", "others"],
};
// Read through the commands that ask, or never: messages, calls, people, events, passwords, what was copied, the text of a document.
const CLOSED = [/^(?:mail|chat|phone|contacts|calendar|wallet)\./u, /^terminal\.request$/u, /^text-editor\.buffer$/u];

let found = null;
/** Every state and command the client code declares, and every guide: { states: Map, texts: [[where, text]] }. */
const everything = () => (found ||= (async () => {
  const files = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/client/*.js"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 24 }).trim().split("\n");
  const states = new Map(), texts = [];
  for (const file of files) {
    if (!/\b(?:state|command)\(\{/u.test(await readFile(path.join(root, file), "utf8"))) continue;
    const { states: read, commands } = await extractComponentCapabilities(path.join(root, file), root);
    for (const one of read) states.set(one.id, one);
    for (const one of [...read, ...commands]) texts.push([one.id, JSON.stringify([one.description, one.intents, one.inputSchema])]);
  }
  const { rpc, cli } = JSON.parse(await readFile(path.join(root, "project/agent-contracts/generated/catalogue.json"), "utf8")).sources;
  for (const one of [...rpc.methods, ...cli.commands]) texts.push([one.id || one.path, String(one.description || "")]);
  const guides = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/docs/*.md", "project/docs/ai-agent/*.md", "project/docs/user/*.md"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 24 }).trim().split("\n");
  // project/docs/user/apps is written from the apps' own docs.
  for (const file of guides.filter((one) => !one.startsWith("project/docs/user/apps/"))) texts.push([file, await readFile(path.join(root, file), "utf8")]);
  return { states, texts };
})());

test("exactly these states can be read, each with its kind and whose words it holds", { timeout: 120_000 }, async () => {
  const { states } = await everything();
  const told = [...states.values()].filter((one) => one.private !== undefined || one.returns !== undefined);
  assert.deepEqual(Object.fromEntries(told.map((one) => [one.id, [typeof one.private === "string" ? one.private : "none", one.returns]]).sort()), Object.fromEntries(Object.entries(READABLE).sort()));
  for (const one of told) if (typeof one.private !== "string") assert.ok(one.private.none.length >= 20, one.id);
  const closed = [...states.keys()].filter((id) => CLOSED.some((which) => which.test(id)));
  assert.ok(closed.length >= 10, "the closed ones exist");
  assert.deepEqual(closed.filter((id) => READABLE[id]), []);
});

test("no description and no guide sends an agent to a state it can't read", { timeout: 120_000 }, async () => {
  const { states, texts } = await everything();
  const closed = [...states.keys()].filter((id) => !READABLE[id]);
  const names = (text) => closed.filter((id) => new RegExp(`(?<![\\w.:-])${id.replaceAll(".", "\\.")}(?![\\w-]|\\.\\w)`, "u").test(text));
  assert.deepEqual(names("Read mail.state first."), ["mail.state"], "the check sees a name");
  assert.deepEqual(texts.flatMap(([where, text]) => names(text).filter((id) => id !== where).map((id) => `${where}: ${id}`)), []);
});

/** A window with its page, as the server sees it: the real service, the real page controller, the real contract. */
function desktopWith(appId, surface, states, commands = []) {
  const page = Object.create(UiController.prototype);
  Object.assign(page, { commands: new Map(), controls: new Map(), instanceId: "c1", generation: 1, runtimeContext: () => ({ appId, controllerInstanceId: "c1", generation: 1, readinessPhase: "ready" }) });
  const contract = new ApplicationContract();
  contract.addFeature({ id: "f", states, commands });
  contract.connectUi({ registerCommand: (one) => { page.commands.set(one.id, one); return () => page.commands.delete(one.id); } });
  const service = Object.create(UiControllerService.prototype);
  const socket = { id: "s1", emit: async (_event, { requestId, steps, actor }) => {
    let result;
    try { result = { ok: true, value: await page.executeSemantic(steps[0], actor || null) }; } catch (error) { result = { ok: false, code: error.code, error: error.message }; }
    service.pending.get(requestId)?.resolve({ ok: result.ok, generation: 1, results: [result] });
  } };
  const target = { socket, appId, surface, windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1, readinessPhase: "ready", controls: [], commands: [...page.commands.values()].map((one) => page.commandState([one.id, one])) };
  Object.assign(service, { clients: new Map([["s1", target]]), externalTargets: new Map(), generations: new Map([[`${surface}\0w1`, { controllerInstanceId: "c1", generation: 1 }]]), pending: new Map() });
  const rpc = Object.create(UiControllerRpc.prototype);
  rpc.appServer = { getService: async () => service };
  const loop = makeLoop();
  loop.toolRegistry.appServer = { getService: async (name) => (name === "UiControllerService" ? service : null) };
  const where = { surface, appId, windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1 };
  const run = (id, value) => ({ kind: "command", id, value });
  return {
    tool: (id, value, more = {}) => runAsAgent(() => loop.toolRegistry._osSemanticUi({ target: where, ...run(id, value) }, { ...scope, ...more })),
    overRpc: (id, value, context) => rpc.executeSemantic({ target: { appId }, operation: run(id, value) }, context),
    asAgent: (id, value, actor) => runAsAgent(() => rpc.executeSemantic({ target: { appId }, operation: run(id, value) }, {}), actor),
    service, where,
  };
}

test("mail and chats: the state is refused on every way an agent has, and the person's own surfaces read it", async () => {
  for (const [appId, surface, id] of [[MAIL, "app:mail", "mail.state"], ["org.appmage.Chat", "app:chat", "chat.state"]]) {
    const declared = (await everything()).states.get(id);
    const { private: kind, returns, description, inputSchema } = declared;
    const at = desktopWith(appId, surface, [{ id, description, inputSchema, ...(kind ? { private: kind } : {}), ...(returns ? { returns } : {}), read: () => ({ unread: 3 }) }]);
    const value = { id };
    assert.equal((await at.tool("app.state.read", value)).code, "STATE_NOT_FOR_AGENTS", `${id}: ui act and do`);
    const answers = { "os rpc": at.asAgent("app.state.read", value), "a stored workflow": at.asAgent("app.state.read", value, "automation"),
      "its os-cfg": at.overRpc("app.state.read", value, { actor: "assistant" }), "a program that is no page": at.overRpc("app.state.read", value, { identity: { page: false } }) };
    for (const [way, answer] of Object.entries(answers)) assert.equal((await answer).results[0].code, "STATE_NOT_FOR_AGENTS", `${id}: ${way}`);
    for (const context of [{ identity: { page: true } }, {}]) assert.equal((await at.overRpc("app.state.read", value, context)).results[0].value.result.value.unread, 3, `${id}: the person's own surface`);
  }
  // Installed apps and the login screen reach no window at all.
  const source = await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/rpc/UiControllerRpc.js"), "utf8");
  const methods = source.match(/@rpcMethod\(\{[^\n]*/gu);
  assert.ok(methods.length >= 4 && methods.every((one) => one.includes('permission: "system-only"') && !one.includes("loginScreen")));
});

test("a read that worked says so, on both ways", async () => {
  const at = desktopWith(EDITOR, "app:text-editor", [{ ...says("text-editor.state", { private: none, returns: "others" }), read: () => ({ tabs: [] }) }]);
  const { ok, data } = await at.tool("app.state.read", { id: "text-editor.state" });
  assert.deepEqual([ok, data.stateId, data.value], [true, "text-editor.state", { tabs: [] }]);
  const { value } = (await at.asAgent("app.state.read", { id: "text-editor.state" })).results[0];
  assert.deepEqual([value.verification.supported, value.verification.passed], [true, true]);
});

test("a helper and a stored workflow get no more than the Assistant", async () => {
  const loop = makeLoop();
  loop.policyByThread.set("helper", { ...GLOBAL_POLICY_DEFAULTS, mode: "assisted", profile: narrowProfile(BUILT_IN_PROFILES[0], {}) });
  await loop.openTrail("helper", { userText: "look at it", userSource: "task" });
  await loop._noteRead("helper", ...PAGE);
  const call = reading(BROWSER, "browser.tabs"), its = { ...scope, threadId: "helper" };
  const { decision, privateRead } = await loop._decide(...call, its, await loop._operationRisk(...call, its));
  assert.deepEqual([decision, privateRead], ["ask", { kind: "history", source: "example.com" }]);
  const { privateKindsOf } = await import("../src/server/ai/permissions/PrivateReads.js");
  const declarationOf = (id) => loop.toolRegistry.declarationOf(id);
  for (const one of [call, overRpc(BROWSER, "browser.tabs")]) assert.deepEqual(await privateKindsOf(...one, { declarationOf }), ["history"], "a workflow is approved for the same kind");
  // A part of an app shown by the desktop names no app: the state counts as every state of that name.
  assert.deepEqual(await privateKindsOf("os_semantic_ui", { kind: "command", id: "app.state.read", target: { surface: "shell:x" }, value: { id: "browser.tabs" } }, { declarationOf }), ["history"]);
});

// What an app job needs an id for: the Assistant reads the state and gives the command what it read.
const JOBS = [
  ["org.appmage.Draw", "draw.tabs", { tabs: [{ id: "a", document: "a:4" }] }, "draw.canvas.clear", (v) => ({ document: v.tabs[0].document })],
  ["org.appmage.Photos", "photos.tabs", { tabs: [{ id: "a", document: "a:4" }] }, "photos.tab.close", (v) => ({ document: v.tabs[0].document })],
  ["org.appmage.Scanner", "scanner.state", { document: { pages: [{ id: "p1" }] } }, "scanner.page.remove", (v) => ({ pageId: v.document.pages[0].id })],
  ["org.appmage.Machines", "machines.inventory", { rows: [{ id: "m1" }] }, "machines.component.start", (v) => ({ componentId: v.rows[0].id })],
  ["org.appmage.AppCenter", "appcenter.tasks", { tasks: [{ id: "t1" }] }, "appcenter.task.cancel", (v) => ({ taskId: v.tasks[0].id })],
  [BROWSER, "browser.downloads", { downloads: [{ id: "d1" }] }, "browser.download.cancel", (v) => ({ id: v.downloads[0].id })],
  ["org.appmage.Studio", "studio.state", { tabs: [{ id: "s1" }] }, "studio.job.cancel", (v) => ({ jobId: v.tabs[0].id })],
];
test("jobs that take an id from a state still run, as the Assistant", async () => {
  const { states } = await everything();
  for (const [appId, stateId, shown, commandId, inputOf] of JOBS) {
    const { private: kind, returns, description } = states.get(stateId);
    const ran = [], input = inputOf(shown), properties = Object.fromEntries(Object.keys(input).map((name) => [name, { type: "string" }]));
    const at = desktopWith(appId, `app:${appId.split(".").pop().toLowerCase()}`, [{ id: stateId, description, inputSchema: empty, private: kind, returns, read: () => shown }],
      [{ id: commandId, description: "Do the job", risk: "local-write", inputSchema: { type: "object", additionalProperties: false, properties }, execute: (given) => { ran.push(given); return { done: true }; }, verify: () => ({ passed: true }) }]);
    const read = await at.tool("app.state.read", { id: stateId });
    assert.equal(read.ok, true, `${stateId}: ${read.error}`);
    assert.equal((await at.tool(commandId, inputOf(read.data.value))).ok, true, commandId);
    assert.deepEqual(ran, [input], commandId);
  }
});
