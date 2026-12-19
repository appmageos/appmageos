// STUDIO-capture: a finished take is rewritten compact (index at the front, no reserved padding) and at the
// requested constant frame rate. Uses real ffmpeg: the files are made like the recorder makes them (a large
// reserved header, frames only when the screen changed).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { finalizeTake, frameTiming, finalizeAction, probeTake, topLevelBoxes, verifyFinal } from "../src/server/helpers/take-finalize.js";

const run = (program, args, options = {}) => new Promise(resolve => {
  execFile(program, args, { maxBuffer: 16 * 1024 * 1024, timeout: options.timeout ?? 120000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
});
const haveFfmpeg = (await run("ffmpeg", ["-version"])).code === 0;

/** A recorder-like take: `rate` fps picture (some frames dropped when `vfr`), sine audio, ~4 MB reserved header. */
async function recorderLikeTake(file, { rate = 60, vfr = true, seconds = 3 } = {}) {
  const select = vfr ? ",select='not(eq(mod(n\\,5)\\,0))*not(eq(mod(n\\,7)\\,0))'" : "";
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=s=320x180:r=${rate}:d=${seconds}${select}`, "-f", "lavfi", "-i", `sine=f=440:d=${seconds}`,
    ...(vfr ? ["-fps_mode", "vfr"] : []), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    "-moov_size", "4000000", file]);
  assert.equal(r.code, 0, r.stderr);
}

test("frame timing tells a constant rate from a variable one", () => {
  const cfr = Array.from({ length: 31 }, (_, i) => i / 30);
  assert.deepEqual({ cfr: frameTiming(cfr, 30).cfr, avg: frameTiming(cfr, 30).avgFps }, { cfr: true, avg: 30 });
  // a test laptop's 2026-12-09 take: ~60 Hz with jitter and gaps, asked for 30
  const vfr = [0.0415, 0.0562, 0.075, 0.0883, 0.1018, 0.1205, 0.137, 0.42, 0.451];
  assert.equal(frameTiming(vfr, 30).cfr, false);
  assert.equal(frameTiming(cfr, 60).cfr, false, "30 fps is not the 60 asked for");
  assert.equal(finalizeAction({ hasVideo: true, timing: frameTiming(cfr, 30) }), "remux");
  assert.equal(finalizeAction({ hasVideo: true, timing: frameTiming(vfr, 30) }), "retime");
  assert.equal(finalizeAction({ hasVideo: false }), "remux");
});

test("a rewrite that lost packets or stayed variable does not replace the take", () => {
  const streams = [{ index: 0, type: "audio", codec: "opus", packets: 100 }, { index: 1, type: "video", codec: "h264", packets: 90, rate: "60/1", avgRate: "33/1" }];
  const before = { streams, video: streams[1], times: Array.from({ length: 91 }, (_, i) => i / 30), faststart: false };
  const lost = { ...before, streams: [{ ...streams[0], packets: 99 }, streams[1]], faststart: true };
  assert.match(verifyFinal({ action: "remux", fps: 30, before, after: lost }).join(), /audio stream 0: 100 packets became 99/);
  const notFront = { ...before, faststart: false };
  assert.match(verifyFinal({ action: "remux", fps: 30, before, after: notFront }).join(), /index is not at the front/);
  const wrongTag = { ...before, faststart: true, video: { ...streams[1], rate: "60/1", avgRate: "30/1" } };
  assert.match(verifyFinal({ action: "retime", fps: 30, before, after: wrongTag }).join(), /tagged 60\/1/);
});

test("a variable-rate padded take becomes compact, faststart and constant at the requested rate", { skip: !haveFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-finalize-"));
  try {
    const file = path.join(dir, "video.mp4");
    await recorderLikeTake(file, { rate: 60, vfr: true });
    const before = await probeTake(file, run);
    assert.ok(before.paddingBytes > 3_000_000, `the fixture reserves padding like the recorder (${before.paddingBytes})`);
    assert.equal(frameTiming(before.times, 30).cfr, false);
    const report = await finalizeTake(file, { fps: 30, run });
    assert.equal(report.action, "retime", JSON.stringify(report));
    assert.equal(report.verified, true);
    const after = await probeTake(file, run);
    assert.ok(after.paddingBytes <= 8, `padding left: ${after.paddingBytes}`); // ffmpeg writes one 8-byte free box
    assert.equal(after.faststart, true);
    assert.equal(after.video.rate, "30/1");
    assert.equal(after.video.avgRate, "30/1");
    assert.equal(frameTiming(after.times, 30).cfr, true);
    assert.equal(after.streams.find(s => s.type === "audio").packets, before.streams.find(s => s.type === "audio").packets);
    assert.ok((await stat(file)).size < before.bytes / 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a take already constant at the rate is remuxed by stream copy with the same packets", { skip: !haveFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "take-finalize-"));
  try {
    const file = path.join(dir, "video.mp4");
    await recorderLikeTake(file, { rate: 30, vfr: false });
    const before = await probeTake(file, run);
    const report = await finalizeTake(file, { fps: 30, run });
    assert.equal(report.action, "remux", JSON.stringify(report));
    const after = await probeTake(file, run);
    assert.deepEqual(after.streams.map(s => s.packets), before.streams.map(s => s.packets));
    assert.ok(after.paddingBytes <= 8, `padding left: ${after.paddingBytes}`); // ffmpeg writes one 8-byte free box
    assert.deepEqual((await topLevelBoxes(file)).filter(b => b.type !== "free").map(b => b.type), ["ftyp", "moov", "mdat"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file that cannot be probed is kept as recorded, with the reason", async () => {
  const report = await finalizeTake("/nonexistent/video.mp4", { fps: 30, run });
  assert.equal(report.action, "kept");
  assert.match(report.error, /could not probe/);
});

test("a retimed take must keep the picture's length; a few extra frames at the ends are fine (60 fps take)", () => {
  const v = (duration, frames, rate = "60/1") => ({ streams: [{ index: 1, type: "video", codec: "h264", packets: frames }], video: { type: "video", start: 0, duration, rate, avgRate: rate }, times: Array.from({ length: frames }, (_, i) => i / 60), faststart: true });
  const before = { ...v(4.7145, 184, "60/1"), video: { start: 0.0755, duration: 4.7145, rate: "60/1", avgRate: "368000/9429" } };
  assert.deepEqual(verifyFinal({ action: "retime", fps: 60, before, after: v(4.8, 288) }), []);
  assert.match(verifyFinal({ action: "retime", fps: 60, before, after: v(3.5, 210) }).join(), /ends at 3.5 s/);
  assert.match(verifyFinal({ action: "retime", fps: 60, before, after: { ...v(4.8, 288), video: { start: 0.0755, duration: 4.7145, rate: "60/1", avgRate: "60/1" } } }).join(), /starts at 0.0755/);
});
