// Lip sync from the line itself: the viseme track follows the voice's loudness (pauses close the mouth) and its
// spectrum (a low vowel rounds the lips, a high one spreads them), and the controller plays it against the clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeVisemes } from "../src/client/components/avatar/animation/AvatarVisemeTrack.js";
import { AvatarLipSyncController } from "../src/client/components/avatar/animation/AvatarLipSyncController.js";

const rate = 24000;
const tone = (hz, seconds, amp = 0.5) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const concat = (...parts) => { const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const mean = (frames, a, b, key) => frames.slice(a, b).reduce((s, f) => s + f[key], 0) / (b - a);
const open = f => f.aa + f.oh + f.ee;

test("the mouth opens with the voice and closes in a pause", () => {
  const { frames, fps } = analyzeVisemes(concat(tone(1300, 0.5), new Float32Array(rate * 0.5), tone(1300, 0.5)), rate);
  assert.equal(fps, 60);
  assert.ok(frames.length >= 89 && frames.length <= 91);
  const speak = frames.slice(5, 25).map(open), pause = frames.slice(36, 54).map(open);
  assert.ok(Math.min(...speak) > 0.5, `open while speaking: ${Math.min(...speak)}`);
  assert.ok(Math.max(...pause) < 0.05, `closed in the pause: ${Math.max(...pause)}`);
});

test("a low voice rounds the lips, a high one spreads them", () => {
  const { frames } = analyzeVisemes(concat(tone(350, 0.5), tone(3000, 0.5)), rate);
  assert.ok(mean(frames, 5, 25, "oh") > mean(frames, 5, 25, "ee") * 3, "low: oh");
  assert.ok(mean(frames, 35, 55, "ee") > mean(frames, 35, 55, "oh") * 3, "high: ee");
});

test("the controller plays the track against the clock, then lets go", () => {
  const c = new AvatarLipSyncController();
  const set = {};
  c._vrm = { expressionManager: { setValue: (k, v) => { set[k] = v; } } };
  let now = 1000;
  c._now = () => now;
  const track = { fps: 60, frames: [...Array(30).fill({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }), ...Array(30).fill({ aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 })] };
  c.playTrack(track, 1100);
  now = 1050; for (let i = 0; i < 5; i++) c.update(1 / 60);
  assert.equal(set.aa, 0, "before the voice is heard the mouth stays shut");
  now = 1100 + 700; for (let i = 0; i < 5; i++) c.update(1 / 60);
  assert.ok(set.aa > 0.9, `open on the loud half: ${set.aa}`);
  now = 1100 + 1100; c.update(1 / 60);
  assert.equal(c._track, null, "track released after its end");
});

test("while a line is mouthed the lip sync reports active, so the renderer keeps its frame rate", () => {
  const c = new AvatarLipSyncController();
  assert.equal(c.isActive, false);
  c.playTrack({ fps: 60, frames: [{ aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 }] }, 0);
  assert.equal(c.isActive, true);
  c.stopTrack();
  assert.equal(c.isActive, false);
});
