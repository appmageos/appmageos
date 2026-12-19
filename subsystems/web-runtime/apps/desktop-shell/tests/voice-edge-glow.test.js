// The screen-edge glow follows the voice session: listening, thinking, speaking, off.
import test from "node:test";
import assert from "node:assert/strict";
import { GLOW_OFF, nextGlowState } from "../src/client/components/overlays/voiceEdgeGlowState.js";

const run = (events) => events.reduce((s, [e, p]) => nextGlowState(s, e, p), GLOW_OFF);

test("a call: listening -> thinking after the user's final words -> speaking -> listening -> off", () => {
  const sid = { voiceSessionId: "v1" };
  let s = run([["agentResponse", { type: "status", status: "listening", ...sid }]]);
  assert.equal(s.phase, "listening");
  s = nextGlowState(s, "agentResponse", { type: "voice_transcript", speaker: "user", isFinal: false, ...sid });
  assert.equal(s.phase, "listening", "interim words keep listening");
  s = nextGlowState(s, "agentResponse", { type: "voice_transcript", speaker: "user", isFinal: true, ...sid });
  assert.equal(s.phase, "thinking");
  s = nextGlowState(s, "agentResponse", { type: "status", status: "speaking", ...sid });
  assert.equal(s.phase, "speaking");
  s = nextGlowState(s, "agentResponse", { type: "interrupt", ...sid });
  assert.equal(s.phase, "listening");
  s = nextGlowState(s, "voice_session_ended", { reason: "stopped", ...sid });
  assert.deepEqual(s, GLOW_OFF);
});

test("off stays off for stray events; another session's end does not switch the current one off", () => {
  assert.deepEqual(run([["agentResponse", { type: "interrupt" }], ["agentResponse", { type: "voice_transcript", speaker: "user", isFinal: true }]]), GLOW_OFF);
  const s = run([["agentResponse", { type: "status", status: "listening", voiceSessionId: "v2" }], ["voice_session_ended", { voiceSessionId: "v1" }]]);
  assert.equal(s.phase, "listening");
});

function fakeDom() {
  const el = () => { const props = {}; return { dataset: {}, style: { props, setProperty(k, v) { props[k] = v; } }, setAttribute() {}, appendChild() {}, remove() {} }; };
  globalThis.document = { createElement: el };
  globalThis.window = globalThis.window || globalThis;
  window.Logger = class { warn() {} };
  return el;
}

test("the generic screen-edge glow: any feature shows it for a reason, in a theme tone and motion; reasons stack", async () => {
  const el = fakeDom();
  const { ScreenEdgeGlow, edgeGlowRequest } = await import("../src/client/components/overlays/ScreenEdgeGlow.js");
  const glow = new ScreenEdgeGlow({ mountRoot: el() });
  assert.equal(glow.el.dataset.on, "false");
  glow.show({ reason: "recording", tone: "danger", motion: "steady" });
  assert.deepEqual([glow.el.dataset.on, glow.el.dataset.reason, glow.el.dataset.motion], ["true", "recording", "steady"]);
  assert.equal(glow.el.style.props["--glow-tone"], "var(--os-danger)");
  glow.show({ reason: "alert", tone: "warning", motion: "breathe" });
  assert.equal(glow.state().reason, "alert", "the latest shown wins");
  glow.hide("alert");
  assert.equal(glow.state().reason, "recording", "the one before comes back");
  glow.hide("recording");
  assert.equal(glow.el.dataset.on, "false");
  glow.show({ reason: "ping", durationMs: 5 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(glow.state().on, false, "a timed glow goes out by itself");
  // Only theme tones and known motions: never arbitrary CSS from a caller.
  assert.throws(() => edgeGlowRequest({ reason: "x", tone: "red; background: url(x)" }), /tone/);
  assert.throws(() => edgeGlowRequest({ reason: "x", motion: "spin" }), /motion/);
  assert.throws(() => edgeGlowRequest({ reason: "" }), /reason/);
  glow.dispose();
});

test("the overlay offers the edge glow as commands and no longer lights it for voice by default", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  for (const id of ["desktop.edge-glow.state", "desktop.edge-glow.show", "desktop.edge-glow.hide"]) assert.match(src, new RegExp(`id: "${id.replaceAll(".", "\\.")}"`));
  assert.match(src, /this\.edgeGlow = new ScreenEdgeGlow\(/);
  assert.doesNotMatch(src, /new VoiceEdgeGlow\(/, "voice does not drive the screen edge by default");
});

test("voice as an opt-in source: the voice phases light the generic glow, and after a reconnect it goes off when the session is gone", async () => {
  const el = fakeDom();
  const { ScreenEdgeGlow } = await import("../src/client/components/overlays/ScreenEdgeGlow.js");
  const { VoiceEdgeGlow } = await import("../src/client/components/overlays/VoiceEdgeGlow.js");
  const glow = new ScreenEdgeGlow({ mountRoot: el() });
  const handlers = {};
  let active = true;
  const voice = new VoiceEdgeGlow({ glow, socket: { on: (e, h) => (handlers[e] = h), off() {} },
    rpc: async () => (active ? { active: true, voiceSessionId: "v1" } : { active: false }) });
  handlers.agentResponse({ type: "status", status: "listening", voiceSessionId: "v1" });
  await voice.recheck();
  assert.deepEqual([glow.state().reason, glow.state().motion], ["voice", "breathe"]);
  handlers.agentResponse({ type: "status", status: "speaking", voiceSessionId: "v1" });
  assert.equal(glow.state().motion, "pulse");
  handlers["agent:voice-level"]({ source: "playback", rms: 0.1 });
  assert.equal(glow.el.style.props["--glow-level"], "0.4");
  active = false;
  handlers.connect();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(voice.phase, "off");
  assert.equal(glow.state().on, false);
});

test("the endless animations run only while the edge is lit, so an unlit edge draws no frames", async () => {
  const { SCREEN_EDGE_GLOW_STYLES } = await import("../src/client/components/overlays/ScreenEdgeGlow.js");
  const endless = SCREEN_EDGE_GLOW_STYLES.split("\n").filter((line) => /animation:[^;]*infinite/.test(line));
  assert.equal(endless.length, 2);
  for (const line of endless) assert.match(line, /\.os-edge-glow\[data-on="true"\]/);
});
