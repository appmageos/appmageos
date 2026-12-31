// A picture of the person's own as the background: "~/Pictures/a.jpg", the example of Settings > Desktop Background, works; one that
// can't be opened is an error, not "Saved" over an empty desktop.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import WallpaperService from "../src/server/services/WallpaperService.js";

async function setup() {
  const home = await mkdtemp(path.join(os.tmpdir(), "wp-own-"));
  const store = {};
  const svc = new WallpaperService({
    io: { emit() {} }, getEventManager: () => ({ local: { on() {}, off() {} } }),
    getService: async (name) => {
      if (name === "OSConfigurationService") return { getSettings: async (key) => structuredClone(store[key] || {}), saveSettings: async (key, value) => { store[key] = structuredClone(value); }, getSystemWallpaperState: async () => ({}), loginScreen: { own: false } };
      if (name === "OSIdentityService") return { getCurrentUser: () => ({ username: "me", home }), getDaemonUser: () => ({ username: "me" }), isRegularLoginUser: () => true };
      throw new Error(`no ${name}`);
    },
  }, {});
  svc.online?.stop();
  svc.online = { offline: false, stop() {} };
  return { svc, store, home, user: { username: "me", home }, choose: (value) => svc.saveBackgroundSettings("desktop", { type: "image", value }, { username: "me", home }) };
}

test("a picture given from the home folder is the background", async () => {
  const { svc, store, home, choose } = await setup();
  await mkdir(path.join(home, "Pictures"));
  await writeFile(path.join(home, "Pictures", "mine.jpg"), "MINE");
  try {
    await choose("~/Pictures/mine.jpg");
    assert.equal(store["wallpaper-state"].resolved, "/assets/current-desktop-wallpaper.jpg");
    assert.equal(await readFile(path.join(home, ".config", "desktop-config", "current-desktop-wallpaper.jpg"), "utf8"), "MINE");
  } finally { svc.destroy(); }
});

test("the side of the picture that stays is kept", async () => {
  const { svc, store, home, user } = await setup();
  await mkdir(path.join(home, "Pictures"));
  await writeFile(path.join(home, "Pictures", "mine.jpg"), "MINE");
  try {
    await svc.saveBackgroundSettings("desktop", { type: "image", value: "~/Pictures/mine.jpg", layout: "cover-left" }, user);
    assert.equal(store["wallpaper-state"].config.layout, "cover-left");
  } finally { svc.destroy(); }
});

test("a picture that isn't there is refused and the background stays", async () => {
  const { svc, store, home, choose } = await setup();
  try {
    await svc.saveBackgroundSettings("desktop", { type: "color", value: "#123456" }, { username: "me", home });
    for (const value of ["~/Pictures/gone.jpg", "/nowhere/gone.jpg", "gone.jpg"]) await assert.rejects(choose(value), { code: "WALLPAPER_UNREADABLE" }, value);
    assert.equal(store["wallpaper-state"].resolved, "#123456");
  } finally { svc.destroy(); }
});
