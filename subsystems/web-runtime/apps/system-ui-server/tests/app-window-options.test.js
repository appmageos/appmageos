// 2026-12-08: web apps get the same app options as native apps. They get a tray icon
// in the panel, can minimize or close to the tray, and can start at login (hidden if wanted).
// Each option is set per app from the window's menu and from Settings > Apps. The defaults come
// from the manifest, which reuses the Electron config names AppBuilder apps already have.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppTray, AppWindowOptionsStore, checkWindowOptionFields, effectiveWindowOptions, manifestWindowOptions } from "../src/server/desktop/AppWindowOptions.js";
import { discoverAppManifest } from "../src/server/creations/AppScope.js";
import { checkManifest } from "../src/server/creations/AppPackages.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { AppWindowOptionsBridge, OPTION_LABELS } from "../../desktop-shell/src/client/components/desktop/AppWindowOptionsBridge.js";
import StartupPanel from "../../settings/src/client/components/panels/StartupPanel.js";

test("manifest defaults use the Electron names; starting at login is the person's choice only", () => {
  assert.deepEqual(manifestWindowOptions({ tray: { enabled: true, tooltip: "Omnix" }, closeToTray: true, startMinimized: true }), { tray: true, closeToTray: true, startMinimized: true });
  assert.deepEqual(manifestWindowOptions({ app_options: { tray: true, minimizeToTray: true } }), { tray: true, minimizeToTray: true });
  assert.deepEqual(manifestWindowOptions({ autostart: true, closeToTray: "yes" }), {}, "a manifest cannot start itself at login");
  assert.deepEqual(checkWindowOptionFields({ tray: true, closeToTray: false }), []);
  assert.equal(checkWindowOptionFields({ tray: "on", startMinimized: 1, autostart: true }).length, 3);
  const base = { id: "org.example.Omnix", name: "Omnix", kind: "web", url: "https://omnix.example.org/" };
  assert.deepEqual(checkManifest({ ...base, tray: true, closeToTray: true }).errors, []);
  assert.match(checkManifest({ ...base, autostart: true }).errors.join(" "), /autostart/);
});

test("what applies: the person over the manifest; hiding into the tray needs the tray icon", () => {
  assert.deepEqual(effectiveWindowOptions(), { tray: false, closeToTray: false, minimizeToTray: false, startMinimized: false, autostart: false });
  assert.deepEqual(effectiveWindowOptions({ closeToTray: true }, {}), { tray: false, closeToTray: false, minimizeToTray: false, startMinimized: false, autostart: false }, "no icon to come back from");
  const options = effectiveWindowOptions({ tray: true, closeToTray: true }, { minimizeToTray: true, autostart: true });
  assert.equal(options.closeToTray && options.minimizeToTray && options.autostart, true);
  assert.equal(effectiveWindowOptions({ tray: true, closeToTray: true }, { tray: false }).closeToTray, false, "turning the icon off turns hiding off");
});

test("the person's choices are kept per app and survive a restart", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-window-options-"));
  try {
    const store = new AppWindowOptionsStore({ file: path.join(dir, "app-window-options.json") });
    assert.deepEqual(await store.chosen("web.omnix"), {});
    await store.set("web.omnix", { tray: true, autostart: true, bogus: true, closeToTray: "yes" });
    await store.set("web.omnix", { closeToTray: true });
    const again = new AppWindowOptionsStore({ file: store.file });
    assert.deepEqual(await again.chosen("web.omnix"), { tray: true, autostart: true, closeToTray: true });
    assert.deepEqual(await again.chosen("web.other"), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a site publishes its defaults as app_options next to app_scope", async () => {
  const pages = {
    "https://omnix.example.org/": [200, '<link rel="manifest" href="/site.webmanifest">'],
    "https://omnix.example.org/site.webmanifest": [200, JSON.stringify({ name: "Omnix", app_options: { tray: true, closeToTray: true, startMinimized: false } })],
  };
  const fetchImpl = async (url) => ({ ok: Boolean(pages[url]), status: pages[url] ? 200 : 404, url, text: async () => pages[url]?.[1] || "" });
  const found = await discoverAppManifest("https://omnix.example.org/", { fetchImpl });
  assert.equal(found.scope, null, "no app_scope: the whole origin");
  assert.deepEqual(found.windowOptions, { tray: true, closeToTray: true, startMinimized: false });
});

test("a web app opens with its options, and starts hidden at login when it starts minimized", async () => {
  const emitted = [];
  const apps = [
    { id: "web.omnix", name: "Omnix", icon: "globe", launchMode: "web", url: "https://omnix.example.org/", windowOptions: { tray: true, startMinimized: true } },
    { id: "web.notes", name: "Notes", launchMode: "web", url: "https://notes.example.org/" },
  ];
  const chosen = { "web.omnix": { autostart: true } };
  const store = { chosen: async (id) => chosen[id] || {} };
  const service = Object.create(DesktopAppRegistryService.prototype);
  Object.assign(service, {
    log: { info() {}, warn() {}, error() {} },
    appServer: { io: { emit: (event, data) => emitted.push([event, data]) } },
    getApps: async () => apps,
    webAppScope: async (app) => ({ scope: null, url: app.url }),
    frameIconPath: async () => null,
    appWindowOptions: (app) => DesktopAppRegistryService.prototype.appWindowOptions.call(service, app, store),
  });
  await service.launchApp("web.notes");
  assert.deepEqual(emitted.at(-1)[1].appOptions, { tray: false, closeToTray: false, minimizeToTray: false, startMinimized: false, autostart: false });
  assert.equal(emitted.at(-1)[1].visible, undefined, "an ordinary launch shows the window");
  emitted.length = 0;
  assert.deepEqual(await service.autostartApps(), ["web.omnix"], "only what the person starts at login");
  const [event, detail] = emitted[0];
  assert.equal(event, "desktop-launch-app");
  assert.equal(detail.visible, false, "started minimized: hidden in the tray");
  assert.equal(detail.appOptions.tray, true);
  emitted.length = 0;
  assert.deepEqual(await service.autostartApps(), [], "once per session: a reconnecting desktop does not hide or raise it again");
  assert.equal(emitted.length, 0);
  await service.launchApp("web.omnix");
  assert.equal(emitted[0][1].visible, undefined, "opening it later shows it");
});

test("the tray shows running apps with a tray icon; Quit and Open reach the window", () => {
  const tray = new AppTray();
  assert.equal(tray.report({ appId: "web.omnix", windowId: "web-web.omnix", state: "open", name: "Omnix", icon: "globe", tray: true }), true);
  assert.equal(tray.report({ appId: "web.notes", windowId: "web-web.notes", state: "open", name: "Notes", tray: false }), false, "no tray icon asked for");
  tray.report({ appId: "web.omnix", windowId: "web-web.omnix", state: "hidden", tray: true });
  assert.deepEqual(tray.items(), [{ kind: "app", id: "app:web.omnix", service: "app:web.omnix", appId: "web.omnix", windowId: "web-web.omnix", title: "Omnix", iconName: "globe", hidden: true }]);
  assert.equal(tray.windowOf("web.omnix"), "web-web.omnix");
  tray.report({ appId: "web.omnix", windowId: "web-web.omnix", state: "closed", tray: true });
  assert.deepEqual(tray.items(), []);
});

test("the desktop carries window states, menu choices, Settings changes and Quit", async () => {
  const calls = [];
  const posted = [];
  const destroyed = [];
  const handlers = {};
  const socket = { on: (event, fn) => { handlers[event] = fn; }, off() {} };
  const bridge = new AppWindowOptionsBridge({
    rpc: async (method, params) => { calls.push([method, params]); return { ok: true }; },
    socket, target: null, post: (message) => posted.push(message), destroyWindow: async (id) => destroyed.push(id),
  }).start();
  await bridge.reportState({ appId: "web.omnix", windowId: "web-web.omnix", state: "hidden" });
  assert.deepEqual(calls.at(-1), ["AppWindowOptionsRpc.reportWindow", { appId: "web.omnix", windowId: "web-web.omnix", state: "hidden" }]);
  assert.equal(await bridge.reportState({ appId: "web.omnix", windowId: "w", state: "exploded" }), null);
  await bridge.saveOptions({ appId: "web.omnix", options: { tray: true, closeToTray: true } });
  assert.deepEqual(calls.at(-1), ["AppWindowOptionsRpc.set", { appId: "web.omnix", options: { tray: true, closeToTray: true } }]);
  handlers["app-window-options-changed"]({ appId: "web.omnix", options: { tray: false } });
  assert.deepEqual(posted.at(-1), { action: "set_app_options", appId: "web.omnix", options: { tray: false } });
  await handlers["app-window-quit"]({ appId: "web.omnix", windowId: "web-web.omnix" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(destroyed, ["web-web.omnix"]);
  assert.deepEqual(Object.keys(AppWindowOptionsBridge.labels()), Object.keys(OPTION_LABELS));
});

test("Settings > Apps lists each web app's options; hiding into the tray waits for the icon", () => {
  const shell = { t: (key) => key, escapeHtml: (value) => String(value).replace(/</g, "&lt;") };
  const html = StartupPanel.renderWindowApps(shell, [{ appId: "web.omnix", name: "Omnix", options: { tray: false, autostart: true } }]);
  for (const option of ["autostart", "startMinimized", "tray", "closeToTray", "minimizeToTray"]) assert.match(html, new RegExp(`data-option="${option}"`));
  assert.match(html, /data-option="autostart" checked/);
  assert.match(html, /data-option="closeToTray"  disabled/);
  assert.equal(StartupPanel.renderWindowApps(shell, []), "");
});

test("every label is in all five dictionaries", async () => {
  const { readFile } = await import("node:fs/promises");
  const keys = [...Object.values(OPTION_LABELS), "Open {app}", "Quit {app}", "Web and installed apps", "Could not change the app's option"];
  for (const lang of ["en", "es", "ar", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of keys) assert.ok(dict[key], `${lang}: ${key}`);
  }
});
