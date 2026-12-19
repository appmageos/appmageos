// Settings › Background opens fast (themes spec §3.1; reported 2026-12-16: opening Settings
// to change the background took a long time and the wallpaper images loaded very slowly).
//   - pickers get a small, versioned thumbnail per picture, never the 3840 px original
//   - one ffmpeg run per picture, whatever the number of requests; cached by path + size + mtime
//   - the route sends the thumbnail with a cache-for-good header when the URL is versioned
//   - the manifests are scanned once, not again for every set and every picture request
//   - no synchronous file system calls on these paths
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService from "../src/server/services/ThemeService.js";
import { BUNDLED_THEMES_DIR, STORE_THEMES_DIR, themeFiles, wallpaperItems } from "../src/server/helpers/theme-files.js";
import { THUMB_MAX_BYTES, THUMB_WIDTH, ThumbnailStore, makeThumbnail, shippedThumbRel, syncShippedThumbs, themeAssetHandler } from "../src/server/helpers/theme-thumbnails.js";

const quiet = { info() {}, warn() {}, error() {} };
const here = path.dirname(new URL(import.meta.url).pathname);

async function themeService({ thumbRoot, make } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "theme-thumbs-"));
  const svc = Object.create(ThemeService.prototype);
  svc.getDirectories = async () => ({
    systemDir: BUNDLED_THEMES_DIR, storeDir: STORE_THEMES_DIR,
    userDir: path.join(home, ".config", "appmage", "themes"),
    userAssetsDir: path.join(home, ".local", "share", "appmage", "themes"),
    user: { home, username: "me" },
  });
  svc.configService = { getSettings: async () => ({}), saveSettings: async () => {}, chownToUser() {} };
  svc._thumbnails = new ThumbnailStore({ root: thumbRoot || path.join(home, "thumbs"), ...(make ? { make } : {}) });
  Object.defineProperty(svc, "log", { value: quiet });
  return { svc, home };
}

/** A fake ffmpeg: counts runs and writes a small file. */
function fakeMake() {
  const made = [];
  const make = async (source, dest) => {
    made.push(source);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(dest, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(16)]));
    return dest;
  };
  return { make, made };
}

const fakeRes = () => {
  const res = { headers: {}, code: 200, sent: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.code = code; return this; },
    send(body) { this.sent = body; return this; },
    sendFile(file) { this.sent = file; return this; } };
  return res;
};

test("every picker item has a small, versioned thumbnail URL; choosing still stores the picture", async () => {
  const { svc } = await themeService();
  const { sets } = await svc.listWallpaperSets({ activeId: "orion" });
  assert.ok(sets.length >= 5 && sets[0].themeId === "orion");
  for (const item of sets.flatMap((set) => set.items)) {
    assert.match(item.url, /^\/assets\/themes\/[a-z0-9.-]+\/wallpapers\/[^?]+$/u, "url is the picture, unversioned (stored choices keep matching)");
    assert.match(item.thumb, /^\/assets\/themes\/[a-z0-9.-]+\/wallpapers\/[^?]+\?thumb=1&v=[0-9a-z]+-[0-9a-z]+$/u);
    assert.ok(item.thumb.startsWith(item.url), "the thumbnail is of that picture");
  }
});

test("the manifests are scanned once for a whole Background open, and again only after a change", async () => {
  const { svc, home } = await themeService();
  const first = await svc.scanThemes();
  await svc.listWallpaperSets({ activeId: "orion" });
  for (const item of wallpaperItems((await svc.getTheme("orion")))) await svc.themeAssetFile("orion", item.file);
  assert.equal(await svc.scanThemes(), first, "no re-scan for every set and every picture request");
  // A theme installed by hand into the person's folder (a rename inside it) is seen.
  const userDir = path.join(home, ".config", "appmage", "themes");
  const look = structuredClone(await svc.getTheme("orion"));
  delete look.wallpaper; delete look.default; delete look.flagship;
  await svc.installTheme({ ...look, id: "dusk", name: "Dusk" });
  const after = await svc.scanThemes();
  assert.notEqual(after, first, "install drops the scan");
  assert.ok((await svc.listThemes()).some((t) => t.id === "dusk"));
  await writeFile(path.join(userDir, "noon.json"), JSON.stringify({ ...look, id: "noon", name: "Noon" }));
  const future = new Date(Date.now() + 5000);
  await utimes(userDir, future, future);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // a scan is trusted for a second
  assert.ok((await svc.listThemes()).some((t) => t.id === "noon"), "a change in the folder is seen without a restart");
  // Callers get copies: changing one never changes the cache.
  const theme = await svc.getTheme("orion");
  theme.tokens = null;
  assert.ok((await svc.getTheme("orion")).tokens, "getTheme hands out a copy");
  await rm(home, { recursive: true, force: true });
});

/** Installs a v2 theme (two real pictures) for the person, from a folder. */
async function installDusk(svc) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "theme-thumbs-pkg-"));
  await mkdir(path.join(dir, "wallpapers"));
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
  await writeFile(path.join(dir, "wallpapers", "day.webp"), webp);
  await writeFile(path.join(dir, "wallpapers", "night.webp"), webp);
  const look = structuredClone(await svc.getTheme("orion"));
  delete look.wallpaper; delete look.default; delete look.flagship;
  await svc.installTheme({ ...look, schemaVersion: 2, id: "dusk", name: "Dusk", wallpaper: { kind: "images", mode: "single", items: [
    { id: "dusk-day", name: "Dusk Day", file: "wallpapers/day.webp", licence: "CC0-1.0" },
    { id: "dusk-night", name: "Dusk Night", file: "wallpapers/night.webp", licence: "CC0-1.0" },
  ] } }, { assetsDir: dir });
  return dir;
}

test("bundled themes ship fresh thumbnails: served as they are, no ffmpeg on the device", async () => {
  const { make, made } = fakeMake();
  const { svc, home } = await themeService({ make });
  for (const { id, dir } of (await svc.listThemes()).filter((t) => t.readOnly && t.wallpapers)) {
    const rels = themeFiles(await svc.getTheme(id)).filter((f) => f.kind === "picture").map((f) => f.rel);
    assert.deepEqual(await syncShippedThumbs(dir, rels, { check: true }), [], `${id}: run \`just theme-thumbs\``);
    for (const rel of rels) {
      const file = await svc.themeThumbnailFile(id, rel);
      assert.equal(file, path.join(dir, shippedThumbRel(rel)), `${id}/${rel}: the shipped thumbnail`);
      assert.ok((await stat(file)).size <= THUMB_MAX_BYTES);
    }
  }
  assert.equal(made.length, 0, "nothing is made for a bundled theme");
  await rm(home, { recursive: true, force: true });
});

test("an installed theme's thumbnail is made once per picture, whatever the number of requests, and only for listed pictures", async () => {
  const { make, made } = fakeMake();
  const { svc, home } = await themeService({ make });
  const pkg = await installDusk(svc);
  const rel = "wallpapers/day.webp";
  const results = await Promise.all(Array.from({ length: 6 }, () => svc.themeThumbnailFile("dusk", rel)));
  assert.equal(made.length, 1, "one ffmpeg run for six requests");
  assert.ok(results.every((file) => file === results[0] && file.startsWith(path.join(home, "thumbs", "dusk"))));
  assert.equal(await svc.themeThumbnailFile("dusk", rel), results[0]);
  assert.equal(made.length, 1, "the cached thumbnail is reused");
  assert.equal(await svc.themeThumbnailFile("dusk", "wallpapers/not-listed.webp"), null);
  assert.equal(await svc.themeThumbnailFile("dusk", "../orion/theme.json"), null);
  assert.equal(await svc.themeThumbnailFile("no-such-theme", rel), null);
  // Removing the theme takes its thumbnails.
  assert.equal(await svc.removeTheme("dusk"), true);
  assert.equal(await stat(path.join(home, "thumbs", "dusk")).catch(() => null), null);
  await rm(home, { recursive: true, force: true });
  await rm(pkg, { recursive: true, force: true });
});

test("a changed picture gets a new thumbnail; at most two are made at a time; forget removes a theme's", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "theme-thumbs-store-"));
  let running = 0, peak = 0, runs = 0;
  const store = new ThumbnailStore({ root, make: async (source, dest) => {
    running += 1; runs += 1; peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeFile(dest, "x");
    running -= 1;
  } });
  const sources = [];
  for (let i = 0; i < 6; i += 1) {
    const file = path.join(root, `src-${i}.webp`);
    await writeFile(file, `picture ${i}`);
    sources.push(file);
  }
  await Promise.all(sources.map((file, i) => store.thumbnail("dusk", `wallpapers/${i}.webp`, file)));
  assert.equal(runs, 6);
  assert.ok(peak <= 2, `never more than two ffmpeg processes (saw ${peak})`);
  const before = await store.thumbnail("dusk", "wallpapers/0.webp", sources[0]);
  await writeFile(sources[0], "a new picture, longer");
  const after = await store.thumbnail("dusk", "wallpapers/0.webp", sources[0]);
  assert.notEqual(after, before, "a replaced picture is not served its old thumbnail");
  await store.forget("dusk");
  assert.equal(await stat(path.join(root, "dusk")).catch(() => null), null);
  await rm(root, { recursive: true, force: true });
});

test("the route sends the thumbnail, cached for good when versioned; the full picture otherwise; 404 for others", async () => {
  const { make } = fakeMake();
  const { svc, home } = await themeService({ make });
  const handler = themeAssetHandler(async () => svc);
  const rel = wallpaperItems(await svc.getTheme("orion"))[0].file;
  const thumbRes = fakeRes();
  await handler({ params: { id: "orion", rel }, query: { thumb: "1", v: "abc" } }, thumbRes);
  assert.equal(thumbRes.code, 200);
  assert.equal(thumbRes.sent, path.join(BUNDLED_THEMES_DIR, "orion", shippedThumbRel(rel)), "the small picture is sent");
  assert.equal(thumbRes.headers["Cache-Control"], "public, max-age=31536000, immutable");
  const fullRes = fakeRes();
  await handler({ params: { id: "orion", rel }, query: {} }, fullRes);
  assert.equal(fullRes.sent, path.join(BUNDLED_THEMES_DIR, "orion", rel));
  assert.equal(fullRes.headers["Cache-Control"], "public, max-age=3600");
  // An installed theme whose thumbnail cannot be made (no ffmpeg) still shows its picture.
  const failing = await themeService({ make: async () => { throw new Error("no ffmpeg"); } });
  const pkg = await installDusk(failing.svc);
  const fallbackRes = fakeRes();
  await themeAssetHandler(async () => failing.svc)({ params: { id: "dusk", rel: "wallpapers/day.webp" }, query: { thumb: "1" } }, fallbackRes);
  assert.ok(fallbackRes.sent.endsWith(path.join("dusk", "wallpapers", "day.webp")), "no thumbnail: the picture still shows");
  const missing = fakeRes();
  await handler({ params: { id: "orion", rel: "theme.json" }, query: { thumb: "1" } }, missing);
  assert.equal(missing.code, 404);
  const shippedIndex = fakeRes();
  await handler({ params: { id: "orion", rel: "thumbs/index.json" }, query: {} }, shippedIndex);
  assert.equal(shippedIndex.code, 404, "only manifest paths are served");
  await rm(home, { recursive: true, force: true });
  await rm(failing.home, { recursive: true, force: true });
  await rm(pkg, { recursive: true, force: true });
});

const hasFfmpeg = await new Promise((resolve) => execFile("ffmpeg", ["-hide_banner", "-encoders"], (error, stdout) => resolve(!error && /libwebp/u.test(stdout))));

/** A WebP's width from its header (lossy VP8 or lossless VP8L). */
const webpWidth = (bytes) => (bytes.toString("latin1", 12, 16) === "VP8 " ? bytes.readUInt16LE(26) & 0x3fff
  : bytes.toString("latin1", 12, 16) === "VP8L" ? (bytes.readUInt32LE(21) & 0x3fff) + 1 : null);

test("perf guard: every shipped thumbnail is small (width and bytes capped), 30 of them well under the cost of one wallpaper", async () => {
  const { svc } = await themeService();
  let total = 0, biggestPicture = 0;
  for (const { id, dir } of (await svc.listThemes()).filter((t) => t.readOnly && t.wallpapers)) {
    for (const item of wallpaperItems(await svc.getTheme(id))) {
      const bytes = await readFile(path.join(dir, shippedThumbRel(item.file)));
      assert.ok(bytes.length <= THUMB_MAX_BYTES, `${id}/${item.file}: ${bytes.length} bytes`);
      const width = webpWidth(bytes);
      assert.ok(width && width <= THUMB_WIDTH, `${id}/${item.file}: ${width} px wide`);
      total += bytes.length;
      biggestPicture = Math.max(biggestPicture, (await stat(path.join(dir, item.file))).size);
    }
  }
  assert.ok(total < biggestPicture, `all thumbnails (${total} B) weigh less than one full picture (${biggestPicture} B)`);
});

test("perf guard: the encoder settings make a small thumbnail from a real 4K picture", { skip: !hasFfmpeg && "ffmpeg with libwebp is not installed here" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "theme-thumbs-real-"));
  const orion = JSON.parse(await readFile(path.join(BUNDLED_THEMES_DIR, "orion", "theme.json"), "utf8"));
  const source = path.join(BUNDLED_THEMES_DIR, "orion", wallpaperItems(orion)[0].file);
  const file = await makeThumbnail(source, path.join(root, "t.webp"));
  const bytes = await readFile(file);
  assert.ok(bytes.length <= THUMB_MAX_BYTES && webpWidth(bytes) === THUMB_WIDTH, `${bytes.length} B, ${webpWidth(bytes)} px`);
  await rm(root, { recursive: true, force: true });
});

test("no synchronous file system calls on the theme and wallpaper paths", async () => {
  for (const rel of ["src/server/helpers/theme-thumbnails.js", "src/server/helpers/theme-files.js", "src/server/helpers/default-wallpaper.js", "src/server/services/ThemeService.js"]) {
    const source = await readFile(path.join(here, "..", rel), "utf8");
    assert.doesNotMatch(source, /\b(?:readFileSync|writeFileSync|statSync|existsSync|readdirSync|mkdirSync|spawnSync|execSync|execFileSync)\b/u, rel);
  }
});
