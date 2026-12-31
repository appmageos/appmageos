// An update of a theme, widget or applet that fails or is cut off leaves the installed one as it was. The old folder used to be
// deleted before the new one was in its place, and a theme's pictures before the manifest that names them was written.
// (Apps keep their versions side by side and switch with one write: app-image-packages.test.js.)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService, { THEME_ID, checkTheme } from "../src/server/services/ThemeService.js";
import { isPassing } from "../src/server/helpers/replace-folder.js";
import { BUNDLED_THEMES_DIR } from "../src/server/helpers/theme-files.js";
import { extensionsRoot, installFolder, listInstalled, readInstalled } from "../src/server/desktop/UserExtensions.js";

const picture = (mark) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(32, mark)]);

async function widgets(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "keep-widget-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const version = async (text) => {
    const dir = path.join(home, `source-${text}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "extension.json"), JSON.stringify({ id: "clock", name: "Clock", kind: "widget", entry: "index.html", size: { w: 300, h: 200 } }));
    await writeFile(path.join(dir, "index.html"), `<!doctype html><html><body><p>${text}</p></body></html>`);
    return dir;
  };
  await installFolder(home, await version("one"), { trusted: true });
  const root = extensionsRoot(home);
  return { home, version, root, target: path.join(root, "clock"), html: async () => (await readInstalled(home, "clock")).html };
}

test("a theme can't have the name of a folder that a replacement uses", () => {
  for (const id of ["clock.replaced", "clock.installing", "clock.part", "clock.12.34.part"]) {
    assert.ok(isPassing(id));
    assert.ok(!THEME_ID.test(id), id);
    assert.ok(checkTheme({ id, name: "Clock" }).errors.some((error) => error.startsWith("id:")), id);
  }
  for (const id of ["clock.replaced.again", "replaced", "my.part-2", "orion"]) assert.ok(THEME_ID.test(id) && !isPassing(id), id);
});

test("a widget's update replaces it and leaves nothing behind", async (t) => {
  const it = await widgets(t);
  await installFolder(it.home, await it.version("two"), { trusted: true });
  assert.match(await it.html(), /two/);
  assert.deepEqual(await readdir(it.root), ["clock"]);
});

test("a widget's update cut off between taking the old one away and putting the new one there: the old one is back", async (t) => {
  const it = await widgets(t);
  await rename(it.target, `${it.target}.replaced`);
  await mkdir(`${it.target}.installing`);
  assert.deepEqual((await listInstalled(it.home)).map((item) => [item.id, item.broken]), [["clock", undefined]]);
  assert.match(await it.html(), /one/);
});

test("a widget's update cut off after that: the new one stays, and it can be updated again", async (t) => {
  const it = await widgets(t);
  await rename(it.target, `${it.target}.replaced`);
  await rename(await it.version("two"), it.target);
  await installFolder(it.home, await it.version("three"), { trusted: true });
  assert.match(await it.html(), /three/);
  assert.deepEqual(await readdir(it.root), ["clock"]);
});

async function themes(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "keep-theme-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const userDir = path.join(home, "manifests"), userAssetsDir = path.join(home, "assets");
  const service = () => {
    const svc = Object.create(ThemeService.prototype);
    svc.getDirectories = async () => ({ systemDir: BUNDLED_THEMES_DIR, userDir, userAssetsDir, user: { home } });
    svc.configService = { chownToUser() {} };
    Object.defineProperty(svc, "log", { value: { info() {}, warn() {}, error() {} } });
    return svc;
  };
  const { wallpaper: _w, flagship: _f, default: _d, looksLike: _l, ...look } = JSON.parse(await readFile(path.join(BUNDLED_THEMES_DIR, "orion", "theme.json"), "utf8"));
  /** Each version has a picture of its own name, as in a real update. */
  const install = async (svc, name, mark, options = {}) => {
    const assetsDir = path.join(home, `source-${name}`);
    await mkdir(assetsDir, { recursive: true });
    if (mark) await writeFile(path.join(assetsDir, `${name}.webp`), picture(mark));
    return svc.installTheme({ ...look, schemaVersion: 2, id: "dusk", name,
      ...(mark ? { wallpaper: { kind: "images", mode: "single", items: [{ id: "a", name: "A", file: `${name}.webp`, licence: "CC0-1.0" }] } } : {}) }, { assetsDir, ...options });
  };
  const works = async (svc, name, mark) => {
    assert.equal((await svc.getTheme("dusk")).name, name);
    const file = await svc.themeAssetFile("dusk", `${name}.webp`);
    assert.deepEqual(await readFile(file), picture(mark));
    assert.deepEqual((await readdir(userAssetsDir)).filter((entry) => entry !== "dusk"), []);
  };
  const first = service();
  await install(first, "one", 1);
  return { service, first, install, works, folder: path.join(userAssetsDir, "dusk") };
}

test("a theme's update whose manifest can't be written (disk full): the old theme keeps its pictures", async (t) => {
  const it = await themes(t);
  await it.works(it.first, "one", 1);
  const full = { packages: { dataHome() { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); } } };
  await assert.rejects(it.install(it.first, "two", 2, full), { code: "ENOSPC" });
  await assert.rejects(it.install(it.first, "three", 0, full), { code: "ENOSPC" }, "also one that has no pictures");
  await it.works(it.first, "one", 1);
  await it.works(it.service(), "one", 1);
});

test("a theme's update that is cut off: the manifest on disk keeps the pictures it names", async (t) => {
  const it = await themes(t);
  // New pictures in place, old manifest: back to the old ones.
  await rename(it.folder, `${it.folder}.replaced`);
  await mkdir(it.folder);
  await writeFile(path.join(it.folder, "two.webp"), picture(2));
  await it.works(it.service(), "one", 1);
  // Everything written, only the clean-up is missing: the new ones stay.
  await mkdir(`${it.folder}.replaced`);
  await writeFile(path.join(`${it.folder}.replaced`, "zero.webp"), picture(0));
  await it.works(it.service(), "one", 1);
  await it.install(it.service(), "two", 2);
  await it.works(it.service(), "two", 2);
});
