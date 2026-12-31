// Settings, the last jobs of a person that can be done anywhere (the search for printers, the tour, closing from the menu), and by name
// and reason those that this computer can't show: a second screen, an administrator's password, the person's own accounts.
// Run: just test-app-script <instance> <uid> settings/tests/live/last.live.mjs [case]
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const [, , uid, only] = process.argv;
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const rest = (ms) => ({ action: "sleep", ms });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const page = (id) => app.person([click(`.sidebar-btn[data-tab="${id}"]`), wait(`.sidebar-btn.active[data-tab="${id}"]`), rest(1200)]);
const comes = (probe, what) => app.until(probe, what, 20_000);

const CASES = [];
const add = (id, name, job, run) => CASES.push({ id, name, job, run });

add("printers", "Search for printers", ["printers-find"], async () => {
  const found = async () => (await app.rpc("SystemRpc.discoverPrinters", {})).map((one) => one.uri).sort();
  const shown = () => ev('const e = document.querySelector(\'[name="discovered"]\'), note = document.querySelector("[data-printer-search]"); return e && { uris: [...e.options].map((o) => o.value).filter(Boolean).sort(), says: note?.textContent ?? "" };');
  const now = await app.until(async () => { const one = await shown(); return one && (one.uris.length || /No printer was found/u.test(one.says)) ? one : null; }, "The search doesn't end", 90_000);
  assert.deepEqual(now.uris, await found());
});
add("about", "Take the tour again, and leave it", ["about-welcome-tour"], async () => {
  const state = () => app.rpc("DesktopWindowRpc.getWelcomeTourState", {});
  await app.person([click("#about-start-tour")]); await comes(async () => (await state()).inProgress, "The tour did not start");
  await app.overlay([{ action: "wait", selector: '[data-tour="skip"]', state: "visible", timeout: 10_000 }, rest(800), click('[data-tour="skip"]')]); await comes(async () => !(await state()).inProgress, "The tour is still there");
});
add("menu", "Close Settings from its menu", ["menu-close"], async () => {
  await app.person([click(".oas-menu-button")]); await app.overlay([click('.os-context-menu [data-i18n="Close Settings"]')]).catch((error) => { if (!/closed|not open/iu.test(error.message)) throw error; });
  await comes(async () => !(await app.windows()).length, "Settings is still open"); app.target = null;
});

const NOT_HERE = [
  ["One of several screens", ["display-arrangement", "display-brightness", "display-night-light-per-display", "display-panels", "display-dock-windows", "dock-panel-of-a-display", "workspaces-several-displays"], "Needs a second screen"],
  ["What only some screens can do", ["display-variable-refresh", "display-ten-bit"], "Needs a screen with a changing refresh rate or ten bits of colour"],
  ["Accounts of the computer, the sign-in screen and parts of the system", ["users-list", "users-add", "users-make-administrator", "users-edit-profile", "users-delete", "subsystems-install", "subsystems-turn-on-off", "subsystems-update", "login-screen-wallpaper", "login-screen-automatic-login-on", "login-screen-automatic-login-off", "login-screen-lock-actions", "date-time-clock-by-hand", "disks-pool", "disks-format", "storage-analyzer-others-cache", "storage-analyzer-erase-kept", "security-automatic-unlock", "backup-scan-restore", "online-accounts-install-tool", "appmage-account-remote-access", "appmage-account-remote-access-user"], "Asks for an administrator's password, which a script never types"],
  ["The AppMage account of the person", ["appmage-account-sign-in-other-device", "appmage-account-sign-in-other-device-cancel", "appmage-account-sign-back-in", "appmage-account-dismiss-sign-back-in", "appmage-account-sign-in-methods", "appmage-account-leave", "appmage-account-store-name", "appmage-account-sync-ask-for-key", "appmage-account-sync-check-key-answer", "appmage-account-sync-answer-key-request", "appmage-account-sync-answer-key-request-refuse", "appmage-account-sync-remove-computer", "appmage-account-sync-start-over", "appmage-account-sync-join-wifi", "appmage-account-sync-join-wifi-by-itself"], "Would sign the person out or change their other computers; needs a test account and a second computer"],
  ["Accounts of other companies", ["online-accounts-sign-in-browser", "online-accounts-sign-in-cancel", "online-accounts-sign-in-tool", "online-accounts-sign-in-tool-cancel", "online-accounts-pair-whatsapp", "online-accounts-sync-now", "online-accounts-test", "online-accounts-test-phone-line", "online-accounts-network-sign-in", "phone-default-line"], "Needs a sign-in at another company, which is a person's own"],
];

try {
  const outputs = await app.rpc("OSConfigurationRpc.getDisplayState", {}).then((all) => all.monitors ?? all.outputs ?? all.displays ?? [], () => []);
  for (const [name, job, why] of NOT_HERE) if (!only && !(why.includes("second screen") && outputs.length > 1)) app.notRun(name, { job, way: "person" }, why);
  for (const { id, name, job, run } of CASES.filter((item) => !only || item.id === only)) {
    await app.test(name, { job, way: "person", again: true }, async () => { if (!app.target) await app.openFromLauncher(); await page(id === "menu" ? "about" : id); await run(); });
  }
  if (!only) { if (!app.target) await app.openFromLauncher(); await app.again(); }
} finally { await app.finish(); }
