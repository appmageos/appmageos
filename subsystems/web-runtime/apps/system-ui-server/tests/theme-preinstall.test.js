// Every theme that ships with the OS is preinstalled: listed without installing, shown in App Center
// as installed and built in, never copied into the user's themes or removed; an old App Center copy
// in the user's themes no longer hides the shipped one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService from "../src/server/services/ThemeService.js";
import AppCenterService from "../src/server/services/AppCenterService.js";

const SYSTEM = path.resolve(import.meta.dirname, "../src/server/defaults/themes");
const STORE = path.resolve(import.meta.dirname, "../src/server/defaults/themes-store");

async function themeService() {
  const home = await mkdtemp(path.join(os.tmpdir(), "theme-preinstall-"));
  const userDir = path.join(home, ".config", "appmage", "themes");
  await mkdir(userDir, { recursive: true });
  const svc = Object.create(ThemeService.prototype);
  svc.getDirectories = async () => ({ systemDir: SYSTEM, storeDir: STORE, userDir, userAssetsDir: path.join(home, "data", "themes"), user: { home } });
  Object.defineProperty(svc, "log", { value: { info() {}, warn() {}, error() {} } });
  return { svc, userDir };
}

test("the image bundles exactly the five owner-chosen styles (themes spec §1); the other four are App Store themes", async () => {
  const { svc } = await themeService();
  assert.deepEqual([...await svc.bundledIds()].sort(), ["cupertino-silk", "orion", "redmond-mica", "synthwave", "yaru-ubuntu"]);
  assert.deepEqual([...await svc.storeThemeIds()].sort(), ["aero", "lumen", "nordic-frost", "platinum"]);
  const listed = (await svc.listThemes()).map((t) => t.id).sort();
  assert.deepEqual(listed, ["cupertino-silk", "orion", "redmond-mica", "synthwave", "yaru-ubuntu"], "a Store theme is never listed as installed by itself");
});

test("every shipped theme is installed without App Center", async () => {
  const { svc } = await themeService();
  const shipped = (await readdir(SYSTEM, { withFileTypes: true })).filter((e) => e.isDirectory()).length;
  const listed = await svc.listThemes();
  assert.equal(listed.length, shipped);
  assert.ok(listed.every((t) => !t.inStore && t.description), "none waits in App Center; each says what it is");
});

test("an old App Center copy no longer hides the shipped theme", async () => {
  const { svc, userDir } = await themeService();
  await writeFile(path.join(userDir, "synthwave.json"), JSON.stringify({ id: "synthwave", name: "Synthwave Neon", marketplaceOnly: true, tokens: {} }));
  const synthwave = (await svc.listThemes()).find((t) => t.id === "synthwave");
  assert.equal(synthwave.readOnly, true, "the shipped one");
  assert.notEqual(synthwave.name, "Synthwave Neon");
});

test("App Center shows shipped themes as installed and built in, and never copies or removes them", async () => {
  const { svc: themes, userDir } = await themeService();
  const center = Object.create(AppCenterService.prototype);
  let persisted = [];
  center.appServer = { getService: async (name) => (name === "ThemeService" ? themes : null), io: { emit() {} } };
  center.readState = async () => ({ contentExtensions: [], repositories: [] });
  center.defaultRepositories = () => [{ id: "appmage", provider: "appmage", url: "x", name: "AppMage" }];
  center.providers.get("appmage").loadAppMageCatalog = async () => ({ schemaVersion: 1, apps: [
    { id: "theme.synthwave", name: "Synthwave", contentType: "theme", runtimeId: "synthwave" },
    { id: "theme.aero", name: "Crystal", contentType: "theme", runtimeId: "aero" },
  ] });
  const listed = await center.providers.get("appmage").browse("");
  const synthwave = listed.find((a) => a.id === "theme.synthwave");
  assert.deepEqual([synthwave.installed, synthwave.builtIn], [true, true]);
  assert.equal(listed.find((a) => a.id === "theme.aero"), undefined, "a theme that moved to the App Store is not offered by the unsigned catalog");

  center.providers.get("appmage").getContentExtensions = async () => ({ installed: persisted });
  center.providers.get("appmage").persistContentExtensions = async (ids) => { persisted = ids; };
  center.providers.get("appmage").completedContentTask = async () => "task";
  await center.providers.get("appmage").installContentExtension({ id: "theme.synthwave", contentType: "theme", runtimeId: "synthwave" });
  assert.deepEqual(await readdir(userDir), [], "nothing copied into the user's themes");
  await assert.rejects(center.providers.get("appmage").uninstallContentExtension({ id: "theme.synthwave", name: "Synthwave", contentType: "theme", runtimeId: "synthwave" }), /comes with the system/u);
});
