import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readApp = relative => fs.readFileSync(path.join(appRoot, relative), "utf8");

test("setWallpaper() can find the wallpaper element before root is mounted, not just after", () => {
  const source = readApp("src/client/components/desktop/OsDesktopRoot.js");
  const setWallpaper = source.match(/this\.setWallpaper = \(bg\) => \{[\s\S]*?\n {4}\};/)?.[0] || "";
  // Regression, confirmed live 2026-08-20: render() awaits the initial
  // wallpaper RPC and calls setWallpaper() with correct data BEFORE
  // returning `root` to whatever mounts it -- `root` is still a
  // detached subtree at that point, so a plain
  // document.querySelector(".os-wallpaper-image") (which only searches
  // the live document) silently finds nothing and the whole call
  // no-ops. The desktop rendered pure black on every fresh login despite
  // the RPC, the data, and the CSS all being correct -- only this
  // element lookup was broken. Falling back to root.querySelector(...)
  // covers the pre-mount case; live document lookup still runs first
  // since it's correct for every later call this same closure handles
  // (socket events, reconnect, manual background changes).
  assert.match(setWallpaper, /document\.querySelector\("\.os-wallpaper-image"\)\s*\|\|\s*root\.querySelector\("\.os-wallpaper-image"\)/);
});
