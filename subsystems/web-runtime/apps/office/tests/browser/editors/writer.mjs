// Every Writer formatting command, in the real editor: it reaches the saved file, one undo takes exactly it back, and the
// reopened document looks the same. Usage: node writer.mjs <page address> <devtools address> <document>
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, file] = process.argv.slice(2);
/** One line of the document for each command, and what the saved paragraph must contain (for a list: what its number means in the file). */
const COMMANDS = [
  ["bold", null, /<w:b(?: w:val="(?:1|true)")?\/>/u], ["italic", null, /<w:i(?: w:val="(?:1|true)")?\/>/u], ["underline", null, /<w:u w:val="single"/u],
  ["justifyCenter", null, /<w:jc w:val="center"/u], ["justifyRight", null, /<w:jc w:val="(?:right|end)"/u], ["hiliteColor", "#fef08a", /<w:highlight w:val="yellow"/u],
  ["foreColor", "#c00000", /<w:color w:val="C00000"/iu], ["insertUnorderedList", null, "bullet"], ["insertOrderedList", null, "decimal"], ["formatBlock", "<h2>", /<w:pStyle w:val="Heading2"/u]
];

const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
try {
  await evaluate(startOffice);
  const steps = await evaluate(async (file, commands) => {
    window.openFile = async () => {
      const tab = await until(() => { const found = app.documentTabs.find(item => item.path === file); if (found) return found; app.loadFile(file); return null; });
      if (!app.tabAdapters.has(tab.id)) app.mountEditor();
      return until(() => { const writer = app.tabAdapters.get(tab.id); return writer?.canExportDocx() && writer.editorApi.getEditorRef()?.getView?.() && writer; });
    };
    const writer = await openFile();
    const view = () => writer.editorApi.getEditorRef().getView();
    /** What a person sees of a line: its place and style, and the look of its words. */
    window.look = (from, index) => {
      const { formatting = {}, listRendering, content } = from.currentDocument.package.document.content[index];
      const node = from.editorApi.getEditorRef().getView().state.doc.child(index);
      return JSON.stringify([formatting.alignment, formatting.styleId, formatting.numPr ? node.attrs.listIsBullet ?? listRendering?.isBullet : null, (content || []).map(({ formatting: run = {}, content: parts }) =>
        [Boolean(run.bold), Boolean(run.italic), run.underline?.style, run.highlight, run.color?.rgb, run.fontSize, run.fontFamily?.ascii, parts.map(part => part.text)])]);
    };
    window.line = (from, index) => { const { formatting, listRendering, content } = from.currentDocument.package.document.content[index]; return JSON.stringify([formatting, listRendering?.isBullet, (content || []).map(run => [run.type, run.formatting, run.content])]); };
    /** The state after the editor has reported its last change: the same twice in a row. */
    const settled = async index => { let before; for (let now = line(writer, index); now !== before; now = line(writer, index)) { before = now; await sleep(400); } return before; };
    // Words typed right before a save, as with Ctrl+S after the last letter: the first change after opening.
    const type = (text, position) => view().dispatch(view().state.tr.insertText(text, position(view().state.doc)));
    const lastLine = commands.length - 1;
    type("Quick ", () => 1);
    const quick = [await app.saveActiveFile()];
    await settled(0);
    type(" later", doc => doc.content.size - 1);
    await settled(lastLine);
    quick.push(await app.saveActiveFile());
    window.quickFile = Array.from(new Uint8Array(await (await fetch(`/api/files/stream?path=${encodeURIComponent(file)}`)).arrayBuffer()));
    const steps = [];
    for (const [index, [command, value]] of commands.entries()) {
      let start = 1;
      for (let child = 0; child < index; child += 1) start += view().state.doc.child(child).nodeSize;
      const { state } = view();
      view().dispatch(state.tr.setSelection(state.selection.constructor.create(state.doc, start, start + state.doc.child(index).nodeSize - 2)));
      view().focus();
      const before = await settled(index);
      await writer.execFormatting(command, value ?? undefined);
      const formatted = await settled(index);
      writer.undo();
      const undone = await settled(index);
      writer.redo();
      steps.push({ command, changed: formatted !== before, undone: undone === before, redone: await settled(index) === formatted });
    }
    window.kept = commands.map((_, index) => look(writer, index));
    return { quick, quickFile, steps, saved: await app.saveActiveFile() };
  }, file, COMMANDS.map(([command, value]) => [command, value]));

  const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); } };
  const quickText = await ZipPackage.open(new Uint8Array(steps.quickFile)).text("word/document.xml");
  check("words typed right before a save are still in the file after the next save", () => assert.deepEqual([steps.quick, /Quick/u.test(quickText), /later/u.test(quickText)], [[true, true], true, true]));
  check("saved", () => assert.equal(steps.saved, true));
  const saved = ZipPackage.open(new Uint8Array(await readFile(file)));
  const xml = await saved.text("word/document.xml"), numbering = await saved.text("word/numbering.xml") || "";
  const listFormat = paragraph => {
    const number = /<w:numId w:val="(\d+)"/u.exec(paragraph)?.[1];
    const definition = new RegExp(`<w:num [^>]*w:numId="${number}"[^>]*>\\s*<w:abstractNumId w:val="(\\d+)"`, "u").exec(numbering)?.[1];
    return new RegExp(`<w:abstractNum [^>]*w:abstractNumId="${definition}".*?<w:numFmt w:val="(\\w+)"`, "su").exec(numbering)?.[1];
  };
  const paragraphs = xml.match(/<w:p[ >].*?<\/w:p>/gsu);
  for (const [index, [command, , expected]] of COMMANDS.entries()) {
    const step = steps.steps[index];
    check(`${command} changes the line, one undo takes it back, redo brings it again`, () => assert.deepEqual(step, { command, changed: true, undone: true, redone: true }));
    check(`${command} is in the saved file`, () => typeof expected === "string" ? assert.equal(listFormat(paragraphs[index]), expected) : assert.match(paragraphs[index], expected));
  }
  const reopened = await evaluate(async () => {
    const id = app.activeTabId;
    app.newUntitledTab("picker");
    await app.closeTab(id);
    const writer = await openFile();
    return kept.map((before, index) => [before, look(writer, index)]);
  });
  for (const [index, [before, after]] of reopened.entries()) check(`${COMMANDS[index][0]} looks the same after reopening`, () => assert.equal(after, before));
} finally {
  await close();
}
process.exitCode = failed ? 1 : 0;
