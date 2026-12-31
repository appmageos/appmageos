import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";

function cursor(rows) {
  const walk = {}, keys = Object.keys(rows);
  const step = () => queueMicrotask(() => {
    const key = keys.shift();
    walk.result = key === undefined ? null : { value: rows[key], delete: () => { delete rows[key]; }, continue: step };
    walk.onsuccess();
  });
  step();
  return walk;
}

/** The parts of a browser database that are used; `stores`: null when there is none on this computer. */
function database(stores) {
  const log = [];
  const opened = { objectStoreNames: { contains: name => name in stores }, close: () => log.push("close"),
    transaction: () => ({ objectStore: name => ({ delete: key => { delete stores[name][key]; }, clear: () => { stores[name] = {}; }, openCursor: () => cursor(stores[name]) }) }) };
  return { log, open(name) {
    const request = { result: opened, transaction: { abort: () => log.push("abort") } };
    log.push(name);
    queueMicrotask(() => {
      if (stores) return request.onsuccess();
      request.onupgradeneeded();
      return request.onerror({ preventDefault() {} });
    });
    return request;
  } };
}

async function mount(t, stores) {
  const before = { window: globalThis.window, document: globalThis.document, indexedDB: globalThis.indexedDB, MutationObserver: globalThis.MutationObserver, ResizeObserver: globalThis.ResizeObserver };
  t.after(() => Object.assign(globalThis, before));
  const db = database(stores);
  const Observer = class { observe() {} disconnect() {} };
  Object.assign(globalThis, { window: {}, indexedDB: db, MutationObserver: Observer, ResizeObserver: Observer });
  const adapter = Object.create(WriterEngineAdapter.prototype);
  let desktop;
  Object.assign(adapter, { vendor: null, applyStyles() {}, loadStylesheet() {}, el: () => ({ append() {}, setAttribute() {} }), ribbonBar: { render: () => ({}) },
    loadVendor: async () => ({ React: { createRef: () => ({}) }, ReactDOM: { createRoot: () => { desktop = globalThis.window.__deskApp__?.isDesktop; return {}; } } }) });
  await adapter.mount({ replaceChildren() {} });
  t.after(() => adapter.destroy());
  await new Promise(resolve => { setImmediate(resolve); });
  return { desktop, log: db.log };
}

test("a document is never offered the unsaved copy of another one", async t => {
  const stores = { autosave: { current: { name: "Untitled" } }, "recent-files": { 1: "a whole document" }, other: { 1: "kept" } };
  const { desktop, log } = await mount(t, stores);
  assert.equal(desktop, true, "said before the editor is shown");
  assert.deepEqual(stores, { autosave: {}, "recent-files": {}, other: { 1: "kept" } });
  assert.deepEqual(log, ["casual-docs", "close"]);
});

test("no database is made where there is none", async t => {
  assert.deepEqual((await mount(t, null)).log, ["casual-docs", "abort"]);
});

test("the editor in use still obeys that: its copy and its offer both ask first", async () => {
  const code = await readFile(new URL("../src/client/vendor/entry-writer.js", import.meta.url), "utf8");
  const owner = text => [...code.slice(0, code.indexOf(text)).matchAll(/^(?:async )?function ([\w$]+)\(/gmu)].at(-1)[1].replace(/\$/gu, "\\$&");
  for (const [text, use, gate] of [
    ["[autosave] write failed", name => `[^\\n]{0,60}(?<![\\w$.])${name}\\(\\{`, "window.__deskApp__?.isDesktop || await "],
    ["\"autosave-banner\"", name => `[^\\n]{0,90}jsx\\(${name},`, "!window.__deskApp__?.isDesktop && "],
  ]) {
    const uses = [...code.matchAll(new RegExp(use(owner(text)), "gu"))].map(([found]) => found).filter(found => !found.includes("function "));
    assert.equal(uses.length, 1, text);
    assert.ok(uses[0].includes(gate), uses[0]);
  }
});

test("the versions of all documents that were filed together are removed, and so are old ones", async t => {
  const recent = { docId: "document-1", savedAt: Date.now() - 3_600_000 };
  const stores = { versions: { 1: { docId: "Untitled", savedAt: Date.now() }, 2: recent, 3: { docId: "document-2", savedAt: Date.now() - 90_000_000 }, 4: { docId: "document-3" } } };
  await mount(t, stores);
  assert.deepEqual(stores, { versions: { 2: recent } });
});

function shownEditor() {
  const adapter = Object.create(WriterEngineAdapter.prototype), shown = [];
  Object.assign(adapter, { t: text => text, documentVersion: 0, editorRef: { current: null }, shellApp: { markActiveTabDirty() {}, uiController: { register() {} } },
    vendor: { React: { createElement: (_type, props, child) => ({ props, child }) }, DocxEditor() {} }, reactRoot: { render: element => shown.push(element.child.props) } });
  return { adapter, shown };
}

test("every opened document has a name of its own, so its version history never shows another document", async () => {
  const one = shownEditor(), other = shownEditor();
  await one.adapter.createNew("One");
  one.adapter.openDocx(new Uint8Array(4));
  one.adapter.openText(new TextEncoder().encode("Two"));
  await other.adapter.createNew("Three");
  const names = [...one.shown, ...other.shown].map(props => props.documentName);
  assert.ok(names.every(name => name?.trim() && name !== "Untitled"));
  assert.equal(new Set(names).size, 4);
  one.adapter.renderEditor();
  assert.equal(one.shown.at(-1).documentName, names[2], "showing the same document again keeps its name");
  const code = await readFile(new URL("../src/client/vendor/entry-writer.js", import.meta.url), "utf8");
  assert.match(code, /\{ docId: \w+\?\.trim\(\) \|\| "Untitled", view: \w+, author: /u, "the editor in use still files versions under that name");
});

test("the editor's own AI stays off", async () => {
  const { adapter, shown } = shownEditor();
  await adapter.createNew("One");
  await adapter.createNew("Two");
  assert.equal(shown[0].docopsTransport?.requiresApiKey, true);
  assert.equal(shown[1].docopsTransport, shown[0].docopsTransport);
  assert.equal((await shown[0].docopsTransport.call({})).status, 401);
  const code = await readFile(new URL("../src/client/vendor/entry-writer.js", import.meta.url), "utf8");
  const name = code.match(/docopsTransport: ([\w$]+)/u)?.[1];
  assert.ok(name && code.includes(`(${name} ?? `) && code.slice(code.indexOf(`(${name} ?? `)).split("\n", 1)[0].includes(").requiresApiKey ? "), "the editor in use still asks this connection first");
});
