// 2026-12-10 showcase s09d: "make a video and play it". Media, already open, ignored the finished
// render opened into it (it never listened for app:open-tab), and on launch it put back the last
// played file although that file was gone (a trashed document's render at the same path).
import test from "node:test";
import assert from "node:assert/strict";
import { openRequestFile, keepRestoredTrack } from "../src/client/MediaOpenRequests.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { mediaComponent } from "./helpers/media-component-fixture.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

test("an open request is for Media, and for this window when it names one", () => {
  assert.equal(openRequestFile({ appId: "org.appmage.Media", filePath: "/home/u/v.mp4" }, { windowInstanceId: "w1" }), "/home/u/v.mp4");
  assert.equal(openRequestFile({ appId: "org.appmage.Media", windowInstanceId: "w2", filePath: "/x.mp4" }, { windowInstanceId: "w1" }), null);
  assert.equal(openRequestFile({ appId: "org.appmage.Files", filePath: "/x.mp4" }), null);
  assert.equal(openRequestFile({ appId: "org.appmage.Media" }), null);
});

test("regression: a file opened into the running Media window is played", async () => {
  const app = mediaComponent();
  Object.defineProperty(app, "log", { value: quiet, configurable: true });
  const played = [];
  app.playback = { playTrack: async (file, options) => { played.push([file, options]); } };
  const handlers = {};
  app.listenForOpenRequests({ on: (topic, fn) => { handlers[topic] = fn; } }, "shared-org.appmage.Media");
  await handlers["app:open-tab"]({ appId: "org.appmage.Media", windowInstanceId: "shared-org.appmage.Media", filePath: "/home/u/Videos/Studio/a.amstudio/renders/a.mp4" });
  assert.deepEqual(played, [["/home/u/Videos/Studio/a.amstudio/renders/a.mp4", { resume: false }]]);
});

test("regression: a restored local file that is gone is not shown as the current track", async () => {
  assert.equal(await keepRestoredTrack({ sourceType: "network", sourceUri: "https://r/x" }, async () => false) !== null, true);
  const app = mediaComponent();
  Object.defineProperty(app, "log", { value: quiet, configurable: true });
  const track = { sourceType: "local", sourceUri: "/home/u/Videos/gone.mp4", kind: "video" };
  app.playbackState = new MediaPlaybackState();
  app.playbackState.setTrack(track);
  app.playbackState.setStatus("paused");
  app.appClient = { rpc: async () => { throw new Error("File not found"); } };
  await app._checkRestoredTrack(track);
  assert.equal(app.playbackState.currentTrack, null);
  assert.equal(app.playbackState.status, "idle");
  // One that exists stays.
  app.playbackState.setTrack(track); app.playbackState.setStatus("paused");
  app.appClient = { rpc: async () => ({ sourceType: "local" }) };
  await app._checkRestoredTrack(track);
  assert.equal(app.playbackState.currentTrack, track);
});
