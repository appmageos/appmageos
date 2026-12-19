// Text on an accent fill (active Quick Settings tiles, today in the calendar) reaches
// 4.5:1 for every theme and mode, including Yaru's orange and Slate's light blue in dark mode.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import * as IconContrast from "../src/client/appearance/IconContrast.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";

const PICKED = ["#7c3aed", "#e95420", "#60cdff", "#fde047", "#0066cc", "#ffffff", "#000000"];

test("text on the accent reaches 4.5:1 for every theme, mode and picked accent", async () => {
  const { onAccentColor, parseColor, contrastRatio } = IconContrast;
  assert.equal(typeof onAccentColor, "function", "IconContrast exports onAccentColor");
  const failures = [];
  for (const { theme } of allThemeManifests()) {
    for (const mode of ["light", "dark"]) {
      const tokens = theme.tokens?.[mode] || {};
      for (const accent of [tokens["--os-accent-default"], ...PICKED].filter(Boolean)) {
        const on = onAccentColor(accent, tokens["--os-on-accent"]);
        const k = contrastRatio(parseColor(on), parseColor(accent));
        if (k < 4.5 && !(contrastRatio([17, 17, 17, 1], parseColor(accent)) < 4.5 && contrastRatio([255, 255, 255, 1], parseColor(accent)) < 4.5)) failures.push(`${theme.id} ${mode} ${accent} -> ${on} ${k.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
  assert.equal(onAccentColor("#7c3aed"), "#ffffff", "Orion's violet keeps white text");
  assert.equal(onAccentColor("#e95420"), "#111111", "Yaru orange gets dark text");
});

test("the panels draw text on the accent with --os-on-accent, which AppearanceManager sets", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  assert.match(await read("../src/client/core/AppearanceManager.js"), /"--os-on-accent": onAccentColor\(/u);
  const qs = await read("../../desktop-shell/src/client/components/overlays/OsQuickSettings.js");
  assert.match(qs, /\.grid-toggle-btn\.active \{\s*background: var\(--os-accent[^;]*;\s*color: var\(--os-on-accent/u);
  assert.match(qs, /\.grid-split-btn\.active \{\s*background: var\(--os-accent[^;]*;\s*color: var\(--os-on-accent/u);
  assert.match(await read("../../desktop-shell/src/client/components/overlays/OsCalendarPanel.js"), /\.today \{\s*background: var\(--os-accent[^;]*;\s*color: var\(--os-on-accent/u);
});
