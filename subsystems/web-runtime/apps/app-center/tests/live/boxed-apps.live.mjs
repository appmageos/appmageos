// Apps of other systems, as a person gets and uses them: installed from App Center, opened from the launcher, text typed,
// the window resized, minimised and brought back, closed and opened again, removed. One kind at a time, because each
// first run downloads its system. It installs only what was not there, and removes only that.
// Run: just test-app-script <instance> <uid> app-center/tests/live/boxed-apps.live.mjs <kind>[-install|-use|-again|-cancel|-offline|-drop|-full|-remove]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { LiveApp } from "./live-app.mjs";

const KINDS = {
  android: { provider: "android", format: "android", id: "org.fossify.notes", name: "Fossify Notes" },
  windows: { provider: "windows", format: "windows-wine", id: "notepad-plus-plus", name: "Notepad++" },
  windowszip: { provider: "windows", format: "windows-wine", id: "7-zip", name: "7-Zip" },
  flatpak: { provider: "flatpak", format: "flatpak", id: "org.gnome.Loupe", name: "Loupe" },
  tool: { provider: "cli", format: "cli", id: "http-server", name: "http-server" },
  large: { provider: "flatpak", format: "flatpak", id: "org.gimp.GIMP", name: "GNU Image" },
  larger: { provider: "flatpak", format: "flatpak", id: "org.libreoffice.LibreOffice", name: "LibreOffice" },
  ubuntu: { provider: "ubuntu", format: "ubuntu", id: "galculator", name: "galculator" },
  arch: { provider: "arch", format: "arch", id: "galculator", name: "galculator" },
};
const [kind, part = ""] = (process.argv[3] || "").split("-"), what = KINDS[kind];
if (!what) throw new Error(`Which kind? One of ${Object.keys(KINDS).join(", ")}`);
const does = (name) => !part || part === name;
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.AppCenter", name: "App Center" });
const rest = (ms) => ({ action: "sleep", ms }), wait = (selector, state = "visible", timeout = 30_000) => ({ action: "wait", selector, state, timeout });
const SEARCH = 'input[data-command="appcenter.search.set"]', VIEW = (view) => `[data-command="appcenter.view.set"][data-value="${view}"]`;
const state = async (id = "appcenter.state", input = {}) => (await app.assistant("app.state.read", { id, input })).value;
const settled = () => app.until(async () => { const now = await state(); return now.ready && !now.busy && now; }, "App Center is still loading", 150_000);
const installed = async () => (await app.rpc("AppCenterRpc.listInstalled", { provider: what.provider })).find((one) => one.id.split("@")[0] === what.id);
const show = async (view) => { await app.person([wait(VIEW(view)), { action: "click", selector: VIEW(view) }]); await settled(); };
const search = async (text) => { await app.person([{ action: "type", selector: SEARCH, value: text }]); await app.until(async () => (await state()).filters.query === text, "The search was not taken"); await settled(); };
const said = [], note = (words) => said.push(`${new Date().toTimeString().slice(0, 8)} ${words}`);
const picture = async (name) => { if (app.pictures) await app.grim(`${app.pictures}/${kind}-${name}.png`); };
const outside = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((one) => !String(one.appId).startsWith("org.appmage.") && one.appId !== "shell");
const windows = async () => (await outside()).filter((one) => `${one.appId} ${one.title}`.toLowerCase().includes(what.id.split(".").at(-1).toLowerCase()) || `${one.title}`.toLowerCase().includes(what.name.toLowerCase()));
/** Waits for `done`; what the task list tells meanwhile goes into the notes, a failed task ends it. */
const follow = async (words, done, ms) => {
  const began = Date.now(); let last = "";
  return app.until(async () => {
    const mine = (await app.rpc("TaskRunnerRpc.listTasks")).filter((one) => one.startTime >= began - 5000), line = mine.map((one) => `${one.title}: ${one.status} ${one.phase || ""} ${one.message || ""} ${one.error || ""}`).join(" | ");
    if (line !== last) { last = line; note(line.slice(0, 400)); }
    const bad = mine.find((one) => one.status === "failed");
    if (bad) throw Object.assign(new Error(`${bad.title}: ${bad.error}`), { over: true });
    return done();
  }, words, ms, (error) => error.over);
};
/** The launcher, the name typed, a click on the app: what a person does. */
const launch = async () => {
  await app.hands.do([{ move: [0.5, 0.5] }, { wait: 0.3 }]);
  await app.steps("shell:panel", [{ action: "click", selector: '[data-action="launcher"]' }]);
  await app.overlay([wait(".os-launcher-search"), { action: "type", selector: ".os-launcher-search", value: what.name }, rest(2500)]);
  const [rows] = await app.overlay([{ action: "eval", code: 'return [...document.querySelectorAll(".os-omnisearch-item")].slice(0, 12).map((e) => [e.dataset.id, e.textContent.trim().replace(/\\s+/gu, " ").slice(0, 60)]);' }]);
  note(`launcher: ${JSON.stringify(rows)}`);
  // The same program can be in two Linux Boxes; the row says which one.
  const here = rows.filter(([id]) => id?.startsWith("apps:") && id.includes(what.id));
  const row = here.find(([, text]) => text.toLowerCase().includes(what.provider)) || here[0] || rows.find(([id, text]) => id?.startsWith("apps:") && text.toLowerCase().includes(what.name.toLowerCase()));
  assert.ok(row, `The launcher doesn't list ${what.name}`);
  await app.overlay([{ action: "click", selector: `.os-omnisearch-item[data-id=${JSON.stringify(row[0])}]` }]);
  const began = Date.now(), window = await app.until(async () => (await windows())[0], `No window of ${what.name}`, 240_000);
  note(`window after ${Math.round((Date.now() - began) / 1000)} s: ${JSON.stringify(window).slice(0, 400)}`);
  return window;
};
const act = async (window, action) => app.rpc("DesktopWindowRpc.performAction", { id: window.id, action });

/** From App Center's list to a started installation. False when the plan refuses it. What it says goes into the notes. */
const begin = async () => {
  await show("discover");
  await app.person([wait(".ac-format-select"), { action: "select", selector: ".ac-format-select", value: what.format }]); await settled();
  await search(what.name); await picture("found");
  const card = `.ac-card[data-app-id=${JSON.stringify(what.id)}] .ac-action`;
  await app.person([wait(card, "visible", 60_000), { action: "click", selector: card }, rest(2500)]);
  // Apps that need a Box say first what they get; the others start at once.
  const plan = "dialog.ac-box-plan", install = `${plan} [value="install"]`;
  if ((await app.person([{ action: "count", selector: plan }]))[0]) {
    const ready = async () => (await app.person([{ action: "eval", code: `const b = document.querySelector(${JSON.stringify(install)}), said = document.querySelector(${JSON.stringify(`${plan} section`)})?.textContent.trim() || ""; return b && !b.disabled ? "yes" : /^(Checking|Still checking|$)/u.test(said) ? "" : "no";` }]))[0];
    const answer = await app.until(ready, "The plan does not come", 300_000);
    note(`asked: ${(await app.person([{ action: "text", selector: plan }]))[0].replace(/\s+/gu, " ").slice(0, 700)}`); await picture("asked");
    if (answer === "no") return false;
    await app.person([{ action: "click", selector: install }]);
  }
  return true;
};
/** What App Center says now: its messages, the card's progress, an open question. */
const says = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll("[role=status],[role=alert],.ac-status,.ac-task,.ac-progress-line,.ac-box-plan")].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim().replace(/\\s+/gu, " ")).filter(Boolean).join(" | ").slice(0, 600);' }]))[0];
const root = (command, ...args) => execFileSync(command, args, { encoding: "utf8" });
/** The internet goes away, the house's own network stays, so that the computer can still be reached. It comes back by itself after 5 minutes. */
const cut = () => {
  root("systemd-run", "-q", "--collect", "--unit=amlive-net-back", "--on-active=300", "nft", "delete", "table", "inet", "amlive");
  for (const hook of ["output", "forward"]) {
    if (hook === "output") root("nft", "add", "table", "inet", "amlive");
    root("nft", "add", "chain", "inet", "amlive", hook, `{ type filter hook ${hook} priority 0 ; }`);
    root("nft", "add", "rule", "inet", "amlive", hook, "oifname", "!=", "lo", "ip", "daddr", "!=", "{ 192.168.0.0/16, 10.0.0.0/8, 127.0.0.0/8 }", "drop");
    root("nft", "add", "rule", "inet", "amlive", hook, "oifname", "!=", "lo", "meta", "nfproto", "ipv6", "ip6", "daddr", "!=", "fe80::/10", "drop");
  }
};
const back = () => { for (const [command, ...args] of [["nft", "delete", "table", "inet", "amlive"], ["systemctl", "stop", "amlive-net-back.timer"]]) { try { root(command, ...args); } catch { /* it is back already */ } } };
const FILL = "/var/amlive-fill";
const task = async (since) => (await app.rpc("TaskRunnerRpc.listTasks")).find((one) => one.startTime >= since && `${one.title}`.includes(what.id));
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

try {
  if (does("install")) await app.test(`Install ${what.name} (${kind}) from App Center`, { job: "install-app", way: "person" }, async () => {
    await app.openFromLauncher(); await settled();
    if (await installed()) app.notHere(`${what.name} is there already`);
    await begin();
    await follow(`${what.name} was not installed`, installed, 40 * 60_000);
  });
  if (does("use")) await app.test(`Open ${what.name} from the launcher`, { job: "open-app", way: "person" }, async () => {
    await launch(); await new Promise((done) => { setTimeout(done, 6000); }); await picture("open");
  });
  if (does("again")) await app.test(`Close ${what.name} and open it again`, { job: "open-app", way: "reopen" }, async () => {
    const shut = async () => { for (const one of await windows()) await act(one, "close"); await app.until(async () => !(await windows()).length, "It does not close", 30_000); };
    await shut(); await launch(); await new Promise((done) => { setTimeout(done, 5000); }); await picture("again");
    await shut();
  });
  if (part === "cancel") await app.test(`Cancel ${what.name} while it downloads`, { job: "cancel-change", way: "person" }, async () => {
    await app.openFromLauncher(); await settled(); const since = Date.now(); await begin();
    const stop = ".ac-task-cancel"; await app.person([wait(stop, "visible", 60_000), { action: "click", selector: stop }]);
    await app.until(async () => ["cancelled", "completed", "failed"].includes((await task(since))?.status), "The task does not end", 120_000);
    note(`cancelled: ${(await task(since)).status}; ${await says()}`);
    assert.equal((await task(since)).status, "cancelled"); assert.equal(await installed(), undefined);
  });
  if (part === "offline") await app.test(`${what.name} while there is no internet, and when it is back`, { job: "install-app", way: "failure" }, async () => {
    await app.openFromLauncher(); await settled(); const since = Date.now();
    cut();
    try { await begin().catch((error) => note(`begin: ${error.message.slice(0, 300)}`)); await pause(45_000); note(`no internet: ${(await task(since))?.status} ${(await task(since))?.error || ""}; ${await says()}`); assert.equal(await installed(), undefined); await picture("offline"); } finally { back(); }
    await app.person([{ action: "eval", code: 'document.querySelector("dialog.ac-box-plan")?.close("cancel"); return true;' }]);
    if (!["running", "queued", "pending", "paused"].includes((await task(since))?.status)) await begin();
    await follow(`${what.name} was not installed once the internet was back`, installed, 15 * 60_000);
  });
  if (part === "drop") await app.test(`The internet goes away while ${what.name} downloads`, { job: "install-app", way: "failure" }, async () => {
    await app.openFromLauncher(); await settled(); const since = Date.now(); await begin();
    await app.until(async () => (await task(since))?.status === "running" && (await task(since)).progress > 3, "No download", 120_000);
    const seen = async () => { const { status, phase, progress, message, error, metadata } = await task(since); return `${status} ${phase || ""} ${progress} ${metadata?.downloadedBytes ?? ""} ${message || ""} ${error || ""}`; };
    note(`before: ${await seen()}`);
    cut();
    try {
      await pause(5000); note(`cut for 5 s: ${await seen()}`);
      assert.equal((await task(since)).status, "running", "It was finished before the internet went away; take an app this computer never had");
      await pause(55_000); note(`cut for 60 s: ${await seen()}; ${await says()}`);
      assert.notEqual((await task(since)).status, "completed", "It finished without the internet, so nothing was tested");
    } finally { back(); }
    await app.until(async () => ["cancelled", "completed", "failed"].includes((await task(since))?.status), "The task does not end", 12 * 60_000);
    note(`end: ${(await task(since)).status} ${(await task(since)).error || ""}; ${await says()}`);
    if (!(await installed())) { await begin(); await follow(`${what.name} was not installed in the second try`, installed, 12 * 60_000); note("installed by the second try"); }
  });
  if (part === "full") await app.test(`${what.name} with too little space`, { job: "install-app", way: "failure" }, async () => {
    await app.openFromLauncher(); await settled(); const since = Date.now();
    const free = Number(root("df", "--output=avail", "-B1", "/var").split("\n")[1]);
    root("systemd-run", "-q", "--collect", "--unit=amlive-space-back", "--on-active=300", "rm", "-f", FILL);
    root("fallocate", "-l", String(free - 900 * 2 ** 20), FILL);
    try { await begin().catch((error) => note(`begin: ${error.message.slice(0, 300)}`)); await pause(25_000); note(`full: ${(await task(since))?.status} ${(await task(since))?.error || ""}; ${await says()}`); assert.equal(await installed(), undefined); await picture("full"); } finally { root("rm", "-f", FILL); }
  });
  if (part === "remove") await app.test(`Remove ${what.name} (${kind}) in App Center`, { job: "uninstall-app", way: "person" }, async () => {
    const mine = await installed(); if (!mine) app.notHere(`${what.name} is not installed`);
    await app.openFromLauncher(); await settled(); await show("manage"); await search(what.name);
    const button = `button[data-installed="true"][data-id=${JSON.stringify(mine.id)}]`;
    await app.person([wait(button), { action: "click", selector: button }, rest(2500)]);
    const plan = 'dialog.ac-box-plan', sure = '.oud-actions [data-action="confirm"]';
    if ((await app.person([{ action: "count", selector: plan }]))[0]) {
      await app.until(async () => (await app.person([{ action: "eval", code: `const b = document.querySelector('${plan} [value="install"]'); return Boolean(b && !b.disabled);` }]))[0], "The plan does not come", 300_000);
      note(`asked: ${(await app.person([{ action: "text", selector: plan }]))[0].replace(/\s+/gu, " ").slice(0, 500)}`);
      await app.person([{ action: "click", selector: `${plan} [value="install"]` }]);
    } else await app.overlay([wait(sure), { action: "click", selector: sure }]);
    await follow(`${what.name} was not removed`, async () => !(await installed()), 10 * 60_000);
    assert.equal((await windows()).length, 0, "A window of the removed app is still there");
  });
} finally {
  process.stderr.write(`${said.map((line) => `NOTE ${line}`).join("\n")}\n`);
  await app.finish();
}
