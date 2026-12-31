// Panel, dock and tray icons reach at least 3:1 against the panel in every theme and mode, for
// the theme's own icon colour, the accent and any colour a person picks (Orion light
// mode icons were barely visible).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { INDICATOR_STATUS_KEYS } from "../src/client/core/AppearanceManager.js";
import { readableIconColor, panelSurface, parseColor, contrastRatio } from "../src/client/appearance/IconContrast.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";

const css = await readFile(new URL("../src/client/assets/themes.css", import.meta.url), "utf8");
// themes.css status defaults per mode: the first block that sets them is dark, the next light.
const blocks = [...css.matchAll(/--os-indicator-muted:[\s\S]*?--os-indicator-inactive/gu)].map((m) => m[0]);
const statusOf = (block) => [...block.matchAll(/--os-indicator-(?:muted|low|mic-muted|mic-active|mic-wake|camera-active|remote):\s*(#[0-9a-f]{3,8})/giu)].map((m) => m[1]);
const STATUS = { dark: statusOf(blocks[0]), light: statusOf(blocks[1]) };
const PICKED = ["#c084fc", "#fde047", "#38bdf8", "#0284c7", "#ffffff", "#000000", "#7c3aed"];

test("icon colours reach 3:1 on the panel for every theme, mode and picked colour", async () => {
  const failures = [];
  for (const { file, theme } of allThemeManifests()) {
    for (const mode of ["light", "dark"]) {
      const tokens = theme.tokens?.[mode] || {};
      const bg = panelSurface(tokens, mode);
      const candidates = [tokens["--os-icon-accent-default"], tokens["--os-accent-default"], mode === "light" ? "#0284c7" : "#38bdf8", ...STATUS[mode], ...INDICATOR_STATUS_KEYS.map((k) => tokens[k]), ...PICKED].filter(Boolean);
      for (const color of candidates) {
        const shown = parseColor(readableIconColor(color, tokens, mode));
        const ratio = contrastRatio(shown, bg);
        if (ratio < 3) failures.push(`${file} ${mode} ${color}: ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("a colour that already reads well is left exactly as chosen", () => {
  assert.equal(readableIconColor("#38bdf8", { "--os-panel-bg": "rgba(10, 13, 19, 0.84)" }, "dark"), "#38bdf8");
  assert.notEqual(readableIconColor("#c084fc", { "--os-panel-bg": "rgba(246, 248, 253, 0.82)", "--os-surface-0": "#f4f6fb" }, "light"), "#c084fc");
});

test("AppearanceManager runs panel icon and status colours through the contrast check", async () => {
  const src = await readFile(new URL("../src/client/core/AppearanceManager.js", import.meta.url), "utf8");
  assert.match(src, /const iconAccent = readableIconColor\(/u);
  assert.match(src, /INDICATOR_STATUS_KEYS\.map\(\(key\) => \[key, statusBase\(root, key, modeTokens\)\]\)/u);
  assert.ok(STATUS.dark.length >= 5 && STATUS.light.length >= 5, "found the themes.css defaults");
});

// 2026-12-06: Orion light showed panel icons in #ad77e3 on a near-white panel (3.7:1): legal at 3:1,
// still faint. Panel glyphs are small, so they need text-level contrast.
test("Orion light: the pale violet panel icon colour is darkened to at least 4.5:1", async () => {
  const panel = { "--os-panel-bg": "rgba(246, 248, 253, 0.82)" };
  const out = readableIconColor("#ad77e3", panel, "light");
  assert.ok(contrastRatio(parseColor(out), panelSurface(panel, "light")) >= 4.45, `${out} is too faint`);
});
