// ffmpeg 9 refuses an operator chain about 100 operands long ("Invalid argument" while setting up the filter graph);
// the showcase's music bed reached 101 duck and swell terms and every whole-film audio mix failed (2026-12-11). Long
// volume, select and enable expressions are joined as balanced trees (render/ExpressionTree.js), so no chain is long.
import { test, expect } from "bun:test";
import { joinBalanced } from "../src/server/render/ExpressionTree.js";
import { bedFilters } from "../src/server/render/AudioDesign.js";
import { levelFilters } from "../src/server/render/DialogueLevel.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

/** The most operands any one parenthesised group (or function argument) chains with + - * /. */
function longestChain(expr) {
  const stack = [1];
  let longest = 1;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === "(") stack.push(1);
    else if (c === ")") stack.pop();
    else if (c === ",") stack[stack.length - 1] = 1;
    else if ("+-*/".includes(c) && i > 0 && !"(,".includes(expr[i - 1])) {
      stack[stack.length - 1] += 1;
      longest = Math.max(longest, stack[stack.length - 1]);
    }
  }
  return longest;
}

const swell = k => ({ kind: "swell", db: 4, s: 10 * k + 1, e: 10 * k + 3, a: 1, r: 1.6 });
const duck = k => ({ kind: "duck", db: -12, s: 10 * k + 5, e: 10 * k + 7, a: 0.35, r: 0.9 });

test("joinBalanced keeps the value of the flat join, for sums and products of any length", () => {
  for (const n of [0, 1, 2, 7, 8, 9, 100, 101, 1000]) {
    const parts = Array.from({ length: n }, (_, k) => String(k + 1));
    expect(n ? Function(`return ${joinBalanced(parts)}`)() : 0).toBe(n * (n + 1) / 2);
    const ones = Array.from({ length: n }, (_, k) => (k % 2 ? "1" : "(2/2)"));
    if (n) expect(Function(`return ${joinBalanced(ones, "*")}`)()).toBe(1);
  }
  expect(joinBalanced([])).toBe("");
  expect(joinBalanced(["a", "b"])).toBe("a+b");
});

test("a bed with 150 duck and swell terms has no operator chain ffmpeg 9 refuses", () => {
  const terms = [{ kind: "level", db: -5.4 }, ...Array.from({ length: 75 }, (_, k) => [swell(k), duck(k)]).flat()];
  const volume = bedFilters({ terms, duration: 800, params: {} }).find(f => f.startsWith("volume="));
  expect(volume).toBeDefined();
  expect(volume.match(/if\(between/g).length).toBe(150);
  expect(longestChain(volume)).toBeLessThanOrEqual(16);
});

test("a dialogue level with 120 parts has no long chain either", () => {
  const terms = Array.from({ length: 120 }, (_, k) => ({ kind: "dialogue", db: k % 2 ? 1.5 : -1.5, s: k * 2, e: k * 2 + 1, a: 0.05, r: 0.05 }));
  const [, volume] = levelFilters(terms);
  expect(longestChain(volume)).toBeLessThanOrEqual(16);
});

test("a layer turned off over 120 spans gets a short-chained enable expression", () => {
  const lic = { id: "own" };
  const plan = compile({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [{ id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 300 }, license: lic, stale: false }] },
    structure: { scenes: [] },
    presentation: {
      tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "a", asset: "asset:v", at: 0, in: 0, out: 300, effects: [] }] }],
      captions: { from: "none" }, overrides: {},
      regions: [{ id: "gap", kind: "video", from: { at: 1 }, to: { at: 2 }, off: true }],
    },
  }, createDefaultRegistry());
  const layer = plan.layers.find(l => l.clipId === "a");
  expect(layer.off).toEqual([[1, 2]]);
  layer.off = Array.from({ length: 120 }, (_, k) => [k * 2 + 0.5, k * 2 + 1]);
  const args = buildFfmpegArgs(plan, { mediaPath: m => `/m/${m}`, overlayPath: l => `/o/${l.clipId}.mov`, out: "/x.mp4" });
  const enable = args.join(" ").match(/overlay=[^;]*enable='([^']*)'/)[1];
  expect(enable.match(/gte\(/g).length).toBe(120);
  expect(longestChain(enable)).toBeLessThanOrEqual(16);
});
