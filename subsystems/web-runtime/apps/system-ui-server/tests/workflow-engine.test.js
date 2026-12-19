// The workflow engine -- control steps, templates, limits, waits and asks, the dry run,
// the run history (redacted, retained), and runs that continue after a restart.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkflowEngine, dryRunWorkflow, redactForHistory } from "../src/server/ai/workflows/WorkflowEngine.js";
import { WorkflowStore } from "../src/server/ai/workflows/WorkflowStore.js";
import { evalCondition } from "../src/server/ai/workflows/WorkflowConditions.js";
import { resolveTemplates } from "../src/server/ai/workflows/WorkflowTemplates.js";

/** An engine whose commands are recorded; results by command (a function or a value). */
function rig({ results = {}, now = () => Date.now(), save, canRepeat } = {}) {
  const calls = [];
  const notes = [];
  const engine = new WorkflowEngine({
    now, save, canRepeat,
    handlers: {
      do: async (cmd, args, ctx) => {
        calls.push({ cmd, args, at: ctx.at });
        const r = results[cmd];
        return typeof r === "function" ? r(args, ctx) : r ?? { ok: true, result: null };
      },
      script: async (text) => { calls.push({ script: text }); return { ok: true, result: { exitCode: 0 } }; },
      agent: async (req) => { calls.push({ agent: req }); return typeof results.agent === "function" ? results.agent(req) : results.agent ?? { ok: true, answer: "yes" }; },
      notify: async (message) => { notes.push(message); return { ok: true }; },
    },
  });
  return { engine, calls, notes };
}

const start = async (engine, workflow, opts = {}) => {
  const run = engine.createRun(workflow, opts);
  await engine.advance(workflow, run);
  return run;
};

test("templates keep a whole value's type and write text into longer strings", () => {
  const data = { event: { n: 3, list: [1, 2], file: { name: "a.pdf" } } };
  assert.deepEqual(resolveTemplates({ a: "{{event.list}}", b: "n={{event.n}}", c: ["{{ event.file.name }}"] }, data), { a: [1, 2], b: "n=3", c: ["a.pdf"] });
  assert.throws(() => resolveTemplates("{{event.missing}}", data), /has no value/u);
  assert.equal(resolveTemplates("{{event.list[1]}}", data), 2);
});

test("conditions compare data without running code", () => {
  const data = { event: { subject: "Invoice 42", n: 5, tags: ["work", "urgent"], none: null } };
  assert.equal(evalCondition({ field: "event.subject", contains: "invoice", ignoreCase: true }, data), true);
  assert.equal(evalCondition({ field: "event.subject", contains: "invoice" }, data), false);
  assert.equal(evalCondition({ field: "event.tags", contains: "urgent" }, data), true);
  assert.equal(evalCondition({ field: "event.n", gte: 5 }, data), true);
  assert.equal(evalCondition({ field: "event.missing", exists: false }, data), true);
  assert.equal(evalCondition({ field: "event.none", exists: true }, data), false);
  assert.equal(evalCondition({ field: "event.subject", matches: "^inv", ignoreCase: true }, data), true);
  assert.equal(evalCondition({ all: [{ field: "event.n", lt: 10 }, { not: { field: "event.n", in: [1, 2] } }] }, data), true);
  assert.equal(evalCondition({ any: [{ field: "event.n", equals: "5" }, { field: "event.n", notEquals: 5 }] }, data), false, "no type coercion in equals");
});

test("the control steps take the right path and pass resolved inputs", async () => {
  const { engine, calls, notes } = rig({ results: { "files list": { ok: true, result: { items: ["a.pdf", "b.txt", "c.pdf"] } } } });
  const workflow = { name: "Sort", steps: [
    { id: "list", do: "files list", args: { path: "{{event.dir}}" } },
    { set: { count: 0 } },
    { id: "each", each: "{{steps.list.result.items}}", max: 10, steps: [
      { if: { field: "item", matches: "\\.pdf$" }, then: [{ do: "files move", args: { paths: "{{event.dir}}/{{item}}", to: "~/PDF" } }] },
    ] },
    { switch: "{{event.mode}}", cases: { loud: [{ notify: "Moved PDFs from {{event.dir}}" }] }, default: [{ notify: "quiet" }] },
  ] };
  const run = await start(engine, workflow, { event: { dir: "~/Downloads", mode: "loud" } });
  assert.equal(run.status, "succeeded", run.error);
  assert.deepEqual(calls.map((c) => c.args), [{ path: "~/Downloads" }, { paths: "~/Downloads/a.pdf", to: "~/PDF" }, { paths: "~/Downloads/c.pdf", to: "~/PDF" }]);
  assert.deepEqual(run.steps.each, { ok: true, result: { count: 3 } });
  assert.deepEqual(notes, [{ title: "Sort", text: "Moved PDFs from ~/Downloads" }]);
  assert.equal(run.vars.count, 0);
  assert.ok(run.log.some((e) => e.at === "steps[2].steps[0]" && e.result === "skipped"), "the b.txt round skipped its if");
});

test("repeat goes round until its condition holds, bounded by max", async () => {
  let n = 0;
  const { engine, calls } = rig({ results: { "media status": () => ({ ok: true, result: { playing: ++n >= 3 } }) } });
  const ok = await start(engine, { name: "R", steps: [{ repeat: { until: { field: "steps.s.result.playing", equals: true }, max: 5 }, steps: [{ id: "s", do: "media status" }] }] });
  assert.equal(ok.status, "succeeded");
  assert.equal(calls.length, 3);
  n = -100;
  const stuck = await start(engine, { name: "R", steps: [{ repeat: { until: { field: "steps.s.result.playing", equals: true }, max: 4 }, steps: [{ id: "s", do: "media status" }] }] });
  assert.equal(stuck.status, "failed");
  assert.equal(stuck.code, "REPEAT_LIMIT");
  assert.match(stuck.error, /steps\[0\]: "until" was still false after 4 rounds/u);
});

test("a failed command stops the run unless the step says continue", async () => {
  const { engine } = rig({ results: { "files move": { ok: false, code: "EXISTS", error: "already there" } } });
  const failed = await start(engine, { name: "F", steps: [{ id: "mv", do: "files move", args: { paths: "/a", to: "/b" } }, { notify: "after" }] });
  assert.equal(failed.status, "failed");
  assert.equal(failed.code, "EXISTS");
  assert.match(failed.error, /^steps\[0\] \(mv\): "files move" failed: already there$/u);
  assert.equal(failed.log.filter((e) => e.kind === "notify").length, 0);
  const { engine: e2, notes } = rig({ results: { "files move": { ok: false, code: "EXISTS", error: "already there" } } });
  const kept = await start(e2, { name: "F", steps: [{ id: "mv", do: "files move", args: { paths: "/a", to: "/b" }, onError: "continue" }, { if: { field: "steps.mv.ok", equals: false }, then: [{ notify: "{{steps.mv.error}}" }] }] });
  assert.equal(kept.status, "succeeded");
  assert.equal(notes[0].text, "already there");
});

test("limits: steps, run time, list size", async () => {
  const { engine } = rig();
  const many = await start(engine, { name: "L", limits: { maxSteps: 5 }, steps: [{ repeat: { until: { field: "event.never", exists: true }, max: 100 }, steps: [{ do: "media status" }] }] });
  assert.equal(many.code, "STEP_LIMIT");
  assert.equal(many.counters.steps, 5);
  let t = 0;
  const clock = rig({ now: () => t, results: { "media status": () => { t += 60_000; return { ok: true }; } } });
  const slow = await start(clock.engine, { name: "T", limits: { maxRunMs: 120_000 }, steps: [{ do: "media status" }, { do: "media status" }, { do: "media status" }, { do: "media status" }] });
  assert.equal(slow.code, "RUN_TIME_LIMIT");
  assert.equal(clock.calls.length, 3, "stops at the first step boundary past the limit");
  const big = await start(engine, { name: "E", steps: [{ each: "{{event.items}}", max: 2, steps: [{ notify: "x" }] }] }, { event: { items: [1, 2, 3] } });
  assert.equal(big.code, "EACH_LIMIT");
  const notList = await start(engine, { name: "E", steps: [{ each: "{{event.items}}", max: 2, steps: [{ notify: "x" }] }] }, { event: { items: "abc" } });
  assert.equal(notList.code, "EACH_NOT_LIST");
  const missing = await start(engine, { name: "M", steps: [{ notify: "{{event.subject}}" }] }, { event: {} });
  assert.equal(missing.code, "TEMPLATE_UNRESOLVED");
});

test("wait suspends the run until its time; ask waits for the person's answer", async () => {
  let t = Date.parse("2026-12-06T10:00:00Z");
  const { engine, notes } = rig({ now: () => t });
  const workflow = { name: "W", steps: [{ wait: { ms: 60_000 } }, { id: "ok", ask: "Send it?", options: ["yes", "no"], timeoutMs: 600_000 }, { if: { field: "steps.ok.answer", equals: "yes" }, then: [{ notify: "sent" }] }] };
  const run = await start(engine, workflow);
  assert.equal(run.status, "waiting");
  assert.equal(run.waiting.until, "2026-12-06T10:01:00.000Z");
  assert.equal(engine.due(run), false);
  t += 60_000;
  assert.equal(engine.due(run), true);
  engine.wake(run);
  await engine.advance(workflow, run);
  assert.equal(run.status, "waiting-input");
  assert.equal(run.waiting.question, "Send it?");
  assert.throws(() => engine.answer(run, "maybe"), /one of: yes, no/u);
  engine.answer(run, "yes");
  await engine.advance(workflow, run);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(notes.map((n) => n.text), ["sent"]);

  const unanswered = await start(engine, { name: "W", steps: [{ id: "q", ask: "Now?", timeoutMs: 1000 }] });
  t += 2000;
  engine.wake(unanswered);
  assert.equal(unanswered.status, "failed");
  assert.equal(unanswered.code, "ASK_TIMEOUT");
});

test("an agent step's answer must be one it was allowed to give", async () => {
  const { engine } = rig({ results: { agent: { ok: true, answer: "Yes.", usage: { model: "m", input: 120, output: 3 } } } });
  const ok = await start(engine, { name: "A", steps: [{ id: "k", agent: "Invoice?", answers: ["yes", "no"] }, { id: "k2", agent: "Again?" }] });
  assert.equal(ok.steps.k.answer, "yes");
  assert.deepEqual(ok.usage, { calls: 2, input: 240, output: 6 }, "model use is recorded for the run");
  assert.deepEqual(ok.log.find((e) => e.id === "k").usage, { model: "m", input: 120, output: 3 });
  const { engine: e2 } = rig({ results: { agent: { ok: true, answer: "Probably an invoice" } } });
  const bad = await start(e2, { name: "A", steps: [{ id: "k", agent: "Invoice?", answers: ["yes", "no"] }] });
  assert.equal(bad.code, "AGENT_ANSWER");
});

test("stop ends the run with its reason; cancel and pause act between steps", async () => {
  const { engine } = rig();
  const stopped = await start(engine, { name: "S", steps: [{ stop: "nothing new" }] });
  assert.deepEqual([stopped.status, stopped.stopReason], ["succeeded", "nothing new"]);
  const failed = await start(engine, { name: "S", steps: [{ stop: "bad input", status: "failed" }] });
  assert.deepEqual([failed.status, failed.code], ["failed", "STOPPED"]);

  const pausing = rig({ results: { "media status": (args, ctx) => { ctx.run.pauseRequested = true; return { ok: true }; } } });
  const wf = { name: "P", steps: [{ do: "media status" }, { notify: "after" }] };
  const run = await start(pausing.engine, wf);
  assert.equal(run.status, "paused");
  assert.equal(pausing.notes.length, 0);
  run.status = "running";
  await pausing.engine.advance(wf, run);
  assert.equal(run.status, "succeeded");
  assert.equal(pausing.notes.length, 1);

  const cancelling = rig({ results: { "media status": (args, ctx) => { ctx.run.cancelRequested = true; return { ok: true }; } } });
  const cancelled = await start(cancelling.engine, wf);
  assert.deepEqual([cancelled.status, cancelled.code], ["cancelled", "CANCELLED"]);
  assert.equal(cancelling.notes.length, 0);
});

test("history keeps each step's input and result, with secrets redacted and size bounded", async () => {
  const { engine } = rig({ results: { "accounts add": { ok: true, result: { token: "abc", id: 7, note: "x".repeat(5000) } } } });
  const run = await start(engine, { name: "H", steps: [{ id: "add", do: "accounts add", args: { user: "me", password: "hunter2", nested: { apiKey: "k" } } }] });
  const entry = run.log.find((e) => e.id === "add");
  assert.deepEqual(entry.input, { user: "me", password: "[redacted]", nested: { apiKey: "[redacted]" } });
  assert.equal(entry.result.token, "[redacted]");
  assert.match(entry.result.note, /… \(5000 chars\)$/u);
  assert.equal(typeof entry.ms, "number");
  assert.equal(JSON.stringify(run.log).includes("hunter2"), false);
  assert.deepEqual(redactForHistory({ Authorization: "Bearer x", ok: 1 }), { Authorization: "[redacted]", ok: 1 });
});

test("the dry run mocks every command, saves nothing, and returns the path with each step's input", async () => {
  const workflow = { name: "Invoices", sample: { event: { file: { path: "/d/a.pdf", name: "a.pdf" } } }, steps: [
    { id: "text", do: "files read", args: { paths: "{{event.file.path}}" } },
    { id: "kind", agent: "Invoice?", input: "{{steps.text.result}}", answers: ["yes", "no"] },
    { wait: { ms: 30_000 } },
    { if: { field: "steps.kind.answer", equals: "yes" }, then: [{ do: "files move", args: { paths: "{{event.file.path}}", to: "~/Invoices" } }], else: [{ stop: "not an invoice" }] },
  ] };
  const yes = await dryRunWorkflow(workflow, { mocks: { text: { ok: true, result: "INVOICE #42" } } });
  assert.equal(yes.status, "succeeded");
  assert.deepEqual(yes.path.map((e) => `${e.at}:${e.kind}`), ["steps[0]:do", "steps[1]:agent", "steps[2]:wait", "steps[3]:if", "steps[3].then[0]:do"]);
  assert.equal(yes.path[1].input.input, "INVOICE #42", "the mocked result flows into the next step");
  assert.deepEqual(yes.path[4].input, { paths: "/d/a.pdf", to: "~/Invoices" });
  assert.ok(yes.path.filter((e) => e.kind === "do").every((e) => e.mocked));
  assert.match(yes.path[2].note, /not waited/u);
  const no = await dryRunWorkflow(workflow, { answers: { kind: "no" }, event: { file: { path: "/d/b.png", name: "b.png" } } });
  assert.deepEqual([no.status, no.stopReason], ["succeeded", "not an invoice"]);
  assert.equal(no.path[0].input.paths, "/d/b.png", "a given event replaces the sample");
  const broken = await dryRunWorkflow(workflow, { mocks: { "files read": { ok: false, code: "NOT_FOUND", error: "no file" } } });
  assert.deepEqual([broken.status, broken.code], ["failed", "NOT_FOUND"]);
});

// -- persistence --------------------------------------------------------------------------------

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "wf-store-"));

test("a run is saved after every step and continues from where it was after a restart", async () => {
  const dir = tmp();
  const store = new WorkflowStore(dir);
  const workflow = { id: "three", name: "Three", steps: [{ id: "a", do: "files read", args: { paths: "/a" } }, { id: "b", do: "files mkdir", args: { path: "/b" } }, { id: "c", do: "files mkdir", args: { path: "/c" } }] };
  const saves = [];
  // Step b throws: the run fails there, and every step boundary before it was saved.
  const first = rig({ save: async (run) => { saves.push(run.counters.steps); await store.saveRun(run); }, results: { "files mkdir": () => { throw new Error("process killed"); } } });
  const run = first.engine.createRun(workflow);
  await store.saveRun(run);
  await first.engine.advance(workflow, run).catch(() => null);
  assert.ok(saves.length >= 3, `saved ${saves.length} times`);
  const onDisk = await store.getRun(run.runId);
  assert.deepEqual([onDisk.status, onDisk.steps.a.ok], ["failed", true]);

  // A cleaner crash: save a run in-flight on step b, then restart.
  const crashed = first.engine.createRun(workflow);
  crashed.steps.a = { ok: true, result: "A" };
  crashed.stack = [{ path: ["steps"], index: 2 }];
  crashed.counters.steps = 2;
  crashed.inFlight = { at: "steps[1]", kind: "do", cmd: "files mkdir" };
  await store.saveRun(crashed);
  const second = rig({ save: (r) => store.saveRun(r), canRepeat: (cmd) => cmd === "files read" });
  const restored = await store.getRun(crashed.runId);
  await second.engine.advance(workflow, restored);
  assert.equal(restored.status, "failed", "a change cut off by the restart is not repeated");
  assert.equal(restored.code, "INTERRUPTED");
  assert.equal(second.calls.length, 0);
  assert.equal((await store.getRun(crashed.runId)).status, "failed", "and that is saved");

  // A read cut off by the restart runs again, and the run continues to the end.
  const readCut = first.engine.createRun(workflow);
  readCut.stack = [{ path: ["steps"], index: 1 }];
  readCut.counters.steps = 1;
  readCut.inFlight = { at: "steps[0]", kind: "do", cmd: "files read" };
  await store.saveRun(readCut);
  const third = rig({ save: (r) => store.saveRun(r), canRepeat: (cmd) => cmd === "files read" });
  const again = await store.getRun(readCut.runId);
  await third.engine.advance(workflow, again);
  assert.equal(again.status, "succeeded", again.error);
  assert.deepEqual(third.calls.map((c) => c.cmd), ["files read", "files mkdir", "files mkdir"]);
});

test("a run resumes mid-loop from its saved stack", async () => {
  const dir = tmp();
  const store = new WorkflowStore(dir);
  const workflow = { id: "loop", name: "Loop", steps: [{ each: "{{event.items}}", max: 10, steps: [{ do: "files mkdir", args: { path: "{{item}}" } }] }] };
  let n = 0;
  const first = rig({ save: (r) => store.saveRun(r), results: { "files mkdir": (args, ctx) => { if (++n === 2) ctx.run.pauseRequested = true; return { ok: true }; } } });
  const run = first.engine.createRun(workflow, { event: { items: ["/1", "/2", "/3", "/4"] } });
  await first.engine.advance(workflow, run);
  assert.equal(run.status, "paused");
  // A new process reads it from disk and goes on.
  const loaded = await store.getRun(run.runId);
  loaded.status = "running";
  const second = rig({ save: (r) => store.saveRun(r) });
  await second.engine.advance(workflow, loaded);
  assert.equal(loaded.status, "succeeded");
  assert.deepEqual(second.calls.map((c) => c.args.path), ["/3", "/4"], "only the items not yet done");
});

test("run history is listed newest first and retention removes old and excess runs", async () => {
  const dir = tmp();
  let now = Date.parse("2026-12-06T00:00:00Z");
  const store = new WorkflowStore(dir, null, { retention: { runsPerWorkflow: 2, days: 30 }, now: () => now });
  const mk = (id, wf, status, day) => ({ runId: `run-test-${id}`, workflowId: wf, status, startedAt: `2026-12-0${day}T00:00:00.000Z`, endedAt: `2026-12-0${day}T00:01:00.000Z`, log: [], counters: {} });
  for (const r of [mk("a1", "a", "succeeded", 1), mk("a2", "a", "failed", 2), mk("a3", "a", "succeeded", 3), mk("a4", "a", "waiting", 4), mk("b1", "b", "succeeded", 5)]) await store.saveRun(r);
  assert.deepEqual((await store.listRuns()).map((r) => r.runId), ["run-test-b1", "run-test-a4", "run-test-a3", "run-test-a2", "run-test-a1"]);
  assert.deepEqual((await store.listRuns({ active: true })).map((r) => r.runId), ["run-test-a4"]);
  assert.deepEqual((await store.listRuns({ status: "failed" })).map((r) => r.runId), ["run-test-a2"]);
  assert.deepEqual((await store.listRuns({ since: "2026-12-04T00:00:00Z" })).map((r) => r.runId), ["run-test-b1", "run-test-a4"]);
  assert.equal(await store.prune(), 1, "a1 is beyond the newest two finished runs of a");
  now = Date.parse("2027-01-03T12:00:00Z"); // cutoff: Dec 4, 12:00
  assert.equal(await store.prune(), 2, "a2 and a3 are older than 30 days; b1 is not yet");
  assert.deepEqual((await store.listRuns()).map((r) => r.runId).sort(), ["run-test-a4", "run-test-b1"], "an unfinished run is never pruned");
  await assert.rejects(store.getRun("../../etc/passwd"), /not a run id/u);
  await assert.rejects(store.get("../x"), /not a workflow id/u);
});
