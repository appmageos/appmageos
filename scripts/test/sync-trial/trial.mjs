#!/usr/bin/env bun
// Sync between real test computers, with a portal of our own (portal.mjs). The same script runs on each computer with
// its role; the steps are in one list, and each computer waits on the portal's board until the one before is done.
//   a, b   AppMageOS 0.4: the real Browser window, real settings files
//   old    AppMageOS 0.3.1: its real sync. A release image takes no steps on the screen, so this script hands over the
//          list of bookmarks as that version's Browser does (AccountSyncRpc.reconcile)
//
//   bun trial.mjs <a|b|old> <uid> <portal address> [--without-old]          as root, the person signed in, Browser closed
//
// Only for throwaway test computers: it refuses a login that has an AppMage account, and a portal that is not this
// machine's. It touches only its own bookmarks and one setting (windows snap to edges), and puts that setting back.
import { execFile } from "node:child_process";
import { chmod, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile), pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The Browser's own component in its window. */
export const BROWSER = 'const browser = Object.values(app.layoutEngine.componentManager.componentInstances).find((item) => item?.accountSync && item.bookmarks); if (!browser) throw new Error("The Browser component is not in this window"); ';
const SITE = "https://appmage-sync-trial.invalid/";
export const page = (n) => `${SITE}${n}`;
const same = (got, wanted, what) => {
  const [is, should] = [got, wanted].map((value) => JSON.stringify(value));
  if (is !== should) throw new Error(`${what}: expected ${should}, found ${is}`);
};
const pages = (...skip) => Array.from({ length: 12 }, (_, i) => page(i + 1)).filter((url) => !skip.map(page).includes(url)).sort();
const titled = async (me, wanted, what) => { await me.sync(); same(await me.title(page(5)), wanted, what); };
const holds = async (me, wanted, what) => { await me.sync(); same((await me.bookmarks()).sort(), wanted, what); };

/** [who, what, do]. `me` is this computer, `board` the shared notes. Steps with "old" are left out without it. */
export const STEPS = [
  ["a", "Computer A signs in and turns sync on", async (me, board) => { await me.signIn(); await me.turnOn(); await me.sync(); await board.note("code", await me.code()); }, "must"],
  ["b", "Computer B signs in and joins with A's sync code", async (me, board) => { await me.signIn(); await me.join(await board.read("code")); await me.turnOn(); await me.sync(); }, "must"],
  ["a", "12 bookmarks added on A", async (me) => { await me.add(pages()); await holds(me, pages(), "A's bookmarks"); }, "must"],
  ["b", "B shows A's 12 bookmarks", (me) => holds(me, pages(), "B's bookmarks"), "must"],
  ["b", "B loses its list: it comes back from the account", async (me) => { await me.loseBookmarks(); await holds(me, pages(), "B's bookmarks"); }],
  ["a", "B's lost list deleted nothing on A", (me) => holds(me, pages(), "A's bookmarks")],
  ["a", "A bookmark deleted on A", async (me) => { await me.remove(page(1)); await holds(me, pages(1), "A's bookmarks"); }],
  ["b", "It is gone on B too", (me) => holds(me, pages(1), "B's bookmarks")],
  ["b", "B deletes two bookmarks without a connection", async (me) => { await me.cut(true); await me.remove(page(2)); await me.remove(page(3)); await me.sync().then(() => { throw new Error("The sync went through without a connection"); }, (error) => { if (/went through/u.test(error.message)) throw error; }); }],
  ["a", "Meanwhile A deletes one of them and adds it again", async (me) => { await holds(me, pages(1), "A's bookmarks"); await me.remove(page(3)); await me.sync(); await me.add([page(3)]); await holds(me, pages(1), "A's bookmarks"); }],
  ["b", "B is connected again: its deletion arrives, what A added again stays", async (me) => { await me.cut(false); await holds(me, pages(1, 2), "B's bookmarks"); }],
  ["a", "The same on A", (me) => holds(me, pages(1, 2), "A's bookmarks")],
  ["a", "A setting changed on A", async (me) => { await me.setSnap(false); await me.syncSettings(); }],
  ["b", "It arrives on B", async (me) => { await me.syncSettings(); same(await me.snap(), false, "B's setting"); }],
  ["b", "B's settings file is damaged: the account's value comes back and a copy is kept", async (me) => { const text = await me.damageSettings(); await me.syncSettings(); same(await me.snap(), false, "B's setting"); same(await me.damagedCopy(text), true, "a private copy of the damaged file"); }],
  ["a", "The damaged file changed nothing on A", async (me) => { await me.syncSettings(); same(await me.snap(), false, "A's setting"); }],
  ["b", "B's clock is put 5 hours ahead, and B renames a bookmark", async (me) => { await me.clockAhead(5); await me.rename(page(5), "Renamed on B"); await titled(me, "Renamed on B", "B's title"); }],
  ["a", "A shows B's title, and A, with the right clock, renames it again", async (me) => { await titled(me, "Renamed on B", "A's title"); await me.rename(page(5), "Renamed on A"); await titled(me, "Renamed on A", "A's title"); }],
  ["b", "A's later title wins on B", (me) => titled(me, "Renamed on A", "B's title")],
  ["old", "A computer with 0.3.1 joins and shows the bookmarks", async (me, board) => { await me.signIn(); await me.join(await board.read("code")); await me.turnOn(); await holds(me, pages(1, 2), "the old computer's bookmarks"); }],
  ["old", "It deletes one bookmark", async (me) => { await me.remove(page(4)); await holds(me, pages(1, 2, 4), "the old computer's bookmarks"); }],
  ["a", "That deletion counts on A", (me) => holds(me, pages(1, 2, 4), "A's bookmarks")],
  ["old", "It loses its list, and tells the account that all is deleted", async (me) => { await me.loseBookmarks(); await me.sync(); if (await me.deletedByMe() < 9) throw new Error("It did not send the deletions: this trial shows nothing"); }],
  ["a", "A keeps all and gives them back", (me) => holds(me, pages(1, 2, 4), "A's bookmarks")],
  ["b", "B keeps all", (me) => holds(me, pages(1, 2, 4), "B's bookmarks")],
  ["old", "The old computer has them again", (me) => holds(me, pages(1, 2, 4), "the old computer's bookmarks")],
  ["a", "A counts its notices of the lost list", async (me, board) => board.note("told", await me.toldOfLoss())],
  ["b", "Exactly one notice of the lost list on A and B together", async (me, board) => same(await board.read("told") + await me.toldOfLoss(), 1, "notices")],
  ["b", "The newest title is still there on B", (me) => titled(me, "Renamed on A", "B's title")],
  ["a", "And on A; then A deletes another bookmark", async (me) => { await titled(me, "Renamed on A", "A's title"); await me.remove(page(6)); await holds(me, pages(1, 2, 4, 6), "A's bookmarks"); }],
  ["old", "It is gone on the old computer", (me) => holds(me, pages(1, 2, 4, 6), "the old computer's bookmarks")],
  ["b", "It is gone on B", (me) => holds(me, pages(1, 2, 4, 6), "B's bookmarks")],
  ["a", "It stays gone on A", (me) => holds(me, pages(1, 2, 4, 6), "A's bookmarks")],
];

/** Runs this computer's steps. After a failed "must", or when another computer does not answer, the rest is not run. */
export async function runTrial({ role, me, board, withOld = true, waitMs = 240_000, say = () => {} }) {
  const results = [], steps = STEPS.filter(([who]) => withOld || who !== "old");
  let stopped = null;
  for (const [number, [who, what, run, must]] of steps.entries()) {
    if (who !== role) {
      if (stopped) continue;
      const note = await board.wait(`step-${number}`, waitMs).catch((error) => ({ ok: false, stop: error.message }));
      if (note.stop) stopped = note.stop;
      continue;
    }
    if (stopped) { results.push({ what, status: "NOT RUN", reason: stopped }); continue; }
    const started = performance.now(); // a clock that is changed on purpose doesn't count here
    const result = await Promise.resolve().then(() => run(me, board)).then(() => ({ what, status: "PASS" }), (error) => ({ what, status: "FAIL", reason: String(error?.message || error).slice(0, 500) }));
    result.ms = Math.round(performance.now() - started);
    results.push(result); say(result);
    if (must && result.status === "FAIL") stopped = `"${what}" failed`;
    await board.note(`step-${number}`, { ok: result.status === "PASS", stop: stopped }).catch((error) => { stopped = `The portal does not answer: ${error.message}`; });
  }
  return results;
}

/** No address but the trial's own is ever asked, also not while cleaning up. */
export function boardAt(portal) {
  if (!/^http:\/\/(127\.0\.0\.1|10\.0\.2\.2):\d+$/u.test(portal)) throw new Error("The portal has to be the trial's own, on this machine");
  const ask = async (where, body) => {
    const response = await fetch(`${portal}/trial/${where}`, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`The portal answered ${response.status}`);
    return response.json();
  };
  const board = {
    ask, note: (key, value) => ask(`note/${key}`, value),
    read: async (key) => { const { there, note } = await ask(`note/${key}`); if (!there) throw new Error(`Nothing is noted under ${key}`); return note; },
    async wait(key, ms) {
      for (const end = Date.now() + ms; Date.now() < end; await pause(500)) { const { there, note } = await ask(`note/${key}`).catch(() => ({})); if (there) return note; }
      throw new Error(`Another computer did not finish its step in ${ms / 1000} s`);
    },
  };
  return board;
}

/** What both versions do the same way: through the session's own calls. */
class TestComputer {
  constructor({ uid, portal, board }) { Object.assign(this, { uid, portal, board, undo: [] }); }

  async rpc(method, params = {}) {
    const { stdout } = await exec("os-cfg", ["rpc", "call", method, "--uid", this.uid, "--timeout", "60000", "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")], { timeout: 70_000, maxBuffer: 16 * 1024 * 1024 });
    const answer = JSON.parse(stdout);
    if (answer?.ok === false) throw new Error(`${method}: ${answer.code || ""} ${answer.error || ""}`.trim());
    return answer;
  }

  /** Nothing is touched before this has passed. */
  async allowed() {
    const status = await this.rpc("AccountSyncRpc.status");
    if (status.signedIn || status.on) throw new Error("This login has an AppMage account or sync; the trial is for throwaway logins");
    if ((await this.rpc("DesktopWindowRpc.listWindows")).some((item) => item.appId === "org.appmage.Browser")) throw new Error("Close the Browser first");
  }

  async signIn() {
    const before = JSON.parse((await exec("/usr/lib/appmage/appmage-rootctl", ["system-portal-get"])).stdout);
    this.undo.push(() => exec("/usr/lib/appmage/appmage-rootctl", ["system-portal-set", before.isOverride ? before.url : ""]));
    await exec("/usr/lib/appmage/appmage-rootctl", ["system-portal-set", this.portal]);
    this.undo.push(() => this.rpc("AppMageAccountRpc.signOut"));
    this.computer = (await this.rpc("AppMageAccountRpc.signInOnAnotherDevice", { join: false })).userCode;
    for (const end = Date.now() + 45_000; !(await this.rpc("AccountSyncRpc.status")).signedIn; await pause(1000)) if (Date.now() > end) throw new Error("The sign-in did not finish");
  }

  async turnOn() {
    this.undo.push(() => this.rpc("AccountSyncRpc.set", { on: false }));
    await this.rpc("AccountSyncRpc.set", { on: true, chosen: true, kinds: { bookmarks: true, settings: true, tabs: false, history: false, clipboard: false, apps: false, accounts: false, wifi: false } });
  }

  code() { return this.rpc("AccountSyncRpc.syncCode").then(({ code }) => code); }
  join(code) { return this.rpc("AccountSyncRpc.useSyncCode", { code }); }
  cut(cut) { return this.board.ask("cut", { computer: this.computer, cut }); }

  async finish() {
    const left = [];
    if (this.computer) await this.cut(false).catch(() => {});
    for (const step of this.undo.reverse()) await step().catch((error) => left.push(String(error.message).slice(0, 300)));
    return left;
  }
}

/** 0.4, with its real Browser window. */
class NewComputer extends TestComputer {
  async allowed() {
    await super.allowed();
    const { LiveApp } = await import("./live-app.mjs");
    this.browser = new LiveApp({ uid: this.uid, appId: "org.appmage.Browser", name: "Browser" });
    this.undo.push(async () => {
      if (!this.browser.target) await this.browser.openFromLauncher();
      await this.inBrowser("browser.accountSync.stop(); return true;");
      for (const url of await this.bookmarks()) await this.remove(url);
      await this.browser.close();
      if (this.browser.folder) await rm(this.browser.folder, { recursive: true, force: true });
    });
    const dirs = JSON.parse((await exec("/usr/lib/appmage/appmage-user-dirs", [this.uid, "--json"])).stdout);
    this.settings = path.join(dirs.config, "desktop-config");
    const before = await this.snap();
    this.undo.push(() => this.setSnap(before));
  }

  async window() { if (!this.browser.target) await this.browser.openFromLauncher(); }
  /** `code` gets the Browser itself as `browser`. */
  async inBrowser(code) { await this.window(); return (await this.browser.person([{ action: "eval", code: BROWSER + code }]))[0]; }
  bookmarks() { return this.inBrowser(`return browser.bookmarks.map((item) => item.url).filter((url) => url.startsWith(${JSON.stringify(SITE)}));`); }

  async sync() {
    const said = await this.inBrowser("const sync = browser.accountSync; sync.quiet = false; return await sync.syncKind('bookmarks');");
    if (said !== "ok") throw new Error(`The Browser's sync said "${said}"`);
  }

  add(urls) {
    return this.inBrowser(`const root = browser; for (const url of ${JSON.stringify(urls)}) root.bookmarks.push({ id: "bm_" + crypto.randomUUID().slice(0, 8), title: "Sync trial", url, folder: "" }); root._bookmarksChanged(); return true;`);
  }

  async bookmark(url) {
    const found = await this.inBrowser(`const item = browser.bookmarks.find((item) => item.url === ${JSON.stringify(url)}); return item ? { id: item.id, title: item.title } : null;`);
    if (!found) throw new Error(`${url} is not among the bookmarks`);
    return found;
  }
  async title(url) { return (await this.bookmark(url)).title; }
  /** As the bookmark manager and the Assistant do it. */
  async remove(url) { await this.browser.assistant("browser.bookmark.remove", { id: (await this.bookmark(url)).id }); }
  async rename(url, title) { await this.browser.assistant("browser.bookmark.update", { id: (await this.bookmark(url)).id, title }); }

  /** Only in a virtual machine: a real computer's clock is left alone. */
  async clockAhead(hours) {
    if ((await exec("systemd-detect-virt", ["--vm"]).catch(() => ({ stdout: "none" }))).stdout.trim() === "none") throw new Error("Not a virtual machine: its clock is not changed");
    const kept = (await exec("timedatectl", ["show", "-p", "NTP", "--value"])).stdout.trim() === "yes";
    const real = Date.now(), since = performance.now();
    // Set back by the machine itself too, should this script be stopped half-way: a timer that doesn't look at the clock.
    const guard = "appmage-sync-trial-clock";
    await exec("systemd-run", ["--quiet", "--collect", `--unit=${guard}`, "--on-active=45min", "--timer-property=AccuracySec=1s", "sh", "-c", `date -s '${hours} hours ago'; ${kept ? "timedatectl set-ntp true" : ":"}`]);
    this.undo.push(async () => {
      await exec("systemctl", ["stop", `${guard}.timer`]);
      await exec("date", ["-u", "-s", `@${Math.round((real + performance.now() - since) / 1000)}`]);
      if (kept) await exec("timedatectl", ["set-ntp", "true"]);
    });
    if (kept) await exec("timedatectl", ["set-ntp", "false"]);
    await exec("date", ["-u", "-s", `@${Math.round(real / 1000) + hours * 3600}`]);
  }

  async toldOfLoss() {
    const listed = await this.rpc("NotificationRpc.list");
    return (Array.isArray(listed) ? listed : listed.notifications || []).filter(({ id }) => String(id).startsWith("sync-gave-back-bookmarks-")).length;
  }

  /** The stored list is gone, and the Browser starts without it. */
  async loseBookmarks() {
    await this.inBrowser("browser.accountSync.stop(); browser.profileStorage.removeItem('appmage.browser.bookmarks'); return true;");
    await this.browser.close();
    await this.window();
  }

  syncSettings() { return this.rpc("AccountSyncRpc.syncNow"); }
  async snap() { return (await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" })).snapToEdges; }
  async setSnap(value) {
    const all = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" });
    await this.rpc("OSConfigurationRpc.saveSettings", { name: "desktop-behavior", settings: { ...all, snapToEdges: value } });
  }

  async damageSettings() {
    const file = path.join(this.settings, "desktop-behavior.json"), whole = await readFile(file, "utf8"), { mode } = await stat(file);
    this.undo.push(async () => { await writeFile(file, whole); await chmod(file, mode & 0o777); });
    const text = `${whole.trim().slice(0, -1)}, "half`;
    await writeFile(file, text);
    return text;
  }

  async damagedCopy(text) {
    const folder = path.join(this.settings, "settings_unread");
    if (((await stat(folder)).mode & 0o777) !== 0o700) return false;
    for (const name of await readdir(folder)) {
      const file = path.join(folder, name);
      if (!name.startsWith("desktop-behavior.json.") || (await readFile(file, "utf8")) !== text) continue;
      this.undo.push(() => rm(file, { force: true }));
      return ((await stat(file)).mode & 0o777) === 0o600;
    }
    return false;
  }
}

/** 0.3.1: this script stands in for the Browser window, and stores what the sync gives back as that Browser did. */
class OldComputer extends TestComputer {
  list = [];
  async sync() {
    const answer = await this.rpc("AccountSyncRpc.reconcile", { kind: "bookmarks", items: this.list });
    if (!Array.isArray(answer.items)) throw new Error("The sync gave no list back");
    this.device = answer.device;
    this.list = answer.items.map(({ id, data }) => ({ id, data }));
  }
  async bookmarks() { return this.list.map(({ data }) => data.url).filter((url) => url.startsWith(SITE)); }
  async remove(url) { this.list = this.list.filter(({ data }) => data.url !== url); }
  async loseBookmarks() { this.list = []; }
  async deletedByMe() { return (await this.board.ask("records/bookmarks")).records.filter((row) => row.deleted && row.device === this.device).length; }
}

async function main([role, uid, portal, ...more]) {
  if (!["a", "b", "old"].includes(role) || !/^\d+$/u.test(uid || "") || !portal) throw new Error("Usage: bun trial.mjs <a|b|old> <uid> <portal address> [--without-old]");
  const board = boardAt(portal), me = new (role === "old" ? OldComputer : NewComputer)({ uid, portal, board });
  let results = [], left = [];
  try {
    await me.allowed();
    results = await runTrial({ role, me, board, withOld: !more.includes("--without-old"), say: (result) => process.stderr.write(`${result.status} ${result.what}${result.reason ? `: ${result.reason}` : ""}\n`) });
    // Nobody signs out while another computer is still at work.
    await board.note(`done-${role}`, true).catch(() => {});
    for (const other of ["a", "b", ...(more.includes("--without-old") ? [] : ["old"])]) await board.wait(`done-${other}`, 300_000).catch(() => {});
  } finally { left = await me.finish(); }
  process.stdout.write(`${JSON.stringify({ role, passed: results.length > 0 && !left.length && results.every(({ status }) => status === "PASS"), results, left })}\n`);
  if (left.length || !results.every(({ status }) => status === "PASS")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
