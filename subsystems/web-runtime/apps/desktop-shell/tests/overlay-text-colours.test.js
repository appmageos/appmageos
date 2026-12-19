// Text on a theme surface uses the text tokens; --os-on-color is only for text on an accent or
// status fill. A sweep had swapped white text for --os-on-color (white), which vanished once these
// overlays took the theme's light surface (review 2026-12-06, launcher labels).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const FILES = ["OsAppLauncher.js", "OsNotificationCenter.js", "OsCalendarPanel.js"];
const FILLED = /background(?:-color)?:[^;]*var\(--os-(accent|danger|success|warning|info)/u;
const FILLED_SELECTOR = /\.(active|today|is-on)\b|primary|danger|badge/u;

test("overlay text on the theme surface never uses --os-on-color", async () => {
  const offenders = [];
  for (const file of FILES) {
    const css = await readFile(new URL(`../src/client/components/overlays/${file}`, import.meta.url), "utf8");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      const [selector, body] = [m[1].trim().split("\n").pop().trim(), m[2]];
      if (!/(^|;|\s)color:[^;]*var\(--os-on-color\)/u.test(body)) continue;
      if (FILLED.test(body) || FILLED_SELECTOR.test(selector)) continue;
      offenders.push(`${file}: ${selector}`);
    }
  }
  assert.deepEqual(offenders, []);
});
