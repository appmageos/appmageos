import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MediaDecoder } from "../src/server/services/MediaDecoder.js";

function fixture() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
  const frames = []; const states = []; const errors = [];
  child.stdin.write = frame => frames.push(JSON.parse(frame));
  child.kill = () => { child.killed = true; };
  const decoder = new MediaDecoder({ spawnWorker: () => child, onState: state => states.push(state),
    onError: error => errors.push(error), log: { debug() {} } });
  const reply = value => child.stdout.emit("data", Buffer.from(JSON.stringify(value) + "\n"));
  return { decoder, child, frames, states, errors, reply };
}
const state = { status: "paused", position: 5, duration: 20, playbackRate: 1 };

test("decoder serializes bounded requests and resolves only acknowledged state", async () => {
  const f = fixture();
  const first = f.decoder.request("pause"); const second = f.decoder.request("seek", 5);
  assert.equal(f.frames.length, 1);
  f.reply({ id: 1, state }); assert.deepEqual(await first, state);
  assert.equal(f.frames.length, 2);
  f.reply({ id: 2, state }); assert.deepEqual(await second, state);
  assert.equal(f.states.length, 2); f.decoder.close();
});

test("decoder errors reject the operation, not falsely acknowledge success", async () => {
  const f = fixture(); const pending = f.decoder.request("load", "/missing.wav");
  f.reply({ id: 1, error: "Resource not found" });
  await assert.rejects(pending, /Resource not found/); f.decoder.close();
});

test("renderer protocol corruption and shutdown reject outstanding requests", async () => {
  const f = fixture(); const pending = f.decoder.request("play");
  f.child.stdout.emit("data", Buffer.from("not json\n"));
  await assert.rejects(pending); assert.equal(f.child.killed, true); assert.equal(f.errors.length, 1);
  await assert.rejects(f.decoder.request("play"), /closed/);
});

test("decoder queue cannot grow without bound", async () => {
  const f = fixture(); const pending = Array.from({ length: 8 }, () => f.decoder.request("volume", 1));
  await assert.rejects(f.decoder.request("volume", 1), /queue full/);
  const settled = Promise.allSettled(pending); f.decoder.close();
  assert.ok((await settled).every(item => item.status === "rejected"));
});
