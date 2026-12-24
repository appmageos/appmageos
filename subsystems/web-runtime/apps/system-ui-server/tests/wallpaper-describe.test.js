// "Change my wallpaper to something calm and dark" put a light picture on screen (2026-12-09):
// the change took no description, so the Assistant chose blind and then explained its own
// internals. Wallpapers are now measured from their pixels and a description picks only a
// picture whose look matches -- or says nothing matched.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import WallpaperService from "../src/server/services/WallpaperService.js";
import WallpaperLibrary, { decodeThumbnail } from "../src/server/helpers/WallpaperLibrary.js";
import { analyzePixels, chooseMatch, describeTraits, parseDescription } from "../src/server/helpers/wallpaper-traits.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

/** RGB24 pixels from a function of the pixel index. */
function pixels(n, colourAt) {
  const buf = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i += 1) buf.set(colourAt(i), i * 3);
  return buf;
}
// A picture with gentle texture (a flat single colour is a placeholder, not a wallpaper).
const textured = (rgb, n = 48 * 27) => pixels(n, (i) => rgb.map((v) => Math.max(0, Math.min(255, v + ((i % 5) - 2) * 9))));
const solid = (rgb) => textured(rgb);
const flat = (rgb) => pixels(48 * 27, () => rgb);
const RAINBOW = [[255, 40, 40], [255, 200, 0], [40, 220, 60], [0, 160, 255], [230, 60, 255], [255, 120, 0]];
const rainbow = () => pixels(48 * 27, (i) => RAINBOW[Math.floor(i / 7) % RAINBOW.length]);

test("pixels are measured: luminance, calm/colourful and colour names", () => {
  const night = analyzePixels(solid([10, 20, 60]));
  assert.ok(night.luminance < 0.1, `dark navy luminance ${night.luminance}`);
  assert.deepEqual(describeTraits(night).slice(0, 2), ["dark", "calm"]);
  assert.ok(describeTraits(night).includes("blue"));
  const party = analyzePixels(rainbow());
  assert.ok(party.colourfulness >= 50, `rainbow colourfulness ${party.colourfulness}`);
  assert.ok(describeTraits(party).includes("colourful"));
  assert.ok(!describeTraits(party).includes("calm"));
  const snow = analyzePixels(solid([235, 238, 240]));
  assert.ok(describeTraits(snow).includes("light") && describeTraits(snow).includes("monochrome"));
});

test("a description is read into the traits it names; filler words are dropped", () => {
  const calmDark = parseDescription("Change my wallpaper to something calm and dark");
  assert.equal(calmDark.tone, "dark");
  assert.equal(calmDark.energy, "calm");
  assert.deepEqual(calmDark.words, []);
  const bright = parseDescription("something bright and colourful");
  assert.equal(bright.tone, "bright");
  assert.equal(bright.energy, "vivid");
  const subject = parseDescription("a blue galaxy");
  assert.deepEqual(subject.colours, ["blue"]);
  assert.deepEqual(subject.subjects, ["space"]);
});

const candidate = (picture, rgb, tags = []) => ({ picture, origin: "system", traits: analyzePixels(Buffer.isBuffer(rgb) ? rgb : solid(rgb)), tags });

test("only a picture meeting every trait is chosen, never the current one", () => {
  const pool = [
    candidate("/w/beach-noon.jpg", [245, 230, 200]),
    candidate("/w/night-a.jpg", [12, 18, 40]),
    candidate("/w/night-b.jpg", [25, 25, 30]),
    candidate("/w/party.jpg", rainbow()),
  ];
  const want = parseDescription("calm and dark");
  for (let i = 0; i < 20; i += 1) {
    const { pick } = chooseMatch(pool, want, { current: "/w/night-a.jpg" });
    assert.equal(pick.picture, "/w/night-b.jpg");
  }
  assert.equal(chooseMatch(pool, parseDescription("bright and colourful")).pick.picture, "/w/party.jpg");
  // A flat black placeholder is dark and calm, but not a wallpaper unless plain was asked for.
  const withPlaceholder = [candidate("/w/default.png", flat([0, 0, 0])), candidate("/w/beach.jpg", [245, 230, 200])];
  assert.equal(chooseMatch(withPlaceholder, want).pick, null);
  assert.equal(chooseMatch(withPlaceholder, parseDescription("plain black")).pick.picture, "/w/default.png");
  const none = chooseMatch(pool, parseDescription("green and dark"));
  assert.equal(none.pick, null);
  assert.ok(none.closest.fit.unmet.length > 0);
});

const user = { username: "u", home: "/home/u" };
function serviceWith(library, initial = { config: { type: "dynamic", dynamicConfig: { source: "wallhaven" } }, resolved: "/assets/current-desktop-wallpaper.jpg", picture: "https://w.example/old.jpg" }) {
  const store = { "wallpaper-state": structuredClone(initial) };
  const appServer = {
    io: { emit() {} },
    getService: async (name) => name === "OSConfigurationService" ? {
      getSettings: async (key) => structuredClone(store[key] || {}),
      saveSettings: async (key, value) => { store[key] = structuredClone(value); },
      loginScreen: { own: true },
      getSystemWallpaperState: async () => ({}),
    } : { getCurrentUser: () => user },
  };
  const startup = WallpaperService.prototype.initializeTimersOnStartup;
  WallpaperService.prototype.initializeTimersOnStartup = async () => {};
  const svc = new WallpaperService(appServer, {});
  WallpaperService.prototype.initializeTimersOnStartup = startup;
  svc._library = library;
  svc.setupTimerForTarget = async () => {};
  // Undescribed, the old path would show this light picture.
  svc.pickPicture = async () => "https://w.example/light-blind-pick.jpg";
  const copied = [];
  svc.cachePicture = async (picture) => { copied.push(picture); return true; };
  return { svc, store, copied };
}

/** A library over fixed pictures with injected pixels (no disk, no network). */
function fakeLibrary(entries) {
  const lib = new WallpaperLibrary({}, { decode: async (src) => entries.find((e) => e.picture === src || e.thumb === src)?.rgb });
  lib.listLocal = async () => entries.filter((e) => e.origin !== "online").map(({ rgb, ...e }) => ({ ...e }));
  lib.listOnline = async () => entries.filter((e) => e.origin === "online").map(({ rgb, ...e }) => ({ ...e }));
  lib.measureOne = async (entry) => analyzePixels(entries.find((e) => e.picture === entry.picture).rgb);
  lib.loadCache = async () => ({ file: null, entries: new Map(), dirty: false });
  lib.stampOf = async () => "fixed";
  return lib;
}

test("WallpaperRpc's change honours a description and reports the chosen look", async () => {
  const library = fakeLibrary([
    { picture: "/usr/share/backgrounds/default.jpg", origin: "system", rgb: solid([230, 225, 215]), tags: [] },
    { picture: "https://w.example/full/dark1.jpg", thumb: "t1", origin: "online", rgb: solid([14, 16, 28]), tags: [] },
    { picture: "https://w.example/full/vivid.jpg", thumb: "t2", origin: "online", rgb: rainbow(), tags: [] },
  ]);
  const { svc, store, copied } = serviceWith(library);
  const dark = await svc.changeDesktopNow(user, { match: "something calm and dark" });
  assert.equal(dark.changed, true);
  assert.equal(dark.picture, "https://w.example/full/dark1.jpg");
  assert.ok(dark.chosen.luminance < 0.3);
  assert.ok(dark.looks.includes("dark") && dark.looks.includes("calm"));
  assert.deepEqual(copied, ["https://w.example/full/dark1.jpg"]);
  assert.equal(store["wallpaper-state"].picture, "https://w.example/full/dark1.jpg");
  assert.ok((await svc.getWallpapers()).desktopLooks.includes("dark"));

  const bright = await svc.changeDesktopNow(user, { match: "bright and colourful" });
  assert.equal(bright.changed, true);
  assert.equal(bright.picture, "https://w.example/full/vivid.jpg");

  const none = await svc.changeDesktopNow(user, { match: "pink and light" });
  assert.equal(none.changed, false);
  assert.match(none.reason, /nothing matched "pink and light"/u);
  assert.equal(store["wallpaper-state"].picture, "https://w.example/full/vivid.jpg", "nothing changed");
  svc.destroy();
});

test("findWallpapers lists the library with its measured look, filtered by a description", async () => {
  const library = fakeLibrary([
    { picture: "/home/u/Pictures/Wallpapers/forest-night.jpg", origin: "yours", rgb: solid([10, 40, 20]), tags: ["forest", "night", "nature"] },
    { picture: "/usr/share/backgrounds/default.jpg", origin: "system", rgb: solid([230, 225, 215]), tags: [] },
  ]);
  const { svc } = serviceWith(library);
  const all = await svc.findWallpapers(user, {});
  assert.equal(all.wallpapers.length, 2);
  assert.ok(all.wallpapers.every((w) => typeof w.luminance === "number" && Array.isArray(w.looks)));
  const dark = await svc.findWallpapers(user, { match: "dark nature" });
  assert.deepEqual(dark.wallpapers.map((w) => w.picture), ["/home/u/Pictures/Wallpapers/forest-night.jpg"]);
  svc.destroy();
});

test("the Assistant's `wallpaper change calm dark` passes the description to the API", async () => {
  const out = await createCommandRegistry().resolve({ cmd: "wallpaper change calm and dark" });
  assert.deepEqual(out.ops?.[0], { tool: "os_rpc_call", args: { method: "WallpaperRpc.changeDesktopWallpaper", params: { match: "calm and dark" } } });
  const plain = await createCommandRegistry().resolve({ cmd: "wallpaper change" });
  assert.deepEqual(plain.ops?.[0].args.params, {});
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
test("user-added pictures are decoded from disk, measured once and cached", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wp-lib-"));
  const system = path.join(home, "system");
  await mkdir(system, { recursive: true });
  await mkdir(path.join(home, "Pictures", "Wallpapers"), { recursive: true });
  const ppm = (rgb) => Buffer.concat([Buffer.from("P6\n64 36\n255\n"), pixels(64 * 36, (i) => rgb.map((v) => Math.max(0, Math.min(255, v + (((i % 64) >> 3) - 4) * 6))))]);
  const dark = path.join(home, "Pictures", "Wallpapers", "deep-ocean.png");
  const light = path.join(system, "paper.png");
  for (const [file, rgb] of [[dark, [5, 20, 45]], [light, [240, 240, 235]]]) {
    const src = `${file}.ppm`;
    await writeFile(src, ppm(rgb));
    assert.equal(spawnSync("ffmpeg", ["-v", "error", "-y", "-i", src, file]).status, 0);
    await rm(src);
  }
  let decodes = 0;
  const lib = new WallpaperLibrary({}, { systemDir: system, bundledDirs: [], decode: (src) => { decodes += 1; return decodeThumbnail(src); } });
  const u = { username: "t", home };
  const first = await lib.match(u, parseDescription("calm dark"), { online: false });
  assert.equal(first.pick.picture, dark);
  assert.ok(first.pick.tags.includes("ocean"), "the file name's subject is a tag");
  assert.ok(first.pick.traits.luminance < 0.15, `measured ${first.pick.traits.luminance}`);
  assert.equal(decodes, 2);
  const again = new WallpaperLibrary({}, { systemDir: system, bundledDirs: [], decode: (src) => { decodes += 1; return decodeThumbnail(src); } });
  await again.match(u, parseDescription("light"), { online: false });
  assert.equal(decodes, 2, "the second library read the traits from the cache file");
  await rm(home, { recursive: true, force: true });
});
