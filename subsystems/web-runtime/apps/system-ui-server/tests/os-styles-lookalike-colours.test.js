// The styles that look like another desktop use that desktop's own colours: its
// accent, and monochrome panel icons in the panel's text colour (Ubuntu, macOS, Windows tray).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { themeManifest } from "./helpers/theme-manifests.js";

const theme = async (id) => themeManifest(id);

test("lookalike styles declare monochrome panel icons", async () => {
  const want = { "yaru-ubuntu": ["#1d1d1d", "#ffffff"], "cupertino-silk": ["#1d1d1f", "#f5f5f7"], "redmond-mica": ["#1a1a1a", "#ffffff"], platinum: ["#000000", "#000000"] };
  for (const [id, [light, dark]] of Object.entries(want)) {
    const t = await theme(id);
    assert.equal(t.tokens.light["--os-icon-accent-default"], light, `${id} light`);
    assert.equal(t.tokens.dark["--os-icon-accent-default"], dark, `${id} dark`);
  }
});

test("lookalike styles use the real accent colours", async () => {
  assert.deepEqual([(await theme("cupertino-silk")).tokens.light["--os-accent-default"], (await theme("cupertino-silk")).tokens.dark["--os-accent-default"]], ["#007aff", "#0a84ff"], "macOS system blue");
  assert.deepEqual([(await theme("redmond-mica")).tokens.light["--os-accent-default"], (await theme("redmond-mica")).tokens.dark["--os-accent-default"]], ["#005fb8", "#60cdff"], "Windows 11 accent fills");
  const yaru = await theme("yaru-ubuntu");
  assert.equal(yaru.tokens.dark["--os-accent-default"], "#e95420", "Ubuntu orange");
  assert.equal(yaru.tokens.dark["--os-border-color"], "#3d3d3d", "Yaru's neutral dark borders, not an aubergine tint");
});

test("the full-height side dock starts right under the top bar", async () => {
  const css = await readFile(new URL("../src/client/assets/theme-ux.css", import.meta.url), "utf8");
  assert.match(css, /data-dock-full-height="true"\] \.os-panel\[data-visual-style="floating"\]\[data-orientation="vertical"\] \{ padding-block: 0 !important; \}/u);
  assert.match(css, /\.os-panel-left \{ padding-block-start: 0 !important; \}/u);
});

// 2026-12-06: Platinum (a light grey bar in both modes) showed a white clock in dark mode: the
// theme's panel text rule targets .os-panel-clock, which the clock applet never rendered.
test("the clock applet carries the class a style's panel text colour targets", async () => {
  const css = await readFile(new URL("../src/client/assets/theme-ux.css", import.meta.url), "utf8");
  const applet = await readFile(new URL("../../desktop-shell/src/client/components/applets/ClockApplet.js", import.meta.url), "utf8");
  assert.match(css, /:root\[data-ux-panel~="color"\] \.os-panel :is\([^)]*\.os-panel-clock/u);
  assert.match(applet, /this\.el\("button", "[^"]*\bos-panel-clock\b[^"]*"\)/u);
});
