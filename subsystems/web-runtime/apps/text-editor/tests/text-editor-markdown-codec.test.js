import test from "node:test";
import assert from "node:assert/strict";
import { createMarkdownCodec, formattingRuns, CODEC_LIMITS } from "../src/client/MarkdownCodec.js";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";

// The host has no DOM, so the REAL Turndown and marked behaviour (strike and underline surviving a save, a reopen and a
// second save) is proven by the installed live phase. What runs here: the codec wiring through injected fakes (rule
// registrations, one shared instance for all three call sites) and the formatting-run diagnostic on plain HTML, which needs no DOM.

class FakeTurndown {
  static conversions = 0;
  constructor() { this.rules = []; this.kept = []; FakeTurndown.last = this; }
  addRule(name, rule) { this.rules.push({ name, ...rule }); return this; }
  keep(filter) { this.kept.push(filter); return this; }
  turndown(html) { FakeTurndown.conversions += 1; return `MD(${html})`; }
}
const fakeMarked = { parse: markdown => `HTML(${markdown})` };

test("the codec registers GFM strike-through for del, s and strike and keeps u as inline HTML; defaults otherwise", () => {
  const codec = createMarkdownCodec({ Turndown: FakeTurndown, marked: fakeMarked });
  const instance = FakeTurndown.last;
  assert.equal(instance.rules.length, 1);
  assert.equal(instance.rules[0].name, "strikethrough");
  assert.deepEqual(instance.rules[0].filter, ["del", "s", "strike"]);
  assert.equal(instance.rules[0].replacement("text"), "~~text~~");
  assert.deepEqual(instance.kept, [["u"]]);
  assert.equal(codec.toMarkdown("<p>x</p>"), "MD(<p>x</p>)");
  assert.equal(codec.toHtml("x"), "HTML(x)");
  assert.throws(() => createMarkdownCodec({ Turndown: null, marked: fakeMarked }), error => error.code === "CODEC_UNAVAILABLE");
  assert.throws(() => createMarkdownCodec({ Turndown: FakeTurndown, marked: {} }), error => error.code === "CODEC_UNAVAILABLE");
});

test("formatting runs record marks and block kind per text, ignore paragraph layout and report unmodelled tags", () => {
  const { runs, unverifiedTags } = formattingRuns('<h2>Title</h2><p>plain <strong>bold <em>both</em></strong> <u>u</u> <s>s</s> <code>c</code></p><ul><li><p>item</p></li></ul><blockquote><p>q</p></blockquote><pre><code>x = 1</code></pre><p><a href="u">link</a></p><hr>');
  assert.deepEqual(runs.map(run => [run.text.trim(), run.marks.join("+"), run.block]), [
    ["Title", "", "h2"], ["plain", "", ""], ["bold", "bold", ""], ["both", "bold+italic", ""], ["u", "underline", ""], ["s", "strike", ""], ["c", "code", ""],
    ["item", "", "ul"], ["q", "", "blockquote"], ["x = 1", "", "pre"], ["link", "", ""], ["", "", "hr"]
  ]);
  assert.deepEqual(unverifiedTags, ["a"]);
  // entities decode, whitespace collapses, comments are ignored
  assert.equal(formattingRuns("<p>a &amp; b\n   c<!-- note --></p>").runs[0].text, "a & b c");
});

function codecWith(htmlAfter) {
  return createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => htmlAfter } });
}

test("the diagnostic fails on a lost, swapped or moved mark and a changed block kind, and passes an equal placement", () => {
  const original = "<p><s>plain</s> line <u>under</u></p>";
  assert.equal(codecWith("<p><del>plain</del> line <u>under</u></p>").inspectFormattingRoundTrip(original, "x").preserved, true, "s and del are the same mark");
  const lost = codecWith("<p>plain line under</p>").inspectFormattingRoundTrip(original, "x");
  assert.equal(lost.preserved, false);
  assert.ok(lost.differences.length > 0 && lost.differences.every(item => item.kind === "marks"), "a lost mark is reported by character index and kind, never its text");
  // one surviving mark must not mask another lost mark: underline survives, strike does not
  const masked = codecWith("<p>plain line <u>under</u></p>").inspectFormattingRoundTrip(original, "x");
  assert.equal(masked.preserved, false, "a tag-set comparison would have passed this");
  // the same marks in different places is a loss of placement
  const moved = codecWith("<p>plain <s>line</s> <u>under</u></p>").inspectFormattingRoundTrip(original, "x");
  assert.equal(moved.preserved, false);
  const block = codecWith("<h2>plain line</h2>").inspectFormattingRoundTrip("<p>plain line</p>", "x");
  assert.ok(block.differences.length > 0 && block.differences.every(item => item.kind === "block"), "every affected character reports the block kind change");
  assert.equal(codecWith("<ul><li>a</li></ul>").inspectFormattingRoundTrip("<ul><li><p>a</p></li></ul>", "x").preserved, true, "tight and loose list items are the same format");
  assert.equal(codecWith("<p>different</p>").inspectFormattingRoundTrip("<p>text</p>", "x").differences[0].kind, "text");
  // unmodelled tags are named as unverified, never claimed preserved
  assert.deepEqual(codecWith("<p>t</p>").inspectFormattingRoundTrip("<p><a href='x'>t</a></p>", "x").unverifiedTags, ["a"]);
  // the result never carries document text
  assert.ok(!JSON.stringify(lost).includes("plain"));
});

test("serializeEditorState, live dirty tracking and the Markdown mount all use one codec instance; strict save refuses a lossy round trip", () => {
  const html = "<p><s>plain</s></p>";
  const codec = {
    preflightHtml: () => ({ runs: [], unverifiedTags: [] }),
    toMarkdown: value => `MD:${value}`,
    toHtml: value => `HTML:${value}`,
    inspectFormattingRoundTrip: () => ({ preserved: false, differences: [{ kind: "marks", index: 0 }] })
  };
  const app = Object.create(OsTextEditorApp.prototype);
  app._markdownCodec = codec;
  app.log = { warn() {}, error() {} };
  app.ttEditor = { getHTML: () => html };
  app._ext = path => path.slice(path.lastIndexOf("."));
  const tab = { mode: "wysiwyg", path: "/h/a.md" };
  assert.equal(app.serializeEditorState(tab), `MD:${html}`, "non-strict serialisation (live tracking) does not block");
  assert.throws(() => app.serializeEditorState(tab, { strict: true }), error => error.code === "SAVE_WOULD_LOSE_FORMATTING" && /marks@0/u.test(error.message));
  assert.equal(app.serializeEditorState({ mode: "wysiwyg", path: "/h/a.html" }, { strict: true }), html, "HTML files are untouched by the codec");
  // live dirty tracking: the same instance
  Object.defineProperty(app, "currentTab", { configurable: true, value: { path: "/h/a.md", content: "", originalContent: "" } });
  app.markActiveTabDirty = () => {};
  app._onRichChanged(html);
  assert.equal(app.currentTab.content, `MD:${html}`);
  // a preserving codec lets the strict save through
  app._markdownCodec = { ...codec, inspectFormattingRoundTrip: () => ({ preserved: true, differences: [] }) };
  assert.equal(app.serializeEditorState(tab, { strict: true }), `MD:${html}`);
});

test("source: no call site builds its own Turndown or parses Markdown with marked directly", async () => {
  const fs = await import("node:fs");
  const source = fs.readFileSync(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url), "utf8");
  assert.equal([...source.matchAll(/new window\.Turndown\(/gu)].length, 0, "no private Turndown instance");
  assert.equal([...source.matchAll(/markedParser\.parse|window\.marked\.parse/gu)].length, 0, "no private Markdown parse");
  assert.ok(source.includes("this.markdownCodec.toHtml(") && source.includes("this.markdownCodec.toMarkdown("));
});

// ---- bounds: finite input, tag and nesting limits, failing typed before any diagnostic work; no document text in errors ----------------
const code = expected => error => error.code === expected;

test("formatting runs enforce finite character, tag and depth bounds exactly at the boundary", () => {
  const limits = { maxChars: 200, maxTags: 10, maxDepth: 4 };
  const atChars = "<p>" + "a".repeat(200 - 7) + "</p>";   // exactly 200 characters
  assert.equal(atChars.length, 200);
  assert.doesNotThrow(() => formattingRuns(atChars, limits));
  assert.throws(() => formattingRuns(atChars + "x", limits), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.doesNotThrow(() => formattingRuns("<b>x</b>".repeat(5), limits), "ten tags is the limit");
  assert.throws(() => formattingRuns("<b>x</b>".repeat(5) + "<i>", limits), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.doesNotThrow(() => formattingRuns("<div><div><div><div>x</div></div></div></div>", limits), "depth four is allowed");
  assert.throws(() => formattingRuns("<div><div><div><div><div>x</div></div></div></div></div>", { ...limits, maxTags: 100 }), code("SAVE_FORMATTING_UNVERIFIABLE"));
});

test("the diagnostic refuses an oversize document BEFORE parsing, comparing or re-rendering it, and says nothing about its text", () => {
  let parsed = 0;
  const codec = createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => { parsed += 1; return "<p>x</p>"; } } });
  const secret = "PRIVATE-DOCUMENT-TEXT";
  const huge = `<p>${secret}${"a".repeat(CODEC_LIMITS.maxChars)}</p>`;
  assert.throws(() => codec.inspectFormattingRoundTrip(huge, "small"), error => error.code === "SAVE_FORMATTING_UNVERIFIABLE" && !error.message.includes(secret));
  assert.equal(parsed, 0, "marked never ran on an oversize document");
  assert.throws(() => codec.inspectFormattingRoundTrip("<p>x</p>", "m".repeat(CODEC_LIMITS.maxChars + 1)), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.equal(parsed, 0, "an oversize Markdown string is refused before it is parsed");
  // a round trip that EXPANDS past a bound is refused too
  const expanding = createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => "<b>x</b>".repeat(CODEC_LIMITS.maxTags) } });
  assert.throws(() => expanding.inspectFormattingRoundTrip("<p>x</p>", "x"), code("SAVE_FORMATTING_UNVERIFIABLE"));
});

test("a strict rich save past the bound fails typed instead of writing an unverified file", () => {
  const app = Object.create(OsTextEditorApp.prototype);
  app.log = { warn() {}, error() {} };
  app.ttEditor = { getHTML: () => `<p>${"a".repeat(CODEC_LIMITS.maxChars + 1)}</p>` };
  app._ext = path => path.slice(path.lastIndexOf("."));
  app._markdownCodec = createMarkdownCodec({ Turndown: FakeTurndown, marked: fakeMarked });
  const tab = { mode: "wysiwyg", path: "/h/big.md" };
  assert.throws(() => app.serializeEditorState(tab, { strict: true }), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.equal(typeof app.serializeEditorState(tab), "string", "live dirty tracking still serialises without the diagnostic");
});

test("comparison streams: a large supported document verifies quickly and a late lost mark is still found", () => {
  const body = "<p>" + "word ".repeat(150_000) + "<s>late</s></p>";   // ~750 KB
  const lostLate = createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => "<p>" + "word ".repeat(150_000) + "late</p>" } });
  const started = Date.now();
  const result = lostLate.inspectFormattingRoundTrip(body, "x");
  assert.equal(result.preserved, false);
  assert.ok(result.differences.every(item => item.kind === "marks"));
  assert.ok(Date.now() - started < 3000, `streamed comparison took ${Date.now() - started} ms`);
  const same = createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => body } });
  assert.equal(same.inspectFormattingRoundTrip(body, "x").preserved, true);
});

test("nothing is converted before the bounds: the default-markdown diagnostic and a strict rich save refuse oversize or over-deep HTML first", () => {
  const codec = createMarkdownCodec({ Turndown: FakeTurndown, marked: fakeMarked });
  FakeTurndown.conversions = 0;
  const oversize = `<p>${"a".repeat(CODEC_LIMITS.maxChars)}</p>`;
  assert.throws(() => codec.inspectFormattingRoundTrip(oversize), code("SAVE_FORMATTING_UNVERIFIABLE"), "default markdown path, no argument");
  assert.throws(() => codec.inspectFormattingRoundTrip("<div>".repeat(CODEC_LIMITS.maxDepth + 1)), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.throws(() => codec.inspectFormattingRoundTrip("<b></b>".repeat(CODEC_LIMITS.maxTags / 2 + 1)), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.equal(FakeTurndown.conversions, 0, "Turndown never ran for a refused document");
  // strict save through the app
  const app = Object.create(OsTextEditorApp.prototype);
  app.log = { warn() {}, error() {} };
  app._ext = path => path.slice(path.lastIndexOf("."));
  app._markdownCodec = codec;
  app.ttEditor = { getHTML: () => oversize };
  assert.throws(() => app.serializeEditorState({ mode: "wysiwyg", path: "/h/big.md" }, { strict: true }), code("SAVE_FORMATTING_UNVERIFIABLE"));
  app.ttEditor = { getHTML: () => "<div>".repeat(CODEC_LIMITS.maxDepth + 1) };
  assert.throws(() => app.serializeEditorState({ mode: "wysiwyg", path: "/h/deep.md" }, { strict: true }), code("SAVE_FORMATTING_UNVERIFIABLE"));
  assert.equal(FakeTurndown.conversions, 0, "a strict rich save preflights before converting");
  // an in-bound document converts exactly once and the diagnostic reuses the preflight instead of tokenising twice
  app.ttEditor = { getHTML: () => "<p>ok</p>" };
  const passing = createMarkdownCodec({ Turndown: FakeTurndown, marked: { parse: () => "<p>ok</p>" } });
  app._markdownCodec = passing;
  assert.equal(app.serializeEditorState({ mode: "wysiwyg", path: "/h/ok.md" }, { strict: true }), "MD(<p>ok</p>)");
  assert.equal(FakeTurndown.conversions, 1);
});
