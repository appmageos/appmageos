// BROWSER-PASS (2026-12-12): rules in docs/usage.md, "Expected behaviour and security rules".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAddressInput } from "../src/client/OsBrowserSettingsStore.js";
import { BookmarksManagerPanel } from "../src/client/components/panels/BookmarksManagerPanel.js";
import { ScriptDialogPanel } from "../src/client/components/panels/ScriptDialogPanel.js";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const SEARCH = "https://search.test/?q=";

test("B-ADDR-2: local development names and addresses open over http", () => {
  for (const input of ["upright-index.localhost", "foo.localhost:5173/x", "a.b.localhost", "localhost:7070/desktop", "127.0.0.1:8080", "192.168.1.5:3000/app", "[::1]:8080"]) {
    assert.equal(resolveAddressInput(input, SEARCH), `http://${input}`, input);
  }
});

test("B-ADDR-1/3/4: schemes kept, other names https, words search", () => {
  assert.equal(resolveAddressInput("https://upright-index.localhost", SEARCH), "https://upright-index.localhost");
  assert.equal(resolveAddressInput("file:///tmp/a.html", SEARCH), "file:///tmp/a.html");
  assert.equal(resolveAddressInput("example.com", SEARCH), "https://example.com");
  assert.equal(resolveAddressInput("example.com:8443/x?y=1", SEARCH), "https://example.com:8443/x?y=1");
  assert.equal(resolveAddressInput("how to localhost", SEARCH), `${SEARCH}how%20to%20localhost`);
  assert.equal(resolveAddressInput("localhost tips", SEARCH), `${SEARCH}localhost%20tips`);
});

test("B-ADDR-5: a mail or phone address is kept, and words with a colon still search", () => {
  for (const input of ["mailto:ada@example.org?subject=Hello there", "tel:+15550100", "SIP:ada@example.org"]) assert.equal(resolveAddressInput(` ${input} `, SEARCH), input);
  for (const input of ["mailto: how to", "define:word", "tel aviv", "mailto"]) assert.equal(resolveAddressInput(input, SEARCH), `${SEARCH}${encodeURIComponent(input)}`, input);
  assert.equal(resolveAddressInput("localhost:3000", SEARCH), "http://localhost:3000");
  assert.equal(resolveAddressInput("example.com:8443", SEARCH), "https://example.com:8443");
});

test("B-ADDR-4: the address bar and the new-tab page share one resolver", () => {
  for (const rel of ["src/client/components/OsBrowserOmnibox.js", "src/client/components/OsBrowserNewTab.js"]) {
    const source = fs.readFileSync(path.join(appRoot, rel), "utf8");
    assert.match(source, /resolveAddressInput\(/, rel);
    assert.doesNotMatch(source, /\/\^localhost/, `${rel} keeps no private copy of the rules`);
  }
});

test("B-PERM-4: a private window's site decisions stay in memory, normal decisions still apply", async () => {
  await withBrowser(async ({ component, storage }) => {
    storage.set("appmage.browser.permissions", JSON.stringify({ "https://normal.test": { camera: false } }));
    component._setOriginPermission("http://127.0.0.1:18765", "geolocation", false);
    assert.deepEqual(JSON.parse(storage.get("appmage.browser.permissions")), { "https://normal.test": { camera: false } }, "nothing written to disk");
    assert.equal(component._getOriginPermission("http://127.0.0.1:18765", "geolocation"), false, "the decision holds while the window is open");
    assert.equal(component._getOriginPermission("https://normal.test", "camera"), false, "normal-window decisions still apply");
    component._clearOriginPermission("https://normal.test", "camera");
    assert.equal(component._getOriginPermission("https://normal.test", "camera"), null);
    assert.deepEqual(JSON.parse(storage.get("appmage.browser.permissions")), { "https://normal.test": { camera: false } }, "removing in private does not touch disk either");
  }, { incognito: true });
});

test("B-PERM-2: a normal window remembers decisions per origin on disk", async () => {
  await withBrowser(async ({ component, storage }) => {
    component._setOriginPermission("https://site.test", "camera-microphone", false);
    assert.deepEqual(JSON.parse(storage.get("appmage.browser.permissions")), { "https://site.test": { camera: false, microphone: false } });
  });
});

function textOf(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return `${node.textContent ?? node.data ?? ""}${(node.children || []).map(textOf).join("")}`;
}

function panelHost() {
  const container = new ElementFixture();
  const el = (tag, className = "", text = "") => {
    const node = new ElementFixture(tag);
    node.replaceChildren = (...kids) => { node.children = kids; };
    node.className = className;
    if (text) node.textContent = text;
    let html = "";
    Object.defineProperty(node, "innerHTML", { get: () => html, set: (value) => { html = value; node.htmlAssigned = (node.htmlAssigned || []).concat(value); } });
    node.querySelector = (selector) => {
      if (selector !== "span") return null;
      node.spanChild = node.spanChild || new ElementFixture("span");
      return node.spanChild;
    };
    return node;
  };
  return { container, el, t: (s) => s, button: (cls, label) => el("button", cls, label), interact() {}, finish() {} };
}

test("B-SEC-3: bookmark folder names render as text, never HTML", () => {
  const prior = globalThis.document;
  globalThis.document = { createTextNode: (data) => ({ data }) };
  try {
    const host = panelHost();
    const evil = "<img src=x onerror=alert(1)>";
    new BookmarksManagerPanel(host).render({ bookmarks: [{ id: "b1", title: "t", url: "https://a.test", folder: evil }], folders: [evil] });
    const nodes = [];
    const walk = (n) => { if (n && typeof n === "object") { nodes.push(n); (n.children || []).forEach(walk); } };
    walk(host.container);
    assert.ok(nodes.every((n) => !(n.htmlAssigned || []).some((html) => html.includes("<img"))), "no innerHTML carries the folder name");
    assert.ok(textOf(host.container).includes(evil), "the name is shown as text");
  } finally { globalThis.document = prior; }
});

test("B-SEC-3: a script dialog's origin renders as text", () => {
  const prior = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  try {
    const host = panelHost();
    new ScriptDialogPanel(host).render({ origin: "<b>x</b>", message: "m", dialogKind: "alert" });
    const header = host.container.children[0];
    assert.ok(!header.innerHTML.includes("<b>x</b>"), "origin is not inside the header HTML");
    assert.equal(header.spanChild.textContent, "<b>x</b>");
  } finally { globalThis.requestAnimationFrame = prior; }
});

test("B-SEC-4: saved passwords fill only into the origin they were saved for", () => {
  const rust = fs.readFileSync(path.resolve(appRoot, "../../shell/src/browser.rs"), "utf8");
  const start = rust.indexOf("let password_script = webkit6::UserScript::for_world(");
  const body = rust.slice(rust.indexOf('r#"', start) + 3, rust.indexOf('"#', start));
  class Input {
    constructor(type) { this.type = type; this._v = ""; this.autocomplete = ""; this.visible = true; }
    get value() { return this._v; }
    set value(v) { this._v = v; }
    getClientRects() { return this.visible ? [{}] : []; }
    checkVisibility() { return this.visible; }
    dispatchEvent() {}
    setAttribute() {}
  }
  const pw = new Input("password"), user = new Input("email");
  const origin = "https://bank.test", events = [], listeners = {};
  const form = { action: origin + "/login", querySelectorAll: query => query.includes('type="password"') ? [pw] : [user] };
  pw.form = user.form = form;
  const fakeWindow = { webkit: { messageHandlers: { password_manager: { postMessage: data => events.push(JSON.parse(data)) } } } };
  const fakeDocument = { readyState: "complete", querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (name, fn) => { listeners[name] = fn; } };
  fakeWindow.addEventListener = () => {};
  new Function("window", "document", "location", "MutationObserver", body)(
    fakeWindow, fakeDocument, { origin }, class { observe() {} });
  assert.equal(events.length, 0);
  const focus = () => listeners.focusin({ target: pw, isTrusted: true });
  pw.visible = false;
  focus();
  pw.visible = true;
  pw.autocomplete = "new-password";
  focus();
  assert.equal(events.length, 0);
  pw.autocomplete = "current-password";
  focus();
  const [{ documentId }] = events;
  for (const target of [pw, user]) {
    const key = { key: "ArrowDown", altKey: true, target, preventDefault() {} };
    const before = events.length;
    listeners.keydown(key);
    assert.equal(events.length, before);
    listeners.keydown({ ...key, isTrusted: true });
    assert.equal(events.at(-1).explicit, true);
    assert.equal(events.at(-1).documentId, documentId);
  }
  const fill = fakeWindow.__appmageFillCredentials;
  assert.equal(fill("me", "secret", "https://other.test", documentId), false);
  assert.equal(fill("me", "secret"), false);
  assert.equal(fill("me", "secret", origin, "stale"), false);
  assert.equal(pw.value, "");
  pw.visible = false;
  assert.equal(fill("me", "secret", origin, documentId), false);
  pw.visible = true;
  pw.value = "typed";
  assert.equal(fill("me", "secret", origin, documentId), false);
  assert.equal(pw.value, "typed");
  pw.value = "";
  form.action = "https://other.test/post";
  assert.equal(fill("me", "secret", origin, documentId), false);
  form.action = origin + "/login";
  assert.equal(fill("me", "secret", origin, documentId), true);
  assert.equal(pw.value, "secret");
  assert.equal(user.value, "me");
  assert.equal(fill("me", "again", origin, documentId), false);

});

test("isolated login scanner handles inserted forms and history without mutation spam", () => {
  const rust = fs.readFileSync(path.resolve(appRoot, "../../shell/src/browser.rs"), "utf8");
  const start = rust.indexOf("let password_script = webkit6::UserScript::for_world(");
  const body = rust.slice(rust.indexOf('r#"', start) + 3, rust.indexOf('"#', start));
  const events = [], listeners = {}, origin = "https://login.test";
  let fields = [], changed, frame;
  const win = { webkit: { messageHandlers: { password_manager: { postMessage: msg => events.push(JSON.parse(msg)) } } },
    addEventListener: (name, fn) => { listeners[name] = fn; } };
  const doc = { readyState: "complete", querySelectorAll: () => fields, addEventListener() {} };
  class Observer { constructor(fn) { changed = fn; } observe() {} }
  new Function("window", "document", "location", "MutationObserver", "requestAnimationFrame", body)(
    win, doc, { origin }, Observer, fn => { frame = fn; return 1; });
  const mutate = () => { changed(); frame(); };
  fields = [{ type: "password", getClientRects: () => [{}], checkVisibility: () => true,
    form: { action: origin, querySelectorAll: () => fields } }];
  assert.equal(typeof changed, "function");
  mutate();
  mutate();
  assert.equal(events.length, 1);
  const first = events[0].documentId;
  listeners.pageshow({ persisted: true });
  assert.equal(events.at(-1).type, "request_autofill");
  assert.equal(events[1].invalidated, true);
  const restored = events.at(-1).documentId;
  assert.notEqual(restored, first);
  fields = [];
  mutate();
  assert.equal(win.__appmageFillCredentials("person", "synthetic", origin, restored), false);
});

test("the New Tab page is recognised by its exact address, not by its name inside another one", async () => {
  const { isNewTabUrl } = await import("../src/client/BrowserTabLifecycle.js");
  for (const own of ["", undefined, "about:newtab", "about:blank", "http://localhost:7070/desktop?overlay=OsBrowserNewTab",
    "http://localhost:7070/desktop?overlay=OsBrowserNewTab&browserProfileId=x&incognito=true"]) assert.equal(isNewTabUrl(own), true, String(own));
  for (const other of ["https://example.test/?overlay=OsBrowserNewTab", "https://example.test/OsBrowserNewTab", "http://localhost:7070/settings?overlay=OsBrowserNewTab",
    "http://localhost:7070/desktop?overlay=x&overlay=OsBrowserNewTab", "http://127.0.0.1:7070/desktop?overlay=OsBrowserNewTab", "not an address"]) {
    assert.equal(isNewTabUrl(other), false, other);
  }
  for (const rel of ["src/client/components/OsBrowserApp.js", "src/client/components/OsBrowserOmnibox.js"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(appRoot, rel), "utf8"), /includes\("OsBrowserNewTab"\)/, `${rel} asks isNewTabUrl`);
  }
});
