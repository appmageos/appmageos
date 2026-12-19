// Leftovers: the Ubuntu-style left dock is laid out like the current Ubuntu Dock, and
// round window buttons (Mac traffic lights, Yaru) stay small at phone width while keeping a
// 44px touch target.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { OS_PRESETS } from "../src/client/core/Presets.js";
import { themeManifest } from "./helpers/theme-manifests.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const css = await readFile(path.join(ROOT, "src/client/assets/theme-ux.css"), "utf8");

/** The text inside the first `@media (max-width: 575.98px) { ... }` block of theme-ux.css. */
function phoneBlock(source) {
  const start = source.indexOf("@media (max-width: 575.98px)");
  assert.ok(start >= 0, "a phone-width block exists");
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}" && (depth -= 1) === 0) return source.slice(start, i + 1);
  }
  return "";
}

test("phone width: square caption buttons grow to 44px, round ones do not", () => {
  const block = phoneBlock(css);
  assert.match(block, /data-tb-shape="square"\] \.otc-root \.otc-button \{ inline-size: 44px/u);
  assert.doesNotMatch(block, /:not\(\[data-tb-shape="plain"\]\) \.otc-root \.otc-button \{ inline-size: 44px/u, "no 44px coloured balls for traffic lights");
  const circle = block.match(/data-tb-shape="circle"\] \.otc-root \.otc-button \{([^}]*)\}/u)?.[1] || "";
  assert.match(circle, /--otc-dot: max\(var\(--os-ux-tb-button-size, 22px\), 18px\)/u, "the dot grows only to 18px");
  assert.match(circle, /inline-size: var\(--otc-dot\)/u);
  assert.match(block, /\.otc-button::after \{ content: ""; position: absolute; inset: calc\(\(44px - var\(--otc-dot\)\) \/ -2\)/u, "an invisible 44px touch ring");
});

test("Ubuntu style: the left dock is a ~60px column of square tiles, icons about two thirds of it, dots on the edge side", () => {
  const left = OS_PRESETS.ubuntu.panels.find((p) => p.position === "left");
  assert.ok(left.height >= 56 && left.height <= 68, `dock column ${left.height}px`);
  assert.match(css, /data-dock-full-height="true"\] \.os-panel-center-dock-container:has\(\.os-dock\[data-orientation="vertical"\]\) \{\s*padding-inline: 0; inline-size: 100%/u, "no side padding squeezing the dock");
  const tile = css.match(/data-dock-full-height="true"\] \.os-panel-center-dock-container \.os-dock\[data-orientation="vertical"\] \.os-dock-icon \{([^}]*)\}/u)?.[1] || "";
  // The tile inset went 10px -> 6px in 3be5f2cd (Ubuntu dock tuning); what matters is a
  // square tile filling the column less a small inset.
  const inline = tile.match(/inline-size: calc\(var\(--panel-height, 60px\) - (\d+)px\)/u)?.[1];
  const block = tile.match(/block-size: calc\(var\(--panel-height, 60px\) - (\d+)px\)/u)?.[1];
  assert.ok(inline && Number(inline) <= 10, `tile fills the column less a small inset: ${inline}px`);
  assert.equal(block, inline, "square tiles");
  // 0.66 -> 0.75 in the same Ubuntu dock tuning (3be5f2cd): the icon is still most of the tile.
  const ratio = Number(css.match(/max-inline-size: calc\(var\(--panel-height, 60px\) \* (0\.\d+)\)/u)?.[1]);
  assert.ok(ratio >= 0.6 && ratio <= 0.8, `icon is about two thirds to three quarters of the column: ${ratio}`);
  assert.match(css, /data-dock-full-height="true"\] \.os-dock\.dock-pos-left \.dock-dots-container \{ right: auto !important; left: -3px/u);
});

test("deeper pass: the Mac dock and the Windows taskbar have compact tiles and full-size icons; the AppMage look keeps its own", async () => {
  const { resolveThemeUx, themeUxDom } = await import("../src/client/core/ThemeUx.js");
  const load = async (f) => themeManifest(f.replace(/\.json$/u, ""));
  const mac = themeUxDom(await load("cupertino-silk.json"));
  const win = themeUxDom(await load("redmond-mica.json"));
  const orion = themeUxDom(await load("orion.json"));
  assert.equal(mac.dataset.dockTiles, "compact");
  assert.equal(win.dataset.dockTiles, "compact");
  assert.equal(orion.dataset.dockTiles, "wide", "unchanged where the owner is");
  assert.ok(Number(mac.properties["--os-ux-dock-icon-scale"]) >= 0.65, "Mac icons fill most of the dock (they were 44%)");
  assert.equal(win.properties["--os-ux-dock-icon-scale"], "0.5", "24px icons on a 48px taskbar, like Windows 11");
  assert.equal(orion.properties["--os-ux-dock-icon-scale"], "0.44");
  assert.equal(resolveThemeUx({ ux: { dock: { iconScale: 5, tiles: "huge" } } }).dock.iconScale, 0.85, "clamped");
  const themesCss = await readFile(path.join(ROOT, "src/client/assets/themes.css"), "utf8");
  assert.match(themesCss, /max-width: calc\(var\(--panel-height, 48px\) \* var\(--os-ux-dock-icon-scale, 0\.44\)\)/u);
  assert.match(css, /data-dock-tiles="compact"\] \.os-panel-center-dock-container \.os-dock\[data-orientation="horizontal"\] \.os-dock-icon \{\s*min-width: 0 !important/u);
});
