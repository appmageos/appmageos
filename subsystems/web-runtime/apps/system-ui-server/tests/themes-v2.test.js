// Themes manifest v2: wallpapers and sounds travel with the style (project/docs/architecture/specs/themes.md).
//   §2  the manifest's wallpaper / sounds / i18n checks, files checked by their contents
//   §3  a theme's files install into the person's theme folder and only listed paths are served
//   §4  a style switch shows the style's picture, never over the person's own choice; light/dark pairs
//   §5  themeSound(): the style's file, silence, or "use the default set"
//   §6  a person whose style moved to the App Store keeps it
//   the greeter (no person) sees only bundled styles and the bundled default picture, offline
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService, { checkTheme, checkThemeAssets, THEME_FILE_LIMITS } from "../src/server/services/ThemeService.js";
import WallpaperService from "../src/server/services/WallpaperService.js";
import { BUNDLED_THEMES_DIR, STORE_THEMES_DIR } from "../src/server/helpers/theme-files.js";
import { DEFAULT_WALLPAPER_URL, bundledWallpaperFile } from "../src/server/helpers/default-wallpaper.js";

const quiet = { info() {}, warn() {}, error() {} };
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(40)]);
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const orionLook = async () => {
  const { wallpaper, flagship, default: _d, looksLike, ...look } = await readJson(path.join(BUNDLED_THEMES_DIR, "orion", "theme.json"));
  return look;
};

/** A ThemeService for one person (or none: the greeter), with an appearance settings store. */
async function themeService({ person = true, appearance = {}, storeDir = STORE_THEMES_DIR } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "themes-v2-"));
  const settings = { appearance: structuredClone(appearance) };
  const svc = Object.create(ThemeService.prototype);
  svc.getDirectories = async () => ({
    systemDir: BUNDLED_THEMES_DIR, storeDir,
    userDir: person ? path.join(home, ".config", "appmage", "themes") : null,
    userAssetsDir: person ? path.join(home, ".local", "share", "appmage", "themes") : null,
    user: person ? { home, username: "me" } : null,
  });
  svc.configService = {
    getSettings: async (name) => structuredClone(settings[name] || {}),
    saveSettings: async (name, value) => { settings[name] = structuredClone(value); },
    chownToUser() {},
  };
  Object.defineProperty(svc, "log", { value: quiet });
  return { svc, home, settings };
}

/** A v2 theme folder with real (magic-byte) files. */
async function v2Folder(extra = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "themes-v2-pkg-"));
  await mkdir(path.join(dir, "wallpapers"));
  await mkdir(path.join(dir, "sounds"));
  await writeFile(path.join(dir, "wallpapers", "day.webp"), WEBP);
  await writeFile(path.join(dir, "wallpapers", "night.webp"), WEBP);
  await writeFile(path.join(dir, "sounds", "message.oga"), OGG);
  const theme = {
    ...(await orionLook()), schemaVersion: 2, id: "dusk", name: "Dusk",
    wallpaper: { kind: "images", mode: "single", items: [
      { id: "dusk-pair", name: "Dusk Pair", file: "wallpapers/day.webp", light: "wallpapers/day.webp", dark: "wallpapers/night.webp", licence: "CC0-1.0" },
      { id: "dusk-night", name: "Dusk Night", file: "wallpapers/night.webp", licence: "CC0-1.0" },
    ] },
    sounds: { "message-new": "sounds/message.oga", "trash-empty": null, "appmage-assistant-wake": "sounds/message.oga" },
    ...extra,
  };
  return { dir, theme };
}

test("§2 manifest v2: the bundled and Store manifests pass; bad paths, reserved kinds and odd sound names are refused with reasons", async () => {
  for (const root of [BUNDLED_THEMES_DIR, STORE_THEMES_DIR]) {
    for (const id of await readdir(root)) {
      const theme = await readJson(path.join(root, id, "theme.json"));
      delete theme.flagship; delete theme.default;
      assert.deepEqual(checkTheme({ ...theme, id: `copy-${id}` }).errors, [], id);
      assert.ok(theme.wallpaper.items.length >= 1, `${id} carries at least one picture`);
      // §4.1: every picture says which mode it suits (a light/dark pair suits both).
      for (const it of theme.wallpaper.items) assert.ok(it.tone || (it.light && it.dark), `${id}/${it.id} has a tone or a light/dark pair`);
    }
  }
  const { theme } = await v2Folder();
  assert.deepEqual(checkTheme(theme).errors, []);
  const errorsOf = (change) => checkTheme({ ...theme, ...change }).errors.join(" ");
  const item = theme.wallpaper.items[0];
  assert.match(errorsOf({ wallpaper: { kind: "dynamic", generator: "aurora" } }), /"dynamic" is not available yet/u);
  assert.match(errorsOf({ wallpaper: { ...theme.wallpaper, mode: "time-of-day" } }), /"time-of-day" is not available yet/u);
  assert.deepEqual(checkTheme({ ...theme, wallpaper: { ...theme.wallpaper, mode: "slideshow" } }).errors, [], "§4.1 a slideshow");
  assert.match(errorsOf({ wallpaper: { kind: "images", items: [] } }), /at least one picture/u);
  for (const bad of ["../etc/passwd", "/usr/share/x.webp", "https://example.com/x.webp", "wallpapers/../../x.webp"]) {
    assert.match(errorsOf({ wallpaper: { kind: "images", items: [{ ...item, file: bad }] } }), /a path inside the theme folder/u, bad);
  }
  assert.match(errorsOf({ wallpaper: { kind: "images", items: [item, item] } }), /is used twice/u);
  assert.match(errorsOf({ sounds: { "my-bleep": "sounds/message.oga" } }), /not a freedesktop sound name/u);
  assert.deepEqual(checkTheme({ ...theme, sounds: { "appmage-bleep": "sounds/message.oga", "dialog-error": null } }).errors, []);
  assert.match(errorsOf({ i18n: { "not a lang": { name: "x" } } }), /language code/u);
});

test("§2.1 files are checked by their contents, inside the folder, within the limits", async () => {
  const { dir, theme } = await v2Folder();
  assert.deepEqual((await checkThemeAssets(dir, theme)).errors, []);
  // A text file named .webp, a link out of the folder, an oversized picture, a missing sound.
  await writeFile(path.join(dir, "wallpapers", "day.webp"), "<html>not a picture</html>");
  await rm(path.join(dir, "wallpapers", "night.webp"));
  await symlink("/etc/hostname", path.join(dir, "wallpapers", "night.webp"));
  await writeFile(path.join(dir, "sounds", "message.oga"), WEBP);
  const errors = (await checkThemeAssets(dir, theme)).errors.join(" ");
  assert.match(errors, /day\.webp: not a JPEG, PNG, WebP or AVIF picture/u);
  assert.match(errors, /night\.webp: not a regular file/u);
  assert.match(errors, /message\.oga: not an Ogg/u);
  await rm(path.join(dir, "wallpapers", "night.webp"));
  await writeFile(path.join(dir, "wallpapers", "night.webp"), WEBP);
  await truncate(path.join(dir, "wallpapers", "night.webp"), THEME_FILE_LIMITS.picture + 1);
  assert.match((await checkThemeAssets(dir, theme)).errors.join(" "), /night\.webp: 13 MB; a picture may be at most 12 MB/u);
});

test("§3 a theme's files install into the person's theme folder; only listed paths are served; removal takes them", async () => {
  const { dir, theme } = await v2Folder();
  const { svc, home } = await themeService();
  await assert.rejects(svc.installTheme(theme), /none came with it/u, "files named but not given");
  const result = await svc.installTheme(theme, { assetsDir: dir });
  assert.equal(result.ok, true);
  assert.equal(result.files, 3);
  const installed = path.join(home, ".local", "share", "appmage", "themes", "dusk");
  assert.deepEqual((await readdir(path.join(installed, "wallpapers"))).sort(), ["day.webp", "night.webp"]);
  assert.equal(await svc.themeAssetFile("dusk", "wallpapers/night.webp"), path.join(installed, "wallpapers", "night.webp"));
  await writeFile(path.join(installed, "secret.txt"), "x");
  assert.equal(await svc.themeAssetFile("dusk", "secret.txt"), null, "a file the manifest does not name is not served");
  assert.equal(await svc.themeAssetFile("dusk", "../../../../etc/passwd"), null);
  const listed = (await svc.listThemes()).find((t) => t.id === "dusk");
  assert.deepEqual([listed.wallpapers, listed.sounds], [2, true]);
  assert.equal(await svc.removeTheme("dusk"), true);
  await assert.rejects(readdir(installed), /ENOENT/u, "its files went with it");
});

test("§5 themeSound: the style's file, its fallback name, silence, or the default set", async () => {
  const { dir, theme } = await v2Folder();
  const { svc } = await themeService({ appearance: { themeId: "dusk" } });
  await svc.installTheme(theme, { assetsDir: dir });
  const exact = await svc.themeSound("message-new");
  assert.equal(exact.source, "theme");
  assert.match(exact.file, /dusk\/sounds\/message\.oga$/u);
  assert.equal((await svc.themeSound("message-new-instant")).matched, "message-new", "trailing segments are dropped, freedesktop style");
  assert.deepEqual(await svc.themeSound("trash-empty"), { event: "trash-empty", matched: "trash-empty", file: null, source: "silent" });
  assert.equal((await svc.themeSound("dialog-error")).source, "default", "nothing said: the default set plays");
  assert.equal((await svc.themeSound("message-new", { themeId: "orion" })).source, "default", "Orion ships no sounds yet");
});

/** A shown URL without its version query (Follow theme's pictures carry ?v=, spec §4.1). */
const plain = (url) => String(url).replace(/\?v=[^&]*$/u, "");

/** A WallpaperService over a real ThemeService and an appearance store. */
function wallpaperService(themes, settings) {
  const emitted = [];
  const store = settings;
  const svc = new WallpaperService({
    io: { emit: (topic, data) => emitted.push({ topic, data }) },
    getService: async (name) => {
      if (name === "ThemeService") return themes;
      if (name === "OSConfigurationService") return {
        getSettings: async (key) => structuredClone(store[key] || {}),
        saveSettings: async (key, value) => { store[key] = structuredClone(value); },
        loginScreen: { own: true },
        getSystemWallpaperState: async () => structuredClone(store.login || {}),
        saveSystemWallpaperState: async (value) => { store.login = structuredClone(value); },
      };
      if (name === "OSIdentityService") return { getCurrentUser: () => ({ username: "me", home: "/nonexistent" }), getDaemonUser: () => ({ username: "greeter" }), isRegularLoginUser: () => true };
      throw new Error(`no ${name}`);
    },
    getEventManager: () => ({ local: { on() {}, off() {} } }),
  }, {});
  return { svc, emitted };
}

test("§4 switching style shows the new style's picture, but never replaces a picture the person chose", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("no network in this test"); };
  const { svc: themes, settings } = await themeService({ appearance: { themeId: "orion", theme: "dark" } });
  const { svc, emitted } = wallpaperService(themes, settings);
  const user = { username: "me", home: "/nonexistent" };
  try {
    assert.equal(plain((await svc.getWallpapers({})).desktop), "/assets/themes/orion/wallpapers/orion-aurora.webp", "nothing chosen: the style's first picture");
    await svc.appearanceChanged(settings.appearance, user);
    settings.appearance = { ...settings.appearance, themeId: "redmond-mica" };
    assert.equal(await svc.appearanceChanged(settings.appearance, user), true, "the desktop is told");
    assert.equal(plain((await svc.getWallpapers({})).desktop), "/assets/themes/redmond-mica/wallpapers/cobalt-wave.webp");
    assert.ok(emitted.some((e) => e.topic === "desktop-wallpaper-changed" && plain(e.data.url).endsWith("cobalt-wave.webp")));

    // A picture of the active style keeps following the style.
    settings.appearance = { ...settings.appearance, themeId: "cupertino-silk" };
    await svc.saveBackgroundSettings("desktop", { type: "theme", value: "pearl-mist" }, user);
    assert.equal(plain((await svc.getWallpapers({})).desktop), "/assets/themes/cupertino-silk/wallpapers/pearl-mist.webp");
    settings.appearance = { ...settings.appearance, themeId: "synthwave" };
    await svc.appearanceChanged(settings.appearance, user);
    assert.equal(plain((await svc.getWallpapers({})).desktop), "/assets/themes/synthwave/wallpapers/magenta-ribbons.webp");

    // The person's own picture: a style switch leaves it alone.
    await svc.saveBackgroundSettings("desktop", { type: "color", value: "#123456" }, user);
    emitted.length = 0;
    settings.appearance = { ...settings.appearance, themeId: "yaru-ubuntu" };
    assert.equal(await svc.appearanceChanged(settings.appearance, user), false);
    assert.equal(plain((await svc.getWallpapers({})).desktop), "#123456");
    assert.deepEqual(emitted, [], "nothing changed on screen");
    // "Use the style's wallpaper" again.
    await svc.saveBackgroundSettings("desktop", { type: "theme", value: "" }, user);
    assert.equal(plain((await svc.getWallpapers({})).desktop), "/assets/themes/yaru-ubuntu/wallpapers/ember-horizon.webp");
  } finally {
    globalThis.fetch = realFetch;
    svc.destroy?.();
  }
});

test("§4 a light/dark pair follows the mode; a style without pictures shows the default style's", async () => {
  const { dir, theme } = await v2Folder();
  const { svc } = await themeService();
  await svc.installTheme(theme, { assetsDir: dir });
  assert.match((await svc.resolveWallpaper("dusk", { mode: "light" })).url, /day\.webp$/u);
  assert.match((await svc.resolveWallpaper("dusk", { mode: "dark" })).url, /night\.webp$/u);
  await svc.installTheme({ ...(await orionLook()), id: "plain", name: "Plain" });
  assert.equal((await svc.resolveWallpaper("plain", { mode: "dark" })).url, "/assets/themes/orion/wallpapers/orion-aurora.webp");
});

test("§6 a person whose style moved to the App Store keeps it; nobody else gets a copy", async () => {
  const seed = await readJson(path.join(STORE_THEMES_DIR, "aero", "theme.json"));
  // The image ships only the manifest (build-os.sh drops the Store pictures).
  const imageStore = await mkdtemp(path.join(os.tmpdir(), "themes-v2-store-"));
  await cp(STORE_THEMES_DIR, imageStore, { recursive: true });
  for (const id of await readdir(imageStore)) await rm(path.join(imageStore, id, "wallpapers"), { recursive: true, force: true });

  const { svc } = await themeService({ appearance: { themeId: "aero" }, storeDir: imageStore });
  assert.equal((await svc.listThemes()).some((t) => t.id === "aero"), false, "before: the style is gone from the image");
  assert.equal(await svc.keepMovedTheme(), "aero");
  const kept = (await svc.listThemes()).find((t) => t.id === "aero");
  assert.ok(kept && !kept.readOnly, "listed as the person's own, so it can be removed");
  const theme = await svc.getTheme("aero");
  assert.deepEqual(theme.tokens, seed.tokens, "the desktop looks exactly as before");
  assert.equal(theme.osPreset, seed.osPreset);
  assert.equal(await svc.keepMovedTheme(), null, "once");

  const other = await themeService({ appearance: { themeId: "orion" }, storeDir: imageStore });
  assert.equal(await other.svc.keepMovedTheme(), null);
  assert.equal((await other.svc.listThemes()).some((t) => t.id === "aero"), false);
});

test("greeter: with no person only bundled styles exist, and the login picture is the bundled default, offline", async () => {
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("offline"); };
  const { svc: themes, settings } = await themeService({ person: false });
  const { svc } = wallpaperService(themes, settings);
  try {
    assert.deepEqual((await themes.listThemes()).map((t) => t.id).sort(), ["cupertino-silk", "orion", "redmond-mica", "synthwave", "yaru-ubuntu"]);
    const shown = await svc.getWallpapers({});
    assert.equal(shown.login, DEFAULT_WALLPAPER_URL);
    assert.equal(shown.lock, DEFAULT_WALLPAPER_URL);
    const file = await bundledWallpaperFile();
    assert.equal(file, path.join(BUNDLED_THEMES_DIR, "orion", "wallpapers", "orion-aurora.webp"), "/assets/wallpaper.jpg serves Orion's first picture");
    assert.equal(await themes.themeAssetFile("orion", "wallpapers/orion-aurora.webp"), file, "the greeter serves bundled style files too");
    await assert.rejects(themes.installTheme({ ...(await orionLook()), id: "x-greeter", name: "X" }), /signed-in person/u);
    assert.deepEqual(fetched, []);
  } finally {
    globalThis.fetch = realFetch;
    svc.destroy?.();
  }
});
