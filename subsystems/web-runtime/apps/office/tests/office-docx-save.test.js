import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js.transpiled.mjs";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { createOfficeFixture } from "./office-fixture.mjs";

function docxShapedBytes() {
  const bytes = new Uint8Array(256);
  bytes.set([0x50, 0x4b, 0x03, 0x04]);
  bytes.set(new TextEncoder().encode("[Content_Types].xml"), 32);
  bytes.set(new TextEncoder().encode("word/document.xml"), 96);
  return bytes;
}

test("Writer uses native DOCX import/export and the bundled onChange contract", async () => {
  const adapter = Object.create(WriterEngineAdapter.prototype);
  const bytes = docxShapedBytes();
  let rendered;
  let dirty = null;
  adapter.vendor = { React: { createElement: (_type, props, child) => ({ props, child }) }, DocxEditor: () => {} };
  adapter.reactRoot = { render: element => { rendered = element.child; } };
  adapter.shellApp = { markActiveTabDirty: value => { dirty = value; }, uiController: { register() {} } };
  adapter.t = text => text;
  adapter.editorRef = { current: null };
  adapter.editorApi = null;
  adapter.documentVersion = 0;
  await adapter.open(Buffer.from(bytes).toString("base64"));
  assert.equal(adapter.importFidelity, "loading-docx");
  assert.deepEqual(rendered.props.documentBuffer, bytes);
  assert.equal(rendered.props.onDocumentChange, undefined);
  assert.equal(typeof rendered.props.onChange, "function");
  const parsed = adapter.buildStructuredDocument("Imported text");
  const api = { getContent: () => parsed, export: async () => bytes.buffer };
  rendered.props.onReady(api);
  assert.equal(adapter.importFidelity, "native-structured");
  assert.equal(adapter.currentDocument, parsed);
  assert.equal(dirty, false);
  assert.equal(adapter.canExportDocx(), true);
  assert.deepEqual(await adapter.exportDocxBytes(), bytes);
  rendered.props.onChange(adapter.buildStructuredDocument("Edited text"));
  assert.equal(dirty, true);
  assert.equal(adapter.documentVersion > 1, true);
  adapter.editorApi = { export: async () => new Uint8Array(256).buffer };
  await assert.rejects(adapter.exportDocxBytes(), { code: "DOCUMENT_EXPORT_INVALID" });
});

test("a genuine DOCX corpus file is passed intact to the editor rather than flattened to text", async () => {
  const corpusPath = new URL("./fixtures/report.docx", import.meta.url);
  const bytes = new Uint8Array(await readFile(corpusPath));
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.documentVersion = 0;
  adapter.renderEditor = () => {};
  await adapter.open(Buffer.from(bytes).toString("base64"));
  assert.equal(adapter.importFidelity, "loading-docx");
  assert.equal(adapter.currentDocument, null);
  assert.deepEqual(adapter.pendingDocxBytes, bytes);
});

test("verified FileManager write is atomic, digest-checked, and read-only digest returns no content", async t => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-docx-save-test-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const filePath = path.join(temporaryRoot, "document.docx");
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home: temporaryRoot } });
  const bytes = docxShapedBytes();
  const contentBase64 = Buffer.from(bytes).toString("base64");
  const expectedSha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  await assert.rejects(rpc.writeFileVerified({ filePath, contentBase64, expectedSha256: `sha256:${"0".repeat(64)}` }), { code: "DIGEST_MISMATCH" });
  await assert.rejects(readFile(filePath), { code: "ENOENT" });
  const written = await rpc.writeFileVerified({ filePath, contentBase64, expectedSha256 });
  assert.deepEqual(written, { success: true, sha256: expectedSha256, bytes: bytes.length, atomic: true });
  assert.deepEqual(new Uint8Array(await readFile(filePath)), bytes);
  assert.deepEqual(await rpc.getFileDigest({ filePath }), { sha256: expectedSha256, size: bytes.length });
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
});

test("Office Writer save command verifies the exact tab/version and durable file digest", async t => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-office-command-test-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const filePath = path.join(temporaryRoot, "draft.docx");
  const bytes = docxShapedBytes();
  const adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.importFidelity = "native-structured";
  adapter.editorApi = { export: async () => bytes.buffer };
  adapter.documentVersion = 3;
  adapter.currentDocument = adapter.buildStructuredDocument("Draft");
  const tab = { id: "writer-1", docType: "writer", path: filePath, dirty: true };
  const app = createOfficeFixture(t);
  app.documentTabs = [tab];
  app.tabs = app.documentTabs;
  app.activeTabId = tab.id;
  app.tabAdapters = new Map([[tab.id, adapter]]);
  app.markActiveTabDirty = value => { tab.dirty = value; };
  const fileRpc = Object.create(FileManagerRpc.prototype);
  fileRpc.getServices = async () => ({ user: { home: temporaryRoot } });
  app.rpc = async (method, params) => {
    if (method === "FileManagerRpc.writeFileVerified") return fileRpc.writeFileVerified(params);
    if (method === "FileManagerRpc.getFileDigest") return fileRpc.getFileDigest(params);
    if (method === "FileManagerRpc.getFileMetadata") throw Object.assign(new Error("File not found"), { code: "ENOENT" });
    assert.fail(`Unexpected RPC: ${method}`);
  };
  const outcome = await app.saveWriterDocx({});
  const result = outcome.result;
  assert.equal(outcome.verification.passed, true);
  assert.equal(tab.dirty, false);
  assert.deepEqual(new Uint8Array(await readFile(filePath)), bytes);
  await writeFile(filePath, "externally modified");
  assert.equal((await app.verifyWriterSavedDocx({}, result)).passed, false);
  adapter.documentVersion += 1;
  assert.equal((await app.verifyWriterSavedDocx({}, result)).passed, false);
});

test("Office Writer Save As binds an explicit new path only after durable verification", async t => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-office-save-as-test-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const destination = path.join(temporaryRoot, "new-draft.docx");
  const bytes = docxShapedBytes();
  const adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.importFidelity = "native-structured";
  adapter.editorApi = { export: async () => bytes.buffer };
  adapter.documentVersion = 7;
  adapter.currentDocument = adapter.buildStructuredDocument("Draft");
  const tab = { id: "writer-new", docType: "writer", title: "Untitled", path: null, dirty: true };
  const app = createOfficeFixture(t);
  app.documentTabs = [tab];
  app.tabs = app.documentTabs;
  app.activeTabId = tab.id;
  app.tabAdapters = new Map([[tab.id, adapter]]);
  app._renderTabStrip = () => {};
  app.markActiveTabDirty = value => { tab.dirty = value; };
  const fileRpc = Object.create(FileManagerRpc.prototype);
  fileRpc.getServices = async () => ({ user: { home: temporaryRoot } });
  app.rpc = async (method, params) => method === "FileManagerRpc.writeFileVerified"
    ? fileRpc.writeFileVerified(params) : fileRpc.getFileDigest(params);
  assert.equal(app.applicationContract.describe().commands.find(row => row.id === "office.writer.save-docx-as").enabled, true);
  await assert.rejects(app.saveWriterDocxAs("relative.docx"), { code: "DOCUMENT_SAVE_PATH_INVALID" });
  await assert.rejects(readFile(destination), { code: "ENOENT" });
  assert.equal(tab.path, null);
  adapter.editorApi = { export: async () => { adapter.documentVersion += 1; return bytes.buffer; } };
  await assert.rejects(app.saveWriterDocxAs(destination), { code: "DOCUMENT_CHANGING" });
  assert.equal(tab.path, null);
  await assert.rejects(readFile(destination), { code: "ENOENT" });
  adapter.editorApi = { export: async () => bytes.buffer };
  const outcome = await app.saveWriterDocxAs(destination);
  const result = outcome.result;
  assert.equal(outcome.verification.passed, true);
  assert.equal(tab.path, destination);
  assert.equal(tab.title, "new-draft.docx");
  assert.equal(tab.dirty, false);
  assert.deepEqual(new Uint8Array(await readFile(destination)), bytes);
  tab.path = "another.docx";
  assert.equal((await app.verifyWriterSavedDocx(destination, result)).passed, false);
});
