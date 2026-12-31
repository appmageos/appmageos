import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await read("./qualification.json"));
  const jobs = plan.operationInventory.jobs.map((job) => job.id).sort();
  const of = (kind) => [...new Set(plan.qualification.checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  const script = await read("./live/everyday.live.mjs");
  assert.deepEqual(jobs.filter((job) => !script.includes(`"${job}"`)), []);
});

test("what only the person does is no job of the Assistant", async () => {
  const { jobs, unsupportedJobs } = JSON.parse(await read("./qualification.json")).operationInventory;
  const rpcs = new Set(jobs.map((job) => job.execution.reference));
  for (const method of ["answerApproval", "resumeToolApproval", "setThreadRunMode", "setThreadPermissionProfile", "clearHistory", "deleteThread"]) assert.equal(rpcs.has(`AiAgentRpc.${method}`), false, method);
  for (const id of ["approval-answer", "run-mode-set", "profile-set", "history-clear", "thread-delete"]) assert.ok(unsupportedJobs.some((job) => job.id === id && job.reason), id);
});
