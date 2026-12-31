// Spec: settings-app.md, "Saving settings and concurrent writers", point 6: a page is left only when its changes are stored, the
// recorded revision and copy belong to what the page shows, and new values, revision and drawing come in one step.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import OSConfigurationService from "../../system-ui-server/src/server/services/OSConfigurationService.js";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done, what) => { for (let i = 0; i < 200; i += 1) { if (done()) return; await tick(5); } assert.fail(`never happened: ${what}`); };

/**
 * Settings' real frame with the real settings service and one page. `keeps: "controls"`: its save reads the controls
 * (Workspaces); `keeps: "settings"`: its controls change shell.settings, which is what it saves (Appearance).
 */
async function open(t, { group = "appearance", keeps = "controls", first = { a: 1, b: 1 } } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "settings-frame-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const heard = {}, statuses = [], gate = { before: null, reading: null, failing: false };
  const io = { emit: (name, data) => heard[name]?.(structuredClone(data)), to: () => ({ emit() {} }) };
  const service = new OSConfigurationService({ io, getService: async () => ({}) }, { systemConfigDir: path.join(dir, "defaults") });
  Object.assign(service, {
    identity: { requireCurrentUser: () => ({ username: "t", home: dir }) }, getCurrentUserConfigDir: () => dir,
    chownToUser() {}, watchSettingsFile() {}, contextManager: { get: () => null }, getGreeterSettings: async () => null,
  });
  await service.saveSettings(group, first);
  const call = async (method, params) => {
    const p = structuredClone(params); // what is sent is what the page held at that moment
    if (method === "OSConfigurationRpc.getSettings") {
      const read = p.withRevision ? await service.getSettingsWithRevision(p.name) : await service.getSettings(p.name);
      if (gate.unread) throw new Error("not read");
      await gate.reading;
      return read;
    }
    if (method === "OSConfigurationRpc.saveSettings") {
      await gate.before;
      if (gate.failing) { gate.failing = false; throw new Error("disk full"); } // the next save works again
      return p.expectedRevision === undefined ? service.saveSettings(p.name, p.settings) : service.saveSettings(p.name, p.settings, undefined, { expectedRevision: p.expectedRevision, base: p.base });
    }
    throw new Error(`unexpected ${method}`);
  };
  const page = { controls: null };
  const buttons = ["appearance", "gone", "next"].map((tab) => ({ dataset: { tab }, classList: { toggle(_name, on) { this.on = on; } } }));
  // The element of the open page. Whatever is written there, the page's controls are gone; an element that was replaced shows nothing.
  const element = () => ({ inert: false, setAttribute() {}, addEventListener() {}, classList: { toggle() {} }, querySelector: () => null, cloneNode: element,
    replaceWith(next) { if (root.content === this) root.content = next; }, set innerHTML(html) { if (root.content === this) page.controls = html.startsWith("controls ") ? JSON.parse(html.slice(9)) : null; } });
  const root = { content: null, querySelector: (selector) => (selector === ".settings-content" ? root.content : null), querySelectorAll: (selector) => (selector === "[data-tab]" ? buttons : []) };
  root.content = element();
  class Page {
    static id = "appearance";
    async render(shell) { page.controls = { ...shell.settings }; }
    async save(shell) {
      const settings = keeps === "settings" ? shell.settings : { ...shell.settings, a: page.controls?.a ?? "default", b: page.controls?.b ?? "default" };
      return shell.rpc("OSConfigurationRpc.saveSettings", { name: group, settings });
    }
  }
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, {
    activeTab: "appearance", panelHistory: [], settings: {}, config: {}, element: root, _settingsRevisions: new Map(), _settingsLoadId: 1,
    panelLoadState: { panelId: "appearance", loadId: 1, phase: "ready" }, activePanelInstance: new Page(),
    panelsMetadata: [{ id: "appearance" }, ...["next", "other"].map((id) => ({ id, fileName: "../../../../tests/helpers/plain-page.js" })), { id: "gone", label: "Gone", availability: { available: false, reason: "not here" } }],
    log: { warn() {}, info() {}, error() {} }, t: (key, p) => key.replace("{keys}", p?.keys ?? ""), drawSidebar() {}, refreshAvailability: async () => {},
    showStatus: (text, type) => statuses.push({ text, type }), appClient: { rpcClient: { call }, socket: { on: (name, handler) => { heard[name] = handler; } } },
  });
  Object.assign(shell, { late: () => gate.late, reading: 0, pageSize: () => page.controls?.size });
  shell.changeSaver.delayMs = 5;
  shell.bindSettingsRealtimeEvents(root);
  shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: group });
  await shell.activePanelInstance.render(shell);
  const hold = (key) => { let release; gate[key] = new Promise((resolve) => { release = () => { gate[key] = null; resolve(); }; }); return release; };
  const choose = (key, value) => { if (keeps === "settings") shell.settings[key] = value; page.controls[key] = value; shell.changed(); };
  const leave = (to = "gone") => { shell.panelHistory = [...shell.panelHistory, shell.activeTab]; shell.activeTab = to; return shell.loadTabSettings(root); };
  const stored = async () => { const { a, b, c } = await service.getSettings(group); return c === undefined ? { a, b } : { a, b, c }; };
  return { shell, service, page, get content() { return root.content; }, root, buttons, statuses, gate, hold, choose, leave, stored, heard, quiet: () => until(() => !shell.changeSaver.unsaved, "all stored") };
}

test("leaving the page stores a save that is queued behind another one before the page goes", async (t) => {
  const { shell, choose, hold, leave, stored } = await open(t);
  const release = hold("before");
  choose("a", 4);
  await until(() => shell.changeSaver.saves === 1, "first save");
  choose("b", 3);
  await until(() => shell.changeSaver.saves === 2, "second save queued");
  const left = leave();
  await tick(20);
  release();
  await left;
  assert.deepEqual(await stored(), { a: 4, b: 3 });
  assert.equal(shell.panelLoadState.panelId, "gone");
});

test("a save that takes too long keeps the page and says so", async (t) => {
  const { shell, page, buttons, statuses, choose, hold, leave, stored, quiet } = await open(t);
  const saver = shell.changeSaver, settled = saver.settled;
  saver.settled = (options) => settled.call(saver, { waitMs: 30, ...options });
  const release = hold("before");
  choose("a", 4);
  await until(() => saver.saves === 1, "first save");
  choose("b", 3);
  await until(() => saver.saves === 2, "second save queued");
  await leave();
  assert.equal(shell.activeTab, "appearance");
  assert.deepEqual(shell.panelHistory, []);
  assert.deepEqual(buttons.map((b) => b.classList.on), [true, false, false]);
  assert.deepEqual(page.controls, { a: 4, b: 3 }, "its controls are untouched");
  assert.match(statuses.at(-1).text, /still being saved/u);
  release();
  await quiet();
  assert.deepEqual(await stored(), { a: 4, b: 3 });
});

test("a failed save reloads its page without waiting for itself, and a queued save doesn't read the reloaded page", async (t) => {
  const { shell, gate, statuses, choose, hold, stored, quiet } = await open(t);
  let reloads = 0;
  shell.panelsMetadata[0].availability = { available: false }; // the reload ends at a page without controls
  const load = shell.loadTabSettings;
  shell.loadTabSettings = function (...args) { reloads += 1; return load.apply(this, args); };
  const release = hold("before");
  gate.failing = true;
  choose("a", 4);
  await until(() => shell.changeSaver.saves === 1, "first save");
  choose("b", 3);
  await until(() => shell.changeSaver.saves === 2, "second save queued");
  const began = Date.now();
  const failing = until(() => reloads === 1, "reload");
  release();
  await failing;
  await quiet();
  assert.ok(Date.now() - began < 1500, "it did not wait for itself");
  assert.deepEqual(await stored(), { a: 1, b: 1 });
  assert.equal(statuses.at(-1).type, "error", "the failure stays the last word");
});

test("another writer's change during a save is merged, stays through the next save and is then shown", async (t) => {
  for (const keeps of ["controls", "settings"]) {
    const { shell, service, page, choose, hold, stored, quiet } = await open(t, { keeps });
    const release = hold("before");
    choose("a", 4);
    await until(() => shell.changeSaver.saves === 1, "first save");
    await service.saveSettings("appearance", { a: 1, b: 9 }); // the Assistant changes b
    choose("a", 5);
    release();
    await quiet();
    await shell.changeSaver.chain;
    assert.deepEqual(await stored(), { a: 5, b: 9 }, keeps);
    assert.deepEqual(page.controls, { a: 5, b: 9 }, keeps);
  }
});

test("another writer's change to the same option is refused and named, not overwritten", async (t) => {
  const { shell, service, page, statuses, choose, stored, quiet } = await open(t);
  shell.changeSaver.delayMs = 40;
  choose("a", 4);
  await service.saveSettings("appearance", { a: 7, b: 1 });
  await quiet();
  assert.deepEqual(await stored(), { a: 7, b: 1 });
  assert.match(statuses.at(-1).text, /Changed elsewhere.*a/u);
  assert.deepEqual(page.controls, { a: 7, b: 1 });
});

test("a second change on a page that saves its copy of the settings is stored", async (t) => {
  const { shell, service, choose, hold, stored, quiet, statuses } = await open(t, { keeps: "settings" });
  const release = hold("before");
  choose("a", 4);
  await until(() => shell.changeSaver.saves === 1, "first save");
  choose("b", 3);
  await service.saveSettings("appearance", { a: 1, b: 1, c: 6 });
  release();
  await quiet();
  assert.deepEqual(await stored(), { a: 4, b: 3, c: 6 });
  assert.deepEqual(statuses.at(-1), { text: "Saved", type: "success" });
});

test("a page that reads its group again inside its save doesn't take another writer's change for its own", async (t) => {
  const { shell, service, page, choose, stored, quiet } = await open(t);
  shell.activePanelInstance.save = async () => { // as Dock & Panel does
    const now = await shell.rpc("OSConfigurationRpc.getSettings", { name: "appearance" });
    return shell.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings: { ...now, ...page.controls } });
  };
  shell.changeSaver.delayMs = 40;
  choose("a", 4);
  await service.saveSettings("appearance", { a: 1, b: 9 });
  await quiet();
  assert.deepEqual(await stored(), { a: 4, b: 9 });
});

test("while a page is drawn again it takes no input, and a change that comes anyway is saved from the finished page", async (t) => {
  const o = await open(t), { shell, page, hold, stored, quiet, heard } = o;
  const release = hold("reading");
  const draw = shell.activePanelInstance.render;
  shell.activePanelInstance.render = async (...args) => { page.controls = null; await shell.rpc("OSConfigurationRpc.getSettings", { name: "appearance" }); return draw(...args); };
  heard.SETTINGS_CHANGED({ name: "appearance", settings: { a: 1, b: 1 }, revision: "r" });
  await tick();
  assert.equal(o.content.inert, true);
  shell.changed();
  await tick(30);
  assert.deepEqual(await stored(), { a: 1, b: 1 }, "the empty page was not saved");
  release();
  await quiet();
  await shell.changeSaver.chain;
  assert.deepEqual(await stored(), { a: 1, b: 1 });
  assert.equal(o.content.inert, false);
});

test("a page left during a slow drawing neither blocks the next page nor writes into it", async (t) => {
  const o = await open(t), { shell, service, page, hold, leave, quiet, heard } = o;
  const saver = shell.changeSaver, settled = saver.settled;
  saver.settled = (options) => settled.call(saver, { waitMs: 30, ...options });
  await service.saveSettings("next", { size: 1 });
  shell.activeTab = "next";
  await shell.loadTabSettings(o.root); // opened by the frame, so its redraws are the frame's too
  const release = hold("reading");
  shell.activePanelInstance.reads = true;
  heard.SETTINGS_CHANGED({ name: "next", settings: { size: 2 }, revision: "r" });
  await tick();
  assert.equal(o.content.inert, true);
  o.gate.reading = null; // the next page's own reads are quick
  await leave("next");
  assert.equal(shell.panelLoadState.phase, "ready");
  assert.equal(o.content.inert, false, "it takes input");
  page.controls.size = 5;
  shell.changed();
  await quiet();
  assert.equal((await service.getSettings("next")).size, 5, "and stores a change");
  release();
  await tick(20);
  assert.deepEqual(page.controls, { size: 5 }, "the old drawing doesn't write into it");
  assert.equal(shell.settings.size, 5);
  assert.equal(o.content.inert, false);
  await leave();
  assert.equal(shell.activeTab, "gone", "it can be left");
});

for (const to of ["other", "next"]) test(`a first drawing that was left ends there (${to === "next" ? "the same page opened twice" : "another page"})`, async (t) => {
  const o = await open(t), { shell, service, page, hold } = o;
  for (const name of ["next", "other"]) await service.saveSettings(name, { size: 1 });
  const release = hold("late");
  shell.activeTab = "next";
  shell.readsFirst = true;
  const first = shell.loadTabSettings(o.root);
  await until(() => shell.reading === 1, "the first drawing reads");
  shell.readsFirst = false;
  shell.activeTab = to;
  await shell.loadTabSettings(o.root);
  page.controls = { size: 8 };
  shell.settings.size = 8;
  release();
  await first;
  await tick(20);
  assert.deepEqual(page.controls, { size: 8 }, "it doesn't draw over the open page");
  assert.equal(shell.settings.size, 8, "nor into its settings");
});

test("what a page still does after it was left finishes its own work and leaves the open page alone", async (t) => {
  const o = await open(t), { shell, service, page, hold, statuses } = o;
  for (const name of ["next", "other"]) await service.saveSettings(name, { size: 1 });
  shell.activeTab = "next";
  await shell.loadTabSettings(o.root);
  const old = shell.activePanelInstance, view = old.shell, element = o.content, release = hold("before");
  const work = (async () => { // a button with two steps, as Default Applications' Remove has
    await view.rpc("OSConfigurationRpc.saveSettings", { name: "next", settings: { size: 2 } });
    await view.rpc("OSConfigurationRpc.saveSettings", { name: "steps", settings: { second: true } });
    view.settings.size = 9;
    view.settings = { size: 10 };
    await old.render(view, element);
    await old.bindEvents?.(view, element);
    view.changed();
    await view.loadTabSettings(o.root);
    element.innerHTML = "late";
  })();
  shell.activeTab = "other";
  await shell.loadTabSettings(o.root);
  release();
  await work;
  await tick(20);
  assert.equal((await service.getSettings("steps")).second, true, "the second step was made");
  assert.deepEqual(page.controls, { size: 1 });
  assert.equal(shell.settings.size, 1);
  assert.equal(shell.changeSaver.unsaved, false);
  assert.equal(shell.activeTab, "other");
  assert.equal((await service.getSettings("other")).size, 1);
  // A read of the page before that fails late doesn't lock the open page's settings.
  o.gate.unread = true;
  await assert.rejects(view.rpc("OSConfigurationRpc.getSettings", { name: "other" }));
  o.gate.unread = false;
  assert.equal(shell.readGuard.failed, false);
  assert.ok(!statuses.some((text) => /elsewhere/u.test(text.text)));
});

test("leaving and closing wait for a page that has its own row of saves", async (t) => {
  const { shell, leave } = await open(t);
  const page = shell.activePanelInstance, saver = shell.changeSaver;
  let done;
  page.savesUnderWay = 1;
  page.saving = new Promise((resolve) => { done = () => { page.savesUnderWay = 0; resolve(); }; });
  assert.equal(saver.unsaved, true);
  assert.equal(await saver.closing({ waitMs: 20 }), false, "the window asks instead of closing");
  const left = leave();
  await tick(20);
  assert.equal(shell.activePanelInstance, page, "the page is still there");
  done();
  await left;
  assert.equal(shell.activePanelInstance, null);
  assert.equal(saver.unsaved, false);
});

// Leaving and closing with a page's own save under way (a page that saves each control itself), the change made just now or long ago.
for (const age of [0, 4500]) for (const fails of [false, true]) test(`a page's own save under way, ${age ? "of an old change" : "just made"}, which ${fails ? "fails" : "is stored"}: closing and leaving wait for it`, async (t) => {
  for (const way of ["close", "leave"]) {
    const o = await open(t), { shell, service, hold, statuses, gate } = o, saver = shell.changeSaver;
    let now = 100_000;
    saver.now = () => now;
    await service.saveSettings("next", { size: 1 });
    shell.panelsMetadata.find(({ id }) => id === "next").immediate = true;
    shell.activeTab = "next";
    await shell.loadTabSettings(o.root);
    const page = shell.activePanelInstance, release = hold("before");
    saver.lastUserChangeAt = now;
    now += age;
    const save = page.shell.rpc("OSConfigurationRpc.saveSettings", { name: "next", settings: { size: 2 } }).catch((error) => error);
    await tick();
    gate.failing = fails;
    assert.equal(saver.unsaved, true);
    let ended = false;
    const end = (way === "close" ? saver.closing() : o.leave("other")).then((value) => { ended = true; return value; }, (error) => { ended = true; return error.code; });
    await tick(20);
    assert.equal(ended, false, `${way} waits`);
    release();
    await save;
    const answer = await end;
    await tick(20);
    if (way === "close") assert.equal(answer, fails ? "NOT_SAVED" : true, "a window whose change was not stored stays open");
    else assert.equal(shell.panelLoadState.panelId, "other", "the next page is open");
    assert.equal((await service.getSettings("next")).size, fails ? 1 : 2);
    if (fails && way === "close") assert.ok(statuses.some(({ type }) => type === "error"), "and says why");
    assert.equal(saver.unsaved, false);
  }
});

test("closing counts what a page's own row of saves could not store", async (t) => {
  const { shell } = await open(t), page = shell.activePanelInstance;
  Object.assign(page, { savesUnderWay: 1, failedSaves: 2, saving: tick(10).then(() => { page.savesUnderWay = 0; page.failedSaves = 3; }) });
  await assert.rejects(shell.changeSaver.closing(), { code: "NOT_SAVED" });
  assert.equal(await shell.changeSaver.closing(), true, "an earlier failure doesn't keep it open for ever");
});

test("a language change doesn't draw a page that was left meanwhile", async (t) => {
  const { shell, choose, hold, quiet, heard } = await open(t);
  let drawn = 0;
  shell.activePanelInstance.render = async () => { drawn += 1; };
  const release = hold("before");
  choose("a", 4);
  heard.SETTINGS_CHANGED({ name: "locale", settings: {}, revision: "r" });
  shell.activeTab = "gone";
  release();
  await quiet();
  await tick(20);
  assert.equal(drawn, 0);
});

test("a save that is not in force yet says so, also when it was merged and when its page was left", async (t) => {
  const { shell, statuses } = await open(t);
  const rpc = shell.appClient.rpcClient, call = rpc.call;
  const save = (settings) => shell.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings });
  rpc.call = async (method, params) => ({ ...(await call(method, params)), ok: true, merged: true, applied: "pending" });
  const { revision } = shell._settingsRevisions.get("appearance");
  assert.deepEqual(await save({ a: 2, b: 1 }), { ok: true, applied: "pending" });
  assert.deepEqual(shell._settingsRevisions.get("appearance"), { revision, base: { a: 2, b: 1 } }, "compared with what this one sent");
  shell.changeSaver.changed();
  shell.activePanelInstance.save = () => save({ a: 3, b: 1 });
  await shell.changeSaver.flush();
  assert.equal(statuses.at(-1).type, "info", "not a plain Saved");
  assert.ok(shell.changeSaver.lastResult.notYetInForce);
  rpc.call = async (method, params) => { const answer = await call(method, params); shell._settingsRevisions = new Map(); return { ...answer, ok: true, applied: "later" }; };
  assert.deepEqual(await save({ a: 4, b: 1 }), { ok: true, applied: "later" });
  assert.equal(shell._settingsRevisions.size, 0, "not recorded for the page that is open now");
});
