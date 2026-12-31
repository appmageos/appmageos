import test, { mock } from "node:test";
import assert from "node:assert/strict";
import PtySessionService from "../../system-ui-server/src/server/services/PtySessionService.js";
import { AgentToolRegistry } from "../../system-ui-server/src/server/ai/tools/AgentToolRegistry.js";
import { OsTerminalApp } from "../src/client/components/OsTerminalApp.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { TerminalSurface } from "../../system-ui-server/src/client/components/terminal/TerminalSurface.js";
import { TerminalPanel } from "../../system-ui-server/src/client/components/terminal/TerminalPanel.js";
import { TerminalModel } from "../src/client/TerminalModel.js";
import { terminalComponent } from "./helpers/terminal-component-fixture.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { captureRestoreBaseline, restoreBaseline } from "../../../../../scripts/test/terminal-live-contract.mjs";

test("live qualification preserves existing shell layout and refuses dormant or replaced baseline sessions", async () => {
  const sessions = [{ id: "user-shell", restoreKey: "user-restore", closeBehavior: "keep-until-logout" }];
  const saved = { version: 1, activeSessionId: "user-shell", activeRestoreKey: "user-restore", sessions: [{ restoreKey: "user-restore" }] };
  const writes = [];
  const rpc = async (method, input) => method.endsWith("listSessions") ? sessions : method.endsWith("getRestoreState") ? saved : writes.push(input);
  const baseline = await captureRestoreBaseline(rpc);
  await restoreBaseline(rpc, baseline);
  assert.deepEqual(writes, [{ sessionIds: ["user-shell"], activeSessionId: "user-shell" }]);
  sessions.push({ id: "unrelated-new-shell", restoreKey: "new", closeBehavior: "keep-until-logout" });
  await assert.rejects(restoreBaseline(rpc, baseline), /changed session membership/u);
  assert.equal(writes.length, 1, "changed membership must refuse before a write");
  await assert.rejects(captureRestoreBaseline(rpc), /dormant or changed restore descriptors/u);
  sessions.pop(); saved.activeSessionId = "retired";
  await assert.rejects(captureRestoreBaseline(rpc), /saved active shell is not live/u);
});

// ---- harness: a fake panel that uses the REAL safe-state projection and the REAL rename path -------------------------------------
const SECRET = "SECRET-STREAM-TOKEN";
class FakePanel {
  constructor({ sessions, profiles, settings } = {}) {
    this.sessions = sessions || [{ id: "s1", title: "bash", titleLocked: false, profile: "default", streamToken: SECRET, backlog: "SECRET-SHELL-OUTPUT" }];
    this.activeId = this.sessions[0]?.id ?? null;
    this.profiles = profiles || [{ id: "default", label: "Default" }, { id: "plain", label: "Plain" }];
    this.settings = settings || { closeBehavior: "keep-until-logout", renderer: "auto", tabsOrientation: "horizontal", defaultProfile: "default", restoreLastSession: false };
    this.persisted = { ...this.settings };
    this.handlers = new Map();
    this.searchBar = { hidden: true };
    this.surfaceComponent = { terminal: {}, focus() {} };
    this.scrollback = 12; this.selection = false; this.counter = 1; this.rpcCalls = []; this.prompted = [];
    this.config = {};
  }
  on(name, handler) { (this.handlers.get(name) || this.handlers.set(name, new Set()).get(name)).add(handler); }
  off(name, handler) { this.handlers.get(name)?.delete(handler); }
  emit(name, data) { for (const handler of [...(this.handlers.get(name) || [])]) handler(data); }
  handlerCount() { return [...this.handlers.values()].reduce((sum, set) => sum + set.size, 0); }
  t(text) { return text; }
  getSafeState() { return TerminalPanel.prototype.getSafeState.call(this); }
  publicSession(session) { return TerminalPanel.prototype.publicSession.call(this, session); }
  getState() { return TerminalPanel.prototype.getState.call(this); }
  refreshTabs() {}
  async persistOrder() {}
  async rpc(method, params) {
    this.rpcCalls.push([method, params]);
    if (method === "TerminalRpc.getSettings") return { ...this.persisted };
    if (method === "TerminalRpc.setSessionTitle") return { title: params.title ?? "bash", titleLocked: params.locked };
    return null;
  }
  async newTab(options = {}) {
    const session = { id: `s${++this.counter}`, title: "bash", titleLocked: false, profile: options.profile || this.settings.defaultProfile, streamToken: SECRET };
    this.sessions.push(session); this.activeId = session.id; this.emit("sessionsChanged", this.getState()); return session;
  }
  async selectTab(id) { if (this.sessions.some(item => item.id === id)) { this.activeId = id; this.emit("activeSessionChanged", {}); } }
  async closeTab(id, { endProgram = false } = {}) {
    if (this.running?.[id] && !endProgram) throw Object.assign(new Error("running"), { code: "PROGRAM_RUNNING", program: this.running[id] });
    const index = this.sessions.findIndex(item => item.id === id);
    if (index < 0) return;
    this.lastClose = { sessionId: id, shell: this.closeShell || { state: "exited", exitCode: 0 }, descendants: "not-verified" };
    this.sessions.splice(index, 1);
    if (!this.sessions.length) { await this.newTab(); return; }
    if (id === this.activeId) this.activeId = this.sessions[Math.min(index, this.sessions.length - 1)].id;
    this.emit("sessionsChanged", this.getState());
  }
  async setTabTitle(id, title) { return TerminalPanel.prototype.setTabTitle.call(this, id, title); }
  async resetTabTitle(id) { const session = this.sessions.find(item => item.id === id); if (session) { session.titleLocked = false; session.title = "bash"; this.emit("sessionsChanged", this.getState()); } }
  async renameTab(id, currentTitle) { return TerminalPanel.prototype.renameTab.call(this, id, currentTitle); }
  promptDialog(message, options) { this.prompted.push(options); return Promise.resolve(this.nextPrompt); }
  clear() { this.scrollback = 0; }
  scrollbackLines() { return this.scrollback; }
  toggleSearch(show) { this.searchBar.hidden = !show; this.emit("searchChanged", { open: show }); }
  find(query) { this.selection = query === "needle"; return this.selection; }
  hasSelection() { return this.selection; }
  async updateSettings(patch) { this.settings = { ...this.settings, ...patch }; if (!this.failPersist) this.persisted = { ...this.persisted, ...patch }; this.emit("settingsChanged", this.settings); return this.settings; }
  openTabSearch() {}
  async moveTab(id, index) { return TerminalPanel.prototype.moveTab.call(this, id, index); }
  async sendInput(sessionId, data) { this.sent = [...(this.sent || []), [sessionId, data]]; return this.refuseInput ? { accepted: false } : { accepted: true }; }
  async copy() { if (this.clipboardRefused) throw new Error("The request is not allowed by the user agent"); this.copied = true; return this.selection; }
  async paste() { if (this.clipboardRefused) throw new Error("The request is not allowed by the user agent"); this.pasted = true; return true; }
  destroy() {}
}
function build(options) {
  const panel = new FakePanel(options);
  let live = true;
  const opened = [];
  const domain = new TerminalModel({ panel, isLive: () => live, openWindow: async () => { opened.push(true); } });
  const component = terminalComponent(domain);
  const commands = component.applicationContract;
  return { panel, domain, commands, component, opened, kill: () => { live = false; } };
}
const state = commands => commands.read("terminal.state", {}).value;
const run = (commands, id, input = {}) => commands.execute(id, input);
const code = expected => error => error.code === expected;

function appFor({ panel, commands }) {
  const app = Object.create(OsTerminalApp.prototype);
  const hotkeys = new Map();
  let menu = null;
  Object.assign(app, { panel, commands, applicationContract: commands, log: { warn() {} }, t: text => text, destroyed: false,
    registerHotkey: (name, _combo, _label, handler) => hotkeys.set(name, handler), setMenuModel: model => { menu = model; } });
  return { app, hotkeys, menu: () => menu };
}
const flatten = items => items.flatMap(item => [item, ...flatten(item.children || [])]);

test("inherited Terminal tab commands use the existing panel contract and verify actual state", async () => {
  const fixture = build();
  const { app } = appFor(fixture), registered = new Map();
  const syncTabs = () => { app.tabs = fixture.panel.sessions.map(item => ({ id: item.id })); app.activeTabId = fixture.panel.activeId; };
  Object.assign(app, { config: { tabsEnabled: true }, _agentTabCommandCleanups: [],
    uiController: { registerCommand(descriptor) { registered.set(descriptor.id, descriptor); return () => registered.delete(descriptor.id); } },
    selectTab(id) { fixture.panel.selectTab(id); syncTabs(); },
    async _addTabCallback() { await fixture.commands.execute("terminal.new-tab", {}); syncTabs(); }
  });
  syncTabs();
  app.installAgentTabCommands();
  const create = registered.get("app.tab.new"), select = registered.get("app.tab.select");
  const added = await create.run({});
  assert.equal(create.verify({}, added).passed, true);
  assert.equal(fixture.panel.sessions.length, 2);
  const selected = await select.run("s1");
  assert.equal(select.verify("s1", selected).passed, true);
  assert.equal(state(fixture.commands).activeSessionId, "s1");
  assert.throws(() => select.run("missing"), { code: "TAB_NOT_FOUND" });
  app._addTabCallback = async () => {};
  assert.equal(create.verify({}, await create.run({})).passed, false, "no-op dispatch cannot verify creation");
  for (const cleanup of app._agentTabCommandCleanups) cleanup();
  assert.equal(registered.size, 0);
});

test("Terminal helper extraction matches all eighteen runtime schemas and passive model startup", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const file = fileURLToPath(new URL("../src/client/components/OsTerminalApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(file, root, { packageRoot: fileURLToPath(new URL("../src/client", import.meta.url)) });
  const app = terminalComponent();
  assert.equal(app.panel, null);
  assert.equal(app.model.ready, false);
  assert.deepEqual(app.terminalState().sessions, []);
  const description = app.applicationContract.describe();
  assert.equal(extracted.commands.length, 15);
  assert.equal(extracted.states.length, 3);
  for (const item of [...extracted.commands, ...extracted.states]) {
    const runtime = [...description.commands, ...description.states].find(row => row.id === item.id);
    assert.deepEqual(runtime.inputSchema, item.inputSchema, item.id);
  }
  app.destroy();
});

test("Terminal contract describes strict, bounded commands and one state", () => {
  const { commands } = build();
  const description = commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), [
    "terminal.clipboard.paste.request", "terminal.find", "terminal.find.set-open", "terminal.input.send", "terminal.new-tab", "terminal.scrollback.clear",
    "terminal.selection.copy.request", "terminal.settings.set", "terminal.tab.close", "terminal.tab.move", "terminal.tab.rename", "terminal.tab.reset-title",
    "terminal.tab.select", "terminal.window.new", "terminal.zoom"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["terminal.request", "terminal.state", "terminal.tabs"]);
  for (const item of [...description.commands, ...description.states]) {
    assert.equal(item.inputSchema.additionalProperties, false, item.id);
    assert.ok(item.description.length > 20, item.id);
  }
  // Clipboard content and shell output are never agent data: copy/paste are approval REQUESTS (no content field) and input.send is confirmed, bounded and returns no output.
  for (const id of ["terminal.selection.copy.request", "terminal.clipboard.paste.request"]) assert.deepEqual(description.commands.find(item => item.id === id).inputSchema.properties ?? {}, {}, `${id} accepts no content`);
  assert.deepEqual(Object.keys(description.commands.find(item => item.id === "terminal.input.send").inputSchema.properties).sort(), ["confirm", "enter", "sessionId", "text"]);
});

test("terminal.zoom takes one of three directions and reports the size it checked", async () => {
  const { commands, panel } = build();
  let size = 13;
  panel.zoom = direction => (size = direction === "reset" ? 13 : size + (direction === "in" ? 1 : -1));
  panel.fontSize = () => size;
  const done = await run(commands, "terminal.zoom", { direction: "in" });
  assert.equal(done.result.fontSize, 14);
  await assert.rejects(run(commands, "terminal.zoom", { direction: "huge" }));
  assert.equal(size, 14);
});

test("terminal.state is bounded and never exposes tokens, output, or the search text", async () => {
  const { commands, panel } = build();
  panel.sessions = Array.from({ length: 80 }, (_, index) => ({ id: `s${index}`, title: "t".repeat(900), titleLocked: index % 2 === 0, profile: "p".repeat(200), streamToken: SECRET, backlog: "SECRET-SHELL-OUTPUT" }));
  panel.activeId = "s3";
  panel.settings = { closeBehavior: 42, renderer: { nested: true }, tabsOrientation: null, defaultProfile: "x".repeat(500), restoreLastSession: "yes" };
  await run(commands, "terminal.find", { query: "needle" });
  const json = JSON.stringify(commands.read("terminal.state", {}));
  assert.ok(!json.includes(SECRET) && !json.includes("SECRET-SHELL-OUTPUT") && !json.includes("needle"), "no secrets or query text in state");
  const value = state(commands);
  assert.equal(value.sessions.length, 64);
  assert.ok(value.sessions.every(item => item.title.length <= 256 && (item.profile === null || item.profile.length <= 64)));
  assert.equal(value.settings.closeBehavior, null, "wrong-typed persisted values become null, not echoed objects");
  assert.equal(value.settings.renderer, null);
  assert.equal(value.settings.restoreLastSession, false);
  assert.ok(value.settings.defaultProfile.length <= 64);
  assert.ok(json.length < 65_536);
});

test("new-tab creates and verifies a tab, validates the profile before any mutation, and returns no token", async () => {
  const { commands, panel } = build();
  const outcome = await run(commands, "terminal.new-tab", {});
  assert.equal(outcome.verification.passed, true);
  assert.match(outcome.result.sessionId, /^s\d+$/u);
  assert.ok(!JSON.stringify(outcome).includes(SECRET));
  const withProfile = await run(commands, "terminal.new-tab", { profile: "plain" });
  assert.equal(withProfile.result.profile, "plain");
  const before = panel.sessions.length;
  await assert.rejects(run(commands, "terminal.new-tab", { profile: "nope" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.new-tab", { profile: "x".repeat(65) }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.new-tab", { cwd: "/etc" }), code("INVALID_COMMAND_INPUT"), "unknown properties are rejected");
  assert.equal(panel.sessions.length, before, "rejected input mutated nothing");
});

test("exact-target commands fail structurally for unknown tabs, replaced panels and unready panels", async () => {
  const fixture = build();
  const { commands, panel } = fixture;
  for (const [id, input] of [["terminal.tab.close", { sessionId: "ghost" }], ["terminal.tab.select", { sessionId: "ghost" }], ["terminal.tab.rename", { sessionId: "ghost", title: "x" }], ["terminal.tab.reset-title", { sessionId: "ghost" }]])
    await assert.rejects(run(commands, id, input), error => ["TARGET_NOT_FOUND", "CONTROL_NOT_ACTIONABLE"].includes(error.code), id);
  assert.equal(panel.sessions.length, 1, "unknown ids closed nothing");
  fixture.kill();
  await assert.rejects(run(commands, "terminal.new-tab", {}), error => ["STALE_TARGET", "CONTROL_NOT_ACTIONABLE"].includes(error.code));
  assert.equal(state(commands).ready, false, "a replaced panel reads as not ready, never as the old tabs");
  const unready = build();
  unready.panel.surfaceComponent.terminal = null;
  await assert.rejects(run(unready.commands, "terminal.tab.close", { sessionId: "s1" }), error => ["TARGET_NOT_READY", "CONTROL_NOT_ACTIONABLE"].includes(error.code));
});

test("closing and selecting tabs: exact ids, last-tab replacement, wrapping relative selection", async () => {
  const { commands, panel } = build();
  await run(commands, "terminal.new-tab"); await run(commands, "terminal.new-tab");
  assert.equal(panel.sessions.length, 3);
  const wrapped = await run(commands, "terminal.tab.select", { relative: "next" });
  assert.equal(wrapped.result.activeSessionId, "s1", "next from the last tab wraps to the first");
  assert.equal((await run(commands, "terminal.tab.select", { relative: "previous" })).result.activeSessionId, "s3");
  assert.equal((await run(commands, "terminal.tab.select", { sessionId: "s2" })).verification.passed, true);
  await assert.rejects(run(commands, "terminal.tab.select", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.tab.select", { sessionId: "s2", relative: "next" }), code("INVALID_COMMAND_INPUT"));
  const closed = await run(commands, "terminal.tab.close", { sessionId: "s2" });
  assert.equal(closed.verification.passed, true);
  assert.ok(!state(commands).sessions.some(item => item.id === "s2"));
  assert.deepEqual(closed.result.shell, { state: "exited", exitCode: 0 });
  assert.equal(closed.result.descendants, "not-verified");
  assert.equal(closed.verification.evidence.descendants, "not-verified");
  await run(commands, "terminal.tab.close", { sessionId: "s1" });
  const last = await run(commands, "terminal.tab.close", { sessionId: "s3" });
  assert.ok(last.result.replacementSessionId, "closing the last tab opens a fresh shell, as the human UI does");
  assert.equal(state(commands).sessions.length, 1);
});

test("close reports the helper-observed shell scope separately: a still-running or unknown shell never fails the tab close and descendants are never claimed", async () => {
  for (const [shell, expected, exitCode] of [[{ state: "still-running" }, "still-running", null], [{ state: "unknown" }, "unknown", null], [{ state: "bogus", exitCode: "x" }, "unknown", null], [{ state: "exited", exitCode: 3 }, "exited", 3]]) {
    const { commands, panel } = build();
    await run(commands, "terminal.new-tab");
    panel.closeShell = shell;
    const closed = await run(commands, "terminal.tab.close", { sessionId: "s2" });
    assert.equal(closed.verification.passed, true, `tab close passes for shell state ${shell.state}: it only asserts the tab and session scope`);
    assert.deepEqual(closed.result.shell, { state: expected, exitCode });
    assert.equal(closed.verification.evidence.shell, expected);
    assert.equal(closed.result.descendants, "not-verified");
    assert.equal(closed.verification.evidence.descendants, "not-verified");
  }
});

test("a tab with a running program: the command refuses and names it; endProgram closes", async () => {
  const { commands, panel } = build();
  await run(commands, "terminal.new-tab");
  panel.running = { s2: "make" };
  await assert.rejects(run(commands, "terminal.tab.close", { sessionId: "s2" }), error => error.code === "PROGRAM_RUNNING" && /"make"/u.test(error.message));
  assert.equal(panel.sessions.length, 2);
  assert.equal((await run(commands, "terminal.tab.close", { sessionId: "s2", endProgram: true })).verification.passed, true);
});

test("a person closing a tab is asked once about its program; only the yes closes it, an idle tab just closes", async () => {
  const { panel, component } = build();
  await panel.newTab();
  const closed = [];
  const running = [{ sessionId: "s2", title: "build", program: "make", endsWithWindow: false }];
  let asked = 0, answer = "cancel";
  Object.assign(component, { panel, t: text => text, askRunning: async () => { asked += 1; return answer; },
    rpc: async (method, { sessionIds }) => { assert.equal(method, "TerminalRpc.runningPrograms"); return running.filter(item => sessionIds.includes(item.sessionId)); },
    executeCommand: async (id, input) => { closed.push([id, input]); } });
  assert.deepEqual(await Promise.all([component.closeTab("s2"), component.closeTab("s2")]), [false, false]);
  assert.equal(asked, 1);
  assert.deepEqual(closed, []);
  answer = "close";
  assert.equal(await component.closeTab("s2"), true);
  assert.equal(await component.closeTab("s1"), true);
  assert.deepEqual(closed, [["terminal.tab.close", { sessionId: "s2", endProgram: true }], ["terminal.tab.close", { sessionId: "s1" }]]);
  assert.equal(asked, 2);
});

test("rename validates the title at the domain boundary; reset only applies to locked titles", async () => {
  const { commands } = build();
  await assert.rejects(run(commands, "terminal.tab.reset-title", { sessionId: "s1" }), code("CONTROL_NOT_ACTIONABLE"));
  const renamed = await run(commands, "terminal.tab.rename", { sessionId: "s1", title: "  build logs  " });
  assert.equal(renamed.result.title, "build logs");
  assert.equal(renamed.verification.passed, true);
  assert.equal(state(commands).sessions[0].titleLocked, true);
  for (const bad of ["", "   ", "has\nnewline", "bell\u0007", "t".repeat(257)])
    await assert.rejects(run(commands, "terminal.tab.rename", { sessionId: "s1", title: bad }), error => error.code === "INVALID_COMMAND_INPUT", JSON.stringify(bad.slice(0, 12)));
  assert.equal(state(commands).sessions[0].title, "build logs", "rejected titles changed nothing");
  const reset = await run(commands, "terminal.tab.reset-title", { sessionId: "s1" });
  assert.equal(reset.verification.passed, true);
  assert.equal(state(commands).sessions[0].titleLocked, false);
});

test("clear, find and the find bar report independently checked results", async () => {
  const { commands, panel } = build();
  assert.equal((await run(commands, "terminal.scrollback.clear")).verification.passed, true);
  assert.equal(panel.scrollback, 0);
  panel.scrollback = 5; panel.clear = () => {};   // a clear that silently does nothing must be caught by the independent probe
  await assert.rejects(run(commands, "terminal.scrollback.clear"), code("VERIFICATION_FAILED"));
  assert.equal((await run(commands, "terminal.find.set-open", { open: true })).verification.passed, true);
  assert.equal(state(commands).searchOpen, true);
  assert.equal((await run(commands, "terminal.find.set-open", { open: false })).result.open, false);
  const hit = await run(commands, "terminal.find", { query: "needle", direction: "previous" });
  assert.deepEqual([hit.result.found, hit.result.selected, hit.verification.passed], [true, true, true]);
  const miss = await run(commands, "terminal.find", { query: "absent" });
  assert.deepEqual([miss.result.found, miss.result.selected, miss.verification.passed], [false, false, true]);
  for (const bad of ["", "   ", "x\u0000y"]) await assert.rejects(run(commands, "terminal.find", { query: bad }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.find", { query: "q", direction: "sideways" }), code("INVALID_COMMAND_INPUT"));
});

test("settings are validated, persisted and verified against the server copy, not the panel cache", async () => {
  const { commands, panel } = build();
  const ok = await run(commands, "terminal.settings.set", { renderer: "dom", tabsOrientation: "vertical", defaultProfile: "plain", restoreLastSession: true });
  assert.equal(ok.verification.passed, true);
  assert.deepEqual(state(commands).settings, { closeBehavior: "keep-until-logout", renderer: "dom", tabsOrientation: "vertical", defaultProfile: "plain", restoreLastSession: true });
  const before = JSON.stringify(panel.settings);
  for (const bad of [{}, { renderer: "crt" }, { closeBehavior: "never" }, { defaultProfile: "ghost" }, { restoreLastSession: "yes" }, { theme: "dark" }])
    await assert.rejects(run(commands, "terminal.settings.set", bad), code("INVALID_COMMAND_INPUT"), JSON.stringify(bad));
  assert.equal(JSON.stringify(panel.settings), before, "rejected settings changed nothing");
  panel.failPersist = true;   // server did not keep the change although the panel cache did
  await assert.rejects(run(commands, "terminal.settings.set", { renderer: "webgl" }), code("VERIFICATION_FAILED"));
});

test("new-window is dispatched but honestly unverified; commands are serialized", async () => {
  const { commands, opened } = build();
  const outcome = await run(commands, "terminal.window.new");
  assert.deepEqual([opened.length, outcome.verification.supported], [1, false]);
  const slow = new Promise(resolve => setImmediate(resolve));
  const first = run(commands, "terminal.new-tab");
  await assert.rejects(run(commands, "terminal.new-tab"), code("COMMAND_BUSY"));
  await first; await slow;
});

test("state subscriptions fire on panel changes and are disposed with the component", async () => {
  const { commands, panel, component } = build();
  const base = commands.sequence;
  panel.emit("sessionsChanged", {}); panel.emit("settingsChanged", {}); panel.emit("searchChanged", {});
  assert.equal(commands.sequence, base + 3 * commands.describe().states.length);
  assert.ok(panel.handlerCount() > 0);
  for (let index = 0; index < 50; index++) {   // repeated attach/detach must not accumulate listeners
    const again = terminalComponent(new TerminalModel({ panel, isLive: () => true, openWindow: async () => {} }));
    again.destroy();
  }
  component.destroy();
  assert.equal(panel.handlerCount(), 0);
  assert.throws(() => commands.read("terminal.state", {}), code("CONTRACT_CLOSED"));
});

test("human menu items execute the same contract commands with schema-valid inputs", async () => {
  const fixture = build();
  const { app, menu } = appFor(fixture);
  await fixture.panel.newTab();
  app.refreshMenu();
  for (const item of flatten(menu())) OsAppShellBase.prototype.bindMenuCommand.call(app, item);
  const bound = flatten(menu()).filter(item => item.commandId);
  const ids = new Set(bound.map(item => item.commandId));
  for (const id of ["terminal.new-tab", "terminal.window.new", "terminal.tab.reset-title", "terminal.tab.select", "terminal.find.set-open", "terminal.scrollback.clear", "terminal.settings.set"])
    assert.ok(ids.has(id), `${id} reachable from the menu`);
  const calls = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { calls.push(id); return execute(id, input); };
  const newTab = bound.find(item => item.commandId === "terminal.new-tab" && Object.keys(item.commandInput).length === 0);
  const before = fixture.panel.sessions.length;
  await newTab.action();
  assert.equal(fixture.panel.sessions.length, before + 1);
  // Close Tab goes through the person's closeTab(), which asks when a program runs.
  const closing = [];
  app.closeTab = id => { closing.push(id); return fixture.commands.execute("terminal.tab.close", { sessionId: id }); };
  await flatten(menu()).find(item => item.labelKey === "Close Tab").action();
  assert.equal(closing.length, 1);
  assert.equal(fixture.panel.sessions.length, before, "menu Close Tab closed exactly the active tab through the contract");
  const orientation = bound.find(item => item.commandInput?.tabsOrientation === "vertical");
  await orientation.action();
  assert.equal(fixture.panel.persisted.tabsOrientation, "vertical");
  const restore = bound.find(item => item.labelKey === "Restore previous session");
  await restore.action();
  assert.equal(fixture.panel.persisted.restoreLastSession, true);
  assert.deepEqual(calls, ["terminal.new-tab", "terminal.tab.close", "terminal.settings.set", "terminal.settings.set"]);
  // disabled state follows the contract's availability
  fixture.panel.sessions = [fixture.panel.sessions[0]];
  app.refreshMenu();
  const items = flatten(menu());
  assert.equal(items.find(item => item.labelKey === "Next Tab").disabled, true);
});

test("hotkeys and the tab strip run the contract; rename uses the prompt then the same rename command", async () => {
  const fixture = build();
  await fixture.panel.newTab();
  const { app, hotkeys } = appFor(fixture);
  app.registerHotkeys();
  const calls = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { calls.push([id, input]); return execute(id, input); };
  await hotkeys.get("select-tab-1")();
  await hotkeys.get("select-tab-9")();   // clamps to the last tab, as before
  assert.equal(fixture.panel.activeId, "s2");
  await hotkeys.get("clear")();
  await hotkeys.get("find")();
  assert.equal(state(fixture.commands).searchOpen, true);
  fixture.panel.nextPrompt = "  deploy  ";
  await hotkeys.get("rename-tab")();
  assert.equal(state(fixture.commands).sessions.find(item => item.id === "s2").title, "deploy");
  assert.equal(hotkeys.has("reset-tab-title"), false, "Shift+F2 belongs to the program; the menu resets the title");
  await fixture.commands.execute("terminal.tab.reset-title", { sessionId: "s2" });
  assert.equal(state(fixture.commands).sessions.find(item => item.id === "s2").titleLocked, false);
  fixture.panel.nextPrompt = "";   // dismissed prompt changes nothing and runs no command
  const ranBefore = calls.length;
  await hotkeys.get("rename-tab")();
  assert.equal(calls.length, ranBefore);
  assert.deepEqual(calls.map(([id]) => id), ["terminal.tab.select", "terminal.tab.select", "terminal.scrollback.clear", "terminal.find.set-open", "terminal.tab.rename", "terminal.tab.reset-title"]);
  assert.ok(!JSON.stringify(calls).includes(SECRET));
});

test("a human action that lands while a command settles waits its turn instead of being dropped", async () => {
  const fixture = build();
  const { app } = appFor(fixture);
  const execute = fixture.commands.execute.bind(fixture.commands);
  let release;
  fixture.commands.execute = async (id, input) => { if (id === "terminal.new-tab" && !release) { release = true; await new Promise(resolve => setTimeout(resolve, 60)); } return execute(id, input); };
  const slow = app.executeCommand("terminal.new-tab", {});
  const quick = app.executeCommand("terminal.tab.select", { sessionId: "s1" });
  const [a, b] = await Promise.all([slow, quick]);
  assert.ok(a?.result.sessionId && b?.result.activeSessionId === "s1");
  assert.equal(await app.executeCommand("terminal.tab.close", { sessionId: "ghost" }), null, "failures are logged and return null, never thrown into UI handlers");
});

test("tab rename through the prompt and the contract end at the same panel method", async () => {
  const panel = new FakePanel();
  panel.nextPrompt = "from prompt";
  await panel.renameTab("s1");
  assert.equal(panel.sessions[0].title, "from prompt");
  assert.equal(panel.sessions[0].titleLocked, true);
  assert.deepEqual(panel.rpcCalls.at(-1), ["TerminalRpc.setSessionTitle", { sessionId: "s1", title: "from prompt", locked: true }]);
  panel.nextPrompt = null;
  await panel.renameTab("s1");
  assert.equal(panel.sessions[0].title, "from prompt");
});

test("owned PTY input is bounded and reports admission rather than command success", () => {
  const service = Object.create(PtySessionService.prototype);
  const writes = [];
  service.sessions = new Map([["session-1", { id: "session-1", ownerKey: "unix:1000", exited: false,
    process: { write: data => writes.push(data) }, backlog: "", exitCode: null, lastActivityAt: 0 }]]);
  const user = { username: "alice", uid: 1000 };
  assert.deepEqual(service.writeInput(user, "session-1", "top\n"), { accepted: true, sessionId: "session-1", bytes: 4 });
  assert.deepEqual(writes, ["top\n"]);
  assert.throws(() => service.writeInput({ username: "bob", uid: 1001 }, "session-1", "id\n"), /not found/u);
  assert.throws(() => service.writeInput(user, "session-1", ""), { code: "INPUT_SIZE_INVALID" });
  assert.throws(() => service.writeInput(user, "session-1", "x".repeat(8193)), { code: "INPUT_SIZE_INVALID" });
  service.sessions.get("session-1").exited = true;
  assert.throws(() => service.writeInput(user, "session-1", "id\n"), { code: "SESSION_EXITED" });
  assert.deepEqual(writes, ["top\n"]);
});

test("owned PTY output snapshot is bounded, private and preserves UTF-8 boundaries", () => {
  const service = Object.create(PtySessionService.prototype);
  service.sessions = new Map([["session-1", { id: "session-1", ownerKey: "unix:1000", exited: false,
    backlog: `${"x".repeat(300)}é result\n`, exitCode: null, lastActivityAt: 42, outputRevision: 7, sockets: new Set() }]]);
  const user = { username: "alice", uid: 1000 };
  const snapshot = service.readOutputSnapshot(user, "session-1", 256);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.output.includes("é result\n"), true);
  assert.equal(snapshot.outputRevision, 7);
  assert.equal(snapshot.output.includes("�"), false);
  assert.ok(snapshot.outputBytes <= 256);
  service.sessions.get("session-1").backlog = `${"x".repeat(54)}é${"y".repeat(255)}`;
  assert.equal(service.readOutputSnapshot(user, "session-1", 256).output.includes("�"), false);
  service.handleOutput(service.sessions.get("session-1"), "next frame");
  assert.equal(service.readOutputSnapshot(user, "session-1", 256).outputRevision, 8);
  assert.throws(() => service.readOutputSnapshot({ username: "bob", uid: 1001 }, "session-1"), /not found/u);
});

test("Assistant Terminal RPC approval shows complete short input and redacts it from audit", () => {
  const registry = new AgentToolRegistry({}, {});
  const args = { method: "TerminalRpc.writeInput", params: { sessionId: "session-1", data: "top\n" } };
  assert.equal(registry.prepareTerminalRpcApproval(args), args);
  assert.match(registry.describeAction("os_rpc_call", args), /"top\\n".*session-1.*unverified/u);
  assert.deepEqual(registry.auditArgs("os_rpc_call", args), { method: "TerminalRpc.writeInput", params: { sessionId: "session-1", inputBytes: 4 } });
  assert.throws(() => registry.prepareTerminalRpcApproval({ method: "TerminalRpc.writeInput", params: { sessionId: "session-1", data: "x".repeat(513) } }), { code: "ASSISTANT_INPUT_TOO_LARGE" });
});

test("Assistant Terminal RPC executor rejects oversized input before authenticated dispatch", async () => {
  let invoked = 0;
  const registry = new AgentToolRegistry({ invokeRpc: async () => { invoked += 1; return { accepted: true }; } }, {});
  registry.discovery = { readShard: async () => ({ methods: [{ id: "TerminalRpc.writeInput", risk: "write" }] }) };
  const large = await registry.execute("os_rpc_call", { method: "TerminalRpc.writeInput", params: { sessionId: "session-1", data: "x".repeat(513) } }, {});
  assert.equal(large.code, "ASSISTANT_INPUT_TOO_LARGE");
  assert.equal(invoked, 0);
  const short = await registry.execute("os_rpc_call", { method: "TerminalRpc.writeInput", params: { sessionId: "session-1", data: "top\n" } }, {});
  assert.deepEqual({ ok: short.ok, dispatched: short.dispatched, verified: short.verified }, { ok: true, dispatched: true, verified: false });
  assert.equal(invoked, 1);
});

test("T1/T3: toggleSearch with no argument toggles, and panel state and events never carry tokens or backlog", () => {
  const search = { searchBar: { hidden: true }, searchInput: { focus() {}, select() {} }, surfaceComponent: { focus() {} }, emitted: [], emit(name, data) { this.emitted.push([name, data]); } };
  TerminalPanel.prototype.toggleSearch.call(search);
  assert.equal(search.searchBar.hidden, false, "hidden search bar opens");
  TerminalPanel.prototype.toggleSearch.call(search);
  assert.equal(search.searchBar.hidden, true, "open search bar closes");
  const panel = new FakePanel();
  const state = JSON.stringify(panel.getState());
  assert.ok(!state.includes(SECRET) && !state.includes("SECRET-SHELL-OUTPUT"));
  assert.ok(!JSON.stringify(panel.publicSession(panel.sessions[0])).includes(SECRET));
});

const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", () => {
  const { commands } = build();
  const controller = realController();
  const disconnect = commands.connectUi(controller);
  const ids = commands.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => commands.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2, "a rejected second connection leaves the first intact");
  disconnect();
  assert.equal(controller.commands.size, 0);
  commands.connectUi(controller);
  commands.destroy();
  assert.equal(controller.commands.size, 0);
});

test("the window uses component helper fields without a private registry/registration", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTerminalApp.js", import.meta.url)), "utf8");
  assert.equal([...source.matchAll(/attachApplicationContract\(/gu)].length, 0);
  assert.equal([...source.matchAll(/= command\(/gu)].length, 15);
  assert.equal([...source.matchAll(/= state\(/gu)].length, 3);
  assert.ok(!source.includes("CommandRegistry"));
  assert.ok(!source.includes("registerCommand("), "no direct controller registration");
  assert.ok(!/this\.applicationContract\s*=/u.test(source), "pre-assigning would make the attach a silent no-op");
});

test("live scenario: refuses a user's open Terminal, owns its window, closes every PTY it caused, restores settings, evidence only after cleanup", async () => {
  const { startPreflight, CONTROLS, tabSelector, tabCloseSelector } = await import("../../../../../scripts/test/terminal-live-contract.mjs");
  assert.deepEqual(startPreflight({ terminalWindows: [], terminalControllers: [] }), { safe: true, problems: [] });
  assert.match(startPreflight({ terminalWindows: [{ id: "w" }], terminalControllers: [] }).problems[0], /TERMINAL_OPEN/u);
  assert.match(startPreflight({ terminalWindows: [], terminalControllers: [{ appId: "x" }] }).problems[0], /CONTROLLER_CONNECTED/u);
  assert.match(startPreflight({ terminalWindows: null, terminalControllers: [] }).problems[0], /UNREADABLE_WINDOWS/u);
  assert.equal(CONTROLS.addTab, ".oas-add-tab-button");
  assert.match(tabSelector('a"b'), /data-tab-id="a\\"b"/u);
  assert.ok(tabCloseSelector("x").includes(".oas-tab-close"));
  const read = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const live = read("../../../../../scripts/test/terminal-live-contract.mjs");
  const wrapper = read("../../../../../scripts/just/test-terminal-live.sh");
  assert.ok(!live.includes("--app-id") && live.includes("windowInstanceId") && live.includes("semanticResult") && live.includes("generation"), "locked to an owned window, generation and the shared result helper");
  // the owned window of the main scenario is launched only after settings and the PTY baseline are saved (the separate human-paste scenario launches its own window earlier in the file)
  assert.ok(live.indexOf("await writeFile(restore.recoveryFile") > -1 && live.indexOf("await writeFile(restore.recoveryFile") < live.indexOf("`terminal-test-${crypto.randomUUID()}`"), "settings and the PTY baseline are persisted before the window is launched");
  assert.ok(live.includes("restore.baseline.includes(id)") && live.includes("the PTY list to equal the recorded baseline"), "only sessions created by the run are closed, and the final list must equal the baseline");
  assert.ok(live.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > live.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  assert.ok(live.includes("process.exitCode = 2"), "a user's open Terminal is blocked, never passed");
  // shell input stays tiny and benign: the arithmetic echo, plus the close phase's own unique `sleep <n>` fixtures
  const inputs = [...live.matchAll(/TerminalRpc\.writeInput", \{[^}]*data: ([^}]+)\}/gu)].map(match => match[1].trim());
  assert.equal([...live.matchAll(/TerminalRpc\.writeInput/gu)].length, 2, "one literal arithmetic input and the close phase's single parameterised input");
  assert.ok(/echo \$\(\(40\+2\)\)-\$\{marker\}/u.test(live));
  assert.ok(/closePhase\("default job", `sleep \$\{defaultNeedle\}\\n`/u.test(live) && /closePhase\("hangup-ignoring job", `\(trap '' HUP; exec sleep \$\{survivorNeedle\}\)\\n`/u.test(live), "the only close-phase inputs are the two sleep fixtures");
  assert.ok(inputs.length >= 1);
  assert.ok(wrapper.includes("appmage-live-lib.mjs"), "the wrapper copies the shared helper");
});

test("E8: human actions that arrive while a command is busy for more than the old 3 s wait their turn and keep their order", async () => {
  const fixture = build();
  const { app } = appFor(fixture);
  // hold the REAL contract busy: the delay is inside the panel operation the command awaits, so concurrent execute() calls see COMMAND_BUSY
  const originalNewTab = fixture.panel.newTab.bind(fixture.panel);
  fixture.panel.newTab = async options => { await new Promise(resolve => setTimeout(resolve, 5500)); return originalNewTab(options); };   // a slow shell start, past the old give-up
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { order.push(id); return execute(id, input); };
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const slow = app.executeCommand("terminal.new-tab", {});
    await flush();
    const select = app.executeCommand("terminal.tab.select", { sessionId: "s1" });
    const clear = app.executeCommand("terminal.scrollback.clear", {});
    for (let elapsed = 0; elapsed < 5000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    assert.deepEqual([...new Set(order)], ["terminal.new-tab"], "nothing else ran while the slow command held the contract, and nothing was dropped yet");
    for (let elapsed = 0; elapsed < 12000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    const [a, b, c] = await Promise.all([slow, select, clear]);
    assert.ok(a?.result.sessionId, "the slow command completed");
    assert.equal(b?.result.activeSessionId, "s1", "the queued select ran after it, not dropped");
    assert.ok(c, "and so did the clear");
    assert.deepEqual([...new Set(order)], ["terminal.new-tab", "terminal.tab.select", "terminal.scrollback.clear"]);
  } finally { mock.timers.reset(); }
});

test("E8: a failing queued action does not block the ones behind it, and a closed window drops them", async () => {
  const fixture = build();
  const { app } = appFor(fixture);
  const failing = app.executeCommand("terminal.tab.close", { sessionId: "ghost" });
  const next = app.executeCommand("terminal.tab.select", { sessionId: "s1" });
  assert.equal(await failing, null);
  assert.ok(await next);
  app.destroyed = true;
  assert.equal(await app.executeCommand("terminal.tab.select", { sessionId: "s1" }), null);
});

test("The safe state names the requested and the active renderer with an honest fallback, never tokens or output", () => {
  const fixture = build();
  assert.deepEqual(state(fixture.commands).renderer, { requested: "auto", active: null, fallback: "terminal not created yet" }, "a panel without a surface renderer claims nothing active");
  fixture.panel.surfaceComponent.getRendererState = () => ({ requested: "webgl", active: "dom", fallback: "WebGL unavailable: no context" });
  assert.deepEqual(state(fixture.commands).renderer, { requested: "webgl", active: "dom", fallback: "WebGL unavailable: no context" });
  assert.ok(!JSON.stringify(state(fixture.commands)).includes(SECRET));
});

test("The renderer follows the setting on the open terminal, falls back honestly, and reports context loss", async () => {
  const surface = Object.create(TerminalSurface.prototype);
  let disposed = 0;
  Object.assign(surface, { terminal: {}, requestedRenderer: "dom", activeRenderer: "dom", rendererFallback: null, log: { info() {} } });
  // WebGL cannot load here (no module): requested webgl, active dom, with the reason
  const unavailable = await surface.applyRenderer("webgl");
  assert.equal(unavailable.requested, "webgl");
  assert.equal(unavailable.active, "dom");
  assert.match(unavailable.fallback, /^WebGL unavailable/u);
  // a working WebGL: active follows the request, and dom disposes it again
  surface.tryWebgl = async function () { this.webglAddon = { dispose: () => { disposed += 1; } }; this.activeRenderer = "webgl"; this.rendererFallback = null; };
  assert.deepEqual(await surface.applyRenderer("auto"), { requested: "auto", active: "webgl", fallback: null });
  assert.deepEqual(await surface.applyRenderer("dom"), { requested: "dom", active: "dom", fallback: null });
  assert.equal(disposed, 1);
  assert.equal(surface.webglAddon, null);
  // before the terminal exists nothing is claimed
  const early = Object.create(TerminalSurface.prototype);
  Object.assign(early, { requestedRenderer: "auto", activeRenderer: "dom", rendererFallback: null });
  assert.equal((await early.applyRenderer("webgl")).requested, "auto");
});

test("Saving a renderer setting applies it to the open surface", async () => {
  const applied = [];
  const panel = Object.assign(Object.create(TerminalPanel.prototype), {
    settings: {}, config: {}, emit() {}, surfaceComponent: { applyRenderer: async value => { applied.push(value); } },
    rpc: async (_method, patch) => ({ renderer: patch.renderer ?? "auto", tabsOrientation: "horizontal" })
  });
  await panel.updateSettings({ renderer: "dom" });
  await panel.updateSettings({ tabsOrientation: "vertical" });
  assert.deepEqual(applied, ["dom"], "only a renderer change touches the renderer");
});

test("Review: an addon constructed before loadAddon fails is disposed, and a throwing dispose does not hide the fallback", async () => {
  const make = ({ disposeThrows = false } = {}) => {
    const surface = Object.create(TerminalSurface.prototype);
    const created = [];
    Object.assign(surface, { requestedRenderer: "webgl", activeRenderer: "dom", rendererFallback: null, log: { info() {} },
      terminal: { loadAddon: () => { throw new Error("shader compile failed"); } } });
    surface.loadWebglModule = async () => ({ WebglAddon: class { constructor() { this.disposed = 0; created.push(this); } onContextLoss() {} dispose() { this.disposed += 1; if (disposeThrows) throw new Error("half-built"); } } });
    return { surface, created };
  };
  const { surface, created } = make();
  await surface.tryWebgl();
  assert.equal(created.length, 1);
  assert.equal(created[0].disposed, 1, "the constructed addon was disposed");
  assert.equal(surface.webglAddon, null);
  assert.deepEqual([surface.getRendererState().active, /shader compile failed/u.test(surface.getRendererState().fallback)], ["dom", true]);
  const throwing = make({ disposeThrows: true });
  await throwing.surface.tryWebgl();
  assert.equal(throwing.surface.webglAddon, null, "a throwing dispose still clears the reference");
  assert.match(throwing.surface.getRendererState().fallback, /shader compile failed/u, "and the original reason is kept");
});


const pendingTick = () => new Promise(resolve => setImmediate(resolve));

test("tab search lists ids and titles only, bounded, filtered case-insensitively", () => {
  const { commands, panel } = build();
  panel.sessions = Array.from({ length: 80 }, (_, index) => ({ id: `s${index}`, title: index === 7 ? "Build Server" : `bash ${index}`, titleLocked: false, profile: "default", streamToken: SECRET, backlog: "SECRET-SHELL-OUTPUT" }));
  panel.activeId = "s7";
  const all = commands.read("terminal.tabs", {}).value;
  assert.equal(all.total, 64, "the state view itself is bounded to 64 tabs"); assert.equal(all.matches.length, 64);
  assert.deepEqual(Object.keys(all.matches[0]).sort(), ["active", "id", "index", "title"]);
  const one = commands.read("terminal.tabs", { query: "build" }).value;
  assert.deepEqual(one.matches.map(item => item.id), ["s7"]);
  assert.ok(!JSON.stringify(all).includes(SECRET) && !JSON.stringify(all).includes("SECRET-SHELL-OUTPUT"));
});

test("tab move reorders, is verified by the new index, rejects bad input, and the human drag ends in the same command", async () => {
  const { commands, panel } = build({ sessions: ["a", "b", "c"].map(id => ({ id, title: id, titleLocked: false, profile: "default", streamToken: SECRET })) });
  const saved = [];
  panel.persistOrder = async () => { saved.push(panel.sessions.map(item => item.id)); };
  const done = await run(commands, "terminal.tab.move", { sessionId: "c", index: 0 });
  assert.equal(done.verification.passed, true);
  assert.deepEqual(state(commands).sessions.map(item => item.id), ["c", "a", "b"]);
  assert.deepEqual(saved.at(-1), ["c", "a", "b"], "the new order is persisted for restore");
  await assert.rejects(run(commands, "terminal.tab.move", { sessionId: "c", index: 3 }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.tab.move", { sessionId: "ghost", index: 0 }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(commands, "terminal.tab.move", { sessionId: "c", index: -1 }), code("INVALID_COMMAND_INPUT"));
  // a human drag already reordered the strip; the app brings the panel in line through terminal.tab.move
  const fixture = { panel, commands };
  const { app } = appFor(fixture);
  app.executeCommand = (id, input) => commands.execute(id, input);
  await OsTerminalApp.prototype.syncHumanReorder.call(app, ["b", "c", "a"]);
  assert.deepEqual(state(commands).sessions.map(item => item.id), ["b", "c", "a"]);
});

test("input send needs confirm, is bounded and printable-only, targets an owned tab, and returns no output", async () => {
  const { commands, panel } = build();
  await assert.rejects(run(commands, "terminal.input.send", { text: "echo hi" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.input.send", { text: "echo hi", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(commands, "terminal.input.send", { text: "x".repeat(1025), confirm: true }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.input.send", { text: "bad\u001b[31m", confirm: true }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.input.send", { text: "x", sessionId: "ghost", confirm: true }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(commands, "terminal.input.send", { text: "", confirm: true }), code("INVALID_COMMAND_INPUT"));
  assert.equal(panel.sent, undefined, "nothing reached the shell");
  const done = await run(commands, "terminal.input.send", { text: "echo hi", enter: true, confirm: true });
  assert.deepEqual(panel.sent, [["s1", "echo hi\n"]]);
  assert.equal(done.verification.passed, true);
  assert.deepEqual(Object.keys(done.result).sort(), ["accepted", "characters", "entered", "sessionId"], "no output or input echo is returned");
  panel.refuseInput = true;
  await assert.rejects(run(commands, "terminal.input.send", { text: "x", confirm: true }), code("INPUT_NOT_ACTIONABLE") === undefined ? () => true : error => ["INPUT_NOT_ACCEPTED"].includes(error.code));
});

test("clipboard approval requests: the prompt opens first, the user decides, completion needs the clipboard action to really happen, refusal is reported failed", async () => {
  const fixture = build(); const { commands, panel, domain } = fixture;
  const shown = []; let rendered = false;
  domain.showPrompt = kind => { shown.push(kind); rendered = true; }; domain.hidePrompt = () => { rendered = false; }; domain.promptRendered = () => rendered;
  await assert.rejects(run(commands, "terminal.selection.copy.request"), code("CONTROL_NOT_ACTIONABLE"), "nothing is selected");
  panel.selection = true;
  const opened = await run(commands, "terminal.selection.copy.request");
  assert.equal(opened.verification.passed, true);
  assert.deepEqual(shown, ["copy"]);
  assert.equal(commands.read("terminal.request", {}).value.request.status, "awaiting-human");
  assert.equal(panel.copied, undefined, "nothing is copied before the user allows it");
  await assert.rejects(run(commands, "terminal.clipboard.paste.request"), code("CONTROL_NOT_ACTIONABLE"), "one request at a time");
  await domain.resolveRequest(true);
  assert.equal(commands.read("terminal.request", {}).value.request.status, "completed");
  assert.equal(panel.copied, true);
  await run(commands, "terminal.clipboard.paste.request");
  await domain.resolveRequest(false);
  assert.equal(commands.read("terminal.request", {}).value.request.status, "cancelled");
  assert.equal(panel.pasted, undefined, "a denied paste pastes nothing");
  panel.clipboardRefused = true;
  await run(commands, "terminal.clipboard.paste.request");
  await domain.resolveRequest(true);
  const failed = commands.read("terminal.request", {}).value.request;
  assert.equal(failed.status, "failed"); assert.match(failed.message, /not allowed/u);
  assert.ok(!JSON.stringify(failed).includes(SECRET));
});

test("clipboard approval timeout closes the prompt and allows a new request", async () => {
  mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  try {
    const { commands, domain } = build();
    let rendered = false; let hidden = 0;
    domain.showPrompt = () => { rendered = true; }; domain.hidePrompt = () => { rendered = false; hidden += 1; }; domain.promptRendered = () => rendered;
    await run(commands, "terminal.clipboard.paste.request");
    mock.timers.tick(121_000);
    assert.equal(commands.read("terminal.request", {}).value.request.status, "timed-out");
    assert.equal(hidden, 1);
    const next = await run(commands, "terminal.clipboard.paste.request");
    assert.equal(next.result.status, "awaiting-human");
  } finally { mock.timers.reset(); }
});

test("A tab move whose order cannot be saved is rolled back everywhere and reported, never claimed", async () => {
  const { TerminalPanel } = await import("../../system-ui-server/src/client/components/terminal/TerminalPanel.js");
  const panel = Object.create(TerminalPanel.prototype);
  const strips = [];
  const events = [];
  Object.assign(panel, {
    sessions: ["a", "b", "c"].map(id => ({ id, title: id })),
    profiles: [],
    settings: {},
    activeId: "a",
    refreshTabs() { strips.push(this.sessions.map(item => item.id)); },
    emit(name) { events.push(name); },
    getState() { return {}; },
    rpc: async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
  });
  await assert.rejects(panel.moveTab("c", 0), error => error.code === "PERSISTENCE_FAILED");
  assert.deepEqual(panel.sessions.map(item => item.id), ["a", "b", "c"], "the panel order is restored");
  assert.deepEqual(strips.at(-1), ["a", "b", "c"], "the shared strip is redrawn from the restored order");
  assert.equal(panel.getSafeState().orderPersisted, false, "the failed save is visible in the safe state");
  // once the backend accepts the order again the same move succeeds and the state heals
  // a resolved RPC that does not echo the saved order is not a confirmation either
  panel.rpc = async () => ({ success: true });
  await assert.rejects(panel.moveTab("c", 0), error => error.code === "PERSISTENCE_FAILED");
  assert.equal(panel.orderPersistence.code, "ORDER_NOT_CONFIRMED");
  assert.deepEqual(panel.sessions.map(item => item.id), ["a", "b", "c"]);
  panel.rpc = async (_method, params) => ({ success: true, sessionIds: ["a", "b", "c"], activeSessionId: params.activeSessionId });
  await assert.rejects(panel.moveTab("c", 0), error => error.code === "PERSISTENCE_FAILED", "an accepted order that differs from the one sent is refused");
  // once the backend confirms exactly what was sent the same move succeeds and the state heals
  panel.rpc = async (_method, params) => ({ success: true, sessionIds: params.sessionIds, activeSessionId: params.activeSessionId });
  assert.equal(await panel.moveTab("c", 0), true);
  assert.deepEqual(panel.sessions.map(item => item.id), ["c", "a", "b"]);
  assert.equal(panel.getSafeState().orderPersisted, true);
});

test("Terminal.tab.move is not verified while the saved restore order is missing", async () => {
  const { commands, panel } = build({ sessions: ["a", "b"].map(id => ({ id, title: id, titleLocked: false, profile: "default", streamToken: SECRET })) });
  const realSafeState = panel.getSafeState.bind(panel);
  panel.getSafeState = () => ({ ...realSafeState(), orderPersisted: false });
  panel.persistOrder = async () => {};
  await assert.rejects(run(commands, "terminal.tab.move", { sessionId: "b", index: 0 }), code("VERIFICATION_FAILED"));
});

test("A failed human reorder redraws the strip from the panel so they cannot disagree", async () => {
  const { commands, panel } = build({ sessions: ["a", "b", "c"].map(id => ({ id, title: id, titleLocked: false, profile: "default", streamToken: SECRET })) });
  let redraws = 0;
  panel.refreshTabs = () => { redraws += 1; };
  const { app } = appFor({ panel, commands });
  app.executeCommand = async () => { throw Object.assign(new Error("not saved"), { code: "PERSISTENCE_FAILED" }); };
  await assert.rejects(OsTerminalApp.prototype.syncHumanReorder.call(app, ["c", "a", "b"]), { code: "PERSISTENCE_FAILED" });
  assert.equal(redraws, 1);
});

// ---- embedded panel: its own session only, never the Terminal app's order or sessions -------------------------------------
function embeddedPanel(embedded) {
  const calls = [];
  const panel = Object.create(TerminalPanel.prototype);
  Object.assign(panel, {
    config: { embedded }, sessions: [], activeId: null, settings: { closeBehavior: "keep-until-logout", defaultProfile: "default", restoreLastSession: true, tabsOrientation: "horizontal" },
    closingTabs: new Set(), emit() {}, refreshTabs() {}, getState: () => ({}),
    surfaceComponent: { prepare: async () => {}, connect: async () => {}, focus() {}, destroy() {} },
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "TerminalRpc.createSession") return { id: `new-${calls.length}`, title: "bash" };
      if (method === "TerminalRpc.attachSession") return { streamToken: "x" };
      if (method === "TerminalRpc.listSessions") return [{ id: "terminal-app-1", restoreKey: "k1" }];
      if (method === "TerminalRpc.getRestoreState") return { activeRestoreKey: "k1", sessions: [{ title: "saved" }] };
      if (method === "TerminalRpc.saveRestoreOrder") return { success: true, sessionIds: params.sessionIds, activeSessionId: params.activeSessionId };
      return null;
    }
  });
  return { panel, calls, methods: () => calls.map(([method]) => method) };
}

test("embedded panel: creates one terminate-on-close session and never lists, restores or writes the Terminal app's order", async () => {
  const { panel, methods, calls } = embeddedPanel(true);
  await panel.restoreOrCreate();
  assert.deepEqual(methods().filter(method => method !== "TerminalRpc.attachSession"), ["TerminalRpc.createSession"]);
  const created = calls.find(([method]) => method === "TerminalRpc.createSession")[1];
  assert.equal(created.closeBehavior, "terminate-on-close");
  assert.equal(panel.sessions.length, 1);
  assert.ok(!methods().includes("TerminalRpc.saveRestoreOrder"), "the saved order and selected tab belong to the Terminal app");
  assert.ok(!panel.sessions.some(item => item.id === "terminal-app-1"), "no Terminal app session was adopted");
  assert.equal((await panel.persistOrder({ strict: true })).embedded, true);
  assert.ok(!methods().includes("TerminalRpc.saveRestoreOrder"));
});

test("embedded panel: destroying it closes its own sessions by exact id; a normal panel only detaches", () => {
  const base = Object.getPrototypeOf(TerminalPanel.prototype);
  const savedDestroy = base.destroy;
  base.destroy = function destroyed() {};   // the shared component teardown is not under test, only which RPC the panel sends
  try {
  const embedded = embeddedPanel(true);
  embedded.panel.sessions = [{ id: "own-1" }, { id: "own-2" }];
  embedded.panel.destroy();
  assert.deepEqual(embedded.calls.filter(([method]) => method === "TerminalRpc.closeSession").map(([, params]) => params.sessionId), ["own-1", "own-2"]);
  assert.ok(!embedded.methods().includes("TerminalRpc.detachSession"));
  const normal = embeddedPanel(false);
  normal.panel.sessions = [{ id: "app-1" }];
  normal.panel.destroy();
  assert.deepEqual(normal.methods(), ["TerminalRpc.detachSession"]);
  } finally { base.destroy = savedDestroy; }
});

test("normal panel behavior is unchanged: it adopts live sessions, uses the user's closeBehavior and saves the order", async () => {
  globalThis.location ??= { search: "" };
  const { panel, methods, calls } = embeddedPanel(false);
  panel.selectTab = async id => { panel.activeId = id; };
  await panel.restoreOrCreate();
  assert.ok(methods().includes("TerminalRpc.getRestoreState") && methods().includes("TerminalRpc.listSessions"));
  assert.equal(panel.sessions[0].id, "terminal-app-1");
  await panel.newTab();
  assert.equal(calls.find(([method]) => method === "TerminalRpc.createSession")[1].closeBehavior, "keep-until-logout");
});

// ---- embedded panel creation failures: the exact created shell is always retired, never silently leaked ---------------------------------
function failingPanel({ embedded = true, attach, connect, create } = {}) {
  const harness = embeddedPanel(embedded);
  const baseRpc = harness.panel.rpc;
  harness.panel.rpc = async (method, params) => {
    if (method === "TerminalRpc.attachSession" && attach) { harness.calls.push([method, params]); return attach(params); }
    if (method === "TerminalRpc.createSession" && create) { harness.calls.push([method, params]); return create(params); }
    if (method === "TerminalRpc.closeSession") { harness.calls.push([method, params]); return harness.close ? harness.close(params) : { success: true }; }
    return baseRpc(method, params);
  };
  if (connect) harness.panel.surfaceComponent.connect = connect;
  harness.closed = () => harness.calls.filter(([method]) => method === "TerminalRpc.closeSession").map(([, params]) => params.sessionId);
  return harness;
}
const bad = message => () => { throw Object.assign(new Error(message), { code: "RPC_FAILED" }); };

test("embedded panel: create succeeded and attach fails, the exact created shell is closed and nothing is left in the panel", async () => {
  const h = failingPanel({ create: async () => ({ id: "made-1", title: "bash" }), attach: bad("attach failed") });
  await assert.rejects(h.panel.newTab(), error => error.code === "RPC_FAILED" && error.cleanup?.ok === true && error.cleanup.sessionId === "made-1");
  assert.deepEqual(h.closed(), ["made-1"]);
  assert.deepEqual(h.panel.sessions, []);
  assert.equal(h.panel.activeId, null);
  assert.ok(!h.methods().includes("TerminalRpc.saveRestoreOrder"));
});

test("embedded panel: attach succeeds and the surface connect fails, the shell is closed and removed from the tab list", async () => {
  const h = failingPanel({ create: async () => ({ id: "made-2", title: "bash" }), attach: async () => ({ streamToken: "t" }), connect: bad("connect failed") });
  await assert.rejects(h.panel.newTab(), error => error.cleanup?.ok === true);
  assert.deepEqual(h.closed(), ["made-2"]);
  assert.deepEqual(h.panel.sessions, [], "the half-started tab is not left in the strip");
});

test("embedded panel: destroyed while createSession is pending, the late shell is closed and never attached, connected or ordered", async () => {
  let release;
  const h = failingPanel({ create: () => new Promise(resolve => { release = () => resolve({ id: "late-1", title: "bash" }); }) });
  const base = Object.getPrototypeOf(TerminalPanel.prototype);
  const saved = base.destroy;
  base.destroy = function noop() {};
  let connected = 0;
  h.panel.surfaceComponent.connect = async () => { connected += 1; };
  try {
    const pending = h.panel.newTab();
    await new Promise(resolve => setImmediate(resolve));
    h.panel.destroy();
    release();
    await assert.rejects(pending, error => error.code === "PANEL_DESTROYED" && error.cleanup?.ok === true);
  } finally { base.destroy = saved; }
  assert.deepEqual(h.closed(), ["late-1"], "closed by its exact id");
  assert.ok(!h.methods().includes("TerminalRpc.attachSession"), "never attached");
  assert.equal(connected, 0, "never connected");
  assert.ok(!h.methods().includes("TerminalRpc.saveRestoreOrder"));
});

test("embedded panel: a failed close is reported on the error and the panel's destroy still tries every owned id", async () => {
  const h = failingPanel({ create: async () => ({ id: "stuck-1", title: "bash" }), attach: bad("attach failed") });
  h.close = () => { throw Object.assign(new Error("closeSession refused"), { code: "CLOSE_REFUSED" }); };
  await assert.rejects(h.panel.newTab(), error => error.cleanup?.ok === false && error.cleanup.code === "CLOSE_REFUSED" && error.cleanup.sessionId === "stuck-1");
  // the id stays known to the panel, so destroying it retries the close instead of forgetting the shell
  const base = Object.getPrototypeOf(TerminalPanel.prototype);
  const saved = base.destroy;
  base.destroy = function noop() {};
  try { h.panel.destroy(); } finally { base.destroy = saved; }
  assert.deepEqual(h.closed(), ["stuck-1", "stuck-1"]);
  assert.deepEqual((await h.panel.cleanupReceipt).map(item => [item.ok, item.code]), [[false, "CLOSE_REFUSED"]], "the destroy receipt records the failed retry");
});

test("embedded panel: a resolved closeSession is a close only when success is true, and the shell and descendants uncertainty is preserved", async () => {
  const warnings = [];
  const cases = [
    { result: { success: false }, ok: false },
    { result: {}, ok: false },
    { result: null, ok: false },
    { result: { success: true, shell: { state: "still-running", reason: "timeout" }, descendants: "not-verified" }, ok: true, shell: "still-running" },
    { result: { success: true }, ok: true, shell: "unknown" }
  ];
  for (const item of cases) {
    const h = failingPanel({ create: async () => ({ id: "r-1", title: "bash" }), attach: bad("attach failed") });
    h.panel.log = { warn: message => warnings.push(message) };
    h.close = () => item.result;
    await assert.rejects(h.panel.newTab());
    const receipt = h.panel.cleanupOutcomes.at(-1);
    assert.equal(receipt.ok, item.ok, JSON.stringify(item.result));
    if (item.ok) {
      assert.equal(receipt.sessionClosed, true);
      assert.equal(receipt.shell.state, item.shell, "the helper-observed shell state is carried, not upgraded");
      assert.equal(receipt.descendants, "not-verified", "descendant jobs are never claimed ended");
      assert.ok(!h.panel.ownedSessionIds.has("r-1"));
    } else {
      assert.equal(receipt.code, "CLOSE_NOT_CONFIRMED");
      assert.ok(h.panel.ownedSessionIds.has("r-1"), "an unconfirmed close keeps the id so destroy retries it");
    }
  }
  assert.equal(warnings.length, 3, "each unconfirmed close is logged, bounded and typed, without ids or output");
  assert.ok(warnings.every(message => /CLOSE_NOT_CONFIRMED/u.test(message) && !message.includes("r-1")));
});

test("normal panel: a failed attach is not changed by the embedded cleanup (no extra close, no adoption change)", async () => {
  const h = failingPanel({ embedded: false, create: async () => ({ id: "app-new", title: "bash" }), attach: bad("attach failed") });
  await assert.rejects(h.panel.newTab(), error => error.code === "RPC_FAILED" && error.cleanup === undefined);
  assert.deepEqual(h.closed(), []);
});

// ---- TerminalDomain.readOutput: the shared bounded output primitive, validated directly --------------------------------
function readerFixture(answer) {
  const { panel, domain, kill } = build();
  panel.rpc = async (method, params) => {
    panel.rpcCalls.push([method, params]);
    if (method !== "TerminalRpc.readOutputSnapshot") return null;
    return typeof answer === "function" ? answer(params, panel) : answer;
  };
  return { panel, domain, kill };
}
const goodSnapshot = (overrides = {}) => ({ sessionId: "s1", output: "hello\n", outputBytes: 6, truncated: false, exited: false, exitCode: null, outputRevision: 3, ...overrides });

test("TerminalDomain.readOutput returns a bounded, validated tail for one owned session through the owned RPC", async () => {
  const { panel, domain } = readerFixture(goodSnapshot());
  const result = await domain.readOutput({ sessionId: "s1", maxBytes: 512 });
  assert.deepEqual(result, { sessionId: "s1", output: "hello\n", outputBytes: 6, truncated: false, exited: false, exitCode: null, outputRevision: 3 });
  assert.deepEqual(panel.rpcCalls.at(-1), ["TerminalRpc.readOutputSnapshot", { sessionId: "s1", maxBytes: 512 }]);
  await domain.readOutput({ sessionId: "s1" });
  assert.equal(panel.rpcCalls.at(-1)[1].maxBytes, 2048, "the default bound");
  // multi byte text is counted in UTF-8 bytes
  const multi = readerFixture(goodSnapshot({ output: "é✓", outputBytes: 5 }));
  assert.equal((await multi.domain.readOutput({ sessionId: "s1", maxBytes: 256 })).outputBytes, 5);
});

test("TerminalDomain.readOutput refuses an unknown session, out of range bounds and a dead panel before reading", async () => {
  const { panel, domain, kill } = readerFixture(goodSnapshot());
  await assert.rejects(domain.readOutput({ sessionId: "nope" }), code("TARGET_NOT_FOUND"));
  for (const maxBytes of [100, 9000, 1.5, "512"]) await assert.rejects(domain.readOutput({ sessionId: "s1", maxBytes }), code("INVALID_COMMAND_INPUT"), String(maxBytes));
  assert.equal(panel.rpcCalls.filter(call => call[0] === "TerminalRpc.readOutputSnapshot").length, 0, "no refused call reached the service");
  kill();
  await assert.rejects(domain.readOutput({ sessionId: "s1" }), code("STALE_TARGET"));
});

test("TerminalDomain.readOutput refuses malformed or over bound backend answers and a tab closed during the read", async () => {
  const cases = {
    "wrong session": goodSnapshot({ sessionId: "s2" }), "not text": goodSnapshot({ output: 42 }), "more bytes than asked": goodSnapshot({ output: "x".repeat(300), outputBytes: 300 }),
    "byte count mismatch": goodSnapshot({ outputBytes: 99 }), "flags missing": goodSnapshot({ truncated: undefined }), "exit code not an integer": goodSnapshot({ exitCode: "0" }),
    "revision not a count": goodSnapshot({ outputRevision: -1 }), "null answer": null
  };
  for (const [label, answer] of Object.entries(cases)) {
    const { domain } = readerFixture(answer);
    await assert.rejects(domain.readOutput({ sessionId: "s1", maxBytes: 256 }), code("BACKEND_RESPONSE_INVALID"), label);
  }
  const closing = readerFixture((params, panel) => { panel.sessions.splice(0, 1); panel.sessions.push({ id: "s9", title: "bash", titleLocked: false, profile: "default" }); return goodSnapshot(); });
  await assert.rejects(closing.domain.readOutput({ sessionId: "s1" }), code("STALE_TARGET"));
});

test("tabs scenario guard: it only starts when the user owns no PTY (a normal Terminal adopts them and a bulk close could end them)", async () => {
  const { tabsBaselineGuard } = await import("../../../../../scripts/test/terminal-live-contract.mjs");
  assert.deepEqual(tabsBaselineGuard({ baseline: [] }), { safe: true, problems: [] });
  const blocked = tabsBaselineGuard({ baseline: ["session-1"] });
  assert.equal(blocked.safe, false);
  assert.match(blocked.problems[0], /USER_PTY_PRESENT: 1 existing/u);
  assert.equal(tabsBaselineGuard({ baseline: null }).safe, false, "an unreadable baseline blocks too");
  assert.equal(tabsBaselineGuard({}).safe, false);
});

test("the tab picker and Assistant open a Box on the existing panel and reject stale choices", async () => {
  const { panel, component, commands } = build();
  component._boxes = [{ name: "tools", id: "8c8f456d-17d3-4bd9-94e2-ea7e9932476f" }];
  const previous = panel.newTab.bind(panel);
  let last;
  panel.newTab = options => { last = options; return previous(options); };
  const outcome = await run(commands, "terminal.new-tab", { box: "tools" });
  assert.equal(outcome.verification.passed, true);
  assert.deepEqual(last, { box: { id: component._boxes[0].id } });
  await assert.rejects(run(commands, "terminal.new-tab", { box: "missing" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(commands, "terminal.new-tab", { box: "tools", profile: "plain" }), code("INVALID_COMMAND_INPUT"));
});

test("the state lists the Boxes and says which tab has ended; a name that two Boxes have needs the ID", async () => {
  const { panel, component, commands } = build();
  const [one, two] = ["8c8f456d-17d3-4bd9-94e2-ea7e9932476f", "9c8f456d-17d3-4bd9-94e2-ea7e9932476f"];
  component._boxes = [{ name: "tools", id: one, icon: "x" }, { name: "tools", id: two }];
  panel.sessions.push({ id: "b1", title: "tools", titleLocked: true, profile: "default", boxId: one, exited: true, streamToken: SECRET });
  const value = state(commands);
  assert.deepEqual(value.boxes, [{ id: one, name: "tools" }, { id: two, name: "tools" }]);
  assert.deepEqual([value.sessions.at(-1).exited, value.sessions.at(-1).box, "exited" in value.sessions[0]], [true, one, false]);
  await assert.rejects(run(commands, "terminal.new-tab", { box: "tools" }), /Several Linux Boxes/u);
  assert.equal((await run(commands, "terminal.new-tab", { box: two })).verification.passed, true);
});

test("a tab that can't be opened is told to the person, without the system's own words", async () => {
  const { panel, component } = build();
  const told = [];
  component.alertDialog = async text => { told.push(text); };
  component.t = text => text;
  panel.newTab = async () => { throw new Error("podman: exit 125"); };
  assert.equal(await component.executeCommand("terminal.new-tab", {}), null);
  assert.deepEqual(told, ["The tab could not be opened. Try again."]);
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await fs.promises.readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const { JOBS, restoreSettings } = await import("../../../../../scripts/test/terminal-live-contract.mjs");
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  // The tab strip is the same in every app: one shared live script proves its jobs.
  const shared = plan.qualification.checks.find(check => check.id === "shared-tabs").jobs;
  assert.deepEqual([...JOBS, ...shared].sort(), jobs);
  // what the live run changed goes back in the form the service takes
  let saved = { renderer: "dom", textZoom: { default: 3, plain: 1 } };
  await restoreSettings(async (method, patch) => {
    if (method === "TerminalRpc.getSettings") return structuredClone(saved);
    const { textZoom, ...others } = patch;
    if (textZoom) assert.deepEqual(Object.keys(textZoom), ["profile", "steps"]);
    const zooms = { ...saved.textZoom, ...(textZoom ? { [textZoom.profile]: textZoom.steps } : {}) };
    saved = { ...saved, ...others, textZoom: Object.fromEntries(Object.entries(zooms).filter(([, steps]) => steps)) };
  }, { renderer: "auto", textZoom: { default: 2 } });
  assert.deepEqual(saved, { renderer: "auto", textZoom: { default: 2 } });
});
