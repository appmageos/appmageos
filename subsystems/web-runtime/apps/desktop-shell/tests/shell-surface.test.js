import test from "node:test";
import assert from "node:assert/strict";
import { shellSurfaceId } from "../src/client/ShellSurface.js";

test("a shell page names the window it is in by the id OsDesktopRoot created it with", () => {
  assert.equal(shellSurfaceId(""), "desktop");
  assert.equal(shellSurfaceId("?overlay=panel&panelId=top-panel"), "panel_top-panel");
  assert.equal(shellSurfaceId("?overlay=system_overlay"), "system_overlay");
});
