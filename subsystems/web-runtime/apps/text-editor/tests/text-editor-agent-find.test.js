import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";
import { TextEditorModel } from "../src/client/TextEditorModel.js";
import { editorContract } from "./helpers/editor-component-fixture.js";

test("Text Editor mounts helper fields before building any bound control or menu", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  const initialize = source.slice(source.indexOf("async initialize()"), source.indexOf("agentRichParagraphs(text) {"));
  assert.ok(initialize.indexOf("this.createShell();") < initialize.indexOf("this.toolBtn("),
    "bindCommand needs the contract to exist when the first toolbar button is created");
  assert.ok(initialize.indexOf("this.createShell();") < initialize.indexOf("this._updateMenu();"),
    "menu commandId items must resolve against the attached contract");
  assert.ok(!source.includes("installAgentDocumentCommands"), "the legacy callback-backed registration is gone");
});

function editor(text = "The quick brown fox jumps over the quick blue fox.") {
  const app = Object.create(OsTextEditorApp.prototype);
  const tab = { id: "doc-1", mode: "code", path: "/home/user/note.txt", content: text };
  app.documentTabs = [tab];
  app.activeTabId = tab.id;
  app._renderingTabId = tab.id;
  app.cmEditor = { state: { doc: { toString: () => tab.content } }, dispatch: () => {}, focus: () => {} };
  app.findInput = { value: "", focus: () => {}, select: () => {} };
  app.searchPanel = { dataset: { open: "false" } };
  app.searchCount = { textContent: "" };
  app.btnSearch = { setAttribute: () => {} };
  app.btnMatchCase = { setAttribute: () => {} };
  app.btnWholeWord = { setAttribute: () => {} };
  app.btnUseRegex = { setAttribute: () => {} };
  app.matchCase = false;
  app.wholeWord = false;
  app.useRegex = false;
  app.searchMatches = [];
  app.searchIndex = 0;
  app.t = value => value;
  return { app, tab };
}

test("Text Editor literal Find drives the existing search and verifies exact tab/matches", () => {
  const { app, tab } = editor();
  const result = app.findAgentText("quick");
  assert.deepEqual(result, { tabId: "doc-1", query: "quick", count: 2, first: { from: 4, to: 9 } });
  assert.equal(app.searchPanel.dataset.open, "true");
  assert.equal(app.verifyAgentFind("quick", result).passed, true);
  const punctuation = app.findAgentText("fox.");
  assert.equal(punctuation.count, 1, "period is literal, not a regular-expression wildcard");
  assert.equal(app.verifyAgentFind("fox.", punctuation).passed, true);
  const absent = app.findAgentText("deadline");
  assert.equal(absent.count, 0);
  assert.equal(app.verifyAgentFind("deadline", absent).passed, true);
  app.findAgentText("quick");
  tab.content = "No matching word";
  assert.equal(app.verifyAgentFind("quick", result).passed, false);
  app.activeTabId = "another-tab";
  assert.throws(() => app.verifyAgentFind("quick", result), error => error.code === "STALE_TARGET");
});

test("Text Editor semantic Find rejects unready, invalid and excessively broad searches", () => {
  const { app, tab } = editor();
  assert.throws(() => app.findAgentText(""), error => error.code === "INVALID_QUERY");
  assert.throws(() => app.findAgentText("x".repeat(129)), error => error.code === "INVALID_QUERY");
  tab.content = "a".repeat(10_001);
  assert.throws(() => app.findAgentText("a"), error => error.code === "SEARCH_TOO_BROAD");
  assert.equal(app.searchPanel.dataset.open, "false");
  app._renderingTabId = "old-tab";
  assert.throws(() => app.findAgentText("a"), error => error.code === "TARGET_NOT_READY");
});

test("Text Editor Find also uses the existing rich-text ProseMirror search path", () => {
  const { app, tab } = editor("A rich note with a fox.");
  tab.mode = "wysiwyg";
  let selected = null;
  app.ttEditor = {
    getText: () => tab.content,
    state: { doc: { descendants: visit => visit({ isText: true, text: tab.content }, 0) }, tr: { scrollIntoView: () => ({}) } },
    commands: { setTextSelection: range => { selected = range; }, focus: () => {} },
    view: { dispatch: () => {} }
  };
  const result = app.findAgentText("fox");
  assert.equal(result.count, 1);
  assert.deepEqual(selected, { from: 19, to: 22 });
  assert.equal(app.verifyAgentFind("fox", result).passed, true);
});

test("Text Editor Find is a contract command verified through the shared executor", async () => {
  const { app } = editor();
  app.destroyed = false;
  const domain = new TextEditorModel({ app, richExtensions: [] });
  const { contract: commands, component } = editorContract(domain);
  const ids = commands.describe().commands.map(item => item.id);
  assert.ok(["text-editor.find", "document.save", "text-editor.append-plain-text"].every(id => ids.includes(id)));
  const outcome = await commands.execute("text-editor.find", { query: "fox" });
  assert.equal(outcome.result.count, 2);
  assert.equal(outcome.verification.passed, true);
  component.destroy();
});

test("Text Editor appends bounded literal CodeMirror text and verifies the same dirty tab", () => {
  const { app, tab } = editor("first line");
  tab.dirty = false;
  let content = "first line";
  app.cmEditor = {
    state: { doc: { get length() { return content.length; }, toString: () => content } },
    dispatch: transaction => {
      assert.equal(transaction.changes.from, content.length);
      content += transaction.changes.insert;
      tab.dirty = true;
    }
  };
  const result = app.appendAgentPlainText("\nsecond <literal> line");
  assert.deepEqual(result, { tabId: "doc-1", mode: "code", beforeLength: 10, appendedLength: 22 });
  assert.equal(app.verifyAgentPlainText("\nsecond <literal> line", result).passed, true);
  assert.equal(app.verifyAgentPlainText("different", result).passed, false);
  app.activeTabId = "another-tab";
  assert.throws(() => app.verifyAgentPlainText("\nsecond <literal> line", result), error => error.code === "STALE_TARGET");
});

test("Text Editor rich append sends literal structured paragraphs, never generated HTML", () => {
  const { app, tab } = editor("Existing");
  tab.mode = "wysiwyg";
  tab.dirty = false;
  let content = [{ type: "paragraph", content: [{ type: "text", text: "Existing" }] }];
  app.ttEditor = {
    state: { doc: { content: { size: 10 } } },
    getJSON: () => ({ type: "doc", content }),
    commands: { insertContentAt: (position, paragraphs) => {
      assert.equal(position, 10);
      assert.deepEqual(paragraphs, [
        { type: "paragraph", content: [{ type: "text", text: "<script> is literal" }] },
        { type: "paragraph", content: [{ type: "text", text: "next line" }] }
      ]);
      content = [...content, ...paragraphs];
      tab.dirty = true;
      return true;
    } }
  };
  const text = "<script> is literal\nnext line";
  const result = app.appendAgentPlainText(text);
  assert.deepEqual(result, { tabId: "doc-1", mode: "wysiwyg", beforeParagraphCount: 1, appendedParagraphs: 2 });
  assert.equal(app.verifyAgentPlainText(text, result).passed, true);
  content.pop();
  assert.equal(app.verifyAgentPlainText(text, result).passed, false);
  assert.throws(() => app.appendAgentPlainText("\0"), error => error.code === "INVALID_TEXT");
  assert.throws(() => app.appendAgentPlainText("x".repeat(8193)), error => error.code === "INVALID_TEXT");
});

test("Text Editor semantic Save uses the existing write path and verifies backend read-back", async () => {
  const { app, tab } = editor("Revised document text");
  app.config = {};
  app.log = { error: () => {} };
  let alerts = 0;
  app._alert = async () => { alerts += 1; };
  app._renderTabStrip = () => {};
  app.scheduleSaveTabsState = () => {};
  tab.dirty = true;
  tab.originalContent = "Old document text";
  let stored = "Old document text";
  app.rpc = async (method, params) => {
    if (method === "FileManagerRpc.writeFile") { stored = params.content; return { ok: true }; }
    if (method === "FileManagerRpc.readFile") return { content: stored, encoding: params.encoding };
    throw new Error(`unexpected RPC ${method}`);
  };
  const saved = await app.saveAgentActiveDocument(tab.path);
  assert.equal(stored, "Revised document text");
  assert.equal(saved.readbackMatches, true);
  assert.equal(app.verifyAgentSave(saved).passed, true);
  tab.dirty = true;
  app.rpc = async method => {
    if (method === "FileManagerRpc.writeFile") throw new Error("disk offline");
    return { content: stored };
  };
  await assert.rejects(app.saveAgentActiveDocument(tab.path), error => error.code === "SAVE_FAILED");
  assert.equal(tab.dirty, true);
  assert.equal(alerts, 0, "agent Save reports typed failure without waiting for a human modal");
  assert.equal(await app.saveFile(tab), false);
  assert.equal(alerts, 1, "ordinary Save retains the existing human-facing failure dialog");
});

test("Text Editor Save fails closed on mismatched read-back, untitled or replaced tab", async () => {
  const { app, tab } = editor("New content");
  app.config = {};
  app._renderTabStrip = () => {};
  app.scheduleSaveTabsState = () => {};
  app.rpc = async method => method === "FileManagerRpc.readFile" ? { content: "different" } : { ok: true };
  await assert.rejects(app.saveAgentActiveDocument(tab.path), error => error.code === "SAVE_NOT_VERIFIED");
  await assert.rejects(app.saveAgentActiveDocument("/home/user/other.txt"), error => error.code === "STALE_TARGET");
  await assert.rejects(app.saveAgentActiveDocument(null), error => error.code === "INVALID_PATH");
  tab.path = null;
  await assert.rejects(app.saveAgentActiveDocument("/home/user/note.txt"), error => error.code === "TARGET_NOT_READY");
  tab.path = "/home/user/note.txt";
  app.rpc = async method => {
    if (method === "FileManagerRpc.writeFile") app.activeTabId = "another-tab";
    return { ok: true };
  };
  await assert.rejects(app.saveAgentActiveDocument(tab.path), error => error.code === "STALE_TARGET");
});

test("strict agent serialization never falls back to stale tab content, while ordinary editor serialization still does", () => {
  const { app, tab } = editor("previous tab content");
  tab.mode = "wysiwyg";
  app.ttEditor = { getHTML: () => { throw new Error("rich editor unavailable"); } };
  app.log = { error: () => {} };
  assert.throws(() => app.serializeEditorState(tab, { strict: true }), error => error.code === "EDITOR_SERIALIZATION_FAILED");
  assert.equal(app.serializeEditorState(tab), "previous tab content");
});

test("while a word is typed into Find or Replace the keyboard stays there, so no letter lands in the document", () => {
  const { app } = editor();
  let inDocument = 0;
  app.cmEditor.focus = () => { inDocument += 1; };
  app.replaceInput = {};
  app.searchPanel.ownerDocument = { activeElement: app.findInput };
  for (const word of ["q", "qu", "quick"]) { app.findInput.value = word; app._scheduleSearch(); }
  assert.equal(app.searchMatches.length, 2);
  app.findNext();   // Enter in the field: a second Enter must not replace the match by a new line
  app.searchPanel.ownerDocument.activeElement = app.replaceInput;
  app.findPrev();
  assert.equal(inDocument, 0);
  app.searchPanel.ownerDocument.activeElement = null;   // the arrows beside it, or the Assistant
  app.findNext();
  assert.equal(inDocument, 1);
});
