// TurnProgress -- what a turn has done so far, kept on disk until it finishes.
//
// A turn stores its reply only when it ends. If the Assistant restarts in the middle, the tools
// that already ran (with their side effects) would vanish from the conversation, and an approval
// the turn was waiting on would be lost with the process. While a turn runs, its steps -- and
// the approval it waits on -- are written to the thread store's turn_progress table; the row is
// removed when the turn ends. After a restart each row becomes an "interrupted" note listing the
// steps (unfinished ones marked interrupted), and a turn that was waiting on an approval is
// continued so the Assistant asks for it again: a fresh card instead of a dead one.

import crypto from "node:crypto";

const WRITE_DELAY_MS = 250;
const MAX_STEPS = 60;
const MAX_MORE = 2000; // beyond MAX_STEPS only the identity of a step is kept
// A turn is resumed after a restart, never abandoned -- but one that keeps dying with
// the process stops resuming here and waits, visibly, for the person.
export const MAX_RESUMES = 3;

/** A step's identity (tool + exact arguments), so a resumed turn can recognise the same call. */
export function stepFingerprint(toolName, args) {
  let text;
  try { text = JSON.stringify([toolName, args ?? null]); } catch { text = String(toolName); }
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
}

export class TurnProgress {
  constructor({ log = null, delayMs = WRITE_DELAY_MS } = {}) {
    this.log = log;
    this.delayMs = delayMs;
    this._turns = new Map(); // threadId -> { store, data, timer }
  }

  /** A turn starts (or an approval resumes one): `userText` is kept from the earlier start. */
  start(store, threadId, userText = null, { resumes = 0, steps = [] } = {}) {
    const turn = this._turns.get(threadId);
    if (turn) {
      turn.store = store;
      delete turn.data.waiting;
      this._write(threadId);
      return;
    }
    // A resumed turn keeps its original request, how often it was resumed, and the steps that
    // already ran (so a second restart still lists them).
    const data = { userText: userText ? String(userText).slice(0, 2000) : null, startedAt: Date.now(), steps: steps.slice(0, MAX_STEPS) };
    if (resumes) data.resumes = resumes;
    this._turns.set(threadId, { store, data, timer: null });
    this._write(threadId);
  }

  /** One tool-activity event ({ phase, callId, toolName, description, outcome }). */
  step(threadId, entry) {
    const turn = this._turns.get(threadId);
    if (!turn || !entry?.callId || !entry.toolName) return;
    const steps = turn.data.steps;
    const existing = steps.find((s) => s.callId === entry.callId);
    const next = {
      callId: entry.callId,
      toolName: entry.toolName,
      description: String(entry.description || entry.toolName).slice(0, 300),
      outcome: entry.phase === "finished" ? (entry.outcome || "executed") : "running",
    };
    if (!existing && entry.args !== undefined) next.fp = stepFingerprint(entry.toolName, entry.args);
    if (existing) Object.assign(existing, next);
    else if (steps.length < MAX_STEPS) steps.push(next);
    else if (next.fp && !(turn.data.more ||= []).includes(next.fp) && turn.data.more.length < MAX_MORE) turn.data.more.push(next.fp);
    this._schedule(threadId);
  }

  /** The turn paused on an approval. */
  waiting(threadId, approval) {
    const turn = this._turns.get(threadId);
    if (!turn) return;
    turn.data.waiting = { toolName: approval?.toolName || null, description: String(approval?.description || approval?.toolName || "").slice(0, 300) };
    this._write(threadId);
  }

  /** The turn ended (reply, error or Stop): nothing to restore. Returns what it had recorded. */
  finish(threadId) {
    const turn = this._turns.get(threadId);
    if (!turn) return null;
    clearTimeout(turn.timer);
    this._turns.delete(threadId);
    Promise.resolve(turn.store?.progressClear?.(threadId))
      .catch((error) => this.log?.warn?.("TurnProgress: could not clear", { threadId, error: error?.message }));
    return turn.data;
  }

  _schedule(threadId) {
    const turn = this._turns.get(threadId);
    if (!turn || turn.timer) return;
    turn.timer = setTimeout(() => { turn.timer = null; this._write(threadId); }, this.delayMs);
    turn.timer.unref?.();
  }

  _write(threadId) {
    const turn = this._turns.get(threadId);
    if (!turn) return;
    clearTimeout(turn.timer);
    turn.timer = null;
    Promise.resolve(turn.store?.progressPut?.(threadId, turn.data))
      .catch((error) => this.log?.warn?.("TurnProgress: could not save", { threadId, error: error?.message }));
  }
}

/** The steps a turn had done, or begun, when it was cut off (an error, a restart): kept on the message that says so. */
export function stepsBeforeFailure(data) {
  const steps = (Array.isArray(data?.steps) ? data.steps : []).map((s) => (s.outcome === "running" ? { ...s, outcome: "interrupted" } : s));
  return { ...(steps.length ? { toolActivity: steps } : {}), ...(data?.more?.length ? { moreSteps: data.more } : {}) };
}

/** The note stored in a thread whose turn was cut off by a restart. */
export function interruptedNote(data = {}) {
  const did = stepsBeforeFailure(data), steps = did.toolActivity || [];
  const lines = steps.map((s) => `- ${s.description}${s.outcome === "interrupted" ? " (interrupted: it may or may not have finished)" : ""}`);
  let content = data.waiting && resumable(data)
    ? `The Assistant restarted while waiting for your approval of: ${data.waiting.description}. It is continuing and will ask again.`
    : resumable(data)
      ? "The Assistant restarted while working on this. It is continuing where it stopped."
      : `The Assistant restarted ${MAX_RESUMES} times while working on this, so it has paused. Say "continue" to resume it.`;
  if (lines.length) content += `\n\nSteps that had already run:\n${lines.join("\n")}`;
  return { role: "assistant", content, timestamp: Date.now(), interrupted: true, ...did };
}

/** Whether a cut-off turn is continued automatically (not after MAX_RESUMES restarts in a row). */
export function resumable(data = {}) {
  return (Number(data.resumes) || 0) < MAX_RESUMES;
}

/** Fingerprints of the steps that were running when the process died: the resumed turn may not
 * repeat one of them blindly (it may already have happened). */
export function interruptedFingerprints(data = {}) {
  return (Array.isArray(data.steps) ? data.steps : []).filter((s) => s.outcome === "running" && s.fp).map((s) => s.fp);
}

/** What the continued turn is told (as the waking message). Every cut-off turn is
 * continued, not only one waiting on an approval; null once it stopped resuming. */
export function continuationText(data = {}) {
  // A turn waiting on an approval counts its restarts too: uncapped, one on a test laptop was continued 59+ times
  // (every service restart re-ran its Browser steps and asked again, 2026-12-11); it pauses like any other.
  if (!resumable(data)) return null;
  if (!data.waiting) {
    const interrupted = (Array.isArray(data.steps) ? data.steps : []).filter((s) => s.outcome === "running");
    return "[The Assistant restarted while working on this request. The steps listed in the previous message already ran; do not repeat them. "
      + (interrupted.length ? "A step marked interrupted may or may not have finished: read back its result before doing it again. " : "")
      + "Continue the task from where it stopped.]"
      + (data.userText ? `\nThe original request was: ${data.userText}` : "");
  }
  return `[The Assistant restarted while waiting for the user's approval of: ${data.waiting.description}. `
    + `The steps listed in the previous message already ran; do not repeat them. Continue the task: `
    + `if that action is still needed, request it again (the user will see a new approval card).]`
    + (data.userText ? `\nThe original request was: ${data.userText}` : "");
}
