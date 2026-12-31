// Browser, the everyday jobs as a person does them: open an address, bookmark it, find a word on the page,
// new tab, close it and bring it back, download a file, look something up in the history.
// Each job is also done the Assistant's way, has one failure case and is checked outside the window where it
// can be: on our own web server and on the disk. Only pages of that web server are opened. The bookmark, the
// history entries, the downloads and the files of this run are removed again; nothing else is touched.
// Run: just test-apps-live --instance <n> --app org.appmage.Browser
import assert from "node:assert/strict";
import { lstat, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Browser", name: "Browser" });
app.restoresWindows = true; // the windows of the last time come back; the person works in the one in front
const ADDRESS = ".oba-url-input";
const STAR = ".oba-omnibox-actions .oba-mini-btn:not(.oba-login-key)";
const run = Date.now().toString(36);
const FILE = `appmage-live-${run}.bin`;
const PAGES = {
  "/tea": `<title>Tea ${run}</title><h1>Green tea</h1><p>Our tea is open from nine to five.</p><a id="file" href="/${FILE}">Price list</a>`,
  "/jam": `<title>Jam ${run}</title><h1>Jam</h1><p>Strawberry.</p>`,
};
const hits = new Map();
const files = new Set();

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  hits.set(pathname, (hits.get(pathname) || 0) + 1);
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
const goTo = (address) => app.person([{ action: "type", selector: ADDRESS, value: address }, { action: "key", selector: ADDRESS, key: "Enter" }]);
const key = (letter, more = {}) => app.person([{ action: "key", selector: ADDRESS, key: letter, ctrl: true, ...more }]);
/** The file on the disk when the list says it is complete. */
const arrived = async (known) => {
  const item = await app.until(async () => (await downloads()).find((entry) => !known.includes(entry.id) && entry.state === "completed"), "The download did not finish");
  files.add(item.path);
  assert.equal((await lstat(item.path)).size, 5000);
};
const ids = async () => (await downloads()).map((item) => item.id);
const searchHistory = async (text) => {
  await app.hands.do([{ key: "Escape" }, { wait: 0.6 }]);   // the panel of a download may still be open and has the keys
  await key("h");
  await app.overlay([{ action: "wait", selector: ".obtp-site-head", state: "visible" }, { action: "type", selector: "input.obtp-input", value: text }, { action: "sleep", ms: 1000 }]);
  const [seen] = await app.overlay([{ action: "eval", code: 'const list = document.querySelector("input.obtp-input").nextElementSibling; return list.textContent;' }]);
  await app.overlay([{ action: "key", selector: "input.obtp-input", key: "Escape" }]);
  return seen;
};

/** Takes away what this run left in the Browser's own lists. */
const tidy = async () => {
  if (!app.target) await app.openFromLauncher();
  for (const item of await bookmarks()) await app.assistant("browser.bookmark.remove", { id: item.id });
  for (const item of await downloads()) { files.add(item.path); await app.assistant("browser.download.remove", { id: item.id }); }
  for (const tab of (await tabs()).filter((item) => item.url.startsWith(`${origin}/`)).slice(1)) await app.assistant("browser.tab.close", { tabId: tab.id });
  await app.assistant("browser.navigate", { url: "about:newtab" });
  for (const page of await visits()) await app.assistant("browser.history.remove", { url: page.url });
};

try {
  await app.test("Type an address and press Enter", { job: "navigate", way: "person" }, async () => {
    await app.openFromLauncher();
    await goTo(at("/tea"));
    await shows("/tea");
    assert.ok(hits.get("/tea") >= 1, "the web server was asked");
  });
  await app.test("The Assistant opens an address", { job: "navigate", way: "assistant" }, async () => {
    await app.assistant("browser.navigate", { url: at("/jam") });
    await shows("/jam");
  });
  await app.test("An address nobody answers is not reported as open", { job: "navigate", way: "failure" }, async () => {
    const closed = createServer();
    await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    await assert.rejects(app.assistant("browser.navigate", { url: `http://127.0.0.1:${port}/` }));
    await app.assistant("browser.navigate", { url: at("/tea") });
    await shows("/tea");
  });

  await app.test("The star keeps the page as a bookmark", { job: "bookmark-toggle", way: "person" }, async () => {
    await app.person([{ action: "click", selector: STAR }]);
    await app.until(async () => (await bookmarks()).some((item) => item.url === at("/tea")), "The bookmark is not in the list");
  });
  await app.test("The Assistant takes the bookmark away and sets it again", { job: "bookmark-toggle", way: "assistant" }, async () => {
    await app.assistant("browser.bookmark.toggle", { bookmarked: false });
    assert.equal((await bookmarks()).length, 0);
    await app.assistant("browser.bookmark.toggle", { bookmarked: true });
    assert.equal((await bookmarks()).length, 1);
  });
  await app.test("Setting a bookmark that is there makes no second one", { job: "bookmark-toggle", way: "failure" }, async () => {
    await app.assistant("browser.bookmark.toggle", { bookmarked: true });
    assert.equal((await bookmarks()).length, 1);
  });

  await app.test("Ctrl+F finds a word and counts it", { job: "page-find", way: "person" }, async () => {
    await key("f");
    await app.overlay([
      { action: "wait", selector: ".obtp-toolbar .obtp-input", state: "visible" },
      { action: "type", selector: ".obtp-toolbar .obtp-input", value: "tea" },
    ]);
    await app.until(async () => /\/ 2$/u.test((await app.overlay([{ action: "text", selector: ".obtp-toolbar .obtp-row-hint" }]))[0].trim()), "Find does not show two matches", 10_000);
    await app.overlay([{ action: "key", selector: ".obtp-toolbar .obtp-input", key: "Escape" }]);
  });
  await app.test("The Assistant finds the same", { job: "page-find", way: "assistant" }, async () => {
    const found = await app.assistant("browser.page.find", { query: "tea" });
    assert.deepEqual([found.found, found.matches], [true, 2]);
  });
  await app.test("A word that is not there is not found", { job: "page-find", way: "failure" }, async () => {
    assert.equal((await app.assistant("browser.page.find", { query: "zebra" })).found, false);
    await app.assistant("browser.page.find", { query: "" });
  });

  let extra;
  await app.test("The plus button opens a tab, its cross closes it", { job: ["tab-new", "tab-close"], way: "person" }, async () => {
    const before = (await tabs()).map((tab) => tab.id);
    await app.person([{ action: "click", selector: ".oas-add-tab-button" }]);
    extra = await app.until(async () => (await tabs()).find((tab) => !before.includes(tab.id))?.id, "No new tab");
    await goTo(at("/jam"));
    await shows("/jam", extra);
    await app.person([{ action: "click", selector: `.oas-tab-row[data-tab-id=${JSON.stringify(extra)}] .oas-tab-close` }]);
    await app.until(async () => !(await tabs()).some((tab) => tab.id === extra), "The tab is still there");
  });
  await app.test("Ctrl+Shift+T brings the closed tab back", { job: "tab-reopen", way: "person" }, async () => {
    const before = (await tabs()).map((tab) => tab.id);
    await key("T", { shift: true });
    extra = await app.until(async () => (await tabs()).find((tab) => !before.includes(tab.id))?.id, "The tab did not come back");
    await shows("/jam", extra);
  });
  await app.test("The Assistant closes, brings back and opens tabs", { job: ["tab-new", "tab-close", "tab-reopen"], way: "assistant" }, async () => {
    await app.assistant("browser.tab.close", { tabId: extra });
    assert.ok(!(await tabs()).some((tab) => tab.id === extra));
    extra = (await app.assistant("browser.tab.reopen")).tabId;
    await shows("/jam", extra);
    const { id } = await app.assistant("browser.tab.new", { url: at("/jam") });
    await shows("/jam", id);
    await app.assistant("browser.tab.close", { tabId: id });
    await app.assistant("browser.tab.close", { tabId: extra });
  });
  await app.test("A tab that is gone can't be closed, and the others stay", { job: ["tab-new", "tab-close", "tab-reopen"], way: "failure" }, async () => {
    const before = (await tabs()).map((tab) => tab.id);
    await assert.rejects(app.assistant("browser.tab.close", { tabId: extra }));
    assert.deepEqual((await tabs()).map((tab) => tab.id), before);
  });

  await app.test("A click on a link to a file saves it", { job: "download-start", way: "person" }, async () => {
    await app.assistant("browser.navigate", { url: at("/tea") });
    await shows("/tea");
    const known = await ids();
    await inPage("document.getElementById('file').click()");
    await arrived(known);
  });
  await app.test("The Assistant saves the same file", { job: "download-start", way: "assistant" }, async () => {
    const known = await ids();
    await app.assistant("browser.download.start", { url: at(`/${FILE}`) });
    await arrived(known);
  });
  await app.test("What is no web address is not downloaded", { job: "download-start", way: "failure" }, async () => {
    const known = await ids();
    await assert.rejects(app.assistant("browser.download.start", { url: "price list" }));
    assert.deepEqual(await ids(), known);
  });

  await app.test("Ctrl+H finds a page visited before", { job: "history-search", way: "person" }, async () => {
    assert.match(await searchHistory(`Jam ${run}`), new RegExp(`Jam ${run}`, "u"));
  });
  await app.test("The Assistant finds it too", { job: "history-search", way: "assistant" }, async () => {
    const found = await app.assistant("browser.history.search", { query: `Jam ${run}` });
    assert.deepEqual(found.pages.map((page) => page.url), [at("/jam")]);
  });
  await app.test("Words of no page find nothing", { job: "history-search", way: "failure" }, async () => {
    assert.equal((await app.assistant("browser.history.search", { query: `zebra ${run}` })).total, 0);
  });

  await app.test("After closing and opening again all of it is still so", { job: ["navigate", "bookmark-toggle", "page-find", "tab-new", "tab-close", "tab-reopen", "download-start", "history-search"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    assert.equal((await bookmarks()).length, 1, "the bookmark");
    assert.equal((await downloads()).length, 2, "the downloads");
    assert.ok((await visits()).some((page) => page.url === at("/jam")), "the history");
    await goTo(at("/tea"));
    await shows("/tea");
    assert.equal((await app.assistant("browser.page.find", { query: "tea" })).matches, 2);
    const { id } = await app.assistant("browser.tab.new", { url: at("/jam") });
    await app.assistant("browser.tab.close", { tabId: id });
    await shows("/jam", (await app.assistant("browser.tab.reopen")).tabId);
  });
} finally {
  const left = await tidy().then(() => null, (error) => error);
  app.cleanup(async () => {
    for (const file of files) if (file.includes(run)) await rm(file, { force: true });
    if (left) throw new Error(`Bookmarks, history or downloads of this run may be left: ${left.message}`);
  });
  await app.finish();
}
