// The render's video encoder (render/EncoderProbe.js): candidates tried with a real test encode, the first that
// works chosen, libx264 otherwise; the graph's arguments for each. The CPU path runs everywhere; the hardware path
// runs only where this machine has a working hardware encoder.
import { describe, test, expect, beforeAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { probeEncoders, encoderArgs, resolveEncoder, resetEncoderChoice, candidates } from "../src/server/render/EncoderProbe.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { runProcess } from "../src/server/render/MediaProbe.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const plan = { documentId: "d", format: { id: "w", width: 320, height: 180 }, fps: 30, duration: 1, audio: [], cues: [], layers: [] };

describe("encoder choice", () => {
  test("every render node is a VAAPI candidate, then NVENC, Quick Sync and AMF", async () => {
    const list = await candidates({ nodes: async () => ["/dev/dri/renderD128", "/dev/dri/renderD129"] });
    expect(list.map(c => c.id + (c.device ? `@${c.device}` : ""))).toEqual(["vaapi@/dev/dri/renderD128", "vaapi@/dev/dri/renderD129", "nvenc", "qsv", "amf"]);
  });

  test("the first candidate whose test encode works is chosen; none working is the CPU", async () => {
    const tried = [];
    const run = async (_ff, args) => {
      const dev = args.includes("-init_hw_device") ? args[args.indexOf("-init_hw_device") + 1] : args[args.indexOf("-c:v") + 1];
      tried.push(dev);
      return dev === "vaapi=va:/dev/dri/renderD129" ? { code: 0, stdout: "x", stderr: "" } : { code: 1, stdout: "", stderr: "No VA display found" };
    };
    const r = await probeEncoders({ run, nodes: async () => ["/dev/dri/renderD128", "/dev/dri/renderD129"] });
    expect(r.chosen).toMatchObject({ id: "vaapi", device: "/dev/dri/renderD129" });
    expect(tried).toEqual(["vaapi=va:/dev/dri/renderD128", "vaapi=va:/dev/dri/renderD129"]);
    const none = await probeEncoders({ run: async () => ({ code: 1, stdout: "", stderr: "no" }), nodes: async () => [] });
    expect(none.chosen).toEqual({ id: "cpu" });
    expect(none.tried.map(t => t.id)).toEqual(["nvenc", "qsv", "amf"]);
  });

  test("cpu and libx264 never probe; the graph keeps libx264 for them", async () => {
    resetEncoderChoice();
    expect(await resolveEncoder("cpu")).toEqual({ id: "cpu" });
    expect(await resolveEncoder("libx264")).toEqual({ id: "cpu" });
    expect(encoderArgs({ id: "cpu" })).toBeNull();
    const args = buildFfmpegArgs(plan, { mediaPath: m => m, overlayPath: () => "", out: "o.mp4", streams: "v", encoder: null });
    expect(args.slice(args.indexOf("-c:v"), args.indexOf("-c:v") + 2)).toEqual(["-c:v", "libx264"]);
  });

  test("a hardware encoder: its device before the inputs, the upload at the end of the graph, its codec options", () => {
    const enc = encoderArgs({ id: "vaapi", device: "/dev/dri/renderD129" });
    const args = buildFfmpegArgs(plan, { mediaPath: m => m, overlayPath: () => "", out: "o.mp4", streams: "v", encoder: enc });
    expect(args.indexOf("-init_hw_device")).toBeLessThan(args.indexOf("-i"));
    expect(args[args.indexOf("-filter_complex") + 1]).toMatch(/format=yuv420p,format=nv12,hwupload\[vout\]$/);
    expect(args.slice(args.indexOf("-c:v"), args.indexOf("-c:v") + 6)).toEqual(["-c:v", "h264_vaapi", "-rc_mode", "CQP", "-qp", "16"]);
    expect(args).not.toContain("libx264");
  });
});

describe.skipIf(!hasFfmpeg)("real encodes", () => {
  let probe;
  beforeAll(async () => { probe = await probeEncoders(); }, 120000);

  test("the CPU path encodes", async () => {
    const args = buildFfmpegArgs(plan, { mediaPath: m => m, overlayPath: () => "", out: "-", streams: "v" }).filter(a => a !== "pipe:1" && a !== "-progress");
    args.splice(args.length - 1, 1, "-f", "null", "-");
    expect((await runProcess("ffmpeg", args)).code).toBe(0);
  }, 60000);

  test("the probed hardware encoder (when this machine has one) encodes a graph", async () => {
    if (probe.chosen.id === "cpu") return; // no hardware encoder here: nothing to check
    const args = buildFfmpegArgs(plan, { mediaPath: m => m, overlayPath: () => "", out: "-", streams: "v", encoder: encoderArgs(probe.chosen) }).filter(a => a !== "pipe:1" && a !== "-progress");
    args.splice(args.length - 1, 1, "-f", "h264", "-");
    const r = await runProcess("ffmpeg", args);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(0);
  }, 60000);
});
