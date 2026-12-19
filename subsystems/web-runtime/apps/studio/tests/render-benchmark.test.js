// The render benchmark's fixed slice (RenderBenchmark.js) must always compile: every machine renders the same thing.
import { describe, test, expect, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { benchmarkDocument } from "../src/server/render/RenderBenchmark.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const dirs = [];
afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

describe.skipIf(!hasFfmpeg)("render benchmark slice", () => {
  test("compiles at any length into three scenes with overlays, motion blur, narration and music", async () => {
    for (const seconds of [9, 30]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "studio-bench-test-"));
      dirs.push(dir);
      const registry = createDefaultRegistry();
      const doc = await benchmarkDocument(dir, { registry, seconds, width: 640, height: 360 });
      const state = await doc.state(registry);
      expect(state.errors).toEqual([]);
      const plan = compile(state, registry, { formatId: "wide" });
      expect(plan.duration).toBeCloseTo(seconds, 1);
      expect(plan.scenes.map(s => s.id)).toEqual(["one", "two", "three"]);
      const templates = new Set(plan.layers.filter(l => l.type === "overlay").map(l => l.template));
      for (const t of ["brand-lower-third", "light-sweep", "highlight-mark"]) expect(templates.has(t)).toBe(true);
      expect(plan.layers.some(l => /^caption-/.test(l.clipId))).toBe(true);
      expect(plan.layers.some(l => l.motionBlur)).toBe(true);
      expect(plan.audio.map(a => a.role)).toEqual(expect.arrayContaining(["narration", "music"]));
    }
  }, 120000);
});
