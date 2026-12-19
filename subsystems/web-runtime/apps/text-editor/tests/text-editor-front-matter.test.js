import test from "node:test";
import assert from "node:assert/strict";
import { createMarkdownCodec, splitFrontMatter } from "../src/client/MarkdownCodec.js";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";

// A Projects brief opened in Rich Text showed its YAML front matter as a bold paragraph (marked reads the opening `---` as a
// rule and the block before the closing `---` as a setext heading), and a rich save wrote that heading back in place of the
// YAML (s07a take, 2026-12-10). The rich editor shows the body only; a save writes the front matter back byte for byte.

const FRONT = "---\nschemaVersion: 1\nid: product-launch-brief\ntitle: Product launch brief\ncreated: 2026-12-10T16:54:00.498Z\ntags: []\nlinks: []\n---\n\n";
const BODY = "Run a beta.";

// like the real chain, the rich editor keeps no line structure of what it is given: text in, one paragraph out
class Turndown { addRule() { return this; } keep() { return this; } turndown(html) { return html.replace(/^<p>|<\/p>$/gu, ""); } }
const seen = [];
const marked = { parse: markdown => { seen.push(markdown); return `<p>${markdown.replace(/\s+/gu, " ").trim()}</p>`; } };

test("the rich editor is given the body only; the front matter never becomes body text", () => {
  const codec = createMarkdownCodec({ Turndown, marked });
  seen.length = 0;
  assert.equal(codec.toHtml(FRONT + BODY), "<p>Run a beta.</p>");
  assert.deepEqual(seen, [BODY]);
  assert.equal(codec.richCompatibility(FRONT + BODY).compatible, true);
  // variants: CRLF, `...` close, TOML, BOM, empty block; and text that only looks like it is left alone
  for (const front of ["---\r\na: 1\r\n---\r\n", "---\na: 1\n...\n", "+++\na = 1\n+++\n\n", "﻿---\na: 1\n---\n", "---\n---\n"])
    assert.deepEqual(splitFrontMatter(front + BODY), { frontMatter: front, body: BODY }, JSON.stringify(front));
  for (const plain of [BODY, "text\n---\nmore", "---\nno close", " ---\na: 1\n---\n", "----\na: 1\n----\n"])
    assert.deepEqual(splitFrontMatter(plain), { frontMatter: "", body: plain }, JSON.stringify(plain));
});

test("a rich save, live tracking and the merge form keep the front matter byte for byte", () => {
  const app = Object.create(OsTextEditorApp.prototype);
  app._markdownCodec = createMarkdownCodec({ Turndown, marked });
  app.log = { warn() {}, error() {}, debug() {} };
  app._ext = path => path.slice(path.lastIndexOf("."));
  const tab = { mode: "wysiwyg", path: "/home/u/Projects/launch/product-launch-brief.md", content: FRONT + BODY, originalContent: FRONT + BODY };
  // what the rich editor holds after mount, edited
  const edited = app.markdownCodec.toHtml(tab.content).replace("Run a beta.", "Run a short beta.");
  app.ttEditor = { getHTML: () => edited };
  app.markdownCodec.inspectFormattingRoundTrip = () => ({ preserved: true, differences: [] });
  const saved = app.serializeEditorState(tab, { strict: true });
  assert.ok(saved.startsWith(FRONT), "the save starts with the exact front matter");
  assert.equal(saved, FRONT + BODY.replace("Run a beta.", "Run a short beta."));
  // reopen and save again: unchanged
  tab.content = saved;
  app.ttEditor = { getHTML: () => app.markdownCodec.toHtml(saved) };
  assert.equal(app.serializeEditorState(tab, { strict: true }), saved);
  // live dirty tracking keeps it too
  Object.defineProperty(app, "currentTab", { configurable: true, value: tab });
  app.markActiveTabDirty = () => {}; app._scheduleAutoSave = () => {};
  app._onRichChanged(app.markdownCodec.toHtml(saved));
  assert.equal(tab.content, saved);
  // the three-way merge form does not count the front matter as an edit, nor drop it
  assert.equal(app._mergeForm(tab)(saved), saved);
});
