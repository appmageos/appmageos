// A fade's opacity reaches ffmpeg as sendcmd commands, which act on the first frame whose time is at or after the
// command's. Sent at each frame's own time rounded to 4 decimals, a frame at 0.0666667 s came before its command at
// 0.0667 and kept the previous value: every crossfade held one frame in three (the showcase rewind's dissolves
// stepped at 10 Hz, 2026-12-11). Commands go half a frame early now, so each frame shows its own value.
import { test, expect } from "bun:test";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";

test("every frame of a crossfade gets its own opacity", () => {
  const lic = { id: "own" };
  const clip = (id, at, extra = {}) => ({ id, asset: `asset:${id}`, at, in: 0.5, out: 2.5, effects: [], ...extra });
  const plan = compile({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "w", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: ["a", "b"].map(id => ({ id, kind: "video", media: `media/${id}.mp4`, facts: { duration: 4, width: 640, height: 360 }, license: lic, stale: false })) },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [clip("a", 0), clip("b", 1.7, { transitionIn: { plugin: "crossfade", params: { duration: 0.3, ease: "linear" } } })] }], captions: { from: "none" }, overrides: {} },
  }, createDefaultRegistry());
  const graph = buildFfmpegArgs(plan, { mediaPath: m => `/m/${m}`, overlayPath: () => "", out: "/x.mp4", streams: "v" }).join(" ");
  const [, cmdText, first] = graph.match(/sendcmd=c='([^']*)',colorchannelmixer@op\d+=aa=([\d.]+)/);
  const cmds = cmdText.split(";").map(c => { const [t, , , v] = c.trim().split(/\s+/); return { t: Number(t), v: Number(v) }; });
  const shown = [];
  for (let k = 0; k < 9; k++) {
    const time = k / 30; // the frame's own time, as ffmpeg has it
    shown.push(cmds.filter(c => c.t <= time).at(-1)?.v ?? Number(first));
  }
  expect(shown.map(v => Math.round(v * 9))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
});
