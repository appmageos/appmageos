import test from "node:test";
import assert from "node:assert/strict";

globalThis.window ??= {};
window.Logger ??= class { warn() {} info() {} debug() {} error() {} };
const { MediaSourceResolver } = await import("../src/client/MediaSourceResolver.js");

// A wrong path played anyway and failed later with a vague player error.
test("a file the server says is missing is reported, not played; an unreachable server still falls back", async () => {
  const missing = new MediaSourceResolver({ rpc: async () => { throw new Error("File not found: /home/u/Videos/nope.mp4"); } });
  await assert.rejects(missing.resolve("/home/u/Videos/nope.mp4"), (e) => e.code === "TARGET_NOT_FOUND" && /nope\.mp4/u.test(e.message));
  const offline = new MediaSourceResolver({ rpc: async () => { throw new Error("socket closed"); } });
  const item = await offline.resolve("/home/u/Videos/clip.mp4");
  assert.equal(item.kind, "video");
});
