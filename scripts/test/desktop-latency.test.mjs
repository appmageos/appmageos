// How `just desktop-latency` reads a reaction, an animation and a stutter out of the times at which pictures reached the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const perf = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../perf");
function python(code) {
  const run = spawnSync("python3", ["-B", "-c", `import json, sys
sys.path.insert(0, ${JSON.stringify(perf)})
from desktop_latency import *
print(json.dumps(${code}))`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("the first picture is the reaction and the last of the run is the end", () => {
  assert.deepEqual(python("reaction([9.9, 10.05, 10.067, 10.084], 10, 12)"), { reactionMs: 50, doneMs: 84, longestGapMs: 17, pictures: 3 });
});
test("a pause inside the animation shows as its longest gap", () => {
  assert.equal(python("reaction([10.05, 10.067, 10.167, 10.184], 10, 12)").longestGapMs, 100);
});
test("a later clock tick does not belong to the animation", () => {
  assert.equal(python("reaction([10.05, 10.067, 11.5], 10, 12)").doneMs, 67);
});
test("no new picture is reported as none, never as fast", () => {
  assert.equal(python("reaction([9.0, 9.5], 10, 12)").reactionMs, null);
});
test("a screen that keeps drawing is not quiet", () => {
  assert.equal(python("is_quiet([4.0 + i / 60 for i in range(60)], 5.0)"), false);
  assert.equal(python("is_quiet([4.5], 5.0)"), true);
});
test("the summary names the median, the slowest round and each missed target", () => {
  const round = (reactionMs, doneMs, longestGapMs) => ({ action: "launcher open", kind: "panel", reactionMs, doneMs, longestGapMs });
  assert.deepEqual(python(`summary(${JSON.stringify([round(60, 140, 17), round(80, 145, 17), round(300, 400, 50)])})`),
    { action: "launcher open", kind: "panel", rounds: 3, noReaction: 0, misses: ["longestGapMs"], reactionMs: [80, 300], doneMs: [145, 400], longestGapMs: [17, 50] });
});
test("a round in which nothing happened is a miss, not a fast round", () => {
  const out = python("summary([{'action': 'x', 'kind': 'key', 'reactionMs': None}, {'action': 'x', 'kind': 'key', 'reactionMs': 40, 'doneMs': 40, 'longestGapMs': 0}])");
  assert.equal(out.noReaction, 1); assert.deepEqual(out.misses, ["noReaction"]); assert.deepEqual(out.reactionMs, [40, 40]);
});
