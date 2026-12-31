// The live cases of Settings' pages for look, input and apps: every job of qualification/part-c.json has a case or a reason
// why a script can't try it. The result is read from what is stored or set, never from the window. Each group of settings is
// put back as it was. Started by tests/live/part-c.live.mjs; tests/part-c-live-cases.test.js checks that no job is left out.
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { NOT_SWITCHED, keepGroup, tryGroup, trySetting, unavailable } from "./live-settings.js";

/** @param {object} app a LiveApp  @param {{ jobs: object[] }} plan */
export async function partC(app, plan) {
  const kept = new Map(), tried = new Set();
  const input = (job) => job.execution.input;
  const settings = (name) => app.rpc("OSConfigurationRpc.getSettings", { name });
  const job = (id) => { const found = plan.jobs.find((item) => item.id === id); assert.ok(found, id); tried.add(id); return found; };
  const assistant = (id, name, run) => app.test(name, { job: job(id).id, way: "assistant" }, () => run(input(job(id))));
  const skip = (id, reason) => app.notRun(job(id).summary, { job: id, way: "assistant" }, reason);
  const page = (id, shows) => app.person([{ action: "click", selector: `.sidebar-btn[data-tab="${id}"]` }, { action: "wait", selector: shows, state: "enabled", timeout: 15_000 }]); // a switch's own box is not drawn
  const stored = (group, key, value) => app.until(async () => JSON.stringify((await settings(group))[key]) === JSON.stringify(value), `${group}.${key} is not ${JSON.stringify(value)}`, 10_000);
  const isChecked = async (selector) => (await app.person([{ action: "eval", code: `return document.querySelector(${JSON.stringify(selector)}).checked;` }]))[0];

  // As a person: one control of each kind, checked in what is stored, and still there after closing and opening again.
  const switches = [
    ["appearance-reduced-motion", "appearance", "#appearance-reduced-motion", "appearance", "reducedMotion"],
    ["windows-snap-to-grid", "desktop-behavior", '.window-behavior-toggle[data-key="snapToGrid"]', "desktop-behavior", "snapToGrid"],
    ["sound-feedback-sounds", "audio", '.system-sound-switch[data-key="feedbackSounds"]', "sounds", "feedbackSounds"],
    ["power-low-battery-warning", "power", '.power-toggle[data-key="lowBatteryWarning"]', "power", "lowBatteryWarning"],
    ["file-search-show-hidden", "file-index", "#file-index-hidden", "file-index", "showHidden"],
  ];
  // The page shows the battery's switches only on a computer with a battery.
  if (!(await app.rpc("PowerRpc.getState").catch(() => null))?.battery?.available) {
    app.notRun("Warn when the battery is low. With the page's switch", { job: "power-low-battery-warning", way: "person" }, "This machine has no battery");
    switches.splice(switches.findIndex(([id]) => id === "power-low-battery-warning"), 1);
  }
  const chosen = new Map();
  for (const [index, [id, tab, control, group, key]] of switches.entries()) {
    await app.test(`${job(id).summary} With the page's switch`, { job: id, way: "person" }, async () => {
      if (index === 0) await app.openFromLauncher();
      await keepGroup(app, group, kept);
      await page(tab, control);
      const next = !(await isChecked(control));
      await app.person([{ action: "check", selector: control, value: next }]);
      await stored(group, key, next);
      chosen.set(id, next);
    });
  }
  await app.test("The switches still show what was chosen after Settings was closed", { job: switches.map(([id]) => id), way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    for (const [id, tab, control] of switches) {
      await page(tab, control);
      assert.equal(await isChecked(control), chosen.get(id), id);
    }
  });
  await app.test("Values that don't exist are refused and nothing changes", { job: switches.map(([id]) => id), way: "failure" }, async () => {
    for (const [, , , group, key] of switches) {
      const before = (await settings(group))[key];
      const answer = await app.rpc("OSConfigurationRpc.setSetting", { group, key, value: "perhaps" });
      assert.deepEqual([answer.ok, answer.code], [false, "INVALID_VALUE"]);
      assert.deepEqual((await settings(group))[key], before);
    }
  });

  // The Assistant's way: every setting by its key, then the pages that save a group.
  for (const item of plan.jobs.filter(({ execution }) => execution.reference === "OSConfigurationRpc.setSetting")) {
    if (NOT_SWITCHED[item.id]) { skip(item.id, NOT_SWITCHED[item.id]); continue; }
    if (item.id === "display-scale") continue;
    const why = await unavailable(app, item.execution.input).catch(() => null); // any other trouble shows in the case
    if (why) { skip(item.id, why); continue; }
    await assistant(item.id, item.summary, (given) => trySetting(app, given, kept));
  }
  for (const item of plan.jobs.filter(({ id, execution: { reference, input: given } }) => reference === "OSConfigurationRpc.saveSettings" && !["audio", "display"].includes(given.name) && !["date-time-zone", "default-apps-reset"].includes(id)))
    await assistant(item.id, item.summary, (given) => tryGroup(app, given, kept));
  skip("date-time-suggested-place", "The card is answered by a person each time; asks-a-person.test.js checks what it says");
  await assistant("date-time-zone", "The computer's own time zone follows", async ({ name, settings: { timezone: listed } }) => {
    const zone = async () => (await app.rpc("SystemRpc.getTimezone")).timezone, before = await zone(), timezone = before === listed ? "Asia/Tokyo" : listed;
    app.cleanup(async () => { await tryGroup(app, { name, settings: { timezone: before } }, kept); assert.equal(await zone(), before); });
    await tryGroup(app, { name, settings: { timezone } }, kept);
    assert.equal(await zone(), timezone);
  });
  await assistant("default-apps-reset", "Every default app back to the first choice", async ({ name }) => {
    await tryGroup(app, { name, settings: { "text/x-appmage-live-test": "org.appmage.TextEditor" } }, kept);
    await app.rpc("OSConfigurationRpc.saveSettings", { name, settings: {} });
    assert.equal((await settings(name))["text/x-appmage-live-test"], undefined);
  });

  // Look
  await assistant("appearance-mode", "Light and dark", async () => {
    const { theme } = await app.rpc("OSConfigurationRpc.getAppearanceTheme"), other = theme === "dark" ? "light" : "dark";
    app.cleanup(() => app.rpc("OSConfigurationRpc.setAppearanceTheme", { mode: theme }));
    await app.rpc("OSConfigurationRpc.setAppearanceTheme", { mode: other });
    assert.equal((await settings("appearance")).theme, other);
  });
  await assistant("appearance-style", "Another desktop style", async () => {
    const before = (await settings("appearance")).themeId, others = (await app.rpc("ThemeRpc.listThemes")).filter((theme) => theme.id !== before);
    assert.ok(others.length, "Only one style is installed");
    app.cleanup(() => app.rpc("OSConfigurationRpc.setDesktopStyle", { style: before }));
    assert.equal((await app.rpc("OSConfigurationRpc.setDesktopStyle", { style: others[0].id })).ok, true);
    assert.equal((await settings("appearance")).themeId, others[0].id);
  });
  await assistant("appearance-delete-theme", "A theme that isn't there is not reported as deleted", async () => {
    const before = (await app.rpc("ThemeRpc.listThemes")).length;
    const answer = await app.rpc("ThemeRpc.removeTheme", { id: "appmage-live-no-such-theme" }).catch(() => false);
    assert.notEqual(answer, true);
    assert.equal((await app.rpc("ThemeRpc.listThemes")).length, before);
  });
  skip("appearance-more-themes", "Opens App Center, which has a script of its own");
  const background = async (config) => {
    const { desktopConfig } = await app.rpc("WallpaperRpc.getWallpapers");
    if (!kept.has("wallpaper")) { kept.set("wallpaper", desktopConfig); app.cleanup(() => app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: desktopConfig })); }
    await app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config });
    const now = (await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig;
    assert.deepEqual([now.type, now.value], [config.type, config.value]);
  };
  for (const id of ["background-colour", "background-style-picture", "background-dynamic"]) await assistant(id, job(id).summary, ({ config }) => background(config));
  await assistant("background-own-picture", "A picture that isn't there is refused and the wallpaper stays", async () => {
    const before = (await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig;
    await assert.rejects(app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: { type: "image", value: "~/appmage-live-no-such-picture.jpg" } }));
    assert.deepEqual((await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig, before);
  });
  await assistant("background-keep-side", "The side that stays is kept with the background", async ({ config: { layout } }) => {
    await background({ type: "color", value: "#123456", layout });
    assert.equal((await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig.layout, layout);
  });
  await assistant("dock-panel-place", "The panel's height", async () => {
    const { panels: [panel] } = await app.rpc("OSConfigurationRpc.getPanels"), height = panel.height === 48 ? 56 : 48;
    await keepGroup(app, "panel", kept);
    assert.equal((await app.rpc("OSConfigurationRpc.setPanel", { panelId: panel.id, height })).ok, true);
    assert.equal((await app.rpc("OSConfigurationRpc.getPanels")).panels.find(({ id }) => id === panel.id).height, height);
  });
  await assistant("dock-panel-applets", "An applet is added to the panel", async ({ addApplet }) => {
    const { panels: [panel] } = await app.rpc("OSConfigurationRpc.getPanels");
    if (JSON.stringify(panel).includes(addApplet.id)) await app.rpc("OSConfigurationRpc.setPanel", { panelId: panel.id, removeApplet: addApplet.id });
    assert.equal((await app.rpc("OSConfigurationRpc.setPanel", { panelId: panel.id, addApplet })).ok, true);
    assert.ok(JSON.stringify((await app.rpc("OSConfigurationRpc.getPanels")).panels.find(({ id }) => id === panel.id)).includes(addApplet.id));
  });
  await assistant("display-scale", "The scale of the screen", async (given) => {
    const { value: before } = await app.rpc("OSConfigurationRpc.getSetting", { group: "display", key: "scale" }), next = before === given.value ? 1 : given.value;
    app.cleanup(() => app.rpc("OSConfigurationRpc.setSetting", { ...given, value: before }));
    assert.equal((await app.rpc("OSConfigurationRpc.setSetting", { ...given, value: next })).ok, true);
    await app.until(async () => (await app.rpc("OSConfigurationRpc.getDisplays")).some(({ scale }) => Number(scale) === next), "The scale did not change", 10_000);
  });
  skip("display-arrangement", "Needs two screens and a person who answers Keep");
  for (const id of ["display-brightness", "display-night-light-per-display", "display-variable-refresh", "display-ten-bit", "display-panels", "display-dock-windows", "dock-panel-of-a-display"])
    skip(id, "Needs a second display, which the test machines don't have");
  const night = await app.rpc("SystemRpc.getNightLight").catch(() => null);
  app.cleanup(async () => {
    if (!night) return;
    await app.rpc("SystemRpc.setNightLight", { warmth: night.warmth, schedule: night.schedule, from: night.from, until: night.until });
    await app.rpc("SystemRpc.setSystemControl", { type: "nightLight", value: night.on });
  });
  await assistant("display-night-light-warmth", "Night light's warmth", async (given) => {
    await app.rpc("SystemRpc.setNightLight", given);
    assert.equal((await app.rpc("SystemRpc.getNightLight")).warmth, given.warmth);
  });
  await assistant("display-night-light-times", "Night light's times", async (given) => {
    await app.rpc("SystemRpc.setNightLight", given);
    const { schedule, from, until } = await app.rpc("SystemRpc.getNightLight");
    assert.deepEqual({ schedule, from, until }, given);
  });
  await assistant("display-night-light", "Night light on and off", async () => {
    for (const value of [!night.on, night.on]) {
      await app.rpc("SystemRpc.setSystemControl", { type: "nightLight", value });
      await app.until(async () => (await app.rpc("SystemRpc.getNightLight")).on === value, `Night light is not ${value ? "on" : "off"}`, 10_000);
    }
  });

  // Sound: without a sound device there is nothing to choose or hear.
  const sound = await app.rpc("OSConfigurationRpc.getAudioState").catch(() => null);
  for (const [id, key, needs] of [["sound-output-volume", "volume", sound?.sinks?.length], ["sound-input-volume", "inputVolume", sound?.sources?.length]]) {
    if (!needs) { skip(id, "This machine has no such sound device"); continue; }
    await assistant(id, job(id).summary, async () => {
      const next = sound[key] === 40 ? 50 : 40;
      app.cleanup(() => app.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { [key]: sound[key] } }));
      await app.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { [key]: next } });
      await app.until(async () => (await app.rpc("OSConfigurationRpc.getAudioState"))[key] === next, "The volume did not change", 10_000);
    });
  }
  for (const [id, key, defaultKey] of [["sound-output-device", "sinks", "defaultSinkId"], ["sound-input-device", "sources", "defaultSourceId"]]) {
    const other = sound?.[key]?.find((device) => device.id !== sound[defaultKey]);
    if (!other) { skip(id, "This machine has no second device to choose"); continue; }
    await assistant(id, job(id).summary, async () => {
      app.cleanup(() => app.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { [defaultKey]: sound[defaultKey] } }));
      await app.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { [defaultKey]: other.id } });
      await app.until(async () => (await app.rpc("OSConfigurationRpc.getAudioState"))[defaultKey] === other.id, "The device was not chosen", 10_000);
    });
  }
  await assistant("sound-category-volume", "The volume of one kind of sound", async ({ category, value }) => {
    const before = (await app.rpc("AudioEngineRpc.getCategoryVolumes"))[category], next = before === value ? value - 10 : value;
    app.cleanup(() => app.rpc("AudioEngineRpc.setCategoryVolume", { category, value: before }));
    await app.rpc("AudioEngineRpc.setCategoryVolume", { category, value: next });
    assert.equal((await app.rpc("AudioEngineRpc.getCategoryVolumes"))[category], next);
  });
  for (const id of ["sound-test-speaker", "sound-hear-event"]) skip(id, "Whether a sound is heard is judged by a person");
  skip("sound-test-microphone", "Opens a microphone; needs one and somebody who speaks");

  // Notifications
  await assistant("notifications-focus-mode", "Do Not Disturb on and off", async ({ mode }) => {
    const before = (await app.rpc("NotificationRpc.getFocus")).active?.id || "off";
    app.cleanup(() => app.rpc("NotificationRpc.setFocusMode", { mode: before }));
    for (const wanted of ["off", mode]) {
      await app.rpc("NotificationRpc.setFocusMode", { mode: wanted });
      assert.equal((await app.rpc("NotificationRpc.getFocus")).active?.id || "off", wanted);
    }
  });
  const FOCUS = "appmage-live-focus", has = async () => (await app.rpc("NotificationRpc.getFocus")).modes.some(({ id }) => id === FOCUS);
  await assistant("notifications-save-focus-mode", "A focus mode of its own is added", async () => {
    app.cleanup(async () => { if (await has()) await app.rpc("NotificationRpc.deleteFocusMode", { id: FOCUS }); });
    await app.rpc("NotificationRpc.saveFocusMode", { id: FOCUS, name: "Live check" });
    assert.ok(await has());
  });
  await assistant("notifications-delete-focus-mode", "and deleted", async () => {
    await app.rpc("NotificationRpc.deleteFocusMode", { id: FOCUS });
    assert.equal(await has(), false);
  });
  const APP = "org.appmage.Calculator";
  await assistant("notifications-app-priority", "What notifications of an app may do", async ({ priority }) => {
    await keepGroup(app, "notifications", kept);
    for (const wanted of ["normal", priority]) {
      await app.rpc("NotificationRpc.setAppPriority", { appId: APP, priority: wanted });
      assert.equal((await settings("notifications")).appPriority?.[APP] || "normal", wanted);
    }
  });
  await assistant("notifications-summary-leave-out", "An app left out of the summaries", async () => {
    await keepGroup(app, "notifications", kept);
    for (const excluded of [false, true]) {
      await app.rpc("NotificationRpc.setSummaryExcluded", { appId: APP, excluded });
      assert.equal(((await settings("notifications")).summaryExcludedApps || []).includes(APP), excluded);
    }
  });

  // Apps
  await assistant("launcher-hide-app", "An app hidden in the launcher and shown again", async ({ appId }) => {
    const shown = async () => (await app.rpc("DesktopAppRegistryRpc.listApps")).find(({ id }) => id === appId).visible !== false;
    const before = await shown();
    app.cleanup(() => app.rpc("DesktopAppRegistryRpc.toggleAppVisibility", { appId, visible: before }));
    for (const visible of [!before, before]) { await app.rpc("DesktopAppRegistryRpc.toggleAppVisibility", { appId, visible }); assert.equal(await shown(), visible); }
  });
  const NAME = "AppMage live check", startup = async () => (await app.rpc("SystemRpc.listStartupApps")).filter(({ name }) => name === NAME);
  await assistant("startup-add", "A program added to the startup list", async () => {
    app.cleanup(async () => { for (const { id } of await startup()) await app.rpc("SystemRpc.removeStartupApp", { id }); });
    await app.rpc("SystemRpc.addStartupApp", { name: NAME, exec: "/usr/bin/true", comment: "" });
    assert.equal((await startup()).length, 1);
  });
  await assistant("startup-remove", "and taken off", async () => {
    for (const { id } of await startup()) await app.rpc("SystemRpc.removeStartupApp", { id });
    assert.equal((await startup()).length, 0);
  });
  skip("startup-window-options", "Needs an installed web app or program");
  const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), folder = path.join(home, `appmage-live-settings-${process.pid}`);
  const excluded = async () => (await settings("file-index")).excludedFolders?.includes(folder) === true;
  await assistant("file-search-add-folder", "A folder left out of the search", async ({ list }) => {
    await mkdir(folder);
    app.cleanup(() => rm(folder, { recursive: true, force: true }));
    await app.rpc("FileIndexRpc.addFolder", { list, path: folder });
    assert.equal(await excluded(), true);
  });
  await assistant("file-search-remove-folder", "and taken off the list", async ({ list }) => {
    await app.rpc("FileIndexRpc.removeFolder", { list, path: folder });
    assert.equal(await excluded(), false);
  });
  await assistant("file-search-rebuild", "The index is built again", async () => { assert.equal((await app.rpc("FileIndexRpc.rebuild")).ok, true); });
  skip("file-search-clear-recent", "Would clear the person's own history, which can't be put back");

  // Input, workspaces, windows, power
  await assistant("language-keyboard-layouts", "Two keyboard layouts", async (given) => {
    const now = async () => (await app.rpc("OSConfigurationRpc.getKeyboardState")).layouts.map(({ layout, variant }) => ({ layout, ...(variant ? { variant } : {}) }));
    const before = await now(), layouts = JSON.stringify(before) === JSON.stringify(given.layouts) ? [{ layout: "us" }] : given.layouts;
    app.cleanup(async () => { await app.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts: before }); assert.deepEqual(await now(), before); });
    await app.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts });
    assert.deepEqual(await now(), layouts);
  });
  await assistant("keyboard-set-shortcut", "A shortcut gets other keys", async ({ id }) => {
    const keys = async () => (await app.rpc("OSConfigurationRpc.getGlobalShortcuts")).shortcuts.find((item) => item.id === id);
    const before = await keys(), next = "Super + Shift + F9";
    assert.ok(before, `${id} is not listed`);
    app.cleanup(async () => { await app.rpc("OSConfigurationRpc.setShortcut", { id, keys: before.changed ? before.keys : null }); assert.equal((await keys()).value, before.value); });
    assert.equal((await app.rpc("OSConfigurationRpc.setShortcut", { id, keys: next })).ok, true);
    assert.match((await keys()).value, /F9/u);
  });
  skip("keyboard-reset-shortcuts", "Would also reset shortcuts the person chose; setting one is tried above");
  await assistant("workspaces-grid", "Another number of workspaces", async () => {
    const { columns = 2, rows = 1 } = await settings("workspaces"), width = columns === 3 ? 2 : 3;
    app.cleanup(() => app.rpc("DesktopWindowRpc.configureWorkspaceGrid", { width: columns, height: rows }));
    await app.rpc("DesktopWindowRpc.configureWorkspaceGrid", { width, height: rows });
    assert.equal((await settings("workspaces")).columns, width);
  });
  const LAYOUT = "AppMage live check", saved = async () => (await app.rpc("DesktopWindowRpc.listWindowPlaces")).layouts.some(({ name }) => name === LAYOUT);
  await assistant("windows-save-layout", "The open windows as a layout", async () => {
    app.cleanup(async () => { if (await saved()) await app.rpc("DesktopWindowRpc.deleteWindowLayout", { name: LAYOUT }); });
    assert.equal((await app.rpc("DesktopWindowRpc.saveWindowLayout", { name: LAYOUT })).ok, true);
    assert.ok(await saved());
  });
  await assistant("windows-restore-layout", "brought back", async () => { assert.equal((await app.rpc("DesktopWindowRpc.restoreWindowLayout", { name: LAYOUT })).ok, true); });
  await assistant("windows-delete-layout", "and deleted", async () => {
    await app.rpc("DesktopWindowRpc.deleteWindowLayout", { name: LAYOUT });
    assert.equal(await saved(), false);
  });
  skip("windows-forget-places", "Would forget the person's own window places, which can't be put back");
  const power = async () => (await app.rpc("PowerRpc.getState")).powerMode, mode = await power().catch(() => null);
  const otherMode = mode?.available && mode.profiles.map(({ profile }) => profile).find((profile) => profile !== mode.active);
  if (!otherMode) skip("power-mode", "This machine offers no choice of power modes");
  else await assistant("power-mode", "Another power mode", async () => {
    app.cleanup(() => app.rpc("PowerRpc.setPowerMode", { mode: mode.active }));
    const answer = await app.rpc("PowerRpc.setPowerMode", { mode: otherMode });
    assert.equal(answer.ok, true, answer.error);
    assert.equal((await power()).active, otherMode);
  });

  for (const item of plan.jobs.filter(({ permission }) => permission === "privileged")) skip(item.id, "An administrator approves it with a password; tried by login-and-users.live.mjs and clock.live.mjs");
  const open = plan.jobs.filter(({ id }) => !tried.has(id)).map(({ id }) => id);
  await app.test("Every job of the list has a case here", { job: "settings-part-c", way: "assistant" }, async () => { assert.deepEqual(open, []); });
}
