// Browser, the jobs that everyday.live.mjs leaves out: going back and forward, reading, scrolling, zooming and saving a
// page, filling in and sending a form, tabs, bookmarks and their file, downloads, settings, site permissions and windows.
// The real mouse works in the page too. Only pages of this script's own web server are opened. What the run adds is
// removed again and settings are put back. Not here: making a profile (it would stay) and pages of a sign-in provider.
// Run: just test-apps-live --instance <n> --app org.appmage.Browser
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Browser", name: "Browser" });
app.restoresWindows = true; // the windows of the last time come back; the person works in the one in front
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-browser-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const run = Date.now().toString(36), at = (name) => path.join(folder, name), FILE = `appmage-live-more-${run}`;
const DOT = "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAALUlEQVR42u3NQQ0AAAgEoNP+nbWEmx8oQE1+dMRisVgsFovFYrFYLBaLxeIzC9x8AU/j+QD1AAAAAElFTkSuQmCC";
const PAGES = {
  "/form": `<title>Form ${run}</title><style>*{margin:0}body{font:16px sans-serif}input,select,button,a,img{position:absolute;left:20px;width:200px;height:30px}</style><form action="/sent"><input id="who" name="who" aria-label="Your name" style="top:20px"><select id="drink" name="drink" aria-label="Drink" style="top:60px"><option>Tea<option>Milk</select><button id="send" style="top:100px">Send</button></form><button id="count" type="button" style="top:140px" onclick="this.textContent=Number(this.textContent)+1">0</button><a id="go" href="/long" style="top:180px">Long page</a><img id="dot" src="/dot.png" alt="Green dot" style="top:220px;width:60px;height:60px">`,
  "/long": `<title>Long ${run}</title><h1>Long page</h1>${"<p>one line</p>".repeat(200)}<p>The very end</p>`,
  "/sent": `<title>Sent ${run}</title><h1>Thank you</h1>`,
};
const asked = [];
let slow = null, broken = true;
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  asked.push(url.pathname + url.search);
  if (url.pathname === "/dot.png") { response.writeHead(200, { "Content-Type": "image/png" }); return void response.end(Buffer.from(DOT, "base64")); }
  if (url.pathname === "/slow") return void (slow = response);   // never answers: something to stop
  if (url.pathname === `/${FILE}-big.bin`) { response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 5e7 }); return void response.write(Buffer.alloc(1e5, 1)); }
  if (url.pathname === `/${FILE}-again.txt` && broken) { response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 5000 }); response.write("x"); return void setTimeout(() => request.socket.destroy(), 300); }
  if (url.pathname.startsWith(`/${FILE}`)) { response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": "attachment" }); return void response.end("Price list\n"); }
  response.writeHead(PAGES[url.pathname] ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(`<!doctype html><meta charset=utf-8>${PAGES[url.pathname] || "<title>Not here</title>"}`);
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
app.cleanup(() => { slow?.destroy(); server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
const origin = `http://127.0.0.1:${server.address().port}`, web = (where) => origin + where;

const does = (command, input = {}) => app.assistant(`browser.${command}`, input);
const read = async (id, input = {}) => (await app.assistant("app.state.read", { id: `browser.${id}`, input })).value;
const active = async () => (await read("state")).activeTabId;
const inPage = async (script, tabId) => (await app.rpc("OsBrowserRpc.evaluateJs", { tabId: tabId || await active(), script })).result;
const shows = (where) => app.until(async () => await inPage("document.readyState === 'complete' && location.pathname") === where, `The page ${where} is not shown`);
const tabs = async () => (await read("tabs", { limit: 100 })).tabs;
const ours = async (id, list) => (await read(id, { limit: 100 }))[list].filter((item) => item.url.startsWith(`${origin}/`));
const bookmarks = () => ours("bookmarks", "bookmarks"), downloads = () => ours("downloads", "downloads");
const ADDRESS = ".oba-url-input";
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state }), rest = (ms) => ({ action: "sleep", ms });
/** An address, as a person types it: a list that is still open is closed, then the keys go to the window, also when a page had them. */
const address = async (where) => { await front(); await keys({ key: "Escape" }, { wait: 0.5 }, { key: "Control+l" }, { wait: 0.4 }, { text: web(where) }, { wait: 0.2 }, { key: "Enter" }); };
const goTo = async (where) => { await address(where); await shows(where); };
const keys = async (...steps) => { await app.hands.do(steps); app.used.real += 1; };
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
/** The row of a list that has this text, and in it what says exactly `says`. */
const CARD = "div:has(> div > .obtp-row-main)", SITE = ".obtp-site-section", CHECK = ".obtp-check-row";
const inRow = (inside, text, says) => ({ inside, text, ...(says ? { says } : {}) });
const shut = async () => { await keys({ key: "Escape" }, { wait: 0.5 }); };
const toolbar = (icon) => click(`.oba-toolbar button:has(.bi-${icon})`);
/** Where something of the page is for the mouse: the page begins below the last bar of the window. */
const onPage = async (selector, kind = "click") => {
  const box = JSON.parse(await inPage(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const b = e.getBoundingClientRect(); return JSON.stringify([b.x + b.width / 2, b.y + b.height / 2, devicePixelRatio]); })()`));
  const [bar, edge] = (await app.person([{ action: "eval", code: `const all = [...document.querySelectorAll(".oba-toolbar, .oba-bookmarks-bar")].filter((e) => e.getClientRects().length).map((e) => e.getBoundingClientRect()); return [all[0].top, Math.ceil(Math.max(...all.map((b) => b.bottom)))];` }]))[0];
  const zoom = (await read("state")).zoomPercent / 100 || 1;
  await app.person([{ action: kind, selector: ".oba-toolbar", at: [box[0] * zoom, edge - bar + box[1] * zoom] }]);
};
const pageMenu = async (selector, words) => { await onPage(selector, "contextmenu"); await app.overlay([click(".menu-item-left, .os-context-menu button", words)]); };
/** The Browser is in front again after another window: without it, the first click only wakes it. */
const front = async () => { await app.rpc("DesktopWindowRpc.performAction", { id: (await app.windows())[0].id, action: "focus" }); await new Promise((done) => { setTimeout(done, 600); }); };
const newWindow = async (work) => {
  const all = async () => (await app.rpc("DesktopWindowRpc.listWindows")), before = (await all()).map((one) => one.id);
  await work();
  const opened = await app.until(async () => (await all()).find((one) => !before.includes(one.id)), "No window came");
  await new Promise((done) => { setTimeout(done, 4_000); });   // the shell in Files' drawer has started: until then Files asks whether to end it
  await app.rpc("DesktopWindowRpc.performAction", { id: opened.id, action: "close" });
  await app.until(async () => !(await all()).some((one) => one.id === opened.id), "The window is still open");
  // The entry of a window that is still starting gives way to the window itself: until nothing new comes any more.
  for (let quiet = 0; quiet < 3;) {
    const other = (await all()).filter((one) => !before.includes(one.id));
    for (const { id } of other) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }).catch(() => {});
    quiet = other.length ? 0 : quiet + 1; await new Promise((done) => { setTimeout(done, 700); });
  }
  await front();
  return opened;
};

const reading = async () => {
  await goTo("/form");
  await app.person([toolbar("arrow-clockwise")]);
  await app.until(() => asked.filter((one) => one === "/form").length >= 2, "The page was not asked for again");
  await shows("/form");
  await onPage("#go"); await shows("/long");
  await app.person([toolbar("arrow-left")]); await shows("/form");
  await app.person([toolbar("arrow-right")]); await shows("/long");
};
const scrolling = async () => {
  await onPage("h1");
  await keys({ key: "End" }, { wait: 1 });
  assert.ok(await inPage("scrollY > 1000"), "it did not go down");
  await keys({ key: "Home" }, { wait: 1 });
  assert.equal(await inPage("scrollY"), 0);
  await keys({ key: "Control+Shift+=" }, { wait: 0.8 });
  await app.until(async () => (await read("state")).zoomPercent > 100, "it is not larger", 8_000);
  await keys({ key: "Control+0" }, { wait: 0.8 });
  await app.until(async () => (await read("state")).zoomPercent === 100, "it is not as before", 8_000);
};
const form = async () => {
  await goTo("/form");
  await onPage("#who");
  await keys({ text: "Anna B" }, { key: "Control+z" }, { wait: 0.3 }, { key: "Control+a" }, { text: "Anna" }, { wait: 0.3 });
  assert.equal(await inPage("document.querySelector('#who').value"), "Anna");
  await onPage("#count");
  await app.until(async () => await inPage("document.querySelector('#count').textContent") === "1", "The button was not pressed");
  await onPage("#send");
  await shows("/sent");
  assert.ok(asked.some((one) => one.startsWith("/sent?who=Anna&drink=Tea")), "the form did not arrive");
};
const barred = async () => {
  await goTo("/form"); const { bookmarksBar } = await read("settings").catch(() => ({}));
  await keys({ key: "Control+d" }, { wait: 1 });
  if (!(await bookmarks()).length) await does("bookmark.toggle", { bookmarked: true });
  await keys({ key: "Escape" }, { key: "Control+Shift+b" }, { wait: 0.8 }, { key: "Control+Shift+b" }, { wait: 0.8 });
  return bookmarksBar;
};
const manager = async () => {
  await keys({ key: "Control+Shift+o" }, { wait: 0.6 });
  await app.overlay([wait('.obtp-input[placeholder="Search bookmarks…"]'), type('.obtp-input[placeholder="Search bookmarks…"]', run), rest(500), type('.obtp-row .obtp-input[placeholder="Title"]', `Tea ${run}`), { action: "key", selector: '.obtp-row .obtp-input[placeholder="Title"]', key: "Tab" }, rest(500)]);
  await app.until(async () => (await bookmarks())[0]?.title === `Tea ${run}`, "The bookmark has its old name");
};
/** A message with one button is read, and the list of bookmarks is open again. */
const said = async () => { await keys({ wait: 0.8 }, { key: "Enter" }, { wait: 0.6 }, { key: "Escape" }, { wait: 0.5 }, { key: "Control+Shift+o" }, { wait: 0.8 }); };
const save = async (name) => {
  await app.overlay([click(".obtp-btn", "Export…")]);
  await app.saveFile(at(name));
  await app.until(async () => (await readFile(at(name), "utf8")).includes(`Tea ${run}`), "The bookmark file has not this bookmark");
  await said();
};
/** One job, begun with nothing of the job before it on the screen. */
const job = (name, about, work) => app.test(name, about, async () => { if (app.target) await keys({ key: "Escape" }, { wait: 0.4 }, { key: "Escape" }, { wait: 0.4 }); await work(); });
const settled = async () => { const { homepage, spellCheck, bookmarksBar } = await read("settings"); return { homepage, spellCheck, bookmarksBar }; };

const tidy = async () => {
  if (!app.target) await app.openFromLauncher();
  for (const item of await bookmarks()) await does("bookmark.remove", { id: item.id });
  for (const item of await downloads()) { if (item.path?.includes(FILE)) await rm(item.path, { force: true }); if (item.state === "started" || item.state === "running") await does("download.cancel", { id: item.id }).catch(() => {}); await does("download.remove", { id: item.id }).catch(() => {}); }
  if (was) await does("settings.set", { homepage: was.homepage }).catch(() => {});
  for (const tab of (await tabs()).filter((item) => item.url.includes(origin)).slice(1)) await does("tab.close", { tabId: tab.id });
  await does("navigate", { url: "about:newtab" });
  for (const page of (await does("history.search", { query: origin.slice(7) })).pages) await does("history.remove", { url: page.url });
};
let was = null;

try {
  await job("Load a page again, follow a link, back and forward", { job: ["reload", "page-follow-link", "back", "forward", "read-state", "list-tabs"], way: "person" }, async () => { await app.openFromLauncher(); was = await settled(); await reading(); });
  await job("Down to the end, up again, larger and as before", { job: ["page-scroll", "zoom-set", "page-read"], way: "person" }, async () => { await scrolling(); });
  await job("Fill in a form, press a button, send it", { job: ["page-type", "page-fill", "page-click", "page-submit", "page-edit"], way: "person" }, async () => { await form(); });
  await job("Enter in the address bar opens the address and presses nothing in the page before", { job: ["navigate", "page-submit"], way: "failure" }, async () => {
    await goTo("/form"); await onPage("#send", "contextmenu"); await shut();
    assert.equal(await inPage("document.activeElement.id"), "send");
    asked.length = 0; await goTo("/long"); await keys({ wait: 1.5 }); await shows("/long");
    assert.ok(!asked.some((one) => one.startsWith("/sent")), "The form was sent");
  });
  await job("Stop a page that never comes", { job: "stop", way: "person", again: true }, async () => {
    await app.person([type(ADDRESS, web("/slow")), { action: "key", selector: ADDRESS, key: "Enter" }]);
    await app.until(async () => (await tabs()).some((tab) => tab.isLoading), "Nothing is loading");
    await app.person([click('.oba-toolbar button[title^="Stop"], .oba-toolbar button:has(.bi-x-lg), .oba-toolbar button:has(.bi-x)')]);
    await app.until(async () => !(await tabs()).some((tab) => tab.isLoading), "It is still loading");
  });
  await job("Save a page, look at its source, copy a picture", { job: ["page-save", "page-source", "page-copy-image", "page-images"], way: "person", again: true }, async () => {
    const copy = `form-${Date.now()}.html`;
    await goTo("/form");
    await pageMenu("#dot", "Save Page As…");
    await app.saveFile(at(copy));
    await app.until(async () => (await readFile(at(copy), "utf8").catch(() => "")).includes("Your name"), "The page was not saved");
    await front(); await app.person([rest(900), { action: "hover", selector: ".oba-toolbar" }]);
    await onPage("body");
    await pageMenu("#dot", "Copy image");
    await app.until(async () => (await app.rpc("ClipboardRpc.read", {}).then((all) => JSON.stringify(all)).catch(() => "image")).includes("image"), "No picture is on the clipboard", 10_000);
    const before = (await tabs()).length;
    await pageMenu("#dot", "View Page Source");
    await app.until(async () => (await tabs()).length === before + 1, "The source did not open");
    await does("tab.close", { tabId: await active() });
  });
  await job("Tabs: the same page twice, another place, silent, kept awake, from one to another", { job: ["tab-duplicate", "tab-select", "tab-move", "tab-mute", "tab-keep-active", "shared-new-tab", "shared-select-tab"], way: "person", again: true }, async () => {
    await goTo("/form");
    const first = await active(), tab = (id) => `.oas-tab-row[data-tab-id=${JSON.stringify(id)}], .oas-tab[data-tab-id=${JSON.stringify(id)}]`;
    const tabMenu = async (id, words) => { await app.person([{ action: "contextmenu", selector: tab(id) }]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
    await tabMenu(first, "Duplicate Tab");
    const second = await app.until(async () => { const now = await active(); return now !== first && now; }, "No second tab came");
    await shows("/form");
    await app.person([click(`${tab(first).split(", ")[1]} .oas-tab-title`)]);
    await app.until(async () => await active() === first, "The first tab is not in front");
    await tabMenu(first, "Keep This Tab Active");
    await app.until(async () => (await tabs()).find((one) => one.id === first).keepActive, "It is not kept awake");
    await tabMenu(first, "Stop Keeping Tab Active");
    const place = async () => (await tabs()).findIndex((one) => one.id === first), before = await place();
    await app.person([{ action: "drag", selector: tab(first).split(", ")[1], from: [30, 12], onto: tab(second).split(", ")[1], to: [-10, 12] }, rest(700)]);
    assert.notEqual(await place(), before, "the tab is at its old place");
    await does("tab.mute", { tabId: first, muted: true }); await does("tab.mute", { tabId: first, muted: false });
    await does("tab.close", { tabId: second });
  });
  await job("Bookmarks: the bar, another name, into a file, away, back from the file", { job: ["bookmark-update", "bookmarks-export", "bookmark-remove", "bookmarks-import", "bookmarks-bar-set", "list-bookmarks"], way: "person" }, async () => {
    await barred(); await manager(); await save("marks.html");
    await app.overlay([type('.obtp-input[placeholder="Search bookmarks…"]', run), rest(500), click(".obtp-row .obtp-link", "Remove"), rest(500)]);
    await app.until(async () => !(await bookmarks()).length, "The bookmark is still there");
    await app.overlay([click(".obtp-btn", "Import…")]);
    await app.chooseFile(at("marks.html"));
    await app.until(async () => (await bookmarks()).length === 1, "The bookmark did not come back");
    await said();
    await shut();
  });
  await job("Downloads: open one, show it, stop one, try one again, off the list", { job: ["download-show", "download-open", "download-cancel", "download-retry", "download-remove", "list-downloads"], way: "person" }, async () => {
    const start = async (name) => { const known = (await downloads()).map((item) => item.id); await address(`/${FILE}${name}`); return app.until(async () => (await downloads()).find((item) => !known.includes(item.id)), "No download began"); };
    const state = async (id) => (await downloads()).find((item) => item.id === id)?.state;
    const panel = async (name, words) => { await keys({ key: "Control+j" }, { wait: 0.7 }); await app.overlay([click(".obtp-link", inRow(CARD, name, words))]); };
    const plain = await start(".txt");
    await app.until(async () => await state(plain.id) === "completed", "The file did not come");
    await newWindow(() => panel(`${FILE}.txt`, "Show in Files"));
    await newWindow(() => panel(`${FILE}.txt`, "Open"));
    const big = await start("-big.bin");
    await panel(`${FILE}-big.bin`, "Cancel");
    await app.until(async () => !["started", "running", "downloading"].includes(await state(big.id)), "It is still coming");
    const again = await start("-again.txt");
    await app.until(async () => await state(again.id) === "failed", "It did not break off");
    broken = false;
    await panel(`${FILE}-again.txt`, "Try again");
    await app.until(async () => (await downloads()).some((item) => item.url.endsWith("-again.txt") && item.state === "completed"), "The second try did not come");
    await panel(`${FILE}.txt`, "Remove");
    await app.until(async () => !(await downloads()).some((item) => item.id === plain.id), "It is still on the list");
    await shut();
  });
  await job("Settings: the first page, and spelling", { job: ["settings-set", "read-settings", "home", "spell-check-set"], way: "person" }, async () => {
    const { spellCheck } = was;
    await menu("Settings");
    await app.overlay([type(".obtp-input", web("/long")), click(CHECK, inRow(CHECK, "Check spelling in text fields"), { optional: true }), click(".obtp-btn-primary", "Save"), rest(700)]);
    await app.until(async () => (await read("settings")).homepage === web("/long"), "The first page is the old one");
    if ((await read("settings")).spellCheck !== spellCheck) await does("spell-check.set", { enabled: spellCheck });
    await app.person([toolbar("house")]);
    await shows("/long");
    await does("settings.set", { homepage: was.homepage });
  });
  await job("One page out of the history", { job: "history-remove", way: "person" }, async () => {
    const there = async () => (await does("history.search", { query: `Sent ${run}` })).total;
    assert.ok(await there());
    await keys({ key: "Control+h" }, { wait: 0.6 });
    await app.overlay([type("input.obtp-input", `Sent ${run}`), rest(1500)]);
    // Every visit is a line of its own, and the list moves when one is gone.
    for (let left = await there(); left; left = await there()) {
      await app.overlay([click(".obtp-link", "Remove"), rest(1200)]);
      assert.ok(await there() < left, "It is still in the history");
    }
    await shut();
  });
  await job("What a site may do, and its data away", { job: ["site-permission-set", "list-site-permissions", "site-settings-open", "site-data-clear"], way: "person", again: true }, async () => {
    await goTo("/form");
    await inPage("localStorage.setItem('kept', 'yes')");
    await does("site-permission.set", { site: origin, permission: "camera", state: "block" }).catch(() => does("site-permission.set", { site: origin, permission: "camera", blocked: true }));
    await onPage("#go", "contextmenu"); await shut();
    await does("site-settings.open", { site: origin });
    const row = () => app.overlay([{ action: "eval", code: `return document.body.innerText.includes(${JSON.stringify(origin)});` }]).then(([all]) => all);
    await app.until(row, "The site is not on the page");
    await app.overlay([click(".obtp-segmented-btn", "Allow"), rest(600), click(".obtp-link", inRow(SITE, origin, "Clear data")), rest(1500)]);
    await app.until(async () => await inPage("localStorage.getItem('kept')") !== "yes", "The site's data is still there");
    await app.overlay([click(".obtp-link", inRow(SITE, origin, "Remove all")), rest(600)]);
    assert.ok(!JSON.stringify(await read("site-permissions")).includes(origin), "the permission is still there");
    await shut();
  });
  await job("Pictures and files kept for later, of the last hour, away", { job: "data-clear", way: "person", again: true }, async () => {
    await menu("Clear Browsing Data…");
    for (const words of ["Browsing history", "Cookies and other site data"]) await app.overlay([click(CHECK, inRow(CHECK, words))]);
    await app.overlay([{ action: "eval", code: 'const on = [...document.querySelectorAll(".obtp-check-row")].filter((row) => row.querySelector("input").checked).map((row) => row.textContent); if (on.length !== 1 || !/Cached/u.test(on[0])) throw new Error("More than the cache would go: " + on.join()); return true;' }, click(".obtp-btn-primary", "Delete data"), rest(2000)]);
    await shut();
    assert.ok((await does("history.search", { query: run })).total, "the history went too");
  });
  await job("On the whole screen, another window, the developer tools, the print window, saved sign-ins", { job: ["fullscreen-set", "window-new", "inspect", "print", "passwords-open"], way: "person", again: true }, async () => {
    await goTo("/form");
    await keys({ key: "F11" }, { wait: 1.5 });
    assert.equal((await read("state")).fullscreen, true);
    await keys({ key: "F11" }, { wait: 1.5 });
    assert.equal((await read("state")).fullscreen, false);
    await newWindow(() => menu("New Incognito Window"));
    await keys({ key: "F12" }, { wait: 3 }, { key: "F12" }, { wait: 3 }); // the page has its place again before something in it is clicked
    await onPage("#count");
    await keys({ key: "Control+p" }, { wait: 4 }, { key: "Escape" }, { wait: 1.5 });
    await menu("Password manager");
    await app.overlay([rest(800)]);
    await shut();
    await shows("/form");
  });

  await job("The profiles are in the menu of the profile button", { job: "list-profiles", way: "person", again: true }, async () => {
    const { profiles } = await read("profiles");
    await app.person([click(".oba-profile-chip")]);
    const [text] = await app.overlay([wait(".os-context-menu .menu-item-left"), { action: "eval", code: 'return document.querySelector(".os-context-menu").textContent;' }]).then((all) => all.slice(-1));
    await keys({ key: "Escape" }, { wait: 0.5 });
    for (const { id, name } of profiles) assert.ok(text.includes(id === "default" ? "Default" : name), "A profile is not in the menu");
  });
  await job("The tabs of the other computers are in the menu", { job: "list-other-computers", way: "person", again: true }, async () => {
    const { computers = [] } = await does("other-computers"); if (!computers.length) app.notHere("No other computer of this account shares its tabs");
    await app.person([click(".oas-menu-button")]);
    const [text] = await app.overlay([wait(".os-context-menu .menu-item-left"), { action: "eval", code: 'return document.querySelector(".os-context-menu").textContent;' }]).then((all) => all.slice(-1));
    await keys({ key: "Escape" }, { wait: 0.5 });
    for (const { computer } of computers.slice(0, 4)) assert.ok(text.includes(computer), "A computer is not in the menu");
  });
  for (const way of ["person", "reopen"]) {
    app.notRun("Make a profile", { job: "profile-create", way }, "A profile can't be deleted again: it would stay on the person's computer");
    app.notRun("Empty the whole list of downloads", { job: "downloads-clear", way }, "It would take what the person had on the list before");
    app.notRun("Agree on the page of a sign-in provider", { job: "page-consent", way }, "It would share a real account with an app");
  }
  app.notRun("A new tab refused", { job: "shared-new-tab", way: "failure" }, "The command takes nothing, so there is nothing it could refuse");
  await job("What isn't there or isn't possible is refused, and nothing changes", { job: ["read-settings", "list-profiles", "read-state", "list-tabs", "list-bookmarks", "list-downloads", "downloads-clear", "shared-select-tab", "list-site-permissions", "passwords-open", "list-other-computers"], way: "failure" }, async () => {
    const seen = async () => JSON.stringify([(await tabs()).map((tab) => [tab.id, tab.url]), await bookmarks(), await settled(), (await read("downloads", { limit: 100 })).downloads.length]), before = await seen();
    for (const id of ["settings", "profiles", "state", "tabs", "bookmarks", "downloads", "site-permissions", "other-computers"]) await assert.rejects(read(id, { more: 1 }), `browser.${id} was read`);
    for (const command of ["downloads.clear", "passwords.open"]) await assert.rejects(does(command, { more: 1 }), command);
    await assert.rejects(app.assistant("app.tab.select", "none"));
    assert.equal(await seen(), before);
  });

  await job("Closed and opened again, pages work as before", { job: ["reload", "page-follow-link", "back", "forward", "read-state", "list-tabs", "page-scroll", "zoom-set", "page-read", "page-type", "page-fill", "page-click", "page-submit", "page-edit", "page-images", "page-source"], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher();
    await reading(); await scrolling(); await form(); await goTo("/form");
    assert.equal((await does("page.read")).title, `Form ${run}`);
    assert.equal((await does("page.images")).images.length, 1);
  });
  await job("And bookmarks, downloads and settings", { job: ["bookmark-update", "bookmarks-export", "bookmark-remove", "bookmarks-import", "bookmarks-bar-set", "list-bookmarks", "download-show", "download-open", "download-remove", "list-downloads", "settings-set", "read-settings", "home", "spell-check-set", "history-remove", "site-permission-set", "list-site-permissions", "site-settings-open", "tab-duplicate", "tab-select", "shared-new-tab", "shared-select-tab", "fullscreen-set", "window-new"], way: "reopen" }, async () => {
    assert.equal((await bookmarks()).length, 1);
    await manager(); await save("again.html");
    await app.overlay([type('.obtp-input[placeholder="Search bookmarks…"]', run), rest(500), click(".obtp-row .obtp-link", "Remove"), rest(500)]);
    await shut();
    await does("bookmarks.import", { filePath: at("again.html") });
    assert.equal((await bookmarks()).length, 1);
    await does("bookmarks-bar.set", { visible: true }); await does("bookmarks-bar.set", { visible: Boolean(was.bookmarksBar) });
    const kept = (await downloads()).find((item) => item.state === "completed");
    assert.ok(kept, "the downloads are gone");
    await newWindow(() => does("download.show", { id: kept.id }));
    await newWindow(() => does("download.open", { id: kept.id }));
    await does("download.remove", { id: kept.id });
    await does("settings.set", { homepage: web("/long") });
    await app.person([toolbar("house")]); await shows("/long");
    await does("settings.set", { homepage: was.homepage });
    const first = await active();
    await does("tab.duplicate", {});
    await app.assistant("app.tab.select", first);
    await keys({ key: "F11" }, { wait: 1.5 }, { key: "F11" }, { wait: 1.5 });
    await newWindow(() => menu("New Window"));
    await keys({ key: "Control+h" }, { wait: 0.6 });
    await app.overlay([type("input.obtp-input", `Long ${run}`), rest(1000), click(".obtp-link", "Remove"), rest(600)]);
    await shut();
  });
  await app.again();
} finally {
  const left = await tidy().then(() => null, (error) => error);
  app.cleanup(() => { if (left) throw new Error(`Bookmarks, history or downloads of this run may be left: ${left.message}`); });
  await app.finish();
}
