import assert from "node:assert/strict";
import test from "node:test";
import { getEffectiveDockSettings, getEffectivePanel } from "../subsystems/web-runtime/apps/system-ui-server/src/client/core/Presets.js";

test("themed panel instances resolve by their effective ID", () => {
  const panel = getEffectivePanel({ panels: [{ id: "stale", position: "left" }] }, "cupertino", "cupertino_dock");
  assert.equal(panel.position, "bottom");
  assert.deepEqual(panel.layout.center, ["dock"]);
});

test("all docks are panel-owned", () => {
  assert.equal(getEffectiveDockSettings({ style: "floating" }, "custom").style, "nested");
  assert.equal(getEffectiveDockSettings({}, "cupertino").style, "nested");
});
