// Pinned, Recent, an "All apps" heading and the full grid scroll together as one list; before,
// the sections sat outside the scroll area and only the grid below them scrolled.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("launcher sections and the app grid share one scroll container, with an All apps heading", async () => {
  const src = await readFile(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");
  const wrapper = src.indexOf('<div class="os-launcher-grid-wrapper">');
  const sections = src.indexOf('<div class="os-launcher-sections"');
  const title = src.indexOf('os-launcher-all-title');
  const grid = src.indexOf('<div class="os-launcher-grid"></div>');
  assert.ok(wrapper >= 0 && sections > wrapper && title > sections && grid > title, "sections, heading and grid inside the scrolling wrapper, in that order");
  assert.match(src, /data-i18n="All apps"/u);
});
