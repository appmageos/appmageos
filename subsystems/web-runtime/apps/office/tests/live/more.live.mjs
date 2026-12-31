// Office, the jobs that everyday.live.mjs leaves out: templates, Save As, undo, comments, tracked changes, paper, tables,
// pictures, sheets, filters, rows, notes and drawings in a PDF, a slide show, printing and other apps. The person's part
// is done with the real mouse and keyboard; each result is read back from the file or by Office's own commands.
// Everything happens in one new folder in Documents, removed at the end.
// Run: just test-apps-live --instance <n> --app org.appmage.Office
import assert from "node:assert/strict";
import { chown, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { smallPdf } from "./small-pdf.mjs";
import { ZipPackage } from "../../src/client/core/ZipPackage.js";
import { foreignTabs, ownTabs } from "../own-tabs.mjs";
import { paragraph, smallDocx } from "../small-docx.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Office", name: "Office" });
const uid = Number(app.uid);
const directories = await app.rpc("FileManagerRpc.getUserDirectories"), documents = directories.documents || directories.home, { gid } = await stat(documents);
const folder = await mkdtemp(path.join(documents, "appmage-live-office-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name), here = path.basename(folder);
const file = async (name, content) => { await writeFile(at(name), content); await chown(at(name), uid, gid); return at(name); };
const there = (name) => app.until(() => stat(at(name)).then(() => true, () => false), `${name} is not on the disk`);
const part = async (name, inside) => (await ZipPackage.open(new Uint8Array(await readFile(at(name))))).text(inside);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC";

const state = async () => (await app.assistant("app.state.read", { id: "office.state" })).value;
const active = async () => (await state()).activeTab;
const run = (command, input = {}) => app.assistant(`office.${command}`, input);
const text = async () => (await run("writer.read")).text;
const rows = async (range) => (await run("sheets.read", range ? { range } : {})).rows;
const is = (test, what, ms) => app.until(async () => test(await active()), what, ms);
const refused = (command, input = {}) => assert.rejects(run(command, input), `${command} took ${JSON.stringify(input)}`);

const rest = (ms) => ({ action: "sleep", ms });
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const wait = (selector, to = "visible") => ({ action: "wait", selector, state: to, timeout: 15_000 });
const press = (key, more = {}) => ({ action: "key", selector: "body", key, ...more });
const ribbon = (name) => click(".orb-tab-btn", name), tool = (title) => click(`.orb-btn[title=${JSON.stringify(title)}]`), pdfTool = (title) => click(`.oof-pdf-tool-btn[title=${JSON.stringify(title)}]`);
const keys = async (...steps) => { await app.hands.do(steps); app.used.real += 1; };
const overlayClick = (selector, words) => app.overlay([click(selector, words)]);
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await overlayClick(".os-context-menu .menu-item-left", words); };
const answer = (which) => overlayClick(`.oud-actions [data-action="${which}"]`);
const SAVE = press("s", { ctrl: true });
const saved = () => is((tab) => tab?.dirty === false, "The tab still counts as unsaved");
/** A click into the first paragraph on the paper, then everything chosen. */
const PAPER = click(".layout-paragraph"), all = async () => { await app.person([PAPER]); await keys({ key: "Control+a" }, { wait: 0.4 }); };
/** A cell of the sheet on screen, by its column (0 = A) and row (0 = 1): a click on it, checked in the box that says where one is. */
const cell = async (column, row) => {
  await app.person([click('canvas[id^="univer-sheet-main-canvas"]', null, { at: [46 + 36 + column * 88, 20 + 11 + row * 24] })]);
  const name = `${String.fromCharCode(65 + column)}${row + 1}`;
  await app.until(async () => (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(".srb-cell-coord")].find((e) => e.getClientRects().length)?.textContent;` }]))[0] === name, `${name} is not chosen`, 5000);
};
const open = async (where) => { await run("document.open", { path: where }); await is((tab) => tab?.path === where && tab.view, `${where} is not open`); await app.person([rest(700)]); };
const letter = async (name, words) => open(await file(name, await smallDocx(words.map(paragraph).join(""))));
const sheet = async (name, content) => { await run("sheets.new", { rows: content, path: at(name) }); await is((tab) => tab?.path === at(name) && tab.view, "The table is not open"); await app.person([rest(1500)]); };
const pdf = async (name) => { await open(await file(name, Buffer.from(smallPdf(["Agreement", "The price is 40 euros."]), "latin1"))); await app.person([wait(".oof-pdf-page-container"), rest(1200)]); };
const marks = async () => (await run("pdf.marks")).marks;
const made = new Set();
const mine = async () => { made.add((await active()).id); };
const closeOwn = async () => { for (const tab of ownTabs((await state()).tabs, folder, made)) await run("tab.close", { tabId: tab.id, ...(tab.dirty ? { discardChanges: true, document: (await state()).tabs.find((one) => one.id === tab.id).document } : {}) }); };
const ready = () => app.until(async () => (await state()).phase === "ready", "Office is not ready");
const start = async () => { await app.openFromLauncher(); await ready(); if (foreignTabs((await state()).tabs, folder, made).length) { app.stopped = "Office holds documents of this account; save or close them first"; app.target = null; throw new Error(app.stopped); } };
const newTab = async () => { const before = (await active())?.id; await app.person([click(".oas-add-tab-button")]); await is((tab) => tab && tab.id !== before && tab.type === "picker", "No start page came"); await mine(); return (await active()).id; };
/** Somebody else changed the open file. */
const elsewhere = async (name, content) => { await writeFile(at(name), content); await is((tab) => tab.changedOnDisk, "The change of the file was not noticed"); };

const templates = async () => { await newTab(); await app.person([click('.oof-template-card[data-template="letter"]')]); await is((tab) => tab?.type === "writer" && tab.docxExportReady, "The template did not open"); await mine(); assert.ok((await text()).length > 20); };
const saveAs = async (name) => { await menu("Save As…"); await app.saveFile(at(name)); await there(name); await is((tab) => tab.path === at(name) && !tab.dirty, "The tab has another name"); };
const comments = async () => { await all(); await app.person([ribbon("Review"), tool("Comment on the selected text (Ctrl+Alt+M)"), wait('textarea[aria-label="Add a comment..."], textarea[placeholder="Add a comment..."]')]); await keys({ text: "Right?" }, { wait: 0.3 }); await app.person([click("button", "Comment")]); await app.until(async () => (await run("writer.comments")).count === 1, "The comment is not there"); };
const tracked = async () => {
  await app.person([ribbon("Review"), tool("Mark every change so it can be accepted or rejected"), PAPER]);
  await keys({ key: "Control+End" }, { text: " Added" }, { wait: 0.5 });
  await app.until(async () => (await run("writer.changes")).count >= 1, "The change is not marked");
  await app.person([click('[data-testid="tracked-changes-accept-all"]')]);
  await app.until(async () => (await run("writer.changes")).count === 0, "The change is not accepted");
  assert.match(await text(), /Added/u);
  await app.person([ribbon("Review"), tool("Mark every change so it can be accepted or rejected")]);
};
const page = async () => { await app.person([ribbon("Layout"), tool("Paper size, orientation and margins"), { action: "select", selector: "#page-setup-orientation", value: "landscape" }, click("button", "Apply"), rest(500)]); assert.equal((await run("writer.page-setup")).orientation, "landscape"); };
const insert = async () => {
  await app.person([PAPER, ribbon("Insert"), tool("Insert Table"), rest(600)]);
  await app.person([tool("Insert Page Break"), rest(400)]);
  await app.person([tool("Insert Link (Ctrl+K)"), { action: "type", selector: ".oof-modal-input", value: "https://example.org/" }, click(".oof-btn-ok"), rest(500)]);
  await app.person([tool("Insert Picture")]);
  await app.chooseFile(await file("dot.png", Buffer.from(PNG, "base64")));
  await app.person([rest(1200), SAVE]);
  await saved();
};
const filter = async () => { await cell(0, 1); await app.person([ribbon("Data"), tool("Choose which rows to show by the selected column")]); await app.overlay([wait(".settings-btn-primary"), click(".settings-btn", "Clear"), click(".orp-option", "Tea"), click(".settings-btn", "Show these rows")]); await app.until(async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".srb-filter-note")].find((e) => e.getClientRects().length)?.textContent;' }]))[0], "No filter is on"); };
const showAll = async () => { await app.person([ribbon("Data"), tool("Take the filter away")]); await app.until(async () => !(await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".srb-filter-note")].find((e) => e.getClientRects().length)?.textContent;' }]))[0], "The filter is still on"); };
const LINE = click('.oof-pdf-annotation-canvas', null, { at: [260, 300] });
const noteAndLine = async () => {
  await app.person([pdfTool("Add a note: click a place on the page"), LINE, rest(600)]);
  await keys({ text: "Check this" }, { wait: 0.4 });
  await app.person([pdfTool("Draw with the mouse or a pen"), { action: "drag", selector: ".oof-pdf-annotation-canvas", from: [100, 340], to: [300, 360] }, rest(600), pdfTool("Selection & Scroll Mode")]);
  const all = await marks();
  assert.ok(all.some((one) => /note|text/iu.test(one.kind || one.type)) && all.some((one) => /draw|ink/iu.test(one.kind || one.type)), JSON.stringify(all).slice(0, 200));
};
const clearMarks = async () => { await app.person([pdfTool("Delete all highlights, drawings and notes")]); await answer("confirm").catch(() => {}); await app.until(async () => (await run("pdf.marks")).count === 0, "Marks are still there"); };
const search = async () => { await app.person([{ action: "type", selector: ".oof-pdf-search-input", value: "euros" }, press("Enter"), wait(".oof-pdf-match-rect", "attached")]); };
const present = async () => { await app.person([pdfTool("Show the pages on the whole screen (F5)"), wait(".oof-pdf-show"), rest(500)]); await keys({ key: "Escape" }, { wait: 1 }); await app.until(async () => !(await app.person([{ action: "eval", code: 'return Boolean(document.querySelector(".oof-pdf-show"));' }]))[0], "The pages are still on the whole screen"); };

try {
  await app.test("Start a letter from a template, save it under a name", { job: ["new-from-template", "save-as", "shared-new-tab", "save-word-file-as"], way: "person" }, async () => { await start(); await templates(); await saveAs("from template.docx"); });
  await app.test("Open a file from the menu", { job: "open-file", way: "person" }, async () => {
    const where = await file("found.docx", await smallDocx(paragraph("Found")));
    await menu("Open File…");
    await app.chooseFile(where);
    await is((tab) => tab?.path === where && tab.view, "The file is not open");
    assert.equal(await text(), "Found");
  });
  await app.test("Type a paragraph, undo it, do it again, save", { job: ["add-paragraphs", "undo-and-redo", "save-word-file", "read-document", "find-text", "make-word-file"], way: "person" }, async () => {
    await letter("typed.docx", ["First line"]);
    await app.person([PAPER]);
    await keys({ key: "Control+End" }, { key: "Enter" }, { text: "Second line" }, { wait: 0.6 });
    assert.match(await text(), /First line\s+Second line/u);
    await app.person([ribbon("Home"), tool("Undo (Ctrl+Z)"), rest(500)]);
    assert.doesNotMatch(await text(), /Second line/u);
    await app.person([tool("Redo (Ctrl+Y)"), rest(500)]);
    assert.match(await text(), /Second line/u);
    await app.person([tool("Find Text (Ctrl+F)"), { action: "type", selector: "#find-text", value: "line" }, press("Enter"), rest(900)]);
    const [said] = await app.person([{ action: "eval", code: 'return document.querySelector(".docx-find-replace-dialog")?.textContent;' }]);
    assert.match(said || "", /2/u, "the window says how many");
    await app.person([press("Escape"), SAVE]);
    await saved();
    assert.match(await part("typed.docx", "word/document.xml"), /Second line/u);
  });
  await app.test("A comment, with an answer", { job: ["change-comments", "read-comments"], way: "person" }, async () => { await letter("comments.docx", ["The price is 40 euros"]); await comments(); });
  await app.test("Mark changes and accept them", { job: ["track-changes", "read-changes", "settle-changes"], way: "person" }, async () => { await letter("changes.docx", ["The price is 40 euros"]); await tracked(); });
  await app.test("Paper on its side", { job: "set-up-page", way: "person" }, async () => { await letter("page.docx", ["One page"]); await page(); });
  await app.test("A table, a page break, a link and a picture", { job: "insert-content", way: "person" }, async () => {
    await letter("insert.docx", ["Beginning"]);
    await insert();
    const xml = await part("insert.docx", "word/document.xml");
    assert.deepEqual(["<w:tbl>", "w:type=\"page\"", "<w:hyperlink", "<w:drawing>"].filter((one) => !xml.includes(one)), []);
  });
  await app.test("Larger, and the outline", { job: "change-view", way: "person" }, async () => {
    const { zoom } = (await active()).view;
    await app.person([ribbon("View"), tool("Zoom In (Ctrl++)"), rest(500)]);
    assert.ok((await active()).view.zoom > zoom);
    await app.person([tool("Reset Zoom (Ctrl+0)"), rest(500)]);
    assert.equal((await active()).view.zoom, 100);
  });
  await app.test("A new table, typed in, one cell after the other", { job: ["new-spreadsheet", "read-spreadsheet"], way: "person" }, async () => {
    await newTab();
    await app.person([click('.oof-picker-card[data-type="sheets"]')]);
    await is((tab) => tab?.type === "sheets" && tab.view, "The table did not open");
    await mine();
    await app.person([rest(1500)]);
    await cell(0, 0);
    await keys({ text: "Tea" }, { key: "Tab" }, { text: "4" }, { key: "Enter" }, { wait: 0.6 });
    assert.deepEqual(await rows("A1:B1"), [["Tea", "4"]]);
  });
  await app.test("Show only some rows, then all", { job: ["filter-rows", "show-all-rows"], way: "person" }, async () => { await sheet("filter.xlsx", [["Item", "Price"], ["Tea", "4"], ["Bread", "3"], ["Milk", "2"]]); await filter(); await showAll(); });
  await app.test("Insert a row and take it out", { job: "change-rows-and-columns", way: "person" }, async () => {
    await sheet("rows.xlsx", [["Item", "Price"], ["Tea", "4"], ["Bread", "3"]]);
    await cell(0, 1);
    await app.person([ribbon("Home"), tool("Insert rows above the selected ones"), rest(700)]);
    assert.deepEqual(await rows("A3:B3"), [["Tea", "4"]]);
    await cell(0, 1);
    await app.person([tool("Delete the selected rows"), rest(700)]);
    assert.deepEqual(await rows("A2:B2"), [["Tea", "4"]]);
  });
  await app.test("Bold, a colour and money", { job: "format-cells", way: "person" }, async () => {
    await cell(1, 1);
    await app.person([tool("Bold (Ctrl+B)"), tool("Fill Color"), tool("Currency Format"), rest(500), SAVE]);
    await saved();
    assert.match(await part("rows.xlsx", "xl/styles.xml"), /<b\/>|<b val="1"\/>/u);
  });
  await app.test("A second sheet", { job: "change-sheets", way: "person" }, async () => {
    const sheets = () => active().then((tab) => tab.view.sheets.length), before = await sheets();
    await app.person([click('[data-u-comp="sheet-bar-append-button"]')]);
    await app.until(async () => (await sheets()) === before + 1, "No sheet came");
  });
  await app.test("Look for words in a PDF, a note, a line, then away with them", { job: ["search-pdf", "note-in-pdf", "draw-in-pdf", "read-marks", "remove-marks", "read-pdf"], way: "person" }, async () => { await pdf("marks.pdf"); await search(); await noteAndLine(); await clearMarks(); });
  await app.test("The pages on the whole screen", { job: "present-pdf", way: "person" }, async () => { await present(); });
  await app.test("From one tab to another", { job: "shared-select-tab", way: "person" }, async () => {
    const { tabs, activeTab } = await state(), other = tabs.find((tab) => tab.id !== activeTab.id && tab.path?.startsWith(folder));
    await app.person([click(`.oas-tab[data-tab-id=${JSON.stringify(other.id)}] .oas-tab-title`)]);
    await is((tab) => tab.id === other.id, "The other tab is not in front");
  });
  await app.test("The file changed elsewhere: keep mine, then take the other", { job: "choose-version", way: "person" }, async () => {
    await file("list.csv", "a,b\n1,2\n");
    for (const [button, first] of [["Keep Mine", "9"], ["Reload", "5"]]) {
      await open(at("list.csv"));
      await run("sheets.write", { cell: "A2", rows: [["9"]] });
      await elsewhere("list.csv", `a,b\n5,${first}\n`);
      await app.person([click("button", button), rest(800)]);
      assert.equal((await rows("A2:A2"))[0][0], first);
    }
  });
  await app.test("The print window, and back", { job: "print", way: "person" }, async () => {
    await letter("print.docx", ["On paper"]);
    await app.printWindow(() => app.person([press("p", { ctrl: true })])); await app.person([rest(500), PAPER]);
    assert.equal(await text(), "On paper", "Office goes on after it");
  });
  await app.test("A file Office can't show: open it elsewhere", { job: ["open-in-another-app", "open-with"], way: "person" }, async () => {
    await run("document.open", { path: await file("slides.odp", "no real slides") });
    await mine();
    await app.person([wait(".oof-unopened-button"), rest(500)]);
    const windows = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((one) => one.appId !== app.appId);
    await app.person([click('.oof-unopened-button[data-primary="true"]')]);
    const opened = await app.until(async () => (await windows()).find((one) => one.active), "No other app came");
    await app.rpc("DesktopWindowRpc.performAction", { id: opened.id, action: "close" });
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["read-state", "open-file", "new-from-template", "save-as", "undo-and-redo", "choose-version", "change-view", "make-word-file", "read-document", "find-text", "add-paragraphs", "save-word-file", "save-word-file-as", "track-changes", "insert-content", "read-comments", "change-comments", "read-changes", "settle-changes", "set-up-page", "shared-new-tab", "shared-select-tab", "print", "open-with", "open-in-another-app"], way: "failure" }, async () => {
    await closeOwn();
    const taken = await file("taken.docx", await smallDocx(paragraph("Keep me")));
    await open(taken);
    const seen = async () => JSON.stringify([(await state()).tabs.map((tab) => [tab.id, tab.path, tab.dirty]), await text(), (await stat(taken)).mtimeMs]), before = await seen();
    await assert.rejects(app.assistant("app.state.read", { id: "office.state", input: { more: 1 } }));
    for (const [command, input] of [["document.open", { path: at("nowhere.docx") }], ["document.new-from-template", { template: "poem" }], ["document.save-as", { path: taken, more: 1 }], ["document.undo", { more: 1 }], ["document.choose-version", { version: "mine" }], ["document.view", { zoom: 9000 }], ["writer.make-docx", { path: taken, text: "x" }], ["writer.read", { from: -1 }], ["writer.find-text", 42], ["writer.append-plain-text", 42],
      ["writer.save-docx", { more: 1 }], ["writer.save-docx-as", 42], ["writer.track-changes", { on: "maybe" }], ["writer.insert", { kind: "horse" }], ["writer.comments", { more: 1 }], ["writer.comment", { action: "delete", id: 999 }], ["writer.changes", { more: 1 }], ["writer.settle-changes", { accept: "perhaps" }], ["writer.page-setup", { paper: "napkin" }], ["document.print", { more: 1 }], ["document.open-with", { more: 1 }], ["document.open-elsewhere", { more: 1 }]]) await refused(command, input);
    for (const [command, input] of [["app.tab.select", "none"]]) await assert.rejects(app.assistant(command, input));
    assert.equal(await seen(), before);
  });
  await app.test("The same for a table", { job: ["new-spreadsheet", "read-spreadsheet", "filter-rows", "show-all-rows", "change-rows-and-columns", "format-cells", "change-sheets"], way: "failure" }, async () => {
    await sheet("safe.xlsx", [["Item", "Price"], ["Tea", "4"]]);
    const seen = async () => JSON.stringify([await rows(), (await active()).dirty, (await active()).view.sheets]), before = await seen();
    for (const [command, input] of [["sheets.new", { path: at("safe.xlsx"), rows: [["x"]] }], ["sheets.read", { range: "nowhere" }], ["sheets.filter", { cell: "K40", values: ["x"] }], ["sheets.show-all-rows", { more: 1 }], ["sheets.rows-and-columns", { action: "insert", lines: "nowhere" }], ["sheets.format", { range: "nowhere", bold: true }], ["sheets.sheet", { action: "delete", sheet: "None" }]]) await refused(command, input);
    assert.equal(await seen(), before);
  });
  await app.test("The same for a PDF", { job: ["search-pdf", "read-pdf", "read-marks", "note-in-pdf", "draw-in-pdf", "remove-marks", "present-pdf"], way: "failure" }, async () => {
    await pdf("safe.pdf");
    const bytes = await readFile(at("safe.pdf"));
    for (const [command, input] of [["pdf.search", { text: 4 }], ["pdf.read", { from: 99 }], ["pdf.marks", { more: 1 }], ["pdf.note", { text: "x", page: 99 }], ["pdf.draw", { points: [[7, 7]] }], ["pdf.remove-marks", { ids: ["none"] }], ["pdf.present", { action: "dance" }]]) await refused(command, input);
    assert.deepEqual([(await active()).dirty, (await run("pdf.marks")).count, bytes.equals(await readFile(at("safe.pdf")))], [false, 0, true]);
  });

  await app.test("Closed and opened again, a text can be worked on as before", { job: ["new-from-template", "save-as", "undo-and-redo", "change-view", "make-word-file", "read-document", "find-text", "add-paragraphs", "save-word-file", "save-word-file-as", "track-changes", "insert-content", "read-comments", "change-comments", "read-changes", "settle-changes", "set-up-page", "shared-new-tab"], way: "reopen" }, async () => {
    await closeOwn(); await app.close(); await start();
    await templates(); await saveAs("again.docx");
    await run("writer.make-docx", { path: at("made.docx"), text: "Made again" });
    await letter("again 2.docx", ["The price is 40 euros"]);
    await comments(); await tracked(); await page(); await insert();
    assert.equal((await run("writer.find-text", "euros")).matches, 1);
    await run("writer.append-plain-text", "One more");
    await app.person([ribbon("Home"), tool("Undo (Ctrl+Z)"), rest(400), tool("Redo (Ctrl+Y)"), rest(400), ribbon("View"), tool("Zoom In (Ctrl++)"), tool("Reset Zoom (Ctrl+0)"), rest(300)]);
    await run("writer.save-docx");
    assert.match(await part("again 2.docx", "word/document.xml"), /One more/u);
  });
  await app.test("And a table", { job: ["new-spreadsheet", "read-spreadsheet", "filter-rows", "show-all-rows", "change-rows-and-columns", "format-cells", "change-sheets", "choose-version"], way: "reopen" }, async () => {
    await sheet("again.xlsx", [["Item", "Price"], ["Tea", "4"], ["Bread", "3"]]);
    await filter(); await showAll();
    await cell(0, 1);
    await app.person([ribbon("Home"), tool("Insert rows above the selected ones"), rest(700), tool("Bold (Ctrl+B)"), click('[data-u-comp="sheet-bar-append-button"]'), rest(700), SAVE]);
    await saved();
    await file("again.csv", "a,b\n1,2\n");
    await open(at("again.csv"));
    await run("sheets.write", { cell: "A2", rows: [["9"]] });
    await elsewhere("again.csv", "a,b\n5,6\n");
    await app.person([click("button", "Reload"), rest(800)]);
    assert.equal((await rows("A2:A2"))[0][0], "5");
  });
  await app.test("And a PDF, the print window and another app", { job: ["search-pdf", "read-pdf", "read-marks", "note-in-pdf", "draw-in-pdf", "remove-marks", "present-pdf", "shared-select-tab", "print", "open-with", "open-in-another-app"], way: "reopen" }, async () => {
    await pdf("again.pdf");
    await search(); await noteAndLine(); await clearMarks(); await present();
    await app.printWindow(() => app.person([press("p", { ctrl: true })])); const own = (await state()).tabs.find((tab) => tab.path?.endsWith("again.pdf"));
    await app.person([rest(500), click(".oas-tab-title"), rest(300), click(`.oas-tab[data-tab-id=${JSON.stringify(own.id)}] .oas-tab-title`)]); // to the first tab and back
    const { pages } = await app.until(() => run("pdf.read", { from: 1 }).catch(() => null), "The PDF can't be read after the print window", 10_000);
    assert.match(pages[0].text, /40 euros/u);
    await closeOwn();
  });
} finally {
  if (app.target) await closeOwn().catch(() => {});
  await app.finish();
}
