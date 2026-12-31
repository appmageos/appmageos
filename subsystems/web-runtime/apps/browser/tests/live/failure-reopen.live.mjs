// Browser's other jobs when they can't be done, and after the Browser was closed and opened again. The jobs themselves
// are in scripts/test/browser-live-contract.mjs, the everyday ones in everyday.live.mjs. Only pages of our own web server
// are opened; what this run adds to bookmarks, history, downloads and settings is taken back.
// Run: just test-apps-live --instance <n> --app org.appmage.Browser
import assert from "node:assert/strict";
import { lstat, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Browser", name: "Browser" });
app.restoresWindows = true; // the windows of the last time come back; the person works in the one in front
const run = Date.now().toString(36);
const FILE = `appmage-live-${run}.bin`;
const PAGES = {
  "/tea": `<title>Tea ${run}</title><h1>Green tea</h1><p>Our tea is open from nine to five.</p><a id="file" href="/${FILE}">Price list</a>`,
  "/jam": `<title>Jam ${run}</title><h1>Jam</h1><p>Strawberry.</p>`,
};
const files = new Set();

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === `/${FILE}`) {
    response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 5000 });
    return void response.end(Buffer.alloc(5000, 1));
  }
  response.writeHead(PAGES[pathname] ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(`<!doctype html>${PAGES[pathname] || "<title>Not here</title>"}`);
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
app.cleanup(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
const origin = `http://127.0.0.1:${server.address().port}`;
const at = (where) => origin + where;

const state = async (id, input = {}) => (await app.assistant("app.state.read", { id, input })).value;
const active = async () => (await state("browser.state")).activeTabId;
const inPage = async (script, tabId) => (await app.rpc("OsBrowserRpc.evaluateJs", { tabId: tabId || await active(), script })).result;
const shows = (where, tabId) => app.until(async () => await inPage("document.readyState === 'complete' && location.href", tabId) === at(where), `The page ${where} is not shown`);
const tabs = async () => (await state("browser.tabs", { limit: 100 })).tabs;
const mine = async (id, list, input = {}) => (await state(id, { limit: 100, ...input }))[list].filter((item) => item.url.startsWith(`${origin}/`));
const bookmarks = () => mine("browser.bookmarks", "bookmarks");
const downloads = () => mine("browser.downloads", "downloads");
const visits = async () => (await app.assistant("browser.history.search", { query: origin.slice(7) })).pages;
app.cleanup(async () => { for (const file of files) await rm(file, { force: true }); });
const own = (command, input = {}) => app.assistant(command, input);
const NONE = "no-such-id";
/** All that a refused request could have changed. */
const kept = async () => ({
  tabs: (await tabs()).map(({ id, url, muted, keepActive }) => ({ id, url, muted, keepActive })), active: await active(),
  bookmarks: (await state("browser.bookmarks", { limit: 100 })).bookmarks, downloads: (await state("browser.downloads", { limit: 100 })).downloads,
  settings: await state("browser.settings"), permissions: await state("browser.site-permissions"), profiles: await state("browser.profiles"),
});
const failure = (name, job, requests) => app.test(name, { job, way: "failure" }, async () => {
  const before = await kept(), wrong = [];
  for (const [command, input] of requests) {
    const said = await own(command, input).then((answer) => (answer?.success === false || answer?.ok === false ? String(answer.error || answer.message) : null), (error) => error.message);
    if (said === null) wrong.push(`${command} was accepted`);
    else if (/is not a function|Cannot read|SQLITE|\bat \S+\.m?js/u.test(said)) wrong.push(`${command}: ${said}`);
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(await kept(), before, "A refused request changed something");
});
const tab = { tabId: NONE };

try {
  await app.startsClosed();
  await app.openFromLauncher();
  const settings = await state("browser.settings");
  await own("browser.navigate", { url: at("/tea") });
  await shows("/tea");

  // ---- What doesn't exist ----
  await failure("A tab that isn't there is refused by everything that names one",
    ["navigate", "reload", "page-read", "page-find", "page-images", "page-copy-image", "page-scroll", "page-edit", "page-follow-link", "back", "forward", "stop", "zoom-set", "page-source", "page-save", "page-type", "page-fill", "page-click", "page-submit", "page-consent", "bookmark-toggle", "tab-duplicate", "tab-select", "tab-move", "tab-mute", "tab-keep-active", "tab-close", "home", "print", "inspect"], [
      ["browser.navigate", { ...tab, url: at("/jam") }], ["browser.reload", tab], ["browser.page.read", tab], ["browser.page.find", { ...tab, query: "tea" }], ["browser.page.images", tab],
      ["browser.page.copy-image", { ...tab, url: at("/none.png") }], ["browser.page.scroll", { ...tab, to: "down" }], ["browser.page.edit", { ...tab, action: "select-all" }], ["browser.page.follow-link", { ...tab, text: "Price list" }],
      ["browser.back", tab], ["browser.forward", tab], ["browser.stop", tab], ["browser.zoom.set", { ...tab, percent: 120 }], ["browser.page.source", tab], ["browser.page.save", { ...tab, filePath: `/tmp/${run}.html` }],
      ["browser.page.type", { ...tab, ref: 1, value: "x" }], ["browser.page.fill", { ...tab, fields: [{ ref: 1, value: "x" }] }], ["browser.page.click", { ...tab, text: "Price list" }], ["browser.page.submit", { ...tab, ref: 1 }],
      ["browser.page.consent", { ...tab, text: "Allow", provider: "x", app: "x" }], ["browser.bookmark.toggle", tab], ["browser.tab.duplicate", tab], ["browser.tab.select", tab], ["browser.tab.move", { ...tab, position: 1 }],
      ["browser.tab.mute", { ...tab, muted: true }], ["browser.tab.keep-active", { ...tab, keepActive: true }], ["browser.tab.close", tab], ["browser.home", tab], ["browser.print", tab], ["browser.inspect", tab],
    ]);
  await failure("A bookmark, download or profile that makes no sense is refused",
    ["bookmark-update", "bookmark-remove", "bookmarks-import", "bookmarks-export", "download-show", "download-open", "download-cancel", "download-retry", "download-remove", "download-start", "profile-create"], [
      ["browser.bookmark.update", { id: NONE, title: "x" }], ["browser.bookmark.remove", { id: NONE }], ["browser.bookmarks.import", { filePath: `/tmp/${run}-none.html` }], ["browser.bookmarks.export", { filePath: `/proc/${run}.html` }],
      ["browser.download.show", { id: NONE }], ["browser.download.open", { id: NONE }], ["browser.download.cancel", { id: NONE }], ["browser.download.retry", { id: NONE }], ["browser.download.remove", { id: NONE }],
      ["browser.download.start", { url: "file:///etc/hostname" }], ["browser.profile.create", { name: "" }],
    ]);
  await failure("Settings and sites that make no sense are refused",
    ["settings-set", "site-permission-set", "site-data-clear", "site-settings-open", "data-clear", "window-new", "bookmarks-bar-set", "spell-check-set", "fullscreen-set", "tab-reopen", "history-search", "history-remove"], [
      ["browser.settings.set", { searchEngine: NONE }], ["browser.site-permission.set", { site: "not a site", permission: "camera", state: "allow" }], ["browser.site-permission.set", { site: origin, permission: NONE, state: "allow" }],
      ["browser.site-data.clear", { site: "not a site" }], ["browser.site-settings.open", { site: "not a site" }], ["browser.data.clear", { types: [NONE], timeRange: "hour" }],
      ["browser.window.new", { profileId: NONE }], ["browser.bookmarks-bar.set", { visible: "x" }], ["browser.spell-check.set", { enabled: "x" }], ["browser.fullscreen.set", { enabled: "x" }], ["browser.tab.reopen", { what: NONE }],
      ["browser.history.search", { limit: 0 }], ["browser.history.remove", {}],
    ]);

  // ---- Closed and opened again ----
  const restore = async () => {
    if (!app.target) await app.openFromLauncher();
    await own("browser.settings.set", { homepage: settings.homepage });
    await own("browser.bookmarks-bar.set", { visible: Boolean(settings.bookmarksBar ?? settings.bookmarksBarVisible ?? settings.showBookmarksBar) });
    await own("browser.spell-check.set", { enabled: Boolean(settings.spellCheck ?? settings.spellCheckEnabled) });
    for (const item of await bookmarks()) await own("browser.bookmark.remove", { id: item.id });
    for (const item of await downloads()) { files.add(item.path); await own("browser.download.remove", { id: item.id }); }
    for (const page of await visits()) await own("browser.history.remove", { url: page.url });
  };
  try {
    await own("browser.bookmark.toggle", { bookmarked: true });
    const [mark] = await app.until(async () => { const all = await bookmarks(); return all.length && all; }, "No bookmark");
    await own("browser.bookmark.update", { id: mark.id, title: `Kept ${run}` });
    await own("browser.settings.set", { homepage: at("/jam") });
    await own("browser.site-permission.set", { site: origin, permission: "camera", state: "deny" });
    await own("browser.download.start", { url: at(`/${FILE}`) });
    const file = await app.until(async () => (await downloads()).find((item) => item.state === "completed"), "The download did not finish");
    files.add(file.path);
    const now = await kept();
    await app.close();
    await app.test("Bookmarks, downloads, history, settings and the answers given to sites are as they were",
      { job: ["read-settings", "read-state", "list-profiles", "list-bookmarks", "bookmark-toggle", "bookmark-update", "bookmarks-bar-set", "list-downloads", "download-start", "settings-set", "spell-check-set", "site-permission-set", "list-site-permissions", "history-search"], way: "reopen" }, async () => {
        await app.openFromLauncher();
        const after = await kept();
        for (const part of ["bookmarks", "downloads", "settings", "permissions", "profiles"]) assert.deepEqual(after[part], now[part], part);
        assert.equal((await bookmarks())[0].title, `Kept ${run}`);
        assert.equal((await lstat(file.path)).size, 5000);
        assert.ok((await visits()).some((page) => page.url === at("/tea")), "The page is not in the history");
      });
    await app.test("The start page is the one that was chosen, and pages open, reload and are read as before", { job: ["home", "navigate", "reload", "page-read", "page-find", "list-tabs", "tab-new", "tab-close", "tab-reopen", "tab-select", "back", "forward"], way: "reopen" }, async () => {
      await own("browser.home"); await shows("/jam");
      await own("browser.navigate", { url: at("/tea") }); await shows("/tea");
      await own("browser.reload"); await shows("/tea");
      assert.match(JSON.stringify(await own("browser.page.read")), /nine to five/u);
      await own("browser.back"); await shows("/jam"); await own("browser.forward"); await shows("/tea");
      const first = await active();
      await own("browser.tab.new", { url: at("/jam") });
      const second = await app.until(async () => { const id = await active(); return id !== first && id; }, "No new tab");
      await shows("/jam", second);
      await own("browser.tab.close", { tabId: second });
      await own("browser.tab.reopen", { what: "tab" });
      await app.until(async () => (await tabs()).some((item) => item.id !== first && item.url === at("/jam")), "The tab did not come back");
      await own("browser.tab.select", { tabId: first });
      assert.equal(await active(), first);
    });
    await app.test("What was removed stays removed", { job: ["bookmark-remove", "download-remove", "history-remove"], way: "reopen" }, async () => {
      for (const item of (await tabs()).filter((entry) => entry.url.startsWith(origin)).slice(1)) await own("browser.tab.close", { tabId: item.id });
      await own("browser.navigate", { url: "about:newtab" });
      await restore();
      await app.close(); await app.openFromLauncher();
      assert.deepEqual([(await bookmarks()).length, (await downloads()).length, (await visits()).length], [0, 0, 0]);
      assert.deepEqual(await state("browser.settings"), settings);
    });
  } finally { await restore(); }
  app.notRun("Data of every site and the whole list of downloads", { job: ["data-clear", "downloads-clear"], way: "reopen" }, "It would take what the account had before");
  app.notRun("Paper, the inspector and a private window", { job: ["print", "inspect", "window-new"], way: "reopen" }, "Nothing of them is kept");
} finally { await app.finish(); }
