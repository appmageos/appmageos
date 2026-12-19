// Panels follow light and dark mode, and whatever a theme paints its panel with, the
// panel's text, icons and applet pills read on it. Found in the round 3 review: the Ubuntu
// bar stayed black in light mode, the Silk (Mac) menu bar was transparent so its glyphs vanished on
// the wallpaper, a light Nordic bar kept light text in dark mode, and the system monitor pill was a
// white surface on light and painted panels.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { themeUxDom, panelContrastTokens, themePanelBackground } from "../src/client/core/ThemeUx.js";
import { panelSurface, parseColor, contrastRatio, readableIconColor, luminance } from "../src/client/appearance/IconContrast.js";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";
restoreGlobalsAfter(["CustomEvent", "document", "localStorage", "window"], after);

const themes = async () => allThemeManifests().map(({ theme }) => theme);
const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");

test("every theme's panel text reads on the panel it paints, in both modes", async () => {
  for (const theme of await themes()) {
    for (const mode of ["light", "dark"]) {
      const tokens = panelContrastTokens(theme, mode);
      const surface = panelSurface(tokens, mode);
      const { properties } = themeUxDom(theme, { mode });
      const text = parseColor(properties["--os-ux-panel-color"] || tokens["--os-text-primary"]);
      if (!text) continue; // a colour-mix() the theme wrote itself; checked live
      const ratio = contrastRatio(text, surface);
      assert.ok(ratio >= 4.5, `${theme.id} ${mode}: panel text ${ratio.toFixed(2)}:1`);
      const icon = parseColor(readableIconColor(tokens["--os-icon-accent-default"] || (mode === "light" ? "#0284c7" : "#38bdf8"), tokens, mode));
      assert.ok(contrastRatio(icon, surface) >= 4.5, `${theme.id} ${mode}: panel icons`);
    }
  }
});

test("a translucent panel's text still reads over the worst wallpaper for its mode", async () => {
  // The wallpaper under a translucent bar is unknown: check against black under a light-mode bar
  // and white under a dark-mode one (the Silk menu bar was transparent).
  for (const theme of await themes()) {
    for (const mode of ["light", "dark"]) {
      const bg = parseColor(themePanelBackground(theme, mode) || "");
      if (!bg || bg[3] >= 1) continue;
      const under = mode === "light" ? [0, 0, 0] : [255, 255, 255];
      const seen = [0, 1, 2].map((i) => bg[i] * bg[3] + under[i] * (1 - bg[3]));
      const text = parseColor(themeUxDom(theme, { mode }).properties["--os-ux-panel-color"]);
      const ratio = contrastRatio(text, seen);
      assert.ok(ratio >= 4.5, `${theme.id} ${mode}: ${ratio.toFixed(2)}:1 over ${under.join(",")}`);
    }
  }
});

test("panels follow the mode: light in light mode, dark in dark mode, unless the theme is one-mode retro", async () => {
  const fixed = new Set(["platinum"]); // a classic grey bar in both modes, with black text on it
  for (const theme of await themes()) {
    if (fixed.has(theme.id)) continue;
    const light = luminance(panelSurface(panelContrastTokens(theme, "light"), "light"));
    const dark = luminance(panelSurface(panelContrastTokens(theme, "dark"), "dark"));
    assert.ok(light > dark, `${theme.id}: the light-mode panel is lighter than the dark-mode one`);
    assert.ok(light > 0.4, `${theme.id}: light-mode panel is light (${light.toFixed(2)})`);
  }
});

test("a theme-painted panel gets readable text even when the mode's text colour would vanish on it", () => {
  const theme = {
    tokens: { dark: { "--os-text-primary": "#eceff4", "--os-surface-0": "#2e3440" } },
    ux: { panel: { bg: "rgba(229, 233, 240, 0.94)" } },
  };
  const { properties, dataset } = themeUxDom(theme, { mode: "dark" });
  assert.match(dataset.uxPanel, /\bcolor\b/u);
  const ratio = contrastRatio(parseColor(properties["--os-ux-panel-color"]), panelSurface(panelContrastTokens(theme, "dark"), "dark"));
  assert.ok(ratio >= 4.5, `${ratio}`);
});

test("panel icons are checked against the theme's painted panel, not the mode's default", async () => {
  const src = await read("../src/client/core/AppearanceManager.js");
  assert.match(src, /const panelTokens = .*panelContrastTokens\(themeTokens, normalized\.theme\)/u);
  assert.doesNotMatch(src, /readableIconColor\([^)]*modeTokens/u);
  for (const key of ["--os-metric-cpu", "--os-metric-network"]) assert.ok(src.includes(`"${key}"`), key);
});

test("the system monitor pill is a tint of the panel's text, never a surface colour", async () => {
  const applet = await read("../../desktop-shell/src/client/components/applets/SystemMonitorApplet.js");
  const css = await read("../src/client/assets/themes.css");
  for (const [name, src] of [["applet", applet], ["themes.css", css]]) {
    const rules = src.match(/\.system-monitor-applet(?::hover)? \{[^}]*\}/gu).join("\n");
    assert.doesNotMatch(rules, /--os-surface-|--os-hover-bg/u, name);
    assert.match(rules, /color-mix\(in srgb, currentColor/u, name);
  }
  assert.doesNotMatch(applet, /system-monitor-applet\.is-active \{[^}]*--os-on-color/u);
  // Metric glyphs take the theme's --os-metric-* (made readable per panel), not a fixed colour.
  assert.doesNotMatch(applet, /style="color: \$\{/u);
  assert.match(applet, /class="bi bi-\$\{metric\.icon\} os-metric-/u);
});

test("a surface with a cached theme takes the server's copy once it connects (theme updated under the same id)", async () => {
  const props = new Map();
  const store = new Map();
  const style = { setProperty: (n, v) => props.set(n, String(v)), removeProperty: (n) => props.delete(n), getPropertyValue: (n) => props.get(n) || "", get length() { return props.size; } };
  globalThis.document = { documentElement: { dataset: {}, style: new Proxy(style, { get: (t, k) => (typeof k === "string" && /^\d+$/u.test(k) ? [...props.keys()][Number(k)] : t[k]) }) } };
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, Logger: null };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  const old = { id: "t", tokens: { light: {} }, ux: { panel: { bg: "#000000" } } };
  const fresh = { id: "t", tokens: { light: {} }, ux: { panel: { bg: { light: "#f6f5f4", dark: "#000000" } } } };
  store.set("appmage.appearance", JSON.stringify({ themeId: "t", theme: "light" }));
  store.set("appmage.active_theme_tokens", JSON.stringify(old));
  const calls = [];
  const rpcClient = { call: async (method) => { calls.push(method); return method === "ThemeRpc.getTheme" ? fresh : { themeId: "t", theme: "light" }; } };
  const { AppearanceManager } = await import("../src/client/core/AppearanceManager.js");
  const manager = new AppearanceManager({ appClient: { rpcClient } });
  assert.equal(props.get("--os-ux-panel-bg"), "#000000", "the cached theme paints first");
  await manager.syncWithServer();
  assert.equal(props.get("--os-ux-panel-bg"), "#f6f5f4");
  await manager.syncWithServer();
  assert.equal(calls.filter((m) => m === "ThemeRpc.getTheme").length, 1, "once per page");
});

test("a floating dock panel draws no full-width edge line", async () => {
  const css = await read("../src/client/assets/themes.css");
  assert.match(css, /\.os-panel\[data-visual-style="floating"\] \{[^}]*border: 0 !important/u);
});
