// The Windows, Mac and Ubuntu styles as their current releases look, and one
// placement answer for a click and a shortcut.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OS_PRESETS, getEffectivePanelSettings } from "../src/client/core/Presets.js";
import { surfacePlacement, appletForSurface } from "../src/client/core/SurfacePlacement.js";
import { minimizeEdge } from "../src/server/helpers/os-config/CompositorAnimations.js";
import { themeUxDom } from "../src/client/core/ThemeUx.js";
import { themeManifest } from "./helpers/theme-manifests.js";

const theme = async (id) => themeManifest(id);
const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const launchers = (preset) => OS_PRESETS[preset].panels.flatMap((p) => Object.values(p.layout).flat()).filter((a) => a === "launcher").length;

test("Windows 11: Start, then Task View, then the apps; background tasks on the left; the clock last", async () => {
  const t = await theme("redmond-mica");
  assert.equal(t.osPreset, "windows11");
  const [bar] = OS_PRESETS.windows11.panels;
  assert.equal(bar.position, "bottom");
  assert.equal(bar.layout.right.at(-1), "clock");
  // The workspace switcher sat after the apps; Windows puts Task View beside Start.
  assert.deepEqual(bar.layout.center, ["launcher", "workspaces", "dock"]);
  assert.ok(bar.layout.left.includes("taskrunner") && !bar.layout.right.includes("taskrunner"));
  assert.equal(t.ux.dock.appsButton, "none");
  assert.equal(launchers("windows11"), 1, "one Start button only");
  const dataset = themeUxDom(t, { mode: "light" }).dataset;
  assert.deepEqual(surfacePlacement(OS_PRESETS.windows11.panels, "launcher", dataset), { panelId: "windows11_taskbar", edge: "bottom", region: "center" });
  assert.equal(surfacePlacement(OS_PRESETS.windows11.panels, "calendar", dataset).region, "right");
});

test("Ubuntu: one launcher, at the top left of the top bar; none at the end of the dock; Yaru greys", async () => {
  const t = await theme("yaru-ubuntu");
  // A later choice, reversing an earlier one: keep the top-bar one, drop the dock's.
  assert.equal(launchers("ubuntu"), 1);
  assert.equal(t.ux.dock.appsButton, "none");
  const dataset = themeUxDom(t, { mode: "dark" }).dataset;
  assert.equal(appletForSurface("launcher", dataset), "launcher");
  assert.deepEqual(surfacePlacement(OS_PRESETS.ubuntu.panels, "launcher", dataset), { panelId: "ubuntu_top", edge: "top", region: "left" });
  assert.deepEqual(OS_PRESETS.ubuntu.panels[0].layout.left.slice(0, 2), ["launcher", "workspaces"]);
  assert.equal(dataset.workspaceIndicator, "mono");
  assert.equal(t.tokens.dark["--os-surface-0"], "#2c2c2c", "neutral Yaru dark, not aubergine");
  assert.equal(t.tokens.light["--os-accent-default"], "#e95420");
  const applet = await read("../../desktop-shell/src/client/components/applets/WorkspacesApplet.js");
  assert.doesNotMatch(applet, /os-panel-button workspace-chip/u, "chips are not panel buttons");
  assert.match(applet, /data-workspace-indicator="mono"/u);
});

test("the panel shows a style's own layout as written: no launcher or applets added, no reordering", async () => {
  const src = await read("../../desktop-shell/src/client/components/panel/OsDesktopPanel.js");
  const at = src.indexOf("const required = [\"launcher\"");
  assert.ok(at > 0);
  const guard = src.slice(src.lastIndexOf("if (this.panelSettings.presetMode", at), at);
  assert.match(guard, /!fromStyle/u, "the required-applets fix-up only runs for layouts with no style behind them");
  assert.match(src, /const fromStyle = Boolean\(OS_PRESETS\[this\.panelSettings\.presetMode\]\)/u);
});

test("macOS 26: a frosted menu bar that follows the mode, magnification off, a frosted launcher, centred", async () => {
  const t = await theme("cupertino-silk");
  // A transparent bar left its glyphs unreadable on the wallpaper in light mode.
  assert.ok(t.ux.panel.bg.light && t.ux.panel.bg.dark && t.ux.panel.backdrop);
  assert.equal(t.ux.dock.magnify, false);
  assert.equal(OS_PRESETS.cupertino.dock.magnify, false);
  assert.ok(t.ux.launcher.bg.light && t.ux.launcher.bg.dark);
  assert.doesNotMatch(JSON.stringify(t.ux.launcher.bg), /surface-base/u);
  const css = await read("../src/client/assets/theme-ux.css");
  assert.match(css, /\[data-launcher="fullscreen-grid"\]\) :is\(\.os-launcher-grid, \.os-launcher-sections, \.os-launcher-all-title\) \{[^}]*margin-inline: auto/u);
  const glow = await read("../../desktop-shell/src/client/components/overlays/ScreenEdgeGlow.js");
  assert.match(glow, /\[data-bs-theme="light"\] \.os-edge-glow \{ --glow-a:/u);
});

test("minimized windows go toward the panel that holds the dock, as the style shows it", () => {
  assert.equal(minimizeEdge({}, "windows11"), "bottom");
  assert.equal(minimizeEdge({}, "cupertino"), "bottom");
  assert.equal(minimizeEdge({}, "ubuntu"), "left");
  assert.equal(minimizeEdge({ position: "top" }, "chromeos"), "bottom", "raw settings no longer win over the style");
});

test("the panel and the overlay use the same placement code", async () => {
  for (const rel of ["../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js", "../../desktop-shell/src/client/components/panel/OsDesktopPanel.js"]) {
    const src = await read(rel);
    assert.match(src, /surfacePlacement\(/u, rel);
    assert.doesNotMatch(src, /quick: "quicksettings", calendar: "clock"/u, rel);
  }
  assert.ok(getEffectivePanelSettings({}, "windows11").panels.length === 1);
});
