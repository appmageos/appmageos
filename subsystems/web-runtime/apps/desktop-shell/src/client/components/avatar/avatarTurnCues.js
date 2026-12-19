// avatarTurnCues -- the avatar acts out what the Assistant is doing.
//
// Driven by the turn's own broadcasts (no model calls, no tokens): agent:tool-activity,
// agent:approval-request, agent:turn-outcome and the voice status. One place maps an event to
// a cue; AvatarTurnPerformer decides whether to play it (setting, visibility, rate limit,
// Reduce Motion). The model may still use avatar_control for expressive moments.

const CHILD_PREFIX = "subagent-"; // SubAgentManager CHILD_PREFIX: sub-agents act out nothing
export const MIN_GESTURE_GAP_MS = 2500;

// Sub-agents act out nothing, and neither does a voice probe.
function isChild(threadId) {
  return typeof threadId === "string" && (threadId.startsWith(CHILD_PREFIX) || /^(voice|text)-probe-/u.test(threadId));
}

/**
 * The cue for one event, or null. `turn` is the per-thread memory the performer keeps:
 * `{ started, tools, failed }`. Returns `{ gesture?, emotion?, reason }`.
 */
export function cueFor(kind, data = {}, turn = {}) {
  if (isChild(data.threadId)) return null;
  switch (kind) {
    case "voice-status":
      if (data.status === "thinking" || data.status === "processing") {
        return turn.started ? null : { emotion: "Thinking", gesture: "ponder", reason: "thinking" };
      }
      return null;
    case "tool-activity":
      if (data.toolName === "avatar_control") return null; // the model is already driving it
      if (data.phase === "started") {
        return turn.started ? null : { emotion: "Thinking", gesture: "ponder", reason: "working" };
      }
      if (data.phase === "finished" && (data.outcome === "denied" || data.outcome === "refused")) {
        return { emotion: "neutral", gesture: "shake_head", reason: "denied" };
      }
      return null;
    case "approval-request":
      return { emotion: "Surprised", gesture: "look_around", reason: "approval" };
    case "turn-outcome": {
      const outcome = data.outcome || {};
      if (data.type === "interrupted" || outcome.type === "stopped" || outcome.message?.stopped) {
        return { emotion: "neutral", reason: "stopped" };
      }
      if (outcome.type === "pendingApproval") return null; // approval-request covers it
      if (outcome.message?.error) return { emotion: "sad", gesture: "shrug", reason: "failed" };
      if (outcome.type === "message") {
        if (turn.failed) return { emotion: "neutral", gesture: "shrug", reason: "partly-failed" };
        return turn.tools > 0
          ? { emotion: "happy", gesture: "thumbs_up", reason: "done-work" }
          : { emotion: "happy", gesture: "nod", reason: "answered" };
      }
      return null;
    }
    default:
      return null;
  }
}

/** Keeps per-thread turn memory and plays cues through `controller`. */
export class AvatarTurnPerformer {
  constructor({ controller, now = () => Date.now(), reducedMotion = () => false, schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id) } = {}) {
    this.controller = controller;
    this.schedule = schedule;
    this.cancel = cancel;
    this._pending = null; // a gesture waiting for the gap (only the newest waits)
    this.now = now;
    this.reducedMotion = reducedMotion;
    this.enabled = true;
    this.turns = new Map(); // threadId -> { started, tools, failed }
    this._lastGestureAt = -Infinity;
  }

  setEnabled(enabled) {
    this.enabled = enabled !== false;
  }

  _turn(threadId) {
    const key = threadId || "";
    if (!this.turns.has(key)) this.turns.set(key, { started: false, tools: 0, failed: false });
    return this.turns.get(key);
  }

  /** Feed one event. Returns the cue that was played (for tests and logs), or null. */
  handle(kind, data = {}) {
    if (!this.enabled || !this.controller) return null;
    const turn = this._turn(data.threadId);
    const cue = cueFor(kind, data, turn);
    // Update the memory after deciding (the first step of a turn is what starts it).
    if (kind === "voice-status" && (data.status === "thinking" || data.status === "processing")) turn.started = true;
    if (kind === "tool-activity" && data.phase === "started" && data.toolName !== "avatar_control") { turn.started = true; turn.tools += 1; }
    if (kind === "tool-activity" && data.phase === "finished" && /^error:/.test(String(data.resultSummary || ""))) turn.failed = true;
    if (kind === "turn-outcome" && data.outcome?.type !== "pendingApproval") this.turns.delete(data.threadId || "");
    if (!cue) return null;
    const visible = this.controller.getState?.()?.visible !== false;
    if (!visible) return null; // never bring back an avatar the user hid or that stepped out
    if (cue.emotion) this.controller.applyEmotion?.(cue.emotion);
    let played = { ...cue };
    if (cue.gesture) {
      if (this._pending) { this.cancel(this._pending); this._pending = null; }
      const wait = MIN_GESTURE_GAP_MS - (this.now() - this._lastGestureAt);
      if (this.reducedMotion()) {
        played = { ...cue, gesture: undefined };
      } else if (wait > 0) {
        // Too soon after the last one: play it once the gap has passed (a newer cue replaces it).
        played = { ...cue, gesture: undefined, deferredGesture: cue.gesture };
        this._pending = this.schedule(() => { this._pending = null; this._play(cue.gesture); }, wait);
      } else {
        this._play(cue.gesture);
      }
    }
    return played;
  }

  _play(gesture) {
    if (!this.enabled || this.controller.getState?.()?.visible === false) return;
    this._lastGestureAt = this.now();
    // Turn cues are ambient: silent. A chime on every "ponder" and "nod" sounded twice per
    // exchange on a voice call (2026-12-05). Gestures someone asks for keep their sound.
    this.controller.playAnimation?.(gesture, undefined, { silent: true });
  }
}
