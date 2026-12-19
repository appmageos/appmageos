// Installed check: the real GStreamer worker on a real PipeWire session.
// Run inside a session as the user: APPMAGE_NATIVE_AUDIO_TEST=/path/to/40s-audio bun test tests/media-decoder-native.test.js
// Skipped elsewhere: rate handling depends on the real pipewiresink, which a fake sink does not reproduce.
import test from "node:test";
import assert from "node:assert/strict";
import { MediaDecoder } from "../src/server/services/MediaDecoder.js";

const file = process.env.APPMAGE_NATIVE_AUDIO_TEST;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test("native decoder plays at the acknowledged rate and a seek keeps playback honest", { skip: !file && "set APPMAGE_NATIVE_AUDIO_TEST", timeout: 30000 }, async () => {
  let latest = null;
  const decoder = new MediaDecoder({ onState: state => { latest = state; }, onError() {}, log: { debug() {} } });
  try {
    await decoder.request("volume", 0.1);
    await decoder.request("load", file);
    const seek = await decoder.request("seek", 5);
    assert.equal(seek.status, "playing", "a seek while playing is acknowledged as playing");
    const rate = await decoder.request("rate", 2);
    assert.equal(rate.playbackRate, 2);
    await sleep(500);
    const a = latest.position; const t0 = performance.now();
    await sleep(3000);
    const effective = (latest.position - a) / ((performance.now() - t0) / 1000);
    assert.ok(effective > 1.7 && effective < 2.3, `heard rate ${effective.toFixed(2)} matches the acknowledged 2`);
    const paused = await decoder.request("pause");
    await sleep(1500);
    assert.equal(latest.status, "paused");
    assert.ok(Math.abs(latest.position - paused.position) < 0.3, "position holds while paused");
    const resumed = await decoder.request("play");
    assert.equal(resumed.status, "playing");
    await sleep(1500);
    assert.ok(latest.position > resumed.position + 2, "playback advances at rate 2 after resume");
  } finally { decoder.close(); }
});
