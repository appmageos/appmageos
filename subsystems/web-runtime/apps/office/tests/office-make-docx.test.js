// 2026-12-10 showcase b2: "write a one-page summary as a Word document" was built by hand with
// python through the shell (four approvals). Office makes it in one step: a new Writer tab with
// the text, saved as a new .docx (never over a file already there), left open.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, chmod, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

function officeWithNewWriterTabs(t, home) {
  const bytes = docxShapedBytes();
  const app = createOfficeFixture(t);
  app.documentTabs = []; app.tabs = app.documentTabs;
  app._renderTabStrip = () => {};
  app.markActiveTabDirty = value => { if (app.currentTab) app.currentTab.dirty = value; };
  // A new Writer tab mounts its editor as the real one does (createNew with the tab's text, the
  // editor ready a moment later). Mounting a second editor over a just-mounted one breaks it, as
  // on a test VM 2026-12-10 ("docView.matchesNode" -> onError -> no DOCX from export).
  app.newUntitledTab = (docType, { initialText } = {}) => {
    const tab = { id: `doc-${app.documentTabs.length + 1}`, docType, title: "Untitled Document.docx", path: null, dirty: false };
    const adapter = Object.create(WriterEngineAdapter.prototype);
    adapter.shellApp = app;
    adapter.documentVersion = 0;
    let mounts = 0;
    adapter.renderEditor = () => {
      mounts += 1;
      adapter.editorApi = null;
      setTimeout(() => {
        if (mounts > 1) { adapter.importFidelity = "unknown"; return; }
        adapter.editorApi = { export: async () => bytes.buffer };
      }, 20);
    };
    app.documentTabs.push(tab); app.activeTabId = tab.id; app.tabAdapters.set(tab.id, adapter);
    adapter.createNew(initialText);
    return tab;
  };
  const fileRpc = Object.create(FileManagerRpc.prototype);
  fileRpc.getServices = async () => ({ user: { home } });
  app.rpc = async (method, params) => method === "FileManagerRpc.writeFileVerified" ? fileRpc.writeFileVerified(params)
    : method === "FileManagerRpc.getUserDirectories" ? { home, documents: path.join(home, "Documents") } : fileRpc.getFileDigest(params);
  return { app, bytes };
}

test("regression b2: one command makes a Word document from text, saved and open in Office", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-make-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { app, bytes } = officeWithNewWriterTabs(t, home);
  const command = app.applicationContract.describe().commands.find(row => row.id === "office.writer.make-docx");
  assert.ok(command, "Office has a make-docx command");
  assert.equal(command.verification, true);
  const destination = path.join(home, "Launch summary.docx");
  const outcome = await app.makeWriterDocx({ path: destination, text: "# Launch summary\nVersion 0.3 ships on Friday." });
  assert.equal(outcome.verification.passed, true);
  assert.deepEqual(new Uint8Array(await readFile(destination)), bytes);
  assert.equal(app.currentTab.path, destination);
  assert.equal(app.currentTab.dirty, false);
  const text = app.activeWriterAdapter().plainText();
  assert.equal(text, "Launch summary\nVersion 0.3 ships on Friday.", "the text replaces the blank document's placeholder");
});

test("a document already at that path is replaced only when asked for; a relative path is refused", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-make-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { app } = officeWithNewWriterTabs(t, home);
  const destination = path.join(home, "kept.docx");
  await writeFile(destination, "the person's own document");
  await assert.rejects(app.makeWriterDocx({ path: destination, text: "new text" }), (error) => error.code === "DOCUMENT_EXISTS" && /already at .*kept\.docx.*another name/u.test(error.message));
  assert.equal(await readFile(destination, "utf8"), "the person's own document");
  assert.deepEqual(app.documentTabs.filter(tab => tab.docType === "writer"), [], "the refused document's tab is closed, not left behind");
  await assert.rejects(app.makeWriterDocx({ path: "notes.docx", text: "x" }), { code: "DOCUMENT_SAVE_PATH_INVALID" });
  await app.makeWriterDocx({ path: destination, text: "new text", onConflict: "replace" });
  assert.notEqual(await readFile(destination, "utf8"), "the person's own document", "replaced when the person said so");
});

// 2026-12-10 default b2: "~/Documents/Launch summary.docx" was refused ("needs a canonical absolute
// .docx path"), the model guessed /home/user/Documents/..., and each try failed "could not be saved
// there (a file may already be at that path)" until the voice turn ran out and handed it to a
// background agent; three takes left three documents. "~" is the person's home, and a folder that
// cannot be written says so, with the home to use.
test("regression b2: ~/ is the person's home", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-make-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { app, bytes } = officeWithNewWriterTabs(t, home);
  await mkdir(path.join(home, "Documents"));
  const outcome = await app.makeWriterDocx({ path: "~/Documents/Launch summary.docx", text: "# Launch summary\nBeta on January 6." });
  assert.equal(outcome.verification.passed, true);
  assert.equal(app.currentTab.path, path.join(home, "Documents", "Launch summary.docx"));
  assert.deepEqual(new Uint8Array(await readFile(path.join(home, "Documents", "Launch summary.docx"))), bytes);
});

test("regression b2: a folder that cannot be written says so and names the home to use", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-make-"));
  t.after(async () => { await chmod(path.join(home, "locked"), 0o700).catch(() => {}); await rm(home, { recursive: true, force: true }); });
  await mkdir(path.join(home, "locked"));
  await chmod(path.join(home, "locked"), 0o500);
  const elsewhere = path.join(home, "locked", "user", "Documents", "Summary.docx");
  const { app } = officeWithNewWriterTabs(t, home);
  await assert.rejects(app.makeWriterDocx({ path: elsewhere, text: "x" }), (error) => {
    assert.equal(error.code, "DOCUMENT_SAVE_PATH_INVALID");
    assert.match(error.message, /cannot be written/u);
    assert.ok(error.message.includes(`${home}/Documents/Summary.docx`), error.message);
    assert.doesNotMatch(error.message, /already/u, "not blamed on a file that is not there");
    return true;
  });
});
