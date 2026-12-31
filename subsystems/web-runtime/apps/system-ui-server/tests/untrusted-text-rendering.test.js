// app-spec.md §11.3.2: text from outside becomes markup only through the client core.
import test from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, loadUntrustedRenderer, remoteImageHtml, renderUntrusted, safeLink } from "../src/client/core/Security.js";
import { imageFailed, loadRemoteImage } from "../src/client/core/RemoteImages.js";
import { activeMarkup, HOSTILE, withRenderer } from "./helpers/untrusted-text.js";

test("markdown: nothing in it loads, runs or submits; a picture from outside is a button naming its site", () => withRenderer(() => {
  const html = renderUntrusted(HOSTILE);
  assert.deepEqual(activeMarkup(html), []);
  assert.match(html, /<button type="button" class="os-remote-image" data-remote-image="https:\/\/collect\.example\/p\.png\?d=secret"[^>]*>pixel · Load image from collect\.example<\/button>/u);
  assert.match(html, /&lt;script&gt;run\(\)&lt;\/script&gt;/u, "tags are shown as the text they are");
}));

test("markdown keeps its formatting: links, code, tables, lists and small inline tags", () => withRenderer(() => {
  const html = renderUntrusted("**b** <kbd>K</kbd> [site](https://ok.example/a?b=1&c=2)\n\n```js\na < b\n```\n\n| a |\n|---|\n| 1 |\n\n- [x] done");
  for (const part of ["<strong>b</strong>", "<kbd>K</kbd>", 'href="https://ok.example/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer"', "a &lt; b", "<table>", "☑ "]) assert.ok(html.includes(part), part);
  assert.doesNotMatch(renderUntrusted("![x](https://a.example/x.png)", { pictures: false }), /remote-image|<img/u);
  assert.match(renderUntrusted("![x](data:image/png;base64,AAAA)"), /<img src="data:image\/png;base64,AAAA"/u, "a picture that came with the text is shown");
}));

test("outside HTML keeps no class of ours, only the language of a code block", async () => {
  // The sanitiser's own hook, driven by hand: it needs a DOM to run.
  const left = (format, value) => withRenderer(() => {
    let hook = null, data = null, removed = 0;
    window.DOMPurify = { addHook: (_name, fn) => { hook = fn; }, removeHook: (_name, fn) => { removed += fn === hook; },
      sanitize: (html) => { data = { attrName: "class", attrValue: value, keepAttr: true }; hook(null, data); return html; } };
    renderUntrusted("x", { format });
    assert.equal(removed, 1, "the hook is gone afterwards");
    return data.keepAttr ? data.attrValue : null;
  });
  assert.equal(await left("html", "btn btn-primary language-js"), "language-js");
  assert.equal(await left("html", "os-remote-image modal"), null);
  assert.equal(await left("markdown", "os-remote-image"), "os-remote-image");
});

test("without the parser or the sanitiser the text is shown as text", () => {
  const before = globalThis.window;
  try {
    globalThis.window = {};
    assert.deepEqual(activeMarkup(renderUntrusted(HOSTILE)), []);
    assert.doesNotMatch(renderUntrusted("<b>x</b>", { format: "html" }), /<b>/u);
  } finally { globalThis.window = before; }
});

test("markdown keeps its formatting when the editor's script puts its own smaller parser on the page, before or after ours", () => withRenderer(async () => {
  const ours = window.marked, added = [];
  const page = { createElement: () => ({}), head: { appendChild(script) { added.push(script.src); if (script.src === "/vendor/marked.js") window.marked = ours; script.onload(); } } };
  window.marked = Object.assign(() => "", { parse() {}, use() {} });
  await loadUntrustedRenderer(page);
  assert.deepEqual(added, ["/vendor/marked.js"]);
  assert.match(renderUntrusted("**b**"), /<strong>b<\/strong>/u);
  window.marked = Object.assign(() => "", { parse() {}, use() {} });
  assert.match(renderUntrusted("**b**"), /<strong>b<\/strong>/u);
  await loadUntrustedRenderer(page);
  assert.equal(added.length, 1, "ours is not loaded twice");
}));

test("links open only web, mail and phone addresses; escaping covers both quotes", () => {
  assert.equal(safeLink("https://a.example/x"), "https://a.example/x");
  for (const bad of ["javascript:x", " java\tscript:x", "data:text/html,x", "file:///etc/x", "blob:x", "/rpc"]) assert.equal(safeLink(bad), "", bad);
  assert.equal(escapeHtml(`"'<&>`), "&quot;&#39;&lt;&amp;&gt;");
  assert.equal(remoteImageHtml("file:///x.png", { alt: "<b>" }), "&lt;b&gt;");
});

function clicked(isTrusted, address = "https://a.example/x.png") {
  const made = [];
  const button = { attrs: { "data-remote-image": address, "data-alt": "Cat" }, getAttribute(n) { return this.attrs[n] ?? null; }, closest() { return this; }, ownerDocument: { createElement: () => ({}) }, replaceWith: (image) => made.push(image) };
  const done = loadRemoteImage({ isTrusted, target: button, composedPath: () => [button], preventDefault() {}, stopPropagation() {} });
  return { done, made };
}

test("only a person's own click loads a picture from outside", () => {
  assert.deepEqual(clicked(false), { done: false, made: [] });
  assert.equal(clicked(true, "javascript:x").done, false);
  const { made } = clicked(true);
  assert.deepEqual({ src: made[0].src, alt: made[0].alt, policy: made[0].referrerPolicy }, { src: "https://a.example/x.png", alt: "Cat", policy: "no-referrer" });
});

test("a picture that fails to load falls back once, as its markup says", () => {
  const image = (what) => ({ tagName: "IMG", style: {}, attrs: { "data-img-fallback": what }, getAttribute(n) { return this.attrs[n] ?? null; }, removeAttribute(n) { delete this.attrs[n]; }, remove() { this.removed = true; }, nextElementSibling: { style: { display: "none" } } });
  const next = image("next"); imageFailed({ target: next });
  assert.equal(next.style.display, "none"); assert.equal(next.nextElementSibling.style.display, "flex");
  const gone = image("remove"); imageFailed({ target: gone }); assert.equal(gone.removed, true);
  const icon = image("icon"); imageFailed({ target: icon }); icon.src = "kept"; imageFailed({ target: icon }); assert.equal(icon.src, "kept");
});
