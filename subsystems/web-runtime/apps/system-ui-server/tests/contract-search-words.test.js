// Contract search matches words, not one substring: everyday requests ("record my voice",
// "record screen") must find the contracts that do them. Shared by os-cfg and os_discover.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rankContracts, stem } from "../src/core/contract-search.js";

const entries = [
  { kind: "rpc", id: "SystemRpc.startScreencast", description: "Start an owned screen recording." },
  { kind: "rpc", id: "StudioRpc.captureStart", description: "Record a take: the screen, a window or the webcam (camera), with microphone or desktop sound." },
  { kind: "rpc", id: "MediaRpc.recordPlay", description: "Count a play of a song." },
  { kind: "rpc", id: "WallpaperRpc.changeDesktopWallpaper", description: "Rotate the desktop wallpaper manually." },
];
const ids = (q) => rankContracts(entries, q, 3).map((e) => e.id);

test("stems join word forms", () => {
  assert.equal(stem("recording"), "record");
  assert.equal(stem("recorder"), "record");
  assert.equal(stem("screens"), "screen");
});

test("everyday requests find the right contract first", () => {
  assert.equal(ids("record screen")[0], "SystemRpc.startScreencast");
  assert.equal(ids("record my voice")[0], "StudioRpc.captureStart");
  assert.equal(ids("webcam recording")[0], "StudioRpc.captureStart");
  assert.equal(ids("change my wallpaper")[0], "WallpaperRpc.changeDesktopWallpaper");
  assert.ok(ids("screen recording").includes("SystemRpc.startScreencast"));
});

test("an exact identifier still finds itself", () => {
  assert.equal(ids("WallpaperRpc")[0], "WallpaperRpc.changeDesktopWallpaper");
  assert.deepEqual(ids("zzz nothing"), []);
});
