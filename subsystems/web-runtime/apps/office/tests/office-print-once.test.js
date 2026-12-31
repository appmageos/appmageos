// Ctrl+P with the cursor in a text: Office's own key prints, and the editor inside it doesn't print a second time.
import test from "node:test";
import assert from "node:assert/strict";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";

test("the editor's own Ctrl+P opens no second print window", async () => {
  let asked = 0;
  const adapter = Object.assign(Object.create(WriterEngineAdapter.prototype), {
    t: (words) => words, log: { warn() {}, error() {} }, reactRoot: {}, vendor: {}, _drawEditor() {}, shellApp: { printActiveDocument() { asked += 1; } },
  });
  adapter.renderEditor();
  assert.equal(await adapter._editorProps.onExportPdf("Letter.pdf"), true, "the editor leaves it to Office");
  assert.equal(asked, 0);
  adapter._printing = true;
  assert.equal(await adapter._editorProps.onExportPdf("Letter.pdf"), false, "it still gives Office its pages");
});
