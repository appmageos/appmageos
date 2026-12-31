// Office, the everyday jobs as a person does them: write a letter and save it, open and change a Word file, format and
// replace words, fill and sort a table, mark words in a PDF, close a tab with unsaved work. Each job is also done the
// Assistant's way, has one failure case, and is checked in the saved file, not in the window. Everything happens in one new
// folder in Documents, removed at the end. Every other job of Office: scripts/test/office-live-contract.mjs.
// Run: just test-apps-live --instance <n> --app org.appmage.Office
import assert from "node:assert/strict";
import { chown, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { smallPdf } from "./small-pdf.mjs";
import { ZipPackage } from "../../src/client/core/ZipPackage.js";
import { CHOOSE_ALL, FILL_CELL, MARK_SECOND_LINE, PRESS, TYPE_AT_END, TYPE_INTO } from "../by-hand.mjs";
import { foreignTabs, ownTabs } from "../own-tabs.mjs";
import { paragraph, smallDocx } from "../small-docx.mjs";

const EVERYDAY_JOBS = Object.freeze(["new-document", "save", "format-text", "replace-text", "fill-cells", "sort-rows", "highlight-pdf", "close-tab"]);

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Office", name: "Office" });
const uid = Number(app.uid);
const directories = await app.rpc("FileManagerRpc.getUserDirectories");
const documents = directories.documents || directories.home, { gid } = await stat(documents);
const folder = await mkdtemp(path.join(documents, "appmage-live-office-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = name => path.join(folder, name);
// names nobody else has, should one ever land beside the folder
const mark = path.basename(folder).split("-").at(-1), LETTER = `letter ${mark}.docx`, SUM = `sum ${mark}.xlsx`;
const file = async (name, content) => { await writeFile(at(name), content); await chown(at(name), uid, gid); return at(name); };
const onDisk = name => app.until(() => stat(at(name)).then(() => true, () => false), `${name} is not on the disk`);

// ── What the files hold, read from the disk ──
const part = async (name, inside) => (await ZipPackage.open(new Uint8Array(await readFile(at(name))))).text(inside);
const said = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, "gu"))].map(match => match[1]).join("");
const lines = async name => [...(await part(name, "word/document.xml")).matchAll(/<w:p[ >].*?<\/w:p>/gsu)].map(([one]) => said(one, "w:t")).filter(Boolean);
const isBold = async (name, words) => [...(await part(name, "word/document.xml")).matchAll(/<w:r[ >].*?<\/w:r>/gsu)].some(([run]) => said(run, "w:t") === words && /<w:b(?: w:val="(?:1|true)")?\/>/u.test(run));
const cells = async name => {
  const texts = [...(await part(name, "xl/sharedStrings.xml").catch(() => null) || "").matchAll(/<si>(.*?)<\/si>/gsu)].map(([, item]) => said(item, "t"));
  return Object.fromEntries([...(await part(name, "xl/worksheets/sheet1.xml")).matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/c>)/gsu)].map(([, cell, about, inside = ""]) => {
    const value = said(inside, "v") || said(inside, "t");
    return [cell, { value: /\bt="s"/u.test(about) ? texts[Number(value)] : value, formula: said(inside, "f") }];
  }));
};
const values = async (name, places) => { const now = await cells(name); return places.map(place => now[place]?.value); };
const marks = async name => (await readFile(at(name), "latin1")).split(/\/Subtype\s*\/Highlight/u).length - 1;

// ── The window ──
const state = async () => (await app.assistant("app.state.read", { id: "office.state" })).value;
const active = async () => (await state()).activeTab;
const document = async id => (await state()).tabs.find(tab => tab.id === id).document;
const open = where => app.assistant("office.document.open", { path: where });
const by = code => ({ action: "eval", code });
const rest = ms => ({ action: "sleep", ms });
const save = { action: "key", selector: "body", key: "s", ctrl: true };
const isSaved = () => app.until(async () => (await active())?.dirty === false, "The tab still counts as unsaved");
const inPicker = code => by(`const picker = document.querySelector(".ofm-dialog-root"); if (!picker) throw new Error("No file window"); ${code}`);
const NAME = ".ofm-dialog-root .ofm-dialog-input-row .ofm-dialog-input", DONE = ".ofm-dialog-root .ofm-dialog-btn-primary";
const pick = name => app.overlay([{ action: "doubleclick", selector: ".ofm-dialog-root .ofm-item-name", words: name }]);
const saveUnder = async name => {
  await app.overlay([{ action: "wait", selector: NAME, state: "visible" }]);
  const [offered] = await app.overlay([by(`return document.querySelector(${JSON.stringify(NAME)}).value;`)]);
  assert.equal(path.extname(offered), path.extname(name), "a name is offered");
  await pick(path.basename(folder));
  // the window has to show the new folder: a name typed too early would be saved beside it
  await app.until(() => app.overlay([inPicker(`if ([...picker.querySelectorAll(".ofm-dialog-crumb")].at(-1)?.textContent.trim() !== ${JSON.stringify(path.basename(folder))}) throw new Error("not there yet"); return true;`)]), "The file window doesn't show the new folder");
  await app.overlay([{ action: "type", selector: NAME, value: name }, { action: "click", selector: DONE }]);
  await onDisk(name);
  await isSaved();
};
const made = new Set();   // tabs of this script that have no file yet
const newFrom = async type => {
  await app.assistant("app.tab.new");
  // every empty tab has its own start page; only the one on screen counts
  await app.until(async () => (await app.person([by(`const card = [...document.querySelectorAll('.oof-picker-card[data-type="${type}"]')].find(item => item.getClientRects().length); card?.click(); return Boolean(card);`)]))[0], "No start page is on screen");
  await app.until(async () => { const tab = await active(); return tab?.type === type && tab.view; }, "The new document did not open");
  made.add((await active()).id);
};
const closeWithoutSaving = async ({ id, dirty }) => app.assistant("office.tab.close", { tabId: id, ...(dirty ? { discardChanges: true, document: await document(id) } : {}) });
/** Closes what this script opened, and nothing else. */
const closeOwn = async () => { for (const tab of ownTabs((await state()).tabs, folder, made)) await closeWithoutSaving(tab); };
/** Office opens earlier documents and recovered work by itself. That belongs to somebody: then nothing is tried here. */
const onlyOurs = async () => {
  const others = foreignTabs((await state()).tabs, folder, made);
  if (!others.length) return;
  app.stopped = `Office holds ${others.length} document(s) of this account; save or close them first`;
  app.target = null;   // its window stays open for them
  throw new Error(app.stopped);
};
const ready = () => app.until(async () => (await state()).phase === "ready", "Office is not ready");

try {
  const offer = await file("offer.docx", await smallDocx(["Offer", "The price is 40 euros.", "It holds until May."].map(paragraph).join("")));
  const kept = await file("kept.docx", await smallDocx(paragraph("Keep me")));
  const agreement = await file("agreement.pdf", Buffer.from(smallPdf(["Agreement", "The price is 40 euros."]), "latin1"));

  await app.test("Write a letter and save it", { job: "new-document", way: "person" }, async () => {
    await app.openFromLauncher();
    await ready();
    await onlyOurs();
    await newFrom("writer");
    await app.person([by(TYPE_AT_END("Dear Anna")), rest(500), save]);
    await saveUnder(LETTER);
    assert.deepEqual(await lines(LETTER), ["Dear Anna"]);
    assert.equal((await stat(at(LETTER))).uid, uid, "it belongs to the person");
  });
  await app.test("The Assistant writes the same letter", { job: "new-document", way: "assistant" }, async () => {
    await app.assistant("office.writer.new");
    await app.until(async () => (await active())?.docxExportReady, "The document did not open");
    made.add((await active()).id);
    await app.assistant("office.writer.append-plain-text", "Dear Anna");
    await app.assistant("office.document.save-as", { path: at("letter 2.docx") });
    assert.deepEqual(await lines("letter 2.docx"), ["Dear Anna"]);
  });
  await app.test("A name that is taken is not written over", { job: "new-document", way: "failure" }, async () => {
    await assert.rejects(app.assistant("office.document.save-as", { path: kept }), /exist/iu);
    assert.deepEqual(await lines("kept.docx"), ["Keep me"]);
  });

  await app.test("Open a Word file, add words and save it", { job: "save", way: "person" }, async () => {
    await app.assistant("app.tab.new");
    await app.person([rest(300), { action: "key", selector: "body", key: "o", ctrl: true }]);
    await app.overlay([{ action: "wait", selector: ".ofm-dialog-root", state: "visible" }]);
    await app.until(async () => (await app.overlay([inPicker('return picker.querySelectorAll(".ofm-browser-item").length > 0;')]))[0], "The file window stayed empty");
    const [isThere] = await app.overlay([inPicker('return [...picker.querySelectorAll(".ofm-item-name")].some(item => item.textContent === "offer.docx");')]);
    if (!isThere) await pick(path.basename(folder));
    await pick("offer.docx");
    await app.until(async () => { const tab = await active(); return tab?.path === offer && tab.view; }, "The file is not open");
    await app.person([by(TYPE_AT_END(" Best regards")), rest(500), save]);
    await isSaved();
    assert.deepEqual(await lines("offer.docx"), ["Offer", "The price is 40 euros.", "It holds until May. Best regards"]);
  });
  await app.test("The Assistant adds a line and saves", { job: "save", way: "assistant" }, async () => {
    await open(offer);
    await app.assistant("office.writer.append-plain-text", "Thank you");
    await app.assistant("office.document.save");
    assert.equal((await lines("offer.docx")).at(-1), "Thank you");
  });
  await app.test("A file somebody else changed meanwhile is not written over", { job: "save", way: "failure" }, async () => {
    await open(kept);
    await app.assistant("office.writer.append-plain-text", "mine");
    await file("kept.docx", await smallDocx(paragraph("theirs")));
    await assert.rejects(app.assistant("office.document.save"));
    assert.deepEqual(await lines("kept.docx"), ["theirs"]);
    const tab = await active();
    assert.deepEqual([tab.path, tab.dirty], [kept, true]);
    await closeWithoutSaving(tab);
  });

  await app.test("Make words bold with the button", { job: "format-text", way: "person" }, async () => {
    await open(await file("bold.docx", await smallDocx(paragraph("Important"))));
    await app.person([by(CHOOSE_ALL), by(PRESS("bi-type-bold", 0)), rest(500), save]);
    await isSaved();
    assert.equal(await isBold("bold.docx", "Important"), true);
  });
  await app.test("The Assistant makes words bold", { job: "format-text", way: "assistant" }, async () => {
    await open(offer);
    await app.assistant("office.writer.format", { text: "Offer", bold: true });
    await app.assistant("office.document.save");
    assert.deepEqual([await isBold("offer.docx", "Offer"), await isBold("offer.docx", "Thank you")], [true, false]);
  });
  await app.test("Words that aren't there change nothing", { job: "format-text", way: "failure" }, async () => {
    await assert.rejects(app.assistant("office.writer.format", { text: "not in here", bold: true }));
    assert.equal((await active()).dirty, false);
  });

  await app.test("Replace a word in the find window", { job: "replace-text", way: "person" }, async () => {
    await open(offer);
    await app.person([
      by(PRESS("bi-arrow-left-right", 0)), { action: "wait", selector: "#replace-text", state: "visible" },
      by(TYPE_INTO("#find-text", "euros")), by(TYPE_INTO("#replace-text", "dollars")), rest(500),
      by('const all = document.querySelectorAll(".docx-find-replace-dialog-button")[1]; if (all.disabled) throw new Error("Nothing was found"); all.click(); return true;'),
      rest(500), { action: "key", selector: "#find-text", key: "Escape" }, save,
    ]);
    await isSaved();
    assert.equal((await lines("offer.docx"))[1], "The price is 40 dollars.");
  });
  await app.test("The Assistant replaces it back", { job: "replace-text", way: "assistant" }, async () => {
    await app.assistant("office.writer.replace", { text: "dollars", with: "euros" });
    await app.assistant("office.document.save");
    assert.equal((await lines("offer.docx"))[1], "The price is 40 euros.");
  });
  await app.test("A word that isn't there is not replaced", { job: "replace-text", way: "failure" }, async () => {
    const before = await lines("offer.docx");
    await assert.rejects(app.assistant("office.writer.replace", { text: "melon", with: "x" }));
    assert.equal((await active()).dirty, false);
    assert.deepEqual(await lines("offer.docx"), before);
  });

  await app.test("Fill a cell with a formula and save it", { job: "fill-cells", way: "person" }, async () => {
    await newFrom("sheets");
    await app.person([by(FILL_CELL("=6*7")), rest(800), save]);
    await saveUnder(SUM);
    assert.deepEqual((await cells(SUM)).A1, { value: "42", formula: "6*7" });
  });
  await app.test("The Assistant fills a table and saves it", { job: "fill-cells", way: "assistant" }, async () => {
    await app.assistant("office.sheets.new", { rows: [["Item", "Price"], ["Tea", "4"], ["Bread", "3"], ["Milk", "2"]], path: at("shop.xlsx") });
    await app.assistant("office.sheets.write", { cell: "B5", rows: [["=SUM(B2:B4)"]] });
    await app.assistant("office.document.save");
    const now = await cells("shop.xlsx");
    assert.deepEqual([now.A2.value, now.B5], ["Tea", { value: "9", formula: "SUM(B2:B4)" }]);
  });
  await app.test("A place that is no cell is refused", { job: "fill-cells", way: "failure" }, async () => {
    const before = await cells("shop.xlsx");
    await assert.rejects(app.assistant("office.sheets.write", { cell: "nowhere", rows: [["x"]] }));
    assert.equal((await active()).dirty, false);
    assert.deepEqual(await cells("shop.xlsx"), before);
  });

  await app.test("Sort a table with the button", { job: "sort-rows", way: "person" }, async () => {
    await app.assistant("office.sheets.new", { rows: [["Price"], ["4"], ["3"], ["2"]], path: at("sort.xlsx") });
    await app.person([by(PRESS("bi-sort-alpha-down", 2)), rest(800), save]);
    await isSaved();
    assert.deepEqual(await values("sort.xlsx", ["A1", "A2", "A3", "A4"]), ["Price", "2", "3", "4"]);
  });
  await app.test("The Assistant sorts a table, whole rows", { job: "sort-rows", way: "assistant" }, async () => {
    await app.assistant("office.sheets.new", { rows: [["Item", "Price"], ["Tea", "4"], ["Bread", "3"], ["Milk", "2"]], path: at("sort 2.xlsx") });
    await app.assistant("office.sheets.sort", { cell: "B2" });
    await app.assistant("office.document.save");
    assert.deepEqual(await values("sort 2.xlsx", ["A2", "B2", "A3", "B3", "A4", "B4"]), ["Milk", "2", "Bread", "3", "Tea", "4"]);
  });
  await app.test("An empty place can't be sorted", { job: "sort-rows", way: "failure" }, async () => {
    await assert.rejects(app.assistant("office.sheets.sort", { cell: "K40" }));
    assert.equal((await active()).dirty, false);
    assert.deepEqual(await values("sort 2.xlsx", ["B2", "B3", "B4"]), ["2", "3", "4"]);
  });

  await app.test("Mark words in a PDF by dragging over them", { job: "highlight-pdf", way: "person" }, async () => {
    await open(agreement);
    await app.person([{ action: "wait", selector: ".oof-pdf-page-container", state: "visible" }, rest(1500), by(MARK_SECOND_LINE), rest(800), save]);
    await isSaved();
    assert.equal(await marks("agreement.pdf"), 1);
  });
  await app.test("The Assistant marks words in a PDF", { job: "highlight-pdf", way: "assistant" }, async () => {
    await app.assistant("office.pdf.highlight", { text: "Agreement" });
    await app.assistant("office.document.save");
    assert.equal(await marks("agreement.pdf"), 2);
  });
  await app.test("Words that aren't in the PDF leave it as it is", { job: "highlight-pdf", way: "failure" }, async () => {
    const before = await readFile(agreement);
    await assert.rejects(app.assistant("office.pdf.highlight", { text: "melon" }));
    assert.equal((await active()).dirty, false);
    assert.ok(before.equals(await readFile(agreement)));
  });

  await app.test("Closing a tab with unsaved work asks, and Cancel keeps it", { job: "close-tab", way: "person" }, async () => {
    await open(offer);
    const { id } = await active();
    await app.person([by(TYPE_AT_END(" unsaved")), rest(500), { action: "key", selector: "body", key: "w", ctrl: true }]);
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([rest(500)]);
    const now = await active();
    assert.deepEqual([now.id, now.dirty], [id, true]);
    assert.equal((await lines("offer.docx")).at(-1), "Thank you");
  });
  await app.test("The Assistant can't throw away work that nobody agreed to lose", { job: "close-tab", way: "failure" }, async () => {
    const { id } = await active();
    await assert.rejects(app.assistant("office.tab.close", { tabId: id }));
    const before = await document(id);
    await app.assistant("office.writer.append-plain-text", "One more line");
    await assert.rejects(app.assistant("office.tab.close", { tabId: id, discardChanges: true, document: before }), "the yes was for an older text");
    const now = await active();
    assert.deepEqual([now.id, now.dirty], [id, true]);
  });
  await app.test("Saved first, the Assistant closes it", { job: "close-tab", way: "assistant" }, async () => {
    const { id } = await active();
    await app.assistant("office.document.save");
    await app.assistant("office.tab.close", { tabId: id });
    assert.equal((await state()).tabs.some(tab => tab.id === id), false);
    assert.deepEqual((await lines("offer.docx")).slice(-2), ["Thank you unsaved", "One more line"]);
  });

  await app.test("Everything is still there after closing and opening Office again", { job: EVERYDAY_JOBS, way: "reopen" }, async () => {
    await closeOwn();
    await app.close();
    await app.openFromLauncher();
    await ready();
    await open(at(LETTER));
    assert.equal((await app.assistant("office.writer.read")).text, "Dear Anna");
    await open(offer);
    const { text } = await app.assistant("office.writer.read");
    assert.deepEqual([text.includes("The price is 40 euros."), text.includes("Thank you unsaved")], [true, true]);
    await open(at("shop.xlsx"));
    assert.deepEqual((await app.assistant("office.sheets.read", { range: "B5:B5" })).rows, [["9"]]);
    await open(at("sort 2.xlsx"));
    assert.deepEqual((await app.assistant("office.sheets.read", { range: "B2:B4" })).rows, [["2"], ["3"], ["4"]]);
    await open(agreement);
    assert.equal((await app.assistant("office.pdf.marks")).count, 2);
    await closeOwn();
  });
} finally {
  if (app.target) await closeOwn().catch(() => {});   // what a failed case left open; else closing Office asks about it
  await app.finish();
}
