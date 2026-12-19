// Reported 2026-12-07: the store's Water Tracker opened with a native titlebar that had
// no icon (and no window buttons: shell external_app.rs tests), and its store listing had no
// icon or screenshots.
//   - an app's own icon file travels in its signed package, is installed next to app.json and is
//     what the registry, the dock and the window frame show (creations/AppIcons.js);
//   - launching an installed or web app names an image file for the native frame;
//   - publishing sends a listing icon and screenshots: the named files, the run check's, or a
//     capture of the app's window; with none it stops with SCREENSHOTS_NEEDED and asks.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPackage, findMkfs, readEnvelope } from "../src/server/creations/AppImage.js";
import { checkManifest, installPackageFile, listPackages, registryEntries } from "../src/server/creations/AppPackages.js";
import { fsverityDigestOfFile } from "../src/server/creations/FsVerity.js";
import AppStoreService from "../src/server/services/AppStoreService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { storeRecord } from "../src/server/services/app-center/StoreSource.js";

const verity = { enable: (file) => fsverityDigestOfFile(file), measure: (file) => fsverityDigestOfFile(file), commit: async () => {} };
const skip = (await findMkfs().then(() => true, () => false)) ? false : "mkfs.erofs (erofs-utils) is not installed";
const ID = "local.test.IconWater";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M8 1c3 4 5 7 5 9a5 5 0 0 1-10 0c0-2 2-5 5-9z" fill="#3b9"/></svg>';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

function keyPair(name = "Asha") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicRaw: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), name };
}

async function appFolder(root, { icon = "icon.svg", svg = SVG } = {}) {
  const folder = path.join(root, "creation");
  await mkdir(folder, { recursive: true });
  const manifest = { schemaVersion: 1, id: ID, kind: "web", name: "Icon Water", url: "https://water.example.org/", permissions: [], ...(icon ? { icon } : {}) };
  await writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id: ID, name: "Icon Water", request: "a water app" }));
  if (svg) await writeFile(path.join(folder, "icon.svg"), svg);
  return { folder, manifest };
}

test("app.json may name its own icon file; nothing outside the package", () => {
  const base = { id: ID, kind: "web", name: "W", url: "https://water.example.org/" };
  assert.deepEqual(checkManifest({ ...base, icon: "icon.svg" }).errors, []);
  assert.deepEqual(checkManifest({ ...base, icon: "assets/icon.png" }).errors, []);
  for (const icon of ["../icon.svg", "/etc/icon.png", "icon.gif"]) assert.equal(checkManifest({ ...base, icon }).errors.length, 1, icon);
});

test("the icon travels in the signed package, is installed and is what the registry shows", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-icon-"));
  try {
    const { folder, manifest } = await appFolder(dir);
    const built = await buildPackage({ folder, out: path.join(dir, "out"), id: ID, kind: "web", name: "Icon Water", version: "1.0.0", manifest, signer: keyPair() });
    const { envelope } = await readEnvelope(built.file);
    assert.equal(envelope.body.icon.type, "image/svg+xml");
    assert.equal(Buffer.from(envelope.body.icon.data, "base64").toString(), SVG);
    const home = path.join(dir, "home");
    await installPackageFile({ home, file: built.file, trust: "store", verity });
    const [app] = await listPackages(home);
    assert.ok(path.isAbsolute(app.icon) && app.icon.endsWith(path.join(ID, "versions", "1", "icon.svg")), app.icon);
    assert.equal(await readFile(app.icon, "utf8"), SVG);
    assert.equal((await registryEntries(home))[0].icon, app.icon);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an icon with script, or a missing icon file, is refused when packaging", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-icon-bad-"));
  try {
    const evil = await appFolder(path.join(dir, "a"), { svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>' });
    await assert.rejects(() => buildPackage({ folder: evil.folder, out: path.join(dir, "out"), id: ID, kind: "web", name: "x", version: "1.0.0", manifest: evil.manifest }), (e) => e.code === "INVALID_PACKAGE" && /script/u.test(e.message));
    const missing = await appFolder(path.join(dir, "b"), { svg: null });
    await assert.rejects(() => buildPackage({ folder: missing.folder, out: path.join(dir, "out"), id: ID, kind: "web", name: "x", version: "1.0.0", manifest: missing.manifest }), (e) => e.code === "INVALID_PACKAGE" && /icon\.svg/u.test(e.message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("launching an installed or web app names an image file for its native frame", async () => {
  const emitted = [];
  const icons = { "/home/a/icon.svg": "/home/a/icon.svg", "application-x-executable": "/usr/share/icons/Adwaita/application-x-executable.svg" };
  const registry = Object.create(DesktopAppRegistryService.prototype);
  registry.appServer = { getService: async (name) => (name === "IconService" ? { resolveIcon: async (n) => icons[n] || null } : null), io: { emit: (event, data) => emitted.push({ event, data }) } };
  const apps = [{ id: ID, name: "Icon Water", icon: "/home/a/icon.svg", launchMode: "external" }, { id: "local.test.Glyph", name: "Glyph", icon: "droplet", launchMode: "web", url: "https://g.example.org/" }];
  registry.getApps = async () => apps;
  registry.noteRecentFile = () => {};
  await registry.launchApp(ID);
  await registry.launchApp("local.test.Glyph");
  assert.equal(emitted[0].data.iconPath, "/home/a/icon.svg");
  // A Bootstrap glyph name is not an image GTK can draw: the generic app icon instead of nothing.
  assert.equal(emitted[1].data.iconPath, icons["application-x-executable"]);
});

/** AppStoreService wired to a temp project, a stand-in portal and stand-in packaging. */
async function publisher({ installed = true, checkShots = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-listing-"));
  const home = path.join(dir, "home");
  const projectRoot = path.join(home, "projects", "app-icon-water");
  const { folder, manifest } = await appFolder(projectRoot);
  if (checkShots) { await mkdir(path.join(projectRoot, "artifacts", "check"), { recursive: true }); await writeFile(path.join(projectRoot, "artifacts", "check", "light.png"), PNG); }
  const signer = keyPair();
  const built = await buildPackage({ folder, out: path.join(projectRoot, "packages"), id: ID, kind: "web", name: "Icon Water", version: "1.0.0", manifest, signer });
  if (installed) await installPackageFile({ home, file: built.file, trust: "local", verity });
  const submitted = [];
  const captured = [];
  const store = new AppStoreService({ getService: async (name) => { throw new Error(`no ${name}`); } });
  store.creations = async () => ({ creationFolder: async () => ({ projectId: "app-icon-water", projectRoot, folder }), home: () => home });
  store.dataHome = async () => home;
  store.packages = async () => ({ package: async () => ({ ok: true, ...built, version: "1.0.0" }), signer: async () => signer });
  store.ensurePublisherKey = async () => ({ result: { ok: true, registered: false }, signer });
  store.chooseVersion = async () => "1.0.0";
  store.captureOverride = async (appId) => { captured.push(appId); return JPEG.toString("base64"); };
  store._portal = { rpc: async (method, params) => {
    if (method === "StoreRpc.submit") { submitted.push(params); return { submissionId: "s1", appId: ID, version: "1.0.0", status: "in-review", problems: [] }; }
    return {};
  } };
  store.rememberSubmission = async () => {};
  return { dir, home, store, submitted, captured };
}

test("publish sends the package's icon and a capture of the app's window when nothing else exists", { skip }, async () => {
  const { dir, store, submitted, captured } = await publisher();
  try {
    const result = await store.publish({ project: "app-icon-water" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(captured, [ID]);
    const { listing } = submitted[0];
    assert.equal(listing.icon.type, "image/svg+xml");
    assert.equal(Buffer.from(listing.icon.data, "base64").toString(), SVG);
    assert.deepEqual(listing.screenshots, [JPEG.toString("base64")]);
    assert.deepEqual(result.listing, { screenshots: 1, icon: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publish uses the run check's screenshots and tops them up with the app's window, or the person's named files (only from their home)", { skip }, async () => {
  const withCheck = await publisher({ checkShots: true });
  try {
    await withCheck.store.publish({ project: "app-icon-water" });
    // the check's picture first, then the app's window, toward the store's three (s09 test VM, 2026-12-11)
    assert.deepEqual(withCheck.submitted[0].listing.screenshots, [PNG.toString("base64"), JPEG.toString("base64")]);
    assert.deepEqual(withCheck.captured, [ID]);
    const named = path.join(withCheck.home, "shot.jpg");
    await writeFile(named, JPEG);
    await withCheck.store.publish({ project: "app-icon-water", screenshots: ["~/shot.jpg"] });
    assert.deepEqual(withCheck.submitted[1].listing.screenshots, [JPEG.toString("base64")]);
    const outside = await withCheck.store.publish({ project: "app-icon-water", screenshots: ["/etc/hostname"] });
    assert.equal(outside.code, "INVALID_COMMAND_INPUT");
    assert.equal(withCheck.submitted.length, 2, "nothing sent for a refused screenshot");
  } finally {
    await rm(withCheck.dir, { recursive: true, force: true });
  }
});

test("with no screenshot to send, publish stops and asks for them instead of submitting", { skip }, async () => {
  const { dir, store, submitted } = await publisher({ installed: false });
  try {
    const result = await store.publish({ project: "app-icon-water" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "SCREENSHOTS_NEEDED");
    assert.match(result.next, /screenshots/u);
    assert.equal(submitted.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("App Center shows the listing's own icon, else the kind's glyph", () => {
  const base = { id: ID, name: "W", version: "1.0.0", screenshots: ["https://p/x/0.png"] };
  assert.equal(storeRecord({ ...base, kind: "app", icon: "https://p/x/icon.svg" }).icon, "https://p/x/icon.svg");
  const widget = storeRecord({ ...base, kind: "widget" });
  assert.equal(widget.icon, null, "not the first screenshot");
  assert.equal(widget.iconName, "columns-gap");
});

test("an experience's listing screenshot is a capture of it running; none asks for screenshots", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-exp-"));
  try {
    const store = new AppStoreService({ getService: async () => { throw new Error("none"); } });
    store.creations = async () => ({ home: () => dir });
    const captured = [];
    store.captureOverride = async (id) => { captured.push(id); return JPEG.toString("base64"); };
    const input = { projectRoot: dir, projectId: "experience-aquarium", kind: "experience", appId: "aquarium", creation: { id: "aquarium", kind: "experience" }, folder: dir };
    assert.deepEqual(await store.listingScreenshots(input), [JPEG.toString("base64")]);
    assert.deepEqual(captured, ["aquarium"]);
    store.captureOverride = async () => null;
    await assert.rejects(() => store.listingScreenshots(input), (e) => e.code === "SCREENSHOTS_NEEDED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 2026-12-09 store proof (APP-refresh): listing pictures showed the Assistant's "Capture
// screenshots" activity bar, the avatar's arm and a stray Browser window (a screen rectangle has
// whatever is drawn over the window); a window left open was captured as it loaded long before
// (0/0 habits); 2 of 3 pictures were identical.
test("listing pictures are the app's window alone, each a freshly opened, different view", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-window-shot-"));
  let open = null; // the open window: { id, scene, width }
  let nextId = 41;
  const actions = [];
  const launches = [];
  const grims = [];
  const services = {
    AppMageCompositorService: {
      listViews: async () => (open ? [{ id: open.id, appId: "org.appmage.shell", title: `Habit Tracker - ${ID}`, x: 100, y: 80, width: open.width, height: 640, mapped: true }] : []),
      call: async (method) => (method === "appmage-capture/list-windows" ? { windows: [...(open ? [{ view: open.id, identifier: `tl-${open.id}` }] : []), { view: 7, identifier: "tl-7" }] } : null),
    },
    DesktopWindowService: { windowAction: async ({ app, action }) => { actions.push([app, action]); if (action === "close") open = null; return { ok: true }; } },
    DesktopAppRegistryService: { launchApp: async (id, options = {}) => { launches.push([id, options]); open = { id: nextId += 1, scene: options.scene || null, width: options.size?.width || 760 }; } },
  };
  const store = new AppStoreService({ getService: async (name) => services[name] || null });
  // What a window shows depends on its scene and size only: the same view is the same picture.
  const picture = () => Buffer.concat([JPEG, Buffer.from(`${open?.scene}:${open?.width}`)]);
  store.runScreenshot = async (bin, args) => { grims.push(args); await writeFile(args.at(-1), picture()); return { success: true }; };

  // Open already: closed, then each view opened afresh (scene x size), then opened again.
  open = { id: 40, scene: null, width: 760 };
  const shots = await store.captureAppWindows(ID, { projectRoot: dir, count: 3, scenes: ["main", "streaks"], settleMs: 0, shots: 2, spacingMs: 0 });
  assert.equal(shots.length, 3);
  assert.equal(new Set(shots).size, 3, "three different pictures");
  assert.deepEqual(launches.map(([, o]) => o), [{ scene: "main" }, { scene: "main", size: { width: 1280, height: 800 } }, { scene: "streaks" }, {}],
    "each view in a freshly opened window (never resized), then the person's window back");
  assert.equal(actions.filter(([, a]) => a === "close").length, 4, "closed before each view and after the last");
  assert.ok(grims.every((args) => args.includes("-T") && !args.includes("-g")), "the window's toplevel alone, never a screen rectangle");
  assert.ok(open, "the window that was open is open again");

  // A view identical to a picture already in the listing is not taken again; one opened only
  // for the pictures is closed after.
  open = null; launches.length = 0; actions.length = 0;
  const more = await store.captureAppWindows(ID, { projectRoot: dir, count: 3, skip: [shots[0]], scenes: ["main"], settleMs: 0, shots: 1, spacingMs: 0 });
  assert.equal(more.length, 2, "one scene: as opened (already saved, dropped), wide, then compact");
  assert.equal(more[0], shots[1]);
  assert.deepEqual(launches.slice(0, 3).map(([, o]) => o), [{ scene: "main" }, { scene: "main", size: { width: 1280, height: 800 } }, { scene: "main", size: { width: 960, height: 640 } }]);
  assert.equal(open, null, "closed after");

  // No window capture here: the first view falls back to the screen rectangle (menus closed).
  grims.length = 0;
  store.runScreenshot = async (bin, args) => { grims.push(args); if (args.includes("-T")) return { success: false, error: "unknown option -T" }; await writeFile(args.at(-1), picture()); return { success: true }; };
  assert.ok(await store.captureAppWindow(ID, { projectRoot: dir, settleMs: 0, shots: 1, spacingMs: 0 }));
  assert.deepEqual(grims[1].slice(-3, -1), ["-g", "100,80 760x640"]);
  await rm(dir, { recursive: true, force: true });
});

// s09 on a test VM (2026-12-11): a freshly built app published with the picture or two its window gave, and the store's
// review flagged it before it could finish: "The store wants 3 to 5 screenshots". Publish takes three views itself.
test("publishing an app with no listing pictures takes three different views of its window", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "store-three-"));
  try {
    const id = "local.me.subscriptions";
    const app = path.join(home, "appmage", "apps", id);
    await mkdir(path.join(app, "versions", "1"), { recursive: true });
    await writeFile(path.join(app, "state.json"), JSON.stringify({ id, current: 1, versions: [1], kind: "app", trust: "local" }));
    await writeFile(path.join(app, "versions", "1", "app.json"), JSON.stringify({ id, kind: "app", name: "Subscriptions", version: "1.0.0" }));
    const folder = path.join(home, "project", "creation");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "app.json"), JSON.stringify({ id, kind: "app", screenshots: [{ scene: "main", title: "Subscriptions" }] }));
    const store = new AppStoreService({ getService: async () => { throw new Error("none"); } });
    store.dataHome = async () => home;
    store.listingShots = async () => [];
    store.checkScreenshots = async () => [];
    const asked = [];
    store.captureAppWindows = async (appId, options) => { asked.push({ appId, count: options.count, scenes: options.scenes }); return ["a", "b", "c"].slice(0, options.count); };
    const shots = await store.listingScreenshots({ projectRoot: path.join(home, "project"), projectId: "app-local-me-subscriptions", kind: "app", appId: id, creation: { id, kind: "app" }, folder });
    assert.deepEqual(shots, ["a", "b", "c"]);
    assert.deepEqual(asked, [{ appId: id, count: 3, scenes: ["main"] }]);
    // one the run check drew counts toward the three
    store.checkScreenshots = async () => ["check"];
    asked.length = 0;
    assert.deepEqual(await store.listingScreenshots({ projectRoot: path.join(home, "project"), projectId: "p", kind: "app", appId: id, creation: { id, kind: "app" }, folder }), ["check", "a", "b"]);
    assert.equal(asked[0].count, 2);
  } finally { await rm(home, { recursive: true, force: true }); }
});

// s09 (2026-12-11), the other path: "create screenshots" took one picture by default, and saved pictures were sent as
// they were, so the listing still had fewer than the store's three
test("taking listing screenshots brings the listing to three, and publish tops up saved pictures the same way", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "store-three-saved-"));
  try {
    const id = "local.me.subscriptions";
    const app = path.join(home, "appmage", "apps", id);
    await mkdir(path.join(app, "versions", "1"), { recursive: true });
    await writeFile(path.join(app, "state.json"), JSON.stringify({ id, current: 1, versions: [1], kind: "app", trust: "local" }));
    await writeFile(path.join(app, "versions", "1", "app.json"), JSON.stringify({ id, kind: "app", name: "Subscriptions", version: "1.0.0" }));
    const projectRoot = path.join(home, "project");
    const folder = path.join(projectRoot, "creation");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id, name: "Subscriptions", request: "track subscriptions" }));
    await writeFile(path.join(folder, "app.json"), JSON.stringify({ id, kind: "app", screenshots: [{ scene: "main", title: "Subscriptions" }] }));
    const store = new AppStoreService({ getService: async () => { throw new Error("none"); } });
    store.dataHome = async () => home;
    store.creations = async () => ({ creationFolder: async () => ({ projectId: "app-local-me-subscriptions", projectRoot, folder }), home: () => home });
    const view = (n) => Buffer.concat([JPEG, Buffer.from(`view-${n}`)]).toString("base64");
    const asked = [];
    store.captureAppWindows = async (appId, options) => { asked.push(options.count); return [1, 2, 3, 4].slice(0, options.count).map((n) => view(n + asked.length * 10)); };
    // no count: three
    const first = await store.captureScreenshots({ project: "app-local-me-subscriptions" });
    assert.equal(first.saved.length, 3);
    assert.deepEqual(asked, [3]);
    // with three saved, one more when asked again without a count
    await store.captureScreenshots({ project: "app-local-me-subscriptions" });
    assert.deepEqual(asked, [3, 1]);
    // publish: one saved picture is topped up to three with window views
    await rm(store.listingDir(projectRoot), { recursive: true, force: true });
    await store.saveListingShot(projectRoot, JPEG);
    asked.length = 0;
    const shots = await store.listingScreenshots({ projectRoot, projectId: "p", kind: "app", appId: id, creation: { id, kind: "app" }, folder });
    assert.equal(shots.length, 3);
    assert.equal(shots[0], JPEG.toString("base64"));
    assert.deepEqual(asked, [2]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
