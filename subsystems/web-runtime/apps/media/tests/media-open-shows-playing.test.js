// 2026-12-10 default, s04b: "play some focus music" started a radio stream, and Media opened on the Video Library
// (the view it was left on). Opening something to play shows the section it belongs to: a station in Internet
// Radio, a song in the Music Library, a video in the Video Library.
import test from "node:test";
import assert from "node:assert/strict";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { viewForTrack } from "../src/client/MediaOpenRequests.js";
import { mediaContract } from "./helpers/media-component-fixture.js";

function media(resolved) {
  const state = new MediaPlaybackState();
  const queue = new MediaQueueController();
  const workspaceState = new MediaWorkspaceState();
  const playback = { state, queue, activeBackend: { currentTime: 0 },
    playTrack: async (source) => { state.setTrack({ ...resolved, sourceUri: source }); state.setStatus("playing"); },
    pause: () => state.setStatus("paused") };
  const workspace = new MediaWorkspaceController({ workspaceState, playbackController: playback });
  workspace.navigateToTab("video"); // where it was left
  return { contract: mediaContract({ playbackController: playback, workspaceController: workspace, workspaceState }), workspaceState };
}

test("the section for what plays", () => {
  assert.equal(viewForTrack({ sourceType: "radio", kind: "audio", isLive: true }), "radio");
  assert.equal(viewForTrack({ kind: "audio", isLive: true }), "radio");
  assert.equal(viewForTrack({ sourceType: "network", kind: "audio", isLive: false }), "radio", "a station opened by its stream URL");
  assert.equal(viewForTrack({ sourceType: "network", kind: "video" }), "video");
  assert.equal(viewForTrack({ sourceType: "local", kind: "audio" }), "music");
  assert.equal(viewForTrack({ sourceType: "local", kind: "video" }), "video");
  assert.equal(viewForTrack(null), null);
});

test("opening a radio stream shows Internet Radio, not the Video Library it was left on", async () => {
  // As MediaRpc.resolveResource answers a station's stream URL (what "media play focus" opens).
  const { contract, workspaceState } = media({ sourceType: "network", kind: "audio", isLive: false, title: "focus" });
  assert.equal(workspaceState.activeTab, "video");
  await contract.execute("playback.open", "https://stream.example/focus");
  assert.equal(workspaceState.activeTab, "radio");
});

test("opening a song shows the Music Library; a video stays in the Video Library", async () => {
  let m = media({ sourceType: "local", kind: "audio", title: "Song" });
  await m.contract.execute("playback.open", "/home/u/Music/song.mp3");
  assert.equal(m.workspaceState.activeTab, "music");
  m = media({ sourceType: "local", kind: "video", title: "Clip" });
  await m.contract.execute("playback.open", "/home/u/Videos/clip.mp4");
  assert.equal(m.workspaceState.activeTab, "video");
});
