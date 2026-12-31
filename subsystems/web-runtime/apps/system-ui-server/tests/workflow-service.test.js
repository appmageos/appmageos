// The workflow service -- nothing is stored unless it validates, changes run only under
// the person's approval (bound to the exact steps), runs are recorded and continue after a
// restart, and a workflow can hand work to a conversation.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { WorkflowStore } from "../src/server/ai/workflows/WorkflowStore.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const commands = createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [path.join(repo, "project/agent-contracts/generated")] }) });

function setup({ results = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-svc-"));
  const calls = [];
  const notifications = [];
  const conversations = [];
  const agent = {
    identity: { getCurrentUser: () => ({ uid: 1000 }), requireCurrentUser: () => ({ uid: 1000 }) },
    osConfig: { getCurrentUserConfigDir: () => dir },
    toolLoop: {
      commands,
      runUnattended: async (request) => {
        calls.push(request);
        const r = results[request.cmd];
        return typeof r === "function" ? r(request) : r ?? { ok: true, result: { done: request.cmd } };
      },
    },
    _runAsOwner: (fn) => fn(),
    resolvePermissionPolicy: async () => null,
    converse: async (threadId, text, options) => { conversations.push({ threadId, text, options }); return {}; },
    _storeForCurrentUser: () => ({ setTitle: async (threadId, title) => conversations.push({ threadId, title }) }),
  };
  const notifier = { addNotification: async (n) => { notifications.push(n); return n; } };
  const appServer = { getService: async (name) => ({ AIAgentService: agent, OSNotificationService: notifier }[name] || null), getRpcSchema: async () => null };
  const service = new OsWorkflowService(appServer);
  return { service, calls, notifications, conversations, dir, appServer };
}

const changing = { id: "tidy", name: "Tidy", sample: { event: { dir: "/home/me/x" } }, steps: [
  { id: "made", do: "files mkdir", args: { path: "{{event.dir}}" } },
  { notify: "Made {{event.dir}}" },
] };
const reading = { id: "peek", name: "Peek", steps: [{ id: "c", do: "files list", args: { path: "~" } }, { notify: "Listed" }] };

test("nothing is saved unless it validates; errors come back to fix", async () => {
  const { service } = setup();
  const result = await service.create({ name: "Bad", steps: [{ do: "files move", args: { paths: "/a" } }] });
  assert.equal(result.ok, false);
  assert.equal(result.code, "INVALID_WORKFLOW");
  assert.equal(result.errors[0].at, "steps[0].args");
  assert.deepEqual((await service.list()).workflows, []);
});

test("a workflow that changes things runs only once the person approves it, exactly as approved", async () => {
  const { service, calls, notifications } = setup();
  const created = await service.create(changing);
  assert.equal(created.ok, true);
  assert.equal(created.approved, false);
  assert.equal((await service.list()).workflows[0].approved, false);
  assert.deepEqual(created.approvals.map((a) => [a.command, a.risk]), [["files mkdir", "local-write"]]);
  const refused = await service.run("tidy", { event: { dir: "/tmp/a" } });
  assert.equal(refused.code, "APPROVAL_REQUIRED");
  assert.equal(calls.length, 0);

  const approval = await service.approve("tidy");
  assert.deepEqual(approval.approval.commands, ["files mkdir"]);
  const ran = await service.run("tidy", { event: { dir: "/tmp/a" } });
  assert.equal(ran.status, "succeeded", JSON.stringify(ran));
  assert.deepEqual(calls[0].args, { path: "/tmp/a" });
  assert.deepEqual(calls[0].approved, { private: [], commands: ["files mkdir"], scripts: [] });
  assert.equal(calls[0].threadId, `workflow-${ran.runId}`);
  assert.deepEqual(notifications.map((n) => n.text), ["Made /tmp/a"]);

  // The same steps again keep the approval; different steps need a new one.
  assert.equal((await service.create(changing, { replace: true })).approved, true);
  const edited = { ...changing, steps: [...changing.steps, { do: "files mkdir", args: { path: "/tmp/b" } }] };
  assert.equal((await service.create(edited, { replace: true })).approved, false);
  assert.equal((await service.run("tidy")).code, "APPROVAL_REQUIRED");
  // A file changed on disk behind the approval's back is refused too.
  await service.approve("tidy");
  const file = path.join((await service._store()).dir, "tidy.json");
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  onDisk.steps[2].args.path = "/etc";
  fs.writeFileSync(file, JSON.stringify(onDisk));
  assert.equal((await service.run("tidy")).code, "APPROVAL_REQUIRED");
});

test("a read-only workflow needs no approval; create refuses to overwrite unasked", async () => {
  const { service } = setup();
  const created = await service.create(reading);
  assert.equal(created.approved, true);
  assert.equal((await service.list()).workflows[0].approved, true, "the list agrees");
  assert.equal((await service.create(reading)).code, "EXISTS");
  const ran = await service.run("peek");
  assert.equal(ran.status, "succeeded");
  const runs = await service.runs({ workflowId: "peek" });
  assert.equal(runs.runs.length, 1);
  const shown = await service.runShow(ran.runId);
  assert.deepEqual(shown.run.log.map((e) => e.kind), ["do", "notify"]);
  assert.equal(shown.run.stack, undefined, "the engine's position is not part of what is shown");
});

test("the dry run and validate never run a command or save a run", async () => {
  const { service, calls } = setup();
  await service.create(changing);
  const dry = await service.dryRun("tidy");
  assert.equal(dry.status, "succeeded");
  assert.deepEqual(dry.path[0].input, { path: "/home/me/x" });
  assert.equal((await service.validate(changing)).ok, true);
  assert.equal(calls.length, 0);
  assert.deepEqual((await service.runs()).runs, []);
});

test("an ask waits for the person; resume with the answer continues it", async () => {
  const { service, notifications } = setup();
  await service.create({ id: "confirm", name: "Confirm", steps: [{ id: "q", ask: "Archive it?", options: ["yes", "no"] }, { if: { field: "steps.q.answer", equals: "yes" }, then: [{ notify: "archived" }], else: [{ stop: "kept" }] }] });
  const run = await service.run("confirm");
  assert.equal(run.status, "waiting-input");
  assert.match(notifications[0].text, new RegExp(`workflow resume ${run.runId} --answer`, "u"));
  assert.equal((await service.resume(run.runId)).code, "ANSWER_REQUIRED");
  assert.equal((await service.resume(run.runId, { answer: "maybe" })).code, "BAD_ANSWER");
  assert.equal((await service.resume(run.runId, { answer: "yes" })).ok, true);
  await service._active.get(run.runId)?.promise;
  const done = await service.runShow(run.runId);
  assert.equal(done.run.status, "succeeded");
  assert.equal(notifications.at(-1).text, "archived");
});

test("waiting runs can be paused, resumed and cancelled; delete waits for runs to finish", async () => {
  const { service } = setup();
  await service.create({ id: "later", name: "Later", steps: [{ wait: { ms: 600_000 } }, { notify: "done" }] });
  const run = await service.run("later");
  assert.equal(run.status, "waiting");
  assert.equal((await service.pause(run.runId)).status, "paused");
  assert.equal((await service.remove("later")).code, "RUNS_ACTIVE");
  assert.equal((await service.resume(run.runId)).status, "waiting");
  assert.equal((await service.cancel(run.runId)).status, "cancelled");
  assert.equal((await service.runShow(run.runId)).run.status, "cancelled");
  assert.equal((await service.cancel(run.runId)).code, "NOT_ALLOWED");
  assert.equal((await service.remove("later")).deleted, true);
  await service.destroy();
});

test("after a restart, unfinished runs continue; a change cut off mid-step is not repeated", async () => {
  const first = setup();
  await first.service.create(reading);
  await first.service.create(changing);
  await first.service.approve("tidy");
  const store = new WorkflowStore(first.dir);
  // A read-only run stopped between its two steps, and a change cut off while running.
  const between = { runId: "run-restart-between", workflowId: "peek", digest: (await store.get("peek")).digest, status: "running", trigger: { kind: "manual" }, event: {}, context: {}, vars: {},
    steps: { c: { ok: true, result: [] } }, stack: [{ path: ["steps"], index: 1 }], inFlight: null, waiting: null, counters: { steps: 1, commands: 1 }, log: [], startedAt: new Date().toISOString(), endedAt: null };
  const cut = { ...between, runId: "run-restart-cut", workflowId: "tidy", digest: (await store.get("tidy")).digest, steps: {}, stack: [{ path: ["steps"], index: 1 }], inFlight: { at: "steps[0]", kind: "do", cmd: "files mkdir" } };
  await store.saveRun(between);
  await store.saveRun(cut);

  // A new service instance (the session server restarted) over the same user folder.
  const restored = new OsWorkflowService(first.appServer);
  first.notifications.length = 0;
  assert.equal((await restored.restore()).restored, 2);
  await Promise.all([...restored._active.values()].map((e) => e.promise));
  const a = await store.getRun("run-restart-between");
  const b = await store.getRun("run-restart-cut");
  assert.equal(a.status, "succeeded");
  assert.deepEqual(first.notifications.map((n) => n.text), ["Listed"], "only the step not yet done ran");
  assert.deepEqual([b.status, b.code], ["failed", "INTERRUPTED"]);
  assert.equal(first.calls.length, 0, "the cut-off mkdir was not run again");
});

test("thread steps hand work to a conversation, marked as coming from a workflow", async () => {
  const { service, conversations } = setup();
  const sent = await service.sendToThread({ threadId: "t-1", text: "New invoice filed", data: { file: "a.pdf" } });
  assert.deepEqual(sent, { ok: true, threadId: "t-1", queued: true });
  const opened = await service.newThread({ title: "Invoice a.pdf", agenda: "Check the totals", data: { total: 12 } });
  assert.match(opened.threadId, /^workflow-thread-/u);
  await new Promise((resolve) => setImmediate(resolve));
  const turns = conversations.filter((c) => c.text);
  assert.equal(turns[0].threadId, "t-1");
  assert.match(turns[0].text, /^\[Workflow message\] New invoice filed\n\nData:\n/u);
  assert.deepEqual(turns[0].options, { wakeKind: "workflow", untrustedSource: "workflow" });
  assert.equal(turns[1].threadId, opened.threadId);
  assert.match(turns[1].text, /^\[Workflow agenda\] Check the totals/u);
  assert.ok(conversations.some((c) => c.title === "Invoice a.pdf" && c.threadId === opened.threadId));
  assert.equal((await service.sendToThread({ threadId: "", text: "x" })).code, "INVALID_ARGS");
  (await service._agent())._isDeleted = async (id) => id === "gone";
  assert.deepEqual([(await service.sendToThread({ threadId: "gone", text: "x" })).code, (await service.sendToThread({ threadId: "t-1", text: "x" })).ok], ["NOT_FOUND", true], "a deleted conversation is not said to have got it");
});

// A run's steps execute inside the run's own job grant, so they keep working after
// the window that started it closes; the grant ends with the run. On the old code steps ran on
// the caller's connection and failed with RPC_CONTEXT_UNAVAILABLE once it closed.
test("a run's steps execute inside the run's job grant, which ends with the run", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const als = new AsyncLocalStorage();
  const seen = [];
  const opened = [];
  const closed = [];
  const { service, appServer } = setup({ results: { "files list": () => { seen.push(als.getStore()?.jobGrant || null); return { ok: true, result: [] }; } } });
  appServer.jobGrants = {
    scoped: async (jobId, fn) => { opened.push(jobId); try { return await als.run({ jobGrant: jobId }, fn); } finally { closed.push(jobId); } },
    close: (jobId, reason) => closed.push(`${jobId}:${reason}`),
  };
  await service.create(reading);
  const ran = await service.run("peek");
  assert.equal(ran.status, "succeeded", JSON.stringify(ran));
  assert.deepEqual(seen, [`workflow:${ran.runId}`]);
  assert.deepEqual(opened, [`workflow:${ran.runId}`]);
  assert.deepEqual(closed, [`workflow:${ran.runId}`]);
});

// A run resumed after a restart has no caller, so its grant would fall back to the
// owner's identity. The starter's scope is stored with the run and the resumed grant uses it.
test("a run keeps its starter's scope, stored with the run and used when it resumes after a restart", async () => {
  const first = setup();
  const opened = [];
  const narrow = { appId: "org.example.Notes", permissions: ["files:read"] };
  first.appServer.jobGrants = {
    scope: () => narrow,
    scoped: async (jobId, fn, options) => { opened.push([jobId, options?.scope || null]); return fn(); },
  };
  await first.service.create(reading);
  const ran = await first.service.run("peek");
  assert.deepEqual((await new WorkflowStore(first.dir).getRun(ran.runId)).grantScope, narrow);
  assert.deepEqual(opened, [[`workflow:${ran.runId}`, narrow]]);

  const store = new WorkflowStore(first.dir);
  await store.saveRun({ runId: "run-scope-resume", workflowId: "peek", digest: (await store.get("peek")).digest, status: "running", trigger: { kind: "manual" }, event: {}, context: {}, vars: {},
    steps: {}, stack: [{ path: ["steps"], index: 0 }], inFlight: null, waiting: null, counters: { steps: 0, commands: 0 }, log: [], startedAt: new Date().toISOString(), endedAt: null, grantScope: narrow });
  // After the restart nobody is calling: scope() has nothing; the stored scope is used.
  first.appServer.jobGrants.scope = () => null;
  opened.length = 0;
  const restored = new OsWorkflowService(first.appServer);
  await restored.restore();
  await Promise.all([...restored._active.values()].map((e) => e.promise));
  assert.deepEqual(opened, [["workflow:run-scope-resume", narrow]]);
});
