import test from "node:test";
import assert from "node:assert/strict";
import { PdfEngineAdapter } from "../src/client/components/pdf/PdfEngineAdapter.js";
import { OsOfficeApp } from "../src/client/components/OsOfficeApp.js";
import { PdfPresentation } from "../src/client/components/pdf/PdfPresentation.js";

function element() {
  const classes = new Set();
  return Object.assign(new EventTarget(), { style: {}, clientWidth: 1600, clientHeight: 900, removed: false, children: [],
    classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    setAttribute() {}, focus() {}, append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; }, remove() { this.removed = true; },
    getContext: () => ({}) });
}

function pdf(t, { pages = 3, visible = true } = {}) {
  const old = { document: globalThis.document, window: globalThis.window };
  globalThis.document = Object.assign(new EventTarget(), { body: element(), createElement: element, fullscreenElement: null });
  globalThis.window = new EventTarget();
  t.after(() => Object.assign(globalThis, old));
  const adapter = Object.create(PdfEngineAdapter.prototype);
  Object.assign(adapter, { currentPage: 1, rotation: 0, container: { getClientRects: () => visible ? [{}] : [] },
    pdfDoc: { numPages: pages, getPage: async () => ({ rotate: 0, getViewport: ({ scale }) => ({ width: 800 * scale, height: 600 * scale }), render: () => ({ promise: Promise.resolve() }) }) },
    goToPage(page) { this.currentPage = Math.max(1, Math.min(pages, page)); } });
  const show = adapter.presentation = Object.create(PdfPresentation.prototype);
  Object.assign(show, { adapter, root: null, page: 1, black: false, _paint: 0, applyStyles() {}, el: () => element(), t: text => text });
  Object.defineProperty(show, "log", { value: { info() {}, warn(message, details) { throw new Error(`${message} ${details?.error}`); } } });
  const press = async (key, more = {}) => {
    let prevented = false;
    adapter.handleKey({ key, target: { closest: () => null }, preventDefault() { prevented = true; }, ...more });
    await new Promise(resolve => setTimeout(resolve, 5));
    return prevented;
  };
  return { adapter, show, press };
}

test("the page keys of a presenter turn the pages of an open PDF, wherever the focus is", async t => {
  const { adapter, press } = pdf(t);
  assert.equal(await press("PageDown"), true);
  assert.equal(adapter.currentPage, 2);
  assert.equal(await press("PageUp"), true);
  assert.equal(adapter.currentPage, 1);
  assert.equal(await press("PageDown", { target: { closest: () => ({}) } }), false, "typing in the search box is not page turning");
  assert.equal(await press("ArrowDown"), false, "scrolling stays scrolling");
  assert.equal(adapter.currentPage, 1);
});

test("a PDF in a tab that is not on screen leaves the keys alone", async t => {
  const { adapter, press } = pdf(t, { visible: false });
  assert.equal(await press("PageDown"), false);
  assert.equal(await press("F5"), false);
  assert.equal(adapter.currentPage, 1);
});

test("F5 presents, the presenter's keys turn, hide and end, and the PDF stays on the last page shown", async t => {
  const { adapter, show, press } = pdf(t);
  await press("PageDown");
  assert.equal(await press("F5"), true);
  assert.deepEqual(show.state(), { presenting: true, page: 2, pages: 3, black: false, wholeScreen: false });
  await press("PageDown"); await press("PageDown");
  assert.equal(show.state().page, 3, "it stops at the last page");
  await press(".");
  assert.equal(show.state().black, true);
  await press("PageUp");
  assert.deepEqual(show.state(), { presenting: true, page: 2, pages: 3, black: false, wholeScreen: false });
  const root = show.root;
  await press("Escape");
  assert.equal(root.removed, true);
  assert.deepEqual(show.state(), { presenting: false, page: 2, pages: 3, black: false, wholeScreen: false });
  assert.equal(await press("Escape"), false, "Escape is nobody's when nothing is presented");
});

test("leaving the whole screen by the engine's own Escape ends the presentation", async t => {
  const { show } = pdf(t);
  await show.start();
  document.fullscreenElement = show.root; document.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(show.on, true);
  assert.equal(show.state().wholeScreen, true);
  document.fullscreenElement = null; document.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(show.on, false);
});

test("a page asked for later wins over a slower one before it", async t => {
  const { adapter, show } = pdf(t);
  const waiting = [];
  await show.start();
  const getPage = adapter.pdfDoc.getPage;
  adapter.pdfDoc.getPage = async number => { if (number === 2) await new Promise(resolve => waiting.push(resolve)); return { ...await getPage(number), getViewport: ({ scale }) => ({ width: number * 100 * scale, height: 100 * scale }) }; };
  const slow = show.act("next"), fast = show.act("next");
  await fast;
  const drawn = show.root.children[0];
  waiting.forEach(resolve => resolve());
  await slow;
  assert.equal(show.root.children[0], drawn);
  assert.equal(show.state().page, 3);
});

test("a mark that is not saved yet is on the presented page", async t => {
  const { adapter, press } = pdf(t), painted = [];
  adapter.vendor = { pdfjsLib: { AnnotationMode: { ENABLE_STORAGE: 3 } } };
  const getPage = adapter.pdfDoc.getPage;
  adapter.pdfDoc.getPage = async number => ({ ...await getPage(number), render: options => { painted.push(options.annotationMode); return { promise: Promise.resolve() }; } });
  await press("F5");
  assert.ok(painted.length && painted.every(mode => mode === 3), String(painted));
});

test("the presentation ends when another document comes to the front", async t => {
  const { adapter, show } = pdf(t);
  await show.start();
  const app = Object.create(OsOfficeApp.prototype);
  app.tabAdapters = new Map([["pdf", adapter]]);
  await app._mountEditor({ id: "other" }).catch(() => {});
  assert.equal(show.on, false);
});

test("Page Down goes to the end of a page taller than the window before it turns", async t => {
  const { adapter, press } = pdf(t);
  let top = 0;   // a window of 600 over a page of 1000
  adapter.canvasWrapper = { getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }), scrollBy: ({ top: by }) => { top += by; },
    querySelector: () => ({ getBoundingClientRect: () => ({ top: -top, bottom: 1000 - top }) }) };
  await press("PageDown");
  assert.deepEqual([top, adapter.currentPage], [400, 1]);
  await press("PageDown");
  assert.equal(adapter.currentPage, 2);
  await press("PageUp");
  assert.deepEqual([top, adapter.currentPage], [0, 2]);
  await press("PageUp");
  assert.equal(adapter.currentPage, 1);
});
