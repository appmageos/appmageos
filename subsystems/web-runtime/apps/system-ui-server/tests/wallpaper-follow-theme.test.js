// The dynamic default, "Follow theme" (project/docs/architecture/specs/themes.md §4.1):
//   - the default background is dynamic: it cycles the active style's own pictures that suit the
//     light/dark mode, at the style's interval, and switches pictures on a mode change;
//   - a style that only names an online provider uses it, and offline shows the style's (or the
//     default style's) pictures, visibly;
//   - a stored default nobody chose reads as Follow theme; a person's choice always wins and stays;
//   - "Next background" moves the cycle on without turning it into a choice, and restarts the timer;
//   - the interval is the person's own > the style's > the OS default, clamped;
//   - the lock screen shows the person's desktop picture while the login screen keeps its default.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService, { checkTheme } from "../src/server/services/ThemeService.js";
import WallpaperService, { DEFAULT_WALLPAPER_CONFIG, followInterval, isDefaultConfig } from "../src/server/services/WallpaperService.js";
import { BUNDLED_THEMES_DIR, DEFAULT_THEME_ROTATION_MS, LOCAL_ROTATION_MIN_MS, ONLINE_ROTATION_MIN_MS, cycleItems, themeInterval } from "../src/server/helpers/theme-files.js";
import { SCREEN_WIDTHS, ThumbnailStore, themeAssetHandler } from "../src/server/helpers/theme-thumbnails.js";

const quiet = { info() {}, warn() {}, error() {} };
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const bundled = (id) => readJson(path.join(BUNDLED_THEMES_DIR, id, "theme.json"));
const plain = (url) => String(url).replace(/\?v=[^&]*$/u, "");
const base = (url) => path.posix.basename(plain(url));
const ORION_DARK = ["orion-aurora", "orion-wave", "orion-nebula", "orion-horizon", "orion-glass", "orion-orbs", "lagoon-aurora", "tide-orbs", "emerald-nebula", "jade-horizon", "graphite-glass"];

async function setup({ appearance = { themeId: "orion", theme: "dark" }, state = undefined, online = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wp-follow-"));
  const store = { appearance: structuredClone(appearance), ...(state ? { "wallpaper-state": structuredClone(state) } : {}) };
  const themes = Object.create(ThemeService.prototype);
  themes.getDirectories = async () => ({
    systemDir: BUNDLED_THEMES_DIR, storeDir: null,
    userDir: path.join(home, ".config", "appmage", "themes"),
    userAssetsDir: path.join(home, ".local", "share", "appmage", "themes"),
    user: { home, username: "me" },
  });
  themes.configService = { getSettings: async (n) => structuredClone(store[n] || {}), saveSettings: async (n, v) => { store[n] = structuredClone(v); }, chownToUser() {} };
  Object.defineProperty(themes, "log", { value: quiet });
  const emitted = [];
  const saved = [];
  const svc = new WallpaperService({
    io: { emit: (topic, data) => emitted.push({ topic, data }) },
    getService: async (name) => {
      if (name === "ThemeService") return themes;
      if (name === "OSConfigurationService") return {
        getSettings: async (key) => structuredClone(store[key] || {}),
        saveSettings: async (key, value) => { store[key] = structuredClone(value); saved.push(key); },
        loginScreen: { own: true },
        getSystemWallpaperState: async () => structuredClone(store.login || {}),
        saveSystemWallpaperState: async (value) => { store.login = structuredClone(value); },
      };
      if (name === "OSIdentityService") return { getCurrentUser: () => ({ username: "me", home }), getDaemonUser: () => ({ username: "me" }), isRegularLoginUser: () => true };
      throw new Error(`no ${name}`);
    },
    getEventManager: () => ({ local: { on() {}, off() {} } }),
  }, {});
  svc.online?.stop();
  svc.online = { offline: !online, stop() {} };
  const user = { username: "me", home };
  return { svc, themes, store, emitted, saved, user, home };
}

test("§4.1 the style's pictures for each mode: tone and light/dark pairs, each file once", async () => {
  const orion = await bundled("orion");
  assert.deepEqual(cycleItems(orion, "dark").map((c) => c.item.id), ORION_DARK, "dark mode never shows the light pictures");
  assert.deepEqual(cycleItems(orion, "light").map((c) => c.item.id), ["dune-wave", "rose-orbs"]);
  const redmond = await bundled("redmond-mica");
  assert.deepEqual(cycleItems(redmond, "light").map((c) => c.rel), ["wallpapers/cobalt-dawn.webp", "wallpapers/azure-glass.webp"], "the pair's light picture is not shown twice");
  assert.deepEqual(cycleItems(redmond, "dark").map((c) => c.rel), ["wallpapers/cobalt-wave.webp", "wallpapers/midnight-prism.webp"]);
  const allDark = { wallpaper: { kind: "images", items: [{ id: "a", name: "A", file: "a.webp", tone: "dark" }] } };
  assert.equal(cycleItems(allDark, "light").length, 1, "nothing suits the mode: every picture, never a blank desktop");
});

test("§4.1 a new person's desktop is dynamic: the style's first picture, then the next, all bundled", async () => {
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("no network"); };
  const { svc, store, saved, user } = await setup();
  try {
    assert.equal(DEFAULT_WALLPAPER_CONFIG.type, "dynamic");
    assert.equal(DEFAULT_WALLPAPER_CONFIG.dynamicConfig.source, "theme");
    const shown = await svc.getWallpapers({});
    assert.equal(base(shown.desktop), "orion-aurora.webp");
    assert.match(shown.desktop, /\?v=/u, "versioned: cacheable, and scalable to the screen");
    assert.equal(shown.desktopConfig.type, "dynamic");
    assert.equal(shown.desktopFollow.showing, "theme");
    assert.equal(shown.desktopFollow.count, ORION_DARK.length);
    assert.deepEqual(shown.desktopFollow.interval, { ms: 30 * 60_000, from: "theme", clamped: false });
    assert.equal(base(shown.desktopFollow.next), "orion-wave.webp", "the desktop can load the next picture ahead");
    await svc.setupTimerForTarget("desktop", user);
    assert.ok(svc.timers["desktop:me"], "the cycle runs");
    assert.deepEqual(saved, [], "a fresh desktop does not jump on, and writes nothing");
    await svc.rotateWallpaperForTarget("desktop", user, true);
    assert.equal(base((await svc.getWallpapers({})).desktop), "orion-wave.webp");
    assert.equal(store["wallpaper-state"].config.chosen, undefined, "a rotation is not a choice");
    assert.deepEqual(fetched, []);
  } finally {
    globalThis.fetch = realFetch;
    svc.destroy();
  }
});

test("§4.1 light/dark: light mode cycles only light pictures, and a mode change switches at once", async () => {
  const { svc, store, emitted, user } = await setup();
  try {
    await svc.appearanceChanged(store.appearance, user);
    await svc.rotateWallpaperForTarget("desktop", user, true); // orion-wave
    store.appearance = { ...store.appearance, theme: "light" };
    emitted.length = 0;
    assert.equal(await svc.appearanceChanged(store.appearance, user), true);
    const shown = await svc.getWallpapers({});
    assert.equal(base(shown.desktop), "dune-wave.webp", "a dark picture never stays on in light mode");
    assert.ok(emitted.some((e) => e.topic === "desktop-wallpaper-changed" && base(e.data.url) === "dune-wave.webp"));
    const next = await svc.changeDesktopNow(user);
    assert.equal(next.changed, true);
    assert.equal(base((await svc.getWallpapers({})).desktop), "rose-orbs.webp");
    await svc.changeDesktopNow(user);
    assert.equal(base((await svc.getWallpapers({})).desktop), "dune-wave.webp", "wraps round");
  } finally {
    svc.destroy();
  }
});

test("§4.1 Next background moves on, keeps following the style, and restarts the timer", async () => {
  const { svc, store, user } = await setup();
  try {
    await svc.setupTimerForTarget("desktop", user);
    const before = svc.timers["desktop:me"];
    const result = await svc.changeDesktopNow(user);
    assert.equal(result.changed, true);
    assert.equal(result.picture, "Orion Wave");
    assert.equal(result.source, "theme");
    const state = store["wallpaper-state"];
    assert.equal(state.config.type, "dynamic", "not switched to a fixed picture");
    assert.equal(state.config.dynamicConfig.source, "theme");
    assert.equal(state.config.chosen, undefined, "not counted as a choice");
    assert.equal(isDefaultConfig(state.config), true);
    assert.notEqual(svc.timers["desktop:me"], before, "a fresh interval from now");
    store.appearance = { ...store.appearance, themeId: "synthwave" };
    await svc.appearanceChanged(store.appearance, user);
    assert.equal(base((await svc.getWallpapers({})).desktop), "magenta-ribbons.webp", "another style starts at its own first picture");
  } finally {
    svc.destroy();
  }
});

test("§4.1 a stored default nobody chose reads as Follow theme; a person's choice stays", async () => {
  const legacyDynamic = { type: "dynamic", value: "/assets/wallpaper.jpg", dynamicConfig: { source: "wallhaven", folderPath: "/usr/share/backgrounds", intervalMs: 86400000, categories: "111", query: "nature", queryTags: ["nature"], purity: "100", sorting: "random", topRange: "1M", ratios: "16x9" }, layout: "cover" };
  for (const config of [undefined, { type: "theme", value: "" }, { type: "image", value: "/assets/wallpaper.jpg" }, legacyDynamic]) {
    assert.equal(isDefaultConfig(config), true, JSON.stringify(config));
    const { svc } = await setup({ state: config ? { config, resolved: "/assets/current-desktop-wallpaper.jpg", lastRotated: 5 } : undefined });
    try {
      assert.equal(base((await svc.getWallpapers({})).desktop), "orion-aurora.webp", JSON.stringify(config));
    } finally {
      svc.destroy();
    }
  }
  const choices = [
    { type: "image", value: "/home/me/Pictures/cat.jpg" },
    { type: "theme", value: "orion-glass" },
    { type: "color", value: "#123456" },
    { ...legacyDynamic, dynamicConfig: { ...legacyDynamic.dynamicConfig, query: "space" } },
    { type: "image", value: "/assets/wallpaper.jpg", chosen: true },
  ];
  for (const config of choices) assert.equal(isDefaultConfig(config), false, JSON.stringify(config));

  const { svc, store, user } = await setup();
  try {
    await svc.saveBackgroundSettings("desktop", { type: "color", value: "#123456" }, user);
    assert.equal(store["wallpaper-state"].config.chosen, true);
    store.appearance = { ...store.appearance, themeId: "yaru-ubuntu", theme: "light" };
    assert.equal(await svc.appearanceChanged(store.appearance, user), false);
    assert.equal((await svc.getWallpapers({})).desktop, "#123456", "a style or mode change never overrides a choice");
    assert.equal(svc.timers["desktop:me"], undefined, "no cycle over a choice");
    // Choosing Follow theme again returns to it; without an interval of their own the style's applies.
    await svc.saveBackgroundSettings("desktop", { type: "dynamic", value: "", dynamicConfig: { source: "theme" } }, user);
    const shown = await svc.getWallpapers({});
    assert.equal(base(shown.desktop), "ember-dawn.webp", "the style's first light picture");
    assert.equal(store["wallpaper-state"].config.dynamicConfig.intervalMs, undefined);
    assert.equal(shown.desktopFollow.interval.from, "theme");
    assert.ok(svc.timers["desktop:me"]);
  } finally {
    svc.destroy();
  }
});

test("§4.1 interval: the person's own, else the style's, else the OS default, clamped", async () => {
  const local = { interval: null, provider: null };
  assert.deepEqual(followInterval({}, local), { ms: DEFAULT_THEME_ROTATION_MS, from: "default", clamped: false });
  assert.deepEqual(followInterval({}, { ...local, interval: { ms: 15 * 60_000 } }), { ms: 15 * 60_000, from: "theme", clamped: false });
  assert.deepEqual(followInterval({ intervalMs: 3_600_000 }, { ...local, interval: { ms: 15 * 60_000 } }), { ms: 3_600_000, from: "you", clamped: false });
  assert.equal(followInterval({ intervalMs: 1000 }, local).ms, LOCAL_ROTATION_MIN_MS);
  assert.equal(followInterval({}, { interval: null, provider: { source: "bing" } }).ms, ONLINE_ROTATION_MIN_MS, "an online provider changes at most once a day");

  assert.deepEqual(themeInterval({ wallpaper: { kind: "images", intervalMinutes: 1, items: [] } }), { ms: LOCAL_ROTATION_MIN_MS, minutes: 1, clamped: true });
  assert.equal(themeInterval({ wallpaper: { kind: "provider", provider: { source: "bing" }, intervalMinutes: 60 } }).ms, ONLINE_ROTATION_MIN_MS);
  assert.equal(themeInterval({ wallpaper: { kind: "images", items: [] } }), null);
  const { flagship, default: _d, ...orion } = await bundled("orion");
  const warned = checkTheme({ ...orion, id: "fast", wallpaper: { ...orion.wallpaper, intervalMinutes: 1 } });
  assert.deepEqual(warned.errors, []);
  assert.match(warned.warnings.join(" "), /intervalMinutes: 1 is outside 5-10080 minutes; it is used as 5/u, "the theme author is told");
  assert.match(checkTheme({ ...orion, id: "bad", wallpaper: { ...orion.wallpaper, intervalMinutes: "often" } }).errors.join(" "), /a number of minutes/u);
});

test("§4.1 a style that names only a provider uses it online; offline its pictures show, visibly", async () => {
  const orion = await bundled("orion");
  const { wallpaper, flagship, default: _d, looksLike, ...look } = orion;
  const sky = { ...look, schemaVersion: 2, id: "sky-daily", name: "Sky Daily", wallpaper: { kind: "provider", mode: "slideshow", provider: { source: "bing" }, intervalMinutes: 60 } };
  assert.deepEqual(checkTheme(sky).errors, []);
  const offline = await setup({ appearance: { themeId: "sky-daily", theme: "dark" }, online: false });
  await offline.themes.installTheme(sky);
  const picked = [];
  offline.svc.pickPicture = async (dyn) => { picked.push(dyn); return "https://example.invalid/p.jpg"; };
  try {
    const shown = await offline.svc.getWallpapers({});
    assert.equal(shown.desktopFollow.showing, "fallback");
    assert.equal(shown.desktopFollow.offline, true);
    assert.equal(shown.desktopFollow.provider.source, "bing");
    assert.equal(shown.desktopFollow.interval.ms, ONLINE_ROTATION_MIN_MS, "the style's 60 minutes, raised to a day for a provider");
    assert.equal(base(shown.desktop), "orion-aurora.webp", "the default style's pictures while offline");
    await offline.svc.rotateWallpaperForTarget("desktop", offline.user, true);
    assert.deepEqual(picked, [], "nothing fetched offline");
  } finally {
    offline.svc.destroy();
  }

  const online = await setup({ appearance: { themeId: "sky-daily", theme: "dark" } });
  await online.themes.installTheme(sky);
  online.svc.pickPicture = async (dyn) => { picked.push(dyn.source); return "https://example.invalid/p.jpg"; };
  online.svc.cachePicture = async () => true;
  try {
    const result = await online.svc.changeDesktopNow(online.user);
    assert.equal(result.changed, true);
    assert.deepEqual(picked, ["bing"]);
    const shown = await online.svc.getWallpapers({});
    assert.equal(shown.desktopFollow.showing, "provider");
    assert.equal(plain(shown.desktop), "/assets/current-desktop-wallpaper.jpg");
    assert.equal(online.store["wallpaper-state"].config.dynamicConfig.source, "theme", "still following the style");
  } finally {
    online.svc.destroy();
  }
});

test("§4.1 the lock screen shows the person's desktop picture; the login screen keeps its default", async () => {
  const { svc } = await setup();
  try {
    const shown = await svc.getWallpapers({});
    assert.equal(shown.lock, shown.desktop);
    assert.equal(shown.login, "/assets/wallpaper.jpg");
    assert.equal(shown.loginConfig.type, "theme", "Follow theme is per person; the greeter has no person's style");
  } finally {
    svc.destroy();
  }
});

test("§4.1 a screen-sized copy: ?w= picks a width from the fixed set, made once at that width", async () => {
  const calls = [];
  const handler = themeAssetHandler(() => ({
    themeAssetFile: async () => "/full.webp",
    themeThumbnailFile: async () => "/thumb.webp",
    themeScreenFile: async (id, rel, width) => { calls.push(width); return `/screen-${width}.webp`; },
  }));
  const sent = [];
  const res = { set() { return this; }, status() { return this; }, send() {}, sendFile: (f) => sent.push(f) };
  await handler({ params: { id: "orion", rel: "wallpapers/a.webp" }, query: { w: "1920", v: "1" } }, res);
  await handler({ params: { id: "orion", rel: "wallpapers/a.webp" }, query: { w: "1000" } }, res);
  assert.deepEqual(calls, [1920], "only the listed widths");
  assert.deepEqual(sent, ["/screen-1920.webp", "/full.webp"]);
  assert.deepEqual(SCREEN_WIDTHS, [1280, 1920, 2560]);

  const made = [];
  const root = await mkdtemp(path.join(os.tmpdir(), "wp-screen-"));
  const store = new ThumbnailStore({ root, width: 1920, quality: 86, make: async (source, dest, opts) => { made.push(opts); await (await import("node:fs/promises")).writeFile(dest, "x"); return dest; } });
  const src = path.join(root, "src.webp");
  await (await import("node:fs/promises")).writeFile(src, "picture");
  await store.thumbnail("orion", "wallpapers/a.webp", src);
  await store.thumbnail("orion", "wallpapers/a.webp", src);
  assert.deepEqual(made, [{ width: 1920, quality: 86 }], "made once, at the screen width");
});
