// A heading looks like one as soon as it is chosen, in the saved file, and after opening it again: in a document that
// defines headings, in a new one, and in one that doesn't define them. Back to normal text, nothing of it stays.
// Usage: node styles.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { paragraph, smallDocx } from "../../small-docx.mjs";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
const at = name => path.join(folder, name);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 600)}`); } };
const part = async (name, inside) => (await ZipPackage.open(new Uint8Array(await readFile(at(name))))).text(inside);

/** Runs in the page: a line as it is painted (weight and size) and the space around it. */
const helpers = () => {
  window.lineAt = index => { const text = app.openEdits.view.state.doc.child(index).textContent; return [...app.canvasHost.querySelectorAll(".layout-paragraph")].find(item => item.getClientRects().length && item.textContent === text); };
  window.look = async index => {
    let before, now;
    do { before = now; await sleep(400); const line = lineAt(index), span = line && [...line.querySelectorAll("span")].find(item => item.textContent && !item.children.length); const style = span && getComputedStyle(span), { spaceBefore, spaceAfter } = app.openEdits.view.state.doc.child(index).attrs; now = JSON.stringify([style?.fontWeight, style?.fontSize, spaceBefore || 0, spaceAfter || 0]); } while (now !== before);
    return JSON.parse(now);
  };
  window.choose = async (index, tag) => {   // the list in the ribbon
    const { view } = app.openEdits, { doc } = view.state;
    let start = 1; for (let child = 0; child < index; child += 1) start += doc.child(child).nodeSize;
    view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(doc, start, start + doc.child(index).nodeSize - 2)));
    await app.activeWriterAdapter().execFormatting("formatBlock", `<${tag}>`);
  };
  window.again = async file => { app.newUntitledTab("picker"); await app.closeTab(app.documentTabs.find(tab => tab.path === file).id); await app.openDocumentFile({ path: file }); await until(() => app.openEdits); };
};

try {
  await evaluate(startOffice);
  await evaluate(helpers);
  await copyFile(at("plain-lines.docx"), at("defined.docx"));
  await writeFile(at("bare.docx"), await smallDocx(paragraph("One") + paragraph("Two")));
  for (const [name, isBig] of [["defined.docx", "17.3333px"], ["bare.docx", "20px"], ["new.docx", "20px"]]) {
    await evaluate(async (file, isNew) => { if (isNew) app.newUntitledTab("writer", { initialText: "One\nTwo" }); else await app.openDocumentFile({ path: file }); await until(() => app.openEdits); }, at(name), name === "new.docx");
    const plain = await evaluate(() => look(1));
    const heading = await evaluate(async () => { await choose(1, "h2"); return look(1); });
    expect(`${name}: a heading looks like one at once`, [plain[0], ...heading.slice(0, 2)], ["400", "700", isBig]);
    expect(`${name}: saved`, await evaluate((file, isNew) => (isNew ? app.saveDocumentAs({ path: file }) : app.saveDocument({})).then(done => done.verification.passed, error => error.code), at(name), name === "new.docx"), true);
    expect(`${name}: the file says what a heading looks like`, [/<w:pStyle w:val="Heading2"\/>/u.test(await part(name, "word/document.xml")), (await part(name, "word/styles.xml")).split('w:styleId="Heading2"').length - 1], [true, 1]);
    expect(`${name}: the same after opening it again`, await evaluate(async file => { await again(file); return look(1); }, at(name)), heading);
    expect(`${name}: normal text again, with nothing left of the heading`, (await evaluate(async () => { await choose(1, "p"); return look(1); })).slice(0, 2), plain.slice(0, 2));
    await evaluate(() => app.saveDocument({}));
    expect(`${name}: also in the file`, /<w:p[ >](?:(?!<\/w:p>).)*(?:Heading2|<w:b\/>)/su.test((await part(name, "word/document.xml")).match(/<w:p[ >].*?<\/w:p>/gsu)[1]), false);
  }
  // the look of a paragraph that came from a file, changed here
  const spacing = '<w:pPr><w:spacing w:before="0" w:after="200" w:line="276" w:lineRule="auto"/></w:pPr>';
  await writeFile(at("spaced.docx"), await smallDocx(`<w:p>${spacing}<w:r><w:t>One</w:t></w:r></w:p><w:p>${spacing}<w:r><w:t>Two</w:t></w:r></w:p>`));
  const set = await evaluate(async file => {
    await app.openDocumentFile({ path: file }); await until(() => app.openEdits);
    const { view } = app.openEdits;
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...view.state.doc.child(0).attrs, lineSpacing: 480, spaceAfter: 0, indentLeft: 720 }));
    await app.saveDocument({}); await again(file);
    return [0, 1].map(index => { const { lineSpacing, spaceAfter, indentLeft } = app.openEdits.view.state.doc.child(index).attrs; return [lineSpacing, spaceAfter, indentLeft ?? null]; });
  }, at("spaced.docx"));
  expect("line spacing, space and indent of a paragraph from a file are saved, and the others stay", set, [[480, 0, 720], [276, 200, null]]);
  const styled = await evaluate(async file => { await choose(1, "h2"); const now = await look(1); await app.saveDocument({}); await again(file); return [now, await look(1)]; }, at("spaced.docx"));
  expect("a heading takes the place of the paragraph's own spacing, also in the file", styled[1], styled[0]);
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message.slice(0, 600)}`); } finally { await close(); }
process.exitCode = failed ? 1 : 0;
