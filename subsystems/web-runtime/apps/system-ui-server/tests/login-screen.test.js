// The login screen's settings and picture (privilege-elevation-and-root-execution.md, "The login screen"):
// its own account writes them, every other session asks Root1, and a refusal is never reported as saved.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { LoginScreenStore } from "../src/server/helpers/login-screen.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import WallpaperService from "../src/server/services/WallpaperService.js";

async function computer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "login-screen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "wallpaper"));
  await mkdir(path.join(dir, "work"));
  await writeFile(path.join(dir, "greeter.json"), JSON.stringify({ theme: "dark", lastUser: "ravi" }));
  await writeFile(path.join(dir, "mine.png"), "PICTURE");
  const asked = [];
  const root1 = (refuse) => async () => ({ run: async (args) => { asked.push(args); if (refuse) throw new Error("administrator elevation is required"); return { ok: true }; } });
  const store = (own, refuse = false) => new LoginScreenStore({ own, dir, workDir: path.join(dir, "work"), root1: root1(refuse) });
  return { dir, asked, store, settings: async () => JSON.parse(await readFile(path.join(dir, "greeter.json"), "utf8")) };
}

function configuration(loginScreen) {
  const service = Object.create(OSConfigurationService.prototype);
  service._loginScreen = loginScreen;
  service.systemConfigDir = "/nonexistent";
  service.dispatchSettingsChanged = () => {};
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, error() {} } });
  return service;
}

test("a person's session asks Root1 and writes nothing itself", async (t) => {
  const pc = await computer(t), store = pc.store(false);
  await store.saveSettings({ theme: "light", lastUser: "x", other: 1 });
  await store.saveBackground({ config: { type: "image" }, resolved: "/assets/a.jpg", lastRotated: 0, view: 1 });
  await store.savePicture(path.join(pc.dir, "mine.png"));
  assert.deepEqual(pc.asked, [
    ["login-screen-set", JSON.stringify({ settings: { theme: "light" } })],
    ["login-screen-set", JSON.stringify({ background: { config: { type: "image" }, resolved: "/assets/a.jpg", lastRotated: 0 } })],
    ["login-screen-picture-set", path.join(pc.dir, "mine.png")],
  ]);
  assert.deepEqual(await pc.settings(), { theme: "dark", lastUser: "ravi" });
  assert.deepEqual(await readdir(path.join(pc.dir, "wallpaper")), []);
});

test("the login screen's account writes its own files and keeps what was not named", async (t) => {
  const pc = await computer(t), service = configuration(pc.store(true));
  await service.recordLastLoginUser("meena");
  assert.deepEqual(await pc.settings(), { theme: "dark", lastUser: "meena", defaultUser: "meena" });
  await service.saveSystemWallpaperState({ resolved: "/assets/a.jpg" });
  await pc.store(true).savePicture(path.join(pc.dir, "mine.png"));
  assert.deepEqual(await service.getSystemWallpaperState(), { resolved: "/assets/a.jpg" });
  assert.deepEqual((await readdir(path.join(pc.dir, "wallpaper"))).sort(), ["current-login-wallpaper.jpg", "wallpaper-state.json"]);
  assert.deepEqual(pc.asked, [], "it never asks for more than it has");
});

test("a refusal is an error, not \"saved\"", async (t) => {
  const pc = await computer(t), service = configuration(pc.store(false, true));
  await assert.rejects(service.saveGreeterSettings({ defaultUser: "a" }), /elevation/);
  await assert.rejects(service.saveSystemWallpaperState({ resolved: "x" }), /elevation/);
  assert.equal(await service.recordLastLoginUser("a"), false, "only the login screen notes who signed in");
});

function wallpapers(t, loginScreen, state) {
  const service = new WallpaperService({
    io: { emit() {} },
    getService: async (name) => {
      if (name === "OSConfigurationService") return { loginScreen, getSettings: async () => ({}), getSystemWallpaperState: async () => structuredClone(state), saveSystemWallpaperState: async (value) => loginScreen.saveBackground(value) };
      if (name === "OSIdentityService") return { getCurrentUser: () => null, getDaemonUser: () => ({ username: "u" }), isRegularLoginUser: () => false };
      throw new Error(`no ${name}`);
    },
    getEventManager: () => ({ local: { on() {}, off() {}, removeListener() {} } }),
  }, {});
  t.after(() => service.destroy?.());
  return service;
}

test("a saved picture goes to Root1, and only the login screen's own session rotates it", async (t) => {
  const pc = await computer(t), rotating = { config: { type: "dynamic", dynamicConfig: { source: "folder", folderPath: pc.dir } }, resolved: "/assets/current-login-wallpaper.jpg", lastRotated: Date.now() };
  const person = wallpapers(t, pc.store(false), rotating);
  await person.setupTimerForTarget("login");
  assert.deepEqual(Object.keys(person.timers), [], "a person's session leaves the login screen alone");
  await person.saveBackgroundSettings("login", { type: "image", value: path.join(pc.dir, "mine.png") }, null);
  assert.deepEqual(pc.asked.map(([verb]) => verb), ["login-screen-picture-set", "login-screen-set"]);
  assert.equal(JSON.parse(pc.asked[1][1]).background.resolved, "/assets/current-login-wallpaper.jpg");
  await assert.rejects(wallpapers(t, pc.store(false, true), rotating).saveBackgroundSettings("login", { type: "image", value: path.join(pc.dir, "mine.png") }, null), /elevation/);
  const own = wallpapers(t, pc.store(true), rotating);
  await own.setupTimerForTarget("login");
  assert.deepEqual(Object.keys(own.timers), ["login"]);
  const waiting = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const one = waiting();
  await Promise.all([own.setupTimerForTarget("login"), own.setupTimerForTarget("login")]);
  assert.equal(waiting(), one, "two setups at once leave one timer: another would rotate the picture twice and never stop");
  await own.rotateWallpaperForTarget("login", undefined, true);
  assert.equal(await readFile(path.join(pc.dir, "wallpaper", "current-login-wallpaper.jpg"), "utf8"), "PICTURE");
});

test("a picture chosen for the login screen during a rotation's download stays", async (t) => {
  const pc = await computer(t), realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const state = { config: { type: "dynamic", dynamicConfig: { source: "picsum" } }, resolved: "/assets/current-login-wallpaper.jpg", lastRotated: Date.now() };
  const own = wallpapers(t, pc.store(true), state);
  let release, asked;
  const held = new Promise((resolve) => { release = resolve; }), begun = new Promise((resolve) => { asked = resolve; });
  globalThis.fetch = async () => { asked(); await held; return new Response("ROTATED", { status: 200, headers: { "content-type": "image/jpeg" } }); };
  const rotation = own.rotateWallpaperForTarget("login", undefined, true);
  await begun;
  await own.saveBackgroundSettings("login", { type: "image", value: path.join(pc.dir, "mine.png") }, null);
  release();
  await rotation;
  assert.equal(await readFile(path.join(pc.dir, "wallpaper", "current-login-wallpaper.jpg"), "utf8"), "PICTURE");
  assert.equal(JSON.parse(await readFile(path.join(pc.dir, "wallpaper", "wallpaper-state.json"), "utf8")).config.type, "image");
  assert.deepEqual(await readdir(path.join(pc.dir, "work")), [], "nothing is left behind");
});
