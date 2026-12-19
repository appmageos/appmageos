// Runs a validated workflow, one step at a time. The run's whole position (a stack of
// step lists and loop counters) is plain JSON, saved after every step, so a run continues where
// it stopped after a restart. What each step does in the world comes from injected handlers, so
// the same engine runs real runs and dry runs (handlers mocked, nothing saved).
//
// Handlers: { do(cmd, args, ctx), script(text, ctx), agent({instruction, input, answers}, ctx),
//   notify({title, text}, ctx) } -> { ok, result?, error?, code? }.
import { randomUUID } from "node:crypto";
import { kindOf, listAt, atOf, limitsOf, digestOf } from "./WorkflowFormat.js";
import { resolveTemplates } from "./WorkflowTemplates.js";
import { evalCondition } from "./WorkflowConditions.js";

export const FINAL = Object.freeze(new Set(["succeeded", "failed", "cancelled"]));
const LOG_LIMIT = 2000;
const VALUE_LIMIT = 4096;
const SECRET_KEY = /pass(word|phrase)?|secret|token|api[-_]?key|credential|authorization|cookie|private[-_]?key/iu;

/** A copy safe to keep in history: secret-looking keys hidden, long values cut. */
export function redactForHistory(value, depth = 0) {
  if (depth > 6) return "[nested]";
  if (typeof value === "string") return value.length > 1000 ? `${value.slice(0, 1000)}… (${value.length} chars)` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactForHistory(item, depth + 1)).concat(value.length > 50 ? [`… ${value.length - 50} more`] : []);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 80).map(([key, item]) => [key, SECRET_KEY.test(key) ? "[redacted]" : redactForHistory(item, depth + 1)]));
  }
  return value;
}

function bounded(value) {
  const safe = redactForHistory(value);
  const text = JSON.stringify(safe ?? null);
  return text.length > VALUE_LIMIT ? { truncated: true, preview: text.slice(0, VALUE_LIMIT) } : safe;
}

export class WorkflowRunError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class WorkflowEngine {
  /**
   * @param {object} deps
   * @param {object} deps.handlers  the step handlers (see the top of this file)
   * @param {(run: object) => Promise<void>} [deps.save]  called after every step
   * @param {(cmd: string) => boolean} [deps.canRepeat]  whether a command cut off by a restart may run again (reads)
   * @param {() => number} [deps.now]
   * @param {boolean} [deps.dryRun]  waits pass at once; asks take sample answers
   */
  constructor({ handlers, save = async () => {}, canRepeat = () => false, now = () => Date.now(), dryRun = false, log = null } = {}) {
    this.handlers = handlers;
    this.save = save;
    this.canRepeat = canRepeat;
    this.now = now;
    this.dryRun = dryRun;
    this.log = log;
  }

  /** A new run record, not yet started. */
  createRun(workflow, { event = {}, context = {}, trigger = { kind: "manual" }, runId = null, answers = {} } = {}) {
    const startedAt = new Date(this.now()).toISOString();
    return {
      runId: runId || `run-${startedAt.replace(/[-:.TZ]/gu, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`,
      workflowId: workflow.id || null,
      workflowName: workflow.name || null,
      digest: digestOf(workflow),
      status: "running",
      trigger,
      event, context, vars: {}, steps: {},
      stack: [{ path: ["steps"], index: 0 }],
      inFlight: null, waiting: null,
      counters: { steps: 0, commands: 0 },
      log: [],
      startedAt, endedAt: null, error: null, code: null, stopReason: null,
      ...(this.dryRun ? { answers } : {}),
    };
  }

  /**
   * Runs until the run ends or must wait (a wait step, an ask, a pause). Saves after each step.
   * @returns {Promise<object>} the run
   */
  async advance(workflow, run, { signal = null } = {}) {
    const limits = limitsOf(workflow);
    if (run.inFlight) await this._recover(run);
    while (run.status === "running") {
      if (signal?.aborted || run.cancelRequested) { this._end(run, "cancelled", "CANCELLED", "The run was cancelled"); break; }
      if (run.pauseRequested) { run.status = "paused"; delete run.pauseRequested; break; }
      if (this.now() - Date.parse(run.startedAt) > limits.maxRunMs) { this._end(run, "failed", "RUN_TIME_LIMIT", `The run went past its time limit (${limits.maxRunMs} ms)`); break; }
      const frame = run.stack.at(-1);
      if (!frame) { this._end(run, "succeeded"); break; }
      const list = listAt(workflow, frame.path) || [];
      if (frame.index >= list.length) {
        try { this._endOfList(workflow, run, frame); } catch (error) { this._end(run, "failed", error.code || "STEP_FAILED", error.message); }
        await this.save(run);
        continue;
      }
      if (run.counters.steps >= limits.maxSteps) { this._end(run, "failed", "STEP_LIMIT", `The run reached its step limit (${limits.maxSteps})`); break; }
      run.counters.steps += 1;
      const path = [...frame.path, frame.index];
      frame.index += 1; // the step is done (or failed) once it returns
      try {
        await this._step(workflow, run, list[frame.index - 1], path, limits, signal);
      } catch (error) {
        const at = atOf(path);
        this._end(run, "failed", error.code || "STEP_FAILED", `${at}${list[frame.index - 1]?.id ? ` (${list[frame.index - 1].id})` : ""}: ${error.message}`);
        this._note(run, { at, id: list[frame.index - 1]?.id || null, kind: kindOf(list[frame.index - 1]), ok: false, code: error.code || "STEP_FAILED", error: error.message });
      }
      await this.save(run);
    }
    await this.save(run);
    return run;
  }

  /** Continues a run waiting on an ask, with the person's answer. */
  answer(run, text) {
    if (run.status !== "waiting-input" || !run.waiting?.ask) throw new WorkflowRunError("NOT_WAITING", "This run is not waiting for an answer");
    const { id, options } = run.waiting;
    if (options?.length && !options.includes(text)) throw new WorkflowRunError("BAD_ANSWER", `Answer with one of: ${options.join(", ")}`);
    if (id) run.steps[id] = { ok: true, answer: text, result: text };
    this._note(run, { at: run.waiting.at, id, kind: "ask", ok: true, result: text });
    run.waiting = null;
    run.status = "running";
    return run;
  }

  /** Whether a waiting run may continue now (a wait has passed; an ask has timed out). */
  due(run) {
    if (run.status !== "waiting" && run.status !== "waiting-input") return false;
    const at = Date.parse(run.waiting?.until || "");
    return Number.isFinite(at) && at <= this.now();
  }

  /** Moves a due waiting run back to running (an ask past its time fails). */
  wake(run) {
    if (!this.due(run)) return run;
    if (run.status === "waiting-input") {
      this._end(run, "failed", "ASK_TIMEOUT", `${run.waiting.at}: nobody answered "${run.waiting.question}" in time`);
    } else {
      this._note(run, { at: run.waiting.at, kind: "wait", ok: true, result: { waitedUntil: run.waiting.until } });
      run.status = "running";
    }
    run.waiting = null;
    return run;
  }

  // -- internals -------------------------------------------------------------------------------

  _data(run) {
    const item = [...run.stack].reverse().find((frame) => frame.loop?.kind === "each")?.loop.item;
    return {
      event: run.event, context: run.context, vars: run.vars, steps: run.steps,
      run: { id: run.runId, workflowId: run.workflowId, startedAt: run.startedAt, trigger: run.trigger },
      ...(item !== undefined ? { item } : {}),
    };
  }

  _resolve(run, value) {
    try { return resolveTemplates(value, this._data(run)); } catch (error) { throw new WorkflowRunError(error.code || "TEMPLATE_UNRESOLVED", error.message); }
  }

  _note(run, entry) {
    run.log.push({ ...entry, t: new Date(this.now()).toISOString() });
    if (run.log.length > LOG_LIMIT) run.log.splice(0, run.log.length - LOG_LIMIT, { note: "earlier entries dropped" });
  }

  _end(run, status, code = null, error = null) {
    run.status = status;
    run.code = code;
    run.error = error;
    run.endedAt = new Date(this.now()).toISOString();
    run.stack = [];
    run.waiting = null;
    delete run.cancelRequested;
  }

  async _recover(run) {
    const flight = run.inFlight;
    run.inFlight = null;
    if (flight.kind === "do" && this.canRepeat(flight.cmd)) {
      // A read cut off by the restart: run it again.
      run.stack.at(-1).index -= 1;
      run.counters.steps -= 1;
      this._note(run, { at: flight.at, kind: "do", note: "restarted after the service restarted (a read is safe to repeat)" });
      return;
    }
    if (flight.kind === "agent" || flight.kind === "notify") {
      run.stack.at(-1).index -= 1;
      run.counters.steps -= 1;
      return;
    }
    this._end(run, "failed", "INTERRUPTED", `${flight.at}: the service restarted while "${flight.cmd || flight.kind}" was running; whether it finished is unknown, so it is not run again`);
    this._note(run, { at: flight.at, kind: flight.kind, ok: false, code: "INTERRUPTED" });
  }

  _endOfList(workflow, run, frame) {
    const loop = frame.loop;
    if (!loop) { run.stack.pop(); return; }
    if (loop.kind === "each") {
      loop.i += 1;
      if (loop.i < loop.items.length) { loop.item = loop.items[loop.i]; frame.index = 0; return; }
      if (loop.id) run.steps[loop.id] = { ok: true, result: { count: loop.items.length } };
      run.stack.pop();
      return;
    }
    // repeat: stop when "until" holds, else go round again (bounded by max).
    const step = listAt(workflow, loop.stepPath.slice(0, -1))[loop.stepPath.at(-1)];
    if (evalCondition(step.repeat.until, this._data(run))) { run.stack.pop(); return; }
    loop.i += 1;
    if (loop.i >= loop.max) {
      run.stack.pop();
      throw new WorkflowRunError("REPEAT_LIMIT", `${atOf(loop.stepPath)}: "until" was still false after ${loop.max} rounds`);
    }
    frame.index = 0;
    if (step.repeat.delayMs) this._suspend(run, atOf(loop.stepPath), step.repeat.delayMs);
  }

  _suspend(run, at, ms) {
    if (this.dryRun) { this._note(run, { at, kind: "wait", ok: true, input: { ms }, note: "dry run: not waited" }); return; }
    run.status = "waiting";
    run.waiting = { at, until: new Date(this.now() + ms).toISOString() };
  }

  async _step(workflow, run, step, path, limits, signal) {
    const kind = kindOf(step);
    const at = atOf(path);
    const id = step.id || null;
    const ctx = { run, at, id, signal };
    switch (kind) {
      case "do":
      case "script": {
        const input = kind === "do" ? this._resolve(run, step.args ?? {}) : { script: step.script };
        const cmd = kind === "do" ? step.do : "shell run";
        run.inFlight = { at, kind, cmd };
        await this.save(run);
        const started = this.now();
        const out = kind === "do"
          ? await this.handlers.do(cmd, input, ctx)
          : await this.handlers.script(step.script, { ...ctx, cwd: step.cwd || null });
        run.inFlight = null;
        run.counters.commands += 1;
        const record = { ok: out?.ok !== false, result: out?.result ?? null, ...(out?.ok === false ? { error: out.error || "failed", code: out.code || "COMMAND_FAILED" } : {}) };
        if (id) run.steps[id] = record;
        this._note(run, { at, id, kind, cmd, input: bounded(input), ok: record.ok, result: bounded(record.result), ...(record.ok ? {} : { code: record.code, error: record.error }), ms: this.now() - started, ...(out?.verified !== undefined ? { verified: out.verified } : {}), ...(out?.mocked ? { mocked: true } : {}) });
        if (!record.ok && step.onError !== "continue") throw new WorkflowRunError(record.code, `"${cmd}" failed: ${record.error}`);
        return;
      }
      case "if": {
        const holds = evalCondition(step.if, this._data(run));
        this._note(run, { at, id, kind, ok: true, result: holds ? "then" : step.else ? "else" : "skipped" });
        if (holds) run.stack.push({ path: [...path, "then"], index: 0 });
        else if (step.else) run.stack.push({ path: [...path, "else"], index: 0 });
        return;
      }
      case "switch": {
        const value = this._resolve(run, step.switch);
        const key = typeof value === "string" ? value : JSON.stringify(value);
        const branch = Object.hasOwn(step.cases, key) ? ["cases", key] : step.default ? ["default"] : null;
        this._note(run, { at, id, kind, input: bounded(value), ok: true, result: branch ? branch.join(".") : "no case" });
        if (branch) run.stack.push({ path: [...path, ...branch], index: 0 });
        return;
      }
      case "each": {
        const items = this._resolve(run, step.each);
        if (!Array.isArray(items)) throw new WorkflowRunError("EACH_NOT_LIST", `"${step.each}" is ${items === null ? "null" : typeof items}, not a list`);
        if (items.length > step.max) throw new WorkflowRunError("EACH_LIMIT", `"${step.each}" has ${items.length} items; this step allows at most ${step.max}`);
        this._note(run, { at, id, kind, ok: true, input: { count: items.length } });
        if (!items.length) { if (id) run.steps[id] = { ok: true, result: { count: 0 } }; return; }
        run.stack.push({ path: [...path, "steps"], index: 0, loop: { kind: "each", items, i: 0, item: items[0], id } });
        return;
      }
      case "repeat": {
        this._note(run, { at, id, kind, ok: true, input: { max: step.repeat.max } });
        run.stack.push({ path: [...path, "steps"], index: 0, loop: { kind: "repeat", stepPath: path, i: 0, max: step.repeat.max } });
        return;
      }
      case "wait": {
        const until = step.wait.until !== undefined ? Date.parse(this._resolve(run, step.wait.until)) : this.now() + step.wait.ms;
        if (!Number.isFinite(until)) throw new WorkflowRunError("WAIT_UNTIL", `"${step.wait.until}" is not a time`);
        const ms = Math.max(0, until - this.now());
        if (ms > limits.maxWaitMs) throw new WorkflowRunError("WAIT_LIMIT", `waiting ${ms} ms is past limits.maxWaitMs (${limits.maxWaitMs})`);
        if (this.dryRun || ms === 0) { this._note(run, { at, id, kind, ok: true, input: { ms }, ...(this.dryRun ? { note: "dry run: not waited" } : {}) }); return; }
        run.status = "waiting";
        run.waiting = { at, until: new Date(until).toISOString() };
        return;
      }
      case "set": {
        const values = this._resolve(run, step.set);
        Object.assign(run.vars, values);
        this._note(run, { at, id, kind, ok: true, input: bounded(values) });
        return;
      }
      case "ask": {
        const question = this._resolve(run, step.ask);
        if (this.dryRun) {
          const answer = run.answers?.[id] ?? step.options?.[0] ?? "(sample answer)";
          if (id) run.steps[id] = { ok: true, answer, result: answer };
          this._note(run, { at, id, kind, ok: true, input: { question, options: step.options || null }, result: answer, mocked: true });
          return;
        }
        run.status = "waiting-input";
        run.waiting = { ask: true, at, id, question, options: step.options || null, ...(step.timeoutMs ? { until: new Date(this.now() + step.timeoutMs).toISOString() } : {}) };
        this._note(run, { at, id, kind, input: { question, options: step.options || null }, note: "waiting for the person's answer" });
        await this.handlers.asked?.({ question, options: step.options || null }, ctx);
        return;
      }
      case "agent": {
        const request = { instruction: this._resolve(run, step.agent), input: step.input !== undefined ? this._resolve(run, step.input) : null, answers: step.answers || null };
        run.inFlight = { at, kind };
        await this.save(run);
        const out = await this.handlers.agent(request, ctx);
        run.inFlight = null;
        if (out?.ok === false) throw new WorkflowRunError(out.code || "AGENT_FAILED", out.error || "the model call failed");
        const text = String(out?.text ?? out?.answer ?? "").trim();
        let answer = String(out?.answer ?? text).trim();
        if (request.answers) {
          const match = request.answers.find((a) => a.toLowerCase() === answer.toLowerCase().replace(/[.!\s]+$/u, ""));
          if (!match) throw new WorkflowRunError("AGENT_ANSWER", `the model answered "${answer.slice(0, 80)}", not one of: ${request.answers.join(", ")}`);
          answer = match;
        }
        run.steps[id] = { ok: true, answer, text, result: answer };
        if (out?.usage) {
          // Model use, per step and for the run.
          run.usage = run.usage || { calls: 0 };
          run.usage.calls += 1;
          for (const [key, value] of Object.entries(out.usage)) if (Number.isFinite(value)) run.usage[key] = (run.usage[key] || 0) + value;
        }
        this._note(run, { at, id, kind, ok: true, input: bounded(request), result: bounded(answer), ...(out?.usage ? { usage: out.usage } : {}), ...(out?.mocked ? { mocked: true } : {}) });
        return;
      }
      case "notify": {
        const message = { title: step.title !== undefined ? this._resolve(run, step.title) : (workflow.name || "Workflow"), text: this._resolve(run, step.notify) };
        run.inFlight = { at, kind };
        const out = await this.handlers.notify(message, ctx);
        run.inFlight = null;
        this._note(run, { at, id, kind, ok: out?.ok !== false, input: message, ...(out?.mocked ? { mocked: true } : {}) });
        return;
      }
      case "stop": {
        const reason = this._resolve(run, step.stop);
        this._note(run, { at, id, kind, ok: true, input: { reason } });
        this._end(run, step.status === "failed" ? "failed" : "succeeded", step.status === "failed" ? "STOPPED" : null, step.status === "failed" ? reason : null);
        run.stopReason = reason;
        return;
      }
      default:
        throw new WorkflowRunError("BAD_STEP", "this step has no single kind (validate the workflow)");
    }
  }
}

/**
 * Runs a workflow on a sample event with every command mocked: nothing is done and nothing is
 * saved. Returns the path the run took and what each step would have been given.
 * @param {object} workflow
 * @param {{event?: object, context?: object, mocks?: Record<string, object>, answers?: Record<string, string>}} [options]
 *   mocks: by step id or by command, the result a command gives (default {ok: true}); answers: ask/agent answers by step id
 */
export async function dryRunWorkflow(workflow, { event, context, mocks = {}, answers = {} } = {}) {
  const mockFor = (ctx, key) => {
    const mock = (ctx.id && mocks[ctx.id]) || mocks[key];
    return mock && typeof mock === "object" && ("ok" in mock || "result" in mock) ? { ok: mock.ok !== false, result: mock.result ?? null, error: mock.error, code: mock.code, mocked: true } : { ok: true, result: mock ?? null, mocked: true };
  };
  const engine = new WorkflowEngine({
    dryRun: true,
    handlers: {
      do: async (cmd, _args, ctx) => mockFor(ctx, cmd),
      script: async (_text, ctx) => mockFor(ctx, "shell run"),
      agent: async (request, ctx) => {
        const given = answers[ctx.id] ?? mocks[ctx.id];
        const answer = typeof given === "string" ? given : request.answers?.[0] ?? "(sample answer)";
        return { ok: true, answer, text: answer, mocked: true };
      },
      notify: async () => ({ ok: true, mocked: true }),
    },
  });
  const run = engine.createRun(workflow, {
    event: event ?? workflow.sample?.event ?? {},
    context: context ?? workflow.sample?.context ?? {},
    trigger: { kind: "dry-run" },
    runId: "dry-run",
    answers,
  });
  await engine.advance(workflow, run);
  return {
    ok: run.status === "succeeded",
    status: run.status,
    ...(run.code ? { code: run.code, error: run.error } : {}),
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    path: run.log.map(({ t, ...entry }) => entry),
    steps: run.steps,
    vars: run.vars,
    counters: run.counters,
  };
}
