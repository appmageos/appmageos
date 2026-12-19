// Encoder/conversion regression in the pinned native builder. No compositor,
// user session, screen, microphone or real file input is accessed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { screencastArguments, verifyMp4File } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/screencast-session.js";

const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-screencast-colors-"));
function native(tool, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", ["run", "--rm", "-i", "-v", `${directory}:/fixture`, "appmage-shell-builder", tool, ...args],
      { timeout: 30000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
        if (error) { error.message = `${tool} failed: ${String(stderr).slice(-3000)}`; reject(error); }
        else resolve(stdout);
      });
    child.stdin.on("error", () => {}); // process failure is reported by execFile
    child.stdin.end(input);
  });
}

const colors = [[0, 0, 0], [255, 255, 255], [128, 128, 128], [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 0]];
const patchWidth = 32, width = patchWidth * colors.length, height = 64;
const pixels = Buffer.alloc(width * height * 3);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const color = colors[Math.floor(x / patchWidth)];
  for (let channel = 0; channel < 3; channel++) pixels[(y * width + x) * 3 + channel] = color[channel];
}
const ppm = Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]);

// Translate the actual wf-recorder arguments, not a second hand-maintained
// conversion policy. Only the recorder-specific CLI spellings differ.
function encoderOptions() {
  const result = [];
  const args = screencastArguments();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "-y") { result.push(flag); continue; }
    const value = args[++index];
    if (flag === "-F") result.push("-vf", value);
    else if (flag === "-x") result.push("-pix_fmt", value);
    else {
      assert.equal(flag, "-p", "unexpected recorder argument must not be ignored");
      const [key, option] = value.split("=");
      assert.ok(["color_range", "colorspace", "color_primaries", "color_trc"].includes(key));
      result.push(`-${key}`, option);
    }
  }
  return result;
}

try {
  const proofs = [];
  for (const badRange of [true, false]) {
    const name = badRange ? "mismatched-range.mp4" : "paired-range.mp4";
    const encodedName = badRange ? "before-mistag.mp4" : name;
    await native("ffmpeg", ["-v", "error", "-f", "image2pipe", "-vcodec", "ppm", "-i", "pipe:0", "-frames:v", "1", "-c:v", "libx264", "-preset", "superfast", "-crf", "20", ...encoderOptions(), `/fixture/${encodedName}`], ppm);
    // ffmpeg's CLI negotiates frame/encoder ranges correctly. Reproduce the
    // recorder bug by changing ONLY the encoded range flag, never its pixels.
    if (badRange) await native("ffmpeg", ["-v", "error", "-i", `/fixture/${encodedName}`, "-c:v", "copy", "-color_range", "pc", "-bsf:v", "h264_metadata=video_full_range_flag=1", `/fixture/${name}`]);
    const finalized = await verifyMp4File(path.join(directory, name));
    assert.ok(finalized.samples >= 1);
    const probe = JSON.parse(String(await native("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,pix_fmt,color_range,color_space,color_transfer,color_primaries,width,height", "-of", "json", `/fixture/${name}`]))).streams[0];
    process.stdout.write(`${JSON.stringify({ event: "screencast.fixture.metadata", badRange, probe })}\n`);
    assert.equal(probe.color_range, badRange ? "pc" : "tv");
    assert.equal(probe.color_space, "bt709");
    assert.equal(probe.color_primaries, "bt709");
    assert.equal(probe.color_transfer, "iec61966-2-1");
    const decoded = await native("ffmpeg", ["-v", "error", "-i", `/fixture/${name}`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    assert.equal(decoded.length, pixels.length);
    const samples = colors.map((expected, index) => {
      const offset = (Math.floor(height / 2) * width + index * patchWidth + patchWidth / 2) * 3;
      const actual = [...decoded.subarray(offset, offset + 3)];
      return { expected, actual, delta: Math.max(...actual.map((value, channel) => Math.abs(value - expected[channel]))) };
    });
    const maxDelta = Math.max(...samples.map(sample => sample.delta));
    if (badRange) assert.ok(maxDelta > 8, "the old metadata mismatch must be caught, not pass the same fidelity test");
    else assert.ok(maxDelta <= 6, `default RGB decode must retain all nine patch references: ${JSON.stringify(samples)}`);
    proofs.push({ badRange, probe, maxDelta, samples });
  }
  process.stdout.write(`${JSON.stringify({ passed: true, scope: "pinned-software-encoder-conversion-not-live-wf-recorder", proofs })}\n`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
