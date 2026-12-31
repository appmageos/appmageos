import test from "node:test";
import assert from "node:assert/strict";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { createOfficeFixture } from "./office-fixture.mjs";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { fileURLToPath } from "node:url";

function writer() {
  const adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.shellApp = { markActiveTabDirty: value => { adapter.dirty = value; } };
  adapter.renderEditor = () => {};
  adapter.currentDocument = adapter.buildStructuredDocument("First line\nSecond line");
  adapter.documentVersion = 1;
  return adapter;
}

test("Writer text search is bounded and returns counts without exposing document text", () => {
  const adapter = writer();
  assert.deepEqual(adapter.findText("line"), { matches: 2, documentVersion: 1 });
  assert.deepEqual(adapter.findText("missing"), { matches: 0, documentVersion: 1 });
  assert.throws(() => adapter.findText(""), { code: "INVALID_SEARCH_QUERY" });
  assert.throws(() => adapter.findText("x".repeat(257)), { code: "INVALID_SEARCH_QUERY" });
  assert.equal(JSON.stringify(adapter.findText("line")).includes("First line"), false);
});

test("Writer reads its text and last line for the Assistant (b2 2026-12-11: \"under my line\")", () => {
  const adapter = writer();
  adapter.appendPlainText("Launch review with Priya on Friday.\n");
  assert.deepEqual(adapter.readText(), { text: "First line\nSecond line\nLaunch review with Priya on Friday.\n", truncated: false, paragraphCount: 4, lastLine: "Launch review with Priya on Friday.", headings: [], headingCount: 0, documentVersion: 2 });
  assert.equal(adapter.readText({ maxChars: 5 }).truncated, true);
});

test("Writer paragraph append preserves existing structure and reports a verifiable dirty document", () => {
  const adapter = writer();
  const before = adapter.structuredParagraphs();
  const result = adapter.appendPlainText("Third line\nFourth line");
  assert.deepEqual(result, { documentVersion: 2, paragraphCount: 2, paragraphStart: 2 });
  assert.equal(adapter.structuredParagraphs().length, 4);
  assert.deepEqual(adapter.structuredParagraphs().slice(0, 2), before);
  assert.equal(adapter.plainText().endsWith("Third line\nFourth line"), true);
  assert.equal(adapter.dirty, true);
  assert.throws(() => adapter.appendPlainText("x".repeat(16_385)), { code: "INVALID_DOCUMENT_TEXT" });
  assert.throws(() => adapter.appendPlainText("a\0b"), { code: "INVALID_DOCUMENT_TEXT" });
});

test("Office fields enter the shared executor and verify the actual Writer tab/version", async t => {
  const app = createOfficeFixture(t);
  app.documentTabs = [{ id: "writer-1", title: "Letter", docType: "writer", dirty: false }];
  app.tabs = app.documentTabs; app.activeTabId = "writer-1";
  const adapter = writer();
  adapter.shellApp = { markActiveTabDirty: value => { app.currentTab.dirty = value; } };
  app.tabAdapters.set("writer-1", adapter);
  const contract = app.applicationContract;
  assert.equal(contract.describe().commands.length, 44);
  assert.equal(contract.describe().states.length, 1);
  assert.equal((await app.findWriterText("line")).verification.passed, true);
  const read = await app.readWriterText({});
  assert.equal(read.verification.passed, true);
  const appended = await app.appendWriterText("New paragraph");
  assert.equal(appended.verification.passed, true);
  assert.equal(app.officeState().activeTab.documentVersion, 2);
  await assert.rejects(app.findWriterText(""), { code: "INVALID_SEARCH_QUERY" });
  await assert.rejects(app.findWriterText(42), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(app.saveWriterDocx({}), { code: "CONTROL_NOT_ACTIONABLE" });
  // Change the actual document while verification reads it: dispatch succeeds,
  // but the executor must not call that semantic success.
  const append = adapter.appendPlainText.bind(adapter);
  adapter.appendPlainText = text => { const result = append(text); adapter.documentVersion += 1; return result; };
  await assert.rejects(app.appendWriterText("Concurrent edit"), { code: "VERIFICATION_FAILED" });
  app.activeTabId = "other-tab";
  await assert.rejects(app.findWriterText("line"), { code: "CONTROL_NOT_ACTIONABLE" });
  const retained = app.findWriterText; app.destroy();
  assert.throws(() => retained.call(app, "line"), { code: "CONTRACT_CLOSED" });
});

test("Office static capability extraction matches the live shared contract", async t => {
  const app = createOfficeFixture(t);
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsOfficeApp.js", import.meta.url)),
    fileURLToPath(new URL("../../../../../", import.meta.url)), { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  assert.deepEqual(extracted.gaps, []);
  assert.equal(extracted.commands.length, 44); assert.equal(extracted.states.length, 1);
  assert.deepEqual(extracted.commands.map(row => row.id).sort(), app.applicationContract.describe().commands.map(row => row.id).sort());
  assert.equal(app.officeState().phase, "ready");
});

test("regression: an appended paragraph reaches the editor itself, so the window and the saved DOCX have it", () => {
  // The editor keeps a loaded document in its own state and ignores a new `document` prop;
  // an append changed only the adapter's copy (2026-12-04: "verified" append, saved without it).
  const adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.shellApp = { markActiveTabDirty: () => {} };
  adapter.currentDocument = adapter.buildStructuredDocument("Budget");
  adapter.documentVersion = 1;
  adapter.importFidelity = "native-structured";
  const rendered = [];
  adapter.vendor = { DocxEditor: "DocxEditor", React: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) } };
  adapter.reactRoot = { render: (element) => rendered.push(element.children[0]) };
  adapter.t = (text) => text;
  adapter.renderEditor();
  adapter.appendPlainText("Summary: 3,170 over plan.");
  const [before, after] = rendered;
  assert.equal(after.type, "DocxEditor");
  assert.notEqual(after.props.key, before.props.key, "a new editor instance, which loads the document it is given");
  assert.equal(after.props.document, adapter.currentDocument);
  assert.equal(after.props.documentBuffer, undefined);
});
