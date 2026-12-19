// Settings › Background shows small pictures, loaded lazily (themes spec §3.1; reported
// 2026-12-16: the wallpaper images loaded very slowly). The tiles used to be CSS backgrounds of
// the full 3840 px pictures: WebKit fetched ~10 MB and decoded 30 4K pictures at once.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import { BackgroundSelector } from "../src/client/components/panels/helpers/BackgroundSelector.js";
import BackgroundPanel from "../src/client/components/panels/BackgroundPanel.js";

ownGlobals({
  document: { createElement: () => ({}), getElementById: () => null, head: { appendChild() {} }, querySelector: () => null },
  window: { addEventListener() {}, removeEventListener() {} },
});

const full = (name) => `/assets/themes/orion/wallpapers/${name}.webp`;
const sets = [
  { themeId: "orion", name: "Orion", active: true, bundled: true, items: ["orion-aurora", "orion-wave"].map((id) => ({ id, name: id, url: full(id), thumb: `${full(id)}?thumb=1&v=abc` })) },
  { themeId: "synthwave", name: "Synthwave", bundled: true, items: [{ id: "neon", name: "Neon", url: "/assets/themes/synthwave/wallpapers/neon.webp", thumb: "/assets/themes/synthwave/wallpapers/neon.webp?thumb=1&v=d" }] },
];

test("tiles are lazy <img> of the small picture in a fixed box, never the full picture", () => {
  for (const target of ["desktop", "login"]) {
    const container = fakeContainer();
    new BackgroundSelector({ target }).render(countingShell(), container, { type: "theme", value: "" }, { sets });
    const html = container.innerHTML;
    const tiles = html.match(/<button type="button" class="preset-item preset-image[\s\S]*?<\/button>/gu) || [];
    assert.equal(tiles.length, 3, `${target}: one tile per picture`);
    for (const tile of tiles) {
      assert.match(tile, /<img class="preset-thumb" src="[^"]+\?thumb=1&amp;v=[^"]+"/u, "the tile shows the thumbnail");
      assert.match(tile, /loading="lazy"/u);
      assert.match(tile, /decoding="async"/u);
      assert.match(tile, /width="160" height="90"/u, "a fixed box: no layout shift while pictures arrive");
      assert.match(tile, /height: 60px/u);
      assert.doesNotMatch(tile, /url\(/u, "no CSS background of the full picture");
      assert.match(tile, /data-val="\/assets\/themes\/[^"?]+\.webp"/u, "choosing still stores the picture itself");
    }
  }
});

test("the preview shows the small picture for scaled layouts and the real one for centre and tile", () => {
  const container = fakeContainer();
  const selector = new BackgroundSelector({ target: "desktop" });
  const config = { type: "image", value: full("orion-wave"), layout: "cover" };
  selector.render(countingShell(), container, config, { sets });
  const preview = container.querySelector(".preview-bg");
  assert.match(preview.style.background, /orion-wave\.webp\?thumb=1/u);
  config.layout = "center";
  selector.render(countingShell(), container, config, { sets });
  assert.doesNotMatch(container.querySelector(".preview-bg").style.background, /thumb=1/u);
});

test("the Background panel asks for its two reads at once, not one after the other", async () => {
  const started = [];
  const pending = [];
  const shell = countingShell({
    rpc: (method) => new Promise((resolve) => {
      started.push(method);
      pending.push(() => resolve(method === "ThemeRpc.listWallpaperSets" ? { sets } : { desktopConfig: { type: "theme", value: "" } }));
    }),
  });
  const rendering = new BackgroundPanel().render(shell, fakeContainer());
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(started.sort(), ["ThemeRpc.listWallpaperSets", "WallpaperRpc.getWallpapers"], "both requests are out before either answers");
  pending.forEach((answer) => answer());
  await rendering;
});
