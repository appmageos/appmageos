// The build's two checks on what reaches a page as markup, and the pages' content policy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { findSinks } from "../../../../../scripts/check-client-html-sinks.mjs";
import { inlineScripts, pagePolicy } from "../../../../../scripts/check-page-policy.mjs";

let count = 0;
const problems = (code) => { const at = `/apps/sample/src/client/Sample${count += 1}.js`; return findSinks([at], new Map([[at, code]])); };

test("a value that reaches the page unescaped is reported, however it gets there", () => {
  for (const code of [
    "export function draw(el, item) { el.innerHTML = `<b>${item.name}</b>`; }",
    "export function draw(el, item) { const row = `<b>${item.name}</b>`; el.innerHTML = row; }",
    "function row(item) { return '<b>' + item.name + '</b>'; } export function draw(el, items) { el.innerHTML = items.map((i) => row(i)).join(''); }",
    "export function draw(el, item) { el.insertAdjacentHTML('beforeend', item.html); }",
    "export function draw(frame, item) { frame.srcdoc = item.html; }",
    "export class A { draw(item) { return this.button('x', item.name); } }",
    "export function draw(el) { el.innerHTML = `<img src='/x' onerror='go()'>`; }",
    "export function draw(el, text) { el.innerHTML = window.marked.parse(text); }",
    "const escapeHtml = (v) => String(v).replace(/&/g, '&amp;'); export function draw(el, v) { el.innerHTML = escapeHtml(v); }",
    "export function load(audio, code) { return audio.audioWorklet.addModule(URL.createObjectURL(new Blob([code]))); }",
    "export function draw(el, item) { el['innerHTML'] = item.html; }",
    "export function draw(el, item) { el.setHTMLUnsafe(item.html); }",
    "export function draw(range, item) { return range.createContextualFragment(item.html); }",
    "export function draw(el, item) { Object.assign(el, { className: 'x', innerHTML: item.html }); }",
    "const esc = (v) => String(v); export function draw(el, v) { el.innerHTML = esc(v); }",
  ]) assert.ok(problems(code).length > 0, code);
});

test("escaped values, fixed text, numbers and a stated reason pass", () => {
  for (const code of [
    "import { escapeHtml } from '@appmage/app-sdk'; export function draw(el, item) { el.innerHTML = `<b>${escapeHtml(item.name)}</b><i>${item.list.length}</i>`; }",
    "import { renderUntrusted } from '@appmage/app-sdk'; export function draw(el, text) { el.innerHTML = renderUntrusted(text); }",
    "export function draw(el, on) { el.innerHTML = on ? '<b>on</b>' : ''; }",
    "export function draw(el, item) { el.textContent = item.name; }",
    "const FILE = '/core/w.js'; export function load(audio) { return audio.audioWorklet.addModule(FILE); }",
    "export function draw(el, item) {\n  // html-ok: built by our own editor\n  el.innerHTML = item.html;\n}",
  ]) assert.deepEqual(problems(code), [], code);
});

test("the page's policy is the one its scripts need, and refuses every other inline script", async () => {
  const html = await readFile(new URL("../src/client/index.html", import.meta.url), "utf8");
  const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/u.exec(html)?.[1];
  assert.equal(policy, pagePolicy(html), "run node scripts/check-page-policy.mjs --write");
  assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<script"), "it comes before the first script");
  const scripts = policy.split("; ").find((part) => part.startsWith("script-src "));
  assert.doesNotMatch(scripts, /unsafe-inline|\*|https?:|data:|blob:/u);
  assert.equal((scripts.match(/'sha256-/gu) || []).length, inlineScripts(html).length);
  assert.match(policy, /script-src-attr 'none'/u);
  assert.match(policy, /frame-src 'self'(?:;|$)/u, "frames only from this computer's own server");
  assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/gu, "").replace(/<script[\s\S]*?<\/script>/gu, ""), /<[a-z][^>]*\son[a-z]+=/iu, "no handler attribute in the page itself");
});
