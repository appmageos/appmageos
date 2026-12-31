import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsTaskManagerApp } from "../src/client/components/OsTaskManagerApp.js";
import { taskManagerComponent } from "./helpers/task-manager-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const SECRET = "--password=hunter2";
const classes = initial => { const values = new Set(initial); return { toggle(name, on) { on ? values.add(name) : values.delete(name); }, add: name => values.add(name), remove: name => values.delete(name), contains: name => values.has(name) }; };
const VIEW_IDS = ["overview", "performance", "applications", "processes", "services", "startup"];

function build({ processes, applications, killed = [] } = {}) {
  const app = taskManagerComponent();
  const rows = { services: [], startup: [] };
  app.pages = Object.fromEntries(VIEW_IDS.map(view => [view, {
    classList: classes(view === "overview" ? ["active"] : []),
    querySelector: () => null,
    querySelectorAll: selector => selector === "tbody tr" ? rows[view] || [] : []
  }]));
  const buttons = VIEW_IDS.map(tab => ({ dataset: { tab }, classList: classes() }));
  app.root = { querySelectorAll: selector => selector === ".tm-nav-btn" ? buttons : [], querySelector: () => null };
  const title = { get textContent() { return app.titlebarSpec().title.text(); } };   // the window title is the title bar's
  app.inspector = { classList: classes() };
  Object.assign(app, {
    destroyed: false, activeTab: "overview", selected: null, allScope: false, elevationToken: null, t: (x, vars = {}) => x.replace(/\{(\w+)\}/gu, (_m, k) => vars[k] ?? ""), log: { warn() {}, error() {} },
    filter: { applications: "", processes: "", services: "", startup: "" }, sort: { applications: ["cpu", "desc"], processes: ["cpu", "desc"], services: ["name", "asc"] },
    services: [{ name: "pipewire.service", scope: "user", load: "loaded", active: "active", sub: "running", desc: "Audio" }], startup: [{ name: "Syncer", exec: `syncer ${SECRET}`, comment: "keeps files in sync" }],
    windows: [], rows: { applications: new Map(), processes: new Map() }, uiController: { setCurrentView() {} },
    snapshot: {
      timestamp: 1000, summary: { cpuUsage: 12.5, memory: { usedBytes: 4e9, totalBytes: 8e9 }, loadAverage: [0.5, 0.4, 0.3], uptimeSeconds: 3600, health: { level: "healthy", label: "ok" } },
      processes: processes || [
        { key: "100:a", pid: 100, name: "alpha", cmd: `alpha ${SECRET}`, cpu: 5, mem: 1000, state: "S", user: "me" },
        { key: "200:b", pid: 200, name: "beta", cmd: "beta", cpu: 9, mem: 500, state: "R", user: "me" }
      ],
      applications: applications || [{ id: "app-1", name: "Files", kind: "AppMage", cpu: 1, memoryBytes: 10, processCount: 2, pids: [100] }], history: []
    },
    queueSnapshot() {}, closeInspector: OsTaskManagerApp.prototype.closeInspector, inspect: OsTaskManagerApp.prototype.inspect, updateInspector() {},
    renderServices(query) { rows.services = this.services.filter(s => s.name.includes(query)).map(() => ({})); },
    renderStartup(query) { rows.startup = this.startup.filter(s => s.name.toLowerCase().includes(query.toLowerCase())).map(() => ({})); },
    refreshServices: async function () { this.services = [...this.services]; }, refreshStartup: async function () { this.startup = [...this.startup]; },
    rpc: async (method, params) => {
      if (method === "SystemRpc.killProcess") { killed.push(params); app.killResult ??= { success: true }; if (app.killResult.success && app.exitOnKill !== false) app.sample = { timestamp: Date.now() + 10, processes: app.snapshot.processes.filter(item => item.pid !== params.pid) }; return app.killResult; }
      if (method === "SystemRpc.getSystemMetricsSnapshot") return app.sample || { timestamp: Date.now(), processes: app.snapshot.processes, summary: {} };
      throw new Error(`unexpected RPC ${method}`);
    }
  });
  app.model.isLive = () => app.liveFlag !== false;
  const viewController=app.uiController;
  app.uiController=null; // isolated DOM fixture; explicit real-controller connection is tested below
  app.initializeCapabilities();app.markCapabilitiesReady();
  app.uiController=viewController;
  return { app, commands: app.applicationContract, model: app.model, rows, killed, title };
}
const run = (fixture, id, input = {}) => fixture.commands.execute(id, input);
const read = (fixture, id, input = {}) => fixture.commands.read(id, input).value;
const code = expected => error => error.code === expected;
const anyCode = (...expected) => error => expected.includes(error.code);

test("all generated Task Manager schemas match actual frozen component schemas",()=>{
  const {commands}=build();
  const apps=agentSourceSync("apps");
  const app=apps.apps.find(item=>item.id==="org.appmage.TaskManager");
  assert.equal(app.package.name,"task-manager");
  for(const kind of ["commands","states"]) for(const live of commands.describe()[kind]){
    const baked=app[kind].find(item=>item.id===live.id);
    assert.equal(baked?.schemaCoverage,"source-derived",live.id);
    assert.deepEqual(baked.inputSchema,JSON.parse(JSON.stringify(live.inputSchema)),live.id);
  }
});

test("actual component close disposes its model and retained callable capabilities",()=>{
  const {app,model}=build();assert.equal(model.listeners.size,3); // one for each readable state
  app.destroy();assert.equal(model.listeners.size,0);
  assert.throws(()=>app.openView({view:"processes"}),code("CONTRACT_CLOSED"));
});

test("contract describes strict bounded commands and states; scope widening is not a command", () => {
  const { commands } = build();
  const description = commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["task-manager.application.end", "task-manager.application.processes.show", "task-manager.filter.set", "task-manager.inspect", "task-manager.inspector.close", "task-manager.process.stop",
    "task-manager.refresh", "task-manager.scope.release", "task-manager.service.control", "task-manager.sort.set", "task-manager.startup.remove", "task-manager.view.open"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["task-manager.list", "task-manager.performance", "task-manager.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
  assert.match(description.commands.find(item => item.id === "task-manager.process.stop").description, /DESTRUCTIVE/u);
});

test("opening a view is verified against the real page and tab state; unknown views are refused", async () => {
  const fixture = build();
  const outcome = await run(fixture, "task-manager.view.open", { view: "processes" });
  assert.equal(outcome.verification.passed, true);
  assert.equal(fixture.app.pages.processes.classList.contains("active"), true);
  assert.equal(fixture.app.pages.overview.classList.contains("active"), false);
  assert.equal(fixture.title.textContent, "Processes");
  for (const bad of ["../processes", "gpu", ""]) await assert.rejects(run(fixture, "task-manager.view.open", { view: bad }), code("INVALID_COMMAND_INPUT"));
  assert.equal(read(fixture, "task-manager.state").view, "processes");
});

test("state is bounded and secret-free: no command lines, filters echoed only as the caller's own text", () => {
  const fixture = build({ processes: Array.from({ length: 300 }, (_, i) => ({ key: `${i}:k`, pid: i + 10, name: "n".repeat(900), cmd: `x ${SECRET}`, cpu: i, mem: i * 10, state: "S", user: "u".repeat(200) })) });
  const json = JSON.stringify([read(fixture, "task-manager.state"), read(fixture, "task-manager.list", { kind: "processes", limit: 100 }), read(fixture, "task-manager.list", { kind: "startup" })]);
  assert.ok(!json.includes("hunter2") && !json.includes("syncer"), "no command lines or startup exec strings");
  const list = read(fixture, "task-manager.list", { kind: "processes", limit: 100 });
  assert.deepEqual([list.total, list.returned, list.truncated, list.rows.length], [300, 100, true, 100]);
  assert.ok(list.rows.every(row => row.name.length <= 256 && row.user.length <= 64));
  assert.throws(() => fixture.commands.read("task-manager.list", { kind: "processes", limit: 101 }), code("INVALID_COMMAND_INPUT"));
  assert.throws(() => fixture.commands.read("task-manager.list", { kind: "processes", sortBy: "desc" }), anyCode("INVALID_COMMAND_INPUT"));
  assert.throws(() => fixture.commands.read("task-manager.list", { kind: "services", sortBy: "pid" }), code("INVALID_COMMAND_INPUT"), "a sort key valid for another table is refused");
  assert.throws(() => fixture.commands.read("task-manager.list", { kind: "gpu" }), code("INVALID_COMMAND_INPUT"));
  const state = read(fixture, "task-manager.state");
  assert.deepEqual([state.ready, state.metrics.cpuPercent, state.counts.processes], [true, 12.5, 300]);
});

test("list sorts, filters and ranks rows from the live snapshot", () => {
  const fixture = build();
  assert.deepEqual(read(fixture, "task-manager.list", { kind: "processes", sortBy: "cpu", direction: "desc" }).rows.map(row => row.name), ["beta", "alpha"]);
  assert.deepEqual(read(fixture, "task-manager.list", { kind: "processes", query: "ALP" }).rows.map(row => row.name), ["alpha"]);
  assert.equal(read(fixture, "task-manager.list", { kind: "services" }).rows[0].name, "pipewire.service");
});

test("filter and sort changes are verified, bounded and reject control characters", async () => {
  const fixture = build();
  const filtered = await run(fixture, "task-manager.filter.set", { view: "processes", query: "Alp" });
  assert.deepEqual([filtered.verification.passed, filtered.result.visible, fixture.app.filter.processes, read(fixture, "task-manager.state").filters.processes], [true, 1, "alp", "alp"]);
  assert.equal((await run(fixture, "task-manager.filter.set", { view: "processes", query: "" })).result.visible, 2);
  assert.equal((await run(fixture, "task-manager.filter.set", { view: "services", query: "pipe" })).result.visible, 1);
  assert.equal((await run(fixture, "task-manager.filter.set", { view: "startup", query: "zzz" })).result.visible, 0);
  await assert.rejects(run(fixture, "task-manager.filter.set", { view: "processes", query: "a\u0000b" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "task-manager.filter.set", { view: "processes", query: "x".repeat(129) }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "task-manager.filter.set", { view: "overview", query: "x" }), code("INVALID_COMMAND_INPUT"));
  const sorted = await run(fixture, "task-manager.sort.set", { view: "processes", key: "mem", direction: "asc" });
  assert.deepEqual([sorted.verification.passed, fixture.app.sort.processes], [true, ["mem", "asc"]]);
  await assert.rejects(run(fixture, "task-manager.sort.set", { view: "services", key: "pid", direction: "asc" }), code("INVALID_COMMAND_INPUT"));
  assert.deepEqual(fixture.app.sort.services, ["name", "asc"], "rejected sort changed nothing");
});

test("inspect needs a live item, close needs an open inspector", async () => {
  const fixture = build();
  await assert.rejects(run(fixture, "task-manager.inspector.close"), anyCode("CONTROL_NOT_ACTIONABLE"));
  const opened = await run(fixture, "task-manager.inspect", { kind: "processes", key: "100:a" });
  assert.equal(opened.verification.passed, true);
  assert.equal(read(fixture, "task-manager.state").selected.key, "100:a");
  await assert.rejects(run(fixture, "task-manager.inspect", { kind: "processes", key: "gone:x" }), code("TARGET_NOT_FOUND"));
  assert.equal((await run(fixture, "task-manager.inspector.close")).verification.passed, true);
  assert.equal(read(fixture, "task-manager.state").selected, null);
  await assert.rejects(run(fixture, "task-manager.inspect", { kind: "services", key: "x" }), code("INVALID_COMMAND_INPUT"));
});

test("refresh reports whether fresh data really replaced the old", async () => {
  const fixture = build();
  fixture.app.refreshCurrent = async function () { this.snapshot = { ...this.snapshot }; };
  assert.equal((await run(fixture, "task-manager.refresh")).verification.passed, true);
  fixture.app.refreshCurrent = async () => {};   // an RPC that returns nothing new is not claimed as a refresh
  await assert.rejects(run(fixture, "task-manager.refresh"), code("VERIFICATION_FAILED"));
});

test("scope.release is only available in the all-users scope and checks the token is revoked", async () => {
  const fixture = build();
  assert.equal(fixture.commands.commands.get("task-manager.scope.release").enabled(), false);
  await assert.rejects(run(fixture, "task-manager.scope.release"), anyCode("CONTROL_NOT_ACTIONABLE"));
  fixture.app.allScope = true; fixture.app.elevationToken = "tok";
  fixture.app.toggleScope = async function () { this.allScope = false; this.elevationToken = null; };
  assert.equal((await run(fixture, "task-manager.scope.release")).verification.passed, true);
  fixture.app.allScope = true; fixture.app.elevationToken = "tok";
  fixture.app.toggleScope = async function () { this.allScope = false; };   // token left behind
  await assert.rejects(run(fixture, "task-manager.scope.release"), code("VERIFICATION_FAILED"));
});

test("process.stop requires a matching key and pid, refuses PID 1 and unconfirmed force, and verifies the exit independently", async () => {
  const fixture = build();
  const stopped = await run(fixture, "task-manager.process.stop", { key: "100:a", pid: 100 });
  assert.equal(stopped.verification.passed, true);
  assert.deepEqual(fixture.killed, [{ pid: 100, signal: 15, expectedKey: "100:a" }]);
  assert.ok(!JSON.stringify(stopped).includes("hunter2"));
  const before = fixture.killed.length;
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "200:b", pid: 999 }), code("TARGET_NOT_FOUND"), "a key with a different pid is a recycled-pid hazard");
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "ghost", pid: 200 }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "200:b", pid: 1 }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "200:b", pid: 200, force: true }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "200:b", pid: 200, extra: 1 }), code("INVALID_COMMAND_INPUT"));
  assert.equal(fixture.killed.length, before, "no rejected request reached the kill RPC");
  const forced = await run(fixture, "task-manager.process.stop", { key: "200:b", pid: 200, force: true, confirmForce: true });
  assert.deepEqual([forced.result.signal, fixture.killed.at(-1).signal], ["kill", 9]);
});

test("a stop whose signal was delivered but whose process did not exit fails verification instead of claiming success", async () => {
  const fixture = build();
  fixture.app.exitOnKill = false;
  fixture.model.processGone = async () => ({ gone: false, state: "S" });
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "100:a", pid: 100 }), code("VERIFICATION_FAILED"));
});

test("a failed signal surfaces the owning RPC error and never reports success", async () => {
  const fixture = build();
  fixture.app.killResult = { success: false, error: "Administrator elevation is required." };
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "100:a", pid: 100 }), error => error.code === "CONTROL_NOT_ACTIONABLE" && /elevation/u.test(error.message));
});

test("a process the computer needs is not stopped, and the person is told so in their language", async () => {
  const fixture = build();
  fixture.app.t = (text) => `translated: ${text}`;
  fixture.app.killResult = { success: false, code: "NEEDED_BY_COMPUTER", error: "Root's own words" };
  await assert.rejects(run(fixture, "task-manager.process.stop", { key: "100:a", pid: 100 }), error => error.code === "CONTROL_NOT_ACTIONABLE"
    && error.message.startsWith("translated: This computer needs that process to run."));
});

test("a replaced window or unready page fails structurally", async () => {
  const fixture = build();
  fixture.app.liveFlag = false;
  await assert.rejects(run(fixture, "task-manager.view.open", { view: "services" }), anyCode("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  assert.equal(read(fixture, "task-manager.state").ready, false);
  const unready = build();
  unready.app.pages = null;
  assert.equal(read(unready, "task-manager.state").ready, false);
  await assert.rejects(run(unready, "task-manager.refresh"), anyCode("TARGET_NOT_READY", "CONTROL_NOT_ACTIONABLE"));
});

test("subscriptions fire on view changes and are disposed with the window", async () => {
  const fixture = build();
  const base = fixture.commands.sequence;
  await run(fixture, "task-manager.view.open", { view: "services" });
  assert.ok(fixture.commands.sequence > base);
  for (let i = 0; i < 50; i++) { const fresh=build();fresh.app.destroy();assert.equal(fresh.model.listeners.size,0); }
  fixture.commands.destroy();
  assert.equal(fixture.model.listeners.size, 0);
  assert.throws(() => fixture.commands.read("task-manager.state", {}), code("CONTRACT_CLOSED"));
});

test("human actions go through the executor and every UI-bound commandId exists in the contract", async () => {
  const fixture = build();
  const { app } = fixture;
  const calls = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { calls.push([id, input]); return execute(id, input); };
  await OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.view.open", { view: "applications" });
  assert.equal(app.activeTab, "applications");
  assert.equal(await OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.inspect", { kind: "processes", key: "ghost" }), null, "failures are logged and return null, never thrown into handlers");
  // inspector buttons: force stop uses the dialog as the human confirmation, then the same command
  app.selected = { kind: "processes", key: "200:b" };
  app.destructiveDialog = async () => true; app.alertDialog = async message => { throw new Error(`no alert expected: ${message}`); };
  await OsTaskManagerApp.prototype.performAction.call(app, "force");
  assert.deepEqual(calls.at(-1), ["task-manager.process.stop", { key: "200:b", pid: 200, force: true, confirmForce: true }]);
  app.selected = { kind: "processes", key: "100:a" };
  await OsTaskManagerApp.prototype.performAction.call(app, "end");
  assert.deepEqual(calls.at(-1), ["task-manager.process.stop", { key: "100:a", pid: 100, force: false, confirmForce: false }]);
  let declined = false; app.destructiveDialog = async () => false;
  app.selected = { kind: "processes", key: "200:b" }; const count = calls.length;
  await OsTaskManagerApp.prototype.performAction.call(app, "force");
  assert.equal(calls.length, count, "declining the human confirmation sends nothing");
  void declined;
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTaskManagerApp.js", import.meta.url)), "utf8");
  const ids = new Set(fixture.commands.describe().commands.map(item => item.id));
  const bound = [...source.matchAll(/(?:commandId:|runCommand\()\s*"([^"]+)"/gu)].map(match => match[1]);
  assert.ok(bound.length >= 8);
  for (const id of bound) assert.ok(ids.has(id), `${id} is used by the UI but absent from the contract`);
  assert.ok(!source.includes("attachApplicationContract("), "shared lifecycle discovers component fields before initialization/menu setup");
  assert.ok(source.includes("readManagerState = state(") && source.includes("openView = command("));
  assert.ok(!source.includes("installAgentViewCommand"), "the legacy callback-backed registration is gone");
});

test("a failed human stop shows the existing error dialog, in words and without raw errors", async () => {
  const fixture = build();
  const { app } = fixture;
  app.killResult = { success: false, error: "Administrator elevation is required." };
  app.selected = { kind: "processes", key: "100:a" };
  const alerts = [];
  app.alertDialog = async message => { alerts.push(message); };
  await OsTaskManagerApp.prototype.performAction.call(app, "end");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0], "alpha could not be ended.");
});

test("TM3: the inspector builds its controls once per inspected item and later samples only patch text", () => {
  const fixture = build();
  const { app } = fixture;
  let rebuilds = 0;
  const nodes = new Map();
  const body = { firstElementChild: null, set innerHTML(_value) { rebuilds += 1; nodes.clear(); this.firstElementChild = {}; }, querySelector(selector) { if (!nodes.has(selector)) nodes.set(selector, { textContent: "", dataset: {} }); return nodes.get(selector); } };
  app.inspector = { classList: classes(), querySelector: () => body };
  app.releaseCommandBindings = () => {};
  app.num = value => String(value); app.bytes = value => String(value);
  app.selected = { kind: "processes", key: "100:a" };
  OsTaskManagerApp.prototype.updateInspector.call(app);
  const button = nodes.get('[data-action="end"]');
  app.snapshot.processes[0].cpu = 50;
  OsTaskManagerApp.prototype.updateInspector.call(app);
  assert.equal(rebuilds, 1, "a second sample of the same process rebuilds nothing");
  assert.equal(nodes.get(".cpu").textContent, "50%");
  app.selected = { kind: "processes", key: "200:b" };
  OsTaskManagerApp.prototype.updateInspector.call(app);
  assert.equal(rebuilds, 2, "a different item gets its own controls");
  void button;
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

test("shared lifecycle owns command registration without an app-specific registry", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTaskManagerApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("attachApplicationContract("));
  assert.ok(!source.includes("registerCommand("), "no direct controller registration");
  assert.ok(!/this\.applicationContract\s*=/u.test(source), "pre-assigning would make the attach a silent no-op");
});

test("real click events on the window reach the shared executor and change state the user sees", async () => {
  const fixture = build();
  const { app } = fixture;
  const listeners = new Map();
  const buttons = VIEW_IDS.map(tab => ({ dataset: { tab }, classList: classes() }));
  const original = app.root;
  app.root = { ...original, addEventListener: (type, handler) => listeners.set(type, handler) };
  OsTaskManagerApp.prototype.bindUi.call(app);
  const target = (matches, extra = {}) => ({ closest: selector => matches.find(([pattern]) => selector.includes(pattern))?.[1] ?? null, dataset: {}, ...extra });
  const seen = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { seen.push([id, input]); return execute(id, input); };

  await listeners.get("click")({ target: target([["[data-tab]", { dataset: { tab: "processes" } }]]) });
  assert.equal(app.activeTab, "processes");
  assert.equal(fixture.title.textContent, "Processes");
  await listeners.get("click")({ target: target([["th[data-sort]", { dataset: { sort: "pid" }, closest: () => ({ dataset: { table: "processes" } }) }]]) });
  assert.deepEqual(app.sort.processes, ["pid", "desc"]);
  await listeners.get("click")({ target: target([["th[data-sort]", { dataset: { sort: "pid" }, closest: () => ({ dataset: { table: "processes" } }) }]]) });
  assert.deepEqual(app.sort.processes, ["pid", "asc"], "a second click toggles through the same command");
  assert.equal(listeners.has("input"), false, "the filter is the title bar search, not a page field");
  await listeners.get("click")({ target: target([["[data-kind=\"processes\"][data-key]", { dataset: { kind: "processes", key: "100:a" } }]]) });
  assert.equal(app.selected?.key, "100:a");
  const ids = new Set(seen.map(([id]) => id));   // repeats are runCommand retrying a still-settling (COMMAND_BUSY) command
  for (const id of ["task-manager.view.open", "task-manager.sort.set", "task-manager.inspect"]) assert.ok(ids.has(id), `${id} ran through the shared executor`);
  assert.ok(seen.filter(([id]) => id === "task-manager.sort.set").length >= 2);
  void buttons;
});

test("lifecycle: destroying the window releases the contract, subscription timer, socket handlers and telemetry", () => {
  const fixture = build();
  const { app } = fixture;
  const removed = [];
  app.appClient = { rpcClient: { socket: { off: (name) => removed.push(name) } } };
  app.metricsHandler = () => {}; app.windowHandler = () => {};
  app.renewTimer = setInterval(() => {}, 60_000);
  app.consumerId = "consumer-1";
  const rpcCalls = [];
  app.rpc = async (method) => { rpcCalls.push(method); };
  app.releaseCommandBindings = () => {};
  Object.assign(app, { _agentCommandCleanups: [], _agentMenuCommandCleanups: [], _agentTabCommandCleanups: [], config: {} });
  const previousDocument = globalThis.document;
  globalThis.document = { removeEventListener() {}, createElement: () => ({}) };
  try { OsTaskManagerApp.prototype.destroy.call(app); } catch (error) { if (!/Cannot read|is not a function|undefined/u.test(error.message)) throw error; } finally { globalThis.document = previousDocument; }
  assert.equal(app.destroyed, true);
  assert.deepEqual(removed.sort(), ["desktop-window-state-changed", "system-metrics-snapshot"]);
  assert.ok(rpcCalls.includes("SystemRpc.unsubscribeSystemMetrics"), "the sampler subscription is released");
});

test("live scenario: owned window, only synthetic processes, human parity, evidence only after cleanup", () => {
  const read = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const live = read("../../../../../scripts/test/task-manager-live-contract.mjs");
  const wrapper = read("../../../../../scripts/just/test-task-manager-live.sh");
  const app = read("../src/client/components/OsTaskManagerApp.js");
  assert.ok(live.includes("windowInstanceId") && live.includes("semanticResult") && live.includes("generation"), "locked to an owned window, generation and the shared result helper");
  assert.ok(!live.includes("--app-id"), "never resolves a window by app id alone (that could drive a user's window)");
  assert.ok(!/pgrep|pkill|killall|runuser/u.test(live), "the synthetic process is never searched for by name or command line (TASK review-fix)");
  assert.ok(live.includes("\"setpriv\"") && live.includes("sleep\", seconds") && live.includes("ownProcessMatches(record.identity"), "the sleep is started directly and every later signal is gated on its recorded identity");
  assert.ok(!/process\.kill\(|"-9"|SIGKILL/u.test(live), "no numeric-PID signals in fixture cleanup");
  assert.ok(live.includes("/usr/lib/appmage/appmage_process_identity.py") && live.includes("${record.pid}:${record.identity.startTime}"), "cleanup uses the kernel-bound identity helper");
  assert.ok(live.includes('mode === "scope" || mode === "complete"') && live.includes("if (approveScope)"), "scope approval is explicit opt-in, not part of the default run");
  assert.ok(live.includes('const crossUser = mode === "complete"') && live.includes('startSleeper("65534")'), "cross-user fixture is restricted to the explicitly authorized complete mode");
  assert.ok(live.includes("native-force-cancel-preserved-owned-process") && live.includes("native-force-confirm-stopped-owned-process"), "native cancel and confirm independently verify the owned process identity");
  assert.ok(live.includes('tm.command("task-manager.scope.release")') && live.includes("{ allUsers: false, elevated: false }"), "the approved scope is immediately released and independently checked");
  assert.ok(live.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > live.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  for (const marker of ["data-tab", "data-sort", "tm-inspector-close", 'data-action="end"', 'command: "task-manager.filter.set"', 'command: "task-manager.refresh"', '"task-manager.scope.widen"']) assert.ok(app.includes(marker), `live selector target exists in the window: ${marker}`);
  assert.ok(wrapper.includes("appmage-live-lib.mjs"), "the wrapper copies the shared helper");
});

test("T2: human actions that arrive while a stop is still verifying wait their turn instead of being dropped", async () => {
  const fixture = build();
  const { app } = fixture;
  // The old runCommand gave up after 3 s; a stop keeps the contract busy until the exit shows in the next sampler tick (up to ~6 s).
  let releaseStop;
  fixture.app.terminateProcess = async item => { await new Promise(resolve => { releaseStop = resolve; }); app.sample = { timestamp: Date.now() + 10, processes: app.snapshot.processes.filter(value => value.pid !== item.pid) }; return { success: true }; };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
    const stop = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.process.stop", { key: "100:a", pid: 100 });
    await flush();
    const filter = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.filter.set", { view: "processes", query: "" });
    const sort = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.sort.set", { view: "processes", key: "pid", direction: "asc" });
    for (let elapsed = 0; elapsed < 5500; elapsed += 250) { mock.timers.tick(250); await flush(); }   // well past the old 3 s give-up
    assert.equal(app.filter.processes, "", "nothing has run while the stop is busy, and nothing was dropped yet");
    assert.deepEqual(app.sort.processes, ["cpu", "desc"]);
    releaseStop();
    for (let elapsed = 0; elapsed < 8000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    await Promise.all([stop, filter, sort]);
    assert.deepEqual(app.sort.processes, ["pid", "asc"], "the queued sort ran after the stop settled");
    assert.equal(app.lastCommandError ?? null, null, "no queued action failed");
  } finally { mock.timers.reset(); }
});

test("T2: queued human actions keep their order, a failure does not block the ones behind it, and a closed window drops them", async () => {
  const fixture = build();
  const { app } = fixture;
  app.filter.processes = "";
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = async (id, input) => { order.push(`${id}:${input.query ?? input.key ?? ""}`); return execute(id, input); };
  const first = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.inspect", { kind: "processes", key: "ghost" });   // fails: unknown item
  const second = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.filter.set", { view: "processes", query: "a" });
  const third = OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.filter.set", { view: "processes", query: "al" });
  assert.equal(await first, null);
  assert.ok(await second);
  assert.ok(await third);
  assert.deepEqual(order, ["task-manager.inspect:ghost", "task-manager.filter.set:a", "task-manager.filter.set:al"]);
  assert.equal(app.filter.processes, "al", "the last keystroke wins");
  app.destroyed = true;
  assert.equal(await OsTaskManagerApp.prototype.runCommand.call(app, "task-manager.filter.set", { view: "processes", query: "x" }), null);
  assert.equal(order.length, 3, "nothing runs after the window closed");
});

test("A stop sends the process's exact key so the backend can refuse a recycled PID by kernel identity", async () => {
  const killed = [];
  const fixture = build({ killed });
  const outcome = await run(fixture, "task-manager.process.stop", { key: "100:a", pid: 100 });
  assert.equal(outcome.verification.passed, true);
  assert.deepEqual(killed.map(({ pid, signal, expectedKey }) => ({ pid, signal, expectedKey })), [{ pid: 100, signal: 15, expectedKey: "100:a" }]);
  const forced = build({ killed });
  await run(forced, "task-manager.process.stop", { key: "200:b", pid: 200, force: true, confirmForce: true });
  assert.deepEqual(killed.at(-1), { pid: 200, signal: 9, expectedKey: "200:b" });
});

test("A failed services query is shown and reported, never rendered as an empty list", async () => {
  const label = { textContent: "" };
  const warnings = [];
  let notified = 0;
  const kept = [{ name: "pipewire.service", scope: "user", load: "loaded", active: "active", sub: "running", desc: "Audio" }];
  const app = Object.assign(Object.create(OsTaskManagerApp.prototype), {
    services: kept, filter: { services: "" }, allScope: false, elevationToken: null, t: (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_m, key) => vars[key] ?? ""),
    log: { warn: (message, detail) => warnings.push([message, detail]) }, model: { notify: () => { notified += 1; } },
    pages: { services: { querySelector: selector => selector === ".tm-service-count" ? label : null } },
    rpc: async () => { throw Object.assign(new Error("Unable to query user services"), { code: "SERVICE_QUERY_FAILED" }); },
    renderServices() { throw new Error("must not re-render rows from a failed query"); }
  });
  await assert.rejects(OsTaskManagerApp.prototype.refreshServices.call(app), code("SERVICE_QUERY_FAILED"));
  assert.equal(app.services, kept, "the last known rows are kept, not replaced by an empty list");
  assert.match(label.textContent, /^The services could not be read\. Try again\.$/u);
  assert.deepEqual(app.servicesError, { code: "SERVICE_QUERY_FAILED", message: "Unable to query user services" });
  assert.equal(warnings.length, 1);
  assert.ok(notified >= 1);
  app.rpc = async () => [];
  app.renderServices = () => {};
  await OsTaskManagerApp.prototype.refreshServices.call(app);
  assert.equal(app.servicesError, null, "a later success clears the error");
});

test("The refresh command fails with the query error instead of claiming fresh data", async () => {
  const fixture = build();
  fixture.app.activeTab = "services";
  fixture.app.refreshCurrent = async () => { throw Object.assign(new Error("Unable to query user services"), { code: "SERVICE_QUERY_FAILED" }); };
  await assert.rejects(run(fixture, "task-manager.refresh"), code("SERVICE_QUERY_FAILED"));
});

test("Failed or malformed startup reads preserve rows, show the error and fail the refresh", async () => {
  const label = { textContent: "" };
  const kept = [{ name: "Owned startup fixture" }];
  const app = Object.assign(Object.create(OsTaskManagerApp.prototype), {
    startup: kept, filter: { startup: "" }, t: (message, vars = {}) => message.replace("{error}", vars.error || ""),
    pages: { startup: { querySelector: selector => selector === ".tm-startup-count" ? label : null } },
    model: { notify() {} }, log: { warn() {} },
    rpc: async () => { throw Object.assign(new Error("Read denied"), { code: "STARTUP_QUERY_FAILED" }); },
    renderStartup() { throw new Error("failed queries must not replace rows"); }
  });
  await assert.rejects(app.refreshStartup(), code("STARTUP_QUERY_FAILED"));
  assert.equal(app.startup, kept);
  assert.match(label.textContent, /^The startup applications could not be read\. Try again\.$/u);
  app.rpc = async () => null;
  await assert.rejects(app.refreshStartup(), code("STARTUP_QUERY_FAILED"));
  assert.equal(app.startup, kept);
  app.rpc = async () => [];
  let rendered = false;
  app.renderStartup = () => { rendered = true; };
  await app.refreshStartup();
  assert.deepEqual(app.startup, []);
  assert.equal(app.startupError, null);
  assert.equal(label.textContent, "");
  assert.equal(rendered, true);
});

test("query state distinguishes unread, failed retained rows and a successful empty startup list", () => {
  const fixture = build();
  assert.equal(read(fixture, "task-manager.state").queries.startup.status, "not-loaded");
  fixture.app.startupReadAt = 123;
  fixture.app.startupError = { code: "STARTUP_QUERY_FAILED", message: "private path details" };
  const failed = read(fixture, "task-manager.state").queries.startup;
  assert.deepEqual(failed, { status: "error", readAt: 123, errorCode: "STARTUP_QUERY_FAILED" });
  assert.ok(!JSON.stringify(failed).includes("private"));
  fixture.app.startupError = null;
  fixture.app.startup = [];
  assert.equal(read(fixture, "task-manager.state").queries.startup.status, "ready");
});

test("Application process drilldown persists across samples and normal navigation clears it", async () => {
  const fixture = build();
  await run(fixture, "task-manager.application.processes.show", { applicationId: "app-1" });
  assert.equal(fixture.app.activeTab, "processes");
  assert.equal(fixture.title.textContent, "Processes for Files");
  assert.deepEqual(read(fixture, "task-manager.list", { kind: "processes" }).rows.map(row => row.pid), [100]);
  fixture.app.snapshot = { ...fixture.app.snapshot, processes: [...fixture.app.snapshot.processes, { key: "300:c", pid: 300, name: "gamma" }] };
  assert.deepEqual(fixture.model.visibleProcesses().map(row => row.pid), [100]);
  assert.equal(read(fixture, "task-manager.state").processApplicationId, "app-1");
  await run(fixture, "task-manager.view.open", { view: "processes" });
  assert.equal(read(fixture, "task-manager.list", { kind: "processes" }).total, 3);
  assert.equal(read(fixture, "task-manager.state").processApplicationId, null);
});

test("Window-backed application rows are inspectable but never invent per-app PIDs", async () => {
  const fixture = build();
  fixture.app.windows = [{ appId: "org.appmage.Files", title: "Owned window" }];
  await run(fixture, "task-manager.inspect", { kind: "applications", key: "window:org.appmage.Files" });
  assert.equal(fixture.app.selected.key, "window:org.appmage.Files");
  await assert.rejects(run(fixture, "task-manager.application.processes.show", { applicationId: "window:org.appmage.Files" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "task-manager.application.processes.show", { applicationId: "gone" }), code("TARGET_NOT_FOUND"));
  assert.equal(fixture.app.processApplicationId, undefined);
});

test("Human View processes uses the same feature executor", async () => {
  const fixture = build();
  const calls = [];
  fixture.app.selected = { kind: "applications", key: "app-1" };
  fixture.app.runCommand = (id, input) => { calls.push([id, input]); return run(fixture, id, input); };
  await fixture.app.performAction("show-processes");
  assert.deepEqual(calls, [["task-manager.application.processes.show", { applicationId: "app-1" }]]);
  assert.equal(fixture.app.processApplicationId, "app-1");
});

test("review-fix: a recycled pid, another user's identical sleep, or a different argv is never mistaken for the process this run started", async () => {
  const { parseProcIdentity, ownProcessMatches } = await import("../../../../../scripts/test/task-manager-live-contract.mjs");
  const stat = (start) => `4242 (sleep) S 1 4242 4242 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 ${start} 7000000 100 18446744073709551615`;
  const status = uid => `Name:\tsleep\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
  const cmd = (...argv) => argv.join("\0") + "\0";
  const own = parseProcIdentity({ stat: stat(555000), status: status(1000), cmdline: cmd("sleep", "7123") });
  assert.deepEqual(own, { startTime: "555000", uid: "1000", argv: ["sleep", "7123"] });
  assert.equal(ownProcessMatches(own, parseProcIdentity({ stat: stat(555000), status: status(1000), cmdline: cmd("sleep", "7123") })), true, "the same incarnation matches");
  assert.equal(ownProcessMatches(own, parseProcIdentity({ stat: stat(999999), status: status(1000), cmdline: cmd("sleep", "7123") })), false, "pid reuse: same pid and argv, different start time");
  assert.equal(ownProcessMatches(own, parseProcIdentity({ stat: stat(555000), status: status(0), cmdline: cmd("sleep", "7123") })), false, "same numbers but another user's process");
  assert.equal(ownProcessMatches(own, parseProcIdentity({ stat: stat(555000), status: status(1000), cmdline: cmd("sleep", "7124") })), false, "a different sleep duration");
  assert.equal(ownProcessMatches(own, parseProcIdentity({ stat: stat(555000), status: status(1000), cmdline: cmd("sleep", "7123", "extra") })), false, "extra arguments");
  assert.equal(ownProcessMatches(own, null), false);
  assert.equal(ownProcessMatches(null, own), false);
  // a command name containing spaces and parentheses must not shift the start-time field
  assert.equal(parseProcIdentity({ stat: "9 (a) b) S 1 9 9 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 321 1 1", status: status(1), cmdline: cmd("x") }).startTime, "321");
});

test("the GPU card shows own and shared memory, and never 0 for a card without figures", async () => {
  const { OsTaskManagerApp } = await import("../src/client/components/OsTaskManagerApp.js");
  const view = { ofText: OsTaskManagerApp.prototype.ofText, bytes: (n) => `${n}B`, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key]) };
  const texts = (gpu) => OsTaskManagerApp.prototype.gpuMemoryTexts.call(view, gpu);
  assert.deepEqual(texts({ memoryUsedBytes: 3, memoryTotalBytes: 5, sharedUsedBytes: 0, sharedTotalBytes: 9 }), ["3B of 5B", "0B of 9B shared"]);
  assert.deepEqual(texts({ memoryUsedBytes: null, memoryTotalBytes: null, sharedUsedBytes: null, sharedTotalBytes: null }), ["This graphics card gives no memory figures"]);
});

test("an approval the person gave in this window is the person's: an agent lists, counts and ends only their own processes", async () => {
  const fixture = build({
    processes: [
      { key: "100:a", pid: 100, name: "alpha", cmd: "alpha", cpu: 5, mem: 1000, state: "S", user: "me", own: true },
      { key: "300:c", pid: 300, name: "rootd", cmd: `rootd ${SECRET}`, cpu: 1, mem: 7, state: "S", user: "0", own: false }
    ],
    applications: [{ id: "app-1", name: "Files", kind: "AppMage", cpu: 6, memoryBytes: 1007, processCount: 2, pids: [100, 300] }, { id: "app-2", name: "Daemon", kind: "System", cpu: 1, memoryBytes: 7, processCount: 1, pids: [300] }]
  });
  const { app, commands, killed } = fixture;
  Object.assign(app, { allScope: true, elevationToken: "person", mergedApplications: () => app.snapshot.applications });
  app.services.push({ name: "sshd.service", scope: "system", load: "loaded", active: "active", sub: "running", desc: "Remote" });
  const agent = { actor: "assistant" };
  const seen = (kind, by) => commands.read("task-manager.list", { kind }, by).value.rows.map(row => row.name);
  assert.deepEqual([seen("processes"), seen("services"), seen("applications")], [["alpha", "rootd"], ["pipewire.service", "sshd.service"], ["Files", "Daemon"]]);
  assert.deepEqual([seen("processes", agent), seen("services", agent), seen("applications", agent)], [["alpha"], ["pipewire.service"], ["Files"]]);
  assert.equal(commands.read("task-manager.list", { kind: "applications" }, agent).value.rows[0].memoryBytes, 1000);
  assert.throws(() => commands.read("task-manager.state", {}, agent), code("STATE_NOT_FOR_AGENTS"));     // what the window shows is the person's
  assert.deepEqual(app.model.snapshot("assistant").counts, { applications: 1, processes: 1, services: 1, startup: 1 });
  await assert.rejects(commands.execute("task-manager.process.stop", { key: "300:c", pid: 300 }, agent), code("TARGET_NOT_FOUND"));
  await assert.rejects(commands.execute("task-manager.inspect", { kind: "processes", key: "300:c" }, agent), code("TARGET_NOT_FOUND"));
  await assert.rejects(commands.execute("task-manager.application.end", { applicationId: "app-2" }, agent), code("TARGET_NOT_FOUND"));
  assert.deepEqual(killed, []);
  await commands.execute("task-manager.process.stop", { key: "300:c", pid: 300 });     // the person's own click still works
  assert.deepEqual(killed.map(item => item.pid), [300]);
});

test("the search count tells an agent nothing about the hidden command lines", async () => {
  const { commands } = build();
  const count = async (query, by) => (await commands.execute("task-manager.filter.set", { view: "processes", query }, by)).result.visible;
  assert.equal(await count("hunter2"), 1);                                  // the window's own search looks there too
  assert.equal(await count("hunter2", { actor: "assistant" }), 0);
  assert.equal(await count("alpha", { actor: "assistant" }), 1);
});
