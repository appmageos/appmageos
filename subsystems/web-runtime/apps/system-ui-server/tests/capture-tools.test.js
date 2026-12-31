// Pause/resume pieces, OCR parsing, capture file names and the home-folder guard.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, symlink, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SegmentedRecording, concatListLine, joinMp4Pieces } from "../src/server/helpers/recording-segments.js";
import { parseTesseractTsv, captureFileName, resolveHomeFile, nextCaptureFile, isCaptureFile, CAPTURE_DEFAULTS } from "../src/server/helpers/capture-files.js";

function fakeRecorder() {
  let n = 0;
  const calls = [];
  return {
    calls,
    async start({ filePath }) { const id = `child-${++n}`; calls.push(["start", id, filePath]); return { recordingId: id, filepath: filePath, startedAt: 1000 }; },
    async stop({ recordingId }) { const file = calls.find(c => c[0] === "start" && c[1] === recordingId)[2]; calls.push(["stop", recordingId]); return { recordingId, filepath: file, bytes: 100 }; }
  };
}

test("a recording that is never paused is the recorder's own file: no join", async () => {
  const recorder = fakeRecorder();
  let joined = false;
  let clock = 0;
  const rec = new SegmentedRecording({ recorder, join: async () => { joined = true; }, now: () => clock });
  const started = await rec.start({ command: "x", args: [], env: {}, filePath: "/h/V/a.mp4" });
  assert.equal(started.recordingId, "child-1");
  clock = 5000;
  const stopped = await rec.stop({ recordingId: "child-1" });
  assert.equal(joined, false);
  assert.equal(stopped.filepath, "/h/V/a.mp4");
  assert.equal(stopped.durationMs, 5000);
  assert.equal(rec.state(), null);
});

test("pause and resume keep one identity, leave the pause out of the time, and join the pieces on stop", async () => {
  const recorder = fakeRecorder();
  const renamed = [];
  const removed = [];
  let joinedPieces = null;
  let clock = 0;
  const rec = new SegmentedRecording({
    recorder, now: () => clock,
    renameImpl: async (a, b) => renamed.push([a, b]),
    rmImpl: async (p) => removed.push(p),
    statImpl: async () => ({ size: 4242 }),
    join: async (pieces, out) => { joinedPieces = { pieces: [...pieces], out }; }
  });
  await rec.start({ command: "x", args: ["--a"], env: {}, filePath: "/h/V/a.mp4" });
  clock = 3000;
  const paused = await rec.pause({ recordingId: "child-1" });
  assert.equal(paused.state, "paused");
  assert.equal(paused.recordingId, "child-1");
  assert.equal(paused.elapsedMs, 3000);
  assert.deepEqual(renamed, [["/h/V/a.mp4", "/h/V/a.part0.mp4"]]);
  clock = 60000; // a long pause
  assert.equal(rec.state().elapsedMs, 3000, "paused time does not count");
  const resumed = await rec.resume({ recordingId: "child-1" });
  assert.equal(resumed.state, "recording");
  assert.equal(resumed.recordingId, "child-1", "the recording keeps its identity");
  assert.equal(recorder.calls.at(-1)[2], "/h/V/a.part1.mp4");
  clock = 62000;
  const stopped = await rec.stop({ recordingId: "child-1" });
  assert.deepEqual(joinedPieces, { pieces: ["/h/V/a.part0.mp4", "/h/V/a.part1.mp4"], out: "/h/V/a.mp4" });
  assert.equal(stopped.durationMs, 5000);
  assert.equal(stopped.bytes, 4242);
  assert.equal(stopped.pieces, 2);
  assert.deepEqual(removed.sort(), ["/h/V/a.part0.mp4", "/h/V/a.part1.mp4"]);
  // the recorder's own status names its last piece; the status read reports the whole recording
  const translated = rec.translate({ state: "finished", recordingId: "child-2", filepath: "/h/V/a.part1.mp4" });
  assert.equal(translated.recordingId, "child-1");
  assert.equal(translated.filepath, "/h/V/a.mp4");
  assert.equal(rec.translate({ state: "finished", recordingId: "zzz" }).recordingId, "zzz");
});

test("a stale identity cannot pause, and a second start is refused", async () => {
  const rec = new SegmentedRecording({ recorder: fakeRecorder(), join: async () => {} });
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  await assert.rejects(rec.pause({ recordingId: "other" }), e => e.code === "STALE_RECORDING");
  await assert.rejects(rec.start({ command: "x", args: [], env: {}, filePath: "/h/b.mp4" }), e => e.code === "ALREADY_RECORDING");
});

test("pieces are swapped with transitioning set, so the recorder's own events can be held back", async () => {
  const seen = [];
  const recorder = fakeRecorder();
  const rec = new SegmentedRecording({ recorder, join: async () => {}, renameImpl: async () => {} });
  const wrap = (fn) => async (...a) => { seen.push(rec.transitioning); return fn(...a); };
  recorder.stop = wrap(recorder.stop);
  recorder.start = wrap(recorder.start);
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  await rec.pause({ recordingId: "child-1" });
  await rec.resume({ recordingId: "child-1" });
  assert.deepEqual(seen, [false, true, true]);
  assert.equal(rec.transitioning, false);
});

test("a recorder failing on its own ends the session; one during a pause swap does not", async () => {
  const rec = new SegmentedRecording({ recorder: fakeRecorder(), join: async () => {} });
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  rec.transitioning = true;
  rec.forget("child-1");
  assert.ok(rec.state());
  rec.transitioning = false;
  rec.forget("child-1");
  assert.equal(rec.state(), null);
});

test("concat list lines escape single quotes", () => {
  assert.equal(concatListLine("/h/it's.mp4"), "file '/h/it'\\''s.mp4'");
});

test("joining pieces runs ffmpeg concat without re-encoding and removes its list", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "join-"));
  let args = null;
  let listText = null;
  await joinMp4Pieces([path.join(dir, "a.part0.mp4"), path.join(dir, "a.part1.mp4")], path.join(dir, "a.mp4"), {
    execFileImpl: async (cmd, a, _o, cb) => { args = a; listText = await readFile(a[a.indexOf("-i") + 1], "utf8"); cb(null, "", ""); }
  });
  assert.ok(args.includes("concat") && args.includes("copy"));
  assert.match(listText, /a\.part0\.mp4'\nfile '.*a\.part1\.mp4'/);
  await rm(dir, { recursive: true, force: true });
});

test("tesseract TSV becomes lines with boxes and paragraph breaks", () => {
  const head = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
  const rows = [
    "1\t1\t0\t0\t0\t0\t0\t0\t800\t600\t-1\t",
    "5\t1\t1\t1\t1\t1\t10\t20\t50\t12\t96.1\tHello",
    "5\t1\t1\t1\t1\t2\t70\t21\t60\t12\t91.0\tworld",
    "5\t1\t1\t1\t2\t1\t10\t40\t40\t12\t88\tagain",
    "5\t1\t2\t1\t1\t1\t10\t90\t30\t12\t80\tNext",
    "5\t1\t2\t1\t1\t2\t50\t90\t30\t12\t-1\t ",
  ];
  const { text, lines } = parseTesseractTsv([head, ...rows].join("\n"));
  assert.equal(text, "Hello world\nagain\n\nNext");
  assert.deepEqual(lines[0], { text: "Hello world", x: 10, y: 20, width: 120, height: 13, conf: 94, words: [
    { text: "Hello", x: 10, y: 20, width: 50, height: 12, conf: 96.1 }, { text: "world", x: 70, y: 21, width: 60, height: 12, conf: 91 }] });
  assert.equal(lines.length, 3);
});

test("capture file names follow the pattern and never escape the folder", () => {
  const now = new Date(2026, 11, 6, 9, 5, 3);
  assert.equal(captureFileName("Screenshot_{date}_{time}", { now }), "Screenshot_2026-12-06_09-05-03.png");
  assert.equal(captureFileName("{app} {n}", { now, app: "org.appmage.Files", n: 3, ext: "mp4" }), "Files 3.mp4");
  assert.equal(captureFileName("../../etc/passwd", { now }), "..-..-etc-passwd.png");
  assert.equal(captureFileName("..", { now }), "Screenshot_2026-12-06_09-05-03.png");
});

test("the next capture file uses the settings folder and adds -2 only when the name is taken", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "home-"));
  const now = new Date(2026, 11, 6, 9, 5, 3);
  const settings = { ...CAPTURE_DEFAULTS, saveDir: "Desktop/Shots" };
  const first = await nextCaptureFile({ home, settings, now });
  assert.equal(first.file, path.join(home, "Desktop/Shots/Screenshot_2026-12-06_09-05-03.png"));
  await writeFile(first.file, "x");
  const second = await nextCaptureFile({ home, settings, now });
  assert.equal(second.file, path.join(home, "Desktop/Shots/Screenshot_2026-12-06_09-05-03-2.png"));
  await assert.rejects(nextCaptureFile({ home, settings: { ...settings, saveDir: "../outside" }, now }), e => e.code === "PATH_OUTSIDE_HOME");
  const rec = await nextCaptureFile({ home, settings, kind: "recording", now });
  assert.match(rec.file, /Videos\/Screencasts\/Screencast_2026-12-06_09-05-03\.mp4$/);
  await rm(home, { recursive: true, force: true });
});

test("only real files inside home pass the guard, symlinks included", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-"));
  const home = path.join(root, "home");
  await mkdir(path.join(home, "Pictures/Screenshots"), { recursive: true });
  await writeFile(path.join(root, "secret"), "s");
  await writeFile(path.join(home, "Pictures/Screenshots/a.png"), "p");
  await symlink(path.join(root, "secret"), path.join(home, "link"));
  const ok = await resolveHomeFile(path.join(home, "Pictures/Screenshots/a.png"), home);
  assert.ok(isCaptureFile(ok, home));
  await assert.rejects(resolveHomeFile(path.join(home, "link"), home), e => e.code === "PATH_OUTSIDE_HOME");
  await assert.rejects(resolveHomeFile(path.join(root, "secret"), home), e => e.code === "PATH_OUTSIDE_HOME");
  await assert.rejects(resolveHomeFile("relative.png", home), e => e.code === "PATH_INVALID");
  await rm(root, { recursive: true, force: true });
});

test("capture shortcuts are added once to an existing wayfire.ini, never over the person's own keys", async () => {
  const { ensureCaptureBindings } = await import("../src/server/helpers/os-config/KeyboardShortcuts.js");
  const base = "[core]\nplugins = command\n\n[command]\nbinding_files = <super> KEY_E\ncommand_files = x\n\n[switcher]\nnext_view = <alt> KEY_TAB\n";
  const once = ensureCaptureBindings(base);
  assert.match(once, /\[command\]\nbinding_print_screen = KEY_SYSRQ\n/u);
  assert.match(once, /binding_capture_screen = <shift> KEY_SYSRQ\ncommand_capture_screen = curl .* -d action=capture_screen/u);
  assert.match(once, /binding_screen_record = <super> <shift> KEY_R/u);
  assert.match(once, /binding_shortcuts = <super> KEY_SLASH\ncommand_shortcuts = curl .* -d action=shortcuts/u, "the shortcut sheet key reaches an older file too");
  assert.match(once, /binding_screen_reader = <super> <alt> KEY_S\ncommand_screen_reader = curl .* -d action=screen_reader/u, "the screen reader key reaches an older file too");
  assert.ok(once.indexOf("binding_capture_window") < once.indexOf("[switcher]"), "inside [command]");
  assert.equal(ensureCaptureBindings(once), once, "idempotent");
  const taken = base.replace("binding_files = <super> KEY_E", "binding_files = KEY_SYSRQ");
  assert.doesNotMatch(ensureCaptureBindings(taken), /binding_print_screen/u, "Print is the person's own binding");
  assert.equal(ensureCaptureBindings("[core]\nx=1\n"), "[core]\nx=1\n", "no [command] section, nothing to do");
});

test("found live: a resume retries while the screen source is still busy", async () => {
  const recorder = fakeRecorder();
  const realStart = recorder.start.bind(recorder);
  let failures = 2;
  recorder.start = async (opts) => { if (opts.filePath.includes(".part1") && failures-- > 0) throw Object.assign(new Error("pipewiresrc could not start"), { code: "RECORDER_EXITED" }); return realStart(opts); };
  const slept = [];
  const rec = new SegmentedRecording({ recorder, join: async () => {}, renameImpl: async () => {}, sleep: async (ms) => slept.push(ms) });
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  await rec.pause({ recordingId: "child-1" });
  const resumed = await rec.resume({ recordingId: "child-1" });
  assert.equal(resumed.state, "recording");
  assert.deepEqual(slept, [400, 800]);
});

test("found live: paused once and stopped while paused, the one piece is renamed, never remuxed", async () => {
  const renamed = [];
  let joined = false;
  const rec = new SegmentedRecording({ recorder: fakeRecorder(), join: async () => { joined = true; }, renameImpl: async (a, b) => renamed.push([a, b]), statImpl: async () => ({ size: 9 }) });
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  await rec.pause({ recordingId: "child-1" });
  const stopped = await rec.stop({ recordingId: "child-1" });
  assert.equal(joined, false);
  assert.deepEqual(renamed.at(-1), ["/h/a.part0.mp4", "/h/a.mp4"]);
  assert.equal(stopped.bytes, 9);
  assert.equal(stopped.wasPaused, true, "the owner sends the stopped event the recorder's was held back for");
});

test("a failed join ends the recording but keeps its pieces", async () => {
  const removed = [];
  const recorder = fakeRecorder();
  const rec = new SegmentedRecording({ recorder, join: async () => { throw Object.assign(new Error("bad"), { code: "RECORDING_JOIN_FAILED" }); }, renameImpl: async () => {}, rmImpl: async (p) => removed.push(p), statImpl: async () => ({ size: 1 }) });
  await rec.start({ command: "x", args: [], env: {}, filePath: "/h/a.mp4" });
  await rec.pause({ recordingId: "child-1" });
  await rec.resume({ recordingId: "child-1" });
  await assert.rejects(rec.stop({ recordingId: "child-1" }), e => e.code === "RECORDING_JOIN_FAILED" && e.pieces.length === 2);
  assert.deepEqual(removed, []);
  assert.equal(rec.state(), null, "a new recording can start");
});

test("joining falls back to a re-encode when the pieces' timestamps cannot be copied", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "join2-"));
  const runs = [];
  await joinMp4Pieces([path.join(dir, "a.part0.mp4"), path.join(dir, "a.part1.mp4")], path.join(dir, "a.mp4"), {
    execFileImpl: (cmd, a, _o, cb) => { runs.push(a); cb(runs.length === 1 ? new Error("duration invalid") : null, "", runs.length === 1 ? "Application provided duration is invalid" : ""); }
  });
  assert.equal(runs.length, 2);
  assert.ok(runs[1].includes("libx264") && runs[1].includes("+genpts"));
  await rm(dir, { recursive: true, force: true });
});

test("regression: settings helpers' startup hooks run as the session's own user", async () => {
  // 2026-12-06: no request had set a user at startup, so every hook that read the person's files
  // threw "Authenticated OS user context is required" (capture keys, Super+/, gestures never
  // reached existing users).
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const { default: OSConfigurationService } = await import("../src/server/services/OSConfigurationService.js");
  const store = new AsyncLocalStorage();
  const service = Object.create(OSConfigurationService.prototype);
  service.contextManager = { get: (key) => store.getStore()?.[key], run: (context, fn) => store.run(context, fn) };
  service.log = { info() {}, warn() {}, error() {} };
  service.appServer = { getService: async () => ({ requireCurrentUser: () => { const u = store.getStore()?.osUser; if (!u) throw new Error("Authenticated OS user context is required."); return u; } }) };
  let seen = null;
  service.loadHelpers = async function () { this.helpers = { probe: { onInitialize: async (svc) => { seen = (await svc.appServer.getService("OSIdentityService")).requireCurrentUser(); } } }; };
  await service.initialize();
  if (os.userInfo().uid >= 1000) {
    assert.equal(seen?.uid, os.userInfo().uid);
    assert.equal(seen?.home, os.userInfo().homedir);
  }
});

test("regression: deleting a capture moves it to the Trash, so it can be put back", async () => {
  const { default: CaptureRpc } = await import("../src/server/rpc/CaptureRpc.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-capdel-"));
  await mkdir(path.join(home, "Pictures", "Screenshots"), { recursive: true });
  const shot = path.join(home, "Pictures", "Screenshots", "Screenshot_2026-12-06_10-00-00.png");
  await writeFile(shot, "png");
  const rpc = Object.create(CaptureRpc.prototype);
  rpc.home = async () => home;
  rpc.file = async (p) => p;
  rpc.getSettings = async () => ({ ...CAPTURE_DEFAULTS });
  rpc.trashOptions = { renameNoReplace: null }; // no publication helper binary on a build host
  const result = await rpc.deleteCapture({ path: shot });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.trashed, true);
  const kept = await readFile(path.join(home, ".local/share/Trash/files", result.trashName), "utf8");
  assert.equal(kept, "png");
  await rm(home, { recursive: true, force: true });
});

// Screen is the default capture mode. A picked mode is kept (modeChosen); Area stored before,
// without it, was the old default saved by every box drag and reads as Screen.
test("regression: the capture mode defaults to Screen and keeps only a chosen Area", async () => {
  const { withCaptureDefaults } = await import("../src/server/helpers/capture-files.js");
  assert.equal(CAPTURE_DEFAULTS.mode, "screen");
  assert.equal(withCaptureDefaults({}).mode, "screen");
  assert.equal(withCaptureDefaults(null).mode, "screen");
  assert.equal(withCaptureDefaults({ mode: "selection", region: { x: 1, y: 1, width: 40, height: 40 } }).mode, "screen");
  assert.equal(withCaptureDefaults({ mode: "selection", modeChosen: true }).mode, "selection");
  assert.equal(withCaptureDefaults({ mode: "window" }).mode, "window");

  const { default: CaptureRpc } = await import("../src/server/rpc/CaptureRpc.js");
  let stored = { mode: "selection", delay: 3 };
  const config = { updateSettingsStrict: async (_group, update) => (stored = update(stored)), getSettingsStrict: async () => stored };
  const rpc = Object.create(CaptureRpc.prototype);
  rpc.appServer = { getService: async () => config };
  assert.equal((await rpc.getSettings()).mode, "screen", "an old unchosen Area reads as Screen");
  assert.equal((await rpc.setSettings({ delay: 5 })).settings.mode, "screen", "other settings do not mark the mode chosen");
  assert.equal(stored.modeChosen, undefined);
  const picked = await rpc.setSettings({ mode: "selection" });
  assert.equal(picked.success, true, JSON.stringify(picked));
  assert.equal(stored.modeChosen, true);
  assert.equal((await rpc.getSettings()).mode, "selection", "a picked Area is kept");
});

test("a WebM holds the whole recording; a GIF its first 30 seconds", async () => {
  const { default: CaptureRpc } = await import("../src/server/rpc/CaptureRpc.js");
  const { runTool } = await import("../src/server/helpers/capture-files.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-convert-"));
  try {
    const file = path.join(home, "long.mp4");
    await runTool("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=2:d=40", "-c:v", "mpeg4", file], { timeoutMs: 60000 });
    const rpc = Object.assign(Object.create(CaptureRpc.prototype), { file: async (p) => p });
    const seconds = async (made) => {
      assert.equal(made.success, true, JSON.stringify(made));
      const stdout = await runTool("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", made.filepath], { timeoutMs: 60000 });
      return Number(stdout);
    };
    assert.ok(await seconds(await rpc.convertRecording({ path: file, format: "webm" })) > 39);
    assert.ok(Math.abs(await seconds(await rpc.convertRecording({ path: file, format: "gif" })) - 30) < 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a trim says how long the new video really is, not how long it was asked to be", async () => {
  const { default: CaptureRpc } = await import("../src/server/rpc/CaptureRpc.js");
  const { runTool } = await import("../src/server/helpers/capture-files.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-trim-"));
  try {
    const file = path.join(home, "short.mp4");
    await runTool("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=4", "-c:v", "mpeg4", file], { timeoutMs: 60000 });
    const rpc = Object.assign(Object.create(CaptureRpc.prototype), { file: async (p) => p });
    const made = await rpc.trimRecording({ path: file, startSeconds: 1, endSeconds: 60 });
    assert.equal(made.success, true, JSON.stringify(made));
    assert.ok(Math.abs(made.durationSeconds - 3) < 0.3, String(made.durationSeconds));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("an edited screenshot that can't be stored leaves the old picture and no leftover file", async () => {
  const { default: CaptureRpc } = await import("../src/server/rpc/CaptureRpc.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-save-image-"));
  try {
    const shot = path.join(home, "a.png");
    await writeFile(shot, "old picture");
    const rpc = Object.assign(Object.create(CaptureRpc.prototype), { file: async (p) => p, log: { warn() {}, error() {}, info() {} } });
    const result = await rpc.saveImage({ path: shot, pngBase64: Buffer.from("this is no picture").toString("base64") });
    assert.equal(result.code, "NOT_A_PNG");
    assert.equal(await readFile(shot, "utf8"), "old picture");
    assert.deepEqual(await readdir(home), ["a.png"]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
