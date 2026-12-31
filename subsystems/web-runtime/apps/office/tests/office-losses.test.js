import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js.transpiled.mjs";
import { LOSS_TEXTS, findLosses, lossLines } from "../src/client/core/DocumentLosses.js";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { SheetsEngineAdapter } from "../src/client/components/sheets/SheetsEngineAdapter.js";
import { PdfEngineAdapter } from "../src/client/components/pdf/PdfEngineAdapter.js";
import { ZipPackage } from "../src/client/core/ZipPackage.js";
import { createOfficeFixture } from "./office-fixture.mjs";
import { paragraph, smallDocx, textBoxes } from "./small-docx.mjs";

// A file is never replaced by one that holds less without a deliberate yes, and then the original stays beside it. The
// editor is a stand-in that exports what the test gives it; the app, the comparison and the file service are the real ones.

const plain = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key] ?? "");
const BOXES = ["Board", "Kitchen", "Garden", "Office"];
const FULL = await smallDocx(paragraph("Before") + textBoxes(BOXES) + paragraph("After"));
const ONE_LEFT = await smallDocx(paragraph("Before") + textBoxes(BOXES.slice(0, 1)) + paragraph("After"));
const LINES = "3 text boxes with their text";

test("parts of a kind are counted: 3 of 4 text boxes gone is said, with their text", async () => {
  assert.deepEqual(await findLosses(FULL, FULL), []);
  assert.deepEqual(await findLosses(FULL, ONE_LEFT), [{ kind: "boxesWithText", count: 3 }]);
  assert.deepEqual(lossLines(await findLosses(FULL, ONE_LEFT), plain), [LINES]);
  assert.deepEqual(lossLines([{ kind: "boxesWithText", count: 1 }], plain), ["1 text box with its text"]);
});

test("a text box whose text stays in the document loses only its frame", async () => {
  const flat = await smallDocx(paragraph("Before") + BOXES.map(paragraph).join("") + paragraph("After"));
  assert.deepEqual(await findLosses(FULL, flat), [{ kind: "boxes", count: 4 }]);
});

test("text is compared word by word; how it is written in the file does not matter", async () => {
  const before = await smallDocx(`${paragraph("Tom & Ann's \"plan\"")}<w:p><w:r><w:t>one</w:t><w:tab/><w:t>two</w:t></w:r></w:p><w:p><w:r><w:t>well</w:t><w:noBreakHyphen/><w:t>known</w:t></w:r><w:r><w:sym w:font="Symbol" w:char="F0B7"/></w:r></w:p>`);
  const same = await smallDocx("<w:p><w:r><w:t>Tom &amp; Ann&apos;s &quot;pl</w:t></w:r><w:r><w:t>an&#34;</w:t></w:r></w:p><w:p><w:r><w:t>onetwo</w:t></w:r></w:p><w:p><w:r><w:t>well-known·</w:t></w:r></w:p><w:p><w:r><w:tab/></w:r></w:p>");
  assert.deepEqual(await findLosses(before, same), []);
  assert.deepEqual(await findLosses(await smallDocx(paragraph("one two two three")), await smallDocx(paragraph("one two"))), [{ kind: "words", count: 2 }]);
});

test("each kind of content is counted; deleted text and field instructions are no text", async () => {
  const link = '<w:hyperlink r:id="x"><w:r><w:t>here</w:t></w:r></w:hyperlink>', field = '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>PAGE</w:instrText><w:fldChar w:fldCharType="end"/></w:r>', removed = '<w:del w:id="1" w:author="a"><w:r><w:delText>old</w:delText></w:r></w:del>';
  const rich = await smallDocx(`<w:p>${link}${field}${removed}</w:p><w:tbl><w:tr><w:tc>${paragraph("cell")}</w:tc></w:tr></w:tbl><w:sdt><w:sdtContent>${paragraph("Name")}</w:sdtContent></w:sdt>`);
  const poor = await smallDocx(paragraph("here") + paragraph("cell") + paragraph("Name"));
  assert.deepEqual(await findLosses(rich, poor), [{ kind: "tables", count: 1 }, { kind: "changes", count: 1 }, { kind: "controls", count: 1 }, { kind: "fields", count: 1 }, { kind: "links", count: 1 }]);
});

test("a comparison that fails is a loss, never 'nothing is lost'", async () => {
  assert.equal((await findLosses(FULL, new Uint8Array([1, 2, 3])))[0].kind, "unchecked");
  const broken = await ZipPackage.open(FULL).toBytes(), at = broken.length >> 1;
  broken[at] ^= 0xff; broken[at + 1] ^= 0xff; broken[at + 2] ^= 0xff;
  assert.notDeepEqual(await findLosses(broken, FULL), []);
});

async function workbook(parts, sheets = 2) {
  const zip = new ZipPackage();
  for (const name of ["xl/workbook.xml", ...Array.from({ length: sheets }, (_, index) => `xl/worksheets/sheet${index + 1}.xml`), ...parts]) zip.set(name, "<x/>");
  return zip.toBytes();
}
test("a workbook's and a presentation's charts, pictures, pivot tables, tables, comments and macros are counted, also when a sheet was deleted", async () => {
  const parts = ["xl/charts/chart1.xml", "xl/charts/chart2.xml", "xl/media/image1.png", "xl/pivotTables/pivotTable1.xml", "xl/tables/table1.xml", "xl/slicers/slicer1.xml", "xl/vbaProject.bin"], full = await workbook(parts, 3);
  const lost = [{ kind: "tables", count: 1 }, { kind: "pictures", count: 1 }, { kind: "charts", count: 1 }, { kind: "pivots", count: 1 }, { kind: "macros", count: 1 }];
  assert.deepEqual(await findLosses(full, await workbook(["xl/charts/chart1.xml"], 3)), lost);
  assert.deepEqual(await findLosses(full, await workbook(["xl/charts/chart1.xml"], 2)), lost, "a deleted sheet hides nothing");
  assert.deepEqual(await findLosses(full, await workbook(parts, 2)), [], "the deleted sheet itself is no loss");
  assert.equal((await findLosses(full, await workbook(parts.filter(name => !name.includes("slicer")), 3)))[0].kind, "other");
  const noted = async number => { const zip = ZipPackage.open(full); zip.set("xl/comments1.xml", `<comments>${"<comment ref=\"A1\"/>".repeat(number)}</comments>`); return zip.toBytes(); };
  assert.deepEqual(await findLosses(await noted(3), await noted(1)), [{ kind: "comments", count: 2 }]);
  const slides = async names => { const zip = new ZipPackage(); for (const name of ["ppt/presentation.xml", ...names]) zip.set(name, "<x/>"); return zip.toBytes(); };
  assert.deepEqual(await findLosses(await slides(["ppt/media/a.png", "ppt/media/b.png"]), await slides(["ppt/media/a.png"])), [{ kind: "pictures", count: 1 }]);
});

test("fewer of anything is a loss, not only none of it; runs of text that were joined are none", async () => {
  const shape = '<w:p><w:r><w:drawing><wps:wsp><wps:spPr/></wps:wsp></w:drawing></w:r></w:p>', old = '<w:p><w:r><w:pict><v:oval/></w:pict></w:r></w:p>', part = "<w:p><w:pPr><w:sectPr/></w:pPr></w:p>", mark = '<w:bookmarkStart w:id="1" w:name="a"/><w:bookmarkEnd w:id="1"/>';
  const lost = async (xml, was, is) => findLosses(await smallDocx(paragraph("x") + xml.repeat(was)), await smallDocx(paragraph("x") + xml.repeat(is)));
  assert.deepEqual(await lost(shape, 10, 1), [{ kind: "shapes", count: 9 }]);
  assert.deepEqual(await lost(old, 3, 1), [{ kind: "shapes", count: 2 }]);
  assert.deepEqual(await lost(part, 3, 1), [{ kind: "sections", count: 2 }]);
  assert.deepEqual(await lost(mark, 9, 1), [{ kind: "bookmarks", count: 8 }]);
  assert.equal((await lost("<w:p><w:pPr><w:framePr/></w:pPr></w:p>", 4, 1))[0].kind, "other");
  // the same drawing written a second time for older programs: writing it once is no loss, losing it is
  const twice = old => `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:wsp><wps:spPr/></wps:wsp></w:drawing></mc:Choice>${old}</mc:AlternateContent></w:r></w:p>`, both = twice("<mc:Fallback><w:pict><v:oval/></w:pict></mc:Fallback>");
  assert.deepEqual(await findLosses(await smallDocx(both), await smallDocx(twice(""))), []);
  assert.deepEqual(await findLosses(await smallDocx(both + both), await smallDocx(both)), [{ kind: "shapes", count: 1 }]);
  const run = text => `<w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r>`;
  assert.deepEqual(await findLosses(await smallDocx(`<w:p>${run("a")}${run("b")}</w:p>`), await smallDocx(`<w:p>${run("ab")}</w:p>`)), []);
});

test("a page, column or line break that is gone is said, also when others are left", async () => {
  const broken = kind => `<w:p><w:r><w:t>a</w:t><w:br w:type="${kind}"/><w:t>b</w:t></w:r></w:p>`, whole = "<w:p><w:r><w:t>a</w:t></w:r></w:p><w:p><w:r><w:t>b</w:t></w:r></w:p>";
  const before = await smallDocx(broken("page") + broken("column") + broken("page"));
  const found = await findLosses(before, await smallDocx(broken("page") + whole + whole));
  assert.deepEqual(found, [{ kind: "breaks", count: 2 }]);
  assert.deepEqual(lossLines(found, plain), ["2 page and column breaks"]);
  assert.deepEqual(await findLosses(before, before), []);
  const line = mark => `<w:p><w:r><w:t>a</w:t>${mark}<w:t>b</w:t></w:r></w:p>`, two = await smallDocx(line("<w:br/>") + line("<w:cr/>"));
  assert.deepEqual(await findLosses(two, await smallDocx(line("<w:br/>") + line(""))), [{ kind: "lines", count: 1 }]);
  assert.deepEqual(await findLosses(two, await smallDocx(line('<w:br w:type="textWrapping"/>').repeat(2))), [], "another way to write it is no loss");
});

test("a document with other names for its parts is compared by their meaning, or counts as not compared", async () => {
  const renamed = async (from, to) => { const zip = ZipPackage.open(FULL); zip.set("word/document.xml", (await zip.text("word/document.xml")).replace(from, to)); return zip.toBytes(); };
  const other = await renamed(/(<\/?|\s|xmlns:)w([:=])/gu, "$1ns0$2"), bare = await renamed(/(<\/?)w:|xmlns:w(?==)/gu, (_, open) => open ?? "xmlns");
  assert.deepEqual(await findLosses(other, FULL), []);
  assert.deepEqual(await findLosses(other, ONE_LEFT), [{ kind: "boxesWithText", count: 3 }]);
  assert.equal((await findLosses(bare, await smallDocx("")))[0].kind, "unchecked");
});

test("the editors answer from the comparison: Writer, spreadsheets, PDF", async () => {
  const adapter = (type, values) => Object.assign(Object.create(type.prototype), { t: plain, log: { warn() {} } }, values);
  const writer = adapter(WriterEngineAdapter, { originalBytes: FULL, exportBytes: async () => ONE_LEFT });
  writer.losses = writer.findFileLosses();
  assert.deepEqual(await writer.lossesIn(".docx"), { losses: [{ kind: "boxesWithText", count: 3 }] });
  writer.fileWritten(ONE_LEFT, ".docx");
  assert.deepEqual(await writer.lossesIn(".docx"), { losses: [] }, "the file holds what is on screen now");
  assert.equal((await adapter(WriterEngineAdapter, { originalBytes: FULL, exportBytes: async () => { throw new Error("busy"); } }).findFileLosses())[0].kind, "unchecked");
  assert.deepEqual(await adapter(WriterEngineAdapter, { originalBytes: ONE_LEFT, keptOriginal: FULL }).findFileLosses(), [{ kind: "boxesWithText", count: 3 }], "a recovery copy is compared with the file");
  const sheets = adapter(SheetsEngineAdapter, { originalBytes: await workbook(["xl/charts/chart1.xml"]) });
  assert.deepEqual(await sheets.lossesIn(".xlsx", await workbook([])), { losses: [{ kind: "charts", count: 1 }] });
  sheets.fileWritten(await workbook([]), ".xlsx");
  assert.deepEqual(await sheets.lossesIn(".xlsx", await workbook([])), { losses: [] });
  assert.equal(PdfEngineAdapter.prototype.lossesIn(), null);
});

test("a change before the document could be compared: not compared is said, never 'nothing is lost'", async () => {
  for (const ready of ["never", "after the change"]) {
    const told = [], adapter = Object.assign(Object.create(WriterEngineAdapter.prototype), { t: plain, log: { warn() {}, error() {} }, reactRoot: {}, vendor: {}, _drawEditor() {}, documentVersion: 0, shellApp: { markActiveTabDirty() {}, documentWouldLose: (_adapter, losses) => told.push(losses) } });
    adapter.openDocx(FULL);
    adapter._editorProps.onChange({ package: { document: {} } });
    if (ready !== "never") adapter._editorProps.onReady({ getContent: () => ({ package: { document: {} } }) });
    assert.equal((await adapter.lossesIn(".docx")).losses[0]?.kind, "unchecked", ready);
    assert.equal(told.length, ready === "never" ? 0 : 1);
  }
});

async function setup(t, { editorHasCheck = true, name = "plan.docx" } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-office-losses-"));
  t.after(async () => { await chmod(home, 0o700); await rm(home, { recursive: true, force: true }); });
  const file = path.join(home, name);
  await writeFile(file, FULL);
  const app = createOfficeFixture(t), service = Object.create(FileManagerRpc.prototype), questions = [], alerts = [], answers = [], fail = {}, pickers = [], picks = [];
  service.getServices = async () => ({ user: { home }, fileManager: { findArchiveSegment: async () => null } });
  Object.assign(app, {
    t: plain, setTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, _updateMenu() {}, _renderTabStrip() {},
    rpc: async (method, params) => { const error = fail[method]?.(params); if (error) throw error; return service[method.split(".")[1]](params); },
    readDocumentFile: async (filePath, encoding) => readFile(filePath, encoding),
    showDialog: async (_kind, message, options) => { questions.push({ message, title: options.title, items: options.items || [], primary: options.actions.find(action => action.primary)?.label, danger: options.actions.find(action => action.tone === "danger")?.label });
      const answer = answers.shift(); return typeof answer === "function" ? answer() : answer ?? "cancel"; },
    alertDialog: async message => { alerts.push(message); },
    showFileSelectorDialog: async (_mode, _extensions, options) => { pickers.push(options); return picks.shift() || null; },
    changeBar: { shown: null, show(message, actions) { this.shown = { message, actions: actions.map(action => action.label), run: Object.fromEntries(actions.map(action => [action.id, action.run])) }; }, hide() { this.shown = null; } }
  });
  const editor = { documentVersion: 1, losses: findLosses(FULL, ONE_LEFT), canSave: extension => extension === ".docx", canExportDocx: () => true, exportBytes: async () => ONE_LEFT, destroy() {} };
  if (editorHasCheck) Object.assign(editor, { lossesIn: async () => ({ losses: await editor.losses }), fileWritten() { editor.losses = Promise.resolve([]); } });
  const tab = { id: "tab-1", path: file, title: name, docType: "writer", mode: "office", dirty: true };
  app.documentTabs = [tab]; app.tabs = app.documentTabs; app.activeTabId = tab.id;
  app.tabAdapters.set(tab.id, editor);
  app._diskBaseline.set(file, Buffer.from(FULL).toString("base64"));
  const same = async (target, bytes) => Buffer.compare(await readFile(target), Buffer.from(bytes)) === 0;
  const untouched = async () => { assert.equal(await same(file, FULL), true, "the original is as it was"); assert.deepEqual(await readdir(home), [name]); };
  return { app, home, file, tab, editor, questions, alerts, answers, fail, pickers, picks, same, untouched };
}

test("a save that would lose something asks first; Cancel and anything unknown leave the file and the work as they are", async t => {
  const { app, tab, questions, answers, untouched } = await setup(t);
  answers.push("cancel", null, true, "Save as a Copy…", () => { throw new Error("the window is gone"); });
  for (let round = 0; round < 5; round += 1) assert.equal(await app.saveFile(tab), false);
  assert.deepEqual(questions[0].items, [LINES]);
  assert.deepEqual([questions[0].primary, questions[0].danger], ["Save as a Copy…", "Replace the Original"]);
  assert.doesNotMatch(questions[0].message, /text stays/iu);
  assert.equal(questions.length, 5, "it is asked every time");
  assert.equal(tab.dirty, true);
  await untouched();
});

test("Save as a Copy writes the copy only, and is not asked twice", async t => {
  const { app, home, file, tab, questions, answers, pickers, picks, same } = await setup(t);
  answers.push("copy"); picks.push(path.join(home, "plan (copy).docx"));
  assert.equal(await app.saveFile(tab), true);
  assert.deepEqual([pickers[0].suggestedName, questions.length], ["plan (copy).docx", 1]);
  assert.equal(await same(file, FULL), true);
  assert.equal(await same(path.join(home, "plan (copy).docx"), ONE_LEFT), true);
  assert.deepEqual([tab.path, tab.dirty], [path.join(home, "plan (copy).docx"), false]);
  tab.dirty = true;
  assert.equal(await app.saveFile(tab), true);
  assert.equal(questions.length, 1, "the copy itself loses nothing more");
});

test("the copy may not be put over the original without the question; a link to it is the original too", async t => {
  const { app, home, file, tab, questions, answers, picks, untouched } = await setup(t);
  answers.push("copy", "cancel"); picks.push(file);
  assert.equal(await app.saveFile(tab), false);
  assert.deepEqual(questions.map(question => question.danger), ["Replace the Original", "Replace the Original"]);
  await untouched();
  const other = path.join(home, "the same.docx");
  await writeFile(other, FULL);
  assert.equal(await app._isOriginal(tab, other), true);
});

test("Replace the Original keeps it beside the new file, never over a file that is there", async t => {
  const { app, home, file, tab, answers, same } = await setup(t);
  await writeFile(path.join(home, "plan (original).docx"), "somebody's other file");
  answers.push("write");
  assert.equal(await app.saveFile(tab), true);
  assert.equal(await same(file, ONE_LEFT), true);
  assert.equal(await readFile(path.join(home, "plan (original).docx"), "utf8"), "somebody's other file");
  assert.equal(await same(path.join(home, "plan (original 2).docx"), FULL), true);
  app._refreshChangeBar();
  assert.match(app.changeBar.shown.message, /plan \(original 2\)\.docx/u);
});

for (const [name, code, why] of [["disk full", "NO_SPACE", /the disk is full/u], ["no permission", "PARENT_NOT_WRITABLE", /not allowed to change files here/u], ["anything else", "BROKEN", /could not keep the original next to it/u]]) {
  test(`${name} while the original is kept: nothing is replaced, and the reason is said`, async t => {
    const { app, tab, answers, alerts, fail, untouched } = await setup(t);
    fail["FileManagerRpc.writeFileVerified"] = ({ filePath }) => /original/u.test(filePath) && Object.assign(new Error(code), { code });
    answers.push("write");
    assert.equal(await app.saveFile(tab), false);
    assert.match(alerts[0], why);
    assert.equal(tab.dirty, true);
    await untouched();
  });
}

test("a failed write after the original was kept leaves the file, and the next try uses the same kept file", async t => {
  const { app, home, file, tab, answers, fail, same } = await setup(t);
  let full = true;
  fail["FileManagerRpc.writeFileVerified"] = ({ filePath }) => full && filePath === file && Object.assign(new Error("ENOSPC"), { code: "NO_SPACE" });
  answers.push("write", "write");
  assert.equal(await app.saveFile(tab), false);
  assert.equal(await same(file, FULL), true);
  full = false;
  assert.equal(await app.saveFile(tab), true);
  assert.deepEqual((await readdir(home)).sort(), ["plan (original).docx", "plan.docx"]);
});

test("another window that saves while the question is open is not overwritten", async t => {
  const { app, home, file, tab, answers } = await setup(t);
  answers.push(async () => { await writeFile(file, "theirs"); return "write"; });
  assert.equal(await app.saveFile(tab), false);
  assert.equal(await readFile(file, "utf8"), "theirs");
  assert.deepEqual(await readdir(home), ["plan.docx"]);
  assert.match(app.changeBar.shown.message, /changed on disk/u);
});

const refused = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

test("the file service tells a file that is gone from one that can't be asked about", { skip: process.getuid() === 0 && "root may read everything" }, async t => {
  const { app, home } = await setup(t), closed = path.join(home, "closed");
  await mkdir(closed); await writeFile(path.join(closed, "a.docx"), "x"); await chmod(closed, 0o000);
  assert.equal(await app.documentFiles.info(path.join(home, "none.docx")), null);
  try { await assert.rejects(app.documentFiles.info(path.join(closed, "a.docx")), error => !app.documentFiles.isMissing(error)); }
  finally { await chmod(closed, 0o700); }
});

test("a file that can't be read is not a file that is gone: nothing is written in its place", async t => {
  const { app, file, tab, editor, answers, questions, fail, untouched } = await setup(t);
  // the check before a save
  fail["FileManagerRpc.getFileDigest"] = fail["FileManagerRpc.getFileMetadata"] = refused;
  answers.push("write", "write");
  assert.equal(await app.saveFile(tab), false);
  // keeping the original
  delete fail["FileManagerRpc.getFileDigest"];
  app._diskBaseline.delete(file);
  assert.equal(await app.saveFile(tab), false);
  await assert.rejects(app._keepOriginal(tab, file));
  // nobody has seen the file: the person chooses, although nothing seems to be lost
  delete fail["FileManagerRpc.getFileMetadata"];
  editor.losses = Promise.resolve([]);
  assert.equal(await app.saveFile(tab), false);
  assert.match(app.changeBar.shown.message, /changed on disk/u);
  // under another name: taken for the original as long as it can't be told
  fail["FileManagerRpc.getFileDigest"] = refused;
  assert.equal(await app._isOriginal(tab, file), true);
  assert.deepEqual(questions, []);
  await untouched();
});

for (const [name, change] of [["plan.docx", null], ["budget.xlsx", null], ["plan.docx", "gone"]]) {
  test(`unsaved work (${name}) whose file is ${change || "not readable for a moment"}: unknown losses are said, and the file is never replaced unseen`, async t => {
    const { app, file, tab, fail } = await setup(t, { name });
    const read = app.readDocumentFile, adapter = { openFile: async () => {}, saveAsOnly: null };
    app._diskBaseline.clear();
    app.readDocumentFile = async () => { throw refused(); };
    if (change) await rm(file); else fail["FileManagerRpc.getFileMetadata"] = refused;
    await app._openKept(tab, adapter, { bytes: ONE_LEFT, extension: path.extname(name), losses: change ? null : name.endsWith(".xlsx") ? null : [], reason: "stopped" }, () => true);
    assert.deepEqual(adapter.keptLosses.map(({ kind }) => kind), change ? [] : ["unchecked"], name);
    app.readDocumentFile = read; delete fail["FileManagerRpc.getFileMetadata"];
    if (change) { app.tabAdapters.get(tab.id).losses = Promise.resolve([]); assert.equal(await app.saveFile(tab), true, "a file that is gone is written again"); return; }
    // the watcher sees the file later: that is no opening
    assert.equal((await app.applyExternalChange(file, Buffer.from(FULL).toString("base64"))).outcome, "conflict");
    assert.equal(app._diskBaseline.has(file), false);
  });
}

for (const [name, type, content] of [["plan.docx", WriterEngineAdapter, async () => ONE_LEFT], ["budget.xlsx", SheetsEngineAdapter, () => workbook([])]]) {
  test(`content that is put back into an emptied file (${name}) loses nothing; a damaged file keeps its warning`, async t => {
    const { app, file, tab } = await setup(t, { name }), bytes = await content(), extension = path.extname(name);
    const lossesWith = async onDisk => {
      await writeFile(file, onDisk);
      const adapter = Object.assign(Object.create(type.prototype), { t: plain, log: { warn() {} }, exportBytes: async () => bytes, openFile: async function (opened) { this.originalBytes = type === SheetsEngineAdapter && this.keptOriginal || opened.bytes; } });
      await app._openKept(tab, adapter, { bytes, extension, reason: "emptied" }, () => true);
      if (type === WriterEngineAdapter) adapter.losses = adapter.findFileLosses();
      return (await adapter.lossesIn(extension, bytes)).losses.map(({ kind }) => kind);
    };
    assert.deepEqual(await lossesWith(""), []);
    assert.deepEqual(await lossesWith("no archive"), ["unchecked"]);
  });
}

test("spreadsheets pass on that a file could not be compared, until it is written", async () => {
  const sheets = Object.assign(Object.create(SheetsEngineAdapter.prototype), { t: plain, originalBytes: await workbook([]), keptLosses: [{ kind: "unchecked", count: 1 }] });
  assert.equal((await sheets.lossesIn(".xlsx", await workbook([]))).losses[0].kind, "unchecked");
  sheets.fileWritten(await workbook([]), ".xlsx");
  assert.deepEqual((await sheets.lossesIn(".xlsx", await workbook([]))).losses, []);
});

test("Keep Mine keeps the other version beside the file before it is replaced, also after a crash", async t => {
  const { app, home, file, tab, editor, fail, alerts } = await setup(t);
  editor.losses = Promise.resolve([]);
  await writeFile(file, "somebody else's work");
  assert.equal(await app.saveFile(tab), false);
  app.changeBar.shown.run.keep();
  let copy; await Object.assign(app.recovery, { store: { put: async value => { copy = value; }, delete: async () => {} } }).keep(tab);
  assert.equal(copy.keepOther, true);
  fail["FileManagerRpc.writeFileVerified"] = ({ filePath }) => /other version/u.test(filePath) && Object.assign(new Error("NO_SPACE"), { code: "NO_SPACE" });
  assert.equal(await app.saveFile(tab), false);
  assert.match(alerts[0], /the disk is full/u);
  assert.equal(await readFile(file, "utf8"), "somebody else's work");
  delete fail["FileManagerRpc.writeFileVerified"];
  assert.equal(await app.saveFile(tab), true);
  assert.equal(await readFile(path.join(home, "plan (other version).docx"), "utf8"), "somebody else's work");
  app._refreshChangeBar();
  assert.match(app.changeBar.shown.message, /The other version is kept next to it as “plan \(other version\)\.docx”/u);
  tab.dirty = true;
  assert.equal(await app.saveFile(tab), true);
  assert.deepEqual((await readdir(home)).sort(), ["plan (other version).docx", "plan.docx"], "kept once");
});

test("the original kept is the one this document came from, not an older file read under the other name", async t => {
  const { app, home, file, tab, same } = await setup(t), other = path.join(home, "link.docx");
  await writeFile(other, FULL);
  app._diskBaseline.set(other, Buffer.from("an older version").toString("base64"));
  assert.equal(await same(await app._keepOriginal(tab, other), FULL), true);
  assert.equal(tab.path, file);
});

test("closing the window with Save asks the same question, and Cancel keeps the window", async t => {
  const { app, tab, answers, questions, untouched } = await setup(t);
  answers.push("save", "cancel");
  assert.equal(await app.handleAppRequestClose(), false);
  assert.equal(questions[1].danger, "Replace the Original");
  assert.equal(app.documentTabs.includes(tab), true);
  await untouched();
});

test("an editor without a check counts as one that loses something", async t => {
  const { app, tab, questions, untouched } = await setup(t, { editorHasCheck: false });
  assert.equal(await app.saveFile(tab), false);
  assert.match(questions[0].items[0], /could not check/u);
  await untouched();
});

test("Save As of such a document says once what the copy will not have", async t => {
  const { app, home, file, tab, answers, picks, questions, same } = await setup(t);
  answers.push("cancel", "write"); picks.push(path.join(home, "a.docx"), path.join(home, "a.docx"));
  assert.equal(await app.saveActiveFileAs(), false);
  assert.deepEqual(await readdir(home), ["plan.docx"]);
  assert.equal(await app.saveActiveFileAs(), true);
  assert.deepEqual([questions[1].items, questions[1].primary, questions[1].danger], [[LINES], "Save copy", undefined]);
  assert.equal(await same(file, FULL), true);
});

test("the Assistant is refused with the reason, asks nobody, and can save a copy or, after a yes, replace", async t => {
  const { app, home, file, tab, questions, same, untouched } = await setup(t);
  await assert.rejects(app.saveDocument({}), error => error.code === "DOCUMENT_WOULD_LOSE_CONTENT" && error.message.includes(LINES) && /office\.document\.save-as/u.test(error.message) && /only after the person's yes/u.test(error.message));
  app.activeWriterAdapter = () => app.tabAdapters.get(tab.id);
  await assert.rejects(app.saveWriterDocx({}), { code: "DOCUMENT_WOULD_LOSE_CONTENT" });
  assert.deepEqual(questions, []);
  assert.equal(tab.dirty, true);
  await untouched();
  // the yes is for the document of the refusal: not without it, not after a change, not with another tab in front
  const refusal = async () => { const error = await app.saveDocument({}).catch(problem => problem); return JSON.parse(error.message.match(/this document: (\{.*?\})/u)[1]); };
  const seen = await refusal();
  assert.deepEqual(seen, app.officeState().tabs.find(({ id }) => id === tab.id).document);
  await assert.rejects(app.saveDocument({ onLoss: "replace" }), { code: "INVALID_COMMAND_INPUT" });
  app.markTabDirty(tab, true);
  await assert.rejects(app.saveDocument({ onLoss: "replace", document: seen }), { code: "STALE_TARGET" });
  const document = await refusal(), other = { id: "other", title: "other.docx", path: path.join(home, "other.docx"), docType: "writer", mode: "office", dirty: false };
  app.documentTabs.push(other);
  await assert.rejects(app.saveDocument({ onLoss: "replace", document: app.officeState().tabs.find(({ id }) => id === "other").document }), { code: "STALE_TARGET" });
  app.documentTabs.splice(app.documentTabs.indexOf(other), 1);
  await untouched();
  const replaced = (await app.saveDocument({ onLoss: "replace", document })).result;
  assert.deepEqual([replaced.keptOriginal, replaced.notKept], [path.join(home, "plan (original).docx"), [LINES]]);
  assert.equal(await same(replaced.keptOriginal, FULL), true);
  assert.equal(await same(file, ONE_LEFT), true);
  assert.deepEqual(questions, []);
});

test("the Assistant's copy names what it lacks and never replaces a file unasked", async t => {
  const { app, home, file, tab, same } = await setup(t), copy = path.join(home, "copy.docx"), taken = path.join(home, "taken.docx");
  app.activeWriterAdapter = () => app.tabAdapters.get(tab.id);
  await writeFile(taken, "somebody's");
  await assert.rejects(app.saveWriterDocxAs(taken));
  assert.equal(await readFile(taken, "utf8"), "somebody's");
  await assert.rejects(app.saveDocumentAs({ path: file, onConflict: "replace", document: app.officeState().tabs.find(({ id }) => id === tab.id).document }), { code: "DOCUMENT_WOULD_LOSE_CONTENT" });
  assert.deepEqual((await app.saveDocumentAs({ path: copy })).result.notKept, [LINES]);
  assert.equal(await same(file, FULL), true);
  assert.equal(await same(copy, ONE_LEFT), true);
});

test("said after opening: what would be lost, and where the file opens whole; App Center only on a click", async t => {
  const { app, tab, editor } = await setup(t), rpc = app.rpc, launches = [], asked = [];
  const get = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  let found = { apps: [{ id: "org.appmage.Office", name: "Office" }], defaultAppId: "org.appmage.Office", suggestedApp: get };
  app.rpc = async (method, params) => method.endsWith("getAssociationsForFile") ? (asked.push(params), found) : method.endsWith("launchApp") ? (launches.push(params), { success: true }) : rpc(method, params);
  await app.documentWouldLose(editor, await editor.losses);
  assert.equal(asked[0].exceptAppId, "org.appmage.Office");
  assert.match(app.changeBar.shown.message, new RegExp(LINES, "u"));
  assert.match(app.changeBar.shown.message, /nothing is downloaded until you choose Install/u);
  assert.deepEqual([app.changeBar.shown.actions, launches], [["Get LibreOffice", "OK"], []]);
  assert.deepEqual(app.officeState().activeTab.wouldLose, { contents: [{ kind: "boxesWithText", count: 3 }], openIn: null, inAppCenter: { id: get.id, name: get.name, provider: get.provider } });
  await app.changeBar.shown.run.elsewhere();
  assert.deepEqual(launches.splice(0), [{ id: "org.appmage.AppCenter", tab: get.tab }]);
  found = { apps: [{ id: "org.libreoffice.LibreOffice.writer", name: "LibreOffice Writer" }], defaultAppId: "org.appmage.Office", suggestedApp: null };
  assert.equal((await app.openElsewhere({})).result.opened, true);
  assert.deepEqual([launches[0].id, app.documentTabs.includes(tab)], ["org.libreoffice.LibreOffice.writer", true]);
  app.changeBar.shown.run.dismiss();
  assert.equal(app.changeBar.shown, null);
});

test("every text about losses is translated", async () => {
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const text of [...LOSS_TEXTS, "and {count} more kinds of content"]) {
      assert.equal(typeof words[text], "string", `${language}: ${text}`);
      if (text.includes("{count}")) assert.match(words[text], /\{count\}/u, `${language}: ${text}`);
    }
  }
});
