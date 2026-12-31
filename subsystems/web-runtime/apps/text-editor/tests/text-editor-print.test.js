// Print in Text Editor: the document as it is on screen, through the shared print window (docs/usage.md "Print").
import test from "node:test";
import assert from "node:assert/strict";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";

function editor(tab, text) {
  const printed = [], said = [], app = Object.create(OsTextEditorApp.prototype);
  Object.defineProperty(app, "currentTab", { value: tab });
  Object.assign(app, {
    model: { bufferText: () => text }, ttEditor: { getHTML: () => "<h1>Plan</h1>" }, log: { warn() {} }, t: (value) => value,
    el: (tag) => ({ tag, children: [], append(...nodes) { this.children.push(...nodes); }, setAttribute() {} }),
    _printPreview: (page, css) => printed.push({ page, css }),
    appClient: { notifier: { toast: (value) => said.push(value) } },
    applicationContract: { execute: async () => app.openPrint() },
  });
  return { app, printed, said };
}

test("code and plain text are printed as they are, unsaved text included", async () => {
  const { app, printed, said } = editor({ mode: "code", content: "old", dirty: true }, "<b>new</b>\n\tline");
  await app.printDocument();
  assert.equal(printed[0].page.children[0].textContent, "<b>new</b>\n\tline");
  assert.match(printed[0].css, /white-space: pre-wrap/u);
  assert.deepEqual(said, []);
});

test("rich text is printed with its formatting", () => {
  const { app, printed } = editor({ mode: "wysiwyg" }, "Plan");
  assert.deepEqual(app.openPrint(), { printWindowOpened: true });
  assert.equal(printed[0].page.innerHTML, "<h1>Plan</h1>");
});

test("an empty document opens no print window and says so", async () => {
  const { app, printed, said } = editor({ mode: "code" }, " \n");
  await app.printDocument();
  assert.deepEqual([printed, said], [[], ["There is nothing to print in this document."]]);
});
