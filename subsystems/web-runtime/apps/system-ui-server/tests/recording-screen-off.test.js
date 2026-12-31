// A recording whose screen goes off, and one that ends by itself: the person hears of it afterwards, in words.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ScreencastRecorder } from "../src/server/helpers/screencast-session.js";
import { notifyRecording, recordingEndedNotice, screenWasOffNotice } from "../src/server/desktop/RecordingNotices.js";

const t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_all, key) => values[key]);

async function recording({ first = { event: "started" }, onScreen = () => {}, onChange = () => {} } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "screen-off-"));
  const child = Object.assign(new EventEmitter(), { pid: 4321, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => { setTimeout(() => child.emit("close", 0, null), 2); return true; } });
  let now = 1000;
  const say = status => child.stdout.emit("data", `${JSON.stringify(status)}\n`);
  const recorder = new ScreencastRecorder({ pollMs: 2, now: () => now, listRecorders: async () => [], onScreen, onChange,
    spawnImpl: () => { setTimeout(() => { say(first); if (first.event === "error") child.emit("close", 2, null); }, 1); return child; } });
  const started = recorder.start({ filePath: path.join(directory, "rec.mp4") });
  return { recorder, started, child, say, later: ms => { now += ms; }, done: () => rm(directory, { recursive: true, force: true }) };
}

test("a screen that goes off while recording is told with how long, once it is back", async () => {
  const told = [];
  const r = await recording({ onScreen: change => told.push(change) });
  await r.started;
  assert.equal(r.recorder.screenOff(), false);
  r.say({ event: "screen", on: false });
  r.say({ event: "screen", on: false });
  assert.equal(r.recorder.screenOff(), true);
  r.later(75_000);
  r.say({ event: "screen", on: true });
  assert.equal(r.recorder.screenOff(), false);
  assert.deepEqual(told, [{ on: false, offMs: 0 }, { on: true, offMs: 75_000 }]);
  await r.done();
});

test("a screen that can't be turned on is its own refusal, not a recorder that broke", async () => {
  const r = await recording({ first: { event: "error", message: "the screen is off", code: "screen-off" } });
  await assert.rejects(r.started, error => error.code === "RECORDING_SCREEN_OFF");
  await r.done();
});

test("a recorder that ends by itself is told apart from one that was stopped", async () => {
  const told = [];
  const r = await recording({ onChange: (event, snapshot) => told.push([event, snapshot.unasked === true]) });
  await r.started;
  r.child.emit("close", null, "SIGSEGV");
  assert.deepEqual(told, [["started", false], ["failed", true]]);
  await r.done();
});

test("the notices say how long, where the recording is, and nothing when there is none", async () => {
  assert.match(screenWasOffNotice({ recordingId: "r", offMs: 75_000 }, t).text, /off for 1:15\./u);
  const ended = saved => recordingEndedNotice({ recordingId: "r", filepath: "/home/sam/Videos/Screencasts/a.mp4", saved }, t).text;
  assert.match(ended(true), /folder Screencasts\./u);
  assert.equal(ended(false), "Nothing of it could be saved.");
  const shown = [];
  const appServer = { getService: async () => ({ addNotification: async notice => { shown.push(notice); } }) };
  await notifyRecording({ appServer, notice: screenWasOffNotice, details: { recordingId: "r", offMs: 3000 }, translate: async () => t });
  assert.equal(shown[0].id, "recording-screen-off-r");
});
