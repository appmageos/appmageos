// A PDF showed an empty white box in the preview: it was put in a frame that may not show one. Its pages are drawn now.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FilePreviewPanel } from "../src/client/components/FilePreviewPanel.js";
import { PdfPreview } from "../src/client/components/PdfPreview.js";

class Node {
  constructor(tag) { Object.assign(this, { tagName: tag, dataset: {}, style: {}, children: [], attributes: {}, clientWidth: 400 }); }
  setAttribute(name, value) { this.attributes[name] = value; }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener() {}
  getContext() { return {}; }
  get words() { return this.children.length ? this.children.map(child => child.words).join(" ") : this.textContent || ""; }
}
let saved, watchers;
beforeEach(() => {
  saved = { document: globalThis.document, IntersectionObserver: globalThis.IntersectionObserver };
  watchers = [];
  globalThis.document = { createElement: tag => new Node(tag), getElementById: () => null, head: new Node("head") };
  globalThis.IntersectionObserver = class { constructor(seen) { this.seen = seen; this.watched = []; watchers.push(this); } observe(node) { this.watched.push(node); } disconnect() { this.ended = true; } };
});
afterEach(() => Object.assign(globalThis, saved));

function engine({ pages = 3, error = null } = {}) {
  const seen = { asked: null, drawn: [], cancelled: [], ended: 0 };
  const page = number => ({ getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
    render: () => { seen.drawn.push(number); return { promise: Promise.resolve(), cancel: () => seen.cancelled.push(number) }; } });
  const loadEngine = async () => ({ getDocument: options => {
    seen.asked = options;
    return { promise: error ? Promise.reject(Object.assign(new Error("raw words of the engine"), { name: error })) : Promise.resolve({ numPages: pages, getPage: async number => page(number) }), destroy: async () => { seen.ended += 1; } };
  } });
  return { seen, loadEngine };
}
function preview(options) {
  const { seen, loadEngine } = engine(options), it = new PdfPreview({ loadEngine });
  it.t = (key, vars) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
  Object.defineProperty(it, "log", { value: { warn() {}, info() {} } });
  return { it, seen, host: new Node("div") };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

test("the pages lie below each other and only the visible ones are drawn", async () => {
  const { it, seen, host } = preview();
  await it.show(host, "/api/files/stream?path=x.pdf");
  const pages = it.root.children;
  assert.deepEqual(pages.map(page => page.attributes["aria-label"]), ["Page 1 of 3", "Page 2 of 3", "Page 3 of 3"]);
  assert.equal(seen.asked.disableAutoFetch, true, "a large file is not read whole");
  assert.equal(seen.asked.isEvalSupported, false);
  assert.deepEqual(seen.drawn, []);
  watchers[0].seen([{ target: pages[0], isIntersecting: true }]);
  await settled();
  assert.deepEqual([seen.drawn, pages[0].children[0].tagName, pages[1].children.length], [[1], "canvas", 0]);
  watchers[0].seen([{ target: pages[0], isIntersecting: false }]);
  assert.equal(pages[0].children.length, 0, "a page far away gives its memory back");
  it.destroy();
  it.destroy();
  assert.deepEqual([seen.ended, watchers[0].ended], [1, true]);
});

test("a locked or damaged PDF says so in plain words", async () => {
  for (const [error, words] of [["PasswordException", /password/u], ["InvalidPDFException", /damaged/u]]) {
    const { it, host } = preview({ error });
    await it.show(host, "x");
    assert.match(host.words, words);
    assert.doesNotMatch(host.words, /raw words/u);
    it.destroy();
  }
});

test("the preview draws a PDF itself, and leaves it when another file is chosen", async () => {
  const panel = Object.create(FilePreviewPanel.prototype), shown = [];
  Object.defineProperty(panel, "log", { value: { info() {}, warn() {}, error() {} } });
  const button = () => { const node = new Node("button"); node.classList = { contains: () => false, toggle() {} }; return node; };
  Object.assign(panel, { container: button(), app: { currentTab: { readOnly: false }, currentPath: "/home/u" }, t: key => key, rpc: async () => null, button, el: (tag, name = "", text = "") => Object.assign(new Node(tag), { className: name, textContent: text }),
    pdfPreview: () => ({ show: async (_host, url) => { shown.push(url); }, destroy: () => shown.push("left") }) });
  await panel.previewFile({ name: "Letter.PDF", path: "/home/u/Letter.PDF", size: 9, isDir: false });
  assert.deepEqual(shown, ["/api/files/stream?path=%2Fhome%2Fu%2FLetter.PDF"]);
  panel.clearPreview();
  assert.deepEqual(shown.at(-1), "left");
});

test("a PDF is sent with its own type, still in a sandbox", async () => {
  const service = await readFile(new URL("../../system-ui-server/src/server/services/FileManagerService.js", import.meta.url), "utf8");
  assert.match(service, /"\.pdf": "application\/pdf"/u);
  assert.match(service, /"Content-Security-Policy", "sandbox;/u);
});
