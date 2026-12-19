// App-owned parts hosted in the system overlay (Quick Look, the capture card, the browser
// panel) are mounted, hidden, once the desktop is idle, so their commands work before anyone opens
// them by hand ("quick look notes.txt" failed with SURFACE_NOT_READY on a fresh desktop).
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

test("idle mount creates the deferred app-owned parts, and only those, once", async () => {
  const overlay = new OsSystemOverlay({});
  assert.equal(typeof overlay.mountHostedComponents, "function", "the overlay mounts hosted parts when idle");
  overlay.instances = { launcher: {} };
  overlay._componentSpecs = {
    launcher: { type: "OsAppLauncher" },
    quick_look: { type: "QuickLook" },
    capture_card: { type: "CaptureCard" },
  };
  const created = [];
  overlay.createOverlayComponent = async (key) => { created.push(key); overlay.instances[key] = {}; return overlay.instances[key]; };
  const mounted = await overlay.mountHostedComponents();
  assert.ok(mounted.includes("quick_look"), `Quick Look mounted: ${JSON.stringify(mounted)}`);
  assert.ok(!created.includes("launcher"), "a part already mounted is left alone");
  assert.deepEqual(await overlay.mountHostedComponents(), [], "a second pass mounts nothing");
});
