// 2026-12-09 showcase s04b: "set a 10 minute timer" made a one-time wake-up and nothing on
// screen showed it. The panel clock now counts it down, and going off is an alert, not "Assistant
// woke up".
import { test } from "node:test";
import assert from "node:assert/strict";
import { countdownsOf, countdownLabel } from "../src/server/ai/triggers/Countdowns.js";
import { AgentTriggerRunner } from "../src/server/ai/triggers/AgentTriggerRunner.js";
import { countdownText, nextCountdown } from "../../desktop-shell/src/client/components/applets/clockCountdown.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const now = Date.parse("2026-12-10T10:00:00Z");
const timer = { id: "t1", type: "schedule", enabled: true, label: "10 minute timer", instruction: "Tell the user the timer is done", createdAt: "2026-12-10T09:59:00Z", config: { atISO: "2026-12-10T10:09:00Z", repeatEveryMs: null } };

test("a one-time wake-up within a day is a countdown; repeats, watchers and far ones are not", () => {
  const list = countdownsOf([
    timer,
    { ...timer, id: "r", config: { atISO: "2026-12-10T10:05:00Z", repeatEveryMs: 60000 } },
    { ...timer, id: "f", type: "file", config: { path: "/x" } },
    { ...timer, id: "far", config: { atISO: "2026-12-13T10:00:00Z" } },
    { ...timer, id: "off", enabled: false },
  ], now);
  assert.deepEqual(list.map((c) => c.id), ["t1"]);
  assert.equal(list[0].label, "10 minute timer");
  assert.equal(countdownLabel({ instruction: "Remind me to take the tea out of the pot now please thanks" }).length <= 40, true);
});

test("the panel shows what is left", () => {
  assert.equal(countdownText(9 * 60_000 + 41_200), "9:42");
  assert.equal(countdownText(3_900_000), "1:05:00");
  assert.equal(countdownText(-5), "0:00");
  assert.equal(nextCountdown([{ dueAt: now + 5000 }, { dueAt: now + 1000 }], now).dueAt, now + 1000);
});

test("regression: a timer going off is an alert that stays, and the panel is told", async () => {
  const stored = [{ ...timer, config: { ...timer.config, atISO: new Date(Date.now() - 1000).toISOString() } }];
  const store = { list: async () => stored, get: async (id) => stored.find((t) => t.id === id), update: async (id, patch) => Object.assign(stored.find((t) => t.id === id), patch) };
  const notes = [], changes = [];
  const runner = new AgentTriggerRunner({ appServer: { getService: async () => ({ addNotification: async (n) => notes.push(n) }) }, agentService: { converse: async () => ({}) }, store, log: quiet, onChange: (c) => changes.push(c) });
  runner.resync = async () => {};
  await runner._sweep();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, "Time's up");
  assert.equal(notes[0].urgency, "critical", "it sounds the alert");
  assert.equal(notes[0].persistent, true);
  assert.deepEqual(changes, [{ finished: { id: "t1", label: "10 minute timer" } }]);
  assert.equal(stored[0].enabled, false);
});
