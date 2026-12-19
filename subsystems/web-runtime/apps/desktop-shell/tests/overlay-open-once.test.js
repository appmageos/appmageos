// The server sends a transient-surface open to the overlay host and also broadcasts it
// (the panel marks its open control), so the host gets each request twice. It is shown once.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

test("one open request delivered twice activates its surface once; a new request still opens", async () => {
  const overlay = new OsSystemOverlay({});
  const shown = [];
  overlay._showTransientSurface = async (request) => { shown.push(`${request.requestId}:${request.generation}`); };
  const launcher = { requestId: "r1", generation: 1, component: "launcher", openedAt: Date.now() };
  await overlay.showTransientSurface(launcher);
  await overlay.showTransientSurface({ ...launcher });
  assert.deepEqual(shown, ["r1:1"]);
  await overlay.showTransientSurface({ ...launcher, requestId: "r2" });
  await overlay.showTransientSurface({ ...launcher, generation: 2 });
  assert.deepEqual(shown, ["r1:1", "r2:1", "r1:2"]);
});
