// What does not play is said, the list goes on, and what is not seen is not drawn
// (docs/usage.md, "When something doesn't play", F1 to F6).
import test from "node:test";
import assert from "node:assert/strict";
import { failureKind, failureTitle } from "../src/client/PlaybackFailure.js";
import { AudioMediaBackend } from "../src/client/AudioMediaBackend.js";
import { MediaPlaybackController } from "../src/client/MediaPlaybackController.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { MediaPlaybackBar } from "../src/client/components/shell/MediaPlaybackBar.js";
import { MediaPlaybackNotice } from "../src/client/components/shell/MediaPlaybackNotice.js";

const song = name => ({ title: name, sourceUri: `/Music/${name}.mp3`, streamUrl: `/s/${name}`, kind: "audio", sourceType: "local" });
const DECODE = "gst-stream-error-quark: Der Datenstrom ist defekt. (7)";

/** The real controller with an engine that fails for the names in `broken` ({name: error text}). */
function player({ broken = {}, missing = [] } = {}) {
  globalThis.document ||= { createElement: () => ({ style: {}, addEventListener() {}, pause() {}, load() {} }) };
  const played = [], state = new MediaPlaybackState(), queue = new MediaQueueController(), gates = new Map();
  const nameOf = track => track.title;
  const listeners = {};
  const appClient = {
    socket: { on: (name, fn) => { listeners[name] = fn; }, off() {} },
    rpc: async (method, params) => {
      if (method === "AudioEngineRpc.playTrack") {
        const name = nameOf(params.track);
        await gates.get(name);
        played.push(name);
        if (broken[name]) {
          listeners["media-state-changed"]({ status: "error", track: params.track, position: 0, duration: 0 });
          throw new Error(broken[name]);
        }
        return { success: true, status: "playing", track: params.track, position: 0, duration: 100, playbackRate: 1 };
      }
      if (method === "AudioEngineRpc.resumeTrack") return { success: true, status: "playing" };
      if (method === "AudioEngineRpc.pauseTrack") return { success: true, status: "paused", position: 0, duration: 0 };
      if (method === "MediaRpc.resolveResource" && missing.includes(params.uri)) throw new Error("File not found");
      return null;
    }
  };
  const resolver = { resolve: async item => ({ ...item }), isMissing: async uri => missing.includes(uri) };
  const controller = new MediaPlaybackController({ playbackState: state, queueController: queue, sourceResolver: resolver, appClient });
  return { controller, state, queue, played, gates, listeners };
}

test("a broken title is named and the list goes on", async () => {
  const { controller, state, queue, played } = player({ broken: { b: DECODE } });
  await controller.playQueue([song("b"), song("c")], 0);
  assert.deepEqual([played, state.status, queue.currentIndex], [["b", "c"], "playing", 1]);
  const { kind, title, next } = state.notice;
  assert.deepEqual([kind, title, next], ["unsupported", "b", true], "said while the next one plays");
  await controller.playTrack(song("d"));
  assert.equal(state.notice, null, "what a person starts clears it");
});

test("after three failures in a row the list stops", async () => {
  const { controller, state, played } = player({ broken: { a: DECODE, b: DECODE, c: DECODE } });
  await controller.playQueue(["a", "b", "c", "d"].map(song), 0);
  assert.deepEqual([played, state.status, state.notice.stopped, state.notice.count], [["a", "b", "c"], "error", true, 3]);
});

test("a single broken title, a repeated one and a radio station are not skipped", async () => {
  const station = { name: "Radio", stationuuid: "1", url: "http://r.example/s", title: "Radio", sourceUri: "http://r.example/s", kind: "audio", sourceType: "radio", isLive: true };
  for (const [items, repeat] of [[[song("a")], "all"], [[song("a"), song("b")], "one"], [[station, song("b")], "off"]]) {
    const { controller, state, played } = player({ broken: { a: DECODE, Radio: "gst-resource-error-quark: x (3)" } });
    state.repeatMode = repeat;
    await controller.playQueue(items, 0);
    assert.deepEqual([played.length, state.status, Boolean(state.notice.next)], [1, "error", false], repeat);
  }
});

test("a file that was opened by itself does not move the list, and Try again plays the title that failed", async () => {
  const broken = { x: DECODE, a: DECODE };
  const { controller, state, queue, played } = player({ broken });
  queue.setQueue([song("a"), song("b")], 0);
  await controller.playTrack(song("x"));
  assert.deepEqual([played, state.status, queue.currentIndex], [["x"], "error", 0]);
  await controller.playTrack(queue.getCurrent());
  assert.equal(queue.currentIndex, 1);
  delete broken.a;
  await controller.retryFailed();
  assert.deepEqual([played.at(-1), queue.currentIndex, state.status, state.notice], ["a", 0, "playing", null]);
});

test("what a replaced attempt still reports is not said", async () => {
  const { controller, state, gates, played } = player({ broken: { slow: DECODE } });
  let open; gates.set("slow", new Promise(resolve => { open = resolve; }));
  const slow = controller.playTrack(song("slow"));
  await new Promise(resolve => setTimeout(resolve, 5)); // the engine is loading it
  await controller.playTrack(song("b"));
  open(); await slow;
  assert.deepEqual([played, state.status, state.notice, state.currentTrack.title], [["b", "slow"], "playing", null, "b"]);
});

test("the reason comes from the error's code, never from its translated text", () => {
  const file = "/Music/a%20b.mp3", web = "https://x.example/a.mp3";
  for (const [error, item, kind] of [
    [{ code: "TARGET_NOT_FOUND", message: "x" }, file, "missing"],
    [{ message: "gst-resource-error-quark: Ressource nicht gefunden. (3)" }, file, "missing"],
    [{ message: "gst-resource-error-quark: Ressource nicht gefunden. (3)" }, web, "network"],
    [{ message: DECODE }, web, "unsupported"],
    [{ message: "gst-core-error-quark: plugin (12)" }, file, "unsupported"],
    [{ message: "x", mediaErrorCode: 4 }, file, "unsupported"],
    [{ message: "x", mediaErrorCode: 2 }, web, "network"],
    [{ message: "Media decoder replaced" }, file, "unknown"]
  ]) assert.equal(failureKind(error, item), kind, error.message);
  assert.deepEqual([failureTitle(file), failureTitle({ name: "Radio" })], ["a b.mp3", "Radio"]);
});

test("a file that is gone is called gone, whatever the player said", async () => {
  const { controller, state } = player({ broken: { a: "x" }, missing: ["/Music/a.mp3"] });
  await controller.playTrack(song("a"));
  assert.equal(state.notice.kind, "missing");
});

test("the line says what failed and what happens next, without the player's own text", () => {
  const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  const base = { kind: "unknown", title: "<b>a</b>", count: 1 };
  assert.equal(MediaPlaybackNotice.text({ ...base, next: true }, t), "“<b>a</b>” couldn't be played. Playing the next one.");
  assert.equal(MediaPlaybackNotice.text({ ...base, count: 3, stopped: true }, t), "“<b>a</b>” couldn't be played. 3 titles in a row couldn't be played, so playback stopped.");
});

test("the visualizer moves only while something plays and it is on screen", () => {
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  let asked = 0; const cancelled = [];
  globalThis.requestAnimationFrame = () => { asked += 1; return asked; };
  globalThis.cancelAnimationFrame = id => cancelled.push(id);
  try {
    const canvas = { offsetParent: {}, getContext: () => null };
    const bar = Object.assign(Object.create(MediaPlaybackBar.prototype), { visualizerMode: "spectrum", animFrameId: null, playbackState: { status: "paused" }, element: { querySelector: () => canvas } });
    bar._syncVisualizer();
    assert.equal(asked, 0, "paused");
    bar.playbackState.status = "playing"; bar._syncVisualizer(); bar._syncVisualizer();
    assert.equal(asked, 1, "one loop");
    for (const stop of [() => { bar.playbackState.status = "paused"; }, () => { bar.visualizerMode = "off"; }, () => { canvas.offsetParent = null; }]) {
      Object.assign(bar, { visualizerMode: "spectrum" }); bar.playbackState.status = "playing"; canvas.offsetParent = {};
      bar._syncVisualizer(); stop(); bar._syncVisualizer();
      assert.equal(bar.animFrameId, null);
    }
    assert.equal(cancelled.length, 3);
  } finally { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved; }
});

test("Ctrl+Q closes the window, as the menu says", () => {
  let closed = 0;
  const keys = new MediaShortcutManager({ execute: async () => {} }, null, { closeWindow: () => { closed += 1; } });
  const press = more => { const event = { code: "KeyQ", ctrlKey: true, target: { tagName: "DIV" }, preventDefault() { this.defaultPrevented = true; }, ...more }; keys._onKeyDown(event); return Boolean(event.defaultPrevented); };
  assert.deepEqual([press({}), closed], [true, 1]);
  assert.deepEqual([press({ altKey: true }), press({ metaKey: true }), closed], [false, false, 1]);
});
