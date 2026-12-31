import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { defineLists, listKinds, settleLists } from "../src/client/components/writer/WriterLists.js";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";

// The editor starts every bullet list as number 1 and every numbered list as number 2, whatever these are in the document.

const level = (ilvl, numFmt) => ({ ilvl, numFmt });
/** 1: bullets. 2: numbers with bullets on the second level. 3: a list whose levels are defined elsewhere. */
const numbering = { abstractNums: [{ abstractNumId: 0, levels: [level(0, "bullet")] }, { abstractNumId: 1, levels: [level(0, "decimal"), level(1, "bullet")] }, { abstractNumId: 2, levels: [] }],
  nums: [{ numId: 1, abstractNumId: 1 }, { numId: 2, abstractNumId: 0 }, { numId: 3, abstractNumId: 2 }] };

function view(...lines) {
  const nodes = lines.map(([numId, ilvl, listIsBullet]) => ({ attrs: { numPr: numId === null ? null : { numId, ilvl }, listIsBullet } }));
  const changes = [];
  const tr = { meta: {}, setMeta(name, value) { this.meta[name] = value; return this; }, setNodeMarkup(position, _type, attrs) { changes.push([position, attrs.numPr.numId, attrs.numPr.ilvl]); return this; } };
  let dispatched = 0;
  return { changes, tr, get dispatched() { return dispatched; }, state: { tr, doc: { descendants: visit => nodes.forEach((node, index) => visit(node, index)) } }, dispatch() { dispatched += 1; } };
}

test("a new list whose number means something else gets a number of its own, outside the undo history", () => {
  const added = new Map(), editor = view([1, 0, true], [2, 0, false], [2, 1, false]);
  settleLists(editor, listKinds(numbering), added);
  assert.deepEqual(editor.changes, [[0, 4, 0], [1, 5, 0]]);
  assert.deepEqual([...added], [[4, true], [5, false]]);
  assert.equal(editor.tr.meta.addToHistory, false);
});

test("lists that were in the document are never touched, nested and linked ones included", () => {
  const editor = view([1, 0, false], [1, 1, true], [2, 0, true], [3, 0, false], [9, 0, true], [null, 0, null]);
  settleLists(editor, listKinds(numbering), new Map());
  assert.deepEqual(editor.changes, []);
  assert.equal(editor.dispatched, 0);
});

test("the definitions are added to the file, with or without lists of its own, and only once", async () => {
  for (const name of ["plain-lines.docx", "plain-lines-no-lists.docx"]) {
    const source = new Uint8Array(await readFile(new URL(`./fixtures/foreign/${name}`, import.meta.url)));
    assert.equal(await defineLists(source, new Map()), source);
    const added = new Map([[21, true], [22, false]]);
    const bytes = await defineLists(await defineLists(source, added), added);
    const zip = ZipPackage.open(bytes);
    await zip.verify();
    const xml = await zip.text("word/numbering.xml");
    for (const [number, format] of [[21, "bullet"], [22, "decimal"]]) {
      const uses = [...xml.matchAll(new RegExp(`<w:num w:numId="${number}"><w:abstractNumId w:val="(\\d+)"`, "gu"))];
      assert.equal(uses.length, 1, name);
      assert.match(xml, new RegExp(`<w:abstractNum w:abstractNumId="${uses[0][1]}"><w:multiLevelType[^>]*/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"`, "u"));
    }
    assert.ok(xml.lastIndexOf("<w:abstractNum ") < xml.search(/<w:num[ >]/u), "definitions come before their first use");
    assert.match(await zip.text("[Content_Types].xml"), /\/word\/numbering\.xml/u);
    assert.equal([...(await zip.text("word/_rels/document.xml.rels")).matchAll(/relationships\/numbering"/gu)].length, 1);
  }
});

test("the ribbon's commands go to the editor itself, so they reach the file and can be undone", async () => {
  const calls = [], adapter = Object.create(WriterEngineAdapter.prototype);
  adapter.editorApi = { executeCommand: async (...call) => { calls.push(call); return true; } };
  for (const command of [["bold"], ["italic"], ["underline"], ["justifyCenter"], ["hiliteColor", "#fef08a"], ["foreColor", "#c00000"], ["insertUnorderedList"], ["insertOrderedList"], ["formatBlock", "<h2>"]]) {
    assert.equal(await adapter.execFormatting(...command), true, command[0]);
  }
  assert.deepEqual(calls, [["toggleBold", undefined], ["toggleItalic", undefined], ["toggleUnderline", undefined], ["setAlignment", "center"], ["setHighlight", "yellow"], ["setTextColor", { rgb: "C00000" }],
    ["toggleBulletList", undefined], ["toggleNumberedList", undefined], ["applyStyle", "Heading2"]]);
});
