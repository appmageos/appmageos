// A shortcut opens an applet's surface where a click on the applet does: no fixed
// source edge/region, so the overlay resolves it from the panel layout of the current style.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";

test("launcher, Quick Settings, calendar and tasks shortcuts carry no fixed placement", async () => {
  const calls = [];
  const svc = Object.create(DesktopShortcutService.prototype);
  svc.appServer = { getService: async () => ({ openTransientSurface: async (r) => (calls.push(r), { success: true }) }) };
  for (const action of ["launcher", "quick_settings", "notifications", "tasks"]) await svc.execute(action);
  assert.deepEqual(calls.map((c) => c.component), ["launcher", "quick", "calendar", "tasks"]);
  for (const c of calls) {
    assert.equal(c.props.sourceEdge, undefined, c.component);
    assert.equal(c.props.sourceRegion, undefined, c.component);
  }
});
