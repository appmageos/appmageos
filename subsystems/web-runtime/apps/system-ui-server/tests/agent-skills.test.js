import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SkillDefinition, GENERAL_TASK_SKILL } from "../src/server/ai/skills/SkillDefinition.js";
import { SkillRegistry } from "../src/server/ai/skills/SkillRegistry.js";
import { SkillJobRunner } from "../src/server/ai/skills/SkillJobRunner.js";
import { AgentEventBus } from "../src/server/ai/AgentEventBus.js";

function tmpSkillsDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-skillstest-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
  }
  return dir;
}

test("SkillDefinition requires id and name", () => {
  assert.throws(() => new SkillDefinition({ name: "x" }));
  assert.throws(() => new SkillDefinition({ id: "x" }));
});

test("SkillDefinition applies sane defaults for missing optional fields", () => {
  const skill = new SkillDefinition({ id: "x", name: "X" });
  assert.ok(skill.maxIterations > 0);
  assert.ok(skill.timeoutMs > 0);
});

test("general_task is always available and builtIn", () => {
  assert.equal(GENERAL_TASK_SKILL.id, "general_task");
  assert.equal(GENERAL_TASK_SKILL.builtIn, true);
});

test("SkillRegistry always includes general_task even with no skills directory", () => {
  const registry = new SkillRegistry({ toolLoop: {}, eventBus: new AgentEventBus(), skillsDir: "/does/not/exist" });
  const ids = registry.list().map((s) => s.id);
  assert.ok(ids.includes("general_task"));
});

test("SkillRegistry loads additional file-based skills from disk", async () => {
  const dir = tmpSkillsDir({ "research.json": { id: "research", name: "Research", description: "Look into something." } });
  const registry = new SkillRegistry({ toolLoop: {}, eventBus: new AgentEventBus(), skillsDir: dir });
  await registry.initPromise;
  const ids = registry.list().map((s) => s.id);
  assert.ok(ids.includes("general_task"));
  assert.ok(ids.includes("research"));
});

test("SkillRegistry skips a malformed skill file instead of crashing", () => {
  const dir = tmpSkillsDir({ "broken.json": { name: "missing id field" } });
  assert.doesNotThrow(() => new SkillRegistry({ toolLoop: {}, eventBus: new AgentEventBus(), skillsDir: dir }));
});

test("SkillRegistry does not let a file-based skill override the built-in general_task id", () => {
  const dir = tmpSkillsDir({ "general_task.json": { id: "general_task", name: "Overridden" } });
  const registry = new SkillRegistry({ toolLoop: {}, eventBus: new AgentEventBus(), skillsDir: dir });
  assert.equal(registry.get("general_task").name, "General task");
});

test("SkillRegistry.run returns an error for an unknown skill id", async () => {
  const registry = new SkillRegistry({ toolLoop: {}, eventBus: new AgentEventBus(), skillsDir: "/does/not/exist" });
  const result = await registry.run({ threadId: "t1", skillId: "nope", instruction: "do it" });
  assert.ok(result.error);
});

test("SkillJobRunner (foreground): runs to completion and emits skill:started + skill:completed", async () => {
  const eventBus = new AgentEventBus();
  const events = [];
  eventBus.on("skill:started", (e) => events.push(["started", e]));
  eventBus.on("skill:completed", (e) => events.push(["completed", e]));
  const fakeToolLoop = {
    startTurn: async () => ({ type: "message", message: { role: "assistant", content: "done", timestamp: Date.now() } }),
  };
  const runner = new SkillJobRunner({ toolLoop: fakeToolLoop, eventBus });
  const outcome = await runner.runSkill({
    threadId: "t1", config: {}, history: [], homeDir: "/home/x", policy: {},
    skill: GENERAL_TASK_SKILL, instruction: "do the thing", background: false,
  });
  assert.equal(outcome.type, "message");
  assert.equal(events[0][0], "started");
  assert.equal(events[1][0], "completed");
});

test("SkillJobRunner (background): returns a jobId immediately, then emits skill:completed once the underlying loop resolves", async () => {
  const eventBus = new AgentEventBus();
  let resolveLoop;
  const loopPromise = new Promise((resolve) => { resolveLoop = resolve; });
  const fakeToolLoop = { startTurn: () => loopPromise };
  const runner = new SkillJobRunner({ toolLoop: fakeToolLoop, eventBus, log: { warn: () => {} } });

  const completed = new Promise((resolve) => eventBus.on("skill:completed", resolve));
  const started = await runner.runSkill({
    threadId: "t1", config: {}, history: [], homeDir: "/home/x", policy: {},
    skill: GENERAL_TASK_SKILL, instruction: "do the thing", background: true,
  });
  assert.equal(started.status, "running");
  assert.ok(started.jobId);
  assert.equal(runner.getJob(started.jobId).status, "running");

  resolveLoop({ type: "message", message: { role: "assistant", content: "done later", timestamp: Date.now() } });
  const completedEvent = await completed;
  assert.equal(completedEvent.jobId, started.jobId);
  assert.equal(runner.getJob(started.jobId).status, "completed");
});

test("SkillJobRunner emits skill:failed (not an unhandled rejection) when the tool loop throws", async () => {
  const eventBus = new AgentEventBus();
  const fakeToolLoop = { startTurn: async () => { throw new Error("boom"); } };
  const runner = new SkillJobRunner({ toolLoop: fakeToolLoop, eventBus, log: { warn: () => {} } });
  await assert.rejects(() => runner.runSkill({
    threadId: "t1", config: {}, history: [], homeDir: "/home/x", policy: {},
    skill: GENERAL_TASK_SKILL, instruction: "do the thing", background: false,
  }));
  assert.equal(runner.getJob(runner.listJobsForThread("t1")[0].jobId).status, "failed");
});

test("SkillJobRunner surfaces a pendingApproval outcome as skill:pendingApproval, not skill:completed", async () => {
  const eventBus = new AgentEventBus();
  const events = [];
  eventBus.on("skill:pendingApproval", (e) => events.push(e));
  eventBus.on("skill:completed", () => events.push("SHOULD_NOT_FIRE"));
  const fakeToolLoop = { startTurn: async () => ({ type: "pendingApproval", approval: { id: "a1", toolName: "run_shell_command" } }) };
  const runner = new SkillJobRunner({ toolLoop: fakeToolLoop, eventBus });
  const outcome = await runner.runSkill({
    threadId: "t1", config: {}, history: [], homeDir: "/home/x", policy: {},
    skill: GENERAL_TASK_SKILL, instruction: "do something needing approval", background: false,
  });
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(events.length, 1);
  assert.equal(events[0].approval.id, "a1");
});

test("SkillJobRunner echoes the opaque `context` param back on every emitted event", async () => {
  const eventBus = new AgentEventBus();
  const seen = [];
  eventBus.on("skill:completed", (e) => seen.push(e.context));
  const fakeToolLoop = { startTurn: async () => ({ type: "message", message: { role: "assistant", content: "ok" } }) };
  const runner = new SkillJobRunner({ toolLoop: fakeToolLoop, eventBus });
  await runner.runSkill({
    threadId: "t1", config: {}, history: [], homeDir: "/home/x", policy: {},
    skill: GENERAL_TASK_SKILL, instruction: "x", background: false, context: { marker: 42 },
  });
  assert.deepEqual(seen, [{ marker: 42 }]);
});
