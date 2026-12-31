// Settings > Default Applications: an own category is there when the page opens again, a refused save is said and not
// kept, and only apps that open a type are offered for it (the system ignores a choice of any other).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null } });
const { default: DefaultAppsPanel } = await import("../src/client/components/panels/DefaultAppsPanel.js");
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const down = new Error("EACCES raw");
const APPS = [{ id: "org.appmage.Browser", name: "Browser", mimeTypes: ["text/html", "x-scheme-handler/https"] },
  { id: "org.appmage.Photos", name: "Photos", mimeTypes: ["image/png"] }, { id: "org.appmage.Settings", name: "Settings", mimeTypes: [] }];

/** A shell on a store like the server's: a group is an object, a list stored in its place can't be read again. */
function open({ refuse = false, unread = null, stored = {} } = {}) {
  const saves = [];
  const shell = countingShell({
    destructiveDialog: async () => true, dialogs: [], alertDialog: async (text) => { shell.dialogs.push(text); },
    rpc: async (method, params) => {
      if (method === unread) throw down;
      if (method === "DesktopAppRegistryRpc.listApps") return structuredClone(APPS);
      if (method === "OSConfigurationRpc.getSettings") {
        if (Array.isArray(stored[params.name])) throw new Error("not a JSON object");
        return structuredClone(stored[params.name] ?? {});
      }
      if (refuse) throw down;
      if (method === "OSConfigurationRpc.saveSettings") { saves.push(params); stored[params.name] = structuredClone(params.settings); }
      return true;
    },
  });
  return { shell, stored, saves, panel: new DefaultAppsPanel(), container: fakeContainer() };
}
async function show(page) { await page.panel.render(page.shell, page.container); await page.panel.bindEvents(page.shell, page.container); }
const add = (page) => { for (const [id, value] of [["label", "Feeds"], ["mime", "application/rss+xml"], ["icon", "rss"]]) page.container.querySelector(`#new-cat-${id}`).value = value;
  const button = page.container.querySelector("#btn-add-default-category"); return button.listeners.click.at(-1)({ currentTarget: button }); };

test("an own category is there when the page is opened again", async () => {
  const page = open();
  await show(page);
  await add(page);
  const later = open({ stored: page.stored });
  await show(later);
  assert.match(later.container.innerHTML, /Feeds/u);
  assert.match(later.container.innerHTML, /application\/rss\+xml/u);
});

test("a category that was not saved is said and not shown", async () => {
  const page = open({ refuse: true });
  await show(page);
  await add(page).catch(() => {});
  assert.deepEqual(page.shell.dialogs, ["The category was not added. Try again."]);
  assert.doesNotMatch(JSON.stringify(page.panel.held.categories), /rss/u);
  assert.doesNotMatch(JSON.stringify(page.shell.statuses), /raw/u);
});

test("a default app that was not saved is not Default application updated, and the page keeps the old one", async () => {
  const page = open({ refuse: true });
  await show(page);
  const [change] = page.container.querySelector(".default-app-select").listeners.change;
  await change({ target: { dataset: { mime: "image/png" }, value: "org.appmage.Photos" } });
  assert.deepEqual(page.shell.statuses.map(({ text }) => text), ["Could not save that change."]);
  assert.equal(page.panel.held.associations["image/png"], undefined);
});

test("only apps that open a type are offered, and an app gets only the types it opens", async () => {
  const page = open();
  await show(page);
  assert.doesNotMatch(page.container.innerHTML, /value="org\.appmage\.Photos"[^>]*>Photos<\/option><\/select>\s*<button[^>]*data-mime="application\/pdf"/u);
  assert.match(page.container.innerHTML, /No installed app opens this/u);
  const [change] = page.container.querySelector(".default-app-select").listeners.change;
  await change({ target: { dataset: { mime: "text/html" }, value: "org.appmage.Browser" } });
  assert.deepEqual(page.stored["desktop.associations"], { "text/html": "org.appmage.Browser", "x-scheme-handler/https": "org.appmage.Browser" });
});

test("a page whose choices can't be read is not shown with invented ones", async () => {
  await assert.rejects(show(open({ unread: "DesktopAppRegistryRpc.listApps" })), down);
});

/** The page in the real frame, on the real settings service. `hold()` keeps saves waiting until it is released, `refuse` fails the next one of a group. */
async function framed(t, behavior = { openInTabs: true, miniPosition: "top-left", showAssistantActions: true, snapGrid: "large" }, associations = {}) {
  const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");
  const { default: Service } = await import("../../system-ui-server/src/server/services/OSConfigurationService.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "default-apps-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = new Service({ io: { emit() {}, to: () => ({ emit() {} }) }, getService: async () => ({}) }, { systemConfigDir: path.join(dir, "defaults") });
  Object.assign(service, { identity: { requireCurrentUser: () => ({ username: "t", home: dir }) }, getCurrentUserConfigDir: () => dir,
    chownToUser() {}, watchSettingsFile() {}, contextManager: { get: () => null }, getGreeterSettings: async () => null });
  await service.saveSettings("desktop-behavior", behavior);
  await service.saveSettings("desktop.associations", associations);
  await service.saveSettings("next", { size: 1 });
  const page = { service, statuses: [], refuse: null, gate: null, saveMs: 0, container: fakeContainer() };
  const call = async (method, params) => {
    const p = structuredClone(params);
    if (method === "DesktopAppRegistryRpc.listApps") return structuredClone(APPS);
    if (method === "OSConfigurationRpc.getSettings") return p.withRevision ? service.getSettingsWithRevision(p.name) : service.getSettings(p.name);
    if (method !== "OSConfigurationRpc.saveSettings") return {};
    await page.gate;
    if (page.refuse?.(p)) { page.refuse = null; throw down; }
    const answer = await (p.expectedRevision === undefined ? service.saveSettings(p.name, p.settings) : service.saveSettings(p.name, p.settings, undefined, { expectedRevision: p.expectedRevision, base: p.base }));
    await tick(page.saveMs);
    return answer;
  };
  page.root = { querySelector: (selector) => (selector === ".settings-content" ? page.container : null), querySelectorAll: () => [] };
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, { appClient: { rpcClient: { call } }, config: {}, activeTab: "default-apps", settings: {}, _settingsRevisions: new Map(), _settingsLoadId: 0,
    panelsMetadata: [{ id: "default-apps", fileName: "DefaultAppsPanel.js" }, { id: "next", fileName: "../../../../tests/helpers/plain-page.js" }],
    log: { warn() {}, info() {}, error() {} }, t: (key) => key, showStatus: (text) => page.statuses.push(text), element: page.root, drawSidebar() {}, refreshAvailability: async () => {},
    showPage() {}, pageSize: () => 1, destructiveDialog: async () => true, alertDialog: async (text) => page.statuses.push(text) });
  await shell.loadTabSettings(page.root);
  page.shell = shell;
  page.hold = () => { let release; page.gate = new Promise((resolve) => { release = () => { page.gate = null; resolve(); }; }); return release; };
  page.press = (id, type, target) => page.container.querySelector(id).listeners[type].at(-1)({ target, currentTarget: target });
  page.rest = async () => { for (let i = 0; i < 4; i += 1) { await tick(80); await shell.activePanelInstance?.saving; } };
  page.behavior = () => service.getSettings("desktop-behavior");
  return page;
}

const assistant = (page, checked) => page.press("#show-assistant-actions", "change", { checked });
const mini = (page, value) => page.press("#mini-position-select", "change", { value });

test("an option changed back at once ends as it was changed last, and the others stay", async (t) => {
  const page = await framed(t);
  await Promise.all([assistant(page, false), assistant(page, true), mini(page, "top-right"), mini(page, "bottom-left")]);
  assert.deepEqual(await page.behavior(), { openInTabs: true, miniPosition: "bottom-left", showAssistantActions: true, snapGrid: "large" });
  assert.ok(!page.statuses.some((text) => /elsewhere|not save/u.test(text)), "none was refused as somebody else's change");
});

test("leaving while changes wait stores them, keeps every other option and leaves the next page's settings alone", async (t) => {
  const page = await framed(t), release = page.hold();
  const changes = [assistant(page, false), mini(page, "top-right")];
  page.shell.activeTab = "next";
  const left = page.shell.loadTabSettings(page.root);
  await tick(30);
  release();
  await Promise.all([left, ...changes]);
  assert.deepEqual(await page.behavior(), { openInTabs: true, miniPosition: "top-right", showAssistantActions: false, snapGrid: "large" });
  assert.deepEqual(page.shell.settings, { size: 1 });
});

for (const byPerson of [false, true]) test(`a refused change between others undoes none of them, also with the next change${byPerson ? ", when the frame opens the page anew" : ""}`, async (t) => {
  const page = await framed(t), release = page.hold();
  page.saveMs = 80; // a read that doesn't wait for its turn is answered before the last save
  if (byPerson) page.shell.changeSaver.lastUserChangeAt = Date.now();
  page.refuse = (p) => p.settings.miniPosition === "top-right";
  const changes = [mini(page, "top-right"), mini(page, "bottom-right"), assistant(page, false)];
  await tick(10);
  release();
  await Promise.all(changes);
  await page.rest();
  assert.match(page.container.innerHTML, /id="show-assistant-actions"/u);
  assert.doesNotMatch(page.container.innerHTML, /id="show-assistant-actions" checked/u, "the page shows what is stored");
  await mini(page, "bottom-left");
  assert.deepEqual(await page.behavior(), { openInTabs: true, miniPosition: "bottom-left", showAssistantActions: false, snapGrid: "large" });
});

test("a change of a while ago that can't be stored while the window closes keeps it open", async (t) => {
  const { SettingsChangeSaver } = await import("../src/client/components/SettingsChangeSaver.js");
  if (!SettingsChangeSaver.prototype.finished) return t.skip("this branch has the frame before settings-review-shell, which doesn't wait for a page's row");
  const page = await framed(t), release = page.hold(), saver = page.shell.changeSaver;
  let now = 100_000;
  saver.now = () => now;
  saver.lastUserChangeAt = now;
  page.refuse = (p) => p.settings.miniPosition === "top-right";
  const changes = [assistant(page, false), mini(page, "top-right")];
  now += 4500;
  const closing = saver.closing().then(() => "closed", (error) => error.code);
  await tick(20);
  release();
  assert.equal(await closing, "NOT_SAVED");
  await Promise.all(changes);
  await page.rest();
  assert.equal(await saver.closing(), true, "tried again it closes: the page shows what is stored");
  assert.deepEqual(await page.behavior(), { openInTabs: true, miniPosition: "top-left", showAssistantActions: false, snapGrid: "large" });
});

test("the row tells the frame how many of its saves were not stored", async (t) => {
  const page = await framed(t), before = page.shell.activePanelInstance.failedSaves;
  page.refuse = () => true;
  await Promise.all([assistant(page, false), mini(page, "top-right")]);
  await page.rest();
  assert.equal(page.shell.activePanelInstance.failedSaves, before + 1);
});

test("a choice that was forgotten and a category that was removed don't come back with a change made at once", async (t) => {
  const page = await framed(t, {}, { "text/x-log": "org.appmage.Browser", "application/pdf": "org.appmage.Browser" });
  const button = { dataset: { mime: "text/x-log" } }, category = { dataset: { mime: "application/pdf" } };
  await Promise.all([page.press(".btn-forget-assoc", "click", button), page.press(".default-app-select", "change", { dataset: { mime: "image/png" }, value: "org.appmage.Photos" })]);
  assert.deepEqual(Object.keys(await page.service.getSettings("desktop.associations")).sort(), ["application/pdf", "image/png"]);
  await Promise.all([page.press(".btn-delete-cat", "click", category), tick().then(() => add({ container: page.container }))]);
  const kept = (await page.service.getSettings("default-app-categories")).categories.map((cat) => cat.mime);
  assert.ok(!kept.includes("application/pdf") && kept.includes("application/rss+xml"), kept.join());
  assert.deepEqual(Object.keys(await page.service.getSettings("desktop.associations")), ["image/png"]);
});
