// The default wallpaper is our own bundled picture, shown with no network (live session, greeter,
// lock, desktop), and no default asks another host for a picture (First-Run spec §2: no silent
// substitutes, nothing fetched before a person asks; helpers/default-wallpaper.js).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bundledWallpaperCandidates, bundledWallpaperFile, defaultThemeWallpaperFile, DEFAULT_WALLPAPER_URL,
} from "../src/server/helpers/default-wallpaper.js";
import ThemeService from "../src/server/services/ThemeService.js";
import { BUNDLED_THEMES_DIR } from "../src/server/helpers/theme-files.js";
import WallpaperService, { DEFAULT_WALLPAPER_CONFIG } from "../src/server/services/WallpaperService.js";
import WallpaperLibrary from "../src/server/helpers/WallpaperLibrary.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultsDir = path.join(here, "..", "src", "server", "defaults");
const REMOTE = /^\s*(https?:)?\/\//iu;

/** Every string value in a JSON tree, with its key path. */
function strings(value, at = "") {
  if (typeof value === "string") return [[at, value]];
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => strings(v, at ? `${at}.${k}` : k));
  return [];
}

async function jsonFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await jsonFiles(file));
    else if (entry.name.endsWith(".json")) out.push(file);
  }
  return out;
}

test("defaults: no wallpaper or picture default points at a remote host", async () => {
  const offenders = [];
  for (const file of await jsonFiles(defaultsDir)) {
    const json = JSON.parse(await readFile(file, "utf8"));
    for (const [key, value] of strings(json)) {
      const pictureKey = /wallpaper|background|image|picture/iu.test(key);
      const pictureUrl = /^https?:\/\/\S+\.(jpe?g|png|webp|gif|avif|svg)(\?|$)/iu.test(value);
      if ((pictureKey && REMOTE.test(value)) || pictureUrl) offenders.push(`${path.relative(defaultsDir, file)}: ${key} = ${value}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("defaults: the desktop and greeter wallpapers are the bundled local picture", async () => {
  const appearance = JSON.parse(await readFile(path.join(defaultsDir, "appearance.json"), "utf8"));
  const greeter = JSON.parse(await readFile(path.join(defaultsDir, "greeter.json"), "utf8"));
  assert.equal(appearance.wallpaper, DEFAULT_WALLPAPER_URL);
  assert.equal(greeter.wallpaper, DEFAULT_WALLPAPER_URL);
  // Themes spec §4: one home -- the first picture of the default style's set, not a copied file.
  const orion = JSON.parse(await readFile(path.join(BUNDLED_THEMES_DIR, "orion", "theme.json"), "utf8"));
  const file = await defaultThemeWallpaperFile();
  assert.equal(file, path.join(BUNDLED_THEMES_DIR, "orion", orion.wallpaper.items[0].file));
  assert.ok(await bundledWallpaperFile("", [file]), "the default picture is in the repo (and so in the image)");
  assert.equal((await bundledWallpaperCandidates())[0], file, "the default style's picture wins over the legacy files");
});

/** A WallpaperService with nothing saved yet (a fresh live session or greeter). */
function freshService() {
  const store = {};
  const themes = Object.create(ThemeService.prototype);
  themes.getDirectories = async () => ({ systemDir: BUNDLED_THEMES_DIR, userDir: null, userAssetsDir: null, user: null });
  Object.defineProperty(themes, "log", { value: { info() {}, warn() {}, error() {} } });
  const saved = [];
  const svc = new WallpaperService({
    io: { emit() {} },
    getService: async (name) => {
      if (name === "OSConfigurationService") return {
        getSettings: async (key) => structuredClone(store[key] || {}),
        saveSettings: async (key, value) => { store[key] = structuredClone(value); saved.push(key); },
        loginScreen: { own: true },
        getSystemWallpaperState: async () => structuredClone(store.login || {}),
        saveSystemWallpaperState: async (value) => { store.login = structuredClone(value); saved.push("login"); },
      };
      if (name === "ThemeService") return themes;
      if (name === "OSIdentityService") return { getCurrentUser: () => ({ username: "u", home: "/nonexistent-home" }), getDaemonUser: () => ({ username: "greeter" }), isRegularLoginUser: () => true };
      throw new Error(`no ${name}`);
    },
    getEventManager: () => ({ local: { on() {}, off() {}, removeListener() {} } }),
  }, {});
  return { svc, store, saved };
}

test("WallpaperService: a fresh system shows the bundled picture and fetches nothing", async () => {
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("offline"); };
  const { svc, saved } = freshService();
  try {
    // Themes spec §4.1: the default is dynamic and follows the style, cycling its bundled pictures.
    assert.equal(DEFAULT_WALLPAPER_CONFIG.type, "dynamic");
    assert.equal(DEFAULT_WALLPAPER_CONFIG.dynamicConfig.source, "theme", "the default cycles the style's own pictures, not an online source");
    await svc.setupTimerForTarget("login");
    await svc.setupTimerForTarget("desktop", { username: "u", home: "/nonexistent-home" });
    const shown = await svc.getWallpapers({});
    const orionFirst = path.basename(await defaultThemeWallpaperFile());
    assert.match(shown.desktop, new RegExp(`^/assets/themes/orion/wallpapers/${orionFirst.replace(".", "\\.")}\\?v=`, "u"), "the desktop starts on the default style's first picture");
    for (const where of ["login", "lock"]) assert.equal(shown[where], DEFAULT_WALLPAPER_URL, `${where} shows the bundled default`);
    for (const where of ["desktop", "login", "lock"]) assert.doesNotMatch(shown[where], REMOTE);
    assert.equal(shown.desktopConfig.type, "dynamic");
    assert.equal(shown.desktopFollow.showing, "theme");
    assert.equal(shown.loginConfig.type, "theme");
    assert.deepEqual(Object.keys(svc.timers), ["desktop:u"], "the desktop's cycle timer only; the login screen keeps its picture");
    assert.deepEqual(fetched, [], "no request to any host");
    assert.deepEqual(saved, [], "nothing written for the default");
  } finally {
    globalThis.fetch = realFetch;
    svc.destroy?.();
  }
});

test("bundled wallpaper: served from the bundled set offline, falling back to the legacy files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-bundled-"));
  try {
    const set = path.join(dir, "appmage-default.webp");
    const legacy = path.join(dir, "default.jpg");
    const candidates = [set, legacy];
    assert.equal(await bundledWallpaperFile("", candidates), null, "nothing bundled: no file, never a remote URL");
    await writeFile(legacy, "LEGACY");
    assert.equal(await bundledWallpaperFile("", candidates), legacy, "an older image keeps its default.jpg");
    await writeFile(set, "OURS");
    assert.equal(await bundledWallpaperFile("", candidates), set, "the default theme's picture wins");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSDesktopInitService: every wallpaper route falls back to the bundled file", async () => {
  const source = await readFile(path.join(here, "..", "src", "server", "services", "OSDesktopInitService.js"), "utf8");
  const starts = ["const resolveWallpaperFile", 'registerHandler("/assets/current-login-wallpaper.jpg"', "registerHandler(DEFAULT_WALLPAPER_URL"];
  for (const start of starts) {
    const at = source.indexOf(start);
    assert.ok(at >= 0, `${start} is served`);
    const next = source.indexOf("registerHandler(", at + start.length);
    const body = source.slice(at, next > at ? next : undefined);
    assert.match(body, /bundledWallpaperFile\(/u, `${start} serves the bundled picture`);
  }
  assert.doesNotMatch(source, /https?:\/\/[^"'`\s]*\.(jpe?g|png|webp)/iu, "no remote picture");
});

test("WallpaperLibrary: the bundled set is a system folder", () => {
  const lib = new WallpaperLibrary({}, { systemDir: "/sys-bg", bundledDirs: ["/bundled"] });
  assert.deepEqual(lib.folders(null, {}).slice(0, 2), ["/bundled", "/sys-bg"]);
});

test("WallpaperLibrary: every bundled style's pictures are system pictures", async () => {
  const local = await new WallpaperLibrary({}, { systemDir: "/nonexistent-bg" }).listLocal(null);
  const names = local.filter((e) => e.origin === "system").map((e) => e.name);
  for (const name of ["orion-aurora.webp", "cobalt-wave.webp", "ice-glass.webp", "ember-horizon.webp", "magenta-ribbons.webp"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("crystal-sky.webp"), "an App Store theme's pictures are not the system's");
});

test("wallpaper routes: a cached picture is sent with its real type, whatever its .jpg name", async () => {
  const { pictureType, sendPicture } = await import("../src/server/helpers/default-wallpaper.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-type-"));
  try {
    const cached = path.join(dir, "current-desktop-wallpaper.jpg");
    await writeFile(cached, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]));
    assert.equal(await pictureType(cached), "image/webp");
    const sent = {};
    await sendPicture({ set: (k, v) => { sent[k] = v; }, sendFile: (f) => { sent.file = f; } }, cached);
    assert.deepEqual(sent, { "Content-Type": "image/webp", file: cached });
    await writeFile(cached, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    assert.equal(await pictureType(cached), "image/png");
    await writeFile(cached, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    assert.equal(await pictureType(cached), "image/jpeg");
    assert.equal(await pictureType(path.join(dir, "missing.jpg")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: Settings offers only intervals the server honours, and only safe-for-work pictures", async () => {
  const { MIN_ROTATION_MS } = await import("../src/server/services/WallpaperService.js");
  const { LOCAL_ROTATION_MIN_MS } = await import("../src/server/helpers/theme-files.js");
  const { BackgroundSelector } = await import("../../settings/src/client/components/panels/helpers/BackgroundSelector.js");
  const selector = await readFile(path.join(here, "..", "..", "settings", "src", "client", "components", "panels", "helpers", "BackgroundSelector.js"), "utf8");
  const shell = { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, k) => String(values[k] ?? "")) };
  const offered = (dc, follow = null) => {
    const picker = new BackgroundSelector({ target: "desktop" });
    picker.follow = follow;
    return [...picker.intervalOptions(shell, dc).matchAll(/<option value="(\d+)"/gu)].map((m) => Number(m[1]));
  };
  // An online source: at most once a day (MIN_ROTATION_MS).
  for (const source of ["wallhaven", "bing", "nasa", "picsum", "folder"]) {
    assert.ok(offered({ source }).length > 0);
    assert.deepEqual(offered({ source }).filter((ms) => ms < MIN_ROTATION_MS), [], `${source}: no interval shorter than the server's minimum`);
  }
  // Follow theme (themes spec §4.1): the theme's own pictures may change every few minutes, a provider theme once a day.
  assert.deepEqual(offered({ source: "theme" }).filter((ms) => ms < LOCAL_ROTATION_MIN_MS), []);
  assert.deepEqual(offered({ source: "theme" }, { provider: { source: "bing" } }).filter((ms) => ms < MIN_ROTATION_MS), []);
  assert.doesNotMatch(selector, /value="110"|Sketchy/u, "no sketchy content option");

  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); };
  const { svc } = freshService();
  try {
    await svc.fetchWallhaven({ purity: "110" });
    await new WallpaperLibrary({}, { fetchImpl: globalThis.fetch }).listOnline({ purity: "110" });
    assert.equal(urls.length, 2);
    for (const url of urls) assert.match(url, /purity=100(&|$)/u, "an old sketchy setting is ignored");
  } finally {
    globalThis.fetch = realFetch;
    svc.destroy?.();
  }
});
