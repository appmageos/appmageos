// The avatar acts out the turn from its broadcasts (no model calls).
import test from "node:test";
import assert from "node:assert/strict";
import { cueFor, AvatarTurnPerformer, MIN_GESTURE_GAP_MS } from "../src/client/components/avatar/avatarTurnCues.js";

function fakeController(visible = true) {
  const calls = [];
  return { calls, getState: () => ({ visible }), applyEmotion: (e) => calls.push(["emotion", e]), playAnimation: (g, done, opts) => { calls.push(["gesture", g]); calls.silent = (calls.silent || []).concat(opts?.silent === true); return true; } };
}

test("mapping: thinking, approval, denied, success with work, plain answer, error, stopped", () => {
  assert.equal(cueFor("voice-status", { status: "thinking" }, {}).gesture, "ponder");
  assert.equal(cueFor("tool-activity", { phase: "started", toolName: "run_shell_command" }, {}).reason, "working");
  assert.equal(cueFor("tool-activity", { phase: "started", toolName: "run_shell_command" }, { started: true }), null, "once per turn");
  assert.equal(cueFor("approval-request", {}).gesture, "look_around");
  assert.equal(cueFor("tool-activity", { phase: "finished", outcome: "denied" }).gesture, "shake_head");
  assert.equal(cueFor("turn-outcome", { outcome: { type: "message", message: {} } }, { tools: 2 }).gesture, "thumbs_up");
  assert.equal(cueFor("turn-outcome", { outcome: { type: "message", message: {} } }, { tools: 0 }).gesture, "nod");
  assert.equal(cueFor("turn-outcome", { outcome: { type: "message", message: { error: true } } }).gesture, "shrug");
  assert.equal(cueFor("turn-outcome", { type: "interrupted" }).gesture, undefined);
  assert.equal(cueFor("turn-outcome", { outcome: { type: "pendingApproval" } }), null);
  assert.equal(cueFor("tool-activity", { phase: "started", toolName: "avatar_control" }), null, "the model drives it");
  assert.equal(cueFor("approval-request", { threadId: "subagent-abc" }), null, "sub-agents act out nothing");
  assert.equal(cueFor("tool-activity", { threadId: "voice-probe-214532-day", phase: "started" }), null, "a voice probe acts out nothing (2026-12-04: it chimed every few seconds)");
  assert.equal(cueFor("tool-activity", { threadId: "text-probe-214532-files", phase: "started" }), null, "nor does a text probe");
});

test("a whole turn: ponder once, thumbs up at the end; gestures rate limited", () => {
  let t = 0;
  const c = fakeController();
  const timers = [];
  const p = new AvatarTurnPerformer({ controller: c, now: () => t, schedule: (fn, ms) => { timers.push({ fn, at: t + ms }); return timers.length; }, cancel: (id) => { timers[id - 1].fn = null; } });
  p.handle("tool-activity", { threadId: "a", phase: "started", toolName: "read_file" });
  t += 500;
  p.handle("tool-activity", { threadId: "a", phase: "started", toolName: "list_dir" });
  t += 3000;
  p.handle("turn-outcome", { threadId: "a", outcome: { type: "message", message: {} } });
  assert.deepEqual(c.calls.filter(([k]) => k === "gesture").map(([, g]) => g), ["ponder", "thumbs_up"]);
  // A second turn right away: the face changes now, the gesture waits for the gap.
  t += 100;
  const played = p.handle("turn-outcome", { threadId: "b", outcome: { type: "message", message: { error: true } } });
  assert.equal(played.gesture, undefined);
  assert.equal(played.deferredGesture, "shrug");
  assert.equal(c.calls.at(-1)[1], "sad");
  t = timers.at(-1).at; timers.at(-1).fn();
  assert.equal(c.calls.at(-1)[1], "shrug", "played once the gap passed");
  assert.ok(MIN_GESTURE_GAP_MS > 1000);
});

test("off switch, hidden avatar and Reduce Motion are respected", () => {
  const hidden = fakeController(false);
  const p1 = new AvatarTurnPerformer({ controller: hidden });
  assert.equal(p1.handle("approval-request", {}), null);
  assert.equal(hidden.calls.length, 0, "never shown or animated while hidden");

  const c = fakeController();
  const p2 = new AvatarTurnPerformer({ controller: c });
  p2.setEnabled(false);
  assert.equal(p2.handle("approval-request", {}), null);
  assert.equal(c.calls.length, 0);

  const c3 = fakeController();
  const p3 = new AvatarTurnPerformer({ controller: c3, reducedMotion: () => true });
  p3.handle("approval-request", {});
  assert.deepEqual(c3.calls, [["emotion", "Surprised"]], "faces only, no gestures");
});

test("2026-12-05: turn cues play their gestures silently (no chime on every exchange)", () => {
  const controller = fakeController();
  const cues = new AvatarTurnPerformer({ controller, now: () => 100000, schedule: () => 1, cancel() {} });
  cues.handle("tool-activity", { threadId: "a", phase: "started", toolName: "read_file" });
  cues.handle("turn-outcome", { threadId: "a", outcome: { type: "message", message: {} } });
  assert.ok(controller.calls.some(([k]) => k === "gesture"), "a gesture played");
  assert.ok(controller.calls.silent.length > 0 && controller.calls.silent.every(Boolean), "every cue gesture is silent");
});
