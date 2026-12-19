import test from "node:test";
import assert from "node:assert/strict";

import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

function serviceFixture() {
  const emitted = [];
  const target = { emit: (name, payload) => emitted.push({ to: "host", name, payload }) };
  const service = Object.create(DesktopWindowService.prototype);
  service.transientGeneration = 0;
  service.activeTransientByLane = new Map();
  service.transientTarget = () => target;
  service.resolveTransientAnchor = async () => ({ x: 0, y: 0, width: 0, height: 0 });
  service.appServer = { io: { emit: (name, payload) => emitted.push({ to: "all", name, payload }) } };
  return { service, emitted };
}

test("only a panel applet's owner reaches the transient record every client sees (the panel's menu bar arms on it)", async () => {
  const { service, emitted } = serviceFixture();
  await service.openTransientSurface({ component: "calendar", requestId: "cal", owner: { kind: "panel-applet", panelId: "top", appletId: "clock", extra: "dropped" } });
  const open = emitted.find(e => e.to === "all" && e.name === "transient-surface-open").payload;
  assert.deepEqual(open.owner, { kind: "panel-applet", panelId: "top", appletId: "clock" });
  await service.openTransientSurface({ component: "context_menu", requestId: "ctx", owner: { kind: "desktop", panelId: "top", appletId: "x" } });
  const ctx = emitted.filter(e => e.to === "all" && e.name === "transient-surface-open").at(-1).payload;
  assert.equal(ctx.owner, null, "no other kind of owner can arm it");
});

test("the overlay host's menu geometry is kept on the active record and sent to every client; stale reports are refused", async () => {
  const { service, emitted } = serviceFixture();
  const opened = await service.openTransientSurface({ component: "quick", requestId: "q", owner: { kind: "panel-applet", panelId: "top", appletId: "quicksettings" } });
  const rect = { x: 1500, y: 48, width: 400, height: 500 }, screen = { width: 1920, height: 1080 };
  assert.deepEqual(await service.noteTransientGeometry({ requestId: "q", generation: opened.generation + 1, rect, screen }), { success: false, stale: true });
  assert.deepEqual(await service.noteTransientGeometry({ requestId: "q", generation: opened.generation, rect, screen }), { success: true });
  assert.deepEqual(service.activeTransientByLane.get("interactive").geometry, { rect, screen });
  const sent = emitted.find(e => e.name === "transient-surface-geometry");
  assert.deepEqual(sent, { to: "all", name: "transient-surface-geometry", payload: { requestId: "q", generation: opened.generation, rect, screen } });
  await service.closeTransientSurface({ requestId: "q", generation: opened.generation });
  assert.deepEqual(await service.noteTransientGeometry({ requestId: "q", generation: opened.generation, rect, screen }), { success: false, stale: true });
});
