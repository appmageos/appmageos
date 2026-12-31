// Printing and the ribbon's windows, in the real editors: what goes to the print window is turned into a real PDF and counted.
// Usage: node print.mjs <page address> <devtools address> <work folder, with report-rich.docx and budget-rich.xlsx>
import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";

const [page, devtools, work] = process.argv.slice(2);
const at = name => path.join(work, name);
let failed = 0;
const check = async (name, run) => { try { await run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 400)}`); } };
await copyFile(at("report-rich.docx"), at("print.docx"));
await copyFile(at("budget-rich.xlsx"), at("print.xlsx"));

const office = await openPage(page, devtools), { evaluate } = office;
/** Prints what is on screen, and gives the PDF the print window would make of it. */
const printed = async (press = () => app.printActiveDocument()) => {
  const html = await evaluate(async press => {
    let html = null;
    const { append } = document.body, add = document.body.appendChild;
    document.body.appendChild = function (node) {
      add.call(this, node);
      if (node.tagName === "IFRAME") node.contentWindow.print = () => { html = node.contentDocument.documentElement.outerHTML; };
      return node;
    };
    // a page written into the frame gets a new window object: hold on to its print as well
    const write = Document.prototype.write;
    Document.prototype.write = function (...text) { write.apply(this, text); if (this.defaultView && this !== document) this.defaultView.print = () => { html = this.documentElement.outerHTML; }; };
    try { await (0, eval)(`(${press})`)(); await until(() => html, 60000); } finally { document.body.appendChild = add; Document.prototype.write = write; }
    return html;
  }, press.toString());
  const paper = await openPage(page, devtools);
  await paper.evaluate(async html => { document.open(); document.write(html); document.close(); await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode())); }, html);
  const pdf = Buffer.from((await paper.send("Page.printToPDF", { preferCSSPageSize: true, printBackground: true })).result.data, "base64");
  await paper.close();
  return { html, pdf, pages: (pdf.toString("latin1").match(/\/Type\s*\/Page\b/gu) || []).length };
};
const ribbon = (tab, button) => evaluate(async (tab, button) => {
  const root = app.tabContainers.get(app.activeTabId);
  [...root.querySelectorAll(".orb-tab-btn")].find(item => item.textContent === tab).click();
  await sleep(100);
  [...root.querySelectorAll(".orb-btn")].find(item => item.textContent === button).click();
  await sleep(700);
}, tab, button);

try {
  await evaluate(startOffice);
  await evaluate(async file => {
    window.saves = [];
    HTMLAnchorElement.prototype.click = function () { window.saves.push(this.download); };
    const ready = async tab => until(() => { const editor = app.tabAdapters.get(tab.id); return (editor?.ready || editor?.pdfDoc || (editor?.canExportDocx?.() && editor.editorView?.())) && editor; });
    window.show = async file => { await app.loadFile(file); const tab = app.documentTabs.find(item => item.path === file); app.selectTab(tab.id); window.editor = await ready(tab); await sleep(1200); };
    const other = app.newUntitledTab("writer");
    window.hidden = await ready(other);
    await show(file);
  }, at("print.docx"));

  const count = await evaluate(() => editor.editorApi.getTotalPages());
  const letter = await printed();
  await writeFile(at("printed-letter.pdf"), letter.pdf);
  await check("a document prints page by page, all of them", () => { assert.ok(count >= 1); assert.equal(letter.pages, count); assert.match(letter.html, /@font-face/u); });
  // Office's own key, as OsOfficeApp registers it (this page has no key registry); the editor hears the same press, before it.
  const again = await printed(() => {
    const print = app.printActiveDocument;
    window.prints = 0;
    app.printActiveDocument = function (...given) { window.prints += 1; return print.apply(this, given); };
    window.addEventListener("keydown", event => { if (event.ctrlKey && event.key === "p") void app.printActiveDocument(); }, { once: true });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, cancelable: true, bubbles: true }));
  });
  await check("Ctrl+P in the document opens the same window, once", async () => { assert.equal(again.pages, count); assert.equal(await evaluate(async () => { await sleep(1000); return window.prints; }), 1); });

  await office.key("s", { ctrl: true });
  await new Promise(resolve => setTimeout(resolve, 1200));
  await check("the editor's own Ctrl+S downloads nothing and claims nothing", async () => assert.deepEqual(await evaluate(() => [saves, document.querySelectorAll("[data-sonner-toast]").length]), [[], 0]));

  await ribbon("Home", "Find");
  await check("Find opens in the document on screen only", async () => assert.deepEqual(await evaluate(() => [editor, hidden].map(item => item.canvasWrapper.querySelectorAll(".docx-find-replace-dialog").length)), [1, 0]));
  await evaluate(async () => { editor.canvasWrapper.querySelector(".docx-find-replace-dialog button[aria-label*=lose]")?.click(); await sleep(300); });
  await ribbon("Layout", "Page Setup");
  await evaluate(async () => {
    const dialog = editor.canvasWrapper.querySelector('[aria-label="Page Setup"]'), select = dialog.querySelectorAll("select")[1];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "landscape");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(200);
    [...dialog.querySelectorAll("button")].at(-1).click();
    await sleep(800);
  });
  await evaluate(async () => { const view = editor.editorView(), { state } = view; let from = 0; state.doc.descendants((node, position) => { if (!from && node.isText && node.text.length > 5) from = position; }); view.dispatch(state.tr.setSelection(state.selection.constructor.create(state.doc, from, from + 5))); view.focus(); });
  await ribbon("Review", "New Comment");
  await office.type("Checked");
  await evaluate(async () => { await sleep(200); [...editor.canvasWrapper.querySelectorAll("button")].find(item => item.textContent.trim() === "Comment").click(); await sleep(600); });
  await ribbon("Review", "Track Changes");
  await evaluate(async () => { const view = editor.editorView(); let at = 0; view.state.doc.descendants((node, position) => { if (!at && node.isText) at = position; }); view.dispatch(view.state.tr.insertText("Tracked ", at)); await sleep(600); });
  await check("Track Changes shows that it is on", async () => assert.equal(await evaluate(() => editor.ribbonBar.trackButton.getAttribute("aria-pressed")), "true"));
  await check("saved", async () => assert.equal(await evaluate(async () => { app.showDialog = async () => true; return app.saveActiveFile(); }), true));
  const saved = ZipPackage.open(new Uint8Array(await readFile(at("print.docx")))), xml = await saved.text("word/document.xml");
  await check("the page setup is in the file", () => assert.match(xml, /<w:pgSz[^>]*w:orient="landscape"/u));
  await check("the comment carries the person's display name", async () => assert.match(await saved.text("word/comments.xml") || "", /w:author="Sample Person"/u));
  await check("the comment is in the file", async () => assert.match(await saved.text("word/comments.xml") || "", /Checked/u));
  await check("the tracked change is in the file", () => assert.match(xml, /<w:ins [^>]*>.*?Tracked/su));

  const answered = await evaluate(async file => {
    const id = app.activeTabId;
    app.newUntitledTab("picker");
    await app.closeTab(id);
    await show(file);
    const [comment] = editor.editorApi.getComments(), clean = app.currentTab.dirty;
    editor.editorApi.resolveComment(comment.id);
    await sleep(500);
    return [comment.done ?? false, clean, app.currentTab.dirty, await app.saveActiveFile()];
  }, at("print.docx"));
  await check("reopened, the comment is there, and settling it is an unsaved change", () => assert.deepEqual(answered, [false, false, true, true]));
  const settled = ZipPackage.open(new Uint8Array(await readFile(at("print.docx"))));
  await check("the settled comment is in the file once, marked as done", async () => {
    assert.equal((await settled.text("word/comments.xml")).match(/<w:comment /gu).length, 1);
    assert.match(await settled.text("word/commentsExtended.xml"), /w15:done="1"/u);
    assert.equal((await settled.text("word/_rels/document.xml.rels")).match(/relationships\/comments"/gu).length, 1);
  });

  await evaluate(file => show(file), at("print.xlsx"));
  const sheet = await printed();
  await writeFile(at("printed-sheet.pdf"), sheet.pdf);
  await check("a sheet prints its cells as they look", () => { assert.ok(sheet.pages >= 1); assert.match(sheet.html, /<td/u); assert.doesNotMatch(sheet.html, /undefined|NaN|\[object/u); });
  await writeFile(at("two-pages.pdf"), letter.pdf);
  await evaluate(file => show(file), at("two-pages.pdf"));
  const pdf = await printed();
  await check("a PDF prints every page", () => assert.equal(pdf.pages, count));
  await check("nothing was asked from another server, also not for the document's fonts", async () => assert.deepEqual(await evaluate(() => performance.getEntriesByType("resource").map(entry => entry.name).filter(name => /^https?:/u.test(name) && !name.startsWith(location.origin))), []));
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message}`); } finally { await office.close(); }
process.exitCode = failed ? 1 : 0;
