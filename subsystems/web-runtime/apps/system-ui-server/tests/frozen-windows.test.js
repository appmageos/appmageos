// Windows whose page stopped responding. The native shell reports them through the
// desktop page; the server keeps the live list, tells the UI, and lets the Assistant recover one.
import test from "node:test";
import assert from "node:assert/strict";
import { FrozenWindows } from "../src/server/desktop/FrozenWindows.js";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js";

const AGENT = { window: "singleton-org.appmage.Agent", appId: "org.appmage.Agent", kind: "app" };

test("a frozen window is listed from its first report until it recovers", () => {
  let now = 1000;
  const frozen = new FrozenWindows({ now: () => now });
  frozen.report({ ...AGENT, state: "unresponsive" });
  now = 4000;
  frozen.report({ ...AGENT, state: "diagnosed", diagnosis: { stuckPids: [290755], webProcesses: [
    { pid: 290755, stuck: true, reason: "main thread waits on a lock (futex) and uses no CPU", wchan: "futex_do_wait", state: "S", threads: [{ tid: 1 }] },
    { pid: 290517, stuck: false, wchan: "poll_schedule_timeout", state: "S" },
  ] } });
  now = 6000;
  frozen.report({ ...AGENT, state: "prompted" });
  let [entry] = frozen.list();
  assert.equal(entry.state, "prompted");
  assert.equal(entry.since, 1000, "frozen since the first report");
  assert.equal(entry.frozenForMs, 5000);
  assert.deepEqual(entry.diagnosis.stuckPids, [290755]);
  assert.equal(entry.diagnosis.stuck.length, 1, "only the stuck process, no thread dumps");
  assert.equal(entry.diagnosis.stuck[0].threads, undefined);

  frozen.report({ ...AGENT, state: "waiting" });
  assert.equal(frozen.list()[0].state, "waiting", "Wait is not shown as a notice");
  assert.equal(frozen.list()[0].since, 1000, "still frozen since the first report");
  frozen.report({ ...AGENT, state: "reloaded" });
  frozen.report({ ...AGENT, state: "recovered" });
  assert.equal(frozen.list().length, 0, "recovered windows are not frozen");
  [entry] = frozen.list({ recent: true });
  assert.equal(entry.reloads, 1);
  now += 11 * 60 * 1000;
  assert.equal(frozen.list({ recent: true }).length, 0, "recovered ones are forgotten after a while");
});

test("malformed reports are refused and lookups accept app ids, names and window ids", () => {
  const frozen = new FrozenWindows();
  assert.equal(frozen.report({ window: "", state: "prompted" }), null);
  assert.equal(frozen.report({ window: "x", state: "exploded" }), null);
  frozen.report({ ...AGENT, state: "unresponsive" });
  frozen.report({ window: "panel", appId: "panel", kind: "shell", state: "reloaded" });
  assert.equal(frozen.find("org.appmage.Agent").window, AGENT.window);
  assert.equal(frozen.find("agent").window, AGENT.window);
  assert.equal(frozen.find("SINGLETON-org.appmage.Agent").window, AGENT.window);
  assert.equal(frozen.find("panel").kind, "shell");
  assert.equal(frozen.find("calculator"), null);
});

function rpcWith({ windows = [] } = {}) {
  const emitted = [];
  const service = { listWindows: async () => windows };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => service, io: { emit: (event, data) => emitted.push({ event, data }) } };
  rpc.log = { warn() {}, info() {}, error() {} };
  return { rpc, emitted, service };
}

test("reports reach the UI and the Assistant can list and recover frozen windows", async () => {
  const { rpc, emitted } = rpcWith();
  assert.deepEqual(await rpc.reportWindowResponsiveness({ ...AGENT, state: "prompted" }), { ok: true, state: "prompted" });
  assert.equal(emitted[0].event, "desktop.window-responsiveness");
  const listed = await rpc.listFrozenWindows({});
  assert.equal(listed.count, 1);
  assert.equal(listed.windows[0].appId, "org.appmage.Agent");

  const reply = await rpc.recoverFrozenWindow({ app: "agent" });
  assert.equal(reply.ok, true);
  assert.equal(reply.window, AGENT.window);
  assert.deepEqual(emitted.at(-1), { event: "desktop-window-recover", data: { window: AGENT.window, how: "reload" } });

  const waited = await rpc.recoverFrozenWindow({ app: "org.appmage.Agent", how: "wait" });
  assert.equal(waited.changed, false);
  assert.equal(emitted.at(-1).data.how, "wait");
});

test("recover finds an open window that was never reported (nobody clicked in it yet)", async () => {
  const { rpc, emitted } = rpcWith({ windows: [{ appId: "org.appmage.Calculator", windowInstanceId: "w-7", title: "Calculator" }] });
  const reply = await rpc.recoverFrozenWindow({ app: "calculator" });
  assert.equal(reply.window, "w-7");
  assert.equal(emitted.at(-1).event, "desktop-window-recover");
  const missing = await rpc.recoverFrozenWindow({ app: "org.appmage.Paint" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "NOT_FOUND");
});

test("the Assistant can ask the shell to check one window or all of them", async () => {
  const { rpc, emitted, service } = rpcWith({ windows: [{ appId: "org.appmage.Calculator", windowInstanceId: "w-7" }] });
  rpc.appServer.getService = async (name) => (name === "OSConfigurationService" ? { getSettings: async () => ({ frozenAppWaitSeconds: 10 }) } : service);
  const all = await rpc.checkFrozenWindows({});
  assert.deepEqual(emitted.at(-1), { event: "desktop-window-probe", data: {} });
  assert.equal(all.waitSeconds, 10);
  const one = await rpc.checkFrozenWindows({ app: "calculator" });
  assert.equal(one.checking, "w-7");
  assert.deepEqual(emitted.at(-1).data, { window: "w-7" });
  assert.equal((await rpc.checkFrozenWindows({ app: "panel" })).checking, "panel");
  assert.equal((await rpc.checkFrozenWindows({ app: "paint" })).error, "NOT_FOUND");
});

test("a page that does not answer a UI command is probed (frozen without anyone clicking)", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js").then((m) => ({ default: m.default || m.UiControllerService }));
  const emitted = [];
  const service = Object.create(UiControllerService.prototype);
  service.appServer = { io: { emit: (event, data) => emitted.push({ event, data }) } };
  service.pending = new Map();
  service.clients = new Map([["k", { surface: "app:calculator", windowInstanceId: "singleton-org.appmage.Calculator", instanceId: "c1", updatedAt: 1, socket: { emit() {} } }]]);
  service.rawAutomationEnabled = () => true;
  await assert.rejects(service.runBatch("app:calculator", [{ action: "eval", code: "return 1" }], 20), /timed out/);
  assert.deepEqual(emitted.at(-1), { event: "desktop-window-probe", data: { window: "singleton-org.appmage.Calculator" } });
  assert.equal(service.probeUnanswered({ surface: "shell:panel" }), "panel", "shell surfaces map to their window ids");
});
