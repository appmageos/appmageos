// First-Run Experience spec §2 and §4: when a page can't load, the Browser shows its
// own calm, translated page (cause, what to do, Try again) instead of WebKit's raw error; offline
// it says so and reloads once when the one connectivity signal changes to available; a failed
// load is not a visit. The engine decides and renders in shell/src/network_notice.rs (Rust unit
// tests there: cause mapping, escaping, reconnect); these tests cover the chrome's side and the
// wiring between the two.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { networkNoticePayload } from "../src/client/BrowserNetworkNotice.js";
import { OsBrowserHistoryStore } from "../src/client/OsBrowserHistoryStore.js";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const notice = await readFile(new URL("../../../shell/src/network_notice.rs", import.meta.url), "utf8");
const rust = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
const bus = await readFile(new URL("../src/client/OsBrowserBus.js", import.meta.url), "utf8");
const dictionaries = Object.fromEntries(await Promise.all(["en", "es", "hi", "ta", "ar"].map(async lang => [lang,
  JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"))])));

const translated = key => `«${key}»`;

function texts(payload) {
  const out = [];
  const walk = value => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(payload.text);
  return out;
}

test("the push carries the signal's state, the page language and every cause in the person's language", () => {
  const payload = networkNoticePayload({ state: "unavailable" }, translated, { lang: "ar", dir: "rtl" });
  assert.equal(payload.state, "unavailable");
  assert.equal(payload.lang, "ar");
  assert.equal(payload.dir, "rtl");
  for (const value of texts(payload)) assert.match(value, /^«.+»$/u, "every text goes through t()");
  assert.equal(networkNoticePayload({ state: "nonsense" }, translated).state, "unknown");
  assert.equal(networkNoticePayload(null, translated).state, "unknown", "no signal yet is unknown, never offline");
  assert.deepEqual([networkNoticePayload(null, translated).lang, networkNoticePayload(null, translated).dir], ["en", "ltr"]);
});

test("the chrome's cause keys are exactly the engine's, and its English matches the engine's fallback", () => {
  const keyFn = notice.slice(notice.indexOf("fn key(self)"), notice.indexOf("fn english(self)"));
  const engineKeys = [...keyFn.matchAll(/=> "([a-zA-Z]+)"/gu)].map(match => match[1]).sort();
  const payload = networkNoticePayload({ state: "available" }, key => key);
  assert.deepEqual(Object.keys(payload.text.errors).sort(), engineKeys);
  for (const { title, body } of Object.values(payload.text.errors)) {
    assert.ok(notice.includes(`"${title}"`) && notice.includes(`"${body}"`), `engine fallback for ${title}`);
  }
  for (const [key, value] of Object.entries(payload.text.certificate)) assert.ok(notice.includes(`"${value}"`), `certificate ${key}`);
  for (const [key, value] of Object.entries(payload.text.pageStopped)) assert.ok(notice.includes(`"${value}"`), `pageStopped ${key}`);
});

test("every error-page text is in all five dictionaries", () => {
  const keys = texts(networkNoticePayload({ state: "blocked" }, key => key));
  for (const [lang, dictionary] of Object.entries(dictionaries)) {
    const missing = keys.filter(key => typeof dictionary[key] !== "string" || !dictionary[key]);
    assert.deepEqual(missing, [], `${lang}.json`);
  }
});

test("a visit that then fails is taken back, leaving any earlier visit as it was", () => {
  const entries = new Map();
  const store = new OsBrowserHistoryStore({ getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) });
  store.addVisit("https://a.example/", "A");
  store.addVisit("https://b.example/", "B");
  const before = store.get();
  // A new address: gone again.
  store.undoVisit(store.addVisit("https://never.example/", "Never"));
  assert.deepEqual(store.get(), before);
  // A known address: its count, time, title and place come back.
  store.undoVisit(store.addVisit("https://a.example/", "You're offline"));
  assert.deepEqual(store.get(), before);
  store.undoVisit(null);
  assert.deepEqual(store.get(), before);
});

test("a failed load leaves no history entry; the real page records it when it loads", async () => withBrowser(async ({ component }) => {
  const changes = [];
  component.accountSync = { historyChanged: () => changes.push("history"), tabsChanged() {}, stop() {} };
  component.newTab({ id: "t1", url: "https://offline.example/" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://offline.example/" });
  assert.ok(component.historyStore.get().some(entry => entry.url === "https://offline.example/"), "recorded as the load starts");
  component.bus.emit("tab:load-error", { tabId: "t1", url: "https://offline.example/", cause: "offline" });
  assert.equal(component.historyStore.get().some(entry => entry.url === "https://offline.example/"), false, "taken back");
  assert.ok(changes.includes("history"), "sync hears the change");
  // The error page's title must not become the address's title, nor a visit.
  component.bus.emit("tab:title", { tabId: "t1", title: "You're offline" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://offline.example/" });
  assert.equal(component.historyStore.get().some(entry => entry.url === "https://offline.example/"), false);
  // Back online, the page reloads and commits: now it is a visit.
  component.bus.emit("tab:load-recovered", { tabId: "t1", url: "https://offline.example/" });
  const entry = component.historyStore.get().find(item => item.url === "https://offline.example/");
  assert.ok(entry, "recorded once the real page commits");
  assert.notEqual(entry.title, "You're offline");
  component.bus.emit("tab:title", { tabId: "t1", title: "Offline Example" });
  assert.equal(component.historyStore.get().find(item => item.url === "https://offline.example/").title, "Offline Example");
}));

test("an earlier visit to the address keeps its title and count when a later load fails", async () => withBrowser(async ({ component }) => {
  component.newTab({ id: "t1", url: "https://news.example/" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://news.example/" });
  component.bus.emit("tab:title", { tabId: "t1", title: "News" });
  const before = component.historyStore.get().find(item => item.url === "https://news.example/");
  component.bus.emit("tab:url", { tabId: "t1", url: "https://other.example/" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://news.example/" });
  component.bus.emit("tab:load-error", { tabId: "t1", url: "https://news.example/", cause: "not-found" });
  component.bus.emit("tab:title", { tabId: "t1", title: "Can't find this site" });
  assert.deepEqual(component.historyStore.get().find(item => item.url === "https://news.example/"), before);
}));

test("a page whose process ended keeps its visit, and Reload does not count as a second one", async () => withBrowser(async ({ component }) => {
  const url = "https://heavy.example/";
  component.newTab({ id: "t1", url });
  component.bus.emit("tab:url", { tabId: "t1", url });
  const before = component.historyStore.get().find(entry => entry.url === url);
  assert.ok(before);
  for (const cause of ["page-crashed", "page-memory"]) {
    component.bus.emit("tab:load-error", { tabId: "t1", url, cause });
    assert.ok(component.historyStore.get().some(entry => entry.url === url), `${cause}: the page had opened`);
    component.bus.emit("tab:load-recovered", { tabId: "t1", url });
    assert.deepEqual(component.historyStore.get().find(entry => entry.url === url), before, cause);
  }
}));

test("incognito tabs record nothing, failed or not", async () => withBrowser(async ({ component }) => {
  component.newTab({ id: "t1", url: "https://private.example/" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://private.example/" });
  component.bus.emit("tab:load-error", { tabId: "t1", url: "https://private.example/", cause: "offline" });
  component.bus.emit("tab:load-recovered", { tabId: "t1", url: "https://private.example/" });
  assert.deepEqual(component.historyStore.get(), []);
}, { incognito: true }));

test("the engine shows the shared page when a tab's process ended, never a page of its own", () => {
  const ended = rust.slice(rust.indexOf("content_wv.connect_web_process_terminated(move"), rust.indexOf("content_wv.connect_authenticate(move"));
  assert.match(ended, /page_stopped_page\(/u);
  assert.match(ended, /load_alternate_html\(&html, &uri, Some\(&uri\)\)/u, "Reload loads the page's own address");
  assert.doesNotMatch(ended, /\.load_html\(|<button/u);
});

test("the engine renders our pages for the failed address and reloads them on reconnect", () => {
  assert.match(bus, /forwardEvent\("tab:load-error", "tab:load-error"\)/u);
  assert.match(bus, /forwardEvent\("tab:load-recovered", "tab:load-recovered"\)/u);
  const load = rust.slice(rust.indexOf("content_wv.connect_load_failed(move"), rust.indexOf("content_wv.connect_load_failed(move") + 5000);
  assert.match(load, /classify\(error\)/u);
  assert.match(load, /load_failed_page\(&notice, cause, uri\)/u);
  assert.match(load, /load_alternate_html\(&html, uri, Some\(uri\)\)/u);
  assert.doesNotMatch(load, /load_html\(/u, "load_html would add a history entry and change the address");
  assert.doesNotMatch(load, /error\.message\(\)\.replace|escaped_message/u, "the raw library message never reaches the page");
  const tls = rust.slice(rust.indexOf("connect_load_failed_with_tls_errors(move"), rust.indexOf("content_wv.connect_load_failed(move"));
  assert.match(tls, /certificate_page\(&notice, uri, &new_tab, &nonce\)/u);
  assert.doesNotMatch(tls, /\.load_html\(/u);
  assert.match(rust, /NetworkNotice::reconnected\(&previous, &state_clone\.network_notice\.borrow\(\)\)[\s\S]{0,80}reload_failed_tabs\(&state_clone\)/u);
  const reload = rust.slice(rust.indexOf("fn reload_failed_tabs"), rust.indexOf("struct BrowserState"));
  assert.match(reload, /filter\(\|\(_, \(_, reload\)\)\| \*reload\)/u, "certificate pages never reload by themselves");
  assert.match(reload, /tab\.webview\.uri\(\)\.as_deref\(\) == Some\(uri\.as_str\(\)\) => tab\.webview\.reload\(\)/u, "only a tab still on that address");
});
