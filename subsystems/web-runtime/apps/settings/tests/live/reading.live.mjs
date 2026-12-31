// Settings, what a person reads there and the plain switches that the other scripts leave out: what is said about the disk,
// updates, permissions and deleted accounts, the guides, languages, styles, hidden apps and the screen reader.
// Each is done with the mouse and keyboard, compared with what the system answers, and put back afterwards.
// Run: just test-app-script <instance> <uid> settings/tests/live/reading.live.mjs [case]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const [, , uid, only] = process.argv, exec = promisify(execFile);
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const choose = (selector, value) => ({ action: "select", selector, value });
const check = (selector, value) => ({ action: "check", selector, value });
const rest = (ms) => ({ action: "sleep", ms });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const page = (id) => app.person([click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(1200)]);
const unfold = async (selector) => { const section = await ev(`return document.querySelector(${JSON.stringify(selector)})?.closest(".settings-accordion-group:not(.expanded)")?.dataset.section ?? null;`); if (section) await app.person([click(`.settings-accordion-group[data-section="${section}"] .settings-accordion-title`), rest(600)]); };
const settings = (name) => app.rpc("OSConfigurationRpc.getSettings", { name });
const comes = (probe, what) => app.until(probe, what, 20_000);
const keep = async (read, back) => { const before = await read(); app.cleanup(() => back(before)); return before; };
const text = (selector) => ev(`return document.querySelector(${JSON.stringify(selector)})?.innerText ?? null;`);
const windowOf = async (appId) => (await app.rpc("DesktopWindowRpc.listWindows")).find((one) => one.appId === appId);
/** Something that opens a page in the Browser, which was closed before and is closed after it. */
const opensBrowser = async (...steps) => {
  assert.ok(!(await windowOf("org.appmage.Browser")), "The Browser is open already");
  await app.person(steps); const { id } = await comes(() => windowOf("org.appmage.Browser"), "The Browser did not open");
  await app.hands.do([{ wait: 2 }]); await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); await comes(async () => !(await windowOf("org.appmage.Browser")), "The Browser is still open");
};

const CASES = [];
const add = (id, name, job, run, more = {}) => CASES.push({ id, name, job, run, ...more });

add("pages", "Every page of the list opens", ["list-pages"], async () => {
  const tabs = await ev('return [...document.querySelectorAll(".sidebar-btn[data-tab]")].filter((e) => !e.disabled && e.getClientRects().length).map((e) => e.dataset.tab);'); assert.ok(tabs.length > 20, `Only ${tabs.length} pages`);
  const empty = []; for (const tab of tabs) { await page(tab); if (((await ev('return document.querySelector(".settings-content, main, #settings-content")?.innerText.trim().length ?? 0;')) || 0) < 10) empty.push(tab); }
  assert.deepEqual(empty, [], "Pages without anything on them");
}, { tab: "appearance" });
add("ai-agent", "Whether the Assistant is ready, off and on again", ["ai-agent-status", "ai-agent-turn-on-off"], async () => {
  const read = async () => (await app.rpc("AiAgentRpc.getAgentSettings")).enabled !== false; await keep(read, (enabled) => app.rpc("AiAgentRpc.saveAgentSettings", { settings: { enabled } }));
  const { reason, ready } = await app.rpc("AiAgentRpc.getReadiness"); const card = await ev('return document.querySelector(".aia-readiness")?.dataset.reason ?? null;');
  assert.equal(card === null, ready === true || reason === "ready", `The page says ${card}, the system ${reason}`);
  await app.person([check("#aia-enabled", false)]); await comes(async () => !(await read()), "The Assistant is still on");
  await app.person([rest(800), check("#aia-enabled", true)]); await comes(read, "The Assistant is still off");
});
add("updates", "Look for a newer version", ["updates-check"], async () => {
  if (!(await ev('return Boolean(document.querySelector(\'[data-act="check"]\'));'))) app.notHere("A development image has no updates to look for");
  await app.person([click('[data-act="check"]'), rest(4000)]); assert.notEqual((await app.rpc("UpdateRpc.getStatus")).state, "CHECKING");
});
add("storage-analyzer", "What is kept of deleted accounts", ["storage-analyzer-deleted-accounts"], async () => {
  const { accounts } = await app.rpc("DiskRpc.listKeptAccounts"); if (!accounts.length) app.notHere("Nothing is kept of a deleted account here");
  await comes(async () => { const words = await ev("return document.body.innerText;"); return accounts.every(({ username }) => words.includes(username)); }, "The page doesn't name them");
});
add("app-permissions", "What the installed apps and web sites may use", ["app-permissions-list", "app-permissions-sites-list"], async () => {
  const { apps } = await app.rpc("AppPermissionsRpc.listApps", {}), { entries } = await app.rpc("SitePermissionsRpc.list", {});
  assert.deepEqual(await ev('return [...document.querySelectorAll(".app-permissions-app")].map((e) => e.dataset.appId).sort();'), apps.map((one) => one.appId).sort());
  const words = await ev("return document.body.innerText;"); assert.ok(entries.every(({ origin }) => words.includes(new URL(origin).host)), "A web site is missing");
});
add("ai-models", "A model's own page in the Browser", ["ai-models-open-page"], async () => {
  if (!(await ev('return document.querySelectorAll(".lam-link").length;'))) app.notHere("No model is listed on this computer");
  await opensBrowser(click(".lam-link"));
});
add("date-time", "The time zone of the place where the computer is comes first", ["date-time-suggested-place"], async () => {
  const guess = await app.rpc("SystemRpc.guessLocation", {}); if (!guess?.timezone) app.notHere("The lookup of the place gave no answer");
  await app.person([click(".os-tz-change"), rest(1200)]); assert.match(await text(".os-tz-list") || "", new RegExp(guess.timezone.split("/").at(-1).replaceAll("_", "[ _]"), "u"));
  await app.hands.do([{ key: "Escape" }]);
}, { tab: "locale" });
add("launcher-apps", "An app hidden in the launcher, and shown again", ["launcher-hide-app"], async () => {
  const box = '.app-visibility-toggle[data-id="org.appmage.Calculator"]', read = () => ev(`return document.querySelector(${JSON.stringify(box)}).checked;`);
  await unfold(box); assert.equal(await read(), true, "Calculator is hidden already"); app.cleanup(() => app.rpc("DesktopAppRegistryRpc.toggleAppVisibility", { appId: "org.appmage.Calculator", visible: true }));
  await app.person([check(box, false), rest(1500)]); await app.close(); await app.openFromLauncher(); await page("launcher-apps"); await unfold(box); assert.equal(await read(), false, "It is shown again after Settings was opened anew");
  await app.person([check(box, true), rest(1500)]); assert.equal(await read(), true);
});
add("default-apps", "An app that is not kept ready", ["windows-not-ready-apps"], async () => {
  const read = async () => (await settings("desktop-behavior")).notReadyApps || "", was = await keep(read, (notReadyApps) => app.rpc("OSConfigurationRpc.setSetting", { group: "desktop-behavior", key: "notReadyApps", value: notReadyApps }));
  const id = await ev('return document.querySelector("input[data-ready-app]:checked:not(:disabled)")?.dataset.readyApp ?? null;'); if (!id) app.notHere("No app is kept ready here");
  const box = `input[data-ready-app="${id}"]`; await unfold(box);
  await app.person([check(box, false)]); await comes(async () => (await read()).includes(id), "It is still kept ready");
  await app.person([rest(800), check(box, true)]); await comes(async () => (await read()) === was, "It is not kept ready again");
});
add("accessibility", "The screen reader on and off", ["accessibility-screen-reader"], async () => {
  const read = async () => (await settings("accessibility")).screenReader === true; assert.equal(await read(), false, "It is on already"); app.cleanup(() => app.rpc("OSConfigurationRpc.setSetting", { group: "accessibility", key: "screenReader", value: false }));
  const runs = () => exec("pgrep", ["-u", String(uid), "-f", "[o]rca"]).then(() => true, () => false);
  await app.person([check("#a11y-screen-reader", true)]); await comes(async () => await read() && await runs(), "No screen reader runs");
  await app.person([check("#a11y-screen-reader", false)]); await comes(async () => !(await read()) && !(await runs()), "The screen reader still runs");
});
add("background", "Another picture of the style, and following the style again", ["background-style-picture"], async () => {
  const read = async () => { const all = await app.rpc("WallpaperRpc.getWallpapers"); return all.desktopConfig ?? all.desktop ?? all.config; };
  const was = await keep(read, (config) => app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config }));
  await app.person([click('.bg-type-tab[data-type="image"]'), wait(".preset-image"), rest(500), click('.preset-image:not(.selected):not([data-follow="1"])')]); const other = await comes(async () => { const now = await read(); return JSON.stringify(now) !== JSON.stringify(was) && now.value ? now : null; }, "The picture is the same");
  await app.person([rest(800), check("#bg-follow-style-desktop", true)]); await comes(async () => (await read()).value !== other.value || (await read()).type === "theme", "It doesn't follow the style");
});
add("language", "Another language, and English again", ["language-choose"], async () => {
  const read = async () => (await settings("locale")).language || "en", was = await keep(read, (value) => app.rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "language", value })), other = was === "es" ? "en" : "es";
  await app.person([choose("#desktop-language-select", other)]); await comes(async () => await read() === other, "The language is the same"); await comes(async () => (await ev("return document.documentElement.lang;").catch(() => "")).startsWith(other), "The page still speaks the other one");
  await app.person([rest(2500), choose("#desktop-language-select", was)]); await comes(async () => await read() === was, "The language didn't come back"); await comes(async () => (await ev("return document.documentElement.lang;").catch(() => "")).startsWith(was), "The page still speaks the other one");
});
add("appearance", "Another style, and the one before", ["appearance-style"], async () => {
  const read = async () => (await settings("appearance")).themeId, was = await read();
  const other = await ev('const e = document.querySelector("#theme-id-select"); return [...e.options].find((o) => o.value && o.value !== e.value && !o.disabled)?.value;'); app.cleanup(async () => { if (await read() !== was) await app.rpc("OSConfigurationRpc.setDesktopStyle", { style: was }); });
  await app.person([choose("#theme-id-select", other)]); await comes(async () => await read() === other, "The style is the same");
  await app.hands.do([{ wait: 4 }]); await app.person([choose("#theme-id-select", was)]); await comes(async () => await read() === was, "The style didn't come back"); await app.hands.do([{ wait: 4 }]);
});

try {
  await app.pastWelcome(); await app.openFromLauncher();
  for (const [name, job, why] of [["The guides in the Browser", ["help-online", "help-open"], "Settings has no such page any more: Help is an app of its own"], ["Unlock Settings and lock it again", ["administrator-lock", "menu-administrator-lock", "person-step-start"], "Asks for an administrator's password, which a script never types"], ["How the disk is protected, what is in quarantine, and whether remote login is on", ["security-disk-protection", "security-quarantine-list", "firewall-remote-login-status"], "The page opens only with an administrator's password, which a script never types"], ["Clear the recent files", "file-search-clear-recent", "The person's own list would be lost"], ["Another picture of oneself", "my-account-photo", "The person's own picture would be replaced"]]) app.notRun(name, { job, way: "person" }, why);
  for (const { id, tab = id, name, job, run } of CASES.filter((item) => !only || item.id === only)) {
    await app.test(name, { job, way: "person", again: true }, async () => { await page(tab); await run(); });
  }
  await app.again();
} finally { await app.finish(); }
