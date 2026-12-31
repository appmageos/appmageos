// PID-backed task controls are bound to an owned child incarnation
// (pid:starttime, checked by the pidfd helper) and have real process effects.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const helper = path.join(repoRoot, "mkosi.extra/usr/lib/appmage/appmage_process_identity.py");

function service(dir) {
  const runner = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) },
    { statePath: path.join(dir, "jobs.json"), processIdentityHelper: helper });
  runner.schedulePersist = () => {};
  return runner;
}
const state = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.slice(s.lastIndexOf(")") + 2).split(" ")[0]; } catch { return null; } };
async function until(check, label, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise(r => setTimeout(r, 20)); }
  assert.fail(`timed out waiting for ${label}`);
}
async function withChild(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-task-pid-"));
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const runner = service(dir);
  try { await run({ runner, child, closed }); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); clearTimeout(runner.persistTimer); fs.rmSync(dir, { recursive: true, force: true }); }
}

test("owned child: real stop, continue and terminate through the kernel-bound helper", async () => withChild(async ({ runner, child, closed }) => {
  const task = runner.createTask("app-install", "fixture");
  task.status = "running";
  const binding = await runner.bindTaskProcess(task, child);
  assert.ok(binding, "an owned live child is bound");
  assert.match(binding.key, new RegExp(`^${child.pid}:[0-9]+$`));
  assert.equal(task.toJSON().pausable, true);
  assert.equal(task.toJSON().cancellable, true);
  assert.equal(JSON.stringify(task).includes("processBinding"), false, "the binding never reaches history or clients");

  assert.deepEqual(await runner.pauseTask(task.id), { success: true });
  await until(() => state(child.pid) === "T", "SIGSTOP effect");
  assert.equal(task.status, "paused");

  assert.deepEqual(await runner.resumeTask(task.id), { success: true });
  await until(() => ["S", "R"].includes(state(child.pid)), "SIGCONT effect");
  assert.equal(task.status, "running");

  await runner.pauseTask(task.id);
  await until(() => state(child.pid) === "T", "second stop");
  assert.deepEqual(await runner.cancelTask(task.id), { success: true });
  assert.deepEqual(await closed, { code: null, signal: "SIGTERM" }, "a paused child is continued so its SIGTERM is delivered");
  assert.equal(task.status, "cancelled");
  assert.equal(task.processBinding, null, "the binding is dropped when the child exits");
  assert.equal(task.toJSON().cancellable, false);
}));

test("a recycled or exited incarnation is never signalled", async () => withChild(async ({ runner, child, closed }) => {
  const task = runner.createTask("app-install", "fixture");
  task.status = "running";
  const binding = await runner.bindTaskProcess(task, child);
  // A different incarnation for the same PID (as after PID reuse) is refused by the kernel check.
  task.processBinding = Object.freeze({ ...binding, key: `${child.pid}:1` });
  await assert.rejects(runner.pauseTask(task.id), { code: "STALE_TARGET" });
  assert.equal(state(child.pid) === "T", false, "the process was not stopped");
  assert.equal(task.status, "running");

  task.processBinding = binding;
  child.kill("SIGKILL");
  await closed;
  assert.equal(task.processBinding, null);
  await assert.rejects(runner.pauseTask(task.id), { code: "PROCESS_IDENTITY_UNAVAILABLE" }, "an exited child leaves only a bare PID");
  task.processBinding = binding; // even a retained stale binding is refused before any signal
  await assert.rejects(runner.cancelTask(task.id), { code: "STALE_TARGET" });
  assert.equal(task.cancelRequested, false);
}));

test("binding fails closed when the child is already gone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-task-pid-"));
  try {
    const runner = service(dir);
    const child = spawn("true", [], { stdio: "ignore" });
    await new Promise(resolve => child.once("exit", resolve));
    const task = runner.createTask("app-install", "fixture");
    assert.equal(await runner.bindTaskProcess(task, child), null);
    assert.equal(task.toJSON().pausable, false);
    assert.equal(await runner.bindTaskProcess(task, { pid: 1, once() {}, exitCode: null, signalCode: null }), null, "PID 1 is never bound");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a process that had already done its work is not reported as cancelled", async () => withChild(async ({ runner }) => {
  // Ends well when it is asked to stop, as a tool does that got the signal after its last step.
  const child = spawn("bash", ["-c", "trap 'exit 0' TERM; echo ready; while :; do sleep 0.05; done"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise(resolve => child.stdout.once("data", resolve));
    const task = runner.createTask("app-install", "fixture");
    task.status = "running";
    await runner.bindTaskProcess(task, child);
    await assert.rejects(runner.cancelTask(task.id), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.equal(task.status, "running", "its producer says how it ended");
    assert.equal(task.cancelRequested, false);
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
}));

test("App Center flatpak producers bind the owned child and settle a user cancellation as cancelled", () => {
  const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/server/services/app-center/FlatpakSource.js"), "utf8");
  assert.equal((source.match(/taskRunner\.bindTaskProcess\(task, child\)/g) || []).length, 1);
  assert.equal(/task\.pid = child\.pid/.test(source), false, "no producer records a bare PID");
  assert.equal((source.match(/if \(task\.cancelRequested && code !== 0\) \{\s*taskRunner\.markCancelled\(task\);/g) || []).length, 1);
});
