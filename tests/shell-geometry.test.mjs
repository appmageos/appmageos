import assert from "node:assert/strict";
import test from "node:test";
import { getEffectiveDockSettings, getEffectivePanel } from "../subsystems/web-runtime/apps/system-ui-server/src/client/core/Presets.js";
import { placeEdgeMenu } from "../subsystems/web-runtime/apps/system-ui-server/src/client/core/ShellGeometry.js";

test("themed panel instances resolve by their effective ID", () => {
  const panel = getEffectivePanel({ panels: [{ id: "stale", position: "left" }] }, "cupertino", "cupertino_dock");
  assert.equal(panel.position, "bottom");
  assert.deepEqual(panel.layout.center, ["dock"]);
});

test("all docks are panel-owned", () => {
  assert.equal(getEffectiveDockSettings({ style: "floating" }, "custom").style, "nested");
  assert.equal(getEffectiveDockSettings({}, "cupertino").style, "nested");
});

test("context menus clear every panel edge", () => {
  const base = { x: 1, y: 1, width: 220, height: 140, viewportWidth: 1920, viewportHeight: 1080, thickness: 48 };
  assert.equal(placeEdgeMenu({ ...base, edge: "top" }).y, 58);
  assert.equal(placeEdgeMenu({ ...base, edge: "bottom" }).y, 882);
  assert.equal(placeEdgeMenu({ ...base, edge: "left" }).x, 58);
  assert.equal(placeEdgeMenu({ ...base, edge: "right" }).x, 1642);
});
