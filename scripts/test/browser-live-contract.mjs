// Installed live qualification of the Browser: every job once, the Assistant's way, with its result checked
// where it can be seen from outside: on our own web server, on the disk, or in the page itself.
// `just test-browser-live <instance> <uid>`. The everyday jobs by mouse and keyboard, their failures and what
// is there after a restart: apps/browser/tests/live/everyday.live.mjs.
//
//   * Refuses to run while a Browser window is open.
//   * Works in a Browser profile of its own, made here and removed at the end, so no bookmark, history or
//     sign-in of the person is read or changed. Only pages of a web server inside this script are opened.
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LiveApp } from "./live-app.mjs";

const APP = "org.appmage.Browser";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABAAQMAAACQp+OdAAAABlBMVEUAZv////9trhvBAAAAD0lEQVR4nGNgGAWjgHwAAAJAAAFZNqEDAAAAAElFTkSuQmCC", "base64");
const PAGES = {
  "/tea": "<title>Tea</title><h1>Green tea</h1><p>Our tea is open from nine to five. More tea below.</p><a href='/jam'>Jam page</a><img alt='A cup' width='64' height='64' src='/cup.png'><div style='height:3000px'></div><p>The end</p>",
  "/jam": "<title>Jam</title><h1>Jam</h1><p>Strawberry.</p>",
  "/form": "<title>Order</title><form action='/sent'><label>Name <input name='name'></label><label>City <input name='city'></label><button>Order now</button></form><button type='button' onclick=\"document.title='Pressed'\">Press me</button>",
  "/sent": "<title>Sent</title><p>Thank you.</p>",
  "/oauth/authorize": "<title>Sign in</title><p>Tea Club wants to access your account</p><ul><li>Your name</li></ul><button onclick=\"document.title='Allowed'\">Continue</button>",
};

/** The jobs in the order they run; each gets `live` (below) and checks its own result. */
const CASES = {
  "read-settings": async (live) => { live.settings = await live.state("browser.settings"); assert.equal(typeof live.settings.homepage, "string"); },
  "list-profiles": async (live) => assert.ok((await live.state("browser.profiles")).profiles.some((profile) => profile.id === live.profile)),
  "read-state": async (live) => assert.equal((await live.state("browser.state")).isIncognito, false),
  "list-tabs": async (live) => { live.first = (await live.state("browser.tabs")).tabs[0].id; assert.ok(live.first); },
  navigate: async (live) => { await live.command("browser.navigate", { url: live.at("/tea") }); await live.shows("/tea"); assert.ok(live.hits.get("/tea") >= 1, "the web server was asked"); },
  reload: async (live) => { const before = live.hits.get("/tea"); await live.command("browser.reload"); await live.until(() => live.hits.get("/tea") > before, "The web server was not asked again"); await live.shows("/tea"); },
  "page-read": async (live) => assert.match((await live.command("browser.page.read", { query: "nine to five" })).text, /nine to five/u),
  "page-find": async (live) => { const found = await live.command("browser.page.find", { query: "tea" }); assert.ok(found.found && found.matches >= 2, JSON.stringify(found)); assert.equal((await live.command("browser.page.find", { query: "zebra" })).found, false); await live.command("browser.page.find", { query: "" }); },
  "page-images": async (live) => assert.deepEqual((await live.command("browser.page.images")).images.map((item) => [item.url, item.description]), [[live.at("/cup.png"), "A cup"]]),
  "page-copy-image": async (live) => assert.equal((await live.command("browser.page.copy-image", { url: live.at("/cup.png") })).copied, true),
  "page-scroll": async (live) => { await live.command("browser.page.scroll", { to: "bottom" }); assert.ok(await live.inPage("scrollY") > 1000); },
  "page-edit": async (live) => { await live.command("browser.page.edit", { action: "select-all" }); await live.until(async () => /Strawberry|Green tea/u.test(await live.inPage("String(getSelection())")), "Nothing is selected on the page"); },
  "page-follow-link": async (live) => { await live.command("browser.page.follow-link", { text: "Jam page" }); await live.shows("/jam"); },
  back: async (live) => { await live.command("browser.back"); await live.shows("/tea"); },
  forward: async (live) => { await live.command("browser.forward"); await live.shows("/jam"); },
  stop: async (live) => { await live.command("browser.navigate", { url: live.at("/slow") }).catch(() => {}); await live.command("browser.stop"); assert.equal((await live.state("browser.state")).activeTabLoading, false); await live.command("browser.navigate", { url: live.at("/jam") }); },
  "zoom-set": async (live) => { const before = await live.inPage("innerWidth"); await live.command("browser.zoom.set", { percent: 125 }); await live.until(async () => await live.inPage("innerWidth") < before, "The page is not larger"); await live.command("browser.zoom.set", { change: "reset" }); },
  "page-source": async (live) => { const { sourceTabId } = await live.command("browser.page.source"); assert.match(await live.inPage("document.body.innerText", sourceTabId), /Strawberry/u); await live.command("browser.tab.close", { tabId: sourceTabId }); },
  "page-save": async (live) => { const file = path.join(live.folder, "jam.html"); await live.command("browser.page.save", { filePath: file }); assert.match(await readFile(file, "utf8"), /Strawberry/u); },
  "page-type": async (live) => { await live.command("browser.navigate", { url: live.at("/form") }); await live.command("browser.page.type", { text: "Name", value: "Test Person" }); assert.equal(await live.inPage("document.querySelector('[name=name]').value"), "Test Person"); },
  "page-fill": async (live) => { await live.command("browser.page.fill", { fields: [{ text: "Name", value: "Tea Drinker" }, { text: "City", value: "Madurai" }] }); assert.equal(await live.inPage("document.querySelector('[name=city]').value"), "Madurai"); },
  "page-click": async (live) => { await live.command("browser.page.click", { text: "Press me" }); assert.equal(await live.inPage("document.title"), "Pressed"); },
  "page-submit": async (live) => { await live.command("browser.page.submit", { text: "Name" }); await live.until(() => live.sent?.get("city") === "Madurai", "The form did not reach the web server"); },
  "page-consent": async (live) => { await live.command("browser.navigate", { url: live.at("/oauth/authorize?client_id=tea&redirect_uri=x") }); await live.command("browser.page.consent", { text: "Continue", provider: "127.0.0.1", app: "Tea Club" }); assert.equal(await live.inPage("document.title"), "Allowed"); },
  "bookmark-toggle": async (live) => { await live.command("browser.navigate", { url: live.at("/tea") }); await live.command("browser.bookmark.toggle", { bookmarked: true }); assert.ok(await live.bookmark("/tea")); },
  "list-bookmarks": async (live) => assert.equal((await live.bookmark("/tea")).folder, ""),
  "bookmark-update": async (live) => { await live.command("browser.bookmark.update", { id: (await live.bookmark("/tea")).id, title: "My tea", folder: "Drinks" }); const now = await live.bookmark("/tea"); assert.deepEqual([now.title, now.folder], ["My tea", "Drinks"]); },
  "bookmarks-export": async (live) => { live.bookmarkFile = path.join(live.folder, "bookmarks.html"); await live.command("browser.bookmarks.export", { filePath: live.bookmarkFile }); assert.match(await readFile(live.bookmarkFile, "utf8"), /My tea/u); },
  "bookmark-remove": async (live) => { await live.command("browser.bookmark.remove", { id: (await live.bookmark("/tea")).id }); assert.equal(await live.bookmark("/tea"), undefined); },
  "bookmarks-import": async (live) => { await live.command("browser.bookmarks.import", { filePath: live.bookmarkFile }); assert.equal((await live.bookmark("/tea")).title, "My tea"); },
  "bookmarks-bar-set": async (live) => { for (const visible of [false, true]) { await live.command("browser.bookmarks-bar.set", { visible }); assert.equal((await live.state("browser.state")).bookmarksBarVisible, visible); } },
  "download-start": async (live) => { await live.command("browser.settings.set", { downloadsDir: live.folder }); live.download = (await live.command("browser.download.start", { url: live.at("/file.bin") })).id; await live.until(async () => (await live.listed(live.download))?.state === "completed", "The download did not finish"); assert.equal((await lstat(path.join(live.folder, "file.bin"))).size, 5000); },
  "list-downloads": async (live) => assert.equal((await live.listed(live.download)).path, path.join(live.folder, "file.bin")),
  "download-show": async (live) => { const windows = await live.others(); await live.command("browser.download.show", { id: live.download }); await live.closeNew(windows); },
  "download-open": async (live) => { const id = (await live.command("browser.download.start", { url: live.at("/note.txt") })).id; await live.until(async () => (await live.listed(id))?.state === "completed", "The note did not arrive"); const windows = await live.others(); await live.command("browser.download.open", { id }); await live.closeNew(windows); },
  "download-cancel": async (live) => { const { id } = await live.command("browser.download.start", { url: live.at("/endless.bin") }); await live.command("browser.download.cancel", { id }); assert.equal((await live.listed(id)).reason, "cancelled"); live.cancelled = id; },
  "download-retry": async (live) => { const { id } = await live.command("browser.download.retry", { id: live.cancelled }); assert.notEqual(id, live.cancelled); await live.command("browser.download.cancel", { id }); live.cancelled = id; },
  "download-remove": async (live) => { await live.command("browser.download.remove", { id: live.cancelled }); assert.equal(await live.listed(live.cancelled), undefined); },
  "downloads-clear": async (live) => { await live.command("browser.downloads.clear"); assert.equal((await live.state("browser.downloads")).total, 0); assert.ok(await lstat(path.join(live.folder, "file.bin")), "the file stays"); },
  "tab-new": async (live) => { live.extra = (await live.command("browser.tab.new", { url: live.at("/jam") })).id; await live.shows("/jam", live.extra); },
  "tab-duplicate": async (live) => { const { id } = await live.command("browser.tab.duplicate", { tabId: live.extra }); await live.shows("/jam", id); live.copy = id; },
  "tab-select": async (live) => { await live.command("browser.tab.select", { tabId: live.first }); assert.equal((await live.state("browser.state")).activeTabId, live.first); },
  "tab-move": async (live) => { await live.command("browser.tab.move", { tabId: live.copy, position: 1 }); assert.equal((await live.state("browser.tabs")).tabs[0].id, live.copy); },
  "tab-mute": async (live) => { await live.command("browser.tab.mute", { tabId: live.extra, muted: true }); assert.equal((await live.tab(live.extra)).isMuted, true); },
  "tab-keep-active": async (live) => { await live.command("browser.tab.keep-active", { tabId: live.extra, keepActive: true }); assert.equal((await live.tab(live.extra)).keepActive, true); },
  "tab-close": async (live) => { await live.command("browser.tab.close", { tabId: live.copy }); assert.equal(await live.tab(live.copy), undefined); },
  "tab-reopen": async (live) => { live.copy = (await live.command("browser.tab.reopen")).tabId; await live.shows("/jam", live.copy); },
  "shared-new-tab": async (live) => { const before = (await live.state("browser.tabs")).tabs.map((tab) => tab.id); await live.shared("app.tab.new", undefined); const now = (await live.state("browser.tabs")).tabs; assert.equal(now.filter((tab) => !before.includes(tab.id)).length, 1); },
  "shared-select-tab": async (live) => {
    await live.shared("app.tab.select", live.first);
    assert.equal((await live.state("browser.state")).activeTabId, live.first);
    // The jobs after this one start with one tab.
    for (const { id } of (await live.state("browser.tabs")).tabs) if (id !== live.first) await live.command("browser.tab.close", { tabId: id });
  },
  "settings-set": async (live) => { await live.command("browser.settings.set", { homepage: live.at("/jam"), searchEngine: "duckduckgo" }); const now = await live.state("browser.settings"); assert.deepEqual([now.homepage, now.searchEngine], [live.at("/jam"), "duckduckgo"]); },
  home: async (live) => { await live.command("browser.home"); await live.shows("/jam"); },
  "spell-check-set": async (live) => { await live.command("browser.spell-check.set", { enabled: false }); assert.equal((await live.state("browser.settings")).spellCheck, false); },
  "fullscreen-set": async (live) => { const small = await live.inPage("innerHeight"); await live.command("browser.fullscreen.set", { enabled: true }); await live.until(async () => await live.inPage("innerHeight") > small, "The page did not grow"); await live.command("browser.fullscreen.set", { enabled: false }); },
  "history-search": async (live) => assert.ok((await live.command("browser.history.search", { query: "Jam" })).pages.some((page) => page.url === live.at("/jam"))),
  "history-remove": async (live) => { await live.command("browser.history.remove", { url: live.at("/jam") }); assert.equal((await live.command("browser.history.search", { query: "/jam" })).total, 0); },
  "site-permission-set": async (live) => { await live.command("browser.site-permission.set", { site: live.origin, permission: "camera", state: "block" }); },
  "list-site-permissions": async (live) => assert.deepEqual((await live.state("browser.site-permissions")).sites, [{ origin: live.origin, permissions: { camera: "block" } }]),
  "site-settings-open": async (live) => { await live.command("browser.site-settings.open", { site: live.origin }); await live.panel("site-settings"); },
  "passwords-open": async (live) => { await live.command("browser.passwords.open"); await live.panel("login-decision"); },
  "site-data-clear": async (live) => { await live.command("browser.navigate", { url: live.at("/tea") }); await live.inPage("document.cookie='tea=1; max-age=9999'"); assert.match(await live.inPage("document.cookie"), /tea=1/u); assert.equal((await live.command("browser.site-data.clear", { site: live.origin })).status, "cleared"); assert.doesNotMatch(await live.inPage("document.cookie"), /tea=1/u); },
  "data-clear": async (live) => { await live.command("browser.data.clear", { types: ["history"], timeRange: "all" }); assert.equal((await live.command("browser.history.search")).total, 0); },
  "list-other-computers": async (live) => assert.ok(Array.isArray((await live.command("browser.other-computers")).computers)),
  "window-new": async (live) => { const before = await live.others(); await live.command("browser.window.new", { private: true, url: live.at("/tea") }); await live.closeNew(before); },
  "profile-create": async (live) => { const windows = await live.others(); const made = await live.command("browser.profile.create", { name: `${live.name} 2` }); live.madeProfiles.push(made.id); assert.ok((await live.state("browser.profiles")).profiles.some((profile) => profile.id === made.id)); await live.closeNew(windows); },
};

/** Their windows belong to the system or to the person: a script would leave them standing open over the desktop. */
export const BY_HAND = Object.freeze({
  print: "The system's print window can't be closed by a script: a person opens it and presses Cancel",
  inspect: "The developer tools have no control of ours to close them: a person opens and closes them",
});
export const JOBS = Object.freeze([...Object.keys(CASES), ...Object.keys(BY_HAND)]);

/** Browser windows, tabs and pages of one profile made for this run. */
class Live {
  constructor(app) { Object.assign(this, { app, hits: new Map(), madeProfiles: [], name: `Live test ${Date.now()}` }); }

  rpc(method, params) { return this.app.rpc(method, params); }
  until(...args) { return this.app.until(...args); }
  command(id, input) { return this.app.assistant(id, input); }
  /** The commands every window with tabs has; they carry their check beside the result. */
  async shared(id, value) {
    const answer = await this.app.cli(["ui", "semantic", JSON.stringify(this.app.target), "command", id, ...(value === undefined ? [] : ["--value", JSON.stringify(value)])]);
    assert.equal(answer.results?.[0]?.value?.verification?.passed, true, `${id}: ${JSON.stringify(answer.results?.[0]?.error || "not confirmed")}`);
  }
  async state(id, input = {}) { return (await this.command("app.state.read", { id, input })).value; }
  at(where) { return this.origin + where; }
  async tab(id) { return (await this.state("browser.tabs")).tabs.find((tab) => tab.id === id); }
  async listed(id) { return (await this.state("browser.downloads")).downloads.find((item) => item.id === id); }
  async bookmark(where) { return (await this.state("browser.bookmarks", { limit: 100 })).bookmarks.find((item) => item.url === this.at(where)); }
  async inPage(script, tabId) { return (await this.rpc("OsBrowserRpc.evaluateJs", { tabId: tabId || (await this.state("browser.state")).activeTabId, script })).result; }
  shows(where, tabId) { return this.until(async () => (await this.inPage("document.readyState === 'complete' && location.href", tabId)) === this.at(where), `The page ${where} is not shown`); }

  /** A window's `id` is given out again once it is closed, so windows are told apart by their instance. */
  async others() { return (await this.rpc("DesktopWindowRpc.listWindows")).map((window) => window.windowInstanceId || window.id); }
  /** What a job opened beside our window: it must come, and it is closed again. */
  async closeNew(before) {
    const opened = await this.until(async () => { const now = (await this.rpc("DesktopWindowRpc.listWindows")).filter((window) => !before.includes(window.windowInstanceId || window.id)); return now.length && now; }, "No window opened");
    for (const window of opened) await this.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
    await this.until(async () => (await this.others()).every((window) => before.includes(window)), "What the job opened did not close");
  }

  desktop(code) { return this.app.steps("desktop", [{ action: "eval", code }]).then(([value]) => value); }

  async panel(kind) {
    await this.until(async () => (await this.state("browser.state")).openPanel === kind, `The ${kind} page did not open`);
    await this.app.person([{ action: "eval", code: `const browser = Object.values(app.layoutEngine.componentManager.componentInstances).find((item) => item.constructor.name === "OsBrowserApp"); await browser.browserPanel?.handle.close("test"); return true;` }]);
    await this.until(async () => (await this.state("browser.state")).openPanel === null, `The ${kind} page did not close`);
  }

  async start() {
    await this.app.startsClosed();
    this.server = createServer((request, response) => this.serve(request, response));
    await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve); });
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    this.app.cleanup(() => { this.server.closeAllConnections(); return new Promise((resolve) => this.server.close(resolve)); });
    const { home } = await this.rpc("FileManagerRpc.getUserDirectories");
    this.folder = await mkdtemp(path.join(home, "appmage-live-browser-"));
    await chown(this.folder, Number(this.app.uid), (await lstat(home)).gid);
    this.app.cleanup(() => rm(this.folder, { recursive: true, force: true }));
    this.app.cleanup(() => this.removeProfiles(home));
    // The Browser makes the profile itself: its windows keep the names in their own process.
    const first = await this.open();
    this.app.target = first;
    this.profile = (await this.command("browser.profile.create", { name: this.name })).id;
    this.madeProfiles.push(this.profile);
    this.app.target = await this.ready((row) => row.windowInstanceId !== first.windowInstanceId);
    this.windowInstanceId = this.app.target.windowInstanceId;
    await this.closeWindow(first.windowInstanceId);
  }

  /** A Browser window with the default profile. It gets its id from the system. */
  async open() {
    const { windowInstanceId } = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", browserProfileId: "default" });
    assert.ok(windowInstanceId, "The system named no window");
    return this.ready((row) => row.windowInstanceId === windowInstanceId);
  }

  ready(wanted) {
    return this.until(async () => {
      const row = (await this.app.cli(["ui", "surfaces", "--compact"])).find((item) => item.appId === APP && wanted(item));
      return row?.readinessPhase === "ready" && Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map((key) => [key, row[key]]));
    }, "The Browser did not become ready");
  }

  async closeWindow(windowInstanceId) {
    const mine = (await this.app.windows()).find((window) => window.windowInstanceId === windowInstanceId);
    if (mine) await this.rpc("DesktopWindowRpc.performAction", { id: mine.id, action: "close" });
    await this.until(async () => !(await this.app.windows()).some((window) => window.windowInstanceId === windowInstanceId), "The Browser window did not close");
  }

  /** Our profiles only: their names, their settings and their folders. Their windows are closed by now. */
  async removeProfiles(home) {
    if (!this.madeProfiles.length) return;
    const window = await this.open();
    await this.app.steps(window.controllerInstanceId, [{ action: "eval", code: `const ids = ${JSON.stringify(this.madeProfiles)}; for (const key of Object.keys(localStorage)) if (ids.some((id) => key === "appmage.browser.profileName." + id || key.startsWith("appmage.browser.profiles." + id + "."))) localStorage.removeItem(key); return true;` }]);
    await this.closeWindow(window.windowInstanceId);
    for (const root of [".local/share/appmage/browser/profiles", ".cache/appmage/browser/profiles"]) {
      for (const name of await readdir(path.join(home, root)).catch(() => [])) if (this.madeProfiles.includes(name)) await rm(path.join(home, root, name), { recursive: true, force: true });
    }
  }

  serve(request, response) {
    const url = new URL(request.url, "http://localhost");
    this.hits.set(url.pathname, (this.hits.get(url.pathname) || 0) + 1);
    if (url.pathname === "/slow") return; // never answers
    if (url.pathname === "/cup.png") { response.writeHead(200, { "Content-Type": "image/png" }); return void response.end(PNG); }
    if (url.pathname === "/note.txt") { response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": "attachment" }); return void response.end("A note\n"); }
    if (url.pathname === "/file.bin") { response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 5000 }); return void response.end(Buffer.alloc(5000, 1)); }
    if (url.pathname === "/endless.bin") { response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 5_000_000 }); return void response.write(Buffer.alloc(100_000, 1)); }
    if (url.pathname === "/sent") this.sent = url.searchParams;
    response.writeHead(PAGES[url.pathname] ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(`<!doctype html>${PAGES[url.pathname] || "<title>Not here</title>"}`);
  }
}

async function main() {
  const app = new LiveApp({ uid: process.argv[2], appId: APP, name: "Browser" });
  const live = new Live(app);
  try {
    await app.test("The Browser opens with a profile of its own", { job: "read-state", way: "reopen" }, () => live.start());
    for (const [job, run] of Object.entries(CASES)) await app.test(job, { job, way: "assistant" }, () => run(live));
    await app.test("What does not exist is refused", { job: "tab-select", way: "failure" }, async () => {
      await assert.rejects(live.command("browser.tab.select", { tabId: "missing" }));
      await assert.rejects(live.command("browser.navigate", { url: live.at("/tea"), extra: true }));
    });
    for (const [job, reason] of Object.entries(BY_HAND)) app.notRun(job, { job, way: "assistant" }, reason);
  } finally {
    await app.finish();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
