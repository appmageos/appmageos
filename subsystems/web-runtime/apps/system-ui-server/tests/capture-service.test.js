import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import CaptureService, { blackVerdict, clockOffset, eventLogLine, logicalOutputs, takeArguments } from "../src/server/services/CaptureService.js";

class FakeSession extends EventEmitter {
  constructor() { super(); this.requests = []; this.closed = false; }
  async request(method, data) {
    this.requests.push({ method, data });
    if (method === "appmage/subscribe-input") return { result: "ok", t: 1000 };
    if (method === "appmage/list-views") return { views: [{ id: 7, appId: "shell", title: "Files - AppMageOS - org.appmage.Files", toplevel: true, x: 0, y: 48, width: 800, height: 600 }, { id: 2, toplevel: false }] };
    return {};
  }
  close() { this.closed = true; }
}

function fakeRecorder(calls, { failStart = false } = {}) {
  return {
    async start({ args, filePath }) {
      calls.push({ op: "start", args, filePath });
      if (failStart) throw Object.assign(new Error("no portal"), { code: "RECORDER_EXITED" });
      await writeFile(filePath, "mp4");
      return { recordingId: "r1", startedAt: Date.now(), encoder: "vah264enc", source: "pipewiresrc", baseTimeMonotonicNs: 1_000_000_000 };
    },
    async stop({ recordingId }) { calls.push({ op: "stop", recordingId }); return { bytes: 3, encoder: "vah264enc", source: "pipewiresrc", baseTimeMonotonicNs: 1_000_000_000 }; },
  };
}

const RANDR = [{ name: "eDP-1", enabled: true, position: { x: 0, y: 0 }, scale: 1.25, transform: "normal", modes: [{ width: 1920, height: 1080, current: true }] }];

function fakeRun({ black = 0 } = {}) {
  return async (program, args) => {
    if (program === "wlr-randr") return { code: 0, stdout: JSON.stringify(RANDR), stderr: "" };
    if (program === "ffprobe") return { code: 0, stdout: "10.0\n", stderr: "" };
    if (program === "ffmpeg") return { code: 0, stdout: "", stderr: black ? `[blackdetect @ 0x1] black_start:0 black_end:${black} black_duration:${black}\n` : "" };
    return { code: 1, stdout: "", stderr: `unexpected ${program} ${args.join(" ")}` };
  };
}

function service({ failStart, black } = {}) {
  const calls = [];
  const sessions = [];
  const emitted = [];
  const appServer = {
    io: { emit: (name, data) => emitted.push({ name, data }) },
    getService: async name => (name === "AppMageCompositorService" ? { ensureSocketPath: async () => "/tmp/wayfire.sock" } : null),
  };
  const svc = new CaptureService(appServer, {
    recorderFactory: () => fakeRecorder(calls, { failStart }),
    sessionFactory: () => { const s = new FakeSession(); sessions.push(s); return s; },
    run: fakeRun({ black }),
    finalize: async () => ({ action: "remux", verified: true }), // the rewrite itself: take-finalize.test.js
  });
  svc.log = { info() {}, warn() {}, debug() {} };
  return { svc, calls, sessions, emitted };
}

test("event log lines keep positions, names and window facts, and drop unknown events", () => {
  assert.deepEqual(eventLogLine({ event: "appmage/button#", t: 5, button: "left", state: "pressed", x: 10, y: 20 }), { t: 5, type: "button", button: "left", state: "pressed", x: 10, y: 20 });
  assert.equal(eventLogLine({ event: "appmage/key#", t: 6, key: "char", state: "pressed", modifiers: [] }).key, "char");
  assert.equal(eventLogLine({ event: "appmage/key#", t: 6, key: "char", state: "pressed", modifiers: [] }).modifiers, undefined);
  assert.equal(eventLogLine({ event: "appmage/view#", t: 7, change: "focus", view: { id: 3, title: "T", pid: 99 } }).view.pid, undefined);
  assert.equal(eventLogLine({ event: "appmage/other#", t: 1 }), null);
  assert.equal(eventLogLine({ event: "appmage/pointer#" }), null);
});

test("the clock offset maps performance.now onto the compositor clock at the request midpoint", () => {
  assert.equal(clockOffset(5000, 100, 104), 4898);
  assert.equal(clockOffset(NaN, 1, 2), null);
});

test("take arguments name the source, cursor, fps, audio and limit", () => {
  assert.deepEqual(takeArguments({ video: "window:abc", audio: ["mic", "desktop"], cursor: "hidden", fps: 30, maxSeconds: 60 }),
    ["--record-video", "window:abc", "--record-cursor", "hidden", "--record-fps", "30", "--record-audio", "mic", "--record-audio", "desktop", "--record-max-seconds", "60"]);
});

test("takes record through system memory unless the gpu path is asked for (black gpu takes, 2026-12-03)", async () => {
  assert.deepEqual(takeArguments({ pipeline: "memory" }).slice(-2), ["--record-source", "appmage"]);
  assert.deepEqual(takeArguments({ pipeline: "gpu" }).slice(-2), ["--record-source", "pipewiresrc"]);
  assert.ok(!takeArguments({}).includes("--record-source"));
  assert.throws(() => takeArguments({ pipeline: "fast" }), /auto, gpu or memory/);
  const src = await import("node:fs/promises").then(fs => fs.readFile(new URL("../src/server/services/CaptureService.js", import.meta.url), "utf8"));
  assert.match(src, /async startTake\(\{[^}]*pipeline = "memory"/, "startTake defaults to the memory path");
});

test("a take subscribes before recording, logs events and marks on the video clock, and writes take.json", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc, calls, sessions, emitted } = service();
    const started = await svc.startTake({ dir, id: "demo-1", label: "Files tour" });
    assert.equal(started.state, "recording");
    assert.deepEqual(sessions[0].requests.map(r => r.method), ["appmage/subscribe-input", "appmage/list-views"]);
    assert.equal(calls[0].op, "start");
    assert.equal(calls[0].filePath, path.join(dir, "video.mp4"));
    await assert.rejects(svc.startTake({ dir, id: "demo-2" }), { code: "CAPTURE_BUSY" });

    sessions[0].emit("event", { event: "appmage/button#", t: 1500, button: "left", state: "pressed", x: 1, y: 2 });
    sessions[0].emit("event", { event: "appmage/unknown#", t: 1501 });
    const mark = svc.mark({ kind: "scene", label: "Open Files" });
    assert.equal(mark.kind, "scene");
    assert.equal(typeof mark.videoSeconds, "number");
    assert.ok(Math.abs(mark.t - 1000) < 1000, `mark ${mark.t} is on the compositor clock (subscribe answered t=1000)`);
    assert.throws(() => svc.mark({ kind: "bogus" }), { code: "CAPTURE_INVALID_INPUT" });
    assert.equal(svc.mark({ kind: "spark", label: "Hi", data: { text: "Hi, I'm Spark." } }).kind, "spark", "Spark's own lines are marked for captions");

    const stopped = await svc.stopTake();
    assert.equal(stopped.state, "done");
    assert.equal(sessions[0].closed, true);
    assert.deepEqual(emitted.map(e => e.name), ["capture-take-started", "capture-take-stopped"]);
    const lines = (await readFile(path.join(dir, "events.jsonl"), "utf8")).trim().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => l.type), ["windows", "sync", "button", "director", "director", "sync"]);
    assert.equal(lines[0].views.length, 1, "only toplevel windows are listed");
    const manifest = JSON.parse(await readFile(path.join(dir, "take.json"), "utf8"));
    assert.equal(manifest.clock.baseTimeMonotonicNs, 1_000_000_000);
    assert.equal(manifest.events.count, 6);
    assert.equal(manifest.events.marks, 2);
    assert.deepEqual(manifest.outputs, [{ name: "eDP-1", x: 0, y: 0, width: 1536, height: 864, scale: 1.25, pixels: { width: 1920, height: 1080 } }]);
    assert.equal(manifest.quality.ok, true);
    assert.deepEqual(stopped.warnings, []);
    assert.equal(svc.status().state, "done");
    await assert.rejects(svc.stopTake(), { code: "CAPTURE_NOT_RECORDING" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a recorder that will not start leaves no take and closes the event stream", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc, sessions } = service({ failStart: true });
    await assert.rejects(svc.startTake({ dir, id: "demo-1" }), { code: "RECORDER_EXITED" });
    assert.equal(sessions[0].closed, true);
    assert.equal(svc.status().state, "idle");
    assert.throws(() => svc.mark({ kind: "scene" }), { code: "CAPTURE_NOT_RECORDING" });
    await assert.rejects(svc.startTake({ dir: "relative/dir" }), { code: "CAPTURE_INVALID_INPUT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outputs are reported in logical pixels; rotated outputs swap width and height; disabled ones are left out", () => {
  assert.deepEqual(logicalOutputs(RANDR)[0], { name: "eDP-1", x: 0, y: 0, width: 1536, height: 864, scale: 1.25, pixels: { width: 1920, height: 1080 } });
  const rotated = logicalOutputs([{ ...RANDR[0], transform: "90", scale: 1 }, { ...RANDR[0], name: "HDMI-A-1", enabled: false }]);
  assert.equal(rotated.length, 1);
  assert.equal(rotated[0].width, 1080);
  assert.deepEqual(logicalOutputs(null), []);
});

test("black verdicts: a mostly black video fails, a few dark frames do not", () => {
  assert.deepEqual(blackVerdict("black_duration:6.5\n", 6.8), { blackSeconds: 6.5, duration: 6.8, blackRatio: 0.956, ok: false });
  assert.equal(blackVerdict("black_duration:0.5\n", 10).ok, true);
  assert.equal(blackVerdict("", 0).ok, null, "an unknown duration is not a verdict");
});

test("a black take finishes with a warning instead of looking done", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc, emitted } = service({ black: 9.8 });
    await svc.startTake({ dir, id: "dark" });
    const stopped = await svc.stopTake();
    assert.equal(stopped.quality.ok, false);
    assert.match(stopped.warnings[0], /black for 9.8 of 10 s/);
    assert.equal(emitted.at(-1).data.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a sound-only take (video none, e.g. a voice recording) is not checked for black frames", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc, calls } = service({ black: 9.8 });
    await svc.startTake({ dir, id: "voice", video: "none", audio: ["mic"] });
    assert.ok(calls[0].args.includes("none"), "the recorder is asked for no video");
    const stopped = await svc.stopTake();
    assert.equal(stopped.quality.ok, true);
    assert.equal(stopped.quality.audioOnly, true);
    assert.deepEqual(stopped.warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a finished take is finalized at the requested fps and the manifest records it; a failed rewrite is a warning", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc } = service();
    const asked = [];
    svc.finalize = async (file, { fps }) => { asked.push({ file, fps }); return { action: "retime", fps, verified: true, after: { bytes: 1234 } }; };
    await svc.startTake({ dir, id: "thirty", fps: 30 });
    const stopped = await svc.stopTake();
    assert.deepEqual(asked, [{ file: path.join(dir, "video.mp4"), fps: 30 }]);
    const manifest = JSON.parse(await readFile(path.join(dir, "take.json"), "utf8"));
    assert.equal(manifest.video.finalize.action, "retime");
    assert.equal(manifest.video.bytes, 1234, "the manifest gives the size of the finished file");
    assert.deepEqual(stopped.warnings, []);

    svc.finalize = async () => ({ action: "kept", error: "audio stream 0: 487 packets became 486" });
    await svc.startTake({ dir, id: "kept", fps: 30 });
    const kept = await svc.stopTake();
    assert.match(kept.warnings.join(), /kept as recorded.*487 packets became 486/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 2026-12-10 default, showcase s04b take 3: the take ran 225 s, the video held 137 s (frames stopped
// arriving), and the take finished with quality ok. A video much shorter than its take now fails.
test("a video much shorter than its take fails the check with a warning", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc, emitted } = service();
    await svc.startTake({ dir, id: "stalled" });
    // The recorder started 238.8 s before the stop; ffprobe reads the file as 10 s.
    svc.take.offset += 300_000; // a compositor clock well past its start
    svc.take.recording.baseTimeMonotonicNs = Math.round((svc.now(svc.take) - 238_800) * 1e6);
    const stopped = await svc.stopTake();
    assert.equal(stopped.quality.ok, false);
    assert.deepEqual([stopped.quality.short.video, Math.round(stopped.quality.short.take)], [10, 239]);
    assert.match(stopped.warnings.join(), /the video is 10 s but the take ran 23\d\.\d s: frames stopped arriving/);
    assert.doesNotMatch(stopped.warnings.join(), /black/);
    assert.equal(emitted.at(-1).data.ok, false);
    const manifest = JSON.parse(await readFile(path.join(dir, "take.json"), "utf8"));
    assert.equal(manifest.quality.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a video within a few seconds of its take passes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc } = service();
    await svc.startTake({ dir, id: "fine" });
    svc.take.offset += 300_000; // a compositor clock well past its start
    svc.take.recording.baseTimeMonotonicNs = Math.round((svc.now(svc.take) - 13_000) * 1e6);
    const stopped = await svc.stopTake();
    assert.equal(stopped.quality.ok, true);
    assert.deepEqual(stopped.warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Assistant's spoken replies are marked in the take (StudioRpc.captureMark kind reply)", async () => {
  // rejected here while StudioRpc accepted it: every reply mark of the s04b test VM take failed silently (2026-12-10)
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc } = service();
    await svc.startTake({ dir, id: "reply-1" });
    const mark = svc.mark({ kind: "reply", label: "Done.", data: { text: "Done.", mark: "reply-1", speaker: "assistant" } });
    assert.equal(mark.kind, "reply");
    for (const kind of ["attempt", "retry"]) assert.equal(svc.mark({ kind, label: "ask-errands", data: { attempt: 1 } }).kind, kind, `a beat's ${kind} mark is accepted (shot-runner beatStep)`);
    await svc.stopTake();
    const lines = (await readFile(path.join(dir, "events.jsonl"), "utf8")).trim().split("\n").map(l => JSON.parse(l));
    assert.ok(lines.some(l => l.type === "director" && l.kind === "reply" && l.data?.text === "Done."), "the reply is in the event log");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The RPC in front of the service validates the kind first (Studio's StudioRpc.captureMark): f09d52e2 added attempt
// and retry to the service only, and every beat's attempt mark was still refused at the RPC on all three machines.
test("StudioRpc.captureMark accepts every mark kind the capture service keeps", async () => {
  const src = await readFile(new URL("../../studio/src/server/rpc/StudioRpc.js", import.meta.url), "utf8");
  const line = src.split("\n").find(l => /kind: z\.enum\(\[/.test(l) && /zoom-hint/.test(l));
  assert.ok(line, "StudioRpc.captureMark's kind enum is found");
  const rpcKinds = JSON.parse(line.match(/z\.enum\((\[[^\]]*\])\)/)[1]);
  const svcSrc = await readFile(new URL("../src/server/services/CaptureService.js", import.meta.url), "utf8");
  const svcKinds = JSON.parse(svcSrc.match(/const MARK_KINDS = (\[[^\]]*\])/)[1]);
  assert.deepEqual([...rpcKinds].sort(), [...svcKinds].sort());
});

// showcase a6 (2026-12-10): "Photos: Could not read file: EISDIR" sat over a take whose every step passed; the take
// keeps the dialogs shown (one already up at the start included), so the gate can fail it
test("a take logs the popups and dialogs shown during it, and one already showing at its start", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-"));
  try {
    const { svc } = service();
    const DesktopWindowService = (await import("../src/server/services/DesktopWindowService.js")).default;
    const windows = Object.create(DesktopWindowService.prototype);
    windows.log = { warn() {} };
    windows.activeTransientByLane = new Map([["modal", { requestId: "r0", component: "dialog", lane: "modal", props: { type: "alert", title: "Photos", message: "Could not read file: EISDIR: illegal operation on a directory, read" } }]]);
    const getService = svc.appServer.getService;
    svc.appServer.getService = async name => (name === "DesktopWindowService" ? windows : getService(name));
    await svc.startTake({ dir, id: "dialogs" });
    windows._noteTransient("open", { requestId: "r1", component: "context_menu", lane: "interactive" });
    windows._noteTransient("end", { requestId: "r0", reason: "action" });
    await svc.stopTake();
    windows._noteTransient("open", { requestId: "r2", component: "dialog", lane: "modal" });
    const lines = (await readFile(path.join(dir, "events.jsonl"), "utf8")).trim().split("\n").map(l => JSON.parse(l)).filter(l => l.type === "transient");
    assert.equal(lines.shift().change, "watching", "the take says it watched dialogs (so no dialog line means none was shown)");
    assert.deepEqual(lines.map(l => [l.change, l.requestId, l.component ?? null]), [["open", "r0", "dialog"], ["open", "r1", "context_menu"], ["end", "r0", null]]);
    assert.equal(lines[0].already, true);
    assert.match(lines[0].message, /EISDIR/);
    assert.equal(windows.transientObservers.size, 0, "the take stops watching when it ends");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
