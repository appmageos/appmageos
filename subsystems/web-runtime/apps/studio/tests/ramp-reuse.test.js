// 2026-12-11, `just showcase edit`: a label edit put a take clip back on its recording and the ramp was encoded again
// (40-50 s). The same ramps of the same recording are encoded once; a changed source or ramp encodes anew.
import { test, expect } from "bun:test";
import StudioService from "../src/server/services/StudioService.js";
import { reusableRamp } from "../src/server/services/StudioPresentation.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const source = { id: "take", kind: "video", media: "media/sha256-aaa.mp4", sha256: "aaa", facts: { duration: 20, fps: 30 } };
const inputs = { ramps: [{ from: 2, to: 10, rate: 4, ease: 0.6 }], audio: "mute" };
const ramped = (extra = {}) => ({
  id: "take-ramp-c", kind: "video", media: "media/sha256-bbb.mp4", sha256: "bbb",
  facts: { duration: 14, speedRamps: { source: "take", sourceSha256: "aaa", audio: "mute", ranges: [{ from: 2, to: 4, rate: 4 }] } },
  derivation: { generator: "studio.speed-ramp", inputs, dependsOn: ["take"] }, ...extra,
});

test("the same ramps of the same recording are reused; another recording, ramp or a stale copy is not", () => {
  expect(reusableRamp(ramped(), source, inputs)).toBeTruthy();
  expect(reusableRamp(ramped(), { ...source, sha256: "ccc" }, inputs)).toBeNull();
  expect(reusableRamp(ramped(), source, { ...inputs, audio: "duck" })).toBeNull();
  expect(reusableRamp(ramped({ stale: true }), source, inputs)).toBeNull();
  expect(reusableRamp(undefined, source, inputs)).toBeNull();
});

test("regression: speedRamp on an unchanged recording switches the clip without encoding", async () => {
  const state = { document: { fps: 30 }, assets: { assets: [source, ramped()] }, presentation: { tracks: [] } };
  const service = Object.create(StudioService.prototype);
  Object.defineProperty(service, "log", { value: quiet, configurable: true });
  let encodes = 0;
  service.renderer = { runFfmpeg: async () => { encodes++; throw new Error("encoded"); } };
  service.open = async () => ({ state: async () => state, resolveMedia: m => `/doc/${m}` });
  service.mapError = e => e;
  const r = await (await import("../src/server/services/StudioPresentation.js")).speedRamp(service, Error, { project: "p", asset: "take", id: "take-ramp-c", ramps: [{ from: 2, to: 10, rate: 4 }], audio: "mute" });
  expect(encodes).toBe(0);
  expect(r.reused).toBe(true);
  expect(r.asset).toBe("take-ramp-c");
});
