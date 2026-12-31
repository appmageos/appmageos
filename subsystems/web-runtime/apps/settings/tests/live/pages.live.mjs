// Settings, what takes more than one control: a shortcut, a language and a keyboard, places and clocks, programs at login,
// default apps, focus modes, panels, window layouts, folders of the search, backgrounds, sounds, sizes and profiles.
// Each is done with the mouse and keyboard, read back from what the system stores, and put back afterwards.
// Whole lists of the person (window places, recent files, own shortcuts, the trash) are only emptied in a virtual machine.
// Run: just test-app-script <instance> <uid> settings/tests/live/pages.live.mjs [page]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid, only] = process.argv, exec = promisify(execFile);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const word = `Live${Date.now().toString(36)}`, VM = (await readFile("/sys/class/dmi/id/sys_vendor", "utf8").catch(() => "")).trim() === "QEMU";
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const type = (selector, value) => ({ action: "type", selector, value });
const press = (selector, key) => ({ action: "key", selector, key });
const choose = (selector, value) => ({ action: "select", selector, value });
const rest = (ms) => ({ action: "sleep", ms });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const page = (id) => app.person([click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(900)]);
const unfold = async (selector) => { const section = await ev(`return document.querySelector(${JSON.stringify(selector)})?.closest(".settings-accordion-group:not(.expanded)")?.dataset.section ?? null;`); if (section) await app.person([click(`.settings-accordion-group[data-section="${section}"] .settings-accordion-title`), rest(600)]); };
const settings = (name) => app.rpc("OSConfigurationRpc.getSettings", { name });
const setting = (group, key, value) => app.rpc("OSConfigurationRpc.setSetting", { group, key, value });
const comes = (check, what) => app.until(check, what, 15_000);
/** What the person had, put back whatever happens. */
const keep = async (read, back) => { const before = await read(); app.cleanup(() => back(before)); return before; };
const own = (command, ...args) => exec("setpriv", ["--reuid", String(uid), "--regid", String(owner.gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, command, ...args]);
/** Yes to the question of the system, when there is one. */
const yes = () => app.overlay([{ ...wait('.oud-actions [data-action="confirm"]'), optional: true, timeout: 3_000 }, rest(500), { ...click('.oud-actions [data-action="confirm"]'), optional: true, timeout: 500 }]).catch(() => null);

const CASES = [];
const add = (id, name, job, run, more = {}) => CASES.push({ id, name, job, run, ...more });

add("notifications", "Notifications of one app: quieter, and left out of the summary", ["notifications-app-priority", "notifications-summary-leave-out"], async () => {
  const id = "org.appmage.Calculator", read = () => app.rpc("NotificationRpc.getFocus"), before = await read();
  app.cleanup(async () => { await app.rpc("NotificationRpc.setAppPriority", { appId: id, priority: before.appPriorities?.[id] ?? before.priorities?.[id] ?? "normal" }); await app.rpc("NotificationRpc.setSummaryExcluded", { appId: id, excluded: false }); });
  await app.person([choose(`select[data-app-priority="${id}"]`, "quiet")]);
  await comes(async () => JSON.stringify(await read()) !== JSON.stringify(before), "Nothing changed for the app");
  assert.match(JSON.stringify(await read()), /org\.appmage\.Calculator"?:?"?[^}]*quiet/u);
  await app.person([click(`[data-summary-exclude="${id}"]`)]);
  await comes(async () => ((await settings("notifications")).summaryExcludedApps || []).includes(id), "It is still in the summary");
});
add("notifications", "A focus mode of one's own, and away with it", ["notifications-save-focus-mode", "notifications-delete-focus-mode"], async () => {
  const mine = async () => ((await app.rpc("NotificationRpc.getFocus")).modes || []).find((mode) => mode.name === word);
  app.cleanup(async () => { const mode = await mine(); if (mode) await app.rpc("NotificationRpc.deleteFocusMode", { id: mode.id }); });
  await app.person([click("#focus-mode-new"), wait("#focus-edit-name"), { action: "clear", selector: "#focus-edit-name" }, type("#focus-edit-name", word), click("#focus-edit-save")]);
  await comes(mine, "The mode is not kept");
  await app.person([rest(800), click(".ntp-mode[data-edit-mode]", word), rest(500), click("#focus-edit-delete")]); await yes();
  await comes(async () => !(await mine()), "The mode is still there");
});
add("audio", "Hear the speakers, an event sound and the microphone", ["sound-test-speaker", "sound-hear-event", "sound-test-microphone"], async () => {
  const streams = async (kind) => (await own("pactl", "list", "short", kind).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean).length;
  // The tone of a speaker lasts half a second: listened to while the button is pressed.
  const louder = async (kind, work, what) => { const before = await streams(kind); let heard = false, done = false; const listen = (async () => { while (!done && !heard) heard = await streams(kind) > before; })(); await work(); await app.until(async () => heard, what, 4_000).finally(() => { done = true; }); await listen; };
  await louder("sink-inputs", () => app.person([click('.btn-speaker-test[data-channel="left"]')]), "The left speaker is not tested");
  await app.person([rest(2500)]);
  await louder("sink-inputs", () => app.person([click('.btn-sound-sample[data-sample-event="message-new-instant"]')]), "The sound is not played");
  await louder("source-outputs", () => app.person([click("#btn-toggle-mic-test")]), "Nobody listens to the microphone");
  const on = await streams("source-outputs"); await app.person([click("#btn-toggle-mic-test")]);
  await comes(async () => await streams("source-outputs") < on, "The microphone is still listened to");
});
add("locale", "Another place, and one more clock of the world", ["date-time-zone", "date-time-world-clocks"], async () => {
  const before = await keep(() => settings("locale"), (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: { timezone: was.timezone, worldClocks: was.worldClocks } }));
  await app.person([type("#world-clock-filter", "Nairobi"), wait('.os-tz-option[data-zone="Africa/Nairobi"]'), click('.os-tz-option[data-zone="Africa/Nairobi"]')]);
  await comes(async () => (await settings("locale")).worldClocks.includes("Africa/Nairobi"), "The clock is not kept");
  await app.person([click('.delete-tag[data-tz="Africa/Nairobi"]')]);
  await comes(async () => !(await settings("locale")).worldClocks.includes("Africa/Nairobi"), "The clock is still there");
  await app.person([click("#timezone-change"), wait("#timezone-filter"), type("#timezone-filter", "Tokyo"), wait('.os-tz-option[data-zone="Asia/Tokyo"]'), click('.os-tz-option[data-zone="Asia/Tokyo"]')]);
  await comes(async () => (await settings("locale")).timezone === "Asia/Tokyo", "The place is not kept");
  assert.match((await exec("timedatectl", ["show", "-p", "Timezone"])).stdout, /Asia\/Tokyo/u, "the system's clock has another place");
  await app.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: { timezone: before.timezone } });
});
add("language", "Dates and numbers of another country", ["language-formats"], async () => {
  await keep(() => settings("locale"), (was) => setting("locale", "formats", was.formats ?? ""));
  const before = (await settings("locale")).formats;
  await app.person([click("#formats-change"), wait("#formats-filter"), type("#formats-filter", "United Kingdom"), wait("#formats-list [role=option]"), click("#formats-list [role=option]")]);
  await comes(async () => (await settings("locale")).formats !== before, "The formats are the same");
});
add("language", "One more keyboard layout, and away with it", ["language-keyboard-layouts"], async () => {
  const read = async () => (await app.rpc("OSConfigurationRpc.getKeyboardState")).layouts.map((item) => item.layout), before = await read();
  await keep(async () => (await app.rpc("OSConfigurationRpc.getKeyboardState")).layouts.map(({ layout, variant }) => ({ layout, ...(variant ? { variant } : {}) })), (layouts) => app.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts }));
  await app.person([choose("#keyboard-layout-add-select", "de"), rest(400), click('[data-keyboard-action="add"]')]);
  await comes(async () => (await read()).includes("de"), "The layout is not kept");
  await app.person([rest(600), click(`[data-keyboard-action="remove"][data-index="${before.length}"]`)]);
  await comes(async () => (await read()).join() === before.join(), "The layout is still there");
});
add("keyboard", "Other keys for the terminal", ["keyboard-set-shortcut"], async () => {
  const read = async () => JSON.stringify(await app.rpc("OSConfigurationRpc.getGlobalShortcuts")), before = await read();
  const mine = async () => (await app.rpc("OSConfigurationRpc.getGlobalShortcuts")).shortcuts.find((one) => one.id === "terminal");
  await keep(mine, async (was) => { await app.rpc("OSConfigurationRpc.setShortcut", { id: "terminal", keys: was.changed ? was.keys : null }); assert.equal((await mine()).keys, was.keys); });
  await app.person([click('.btn-record-shortcut[data-action="terminal"]'), wait("#btn-save-recorder")]);
  await app.hands.do([{ wait: 0.5 }, { key: "Super+Shift+y" }, { wait: 0.6 }]);
  await app.person([click("#btn-save-recorder")]);
  await comes(async () => (await read()) !== before, "The keys are the same");
});
add("keyboard", "All shortcuts as they were made", ["keyboard-reset-shortcuts"], async () => {
  const read = async () => JSON.stringify(await app.rpc("OSConfigurationRpc.getGlobalShortcuts"));
  await app.rpc("OSConfigurationRpc.setShortcut", { id: "terminal", keys: "Super+Shift+Y" });
  const other = await read(); await page("about"); await page("keyboard");
  await app.person([click("#btn-reset-shortcuts")]); await yes();
  await comes(async () => (await read()) !== other, "The keys are the same");
}, { vm: "The person's own shortcuts would be lost" });
add("startup", "A program at login, and away with it", ["startup-add", "startup-remove"], async () => {
  const mine = async () => { const all = await app.rpc("SystemRpc.listStartupApps"); return (Array.isArray(all) ? all : all.apps || all.items).find((item) => item.name === word); };
  app.cleanup(async () => { const item = await mine(); if (item) await app.rpc("SystemRpc.removeStartupApp", { id: item.id }); });
  await app.person([click("#btn-show-add-startup"), wait("#startup-name"), type("#startup-name", word), type("#startup-exec", "/usr/bin/true"), type("#startup-comment", "for a test"), click("#btn-submit-add-startup")]); await yes();
  const { id } = await comes(mine, "The program is not kept");
  await app.person([rest(600), click(`.btn-delete-startup[data-id=${JSON.stringify(id)}]`)]); await yes();
  await comes(async () => !(await mine()), "The program is still there");
});
add("default-apps", "The app for a kind of file, a kind of one's own, and away with it", ["default-apps-choose", "default-apps-own-category"], async () => {
  await keep(() => settings("desktop.associations"), (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "desktop.associations", settings: was }));
  await keep(() => settings("default-app-categories"), (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "default-app-categories", settings: was }));
  const before = JSON.stringify(await settings("desktop.associations"));
  const pick = await ev('for (const e of document.querySelectorAll(".default-app-select")) { const other = [...e.options].find((o) => o.value && !o.disabled && o.value !== e.value); if (other) return { mime: e.dataset.mime, value: other.value }; } return null;');
  assert.ok(pick, "no kind of file has a choice here");
  await app.person([choose(`.default-app-select[data-mime="${pick.mime}"]`, pick.value)]);
  await comes(async () => JSON.stringify(await settings("desktop.associations")) !== before, "The choice is not kept");
  const mime = "application/x-appmage-live", kinds = async () => JSON.stringify(await settings("default-app-categories"));
  await app.person([type("#new-cat-label", word), type("#new-cat-mime", mime), click("#btn-add-default-category")]);
  await comes(async () => (await kinds()).includes(mime), "The kind is not kept");
  await app.person([rest(600), click(`.btn-delete-cat[data-mime="${mime}"]`)]); await yes();
  await comes(async () => !(await kinds()).includes(mime), "The kind is still there");
});
add("file-index", "A folder that is not searched, and searched again; the index anew", ["file-search-add-folder", "file-search-remove-folder", "file-search-rebuild"], async () => {
  const folder = await mkdtemp(path.join(home, "appmage-live-search-")); await chown(folder, owner.uid, owner.gid);
  const left = async () => JSON.stringify((await app.rpc("FileIndexRpc.getStatus"))).includes(path.basename(folder));
  app.cleanup(async () => { if (await left()) await app.rpc("FileIndexRpc.removeFolder", { list: "excluded", path: folder }); await rm(folder, { recursive: true, force: true }); });
  await app.person([click('[data-add-folder="excluded"]')]); await app.chooseFolder(folder);
  await comes(left, "The folder is not kept");
  await app.person([rest(600)]);
  await ev(`const b = [...document.querySelectorAll("[data-remove-folder]")].find((e) => (e.parentElement.textContent + (e.closest("[data-path]")?.dataset.path || "")).includes(${JSON.stringify(path.basename(folder))})); b?.setAttribute("data-live", "mine"); return Boolean(b);`);
  await app.person([click('[data-remove-folder][data-live="mine"]')]); await yes();
  await comes(async () => !(await left()), "The folder is still there");
  const at = async () => JSON.stringify(await app.rpc("FileIndexRpc.getStatus")), before = await at();
  await app.person([click("#file-index-rebuild")]); await yes();
  await comes(async () => (await at()) !== before, "The index is not made anew");
});
add("desktop-behavior", "Keep how the windows stand, take it back, and away with it", ["windows-save-layout", "windows-restore-layout", "windows-delete-layout"], async () => {
  const mine = async () => JSON.stringify(await app.rpc("DesktopWindowRpc.listWindowPlaces")).includes(word);
  app.cleanup(async () => { if (await mine()) await app.rpc("DesktopWindowRpc.deleteWindowLayout", { name: word }); });
  await app.person([type("#window-layout-name", word), click("#window-layout-save button")]);
  await comes(mine, "The layout is not kept");
  const row = `.window-layout-row[data-layout="${word}"]`, place = async () => { const [{ x, y, width, height }] = await app.windows(); return JSON.stringify([x, y, width, height]); };
  const before = await place();
  await app.person([rest(500), click(`${row} .window-layout-restore`), rest(1500)]);
  assert.equal(await place(), before, "the window stands elsewhere");
  await app.person([click(`${row} .window-layout-delete`)]); await yes();
  await comes(async () => !(await mine()), "The layout is still there");
});
add("desktop-behavior", "Forget where the windows were", ["windows-forget-places"], async () => {
  await app.person([click("#window-forget-places")]); await yes();
  await comes(async () => { const now = await app.rpc("DesktopWindowRpc.listWindowPlaces"); return !(now.places || now.windows || now.apps || []).length; }, "Places are still kept");
}, { vm: "The person's own places would be lost" });
add("dock", "One more panel, what is on it, how wide it is, and away with it", ["dock-add-delete-panel", "dock-panel-applets", "dock-panel-width"], async () => {
  const read = () => settings("panel"), panel = await keep(read, (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "panel", settings: was }));
  const dock = await keep(() => settings("dock"), (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "dock", settings: was }));
  await app.person([choose("#select-preset-mode", "custom"), wait("#btn-add-panel"), rest(1500)]);
  try {
    const had = (await read()).panels?.length ?? 1;
    await app.person([click("#btn-add-panel")]);
    await comes(async () => (await read()).panels?.length === had + 1, "There is no new panel");
    const last = async () => JSON.stringify((await read()).panels.at(-1)); let was = await last();
    const applet = await ev('const e = document.querySelector(".add-applet-select"); return [...e.options].find((o) => o.value && !o.disabled)?.value;');
    // The list goes back to its first line as soon as something was put on the panel.
    await app.person([rest(2500), choose(".add-applet-select", applet)]).catch(() => null);
    await comes(async () => (await last()) !== was, "Nothing came onto the panel"); was = await last();
    const width = await ev('const e = document.querySelector("#panel-max-width"); return [...e.options].find((o) => o.value && o.value !== e.value)?.value;');
    await app.person([rest(500), choose("#panel-max-width", width)]);
    await comes(async () => (await last()) !== was, "The width is the same");
    await app.person([rest(500), click("#btn-delete-panel")]); await yes();
    await comes(async () => (await read()).panels.length === had, "The panel is still there");
  } finally {
    // At once, not at the end: another bar moves the dialogs of the cases that follow.
    await app.person([{ action: "key", key: "Escape" }]).catch(() => null);
    await app.rpc("OSConfigurationRpc.saveSettings", { name: "dock", settings: dock }); await app.rpc("OSConfigurationRpc.saveSettings", { name: "panel", settings: panel }); await app.person([rest(1500)]);
  }
});
add("background", "A colour, a picture of the system, one of one's own, its side, and changing pictures", ["background-colour", "background-own-picture", "background-keep-side", "background-dynamic"], async () => {
  const read = async () => { const all = await app.rpc("WallpaperRpc.getWallpapers"); return all.desktopConfig ?? all.desktop ?? all.config; };
  const file = path.join(home, `${word}.png`); await keep(read, async (was) => { try { await app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: was }); } finally { await rm(file, { force: true }); } });
  await exec("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=teal:s=1280x800", "-frames:v", "1", file]); await chown(file, owner.uid, owner.gid);
  await app.person([click('.bg-type-tab[data-type="color"]'), wait(".preset-color"), click(".preset-color")]);
  await comes(async () => (await read()).type === "color", "The colour is not kept");
  await app.person([rest(500), click('.bg-type-tab[data-type="image"]'), wait("#custom-image-path-desktop"), { action: "clear", selector: "#custom-image-path-desktop" }, type("#custom-image-path-desktop", file), press("#custom-image-path-desktop", "Enter")]);
  await comes(async () => JSON.stringify(await read()).includes(word), "The picture is not kept");
  await app.person([rest(700), choose("#bg-layout-desktop", "cover-left")]);
  await comes(async () => (await read()).layout === "cover-left", "The side is not kept");
  await app.person([rest(500), click('.bg-type-tab[data-type="dynamic"]'), wait("#dyn-source-desktop"), rest(800)]);
  if ((await read()).type !== "dynamic") await app.person([choose("#dyn-source-desktop", await ev('const e = document.querySelector("#dyn-source-desktop"); return [...e.options].find((o) => o.value && o.value !== e.value).value;'))]);
  await comes(async () => (await read()).type === "dynamic", "Changing pictures are not kept");
});
add("storage-analyzer", "Clear one cache", ["storage-analyzer-clear-cache"], async () => {
  const size = async () => { const all = await app.rpc("DiskRpc.getCaches"); return all.own.items.find((item) => item.key === "appmage/thumbnails")?.sizeBytes ?? 0; };
  if (await ev('return Boolean(document.querySelector(\'.btn-clear-cache[data-key="appmage/thumbnails"]\'));')) { const before = await size(); await app.person([click('.btn-clear-cache[data-key="appmage/thumbnails"]')]); await yes(); await comes(async () => await size() < before, "The cache is as big as before"); }
});
add("ai-agent", "A profile of what the Assistant may do: a copy, chosen, and away with it", ["ai-agent-profile-copy", "ai-agent-profile-default", "ai-agent-profile-delete"], async () => {
  const read = () => app.rpc("AiAgentRpc.listPermissionProfiles"), ids = (all) => (all.profiles || all).map((item) => item.id), before = await read();
  app.cleanup(async () => { if (before.defaultId ?? before.default) await app.rpc("AiAgentRpc.setDefaultPermissionProfile", { id: before.defaultId ?? before.default }); for (const id of ids(await read())) if (!ids(before).includes(id)) await app.rpc("AiAgentRpc.deletePermissionProfile", { id }); });
  await unfold('[data-act="duplicate"]');
  await app.person([click('[data-act="duplicate"]')]); await yes();
  const id = await comes(async () => ids(await read()).find((one) => !ids(before).includes(one)), "There is no copy");
  const mark = (act) => ev(`const cards = [...document.querySelectorAll('[data-act="delete"]')].map((e) => { let c = e; while (c && !c.querySelector('[data-act="duplicate"]')) c = c.parentElement; return c; }); document.querySelectorAll("[data-live]").forEach((e) => e.removeAttribute("data-live")); const b = cards.at(-1)?.querySelector('[data-act="${act}"]'); b?.setAttribute("data-live", "mine"); return Boolean(b);`);
  await app.person([rest(700)]); await mark("default"); await app.person([click('[data-live="mine"]')]); await yes();
  await comes(async () => JSON.stringify(await read()).includes(`"${id}"`) && ((await read()).defaultId ?? (await read()).default) === id, "The copy is not the one for new conversations");
  await app.person([rest(700)]); await mark("delete"); await app.person([click('[data-live="mine"]')]); await yes();
  await comes(async () => !ids(await read()).includes(id), "The copy is still there");
});
add("display", "Everything bigger, kept after the question, and back", ["display-scale"], async () => {
  const read = async () => { const all = await app.rpc("OSConfigurationRpc.getDisplays"); return (all.displays || all.monitors || all)[0].scale; }, before = await read();
  const go = async (to) => { await app.person([choose("#mon-scale", String(to)), wait("#btn-keep-display"), click("#btn-keep-display")]); await comes(async () => Math.abs((await read()) - to) < 0.02, `The size is not ${to}`); await app.person([rest(2500)]); };
  const other = before === 1.5 ? 1.25 : 1.5; await go(other); await page("display"); await go(before);
});
add("pointer", "The right button first, for the left hand", ["pointer-left-handed-mode"], async () => {
  const read = async () => (await app.rpc("OSConfigurationRpc.getInputDevicesState")).left_handed_mode, before = await read();
  await keep(() => app.rpc("OSConfigurationRpc.getInputDevicesState"), (was) => app.rpc("OSConfigurationRpc.saveSettings", { name: "input-devices", settings: was }));
  // By the keyboard: the buttons of the mouse change places at that moment.
  await app.person([{ action: "focus", selector: "#mouse-hand-select" }]); await app.hands.do([{ wait: 0.3 }, { key: before ? "Up" : "Down" }, { wait: 0.4 }, { key: "Enter" }]);
  await comes(async () => (await read()) !== before, "The buttons are as before");
  await app.hands.do([{ wait: 1.5 }, { key: before ? "Down" : "Up" }, { wait: 0.4 }, { key: "Enter" }]);
  await comes(async () => (await read()) === before, "The buttons are not put back");
}, { tab: "mouse-touchpad" });
add("appearance", "More themes lie in App Center", ["appearance-more-themes"], async () => {
  const found = async () => (await app.rpc("DesktopWindowRpc.listWindows")).find((one) => one.appId === "org.appmage.AppCenter");
  assert.ok(!(await found()), "App Center is open already");
  await app.person([rest(1500), click("#appearance-more-themes")]);
  const { id } = await comes(found, "App Center did not open");
  await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); await comes(async () => !(await found()), "App Center is still open");
});

try {
  await app.openFromLauncher();
  app.notRun("Empty the trash from Settings", { job: "storage-analyzer-free-space", way: "person" }, "Asks for an administrator's password, which a script never types");
  for (const { id, tab = id, name, job, run, vm } of CASES.filter((item) => !only || item.id === only)) {
    if (vm && !VM) { app.notRun(name, { job, way: "person" }, vm); continue; }
    await app.test(name, { job, way: "person", again: true }, async () => {
      const own = app.cleanups.length; await page(tab);
      // Put back at once: the second time, in the window that was opened again, starts from what the person had too.
      try { await run(); } finally { while (app.cleanups.length > own) await app.cleanups.pop()(); }
    });
  }
  await app.again();
} finally { await app.finish(); }
