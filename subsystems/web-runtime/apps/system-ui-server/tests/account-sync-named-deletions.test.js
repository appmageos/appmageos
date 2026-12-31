// The sync between computers deletes what somebody deleted, never what is only missing
// (sync-never-deletes-by-mistake.md rule 6): settings, installed apps, Wi-Fi, a computer that still
// runs 0.3, a deletion made offline for weeks, and a file that can't be read.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fakePortal, fakeSettings, pair, withHomes, DEFAULTS } from "./helpers/sync-harness.js";
import { SyncEngine, emptyMirror, lostList } from "../src/server/sync/SyncEngine.js";
import { newSyncKey } from "../src/server/sync/SyncCrypto.js";
import { appsAdapter, wifiAdapter, wifiId } from "../src/server/sync/PersonalSync.js";
import { keepUnreadable } from "../src/server/helpers/keep-unreadable.js";
import { protectedAt } from "../src/server/ai/permissions/ProtectedPlaces.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";
import { SettingsApplier } from "../src/server/helpers/settings-apply.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import NetworkService from "../src/server/services/NetworkService.js";
import CreationService from "../src/server/services/CreationService.js";

const DAY = 86_400_000;
const app = (id, more = {}) => ({ [id]: { kind: "app", name: id, keyId: "k", ...more } });
const storeOf = (installed) => ({ installed, installs: [], api: null });
function store(installed = {}) {
  const s = storeOf(installed);
  s.api = { installed: async () => structuredClone(s.installed), install: async ({ appId }) => { s.installs.push(appId); Object.assign(s.installed, app(appId)); } };
  return s;
}
const offered = async (svc, kind) => ((await svc.status()).offered[kind] || []).map((o) => o.appId || o.ssid).sort();
/** Like a computer with 0.3: these records are missing in its list, and it says they were deleted. */
const oldComputer = (portal, collection, ids, device = "old-pc") => portal.write(collection, ids.map((id) => ({ id, deleted: true })), device);
const ids = (n, prefix = "b") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const items = (list, version = 1) => list.map((id) => ({ id, data: { version } }));
const live = (result) => result.items.map(({ id }) => id).sort();

test("apps: missing deletes nothing, uninstalled takes it off the list, installed again puts it back", () => withHomes(async (home) => {
  const { portal, first, second } = await pair(home);
  const a = store({ ...app("org.a.One"), ...app("org.a.Two") }), b = store({ ...app("org.a.One"), ...app("org.a.Two") });
  first.personalOverride = { apps: appsAdapter({ store: a.api }) };
  second.personalOverride = { apps: appsAdapter({ store: b.api }) };
  const both = async () => { for (const svc of [first, second, first]) await svc.syncPersonal("apps"); };
  await both();
  const all = a.installed;
  a.installed = {};
  await both();
  assert.deepEqual([portal.live("apps").length, await offered(first, "apps")], [2, ["org.a.One", "org.a.Two"]], "offered here again, still on the account");
  a.installed = { ...all };
  a.installed["org.a.Two"].disabled = true;
  await both();
  assert.deepEqual([portal.live("apps").length, await offered(first, "apps")], [2, []], "switched off is neither uninstalled nor offered");
  delete a.installed["org.a.One"];
  await first.noteDeleted("apps", ["org.a.One"]);
  await both(); await both();
  assert.deepEqual([portal.live("apps").map((r) => r.id), Object.keys(b.installed).length, await offered(first, "apps")], [["org.a.Two"], 2, []], "the other computer keeps it, and does not put it back on the list");
  Object.assign(a.installed, app("org.a.One"));
  await both();
  assert.equal(portal.live("apps").length, 2, "installed again");
}));

test("uninstalled and installed again before the account heard of it: it stays", () => withHomes(async (home) => {
  const { portal, first } = await pair(home), a = store(app("org.a.One"));
  first.personalOverride = { apps: appsAdapter({ store: a.api }) };
  await first.syncPersonal("apps");
  await first.noteDeleted("apps", ["org.a.One"]);
  await first.syncPersonal("apps");
  assert.equal(portal.live("apps").length, 1);
  assert.deepEqual(first.state.deleted.apps, []);
}));

test("Wi-Fi: a service that doesn't answer and passwords that can't be read delete nothing; forgotten goes", () => withHomes(async (home) => {
  const { portal, first } = await pair(home), kept = memoryStore(), secrets = memoryStore();
  const net = { known: [{ ssid: "Home", type: "psk" }, { ssid: "Cafe", type: "open" }], fail: false };
  first.personalOverride = { wifiSecrets: secrets, keptWifi: kept };
  first.personalOverride.wifi = wifiAdapter({ secrets: await first.wifiSecrets(), network: { getKnownNetworks: async () => { if (net.fail) throw new Error("no answer"); return net.known; }, getWifiStatus: async () => null } });
  const names = async () => { await first.syncPersonal("wifi"); return portal.live("wifi").map((r) => r.id).sort(); };
  await first.rememberWifi({ ssid: "Home", password: "home-pass" });
  const both = [wifiId("Home"), wifiId("Cafe")].sort();
  assert.deepEqual(await names(), both);
  net.fail = true;
  assert.deepEqual(await names(), both);
  net.fail = false;
  await secrets.save({ secret: "{\"Home\": broken" });
  assert.deepEqual(await names(), both);
  await first.rememberWifi({ ssid: "New", password: "new-pass" });
  assert.equal((await kept.load()).secret, "{\"Home\": broken", "a copy of what could not be read is kept");
  net.known = net.known.filter(({ ssid }) => ssid !== "Cafe");
  await first.noteDeleted("wifi", [wifiId("Cafe")]);
  assert.deepEqual(await names(), [wifiId("Home")]);
  net.fail = true; await names();
  net.fail = false;
  assert.deepEqual(await names(), [wifiId("Home")]);
}));

test("settings: a missing key comes back; a key that was taken out goes on both", () => withHomes(async (home) => {
  const { first, second, a, b } = await pair(home);
  const both = async () => { for (const svc of [first, second, first]) await svc.syncSettings(); };
  await both();
  delete a.groups.appearance.accent;
  await both();
  assert.deepEqual([a.groups.appearance.accent, b.groups.appearance.accent], ["#3b82f6", "#3b82f6"]);
  delete a.groups.appearance.accent;
  await first.noteDeleted("settings", ["appearance.accent"]);
  await both();
  assert.deepEqual(["accent" in a.groups.appearance, "accent" in b.groups.appearance], [false, false]);
  a.groups.appearance.accent = "#3b82f6";
  await both();
  assert.equal(b.groups.appearance.accent, "#3b82f6", "chosen again, the same as before");
}));

test("settings whose file is unreadable or gone are not sent as defaults; the account's come back", () => withHomes(async (home) => {
  const { portal, first, a, b, second } = await pair(home);
  const stored = {};
  a.stored = async (group) => stored[group] || "kept";
  const apply = a.apply;
  a.apply = async (group, changes) => { const out = await apply(group, changes); delete stored[group]; return out; };
  a.groups.appearance.theme = "light";
  await first.syncSettings(); await second.syncSettings();
  assert.equal(b.groups.appearance.theme, "light");
  for (const problem of ["unreadable", "none"]) {
    stored.appearance = problem;
    a.groups.appearance = DEFAULTS().appearance; // what a lost file reads as
    await first.syncSettings(); await second.syncSettings();
    assert.deepEqual([a.groups.appearance.theme, b.groups.appearance.theme], ["light", "light"], problem);
  }
  assert.ok(portal.live("settings-appearance").length > 0);
}));

test("a synced value that is refused here and was never set here is asked for once, and stays on the other computer", () => withHomes(async (home) => {
  const { first, second, a, b } = await pair(home);
  let asked = 0;
  const apply = b.apply;
  b.apply = async (group, changes) => {
    if (!("iconAccent" in changes)) return apply(group, changes);
    asked += 1;
    return { skipped: ["iconAccent"] };
  };
  a.groups.appearance.iconAccent = "huge";
  for (const svc of [first, second, second, first, second]) await svc.syncSettings();
  assert.deepEqual([asked, a.groups.appearance.iconAccent, "iconAccent" in b.groups.appearance], [1, "huge", false]);
}));

async function config(home, files = {}) {
  const dir = path.join(home, "config"), defaults = path.join(home, "defaults"), user = { username: "u", uid: process.getuid(), home };
  await mkdir(dir, { recursive: true }); await mkdir(defaults, { recursive: true });
  await writeFile(path.join(defaults, "appearance.json"), JSON.stringify({ theme: "dark", contrast: "normal" }));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
  const service = new OSConfigurationService({ getService: async () => null, getEventManager: () => null }, { systemConfigDir: defaults });
  Object.assign(service, { identity: { requireCurrentUser: () => user }, getCurrentUserConfigDir: () => dir, chownToUser: () => {}, watchSettingsFile: () => {}, _recordSettingsChange: async () => {}, getGreeterSettings: async () => null, dispatchSettingsChanged: () => {} });
  return { service, dir, user };
}

/** Two computers; the second with the real settings service, whose accessibility part REFUSES some values: at once, or later when told. */
async function pairWithRealSettings(home) {
  const { service, dir } = await config(home), asked = [], late = { on: false, answer: null };
  const { first, second, a, portal } = await pair(home, { b: null, extraB: { services: { OSConfigurationService: service } } });
  const refuses = new Set(), zoom = async () => (await service.getSettings("accessibility")).magnifierZoom;
  service.applier = new SettingsApplier({ log: service.log, rule: () => ({ waitMs: 20 }) });
  service.appliesSettings("accessibility", async ({ magnifierZoom }) => {
    asked.push(magnifierZoom);
    if (late.on) await new Promise((resolve) => { late.answer = resolve; });
    if (refuses.has(magnifierZoom)) throw new Error("refused");
  });
  service.onSettingsSaved((name, value, info) => second.settingsSaved(name, info.by, { ...info, undone: info.undone && { keys: info.undone, value } }));
  const save = (values) => service.saveSettings("accessibility", values).then(() => "saved", ({ code }) => code);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 60)); // also what the save told the sync
  return { service, first, second, a, portal, dir, refuses, asked, late, zoom, save, settled };
}

for (const state of ["not fetched yet", "refused here before"]) for (const when of ["at once", "later"]) {
  test(`a value that fails here ${when} takes nothing from the other computer (its value: ${state})`, () => withHomes(async (home) => {
    const { first, second, a, refuses, asked, late, zoom, save, settled } = await pairWithRealSettings(home);
    if (state === "refused here before") refuses.add(3);
    a.groups.accessibility.magnifierZoom = 3;
    await first.syncSettings();
    if (state === "refused here before") { await second.syncSettings(); assert.equal(await zoom(), undefined); }
    refuses.add(7);
    late.on = when === "later";
    const answer = await save({ magnifierZoom: 7 });
    if (late.on) {
      assert.equal(await zoom(), 7);
      await second.syncSettings(); await first.syncSettings();
      assert.equal(a.groups.accessibility.magnifierZoom, 3, "a value that can still go back is not sent");
      late.on = false; late.answer();
    } else assert.equal(answer, "SETTINGS_NOT_APPLIED");
    await settled();
    assert.equal(await zoom(), undefined);
    for (const svc of [second, first, second, first]) await svc.syncSettings();
    assert.equal(a.groups.accessibility.magnifierZoom, 3);
    assert.equal(await zoom(), state === "refused here before" ? undefined : 3);
    assert.equal(asked.filter((value) => value === 3).length, 1, "asked for once");
  }));
}

test("a removal that fails and goes back deletes nothing; a slow change that works is sent once it is settled", () => withHomes(async (home) => {
  const { first, second, a, refuses, late, zoom, save, settled } = await pairWithRealSettings(home);
  assert.equal(await save({ magnifierZoom: 5 }), "saved");
  await second.syncSettings(); await first.syncSettings();
  assert.equal(a.groups.accessibility.magnifierZoom, 5);
  refuses.add(undefined);
  assert.equal(await save({}), "SETTINGS_NOT_APPLIED");
  await settled(); await second.syncSettings(); await first.syncSettings();
  assert.deepEqual([await zoom(), a.groups.accessibility.magnifierZoom], [5, 5]);
  late.on = true;
  await save({ magnifierZoom: 6 });
  await second.syncSettings(); await first.syncSettings();
  assert.equal(a.groups.accessibility.magnifierZoom, 5);
  late.on = false; late.answer(); await settled();
  await second.syncSettings(); await first.syncSettings();
  assert.equal(a.groups.accessibility.magnifierZoom, 6);
  refuses.clear();
  assert.equal(await save({}), "saved");
  await settled(); await second.syncSettings(); await first.syncSettings();
  assert.equal("magnifierZoom" in a.groups.accessibility, false, "taken out for good: it goes on both");
}));

test("a try that nobody ends, because going back failed, holds up the sync only until its deadline", () => withHomes(async (home) => {
  const { service, first, second, a, refuses, save, settled } = await pairWithRealSettings(home);
  service.config = { ...service.config, tryEndsMs: 150 };
  const logged = [], { log } = service;
  service.log = Object.assign(Object.create(log), { warn: (text) => logged.push(text) });
  refuses.add(7);
  service._putBack = async () => { throw new Error("the lock is not given"); };
  assert.notEqual(await save({ magnifierZoom: 7 }), "saved");
  assert.ok(service.unsettledSettings("accessibility").keys.has("magnifierZoom"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(service.unsettledSettings("accessibility").keys.size, 0);
  const never = () => logged.filter((text) => /never settled/u.test(text)).length;
  assert.equal(never(), 1);
  await second.syncSettings(); await first.syncSettings();
  assert.equal(a.groups.accessibility.magnifierZoom, 7, "it is stored here, so it counts as kept");
  assert.equal(await save({ magnifierZoom: 8 }), "saved");
  await settled(); await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(never(), 1, "a try that ended has no deadline left");
}));

test("a second value of the other computer that is refused here too is asked for once and stays there", () => withHomes(async (home) => {
  const { first, second, a, refuses, asked, zoom, save, settled } = await pairWithRealSettings(home);
  assert.equal(await save({ magnifierZoom: 2 }), "saved");
  await settled(); await second.syncSettings(); await first.syncSettings();
  for (const value of [3, 4]) {
    refuses.add(value);
    a.groups.accessibility.magnifierZoom = value;
    for (const svc of [first, second, second, first]) await svc.syncSettings();
    assert.deepEqual([a.groups.accessibility.magnifierZoom, await zoom(), asked.filter((v) => v === value).length], [value, 2, 1]);
  }
}));

test("a settings file that can't be read is copied before anything replaces it; the keys a save takes out are named", () => withHomes(async (home) => {
  const { service, dir, user } = await config(home, { "appearance.json": "{\"theme\": \"li" }), heard = [];
  service.onSettingsSaved((name, value, { removed }) => heard.push(removed));
  assert.equal(await service.storedState("appearance", user), "unreadable");
  await service.saveSettings("appearance", { theme: "light", contrast: "normal", accent: "#fff" }, user);
  const folder = path.join(dir, "settings_unread"), [kept] = await readdir(folder);
  assert.equal(await readFile(path.join(folder, kept), "utf8"), "{\"theme\": \"li");
  assert.deepEqual([(await stat(folder)).mode & 0o777, (await stat(path.join(folder, kept))).mode & 0o777], [0o700, 0o600]);
  assert.equal(await service.storedState("appearance", user), "kept");
  await service.saveSettings("appearance", { theme: "light", contrast: "normal" }, user);
  assert.deepEqual(heard, [[], ["accent"]], "nothing is known about what the unreadable file held");
  await rm(path.join(dir, "appearance.json"));
  assert.equal(await service.storedState("appearance", user), "none");
}));

test("the copy of an unreadable file is as protected as the file; the last three of each stay", () => withHomes(async (home) => {
  const dir = path.join(home, ".config", "desktop-config"), file = path.join(dir, "desktop-canvas.json");
  await mkdir(dir, { recursive: true });
  let time = 1000;
  const keep = async (target) => { await writeFile(target, `{ notes ${time}`); return keepUnreadable(target, { now: () => time++ }); };
  const other = await keep(path.join(dir, "desktop-canvas-other.json")), kept = [];
  for (let i = 0; i < 5; i += 1) kept.push(await keep(file));
  assert.equal(protectedAt(file, home)?.kind, "private");
  for (const copy of [other, ...kept]) assert.equal(protectedAt(copy, home)?.kind, "secret", copy);
  assert.deepEqual((await readdir(path.dirname(other))).sort(), [other, ...kept.slice(-3)].map((copy) => path.basename(copy)).sort());
}));

test("uninstalling an app and forgetting a network name them", async () => {
  const named = [], appServer = { getService: async (name) => (name === "AccountSyncService" ? { noteDeleted: async (...args) => { named.push(args); } } : null) };
  const network = Object.assign(Object.create(NetworkService.prototype), { appServer, getKnownNetworks: async () => [{ ssid: "Home", path: "/n" }], bus: { getProxyObject: async () => ({ getInterface: () => ({ Forget: async () => {} }) }) } });
  await network.forgetKnownNetwork({ ssid: "Home" });
  assert.deepEqual(named, [["wifi", [wifiId("Home")]]]);
  assert.match(CreationService.prototype.uninstallApp.toString(), /uninstallPackage[\s\S]*nameDeleted\)?\(this\.appServer, "apps", \[appId\]/u);
});

test("a computer with 0.3 that lost its list deletes nothing on the others; few deletions of it still count", async () => {
  const portal = fakePortal(), key = newSyncKey(), all = items(ids(30));
  let now = 1_000_000;
  const here = new SyncEngine({ portal, key, device: "new-pc", now: () => now }), named = ({ device }) => device !== "old-pc";
  const sync = (mirror, list = all) => here.sync("bookmarks", mirror, list, { deletions: [], named });
  let { mirror } = await sync(emptyMirror());
  await oldComputer(portal, "bookmarks", ids(30));
  let r = await sync(mirror);
  assert.deepEqual([r.items.length, r.deleted.length, portal.live("bookmarks").length], [30, 0, 30], "kept here and given back to the account");
  // It does it again and again: the account gets them back once a day, this computer always keeps them.
  await oldComputer(portal, "bookmarks", ids(30));
  now += DAY / 2; r = await sync(r.mirror);
  assert.deepEqual([r.items.length, r.pushed], [30, 0]);
  now += DAY; r = await sync(JSON.parse(JSON.stringify(r.mirror)));
  assert.deepEqual([r.items.length, r.pushed, portal.live("bookmarks").length], [30, 30, 30]);
  await oldComputer(portal, "bookmarks", ["b1", "b2"]);
  r = await sync(r.mirror);
  assert.deepEqual([r.items.length, r.deleted], [28, ["b1", "b2"]]);
  // The same number from a computer that names them is what somebody wanted.
  await oldComputer(portal, "bookmarks", ids(30), "other-new-pc");
  r = await sync(r.mirror);
  assert.equal(r.items.length, 0);
  assert.deepEqual([lostList(1, 1), lostList(2, 2), lostList(10, 12), lostList(11, 500)], [false, true, false, true]);
});

const HOUR = 3_600_000;
/** Computers a and b on one account; a's clock runs `ahead`. `edit` changes b0 on one of them. */
function twoClocks(ahead, count = 30) {
  const portal = fakePortal(), key = newSyncKey(), named = ({ device }) => device !== "old-pc";
  const clock = { now: 1_000_000_000 };
  const of = Object.fromEntries(["a", "b"].map((device) => [device, { engine: new SyncEngine({ portal, key, device, now: () => clock.now + (device === "a" ? ahead : 0) }), mirror: emptyMirror(), list: items(ids(count)) }]));
  const sync = async (name, deletions = []) => { const c = of[name], r = await c.engine.sync("bookmarks", c.mirror, c.list, { deletions, named }); c.list = r.items.map(({ id, data }) => ({ id, data })); return r; };
  const edit = (name, version) => { clock.now += 1000; of[name].list = of[name].list.map((item) => (item.id === "b0" ? { id: "b0", data: { version } } : item)); };
  const versions = () => ["a", "b"].map((name) => of[name].list.find(({ id }) => id === "b0")?.data.version);
  return { portal, clock, of, sync, edit, versions };
}

for (const ahead of [0, 5 * HOUR, -5 * HOUR]) {
  test(`every edit arrives when one clock is ${ahead / HOUR} hours ahead, and so does a deletion`, async () => {
    const { of, sync, edit, versions } = twoClocks(ahead);
    await sync("a"); await sync("b"); await sync("a");
    for (const [version, [editor, other]] of [["a", "b"], ["b", "a"], ["a", "b"], ["b", "a"]].entries()) {
      edit(editor, `edit ${version}`); await sync(editor); await sync(other); await sync(editor);
      assert.deepEqual(versions(), [`edit ${version}`, `edit ${version}`], `edited on ${editor}`);
    }
    of.b.list = of.b.list.filter(({ id }) => id !== "b0");
    await sync("b", [{ id: "b0", at: 1_000_010_000 }]); await sync("a"); await sync("b");
    assert.deepEqual(versions(), [undefined, undefined]);
  });

  for (const order of [["a", "b"], ["b", "a"]]) for (const editor of ["a", "b"]) test(`a lost list is given back, ${order[0]} first, clock ${ahead / HOUR} hours ahead: the newest edit, made on ${editor}, wins on both`, async () => {
    const { portal, clock, of, sync, edit, versions } = twoClocks(ahead), other = editor === "a" ? "b" : "a";
    await sync("a"); await sync("b"); await sync("a");
    edit(other, 1); await sync(other); await sync(editor);
    edit(editor, 2); await sync(editor); // the other one has not seen this
    clock.now += 1000; await oldComputer(portal, "bookmarks", ids(30));
    clock.now += 1000; for (const name of [...order, ...order]) await sync(name);
    assert.deepEqual([versions(), of.a.list.length, of.b.list.length, portal.live("bookmarks").length], [[2, 2], 30, 30, 30]);
    assert.deepEqual([(await sync("a")).pushed, (await sync("b")).pushed], [0, 0], "settled");
    edit(other, 3); await sync(other); await sync(editor);
    assert.deepEqual(versions(), [3, 3], "an edit after that counts as every other");
  });
}

test("an edit that arrives while a record waits to be given back is taken", async () => {
  const { portal, of, sync, edit, versions } = twoClocks(5 * HOUR);
  await sync("a"); await sync("b");
  await oldComputer(portal, "bookmarks", ids(30));
  portal.fail = (_collection, what) => (what === "write" ? new Error("offline") : null);
  await assert.rejects(sync("a"));
  portal.fail = null;
  edit("b", 2); await sync("b"); await sync("a"); await sync("b");
  assert.deepEqual([versions(), of.a.list.length], [[2, 2], 30]);
});

test("each computer is judged by itself, and after a short lost list its deletions count at once", async () => {
  const portal = fakePortal(), key = newSyncKey(), all = items(ids(30)), here = new SyncEngine({ portal, key, device: "new-pc" });
  const sync = async (mirror) => here.sync("bookmarks", mirror, all, { deletions: [], named: ({ device }) => device === "new-pc" });
  let r = await sync(emptyMirror());
  await oldComputer(portal, "bookmarks", ids(6), "old-1"); await oldComputer(portal, "bookmarks", ids(12).slice(6), "old-2");
  r = await sync(r.mirror);
  assert.equal(r.deleted.length, 12, "six deleted on each of two computers is no lost list");
  await oldComputer(portal, "bookmarks", ids(27).slice(12), "old-1"); await oldComputer(portal, "bookmarks", ids(29).slice(27), "old-2");
  r = await sync(r.mirror);
  assert.deepEqual([r.items.length, r.gaveBack], [16, ["old-1"]], "old-1 lost 15; the two of old-2 count");
  await oldComputer(portal, "bookmarks", ["b13"], "old-1");
  r = await sync(r.mirror);
  assert.deepEqual([r.items.length, r.gaveBack], [15, []]);
});

test("the person is told once which computer had lost what, in their language", () => withHomes(async (home) => {
  const notes = [], { portal, first, second } = await pair(home, { extraA: { notes, services: { OSConfigurationService: { getSettings: async () => ({ language: "es" }) } } } }), all = items(ids(20));
  const id = second.state.device.id, name = second.state.device.name = "Portátil";
  await second.registerDevice(portal, await second.localKey(), { force: true });
  await first.reconcile("bookmarks", all); await second.reconcile("bookmarks", []);
  notes.length = 0;
  portal.rows.delete(`meta/names-${id}`); // as if it ran 0.3
  await oldComputer(portal, "bookmarks", ids(20), id);
  await first.reconcile("bookmarks", all); await first.reconcile("bookmarks", all);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, new RegExp(`Parece que \\P{L}*${name}\\P{L}* perdió sus marcadores`, "u"));
  await first.tellGaveBack("settings", [id], portal, await first.localKey()); await first.tellGaveBack("settings", [id, "gone-pc"], portal, await first.localKey());
  assert.deepEqual(notes.slice(1).map((note) => note.id), [`sync-gave-back-settings-${id}`, "sync-gave-back-settings-gone-pc"]);
  assert.match(notes[2].text, /Otro de tus equipos/u);
  // Not shown: tried once more at the next sync, of whatever kind, and then no more.
  const show = first.notifyOverride, told = () => notes.slice(3).map((note) => note.id);
  let fails = 1, tries = 0;
  first.notifyOverride = async (note) => { tries += 1; if (tries <= fails) throw new Error("not now"); return show(note); };
  await first.tellGaveBack("wifi", [id], portal, await first.localKey());
  assert.deepEqual([tries, told()], [1, []]);
  await first.reconcile("bookmarks", all); await first.reconcile("bookmarks", all);
  assert.deepEqual([tries, told()], [2, [`sync-gave-back-wifi-${id}`]]);
  tries = 0; fails = 9;
  await first.tellGaveBack("apps", [id], portal, await first.localKey());
  await first.reconcile("bookmarks", all); await first.reconcile("bookmarks", all);
  assert.deepEqual([tries, told().length], [2, 1]);
}));

test("deleted and added again while it waits to be given back: it goes out once, as an edit", async () => {
  const portal = fakePortal(), key = newSyncKey(), start = 1_000_000_000_000;
  let now = start;
  const here = new SyncEngine({ portal, key, device: "new-pc", now: () => now }), all = items(ids(30));
  const sync = (mirror, deletions = []) => here.sync("apps", mirror, all, { deletions, whole: true, named: ({ device }) => device === "new-pc" });
  let r = await sync(emptyMirror());
  for (let i = 0; i < 2; i += 1) { now += 1000; await oldComputer(portal, "apps", ids(30)); r = await sync(r.mirror); }
  assert.deepEqual([r.pushed, r.mirror.records.b0.owed], [0, "old-pc"], "the second time waits for a day");
  now += 1000; r = await sync(r.mirror, [{ id: "b0", at: now }]);
  assert.deepEqual([r.pushed, r.mirror.records.b0.owed], [1, undefined]);
  now += DAY; r = await sync(r.mirror);
  assert.deepEqual([r.pushed, portal.live("apps").length], [29, 30]);
});

test("a lost list that arrives in two parts is one loss", async () => {
  const portal = fakePortal(), key = newSyncKey(), all = items(ids(205)), named = ({ device }) => device !== "old-pc";
  let now = 1_000_000;
  const here = new SyncEngine({ portal, key, device: "new-pc", now: () => now });
  const sync = (mirror) => here.sync("bookmarks", mirror, all, { deletions: [], named });
  let r = await sync(emptyMirror());
  await oldComputer(portal, "bookmarks", ids(200)); r = await sync(r.mirror);
  await oldComputer(portal, "bookmarks", ids(205).slice(200)); now += DAY / 3; r = await sync(JSON.parse(JSON.stringify(r.mirror)));
  assert.equal(r.items.length, 205);
  now += DAY; r = await sync(r.mirror);
  assert.equal(portal.live("bookmarks").length, 205, "the second part goes back a day later");
  await oldComputer(portal, "bookmarks", ["b1"]); r = await sync(r.mirror);
  assert.equal(r.items.length, 204, "later, one deletion counts again");
});

test("mixed computers through the service: a lost list, the history, and a computer that was updated since", () => withHomes(async (home) => {
  const { portal, first, second } = await pair(home), all = items(ids(20)), now = Date.now();
  const visits = ids(20, "h").map((id, i) => ({ id, data: { url: `https://${id}.test/`, lastVisitTime: now - i } }));
  for (const svc of [first, second]) await svc.setSync({ kinds: { history: true } });
  const read = async (svc, kind = "bookmarks", list = all, more = {}) => (await svc.reconcile(kind, list, more)).items.length;
  assert.deepEqual([await read(first), await read(first, "history", visits)], [20, 20]);
  await oldComputer(portal, "bookmarks", ids(20)); await oldComputer(portal, "history", ids(20, "h"));
  assert.deepEqual([await read(first), portal.live("bookmarks").length], [20, 20]);
  assert.equal(await read(first, "history", visits), 0, "a history that was cleared there stays cleared");
  // What an old version deleted before its computer was updated is still not a named deletion.
  const id = second.state.device.id;
  portal.rows.delete(`meta/names-${id}`);
  await oldComputer(portal, "bookmarks", ids(20), id);
  second.state.namesSince = undefined;
  await second.reconcile("tabs", []);
  assert.equal(await read(first), 20);
  assert.equal(await read(second, "bookmarks", all), 20);
  assert.equal(await read(second, "bookmarks", [], { deleted: ids(20).map((name) => ({ id: name, at: Date.now() + 1 })) }), 0);
  assert.equal(await read(first), 0, "all 20 deleted by the person on an updated computer");
}));

test("deletions that the earlier version guessed and had not sent are dropped at the update", () => withHomes(async (home) => {
  const { portal, first } = await pair(home), all = items(ids(3));
  await first.reconcile("bookmarks", all);
  const mirror = await first.loadMirror("bookmarks");
  delete mirror.named;
  for (const id of ids(3)) mirror.records[id] = { data: null, hash: null, modified: 1, deleted: true, dirty: true, appHash: null };
  await first.saveMirror("bookmarks", mirror);
  assert.equal((await first.reconcile("bookmarks", [])).items.length, 3);
  assert.equal(portal.live("bookmarks").length, 3);
}));

test("a deletion made offline weeks ago arrives, but not over what was added again or changed later", () => withHomes(async () => {
  const portal = fakePortal(), key = newSyncKey(), start = 1_000_000_000_000, clock = { away: start, home: start };
  const away = new SyncEngine({ portal, key, device: "away", now: () => clock.away }), at = new SyncEngine({ portal, key, device: "home", now: () => clock.home });
  const list = ids(4), sync = (engine, mirror, local, deleted = []) => engine.sync("apps", mirror, items(local), { deletions: deleted, whole: true });
  let a = await sync(away, emptyMirror(), list), h = await sync(at, emptyMirror(), list);
  // Away, offline: b0, b1, b2 are deleted on day 1. At home b1 is deleted and added again on day 5, b2 on day 6 between two syncs.
  const marks = ["b0", "b1", "b2"].map((id) => ({ id, at: start + DAY }));
  clock.home = start + 5 * DAY;
  h = await sync(at, h.mirror, ["b0", "b2", "b3"], [{ id: "b1", at: clock.home }]);
  h = await sync(at, h.mirror, list);
  clock.home = start + 6 * DAY;
  h = await sync(at, h.mirror, list, [{ id: "b2", at: clock.home }]);
  clock.away = start + 30 * DAY;
  a = await sync(away, a.mirror, ["b3"], marks);
  assert.deepEqual(live(a), ["b1", "b2", "b3"]);
  clock.home = start + 31 * DAY;
  h = await sync(at, h.mirror, list);
  assert.deepEqual([live(h), h.deleted], [["b1", "b2", "b3"], ["b0"]]);
  // Deleted again later: gone everywhere.
  a = await sync(away, a.mirror, ["b3"], [{ id: "b1", at: clock.away }]);
  h = await sync(at, h.mirror, list);
  assert.deepEqual([live(a), live(h)], [["b2", "b3"], ["b2", "b3"]]);
}));
