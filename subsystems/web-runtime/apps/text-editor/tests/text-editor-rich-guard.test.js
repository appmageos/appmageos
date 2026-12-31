import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";
import { createMarkdownCodec, RICH_UNREPRESENTABLE, CODEC_LIMITS } from "../src/client/MarkdownCodec.js";

// The REAL vendored marked parses the Markdown (it runs without a DOM); Turndown is not involved in the check, so a
// recording stand-in is enough. What is exercised: the codec's compatibility check, the real OsTextEditorApp._mountEditor guard
// (initial open falls back to code mode) and the real setEditorMode refusal.
const vendor = fileURLToPath(new URL("../../system-ui-server/src/client/vendor/marked.js", import.meta.url));
const context = { }; context.window = context; context.globalThis = context; context.self = context; vm.createContext(context);
vm.runInContext(fs.readFileSync(vendor, "utf8"), context);
const marked = context.marked?.parse ? context.marked : context.marked?.marked;
class Turndown { addRule() { return this; } keep() { return this; } turndown(html) { return html; } }
const codec = createMarkdownCodec({ Turndown, marked });

const SECRET = "SECRET-CELL-TEXT";
const CASES = {
  image: { markdown: "text\n\n![alt](https://example.test/p.png \"t\")\n", blockers: ["img"] },
  table: { markdown: `| a | b |\n| --- | --- |\n| ${SECRET} | 2 |\n`, blockers: ["table", "tbody", "td", "th", "thead", "tr"] },
  taskList: { markdown: "- [ ] todo\n- [x] done\n", blockers: ["input"] }
};
const REPRESENTABLE = {
  link: "see [the docs](https://example.test/d \"Docs\") and <https://auto.example.test/x>\n",
  formatting: "# T\n\n**b** _i_ ~~s~~ `c`\n\n- one\n- two\n\n> quote\n\n---\n\n```js\nconst x = 1;\n```\n",
  rawHtmlWrapper: "<div>hello <span>there</span></div>\n",
  imageTextInsideCode: "```html\n<img src=\"x\">\n<table><tr><td>1</td></tr></table>\n```\n",
  inlineCodeTags: "write `<img>` or `<table>` in a code span\n"
};

test("the compatibility check names tag kinds for images, tables and task lists, never text", () => {
  for (const [label, item] of Object.entries(CASES)) {
    const result = codec.richCompatibility(item.markdown);
    assert.equal(result.compatible, false, label);
    assert.equal(result.reason, "unrepresentable", label);
    assert.deepEqual(result.blockers, item.blockers, label);
    assert.ok(!JSON.stringify(result).includes(SECRET), `${label}: no document text`);
  }
});

test("links, formatting, raw layout html and tags that only appear inside code are representable", () => {
  for (const [label, markdown] of Object.entries(REPRESENTABLE)) {
    const result = codec.richCompatibility(markdown);
    assert.equal(result.compatible, true, `${label}: ${JSON.stringify(result)}`);
  }
});

test("the check fails closed past a bound or on a parser failure", () => {
  assert.deepEqual(codec.richCompatibility("x".repeat(CODEC_LIMITS.maxChars + 1)), { compatible: false, blockers: [], reason: "too-large" });
  const broken = createMarkdownCodec({ Turndown, marked: { parse() { throw new Error("boom"); } } });
  assert.deepEqual(broken.richCompatibility("# x"), { compatible: false, blockers: [], reason: "unverifiable" });
  assert.ok(Object.isFrozen(RICH_UNREPRESENTABLE));
});

function harness(tab) {
  const calls = [];
  const element = () => ({ setAttribute() {}, dataset: {}, textContent: "", hidden: false, parentElement: null });
  const app = Object.create(OsTextEditorApp.prototype);
  const notices = [];
  Object.assign(app, {
    _markdownCodec: codec, destroyed: false, documentTabs: [tab], activeTabId: tab.id, cmEditor: null, ttEditor: null, log: { warn() {}, error() {} }, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, key) => values[key] ?? all),
    cmWrapper: { setAttribute() {}, parentElement: { insertBefore() {}, parentElement: { insertBefore() {} } } }, ttWrapper: element(), btnModeWysiwyg: element(), btnModeCode: element(), statusMode: element(),
    searchPanel: { dataset: { open: "false" } }, domain: { notify() {} }, el: () => element(),
    _destroyEditors() {}, _mountCodeMirror() { calls.push("code"); }, _mountTipTap() { calls.push("rich"); }, updateCursorPos() {}, scheduleSaveTabsState() {},
    // like the real flush: the stored content becomes the live source buffer
    flushActiveEditorToTab() { calls.push("flush"); if (this.cmEditor) tab.content = this.cmEditor.state.doc.toString(); }
  });
  Object.defineProperty(app, "currentTab", { configurable: true, get: () => app.documentTabs[0] });
  const shown = app._showRichNotice.bind(app);
  app._showRichNotice = check => { notices.push(app.richRefusalMessage(check)); shown(check); };
  return { app, calls, notices };
}
const richTab = (markdown, path = "/h/n.md") => ({ id: "t1", path, title: "n.md", content: markdown, originalContent: markdown, mode: "wysiwyg", dirty: false });

test("initial open of Markdown with an image, table or task list falls back to source-code mode with a notice and untouched content", () => {
  for (const [label, item] of Object.entries(CASES)) {
    const tab = richTab(item.markdown);
    const { app, calls, notices } = harness(tab);
    app._mountEditor(tab);
    assert.deepEqual(calls, ["code"], `${label}: only the source editor mounted`);
    assert.equal(tab.mode, "code", label);
    assert.equal(tab.content, item.markdown, `${label}: the content is untouched`);
    assert.equal(tab.originalContent, item.markdown, label);
    assert.equal(notices.length, 1, label);
    assert.ok(/source-code mode/u.test(notices[0]) && !notices[0].includes(SECRET), `${label}: fixed wording, no text: ${notices[0]}`);
  }
});

test("representable Markdown and non-Markdown rich files still mount the rich editor", () => {
  for (const [label, markdown] of Object.entries(REPRESENTABLE)) {
    const tab = richTab(markdown);
    const { app, calls, notices } = harness(tab);
    app._mountEditor(tab);
    assert.deepEqual(calls, ["rich"], label);
    assert.equal(tab.mode, "wysiwyg", label);
    assert.deepEqual(notices, [], label);
  }
});

test("HTML files, complete pages and simple fragments alike, open as source code with the notice and exact bytes", () => {
  const page = "<!doctype html>\n<html><head><title>T</title><style>.x{color:red}</style></head><body><div class=\"x\"><p>hi</p><img src=\"a.png\"><table><tr><td>1</td></tr></table></div></body></html>\n";
  const fragment = "<p>see <a href=\"https://example.test/\" title=\"T\">a link</a></p>\n";
  for (const [label, source, path] of [["page", page, "/h/page.html"], ["fragment", fragment, "/h/frag.html"], ["htm", fragment, "/h/old.htm"]]) {
    const tab = richTab(source, path);
    const { app, calls, notices } = harness(tab);
    app._mountEditor(tab);
    assert.deepEqual(calls, ["code"], label);
    assert.equal(tab.mode, "code", label);
    assert.equal(tab.content, source, `${label}: content untouched`);
    assert.equal(notices.length, 1, label);
    assert.ok(/HTML files/u.test(notices[0]) && /source-code mode/u.test(notices[0]), notices[0]);
    // the explicit switch is refused typed, with the notice, and nothing is flushed or mounted
    const { app: switcher, calls: switchCalls, notices: switchNotices } = harness({ ...richTab(source, path), mode: "code" });
    assert.throws(() => switcher.setEditorMode("wysiwyg"), error => error.code === "RICH_WOULD_LOSE_CONTENT" && /HTML files/u.test(error.message), label);
    assert.deepEqual(switchCalls, [], label);
    assert.equal(switchNotices.length, 1, label);
  }
  // Markdown with a link is unchanged by this task
  const linked = richTab("see [docs](https://example.test/ \"T\")\n");
  const { app, calls } = harness(linked);
  app._mountEditor(linked);
  assert.deepEqual(calls, ["rich"]);
});

test("an explicit switch to rich mode is refused typed before anything is flushed or remounted, and allowed once the blocker is gone", () => {
  const tab = { ...richTab(CASES.table.markdown), mode: "code" };
  const { app, calls, notices } = harness(tab);
  assert.throws(() => app.setEditorMode("wysiwyg"), error => error.code === "RICH_WOULD_LOSE_CONTENT" && !error.message.includes(SECRET) && /table/u.test(error.message));
  assert.equal(notices.length, 1, "the refusal also shows the inline notice");
  assert.equal(tab.mode, "code");
  assert.deepEqual(calls, [], "no flush and no mount happened");
  // the live source buffer is what is checked: the user removes the table in code mode
  app.cmEditor = { state: { doc: { toString: () => "now only text\n" } } };
  app.setEditorMode("wysiwyg");
  assert.equal(tab.mode, "wysiwyg");
  assert.deepEqual(calls, ["flush", "rich"]);
});

test("content that became unrepresentable while the tab was already in code mode is refused with the inline notice, then allowed once removed", () => {
  const safe = "# fine\n\njust text\n";
  const tab = { ...richTab(safe), mode: "code" };
  const { app, calls, notices } = harness(tab);
  // the user typed an image and a table into the source buffer (the stored content is still the safe text)
  app.cmEditor = { state: { doc: { toString: () => `${safe}\n![x](https://example.test/p.png)\n\n| a |\n| - |\n| ${SECRET} |\n` } } };
  assert.throws(() => app.setEditorMode("wysiwyg"), error => error.code === "RICH_WOULD_LOSE_CONTENT" && /image/u.test(error.message) && /table/u.test(error.message) && !error.message.includes(SECRET));
  assert.equal(notices.length, 1);
  assert.ok(app.richNotice && app.richNotice.hidden === false, "the notice element is visible");
  assert.equal(tab.mode, "code");
  assert.deepEqual(calls, []);
  // removing them allows the switch again and the mount hides the notice
  app.cmEditor = { state: { doc: { toString: () => safe } } };
  app.setEditorMode("wysiwyg");
  assert.equal(tab.mode, "wysiwyg");
  assert.equal(app.richNotice.hidden, true, "the notice is hidden once the document is representable");
});

test("switching a clean rich Markdown tab to source keeps the file's own text, not the codec's form", () => {
  const file = "# Plan\n\n## Summary\n\nText.\n";
  const codecForm = "Plan\n====\n\nSummary\n-------\n\nText.";
  const tab = richTab(file);
  const { app, calls } = harness(tab);
  app.flushActiveEditorToTab = () => { calls.push("flush"); tab.content = codecForm; };   // what the rich editor serializes
  app.setEditorMode("code");
  assert.equal(tab.mode, "code");
  assert.equal(tab.content, file, "the source shows the file as it is on disk");
  assert.deepEqual(calls, ["code"], "nothing re-serialized; only the source editor mounted");
  // with unsaved rich edits the buffer is the truth: it is flushed as before
  const edited = richTab(file);
  edited.dirty = true;
  const { app: app2, calls: calls2 } = harness(edited);
  app2.flushActiveEditorToTab = () => { calls2.push("flush"); edited.content = codecForm; };
  app2.setEditorMode("code");
  assert.equal(edited.content, codecForm);
  assert.deepEqual(calls2, ["flush", "code"]);
});

// 2026-12-10 showcase: launch-brief.md (a table) opened in source mode with the notice as a flex item of the editor row: a
// full-height column holding one line of text took the left two thirds and the source was squeezed to the right. The notice is
// a bar above the editor area, never beside the editor.
test("the rich-text notice is a bar above the editor area, not a column beside the source", () => {
  const inserted = [];
  const node = (name) => ({ name, insertBefore(child, ref) { inserted.push({ into: name, before: ref?.name }); child.parentElement = this; } });
  const workspace = node("workspace");
  const area = { ...node("editor-area"), parentElement: workspace };
  const app = Object.create(OsTextEditorApp.prototype);
  Object.assign(app, { cmWrapper: { name: "cm-wrapper", parentElement: area }, el: () => ({ setAttribute() {}, hidden: true, textContent: "" }), t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, key) => values[key] ?? all) });
  app._showRichNotice(codec.richCompatibility(CASES.table.markdown));
  assert.deepEqual(inserted, [{ into: "workspace", before: "editor-area" }]);
  assert.equal(app.richNotice.hidden, false);
  app._showRichNotice(codec.richCompatibility(CASES.table.markdown));
  assert.equal(inserted.length, 1, "inserted once");
});

// a1 on a test VM 2026-12-11: a tab that fell back to source for a table was saved as source and restored that way after the table was gone
test("a fallback to source is saved as rich, so the tab is checked again when restored; a person's choice is saved as chosen", async () => {
  const { OsAppShellBase } = await import("../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js");
  const saved = (tabs) => {
    const store = {};
    globalThis.localStorage = { setItem: (k, v) => { store[k] = v; }, getItem: (k) => store[k] ?? null };
    OsAppShellBase.prototype.persistTabsState.call({ config: { localStorageKey: "k" }, documentTabs: tabs, activeTabId: tabs[0].id, log: { warn() {} } });
    return JSON.parse(store.k).tabs.map((t) => t.mode);
  };
  const tab = richTab(CASES.table.markdown);
  const { app } = harness(tab);
  app._mountEditor(tab);
  assert.equal(tab.mode, "code");
  assert.deepEqual(saved([tab]), ["wysiwyg"]);
  const fixed = { ...tab, content: "# Notes\n\n- one\n", originalContent: "# Notes\n\n- one\n", mode: "wysiwyg" };
  harness(fixed).app._mountEditor(fixed);
  assert.equal(fixed.mode, "wysiwyg");
  const chosen = richTab("# Notes\n");
  const h = harness(chosen);
  h.app._mountEditor(chosen);
  h.app.setEditorMode("code");
  assert.deepEqual(saved([chosen]), ["code"]);
});

test("the notice about rich text is in the person's language", () => {
  const say = (check) => OsTextEditorApp.prototype.richRefusalMessage.call({ t: (text, values = {}) => `<${text.replace("{kinds}", values.kinds)}>` }, check);
  assert.match(say({ blockers: ["td", "table", "img"] }), /^<.*\(<table>, <image>\).*>$/u);
  assert.match(say({ reason: "html-source-only" }), /^<.*HTML.*>$/u);
  assert.match(say({ reason: "too-large", blockers: [] }), /^<.*could not be checked.*>$/u);
});
