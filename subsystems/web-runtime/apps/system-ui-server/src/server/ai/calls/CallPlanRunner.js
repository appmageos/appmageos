// Runs the Assistant's approved call plans (Assistant phone calls design §3.3, §4). A plan is an
// ordered list of briefs from one conversation (the manager), approved once. Calls run one after
// another, never two at once (maxConcurrentAssistantCalls = 1 in v0.3); a busy line or no answer
// is retried as the brief says, without asking again; each outcome is reported to the manager,
// which may narrow or stop later calls (a widening edit is asked again, by the tool gate).
import crypto from "node:crypto";
import { RETRY_STATUSES, describeOutcome } from "../../voip/CallOutcome.js";
import { planWidening, normalizeBrief, describeBrief, planMinutes, prefixOnlyContact } from "../../voip/CallBrief.js";

/** The person's words a call plan is checked against: this turn's message and the one before. */
export const callPlanSaid = (scope) => [scope?.userText, scope?.earlierUserText].filter(Boolean).join("\n");

export const PLAN_DEFAULTS = Object.freeze({ maxCallsPerPlan: 5, gapSec: 15 });

/**
 * The briefs of a phone_call dial (one call: target + intent and brief fields) or plan/replan
 * (calls: [...]), cleaned and checked: {ok, briefs, errors, card}. `card` is the one approval
 * card's text (design §4.1 step 3). `said`: the person's words this turn and the one before, to
 * refuse a contact they named only by the start of its name (prefixOnlyContact). `contactOf(number)`:
 * {contactId, label} of the contact that number belongs to, or null.
 */
/** The numbers a phone_call dial/plan/replan would call, to look up whose they are first. */
export function callPlanNumbers(args = {}) {
  const raw = args.action === "dial" ? [{ target: args.target }] : (Array.isArray(args.calls) ? args.calls : []);
  return [...new Set(raw.map((c) => String((typeof c?.target === "string" ? c.target : c?.target?.number) || "").trim()).filter(Boolean))];
}

export function prepareCallPlan(args = {}, { maxCalls = PLAN_DEFAULTS.maxCallsPerPlan, defaults = {}, said = "", contactOf = null } = {}) {
  const raw = args.action === "dial" ? [{ ...(args.brief || {}), target: args.target, objective: args.intent || args.brief?.objective }] : (Array.isArray(args.calls) ? args.calls : []);
  const errors = [];
  if (!raw.length) errors.push("calls: give at least one call");
  if (raw.length > maxCalls) errors.push(`calls: at most ${maxCalls} calls in one plan`);
  const briefs = [];
  raw.slice(0, maxCalls).forEach((input, i) => {
    const { ok, brief, errors: own } = normalizeBrief({ ...input, accountId: input?.accountId || args.accountId }, { defaults });
    if (!ok) errors.push(...own.map((e) => (raw.length > 1 ? `call ${i + 1}: ${e}` : e)));
    // a contact named only by the start of its name is asked about first, never dialled on a guess
    else if (prefixOnlyContact(brief.target.contactId ? brief.target : { ...brief.target, ...(contactOf?.(brief.target.number) || {}) }, said)) errors.push(`${raw.length > 1 ? `call ${i + 1}: ` : ""}the person named only part of a name; ask whether they mean ${brief.target.contactId ? brief.target.label : contactOf?.(brief.target.number)?.label || brief.target.label}, and after they say yes set target.confirmed: true`);
    briefs.push(brief);
  });
  const card = `${briefs.length > 1 ? `Make these ${briefs.length} calls, one after another` : "Make this call"} (at most about ${planMinutes(briefs)} min of calls). The Assistant speaks for you, says it is an AI assistant, and the calls are transcribed.\n${briefs.map((b, i) => describeBrief(b, { index: briefs.length > 1 ? i : null })).join("\n")}`;
  return { ok: errors.length === 0, briefs, errors, card };
}

export class CallPlanRunner {
  /**
   * voip: {dial(opts) -> {callId}, waitForOutcome(callId) -> outcome};
   * deliver(plan, text, {outcome?, index?, final?}) reports to the manager conversation.
   */
  constructor({ voip, deliver, sleep = null, gapSec = PLAN_DEFAULTS.gapSec, log = null } = {}) {
    this.voip = voip;
    this.deliver = deliver;
    this.sleep = sleep || ((ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }));
    this.gapSec = gapSec;
    this.log = log;
    this.plans = new Map();
    this.queue = Promise.resolve(); // one call at a time, across plans
  }

  get active() { return [...this.plans.values()].filter((p) => p.status === "running" || p.status === "queued"); }

  /** Starts an approved plan; returns at once. The calls run in the background. */
  start({ threadId, briefs, accountId }) {
    const plan = { id: crypto.randomUUID(), threadId, accountId, briefs: briefs.slice(), results: [], current: -1, status: "queued", startedAt: new Date().toISOString() };
    this.plans.set(plan.id, plan);
    plan.done = (this.queue = this.queue.then(() => this._run(plan)).catch((error) => this.log?.warn?.(`Call plan ${plan.id} failed: ${error.message}`)));
    return this.view(plan);
  }

  view(plan) {
    return { planId: plan.id, status: plan.status, calls: plan.briefs.map((b, i) => ({ index: i, id: b.id, target: b.target.label || b.target.number, objective: b.objective, status: plan.results[i]?.status || (i === plan.current ? "calling" : "pending") })) };
  }

  get(planId) { return this.plans.get(planId) || null; }

  /** What a proposed change to a plan would widen (asked again) -- [] when it only narrows. */
  wideningOf(planId, briefs) {
    const plan = this._require(planId);
    return planWidening(plan.briefs, briefs);
  }

  /** Replaces the calls not yet started (the gate has already asked if this widens). */
  edit(planId, briefs) {
    const plan = this._require(planId);
    if (["done", "stopped"].includes(plan.status)) throw new Error("This plan has finished.");
    const kept = plan.briefs.slice(0, plan.current + 1);
    plan.briefs = [...kept, ...briefs.filter((b) => !kept.some((k) => k.id === b.id))];
    return this.view(plan);
  }

  /** Stops the plan: no further calls (a call in progress goes on until it ends). */
  stop(planId) {
    const plan = this._require(planId);
    if (!["done", "stopped"].includes(plan.status)) plan.status = "stopped";
    return this.view(plan);
  }

  _require(planId) {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error(`No call plan ${planId}.`);
    return plan;
  }

  async _run(plan) {
    if (plan.status === "stopped") return;
    plan.status = "running";
    for (let i = 0; i < plan.briefs.length && plan.status === "running"; i++) {
      plan.current = i;
      const brief = plan.briefs[i];
      const outcome = await this._call(plan, brief, i);
      plan.results[i] = outcome;
      const more = i + 1 < plan.briefs.length && plan.status === "running";
      const of = plan.briefs.length;
      const note = more ? `Next: call ${i + 2} of ${of} (${plan.briefs[i + 1].target.label || plan.briefs[i + 1].target.number}) in ${this.gapSec} s, unless you change or stop the plan.` : null;
      await this.deliver(plan, `${describeOutcome(outcome, { index: i, of: of > 1 ? of : null })}${note ? `\n${note}` : ""}`, { outcome, index: i, note });
      if (more) await this.sleep(this.gapSec * 1000);
    }
    const stopped = plan.status === "stopped";
    plan.status = stopped ? "stopped" : "done";
    if (plan.briefs.length > 1 || stopped) {
      const lines = plan.briefs.map((b, i) => `${b.target.label || b.target.number}: ${plan.results[i] ? `${plan.results[i].status.replace(/-/gu, " ")}${plan.results[i].facts.length ? ` (${plan.results[i].facts.map((f) => (f.label ? `${f.label} ${f.value}` : f.value)).join(", ")})` : ""}` : "not called"}`);
      await this.deliver(plan, `${stopped ? "The call plan was stopped." : "All calls are done."}\n${lines.join("\n")}`, { final: true });
    }
  }

  async _call(plan, brief, index) {
    let attempts = 0;
    for (;;) {
      attempts += 1;
      let outcome;
      try {
        const { callId } = await this.voip.dial({ brief, accountId: brief.accountId || plan.accountId, threadId: plan.threadId, planId: plan.id });
        outcome = await this.voip.waitForOutcome(callId);
      } catch (error) {
        outcome = { callId: null, status: "failed", summary: `Not called: ${error.message}`, facts: [], commitments: [], followUps: [], shared: [], blocked: [], handoffs: [], durationSec: 0 };
      }
      outcome = { ...outcome, briefId: brief.id, target: brief.target.label || brief.target.number, attempts };
      if (!RETRY_STATUSES.includes(outcome.status) || attempts > brief.retry.attempts || plan.status !== "running") return outcome;
      await this.deliver(plan, `${outcome.target}: ${outcome.status.replace(/-/gu, " ")}; trying again in ${brief.retry.spacingMin} min (same approved brief).`, { index, progress: true });
      await this.sleep(brief.retry.spacingMin * 60_000);
      if (plan.status !== "running") return outcome;
    }
  }
}
