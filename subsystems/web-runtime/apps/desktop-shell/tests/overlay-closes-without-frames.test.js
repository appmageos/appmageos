// The overlay's page can be covered while a menu closes. It then gets no animation frame, and the next menu must open all the same.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

test("closing ends without a drawn frame, so the overlay can open again", async () => {
  const before = globalThis.requestAnimationFrame;
  globalThis.window ||= {};
  globalThis.requestAnimationFrame = () => 0;
  try {
    const view = Object.assign(Object.create(OsSystemOverlay.prototype), {
      activeOverlay: "context_menu", activeTransient: null, log: { info() {}, debug() {}, warn() {} }, rpc: async () => {},
      makeRoomForSurface() {}, followActiveOutput() {}
    });
    const ended = await Promise.race([view.closeActiveSurface().then(() => "closed"), new Promise((resolve) => setTimeout(resolve, 3000, "still closing"))]);
    assert.equal(ended, "closed");
    assert.equal(view._closing, false);
  } finally { globalThis.requestAnimationFrame = before; }
});

test("the desktop's surfaces never wait for a frame without a limit", async () => {
  for (const file of ["../src/client/components/overlays/OsSystemOverlay.js", "../src/client/components/desktop/OsDesktopCanvas.js", "../../agent/src/client/components/AssistantVoiceOverlay.js"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /new Promise\([^\n]*requestAnimationFrame/u, `${file}: use painted`);
  }
});
