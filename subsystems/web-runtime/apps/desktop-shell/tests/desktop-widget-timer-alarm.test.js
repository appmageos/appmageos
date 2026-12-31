// The Timer widget ended in silence: it only turned to 00:00, and only while its workspace was shown.
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { followTimerAlarm } from "../src/client/DesktopWidgetModel.js";

const target = { widgetId: "t", workspace: "0,0" };
function fixture(rpc = null, properties = {}) {
  const calls = [], handlers = {};
  let count = 0;
  const widget = { id: "t", type: "timer", workspace: "0,0", timerDuration: 300, timerRemaining: 300, timerRunning: false, ...properties };
  const owner = createCanvasFixture({ currentWorkspaceKey: "0,0", workspaceLocalization: true, saveLayout() {}, t: (text) => text,
    appClient: { socket: { on: (name, handler) => { handlers[name] = handler; }, off() {} } } });
  owner.layout = { widgets: [widget] };
  owner.rpc = async (method, params) => {
    calls.push([method.replace("AiAgentRpc.", ""), params]);
    const own = await rpc?.(method, params);
    if (own !== undefined) return own;
    return method.endsWith("startTimer") ? { success: true, id: `alarm-${++count}` } : { success: true, now: Date.now(), countdowns: [] };
  };
  owner.initializeCapabilities();
  const run = (id, input = {}) => owner.applicationContract.execute(`desktop.widget.timer.${id}`, { ...target, ...input });
  return { owner, widget, calls, handlers, run };
}

test("starting sets the alarm for what is left; pause, reset and a new duration take it back", async () => {
  const f = fixture(null, { timerRemaining: 90 });
  await f.run("running.set", { value: true });
  assert.deepEqual(f.calls, [["startTimer", { seconds: 90, label: "Timer" }]]);
  await f.run("running.set", { value: false });
  assert.deepEqual(f.calls[1], ["cancelTrigger", { triggerId: "alarm-1" }]);
  assert.equal(f.widget.timerAlarm, undefined);
  for (const [id, input] of [["reset", {}], ["duration.set", { value: 600 }]]) {
    await f.run("running.set", { value: true });
    const alarm = f.widget.timerAlarm;
    await f.run(id, input);
    assert.deepEqual(f.calls.at(-1), ["cancelTrigger", { triggerId: alarm }], id);
    assert.equal(f.widget.timerRunning, false);
  }
});

test("two quick starts set one alarm", async () => {
  const f = fixture();
  await Promise.all([f.owner.applyWidgetTimer(target, "running", true), f.owner.applyWidgetTimer(target, "running", true)]);
  assert.equal(f.calls.filter(([method]) => method === "startTimer").length, 1);
});

test("without an alarm the widget doesn't count down, and a timer that can't be stopped stays", async () => {
  let fail = true;
  const f = fixture(() => { if (fail) throw new Error("offline"); });
  await assert.rejects(f.run("running.set", { value: true }));
  assert.equal(f.widget.timerRunning, false);
  fail = false; await f.run("running.set", { value: true });
  fail = true; await assert.rejects(f.run("running.set", { value: false }));
  assert.equal(f.widget.timerRunning, true);
  assert.equal(f.widget.timerAlarm, "alarm-1");
});

test("starting a timer that ended runs the whole time again", async () => {
  const f = fixture(null, { timerRemaining: 0 });
  await f.run("running.set", { value: true });
  assert.equal(f.calls[0][1].seconds, 300);
});

test("removing a running widget takes its alarm along", async () => {
  const f = fixture();
  f.owner.rerender = () => {};
  await f.run("running.set", { value: true });
  f.owner.removeWidgetById("t");
  assert.deepEqual(f.calls.at(-1), ["cancelTrigger", { triggerId: "alarm-1" }]);
});

test("the widget follows the timer service: time left, went off, cancelled elsewhere", () => {
  const widget = () => ({ timerRunning: true, timerAlarm: "a", timerRemaining: 200, timerDuration: 300 });
  let w = widget();
  assert.equal(followTimerAlarm(w, { now: 1000, countdowns: [{ id: "a", dueAt: 61_000 }] }), true);
  assert.equal(w.timerRemaining, 60);
  assert.equal(followTimerAlarm(w = widget(), { now: 0, countdowns: [], finished: { id: "a" } }), true);
  assert.deepEqual([w.timerRunning, w.timerRemaining, w.timerAlarm], [false, 0, undefined]);
  followTimerAlarm(w = widget(), { now: 0, countdowns: [] });
  assert.deepEqual([w.timerRunning, w.timerRemaining], [false, 200]);
  assert.equal(followTimerAlarm(w = widget(), undefined), false);
  assert.equal(w.timerRunning, true);
});

test("a timer left running before alarms existed gets one", async () => {
  const f = fixture(null, { timerRunning: true, timerRemaining: 100, _lastTick: Date.now() - 40_000 });
  f.owner.bindTimerAlarms();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(f.calls.map(([method]) => method), ["listCountdowns", "startTimer"]);
  assert.equal(f.calls[1][1].seconds, 60);
  assert.equal(typeof f.handlers["agent:countdowns"], "function");
});
