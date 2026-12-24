// "Change my background" (WallpaperRpc.changeDesktopWallpaper) must change the picture whatever
// the desktop is set to, and say whether it did. It used to rotate only a "dynamic" desktop and
// return the same cache URL either way, so on a fixed-image desktop nothing changed while the
// Assistant was told it had -- and went on to try the privileged settings call (2026-12-04).
import { test } from "node:test";
import assert from "node:assert/strict";
import WallpaperService from "../src/server/services/WallpaperService.js";

function service(initial) {
  const store = { "wallpaper-state": structuredClone(initial) };
  const emitted = [];
  const appServer = {
    io: { emit: (name, payload) => emitted.push(name) },
    getService: async (name) => name === "OSConfigurationService" ? {
      getSettings: async (key) => structuredClone(store[key] || {}),
      saveSettings: async (key, value) => { store[key] = structuredClone(value); },
    } : null,
  };
  const svc = new WallpaperService(appServer, {});
  svc.getWallpapers = async () => ({ desktop: store["wallpaper-state"].resolved });
  svc.setupTimerForTarget = async () => {};
  return { svc, store, emitted };
}
const user = { username: "u", home: "/home/u" };

test("a fixed-image desktop gets a new picture and stays fixed on it", async () => {
  const { svc, store, emitted } = service({ config: { type: "image", value: "/usr/share/backgrounds/default.jpg", layout: "cover" }, resolved: "/assets/current-desktop-wallpaper.jpg" });
  svc.fetchWallhaven = async () => "https://w.example/full/abc.jpg";
  let cached = null;
  svc.downloadAndCacheWallpaper = async (url, to) => { cached = { url, to }; return true; };
  const result = await svc.changeDesktopNow(user);
  assert.equal(result.changed, true);
  assert.equal(result.picture, "https://w.example/full/abc.jpg");
  assert.equal(cached.to, "/home/u/.config/desktop-config/current-desktop-wallpaper.jpg");
  const saved = store["wallpaper-state"];
  assert.equal(saved.config.type, "image", "the desktop does not start rotating on its own");
  assert.equal(saved.config.value, "https://w.example/full/abc.jpg");
  assert.ok(saved.lastRotated > 0);
  assert.ok(emitted.includes("desktop-wallpaper-changed"));
  assert.match(result.url, /current-desktop-wallpaper\.jpg\?v=\d+/u, "a fresh URL, so a viewer reloads it");
});

test("a rotating desktop rotates; nothing found says so instead of claiming success", async () => {
  const dyn = { config: { type: "dynamic", dynamicConfig: { source: "folder", folderPath: "/nowhere" } }, resolved: "/assets/x.jpg", lastRotated: 5 };
  let { svc } = service(dyn);
  let result = await svc.changeDesktopNow(user);
  assert.equal(result.changed, false);
  assert.match(result.reason, /no new picture/u);

  ({ svc } = service(dyn));
  svc.pickRandomFromFolder = async () => "/usr/share/backgrounds/two.jpg";
  svc.cachePicture = async () => true;
  result = await svc.changeDesktopNow(user);
  assert.equal(result.changed, true);
  assert.equal(result.picture, "two", "named, not a path (reply-home-paths.test.js)");
});

test("a rotating desktop's change is visible in getWallpapers (its paths stay the same)", async () => {
  const store = { "wallpaper-state": { config: { type: "dynamic", value: "https://w.example/old.jpg", dynamicConfig: { source: "folder", folderPath: "/f" } }, resolved: "/assets/current-desktop-wallpaper.jpg", lastRotated: 5 } };
  const appServer = {
    io: { emit() {} },
    getService: async (name) => name === "OSConfigurationService" ? {
      getSettings: async (key) => structuredClone(store[key] || {}), saveSettings: async (key, value) => { store[key] = structuredClone(value); },
      loginScreen: { own: true },
      getSystemWallpaperState: async () => ({}),
    } : { getCurrentUser: () => user },
  };
  // No startup rotation timers (they would fetch online and keep the test running).
  const startup = WallpaperService.prototype.initializeTimersOnStartup;
  WallpaperService.prototype.initializeTimersOnStartup = async () => {};
  const svc = new WallpaperService(appServer, {});
  WallpaperService.prototype.initializeTimersOnStartup = startup;
  svc.setupTimerForTarget = async () => {};
  svc.pickRandomFromFolder = async () => "/usr/share/backgrounds/new.jpg";
  svc.cachePicture = async () => true;
  const before = await svc.getWallpapers();
  await svc.changeDesktopNow(user);
  const after = await svc.getWallpapers();
  assert.equal(after.desktop, before.desktop);
  assert.equal(after.desktopPicture, "/usr/share/backgrounds/new.jpg");
  assert.ok(after.desktopChangedAt > before.desktopChangedAt);
  svc.destroy();
});
