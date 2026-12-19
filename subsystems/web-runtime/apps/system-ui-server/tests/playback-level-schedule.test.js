// Playback level emitted when the audio is heard, not when it is queued.
import test from "node:test";
import assert from "node:assert/strict";
import { PlaybackLevelSchedule } from "../src/server/core/voice/PlaybackLevelSchedule.js";

const rmsOf = (buf) => buf[0] / 100; // test frames carry their level in the first byte

function chunk(levels, frameBytes = 1920) {
  const b = Buffer.alloc(levels.length * frameBytes);
  levels.forEach((l, i) => { b[i * frameBytes] = l; });
  return b;
}

test("levels come out at their play time, frame by frame", () => {
  const s = new PlaybackLevelSchedule({ rmsOf, bytesPerMs: 48 }); // 40 ms = 1920 bytes
  s.push(chunk([10, 20, 30]), 1000);
  assert.equal(s.due(999), null, "nothing before the audio is heard");
  assert.equal(s.due(1000), 0.1);
  assert.equal(s.due(1045), 0.2);
  assert.equal(s.due(1200), 0.3, "late tick: the latest started frame, older dropped");
  assert.equal(s.due(1300), null);
});

test("a second chunk queued behind the first plays after it", () => {
  const s = new PlaybackLevelSchedule({ rmsOf, bytesPerMs: 48 });
  s.push(chunk([10, 10]), 0);
  s.push(chunk([50]), 80);
  assert.equal(s.due(79), 0.1);
  assert.equal(s.due(80), 0.5);
  assert.equal(s.pending(100), true);
  assert.equal(s.pending(121), false);
});
