// The Assistant's voice overlay is hosted by the desktop's system overlay (mini-mode-and-one-assistant-
// surface.md §2): it opens from a server event in the page that is already running (no window), it
// lives beside menus instead of being hidden by them, and its keyboard and input rectangle come back
// after a menu closes.
import test from "node:test";
import assert from "node:assert/strict";
import { OsWindowManager } from "@appmage/app-sdk/hosting";
import { OsSystemOverlay, AMBIENT_CONTAINERS, VOICE_OVERLAY_EVENT } from "../src/client/components/overlays/OsSystemOverlay.js";

function withNative(run) {
  const calls = [];
  const original = OsWindowManager.configureWindow;
  OsWindowManager.configureWindow = (id, props) => calls.push([id, props]);
  return Promise.resolve(run(calls)).finally(() => { OsWindowManager.configureWindow = original; });
}

test("the voice overlay is ambient: opening or closing a menu never hides it", () => {
  assert.ok(AMBIENT_CONTAINERS.includes("assistant_voice"));
  for (const k of ["calls", "window_preview", "capture_card"]) assert.ok(AMBIENT_CONTAINERS.includes(k), k);
  assert.equal(VOICE_OVERLAY_EVENT, "assistant:voice-overlay");
});

test("a voice request mounts the Assistant's overlay part on first use and hands it the request", async () => {
  const overlay = new OsSystemOverlay({});
  overlay.instances = {};
  const requests = [];
  let created = 0;
  overlay.createOverlayComponent = async (key) => {
    created++;
    assert.equal(key, "assistant_voice");
    overlay.instances[key] = { handleRequest: async (r) => { requests.push(r); return { view: r.view }; } };
    return overlay.instances[key];
  };
  assert.deepEqual(await overlay.showAssistantVoice({ action: "open", view: "orb" }), { view: "orb" });
  await overlay.showAssistantVoice({ action: "close" });
  assert.equal(created, 1, "mounted once");
  assert.deepEqual(requests.map((r) => r.action), ["open", "close"]);
});

test("the voice panel's type box gets the keyboard only while no menu owns it", () => withNative(async (calls) => {
  const overlay = new OsSystemOverlay({});
  overlay.activeOverlay = null;
  overlay.setAmbientKeyboard("exclusive");
  assert.deepEqual(calls.at(-1), ["system_overlay", { keyboardMode: "exclusive" }]);
  overlay.setAmbientKeyboard("none");
  assert.deepEqual(calls.at(-1), ["system_overlay", { keyboardMode: "none" }]);
  overlay.activeOverlay = "launcher";
  const before = calls.length;
  overlay.setAmbientKeyboard("exclusive");
  assert.equal(calls.length, before, "the open menu keeps the keyboard");
  assert.equal(overlay._ambientKeyboard, "exclusive", "remembered for when the menu closes");
  overlay.setAmbientKeyboard("anything");
  assert.equal(overlay._ambientKeyboard, "none", "only exclusive or none");
}));

test("the Assistant's part is created with its own input rectangle and keyboard hooks", async () => {
  const source = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8"));
  assert.match(source, /assistant_voice: \{ type: "AssistantVoiceOverlay"/);
  assert.match(source, /registerOverlayRegion\("assistant-voice", rect\) : releaseOverlayRegion\("assistant-voice"\)/);
  assert.match(source, /setKeyboard: mode => this\.setAmbientKeyboard\(mode\)/);
  // After a menu closes: every registered rectangle back, and the type box's keyboard.
  assert.match(source, /reassertAvatarRegion\(\);\s*\n\s*if \(this\._ambientKeyboard === "exclusive" && !this\.activeOverlay\)/);
});

test("a language change keeps every overlay part drawing into the element on screen", () => {
  // Live 2026-12-09: after a language switch the voice panel "opened" in 30 ms but nothing showed,
  // because the cascade called render() again on parts without a language hook, which built a second
  // element that was never attached, and the part then drew into that one.
  const overlay = new OsSystemOverlay({});
  const translated = [];
  overlay.appClient = { tx: { applyTranslations: (el) => translated.push(el) } };
  const shown = { id: "on-screen" };
  const part = { view: "panel", element: shown, render() { this.element = { id: "detached" }; this.view = "hidden"; return this.element; } };
  const hooked = { calls: 0, onLanguageChanged() { this.calls++; } };
  overlay.instances = { plain: part, hooked };
  overlay.onLanguageChanged("es", "ltr");
  assert.equal(part.element, shown, "the part still owns the element that is on screen");
  assert.equal(part.view, "panel", "its state is kept");
  assert.deepEqual(translated, [shown], "its text is translated in place");
  assert.equal(hooked.calls, 1, "a part with its own hook uses it");
});

test("the panel orb's presses reach the Assistant's part over the localStorage bus and through the server, each press once (by id) and the bus only while fresh", async () => {
  const source = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8"));
  assert.match(source, /onIsland\(ISLAND_REQUEST_KEY, request => \{/);
  assert.match(source, /if \(!request\?\.id \|\| !\(Date\.now\(\) - \(request\.at \|\| 0\) < 5000\)\) return;/);
  assert.match(source, /requestId: request\.id, anchor: request\.anchor \|\| null/, "the bus press carries its id and the orb's place");
  assert.match(source, /if \(this\._seenVoiceRequests\.includes\(id\)\) return;/, "the server's copy of a press the bus delivered is ignored (and the other way round)");
  assert.match(source, /\["open", "close", "cancel", "toggle"\]\.includes\(request\.action\)/);
  assert.match(source, /this\._offIslandRequest\?\.\(\);\s*\n\s*this\._offIslandRequest = null;/, "released when the overlay is disposed");
});
