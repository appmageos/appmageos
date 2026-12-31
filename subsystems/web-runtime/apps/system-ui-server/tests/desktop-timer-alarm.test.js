// A timer started on the desktop alerts the person at its end, once, without an Assistant turn.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentTriggerRunner } from "../src/server/ai/triggers/AgentTriggerRunner.js";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-timer-"));
  const notes = [], turns = [], finished = [];
  const store = new AgentTriggerStore(dir);
  const runner = new AgentTriggerRunner({ store, log: quiet, agentService: { converse: async (...args) => turns.push(args) },
    appServer: { getService: async () => ({ addNotification: async (note) => notes.push(note) }) }, onChange: (change) => finished.push(change.finished.id) });
  t.after(async () => { runner.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const service = Object.assign(Object.create(AIAgentService.prototype), { triggerRunner: runner, triggerStore: store, _emitCountdowns() {} });
  return { store, runner, service, notes, turns, finished };
}

test("it goes off on time, once, and only alerts", async (t) => {
  const f = await fixture(t);
  f.runner.start();
  const started = Date.now();
  const { id } = await f.service.startTimer({ seconds: 1, label: "Timer" });
  assert.deepEqual((await f.service.listCountdowns()).countdowns.map((c) => [c.id, c.label]), [[id, "Timer"]]);
  while (!f.finished.length && Date.now() - started < 4000) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(Date.now() - started < 4000, "not at the next five-second pass");
  await Promise.all([f.runner._sweep(), f.runner._sweep()]);
  assert.deepEqual(f.finished, [id]);
  assert.equal(f.notes.length, 1);
  assert.deepEqual([f.notes[0].urgency, f.notes[0].persistent, f.notes[0].appId], ["critical", true, null]);
  assert.equal(f.turns.length, 0, "no Assistant turn, so no cost");
  assert.deepEqual(await f.store.list(), []);
});

test("a cancelled one stays silent, and one that ended while the machine was off still alerts", async (t) => {
  const f = await fixture(t);
  const { id } = await f.service.startTimer({ seconds: 60, label: "Timer" });
  await f.store.update(id, { config: { atISO: new Date(Date.now() - 5000).toISOString(), alertOnly: true } });
  await f.service.cancelTrigger(id);
  await f.runner._sweep();
  assert.equal(f.notes.length, 0);
  const late = await f.service.startTimer({ seconds: 60, label: "Timer" });
  await f.store.update(late.id, { config: { atISO: new Date(Date.now() - 5000).toISOString(), alertOnly: true } });
  await f.runner._sweep();
  assert.equal(f.notes.length, 1);
});

test("timers started at the same moment are all kept", async (t) => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 8 }, () => f.service.startTimer({ seconds: 60, label: "Timer" })));
  assert.equal((await f.store.list()).length, 8);
});
