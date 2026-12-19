// The launcher in every style. Its pinned, recent and all-apps grids share one set of
// column measures so they line up; its scroll area reaches past the launcher's padding so the
// scrollbar sits at the edge; and it is near-opaque, so the desktop behind it doesn't show through.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolveThemeUx } from "../src/client/core/ThemeUx.js";
import { parseColor } from "../src/client/appearance/IconContrast.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const themes = async () => allThemeManifests().map(({ theme }) => theme);

test("the pinned, recent and all-apps grids use the same column measures in every layout", async () => {
  const launcher = await read("../../desktop-shell/src/client/components/overlays/OsAppLauncher.js");
  const css = await read("../src/client/assets/theme-ux.css");
  assert.match(launcher, /\.os-launcher-grid \{[^}]*minmax\(var\(--os-launcher-col\), 1fr\)[^}]*var\(--os-launcher-col-gap\)/u);
  assert.match(css, /\.os-launcher-section-apps \{[^}]*minmax\(var\(--os-launcher-col, 88px\), 1fr\)[^}]*var\(--os-launcher-col-gap, 10px\)/u);
  // Layouts change the measures, never one grid's own columns (which is how they drifted apart).
  assert.doesNotMatch(css, /\.os-launcher-grid \{ grid-template-columns: repeat\(auto-fill, minmax\(\d+px/u);
  assert.doesNotMatch(css, /max-inline-size: 1[12]\d0px; margin-inline: auto/u);
});

test("the scroll area reaches the launcher's edge, so its scrollbar is there", async () => {
  const launcher = await read("../../desktop-shell/src/client/components/overlays/OsAppLauncher.js");
  const css = await read("../src/client/assets/theme-ux.css");
  assert.match(launcher, /\.os-launcher-grid-wrapper \{[^}]*margin-inline: calc\(-1 \* var\(--os-launcher-pad-inline\)\)[^}]*padding: 10px var\(--os-launcher-pad-inline\)/u);
  assert.match(launcher, /padding: 16px var\(--os-launcher-pad-inline\) 20px/u);
  // Every layout that changes the launcher's padding does it through the same measure.
  for (const rule of css.match(/\.os-launcher \{[^}]*\}/gu) || []) {
    if (/\bpadding:/u.test(rule)) assert.match(rule, /padding: [^;]*var\(--os-launcher-pad-inline\)/u, rule);
  }
});

test("the launcher is never see-through: its fill sits on the mode's solid surface", async () => {
  // It is its own layer-shell surface: backdrop-filter can't see the desktop to blur it, so any
  // translucency showed the windows behind it crisply (measured at 0.94 alpha on the VM).
  const launcher = await read("../../desktop-shell/src/client/components/overlays/OsAppLauncher.js");
  const css = await read("../src/client/assets/theme-ux.css");
  assert.match(css, /\[data-ux-launcher~="bg"\] \.os-launcher \{ background: linear-gradient\(var\(--os-ux-launcher-bg\), var\(--os-ux-launcher-bg\)\), var\(--os-surface-0\) !important/u);
  for (const rule of launcher.match(/\.os-launcher \{[^}]*\}/gu)) {
    if (/background:/u.test(rule)) assert.match(rule, /background: linear-gradient\([^;]*\), var\(--os-surface-0\) !important/u, rule);
  }
  for (const theme of await themes()) {
    for (const mode of ["light", "dark"]) {
      const base = parseColor(theme.tokens?.[mode]?.["--os-surface-0"] || "#000");
      assert.equal(base?.[3], 1, `${theme.id} ${mode}: --os-surface-0 is solid`);
    }
  }
  assert.ok(resolveThemeUx);
});
