// Page and column breaks stay where they are, and add no empty line, however often a file is saved and opened again.
// Usage: node breaks.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { paragraph, smallDocx, table } from "../../small-docx.mjs";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 900)}`); } };
const broken = (before, kind, after, props = "") => `<w:p>${props}${before ? `<w:r><w:t>${before}</w:t></w:r>` : ""}<w:r><w:br w:type="${kind}"/></w:r>${after ? `<w:r><w:t>${after}</w:t></w:r>` : ""}</w:p>`;
const section = '<w:pPr><w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:pPr>';
const DOCUMENTS = {
  "a break behind the words": [paragraph("one") + broken("two", "page", "") + paragraph("three"), ["one", "two", "page", "three"]],
  "a break before the words": [paragraph("one") + broken("", "page", "two") + paragraph("three"), ["one", "page", "two", "three"]],
  "a break alone in its paragraph": [paragraph("one") + broken("", "page", "") + paragraph("two"), ["one", "", "page", "two"]],
  "a column break": [paragraph("one") + broken("two", "column", "") + paragraph("three"), ["one", "two", "column", "three"]],
  "a break between two words": [paragraph("one") + broken("two", "page", "three") + paragraph("four"), ["one", "two", "page", "three", "four"]],
  "two breaks between words": [`<w:p><w:r><w:t>one</w:t><w:br w:type="page"/><w:t>two</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:br w:type="column"/><w:t>three</w:t></w:r></w:p>`, ["one", "page", "two", "column", "three"]],
  "two breaks in a row": [`<w:p><w:r><w:t>one</w:t><w:br w:type="page"/><w:br w:type="page"/><w:t>two</w:t></w:r></w:p>`, ["one", "page", "", "page", "two"]],
  "a break inside a commented, inserted text": [`<w:p><w:bookmarkStart w:id="1" w:name="a"/><w:bookmarkEnd w:id="1"/><w:ins w:id="5" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>one</w:t><w:br w:type="page"/><w:t>two</w:t></w:r></w:ins></w:p>`, ["one", "page", "two"]],
  "a break behind a table": [table([["cell"]], [5000]) + broken("", "page", "two"), ["cell", "", "page", "two"]],
  "a break where a new section begins": [`<w:p>${section}<w:r><w:t>one</w:t></w:r></w:p>${broken("", "page", "two")}${paragraph("three")}`, ["one", "", "page", "two", "three"], ["one", "page", "two", "three"]],
};
// Places a break can hide in. Not every one of them can be cut in two: then the break is told as a loss before anything is saved.
const PAGE = '<w:br w:type="page"/>', LINE = "<w:br/>";
const inside = (start, end, text = `<w:r><w:t>two</w:t><w:br w:type="page"/><w:t>three</w:t></w:r>`) => paragraph("one") + `<w:p>${start}${text}${end}</w:p>` + broken("four", "page", "five");
const by = 'w:id="7" w:author="A" w:date="2026-01-01T00:00:00Z"', field = kind => `<w:r><w:fldChar w:fldCharType="${kind}"/></w:r>`;
const HIDDEN = {
  "a content control in the line": inside('<w:sdt><w:sdtPr><w:alias w:val="Name"/></w:sdtPr><w:sdtContent>', "</w:sdtContent></w:sdt>"),
  "a content control around paragraphs": paragraph("one") + `<w:sdt><w:sdtContent>${broken("two", "page", "three")}</w:sdtContent></w:sdt>` + broken("four", "page", "five"),
  "a link": inside('<w:hyperlink w:anchor="a">', "</w:hyperlink>"),
  "a content control in a link": inside('<w:hyperlink w:anchor="a"><w:sdt><w:sdtContent>', "</w:sdtContent></w:sdt></w:hyperlink>"),
  "a field": inside(`${field("begin")}<w:r><w:instrText xml:space="preserve"> QUOTE x </w:instrText></w:r>${field("separate")}`, field("end")),
  "a simple field": inside('<w:fldSimple w:instr=" QUOTE x ">', "</w:fldSimple>"),
  "an inserted text": inside(`<w:ins ${by}>`, "</w:ins>"),
  "a deleted text": inside(`<w:del ${by}>`, "</w:del>", '<w:r><w:delText>two</w:delText><w:br w:type="page"/><w:delText>three</w:delText></w:r>'),
  "a text moved here": inside(`<w:moveTo ${by}>`, "</w:moveTo>"),
  "a smart tag": inside('<w:smartTag w:uri="u" w:element="e">', "</w:smartTag>"),
  "a table": table([[broken("two", "page", "three")]], [5000]) + broken("four", "page", "five"),
};
const read = file => evaluate(async path => {
  await app.openDocumentFile({ path });
  const adapter = app.tabAdapters.get(app.currentTab.id), parts = [];
  await until(() => adapter.editorView().state.doc.textContent);
  adapter.editorView().state.doc.forEach(node => parts.push(node.type.name === "pageBreak" ? node.attrs.breakType : node.textContent));
  return parts;
}, file);
const saveAs = file => evaluate(async path => {
  const view = app.tabAdapters.get(app.currentTab.id).editorView();
  view.dispatch(view.state.tr.insertText("!", view.state.doc.content.size - 1));   // a change, so that the whole text is written
  await app.saveDocumentAs({ path });
  await app.closeDocument({ tabId: app.currentTab.id, discardChanges: true, document: app.officeState().tabs.find(({ id }) => id === app.currentTab.id).document });
}, file);
const breaks = async file => [...(await (await ZipPackage.open(new Uint8Array(await readFile(file)))).text("word/document.xml")).matchAll(/<w:br [^>]*w:type="(page|column)"/gu)].map(match => match[1]);
const allBreaks = async file => ((await ZipPackage.open(new Uint8Array(await readFile(file))).text("word/document.xml")).match(/<w:br[\s/>]/gu) || []).length;

try {
  await evaluate(startOffice);
  for (const [number, [name, [body, settled, first = settled]]] of Object.entries(DOCUMENTS).entries()) {
    const file = round => path.join(folder, `breaks-${number}-${round}.docx`), seen = [];
    await writeFile(file(0), await smallDocx(body));
    for (let round = 0; round < 4; round += 1) {
      seen.push((await read(file(round))).map(words => words.replace(/!+$/u, "")));
      if (round < 3) await saveAs(file(round + 1));
    }
    const kinds = await breaks(file(3));
    check(`${name}: read, and the same after three saves`, () => assert.deepEqual([seen, kinds], [[first, settled, settled, settled], settled.filter(part => part === "page" || part === "column")]));
  }
  const all = Object.entries(HIDDEN).flatMap(([name, body]) => [[`a page break in ${name}`, body, "breaks"], [`a line break in ${name}`, body.replaceAll(PAGE, LINE), "lines"]]);
  for (const [number, [name, body, kind]] of all.entries()) {
    const from = path.join(folder, `hidden-${number}.docx`), to = path.join(folder, `hidden-${number}-saved.docx`);
    await writeFile(from, await smallDocx(body));
    await read(from);
    const told = await evaluate(async () => { const adapter = app.tabAdapters.get(app.currentTab.id); await until(() => adapter.losses); return adapter.losses; });
    await saveAs(to);
    const lost = (await allBreaks(from)) - (await allBreaks(to)), said = told.find(item => item.kind === kind)?.count || 0;
    check(`${name} ${lost ? "is told as lost" : "stays"}`, () => assert.equal(said, lost));
  }
  const names = "http://schemas.openxmlformats.org/", part = "application/vnd.openxmlformats-officedocument.wordprocessingml", run = (text, mark = "") => `<w:r><w:t>${text}</w:t>${mark}</w:r>`;
  const commented = await smallDocx(`<w:p>${run("one")}<w:commentRangeStart w:id="3"/>${run("two", '<w:br w:type="page"/>')}${run("three")}<w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r>${run("four")}</w:p>`, {
    "[Content_Types].xml": `<Types xmlns="${names}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${part}.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="${part}.comments+xml"/></Types>`,
    "word/_rels/document.xml.rels": `<Relationships xmlns="${names}package/2006/relationships"><Relationship Id="rId1" Type="${names}officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>`,
    "word/comments.xml": `<w:comments xmlns:w="${names}wordprocessingml/2006/main"><w:comment ${by.replace('"7"', '"3"')}><w:p><w:r><w:t>remark</w:t></w:r></w:p></w:comment></w:comments>`,
  });
  const comment = number => path.join(folder, `comment-${number}.docx`), seen = [];
  await writeFile(comment(0), commented);
  for (let round = 0; round < 4; round += 1) {
    const parts = await read(comment(round));
    const marked = await evaluate(async () => {
      const adapter = app.tabAdapters.get(app.currentTab.id), words = [];
      adapter.editorView().state.doc.descendants(node => { if (node.isText && node.marks.some(({ type }) => type.name === "comment")) words.push(node.text); });
      await until(() => adapter.losses);
      return [words, await adapter.losses];
    });
    seen.push([parts.map(words => words.replace(/!+$/u, "")), ...marked]);
    if (round < 3) await saveAs(comment(round + 1));
  }
  const zip = ZipPackage.open(new Uint8Array(await readFile(comment(3)))), remarks = await zip.text("word/comments.xml");
  check("a comment that spans a break keeps its words, its remark and the break", () => assert.deepEqual([seen, (remarks.match(/<w:comment\s/gu) || []).length, remarks.includes("remark")], [Array(4).fill([["onetwo", "page", "threefour"], ["two", "three"], []]), 1, true]));
} finally { await close(); }
process.exitCode = failed ? 1 : 0;
