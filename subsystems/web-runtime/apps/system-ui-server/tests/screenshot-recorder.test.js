import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyPngFile, describeCaptureGeometry } from "../src/server/helpers/screenshot-capture.js";
import { ScreencastRecorder, verifyMp4File, recordArguments, outputsFromCompositorState, stopBudgetMs, STREAMD_STOP_MARGIN_MS } from "../src/server/helpers/screencast-session.js";

test("recording arguments: whole screen, or a region cropped from the output holding its centre", () => {
  assert.deepEqual(recordArguments(), ["--record-cursor", "embedded", "--record-fps", "60", "--record-video", "screen"]);
  const outputs = outputsFromCompositorState({ targets: [
    { output: "eDP-1", layoutX: 0, layoutY: 0, logicalWidth: 1920, logicalHeight: 1080 },
    { output: "eDP-1", layoutX: 0, layoutY: 0, logicalWidth: 1920, logicalHeight: 1080 },
    { output: "DP-1", layoutX: 1920, layoutY: 0, logicalWidth: 2560, logicalHeight: 1440 }
  ] });
  assert.equal(outputs.length, 2, "one entry per output, not per workspace");
  const args = recordArguments({ region: { x: 1800, y: 100, width: 400, height: 300 }, outputs, audio: ["desktop"] });
  assert.deepEqual(args.slice(args.indexOf("--record-video")), ["--record-video", "screen:DP-1", "--record-crop", "0,100,280,300", "--record-crop-reference", "2560,1440"]);
  assert.ok(args.includes("--record-audio"));
  assert.throws(() => recordArguments({ region: { x: 9000, y: 9000, width: 10, height: 10 }, outputs }), error => error.code === "SCREENSHOT_REGION_INVALID");
});

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
/** A structurally complete MP4: ftyp, moov(mvhd, trak(mdia(minf(stbl(stsz)))))), mdat. */
function mp4({ moov = true, duration = 3000, samples = 5, mdat = 64, ftyp = true } = {}) {
  const mvhd = box("mvhd", Buffer.alloc(4), u32(0), u32(0), u32(1000), u32(duration), Buffer.alloc(80));
  const stsz = box("stsz", u32(0), u32(0), u32(samples));
  const trak = box("trak", box("mdia", box("minf", box("stbl", stsz))));
  return Buffer.concat([
    ftyp ? box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomiso2")) : Buffer.alloc(0),
    mdat ? box("mdat", Buffer.alloc(mdat, 1)) : Buffer.alloc(0),
    moov ? box("moov", mvhd, trak) : Buffer.alloc(0)
  ]);
}

function fakeChild({ onSignal, pid = 4321 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stderr = new EventEmitter();
  child.signals = [];
  child.kill = signal => { child.signals.push(signal); return onSignal ? onSignal(signal, child) !== false : true; };
  return child;
}
const closeSoon = (code, signal = null, ms = 8) => (_s, child) => { setTimeout(() => child.emit("close", code, signal), ms); };

async function fixture(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "screenshot-recorder-"));
  const filePath = path.join(directory, "rec.mp4");
  const events = [];
  const children = [];
  const recorder = new ScreencastRecorder({
    readyOn: options.readyOn || "file", fileFlag: options.fileFlag || "-f",
    pollMs: 5, startTimeoutMs: options.startTimeoutMs ?? 400, stopTimeoutMs: options.stopTimeoutMs ?? 200, stopMarginMs: options.stopMarginMs ?? 0, killWaitMs: options.killWaitMs ?? 60,
    listRecorders: options.listRecorders || (async () => []),
    verifyOutput: options.verifyOutput || (path => verifyMp4File(path)),
    spawnImpl: (command, args) => {
      const child = options.makeChild ? options.makeChild(command, args, filePath) : fakeChild({
        onSignal: (signal, c) => { if (signal === "SIGINT") closeSoon(0)(signal, c); if (signal === "SIGKILL") closeSoon(null, "SIGKILL", 3)(signal, c); }
      });
      children.push({ command, args, child });
      if (!options.noFile) writeFile(filePath, options.fileBytes || mp4()).catch(() => {});
      return child;
    },
    onChange: (event, snapshot) => events.push([event, snapshot.state])
  });
  return { recorder, filePath, directory, events, children, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test("start waits for a live recorder with its output file and mints an opaque identity", async () => {
  const f = await fixture();
  try {
    const started = await f.recorder.start({ args: ["-y"], filePath: f.filePath });
    assert.match(started.recordingId, /^[0-9a-f-]{36}$/u);
    assert.equal(started.state, "recording");
    assert.deepEqual(f.children[0].args, ["-y", "-f", f.filePath], "argv only, no shell");
    assert.equal((await f.recorder.status()).state, "recording");
  } finally { await f.cleanup(); }
});

test("a second start while recording is refused and keeps the first recording", async () => {
  const f = await fixture();
  try {
    const first = await f.recorder.start({ filePath: f.filePath });
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "ALREADY_RECORDING" && error.recordingId === first.recordingId);
    assert.equal(f.children.length, 1);
  } finally { await f.cleanup(); }
});

test("concurrent starts spawn one recorder, and a start during stop is refused until exit is confirmed", async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled([f.recorder.start({ filePath: f.filePath }), f.recorder.start({ filePath: f.filePath })]);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.equal(f.children.length, 1);
    const { recordingId } = results.find(item => item.status === "fulfilled").value;
    const stopping = f.recorder.stop({ recordingId });
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "ALREADY_RECORDING");
    await stopping;
    assert.equal(f.children.length, 1);
    await f.recorder.start({ filePath: f.filePath });
    assert.equal(f.children.length, 2);
  } finally { await f.cleanup(); }
});

test("concurrent stops of one recording share a single signal and result", async () => {
  const f = await fixture();
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    const [a, b] = await Promise.all([f.recorder.stop({ recordingId }), f.recorder.stop({ recordingId })]);
    assert.equal(a.recordingId, b.recordingId);
    assert.deepEqual(f.children[0].child.signals, ["SIGINT"]);
  } finally { await f.cleanup(); }
});

test("an unknown live recorder is never discarded to start another", async () => {
  const f = await fixture({ listRecorders: async () => [4242] });
  try {
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "RECORDING_UNKNOWN_ACTIVE");
    assert.equal(f.children.length, 0);
    assert.equal((await f.recorder.status()).state, "unknown");
  } finally { await f.cleanup(); }
});

test("a recorder that cannot be listed fails closed", async () => {
  const f = await fixture({ listRecorders: async () => { throw Object.assign(new Error("pgrep gone"), { code: "RECORDING_STATE_UNKNOWN" }); } });
  try {
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "RECORDING_STATE_UNKNOWN");
    assert.equal(f.children.length, 0);
  } finally { await f.cleanup(); }
});

test("missing binary, immediate exit and a recorder that never writes its file are failures", async () => {
  const missing = await fixture({ makeChild: () => { const c = fakeChild({ pid: undefined }); setTimeout(() => c.emit("error", Object.assign(new Error("spawn wf-recorder ENOENT"), { code: "ENOENT" })), 5); return c; }, noFile: true });
  try { await assert.rejects(missing.recorder.start({ filePath: missing.filePath }), error => error.code === "RECORDER_UNAVAILABLE"); } finally { await missing.cleanup(); }
  const exits = await fixture({ makeChild: () => { const c = fakeChild(); setTimeout(() => { c.stderr.emit("data", "no screencopy"); c.emit("close", 1, null); }, 5); return c; }, noFile: true });
  try { await assert.rejects(exits.recorder.start({ filePath: exits.filePath }), error => error.code === "RECORDER_EXITED" && /no screencopy/u.test(error.message)); } finally { await exits.cleanup(); }
  const silent = await fixture({ makeChild: () => fakeChild({ onSignal: (s, c) => s === "SIGKILL" && closeSoon(null, "SIGKILL", 5)(s, c) }), noFile: true, startTimeoutMs: 60 });
  try {
    await assert.rejects(silent.recorder.start({ filePath: silent.filePath }), error => error.code === "RECORDER_START_TIMEOUT");
    assert.deepEqual(silent.children[0].child.signals, ["SIGKILL"]);
    assert.equal((await silent.recorder.status()).state, "failed", "the failure is reported, nothing is left running");
    await silent.recorder.start({ filePath: silent.filePath }).catch(() => {});
  } finally { await silent.cleanup(); }
});

test("a start timeout whose child never confirms exit stays owned and blocks every other start", async () => {
  const f = await fixture({ makeChild: () => fakeChild({ onSignal: () => true }), noFile: true, startTimeoutMs: 40, killWaitMs: 30 });
  try {
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "RECORDING_UNSETTLED");
    assert.equal(f.recorder.holdsChild(), true);
    assert.equal((await f.recorder.status()).state, "unknown");
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "RECORDING_UNSETTLED");
    assert.equal(f.children.length, 1, "no second recorder is spawned while the first may live");
  } finally { await f.cleanup(); }
});

test("stop waits for the real exit and verifies a finalized file, then another start works", async () => {
  const f = await fixture();
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    const stopped = await f.recorder.stop({ recordingId });
    assert.deepEqual(f.children[0].child.signals, ["SIGINT"]);
    assert.equal(stopped.state, "finished");
    assert.ok(stopped.bytes > 0);
    assert.deepEqual(f.events.map(item => item[0]), ["started", "stopped"]);
    await assert.rejects(f.recorder.stop({ recordingId }), error => error.code === "STALE_RECORDING");
    const next = await f.recorder.start({ filePath: f.filePath });
    assert.notEqual(next.recordingId, recordingId);
  } finally { await f.cleanup(); }
});

test("stop with a stale, different or forged identity never touches the live recording", async () => {
  const f = await fixture();
  try {
    const live = await f.recorder.start({ filePath: f.filePath });
    for (const forged of ["00000000-0000-4000-8000-000000000000", live.recordingId.toUpperCase(), `${live.recordingId} `, ""]) {
      await assert.rejects(f.recorder.stop({ recordingId: forged }), error => error.code === "STALE_RECORDING", forged);
    }
    assert.deepEqual(f.children[0].child.signals, []);
    assert.equal((await f.recorder.status()).state, "recording");
  } finally { await f.cleanup(); }
});

test("a recorder that ignores SIGINT is killed and reported failed", async () => {
  const f = await fixture({ makeChild: () => fakeChild({ onSignal: (s, c) => s === "SIGKILL" && closeSoon(null, "SIGKILL", 5)(s, c) }), stopTimeoutMs: 40 });
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    await assert.rejects(f.recorder.stop({ recordingId }), error => error.code === "RECORDING_FINALIZE_TIMEOUT");
    assert.deepEqual(f.children[0].child.signals, ["SIGINT", "SIGKILL"]);
    assert.equal((await f.recorder.status()).state, "failed");
    assert.equal(f.recorder.holdsChild(), false);
  } finally { await f.cleanup(); }
});

test("a recorder that ignores SIGKILL is unconfirmed, stays owned and cannot be replaced", async () => {
  const f = await fixture({ makeChild: () => fakeChild({ onSignal: () => true }), stopTimeoutMs: 30, killWaitMs: 30 });
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    await assert.rejects(f.recorder.stop({ recordingId }), error => error.code === "RECORDING_UNSETTLED");
    assert.equal(f.recorder.holdsChild(), true);
    assert.equal((await f.recorder.status()).state, "unknown");
    await assert.rejects(f.recorder.start({ filePath: f.filePath }), error => error.code === "RECORDING_UNSETTLED");
    assert.equal(f.children.length, 1);
    // the identity is retained, so a later stop can still settle it once the child closes
    f.children[0].child.emit("close", null, "SIGKILL");
    assert.equal(f.recorder.holdsChild(), false);
  } finally { await f.cleanup(); }
});

test("a kill error is not proof of exit and a failed spawn is", async () => {
  const f = await fixture({ makeChild: () => {
    const c = fakeChild({ onSignal: () => false });
    setTimeout(() => c.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })), 10);
    return c;
  }, stopTimeoutMs: 30, killWaitMs: 30 });
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.recorder.holdsChild(), true, "an error event with a live pid does not end ownership");
    await assert.rejects(f.recorder.stop({ recordingId }), error => error.code === "RECORDING_UNSETTLED");
    assert.equal(f.recorder.holdsChild(), true);
  } finally { await f.cleanup(); }
});

test("a bad exit code is a failure with the recorder's reason", async () => {
  const bad = await fixture({ makeChild: () => fakeChild({ onSignal: (s, c) => { setTimeout(() => { c.stderr.emit("data", "encoder error"); c.emit("close", 2, null); }, 5); } }) });
  try {
    const { recordingId } = await bad.recorder.start({ filePath: bad.filePath });
    await assert.rejects(bad.recorder.stop({ recordingId }), error => error.code === "RECORDING_FAILED" && /encoder error/u.test(error.message));
  } finally { await bad.cleanup(); }
});

test("an unrequested recorder exit is surfaced as a failed recording and a new start is allowed", async () => {
  let created;
  const f = await fixture({ makeChild: () => (created = fakeChild()) });
  try {
    await f.recorder.start({ filePath: f.filePath });
    created.stderr.emit("data", "gpu reset");
    created.emit("close", 1, null);
    await new Promise(resolve => setTimeout(resolve, 20));
    const status = await f.recorder.status();
    assert.equal(status.state, "failed");
    assert.match(status.error, /gpu reset/u);
    assert.deepEqual(f.events.at(-1), ["failed", "failed"]);
    await f.recorder.start({ filePath: f.filePath });
  } finally { await f.cleanup(); }
});

test("MP4 verification rejects header-only, zero-frame, no-moov, truncated and empty-media files and accepts a finalized one", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "screenshot-verify-"));
  const write = async (name, bytes) => { const file = path.join(directory, name); await writeFile(file, bytes); return file; };
  try {
    assert.deepEqual({ ...(await verifyMp4File(await write("ok.mp4", mp4()))), bytes: 0 }, { bytes: 0, durationSeconds: 3, tracks: 1, samples: 5, fragments: 0 });
    const rejects = async (name, bytes) => assert.rejects(verifyMp4File(await write(name, bytes)), error => error.code === "RECORDING_VERIFY_FAILED", name);
    await rejects("header-only.mp4", Buffer.concat([box("ftyp", Buffer.from("isom"), u32(0), Buffer.from("isom")), Buffer.alloc(40)]));
    await rejects("ftyp-only.mp4", box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomiso2"), Buffer.alloc(24)));
    await rejects("no-moov.mp4", mp4({ moov: false }));
    await rejects("zero-frames.mp4", mp4({ samples: 0 }));
    await rejects("zero-duration.mp4", mp4({ duration: 0 }));
    await rejects("no-media.mp4", mp4({ mdat: 0 }));
    await rejects("truncated.mp4", mp4().subarray(0, mp4().length - 9));
    await rejects("not-mp4.mp4", Buffer.alloc(128));
    await rejects("no-ftyp.mp4", mp4({ ftyp: false }));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a truncated PNG header fails verification instead of passing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "screenshot-verify-"));
  try {
    const tiny = path.join(directory, "tiny.png");
    await writeFile(tiny, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    await assert.rejects(verifyPngFile(tiny), error => error.code === "SCREENSHOT_VERIFY_FAILED");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("capture geometry reports pixel size honestly and never invents a multi-output scale", () => {
  const region = { x: 10, y: 20, width: 320, height: 240 };
  const one = describeCaptureGeometry({ region, pixelWidth: 400, pixelHeight: 300, displays: [{ enabled: true, scale: 1.25 }] });
  assert.deepEqual(one, { logicalRegion: region, pixel: { width: 400, height: 300 }, scale: 1.25, scaleSource: "single-output" });
  const two = describeCaptureGeometry({ region, pixelWidth: 400, pixelHeight: 300, displays: [{ enabled: true, scale: 1 }, { enabled: true, scale: 2 }] });
  assert.equal(two.scale, null);
  assert.equal(two.scaleSource, "multi-output-unresolved");
  assert.equal(describeCaptureGeometry({ region: null, pixelWidth: 1, pixelHeight: 1, displays: null }).scaleSource, "unavailable");
});

test("status-ready recorders start on their first-frame line and report its encoder, or fail with its error", async () => {
  const statusChild = lines => (command, args, filePath) => {
    const child = fakeChild({ onSignal: (signal, c) => { if (signal === "SIGINT") closeSoon(0)(signal, c); if (signal === "SIGKILL") closeSoon(null, "SIGKILL", 3)(signal, c); } });
    child.stdout = new EventEmitter();
    setTimeout(() => lines.forEach(line => child.stdout.emit("data", `${line}\n`)), 20);
    return child;
  };
  const ok = await fixture({ readyOn: "status", fileFlag: "--record-out", makeChild: statusChild([JSON.stringify({ event: "started", encoder: "vah264enc", source: "pipewiresrc", baseTimeMonotonicNs: 5 })]) });
  try {
    const started = await ok.recorder.start({ args: ["--record-video", "screen"], filePath: ok.filePath });
    assert.equal(started.encoder, "vah264enc");
    assert.deepEqual(ok.children[0].args, ["--record-video", "screen", "--record-out", ok.filePath]);
    const stopped = await ok.recorder.stop({ recordingId: started.recordingId });
    assert.equal(stopped.state, "finished");
  } finally { await ok.cleanup(); }
  const bad = await fixture({ readyOn: "status", makeChild: statusChild([JSON.stringify({ event: "error", message: "screen-share portal: denied" })]) });
  try {
    await assert.rejects(bad.recorder.start({ filePath: bad.filePath }), error => error.code === "RECORDER_EXITED" && /portal: denied/u.test(error.message));
  } finally { await bad.cleanup(); }
});

test("fragmented MP4 from appmage-streamd verifies without a movie-header duration", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "frag-mp4-"));
  try {
    const file = path.join(directory, "f.mp4");
    const bytes = mp4({ duration: 0, samples: 0 });
    await writeFile(file, Buffer.concat([bytes, box("moof", Buffer.alloc(8)), box("mdat", Buffer.alloc(32, 1))]));
    const verified = await verifyMp4File(file);
    assert.equal(verified.fragments, 1);
    await writeFile(file, bytes);
    await assert.rejects(verifyMp4File(file));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("everyday recorder: the microphone or desktop sound can join a screen recording, and sound only records the voice to Music/Recordings", async () => {
  const { recordingTarget } = await import("../src/server/helpers/screencast-session.js");
  const voice = recordArguments({ video: "none", audio: ["mic"] });
  assert.deepEqual(voice.slice(voice.indexOf("--record-video")), ["--record-video", "none"]);
  assert.deepEqual(voice.slice(voice.indexOf("--record-audio"), voice.indexOf("--record-audio") + 2), ["--record-audio", "mic"]);
  assert.throws(() => recordArguments({ video: "none" }), error => error.code === "RECORDING_NEEDS_AUDIO");
  const screenWithMic = recordArguments({ audio: ["mic", "desktop"] });
  assert.equal(screenWithMic.filter(a => a === "--record-audio").length, 2);
  assert.deepEqual(recordingTarget({ home: "/home/u", video: "none", stamp: "S", id: "I" }), { dir: "/home/u/Music/Recordings", file: "/home/u/Music/Recordings/Recording_S_I.m4a", kind: "audio" });
  assert.deepEqual(recordingTarget({ home: "/home/u", stamp: "S", id: "I" }), { dir: "/home/u/Videos/Screencasts", file: "/home/u/Videos/Screencasts/Screencast_S_I.mp4", kind: "video" });
});

test("a voice recording drops the recorder's reserved header space (47 MB for 131 KB of sound), keeping the original if repackaging fails", async () => {
  const { compactRecording } = await import("../src/server/helpers/screencast-session.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-compact-"));
  const file = path.join(dir, "Recording.m4a");
  await writeFile(file, Buffer.alloc(5000));
  const calls = [];
  const ok = (cmd, args, opts, cb) => { calls.push([cmd, ...args]); writeFile(args.at(-1), Buffer.alloc(100)).then(() => cb(null, "", "")); };
  assert.deepEqual(await compactRecording(file, { execFileImpl: ok }), { compacted: true, bytes: 100 });
  assert.equal(calls[0][0], "ffmpeg");
  assert.ok(calls[0].includes("copy"), "repackaged without re-encoding");
  assert.equal(calls[0][calls[0].indexOf("-f") + 1], "mp4", "the plain MP4 muxer (the iPod one picked for .m4a cannot hold Opus)");
  const failing = (cmd, args, opts, cb) => cb(new Error("ffmpeg failed"));
  assert.deepEqual(await compactRecording(file, { execFileImpl: failing }), { compacted: false, bytes: 100 });
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(dir), ["Recording.m4a"], "no temporary file left behind");
  await rm(dir, { recursive: true, force: true });
});

test("a Studio take recording is not a foreign recorder: \"record my screen\" works while Studio films", async () => {
  const { listUserRecorders } = await import("../src/server/helpers/screencast-session.js");
  const execFileImpl = (cmd, args, opts, cb) => cb(null, args.includes("wf-recorder") ? "" : "101\n202\n");
  const cmdlines = {
    101: ["appmage-streamd", "--capture", "screen", "--record-out", "/home/u/Videos/Studio/demo.amstudio/media/take-1.mp4"],
    202: ["appmage-streamd", "--capture", "screen", "--record-out", "/home/u/Videos/Screencasts/old.mp4"],
  };
  const readCmdline = async (pid) => cmdlines[pid].join("\0");
  assert.deepEqual(await listUserRecorders({ uid: 1000, execFileImpl, readCmdline }), [202], "an unknown screencast still counts; Studio's take does not");
  // A process that went away while listed is not counted either.
  assert.deepEqual(await listUserRecorders({ uid: 1000, execFileImpl, readCmdline: async (pid) => { if (pid === 202) throw new Error("ENOENT"); return cmdlines[pid].join("\0"); } }), []);
});

// 2026-12-09/10, default and test laptop: Studio takes of several minutes failed at stop with "The recorder did not
// finish writing the file in time" -- a fixed 10 s after SIGINT, whatever the length of the take.
test("regression: a long recording gets longer to finish its file at stop", async () => {
  let offset = 0;
  const f = await fixture({ stopTimeoutMs: 100, makeChild: () => fakeChild({ onSignal: (s, c) => { if (s === "SIGINT") closeSoon(0, null, 400)(s, c); if (s === "SIGKILL") closeSoon(null, "SIGKILL", 3)(s, c); } }) });
  f.recorder.now = () => Date.now() + offset;
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    offset = 10 * 60_000; // ten minutes recorded
    const stopped = await f.recorder.stop({ recordingId });
    assert.equal(stopped.state, "finished");
    assert.deepEqual(f.children[0].child.signals, ["SIGINT"], "never killed while it was finishing within its budget");
  } finally { await f.cleanup(); }
});

test("regression: a recorder still writing its file at stop is waited for, not killed", async () => {
  const f = await fixture({ stopTimeoutMs: 100, makeChild: (command, args, filePath) => fakeChild({ onSignal: (s, c) => {
    if (s === "SIGINT") {
      // the end of the file is still being written for 600 ms
      let n = 0;
      const timer = setInterval(() => { appendFile(filePath, Buffer.alloc(64)).catch(() => {}); if (++n === 12) { clearInterval(timer); c.emit("close", 0, null); } }, 50);
    }
    if (s === "SIGKILL") closeSoon(null, "SIGKILL", 3)(s, c);
  } }) });
  f.recorder.growthWindowMs = 150;
  try {
    const { recordingId } = await f.recorder.start({ filePath: f.filePath });
    const stopped = await f.recorder.stop({ recordingId });
    assert.equal(stopped.state, "finished");
    assert.deepEqual(f.children[0].child.signals, ["SIGINT"]);
  } finally { await f.cleanup(); }
});

test("the stop budget grows with the recording's length, within a cap", () => {
  assert.equal(stopBudgetMs({ baseMs: 10000, recordedMs: 5000 }), 10250);
  assert.equal(stopBudgetMs({ baseMs: 10000, recordedMs: 12 * 60_000 }), 46000);
  assert.equal(stopBudgetMs({ baseMs: 10000, recordedMs: 12 * 3_600_000 }), 120000);
});

// 2026-12-10 default b2: a 4-minute voice take was cut at stop by appmage-streamd's watchdog. Its limits after a stop
// are finish_limit (10 s + 3 s a minute, at most 100 s) and the watchdog 5 s later; the session must wait past both,
// so streamd's own reason is what the person reads and the file keeps what was written.
test("the session waits past appmage-streamd's own stop limits", () => {
  const streamdWatchdog = (minutes) => Math.min(100000, 10000 + minutes * 3000) + 5000;
  assert.equal(new ScreencastRecorder().stopMarginMs, STREAMD_STOP_MARGIN_MS);
  for (const minutes of [0, 1, 4, 12, 25]) {
    const budget = stopBudgetMs({ baseMs: 10000 + STREAMD_STOP_MARGIN_MS, recordedMs: minutes * 60000 });
    assert.ok(budget > streamdWatchdog(minutes), `${minutes} min: ${budget} ms`);
  }
});

test("a recording with sound says how loud each track is, from the recorder's own reports", async () => {
  const f = await fixture({ readyOn: "status", fileFlag: "--record-out", makeChild: () => {
    const child = fakeChild({ onSignal: (signal, c) => closeSoon(0)(signal, c) });
    child.stdout = new EventEmitter();
    setTimeout(() => child.stdout.emit("data", '{"event":"started"}\n{"event":"level","track":1,"peak":-20.5}\n'), 5);
    return child;
  } });
  try {
    assert.deepEqual(f.recorder.sound(), []);
    const { recordingId } = await f.recorder.start({ args: ["--record-audio", "mic", "--record-audio", "desktop"], filePath: f.filePath });
    assert.deepEqual(f.recorder.sound(), [{ source: "mic", peakDb: null, silentSeconds: 0 }, { source: "desktop", peakDb: -20.5, silentSeconds: 0 }]);
    await f.recorder.stop({ recordingId });
    assert.deepEqual(f.recorder.sound(), []);
  } finally { await f.cleanup(); }
});
