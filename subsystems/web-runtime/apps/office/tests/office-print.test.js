import test from "node:test";
import assert from "node:assert/strict";
import { printableSheet } from "../src/client/components/sheets/SheetPrint.js";
import { writeComments } from "../src/client/components/writer/WriterComments.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { createOfficeFixture } from "./office-fixture.mjs";

// The real editors and a real PDF are in tests/browser/editors/print.mjs.

const show = cell => String(cell?.v ?? "");

test("a sheet on paper: the used part, hidden rows left out, merged cells once, text escaped", () => {
  const { html } = printableSheet({ show, styles: { bold: { bl: 1, cl: { rgb: "#ff0000" } } }, sheet: {
    cellData: { 0: { 0: { v: "<b>&", t: 1, s: "bold" }, 1: { v: "wide", t: 1 } }, 1: { 0: { v: "secret", t: 1 } }, 2: { 0: { v: 1234567890, t: 2 } } },
    rowData: { 1: { hd: 1 } }, columnData: { 0: { w: 20 } }, mergeData: [{ startRow: 0, endRow: 1, startColumn: 1, endColumn: 2 }] } });
  assert.match(html, /<td style="font-weight:bold;color:#ff0000">&lt;b&gt;&amp;<\/td>/u);
  assert.doesNotMatch(html, /secret/u);
  assert.match(html, /<td colspan="1" rowspan="1">wide/u);
  assert.equal(html.match(/<tr/gu).length, 2);
  assert.ok(Number(/<col style="width:(\d+)px"/u.exec(html)[1]) > 80, "a number is never cut");
});

test("a style of the file can't bring anything else onto the page", () => {
  const { html } = printableSheet({ show, sheet: { cellData: { 0: { 0: { v: "x", s: { ff: "a';background:url(http://x)", cl: { rgb: "red;position:fixed" } } } } } } });
  assert.doesNotMatch(html, /url|position/u);
});

test("an empty sheet has nothing to print, and a huge one is refused", () => {
  assert.equal(printableSheet({ show, sheet: { cellData: {} } }), null);
  assert.throws(() => printableSheet({ show, sheet: { cellData: { 200000: { 5: { v: 1 } } } } }), { code: "DOCUMENT_TOO_LARGE" });
});

test("printing that fails is said, never shown as done", async t => {
  const app = createOfficeFixture(t), said = [];
  const tab = { id: "t", docType: "sheets" };
  Object.assign(app, { documentTabs: [tab], activeTabId: "t", _alert: async text => said.push(text), _printPreview: () => said.push("printed") });
  Object.defineProperty(app, "currentTab", { configurable: true, value: tab });
  for (const printable of [async () => null, async () => { throw new Error("internal detail"); }]) {
    app.tabAdapters.set("t", { printable, destroy() {} });
    assert.equal(await app.printActiveDocument(), false);
  }
  assert.equal(said.length, 2);
  assert.doesNotMatch(said.join(), /printed|internal detail/u);
  app.tabAdapters.set("t", { printable: async () => ({ html: "x", css: "" }), destroy() {} });
  assert.equal(await app.printActiveDocument(), true);
  assert.equal(said.at(-1), "printed");
});

const word = async parts => {
  const zip = new ZipPackage();
  for (const [name, text] of Object.entries({ "[Content_Types].xml": "<Types></Types>", "word/_rels/document.xml.rels": "<Relationships></Relationships>", ...parts })) zip.set(name, text);
  return zip.toBytes();
};

test("comments get their parts in the Word file, once, and the last one taken away takes them out", async () => {
  const xml = { comments: "<c>one</c>", commentsExtended: "<e/>", commentsIds: "<i/>", commentsExtensible: "<x/>" };
  const once = await writeComments(await word({}), xml), twice = ZipPackage.open(await writeComments(once, { ...xml, comments: "<c>two</c>" }));
  assert.equal(await twice.text("word/comments.xml"), "<c>two</c>");
  assert.equal((await twice.text("word/_rels/document.xml.rels")).match(/<Relationship /gu).length, 4);
  assert.equal((await twice.text("[Content_Types].xml")).match(/<Override /gu).length, 4);
  const none = ZipPackage.open(await writeComments(once, { comments: "", commentsExtended: "", commentsIds: "", commentsExtensible: "" }));
  assert.deepEqual(none.names().filter(name => name.includes("omment")), []);
  assert.equal(await none.text("word/_rels/document.xml.rels"), "<Relationships></Relationships>");
  assert.equal(await none.text("[Content_Types].xml"), "<Types></Types>");
});
