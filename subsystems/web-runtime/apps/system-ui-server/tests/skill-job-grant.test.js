// A background skill run holds its own job grant (and is busy work for the
// session-end check) while it runs; a foreground run stays inside its turn's grant.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { SkillJobRunner } from "../src/server/ai/skills/SkillJobRunner.js";

const skill = { id: "general_task", name: "Task", timeoutMs: 60_000, maxIterations: 4 };

test("a background skill run's tool loop runs inside the grant the caller's wrap opens", async () => {
  const als = new AsyncLocalStorage();
  const seen = [];
  const wrapped = [];
  const eventBus = new EventEmitter();
  const done = new Promise((resolve) => eventBus.on("skill:completed", resolve));
  const runner = new SkillJobRunner({
    eventBus,
    toolLoop: { startTurn: async () => { seen.push(als.getStore()?.jobGrant || null); return { type: "message", message: { role: "assistant", content: "ok" } }; } },
  });
  const wrap = (jobId, fn) => { wrapped.push(jobId); return als.run({ jobGrant: `skill:${jobId}` }, fn); };
  const started = await runner.runSkill({ threadId: "t1", skill, instruction: "tidy", background: true, wrap });
  await done;
  assert.equal(started.status, "running");
  assert.deepEqual(wrapped, [started.jobId]);
  assert.deepEqual(seen, [`skill:${started.jobId}`]);

  seen.length = 0;
  await runner.runSkill({ threadId: "t1", skill, instruction: "now", background: false, wrap });
  assert.deepEqual(wrapped.length, 1, "a foreground run is not wrapped again");
  assert.deepEqual(seen, [null]);
});
