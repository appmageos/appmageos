// How loud each sound source is (screenshot/docs/design.md, "Sound meters"): numbers only, a microphone
// that is open only while somebody asks, and silence that is counted and never called sound.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SoundLevels, SoundMeter, readStatusLines } from "../src/server/helpers/sound-levels.js";

function meter() {
  const started = [];
  const made = new SoundMeter({ command: "/usr/bin/appmage-streamd", killWaitMs: 1000, spawnImpl: (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { command, args, options, signals: [], stdout: new EventEmitter(), stdin: { ended: false, on() {}, end() { this.ended = true; } } });
    child.kill = signal => { child.signals.push(signal); return true; };
    started.push(child);
    return child;
  } });
  return { made, started };
}

test("levels: the loudest of the last moment, and nothing where nothing is heard", () => {
  let at = 0;
  const levels = new SoundLevels(["mic", "desktop"], { now: () => at });
  for (const peak of [-30.5, -12, -20]) { at += 100; levels.note({ track: 0, peak }); }
  levels.note({ track: 7, peak: -1 });
  assert.deepEqual(levels.read(), [{ source: "mic", peakDb: -12, silentSeconds: 0 }, { source: "desktop", peakDb: null, silentSeconds: 0 }]);
  at += 5000; // no report at all: a monitor sends nothing while the desktop is silent
  assert.deepEqual(levels.read().map(item => [item.peakDb, item.silentSeconds]), [[null, 5], [null, 5]]);
  for (const peak of [null, -91]) levels.note({ track: 0, peak });
  assert.deepEqual([levels.read()[0].peakDb, levels.read()[0].silentSeconds], [null, 5], "a muted microphone reports, and is silent");
  levels.note({ track: 0, peak: -55 });
  assert.deepEqual([levels.read()[0].peakDb, levels.read()[0].silentSeconds], [-55, 0], "a quiet room is heard");
});

test("status lines may arrive in pieces, with other text between them", () => {
  const stream = new EventEmitter(), seen = [];
  readStatusLines(stream, status => seen.push(status.event));
  for (const chunk of ['{"event":"le', 'vel"}\nnot json\n{"event":"started"}\n', '{"event":']) stream.emit("data", chunk);
  assert.deepEqual(seen, ["level", "started"]);
});

test("the microphone is open only while somebody asks, and each change of the switches starts anew", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { made, started } = meter();
  assert.deepEqual(made.read(["mic"], { env: {} }).map(item => item.source), ["mic"]);
  assert.deepEqual(started[0].args, ["--measure-audio", "mic"]);
  assert.equal(started[0].options.stdio[0], "pipe", "its stdin is the lifeline");
  for (let at = 0; at < 10; at += 1) { t.mock.timers.tick(SoundMeter.LEASE_MS - 100); made.read(["mic"], { env: {} }); }
  assert.deepEqual([started.length, started[0].signals], [1, []], "asking keeps it, and starts no second one");
  t.mock.timers.tick(SoundMeter.LEASE_MS);
  assert.deepEqual([started[0].signals, started[0].stdin.ended, made.running], [["SIGTERM"], true, null], "nobody asks: closed");
  t.mock.timers.tick(1000);
  assert.deepEqual(started[0].signals, ["SIGTERM", "SIGKILL"], "one that doesn't end is ended");
  made.read(["mic"], { env: {} }); made.read(["mic", "desktop"], { env: {} });
  assert.deepEqual([started.length, started[1].signals, started[2].args], [3, ["SIGTERM"], ["--measure-audio", "mic", "--measure-audio", "desktop"]]);
  started[2].emit("close");
  assert.deepEqual(made.read([]), []);
  assert.equal(made.running, null);
});

test("a measuring that ended is told as that, and one whose time was over goes on", () => {
  const { made, started } = meter();
  made.read(["mic", "desktop"], { env: {} });
  started[0].stdout.emit("data", '{"event":"trackError","track":0,"message":"no device"}\n');
  assert.deepEqual(made.read(["mic", "desktop"], { env: {} }).map(item => item.failed), [true, undefined]);
  started[0].emit("close", 2);
  assert.deepEqual(made.read(["mic", "desktop"], { env: {} }).map(item => item.failed), [true, true]);
  assert.equal(started.length, 1);
  made.stop(); made.read(["mic"], { env: {} });
  started[1].emit("close", 0);
  assert.deepEqual([made.read(["mic"], { env: {} })[0].failed, started.length], [undefined, 3]);
  made.stop();
});

test("a source that can't be opened is told as that and isn't started again with each question", () => {
  const { made, started } = meter();
  made.read(["mic"], { env: {} });
  started[0].emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
  assert.deepEqual([made.read(["mic"], { env: {} })[0].peakDb, made.read(["mic"], { env: {} })[0].failed], [null, true]);
  assert.equal(started.length, 1);
  made.stop();
});
