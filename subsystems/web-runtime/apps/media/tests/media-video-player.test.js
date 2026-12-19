// Media's video player: real fullscreen through the HTML Fullscreen API, auto-hiding overlay
// controls (and pointer), and one set of controls while a video is shown (no footer bar).
import test from "node:test";
import assert from "node:assert/strict";
import { mediaComponent } from "./helpers/media-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { MediaVideoFullscreen } from "../src/client/MediaVideoFullscreen.js";
import { MediaVideoControlsAutoHide } from "../src/client/MediaVideoControlsAutoHide.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaWorkspaceView } from "../src/client/components/shell/MediaWorkspaceView.js";
import { VideoLibraryView } from "../src/client/components/video/VideoLibraryView.js";
import { OsMediaApp } from "../src/client/components/OsMediaApp.js";

class FakeElement extends EventTarget {
  constructor(name = "el", children = []) {
    super();
    this.name = name;
    this.children = children;
    const set = new Set();
    this.classList = { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c),
      toggle: (c, force = !set.has(c)) => { if (force) set.add(c); else set.delete(c); return force; } };
  }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  querySelectorAll() { return this.children; }
}

/** A document whose fullscreen behaves like WebKit's: the element is set, then fullscreenchange. */
function fakeDocument() {
  const doc = new EventTarget();
  doc.fullscreenElement = null;
  doc.calls = [];
  doc.exitFullscreen = async () => { doc.calls.push("exitFullscreen"); doc.fullscreenElement = null; doc.dispatchEvent(new Event("fullscreenchange")); };
  doc.makeTarget = () => {
    const target = new FakeElement("player");
    target.requestFullscreen = async () => { doc.calls.push("requestFullscreen"); doc.fullscreenElement = target; doc.dispatchEvent(new Event("fullscreenchange")); };
    return target;
  };
  return doc;
}

function fakeTimers() {
  const timers = { now: 0, pending: new Map(), next: 1 };
  timers.setTimeout = (fn, ms) => { const id = timers.next++; timers.pending.set(id, { fn, at: timers.now + ms }); return id; };
  timers.clearTimeout = id => timers.pending.delete(id);
  timers.advance = ms => {
    timers.now += ms;
    for (const [id, entry] of [...timers.pending]) if (entry.at <= timers.now) { timers.pending.delete(id); entry.fn(); }
  };
  return timers;
}

function mediaWithContract() {
  const app = mediaComponent();
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map(); controller.controls = new Map();
  controller.semanticState = () => ({ controllerInstanceId: "fixture", generation: 1, readinessPhase: "ready" });
  app.uiController = controller;
  app.workspaceState = new MediaWorkspaceState();
  app.workspace = { navigateToTab: tab => app.workspaceState.setTab(tab) };
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}

test("workspace.fullscreen.set requests real fullscreen on the player and exits it; verify reads the document", async () => {
  const app = mediaWithContract();
  const doc = fakeDocument();
  const player = doc.makeTarget();
  app.videoFullscreen = new MediaVideoFullscreen({ workspaceState: app.workspaceState, getTarget: () => player, doc });
  app.playbackState.currentTrack = { kind: "video", title: "clip" };
  app.videoPlayerShown = () => true;

  const entered = await app.applicationContract.execute("workspace.fullscreen.set", true);
  assert.deepEqual(doc.calls, ["requestFullscreen"], "the player element asks for fullscreen");
  assert.equal(doc.fullscreenElement, player);
  assert.equal(app.workspaceState.isVideoFullscreen, true);
  assert.equal(entered.verification.passed, true);
  assert.equal(entered.verification.evidence.evidence.fullscreen, true, "evidence comes from document.fullscreenElement");

  const left = await app.applicationContract.execute("workspace.fullscreen.set", false);
  assert.deepEqual(doc.calls, ["requestFullscreen", "exitFullscreen"]);
  assert.equal(app.workspaceState.isVideoFullscreen, false);
  assert.equal(left.verification.passed, true);
  app.videoFullscreen.destroy();
  app.destroy();
});

test("workspace.fullscreen.set is unavailable unless the video player is on screen, and fails verification when fullscreen is refused", async () => {
  const app = mediaWithContract();
  const doc = fakeDocument();
  const player = new FakeElement("player");
  player.requestFullscreen = async () => { doc.calls.push("requestFullscreen"); }; // refused silently: nothing changes
  app.videoFullscreen = new MediaVideoFullscreen({ workspaceState: app.workspaceState, getTarget: () => player, doc });
  await assert.rejects(app.applicationContract.execute("workspace.fullscreen.set", true), e => e.code === "CONTROL_NOT_ACTIONABLE", "music: no video to show");
  app.playbackState.currentTrack = { kind: "video", title: "clip" };
  await assert.rejects(app.applicationContract.execute("workspace.fullscreen.set", true), e => e.code === "CONTROL_NOT_ACTIONABLE", "a video is playing but a list is on screen: no fullscreen");
  assert.deepEqual(doc.calls, [], "nothing asked for fullscreen");
  app.videoPlayerShown = () => true;
  await assert.rejects(app.applicationContract.execute("workspace.fullscreen.set", true), e => e.code === "VERIFICATION_FAILED", "a state flag alone is never reported as fullscreen");
  assert.equal(app.workspaceState.isVideoFullscreen, false);
  app.videoFullscreen.destroy();
  app.destroy();
});

test("a fullscreen request WebKit refuses for lack of user activation reports USER_ACTIVATION_REQUIRED", async () => {
  const doc = fakeDocument();
  const state = new MediaWorkspaceState();
  const player = new FakeElement("player");
  player.requestFullscreen = async () => { throw new TypeError("Cannot request fullscreen without transient activation."); };
  const fullscreen = new MediaVideoFullscreen({ workspaceState: state, getTarget: () => player, doc });
  await assert.rejects(fullscreen.set(true), e => e.code === "USER_ACTIVATION_REQUIRED");
  assert.equal(state.isVideoFullscreen, false);
  fullscreen.destroy();
});

test("fullscreenchange from outside (Escape, the compositor) keeps isVideoFullscreen in sync", () => {
  const doc = fakeDocument();
  const state = new MediaWorkspaceState();
  const fullscreen = new MediaVideoFullscreen({ workspaceState: state, getTarget: () => null, doc });
  doc.fullscreenElement = new FakeElement();
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(state.isVideoFullscreen, true);
  doc.fullscreenElement = null; // Escape: WebKit leaves fullscreen by itself
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(state.isVideoFullscreen, false);
  fullscreen.destroy();
  doc.fullscreenElement = new FakeElement();
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(state.isVideoFullscreen, false, "no listener after destroy");
});

function autoHideFixture(status = "playing") {
  const top = new FakeElement("top");
  const bottom = new FakeElement("bottom");
  const button = new FakeElement("button");
  bottom.children.push(button);
  const overlay = new FakeElement("overlay", [top, bottom]);
  const player = new FakeElement("player", [overlay]);
  const playback = { status };
  const timers = fakeTimers();
  const hide = new MediaVideoControlsAutoHide({ player, overlay, isPlaying: () => playback.status === "playing", timers });
  const shown = () => overlay.classList.contains("visible") && !player.classList.contains("media-controls-hidden");
  return { top, bottom, button, overlay, player, playback, timers, hide, shown };
}

test("controls and pointer hide after 2.5 s of no activity while playing, and come back on movement", () => {
  const f = autoHideFixture("playing");
  assert.equal(MediaVideoControlsAutoHide.DELAY_MS, 2500);
  assert.ok(f.shown(), "shown at first");
  f.timers.advance(2400);
  assert.ok(f.shown());
  f.timers.advance(200);
  assert.ok(!f.shown(), "hidden after 2.5 s");
  assert.ok(f.player.classList.contains("media-controls-hidden"), "cursor: none class on the player");
  f.player.dispatchEvent(new Event("pointermove"));
  assert.ok(f.shown(), "pointer movement shows them");
  f.timers.advance(2000);
  f.player.dispatchEvent(new Event("touchstart"));
  f.timers.advance(2000);
  assert.ok(f.shown(), "activity restarts the countdown");
  f.timers.advance(600);
  assert.ok(!f.shown());
  f.player.dispatchEvent(new Event("keydown"));
  assert.ok(f.shown(), "a key press shows them");
  f.hide.destroy();
});

test("controls stay while paused, while the pointer is over them and while a control has focus", () => {
  const f = autoHideFixture("paused");
  f.timers.advance(10_000);
  assert.ok(f.shown(), "paused: always shown");
  f.playback.status = "playing";
  f.hide.update();
  f.timers.advance(2600);
  assert.ok(!f.shown(), "playing: hides");
  f.playback.status = "paused";
  f.hide.update();
  assert.ok(f.shown(), "pausing shows them at once");

  f.playback.status = "playing";
  f.hide.update();
  f.bottom.dispatchEvent(Object.assign(new Event("pointerenter"), { pointerType: "mouse" }));
  f.timers.advance(10_000);
  assert.ok(f.shown(), "pointer over the controls keeps them");
  f.bottom.dispatchEvent(new Event("pointerleave"));
  f.timers.advance(2600);
  assert.ok(!f.shown(), "leaving the controls restarts the countdown");

  f.overlay.dispatchEvent(new Event("focusin"));
  assert.ok(f.shown(), "keyboard focus reveals them");
  f.timers.advance(10_000);
  assert.ok(f.shown(), "and keeps them while focused");
  f.overlay.dispatchEvent(Object.assign(new Event("focusout"), { relatedTarget: f.button }));
  f.timers.advance(10_000);
  assert.ok(f.shown(), "focus moving between controls keeps them");
  f.overlay.dispatchEvent(Object.assign(new Event("focusout"), { relatedTarget: null }));
  f.timers.advance(2600);
  assert.ok(!f.shown(), "focus leaving the controls lets them hide");
  f.hide.destroy();
});

test("F toggles and Escape leaves video fullscreen through the one command", () => {
  const calls = [];
  let active = false;
  const shortcuts = new MediaShortcutManager({ execute: async (id, input) => { calls.push([id, input]); } }, null,
    { isVideoFullscreen: () => active, canFullscreen: () => true });
  const key = (code, target = { tagName: "DIV" }) => shortcuts._onKeyDown({ code, target, preventDefault() {}, defaultPrevented: false });
  key("KeyF");
  active = true;
  key("KeyF");
  key("Escape", { tagName: "INPUT" });
  active = false;
  key("Escape");
  assert.deepEqual(calls, [["workspace.fullscreen.set", true], ["workspace.fullscreen.set", false], ["workspace.fullscreen.set", false]],
    "Escape works even from the seek slider; Escape outside fullscreen does nothing");
});

test("one set of controls: the footer playback bar is hidden while the video player is shown", () => {
  const element = new FakeElement("root");
  let shown = false;
  const view = Object.assign(Object.create(MediaWorkspaceView.prototype), { element, contentHost: { currentViewInstance: { isPlayerShown: () => shown } } });
  assert.equal(view._syncVideoChrome(), false);
  assert.ok(!element.classList.contains("media-video-shown"), "music/radio: footer bar shown");
  shown = true;
  assert.equal(view._syncVideoChrome(), true);
  assert.ok(element.classList.contains("media-video-shown"), "video: footer bar hidden");
  view.contentHost.currentViewInstance = { /* another view, e.g. Music */ };
  view._syncVideoChrome();
  assert.ok(!element.classList.contains("media-video-shown"), "leaving the video view brings it back");
  assert.match(OsMediaApp.styles, /\.media-workspace-root\.media-video-shown \.media-footer-container \{ display: none !important; \}/u);
  assert.match(OsMediaApp.styles, /\.media-video-player-wrapper\.media-controls-hidden[^{]*\{ cursor: none !important; \}/u);
});

test("the video view announces when its player shows or closes", () => {
  const root = new FakeElement("view");
  const wrapper = new FakeElement("wrapper");
  const catalog = new FakeElement("catalog");
  root.querySelector = selector => (selector.includes("wrapper") ? wrapper : selector.includes("catalog") ? catalog : null);
  const events = [];
  root.addEventListener("media-video-shown-change", e => events.push(e.detail.shown));
  const view = Object.assign(Object.create(VideoLibraryView.prototype), { element: root });
  view._setPlayerShown(true);
  view._setPlayerShown(true);
  assert.equal(view.isPlayerShown(), true);
  assert.ok(wrapper.classList.contains("active") && catalog.classList.contains("hidden"));
  view._setPlayerShown(false);
  assert.deepEqual(events, [true, false], "one event per change");
  assert.ok(!wrapper.classList.contains("active") && !catalog.classList.contains("hidden"));
});
