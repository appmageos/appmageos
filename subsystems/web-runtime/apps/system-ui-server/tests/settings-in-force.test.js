// settings-app.md, "Stored is not yet in force": a save answers whether the setting is in force, for every group that has a
// part which brings it into force. The computer here refuses everything: no compositor, no wayfire.ini, no sound, no D-Bus.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import PowerService from "../src/server/services/PowerService.js";
import { APPLY_REASONS, notAppliedText } from "../src/client/core/SettingsApplyText.js";
import { APPLY_RULES, SettingsApplier, notInForce, putsBack } from "../src/server/helpers/settings-apply.js";

/** One change for each group. A group with a part that applies it and no line here fails the first test. */
const CHANGES = {
  accessibility: { colorFilter: "grayscale" },
  animations: { duration: 123 },
  appearance: { theme: "dark" },
  audio: { volume: 33 },
  "desktop-behavior": { snapToEdges: false },
  display: { monitors: [{ name: "DP-1", mode: "1280x720", scale: 1 }] },
  "file-index": { showHidden: true },
  "input-devices": { left_handed_mode: true },
  keyboard: { shortcuts: { terminal: "<super> KEY_J" } },
  "keyboard-layout": { layout: "de", layouts: [{ layout: "de" }] },
  locale: { timezone: "Asia/Tokyo" },
  "night-light": { warmth: 3000 },
  panel: { height: 60 },
  power: { screenOffMinutes: 7 },
  regional: { formats: "de-DE" },
  workspaces: { columns: 3, rows: 1 },
};

const refuse = async () => { throw new Error("refused"); };
let dir, service, events, notices, services;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "settings-in-force-"));
  events = []; notices = [];
  const run = async () => ({ success: false, error: "refused", stderr: "refused", stdout: "" });
  services = {
    OSProcessService: { runUserCommand: run },
    AppMageCompositorService: { call: refuse, keyboard: refuse },
    SystemBusSettingsService: { getTimeSettings: async () => ({ timezone: "UTC", ntp: false }), setTimezone: refuse },
    FileIndexService: { configure: refuse },
    LiveCaptionService: { configure: async () => ({ error: "none" }) },
    DesktopAppRegistryService: { runUserCommand: run },
    OSNotificationService: { addNotification: async (notice) => { notices.push(notice); } },
  };
  const appServer = {
    io: { emit: (event, payload) => events.push({ event, payload }), to: () => ({ emit() {} }) },
    getService: async (name) => { if (services[name]) return services[name]; throw new Error(`no ${name}`); },
  };
  service = new OSConfigurationService(appServer, { systemConfigDir: path.join(dir, "defaults") });
  services.OSConfigurationService = service;
  Object.assign(service, {
    identity: { requireCurrentUser: () => ({ username: "u", uid: 1000, home: dir }), getCurrentUser: () => ({ username: "u", uid: 1000, home: dir }) },
    getCurrentUserConfigDir: () => dir, chownToUser() {}, watchSettingsFile() {}, contextManager: { get: () => "1000" },
    getGreeterSettings: async () => null, getDisplays: async () => [{ name: "DP-1", enabled: true, modes: [] }],
  });
  await service.loadHelpers();
  service.helpers.Audio.runCmd = () => ["false", []];
  service.helpers.Display.exec = refuse;
  const power = new PowerService(appServer, { deps: { systemBus: { getAll: refuse, call: refuse, onChange: async () => () => {} }, detectMachine: async () => ({ kind: "hardware" }), desktopUser: true, pollMs: 0, idleConfPath: path.join(dir, "idle.conf"), runUser: run } });
  await power.initialize?.();
  await power.ready;
  events.length = notices.length = 0; // the lock that can't run here is told at the start
});
afterEach(async () => { await service.onServerStop?.(); await fs.rm(dir, { recursive: true, force: true }); });

/** Every group with a part that brings it into force: helpers bound to it, and services' own parts. */
const groups = () => [...new Set([...Object.values(service.helpers).flatMap((helper) => (typeof helper.onSettingsChanged === "function" ? [helper.boundSettingsName, ...(helper.boundSettingsNames || [])] : [])), ...(service.appliers?.keys() || [])].filter(Boolean))].sort();
const stored = (name) => fs.readFile(path.join(dir, `${name}.json`), "utf8").then(JSON.parse, () => null);

test("every group whose setting could not be brought into force says so, and keeps or takes back the value as its rule says", async () => {
  expect(groups()).toEqual(Object.keys(CHANGES).sort());
  expect(Object.keys(APPLY_RULES).sort()).toEqual(groups());
  const wrong = [];
  for (const name of groups()) {
    const before = await stored(name);
    const error = await service.saveSettings(name, { ...before, ...CHANGES[name] }).then(() => null, (cause) => cause);
    const { saved, reason } = error?.details || {};
    const now = await stored(name), key = Object.keys(CHANGES[name])[0];
    if (error?.code !== "SETTINGS_NOT_APPLIED") wrong.push(`${name}: the save says it worked (${error?.message})`);
    else if (!APPLY_REASONS.includes(reason)) wrong.push(`${name}: no words for ${reason}`);
    else if (saved === putsBack(name, reason)) wrong.push(`${name}: saved ${saved}`);
    else if (saved ? JSON.stringify(now?.[key]) !== JSON.stringify(CHANGES[name][key]) : JSON.stringify(now) !== JSON.stringify(before)) wrong.push(`${name}: stored is ${JSON.stringify(now)}`);
    else if (JSON.stringify(events.filter(({ event, payload }) => event === "SETTINGS_CHANGED" && payload.name === name).at(-1).payload.settings[key]) !== JSON.stringify(now?.[key])) wrong.push(`${name}: the surfaces show another value than the stored one`);
  }
  expect(wrong).toEqual([]);
}, 60_000);

test("two groups by name: a time zone the computer refuses and a screen mode the monitor refuses", async () => {
  await fs.mkdir(path.join(dir, ".config"));
  await fs.writeFile(path.join(dir, ".config", "wayfire.ini"), "[core]\nvwidth = 2\nvheight = 1\n");
  await expect(service.saveSettings("locale", { language: "en", timezone: "Asia/Tokyo" })).rejects.toMatchObject({ code: "SETTINGS_NOT_APPLIED", details: { reason: "CLOCK_NOT_CHANGED", saved: false } });
  await expect(service.saveSettings("display", CHANGES.display)).rejects.toMatchObject({ code: "SETTINGS_NOT_APPLIED", details: { reason: "DISPLAY_NOT_CHANGED", saved: false } });
  expect([await stored("locale"), await stored("display")]).toEqual([null, null]);
  // The desktop itself has the new language although other programs were not told: it stays.
  await expect(service.saveSettings("locale", { language: "es" })).rejects.toMatchObject({ details: { reason: "APPS_NOT_TOLD", saved: true } });
  expect(await stored("locale")).toEqual({ language: "es" });
});

/** A service whose only part is this one, with a short wait. */
function only(group, part, waitMs = 40) {
  service.helpers = {}; service.appliers.clear();
  service.applier = new SettingsApplier({ log: service.log, rule: () => ({ waitMs }) });
  service.appliesSettings(group, part);
}

test("the setter with a key, the guarded save and the plain one give the same answer; a change that was put back is not in the history", async () => {
  only("desktop-behavior", async (settings) => { if (settings.snapToGrid) throw notInForce("DESKTOP_NOT_CHANGED", "x"); });
  const read = await service.getSettingsWithRevision("desktop-behavior");
  const answers = [];
  for (const save of [
    () => service.saveSettings("desktop-behavior", { snapToGrid: true }),
    () => service.saveSettings("desktop-behavior", { snapToGrid: true }, undefined, { expectedRevision: read.revision, base: read.settings }),
    () => service.setSetting("desktop-behavior", "snapToGrid", true),
  ]) answers.push(await save().then(() => "worked", ({ code, details }) => ({ code, details })));
  expect(answers).toEqual(Array(3).fill({ code: "SETTINGS_NOT_APPLIED", details: { group: "desktop-behavior", reason: "DESKTOP_NOT_CHANGED", saved: false } }));
  expect((await service.listSettingsChanges()).changes).toEqual([]);
  expect(await stored("desktop-behavior")).toBe(null);
});

test("a slow part does not hold up the save; when it fails later, the value goes back and the page and a notification say so", async () => {
  let fail;
  only("desktop-behavior", (settings) => (settings.snapToGrid ? new Promise((_, reject) => { fail = () => reject(notInForce("DESKTOP_NOT_CHANGED", "x")); }) : undefined));
  expect(await service.saveSettings("desktop-behavior", { snapToGrid: true })).toEqual({ ok: true, applied: "pending" });
  expect((await service.setSetting("desktop-behavior", "snapToGrid", true)).ok).toBe(true);
  fail();
  for (let i = 0; i < 100 && !notices.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(events.at(-1)).toEqual({ event: "settings-not-applied", payload: { group: "desktop-behavior", reason: "DESKTOP_NOT_CHANGED", saved: false } });
  expect(notices.map(({ id, target }) => [id, target.tab])).toEqual([["settings-not-applied-desktop-behavior", "desktop-behavior"]]);
  expect(await stored("desktop-behavior")).toBe(null);
  expect((await service.undoSettingsChange()).code).toBe("NOTHING_TO_UNDO");
});

test("a late failure of an older change leaves a newer one alone", async () => {
  let fail;
  only("dock", (settings) => (settings.size === 1 ? new Promise((_, reject) => { fail = () => reject(new Error("x")); }) : undefined));
  expect(await service.saveSettings("dock", { size: 1 })).toMatchObject({ applied: "pending" });
  const newer = service.saveSettings("dock", { size: 2 });
  for (let i = 0; i < 200 && (await stored("dock"))?.size !== 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  fail();
  await newer;
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(await stored("dock")).toEqual({ size: 2 });
  expect(notices).toEqual([]);
});

test("a setting that takes effect by itself later says so", async () => {
  only("dock", async () => ({ later: "NEXT_SIGN_IN" }));
  expect(await service.saveSettings("dock", { size: 9 })).toEqual({ ok: true, applied: "later" });
});

test("a save in force still answers true, and every reason and an unknown one has words", async () => {
  only("dock", async () => {});
  expect(await service.saveSettings("dock", { size: 9 })).toBe(true);
  const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  expect(notAppliedText({ reason: "toString", saved: false }, t)).toBe("That did not work, so the earlier setting is back. This computer did not accept it.");
  for (const reason of APPLY_REASONS) expect(notAppliedText({ reason, saved: true }, t)).toMatch(/^(?:Saved, but not in force everywhere\.|Not protected:) .+\.$/u);
});

test("the screen reader's keys: nobody waits for an answer, so the notification says that it did not start", async () => {
  only("accessibility", async (settings) => { if (settings.screenReader) throw notInForce("SCREEN_READER_MISSING", "x"); }, 1000);
  const keys = new DesktopShortcutService(service.appServer);
  expect(await keys.execute("screen_reader")).toMatchObject({ success: false, reason: "SCREEN_READER_MISSING" });
  expect(notices.map(({ text }) => text)).toEqual(["That did not work, so the earlier setting is back. The screen reader is not installed."]);
  expect(await stored("accessibility")).toBe(null);
});

test("a service that must act on a saved setting is a part that answers; only these three just listen", async () => {
  const found = [], folder = path.join(import.meta.dir, "../src/server");
  for (const name of await fs.readdir(folder, { recursive: true })) {
    if (!name.endsWith(".js") || name.endsWith("OSConfigurationService.js")) continue;
    if (/\.onSettingsSaved\?*\.?\(/u.test(await fs.readFile(path.join(folder, name), "utf8"))) found.push(path.basename(name));
  }
  // Account sync sends the change to the person's other computers; the wallpaper follows a style and has its own state and messages;
  // the search takes its options and the language into memory, where nothing can be refused.
  expect(found.sort()).toEqual(["AccountSyncService.js", "OmniSearchService.js", "WallpaperService.js"]);
});

test("not protected is told only while it is true", async () => {
  const { reasonAfterPutBack } = await import("../src/server/helpers/settings-apply.js");
  const told = (previous, outcome) => reasonAfterPutBack("LOCK_NOT_IN_FORCE", previous, outcome);
  expect(told({ lockAfterScreenOff: true }, {})).toBe("IDLE_NOT_CHANGED"); // the earlier times lock again
  expect(told({ lockAfterScreenOff: false }, {})).toBe("LOCK_NOT_IN_FORCE"); // it was off before
  expect(told({ lockAfterScreenOff: true }, { reason: "LOCK_NOT_IN_FORCE" })).toBe("LOCK_NOT_IN_FORCE");
  expect(reasonAfterPutBack("SOUND_NOT_CHANGED", {}, {})).toBe("SOUND_NOT_CHANGED");
});

const until = async (done) => { for (let i = 0; i < 200 && !await done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };

test("a late failure is told and taken back although something else in the group was saved meanwhile", async () => {
  let fail;
  // Like the real parts: only a changed key is looked at.
  only("accessibility", (settings, { previous }) => (settings.screenReader && !previous?.screenReader ? new Promise((_, reject) => { fail = () => reject(notInForce("SCREEN_READER_MISSING", "x")); }) : undefined));
  expect(await service.saveSettings("accessibility", { screenReader: true })).toMatchObject({ applied: "pending" });
  const second = service.setSetting("accessibility", "colorFilter", "grayscale");
  await until(async () => (await stored("accessibility"))?.colorFilter);
  fail();
  expect((await second).ok).toBe(true);
  await until(() => notices.length);
  expect(notices.map(({ text }) => text)).toEqual(["That did not work, so the earlier setting is back. The screen reader is not installed."]);
  expect(await stored("accessibility")).toEqual({ colorFilter: "grayscale" });
});

test("the earlier setting is called back only when it works again", async () => {
  let broken = false;
  only("dock", async () => { if (broken) throw notInForce("DESKTOP_NOT_CHANGED", "x"); });
  expect(await service.saveSettings("dock", { size: 5 })).toBe(true);
  broken = true;
  const error = await service.saveSettings("dock", { size: 10 }).catch((cause) => cause);
  expect(error.details).toEqual({ group: "dock", reason: "DESKTOP_NOT_CHANGED", saved: false, neither: true });
  expect(await stored("dock")).toEqual({ size: 5 });
  const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  expect(notAppliedText(error.details, t)).toBe("That did not work, and the earlier setting does not work either. The desktop did not accept it.");
  expect(notAppliedText({ reason: "LOCK_NOT_IN_FORCE", saved: false, neither: true }, t)).toMatch(/^Not protected: .+ The earlier setting does not work either\.$/u);
});

test("an earlier setting that fails late is told too", async () => {
  let fail;
  only("dock", (settings) => (settings.size === 10 ? Promise.reject(notInForce("DESKTOP_NOT_CHANGED", "x")) : settings.size === 5 && fail === null ? new Promise((_, reject) => { fail = () => reject(notInForce("SOUND_NOT_CHANGED", "x")); }) : undefined));
  await service.saveSettings("dock", { size: 5 });
  fail = null;
  await expect(service.saveSettings("dock", { size: 10 })).rejects.toMatchObject({ details: { saved: false } });
  fail();
  await until(() => notices.length);
  expect(events.at(-1)).toEqual({ event: "settings-not-applied", payload: { group: "dock", reason: "SOUND_NOT_CHANGED", saved: false, neither: true } });
});

test("while a slow part works, the group can be read, and nothing says verified", async () => {
  only("desktop-behavior", () => new Promise(() => {}), 400);
  const saving = service.setSetting("desktop-behavior", "snapToGrid", true);
  await until(async () => (await stored("desktop-behavior"))?.snapToGrid);
  const started = Date.now();
  expect((await service.getSettingsWithRevision("desktop-behavior")).settings.snapToGrid).toBe(true);
  expect(Date.now() - started).toBeLessThan(200);
  expect(await saving).toMatchObject({ ok: true, verified: false, applied: "pending" });
});

test("a part that never ends counts as failed and does not hold up later changes", async () => {
  only("dock", (settings) => (settings.size === 1 ? new Promise(() => {}) : undefined));
  service.applier = new SettingsApplier({ log: service.log, rule: () => ({ waitMs: 30 }), giveUpMs: 60 });
  await service.saveSettings("dock", { size: 1 });
  await until(() => notices.length);
  expect(notices[0].text).toMatch(/It took too long\.$/u);
  expect(await service.saveSettings("dock", { size: 3 })).toBe(true);
});

test("network time is the computer's: a save of this group that would change it is refused, one that only carries an old value is not", async () => {
  services.SystemBusSettingsService = { getTimeSettings: async () => ({ timezone: "UTC", ntp: true }), setTimezone: async () => {} };
  services.OSProcessService = { runUserCommand: async () => ({ success: true, stdout: "" }) };
  await fs.writeFile(path.join(dir, "locale.json"), JSON.stringify({ timezone: "UTC", ntp: true, use24h: true }));
  await expect(service.saveSettings("locale", { timezone: "UTC", ntp: false })).rejects.toMatchObject({ details: { saved: false, reason: "NETWORK_TIME_NEEDS_ADMINISTRATOR" } });
  expect((await service.getSettings("locale")).ntp).toBe(true);
  await fs.writeFile(path.join(dir, "locale.json"), JSON.stringify({ timezone: "UTC", ntp: false, use24h: true })); // from an earlier version
  expect(await service.saveSettings("locale", { timezone: "Asia/Tokyo", ntp: false, use24h: true })).toBe(true);
});
