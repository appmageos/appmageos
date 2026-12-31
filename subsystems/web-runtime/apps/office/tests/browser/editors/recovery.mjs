// Unsaved work after a crash, in the real app: the page is taken away in the middle of the work and Office starts again.
// Usage: node recovery.mjs <page address> <devtools address> <work folder, with plain-lines.docx and plain-list.xlsx>
import assert from "node:assert/strict";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, work] = process.argv.slice(2);
const at = name => path.join(work, name), wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 400)}`); } };
const start = async options => { const opened = await openPage(page, devtools); await opened.evaluate(startOffice, options); await opened.evaluate(helpers); return opened; };
const helpers = async () => {
  window.ready = async tab => until(() => { const editor = app.tabAdapters.get(tab.id); return (editor?.ready || (editor?.canExportDocx?.() && editor.editorView?.())) && editor; });
  window.open = async file => { await app.loadFile(file); const tab = app.documentTabs.find(item => item.path === file); await ready(tab); await sleep(800); return tab; };
  window.state = async () => { const list = []; for (const tab of app.documentTabs) { if (tab.dirty) { app.selectTab(tab.id); await ready(tab); await sleep(600); } const editor = app.tabAdapters.get(tab.id);
    list.push({ path: tab.path, title: tab.title, dirty: Boolean(tab.dirty), text: !tab.dirty ? null : tab.docType === "writer" ? editor.plainText() : editor._editText({ row: 0, column: 0 }), bar: app.changeBar.visible ? app.changeBar.message : null }); } return list; };
};
const KEPT = 4500;   // longer than Office waits after the last change

try {
  for (const name of ["changed", "emptied"]) await copyFile(at("plain-lines.docx"), at(`${name}.docx`));
  for (const name of ["sheet", "conflict"]) await copyFile(at("plain-list.xlsx"), at(`${name}.xlsx`));
  const original = await readFile(at("changed.docx"));

  let office = await start({ keep: false });
  await office.evaluate(async (changed, sheet, conflict) => {
    const fresh = app.newUntitledTab("writer"); (await ready(fresh)).appendPlainText("never saved anywhere");
    (await ready(await open(changed))).appendPlainText("typed before the crash");
    for (const file of [sheet, conflict]) await (await ready(await open(file)))._writeCell({ row: 0, column: 0 }, "Cherries");
  }, at("changed.docx"), at("sheet.xlsx"), at("conflict.xlsx"));
  await wait(KEPT);
  const second = await start({ keep: true });
  const beside = await second.evaluate(() => state());
  check("a second window leaves the work of an open one alone", () => assert.deepEqual(beside.filter(tab => tab.dirty), []));
  await second.close();
  await office.close();
  await writeFile(at("conflict.xlsx"), await readFile(at("budget-rich.xlsx")));
  const untouched = await readFile(at("changed.docx"));
  check("the file itself is untouched", () => assert.deepEqual(untouched, original));

  office = await start({ keep: true });
  const back = await office.evaluate(() => state()), of = name => back.find(tab => tab.path === at(name)) || {};
  check("a document that was never saved is back", () => assert.match(back.find(tab => !tab.path && tab.dirty)?.text || "", /never saved anywhere/u));
  check("the change to a document is back, unsaved, and Office says so", () => { assert.match(of("changed.docx").text, /typed before the crash/u); assert.match(of("changed.docx").bar, /stopped before/u); });
  check("the change to a spreadsheet is back", () => assert.equal(of("sheet.xlsx").text, "Cherries"));
  check("a file that another program changed meanwhile is not overwritten: the person chooses", () => assert.match(of("conflict.xlsx").bar, /changed on disk/u));
  const saved = await office.evaluate(async file => { app.selectTab(app.documentTabs.find(tab => tab.path === file).id); return app.saveActiveFile(); }, at("changed.docx"));
  check("saving it writes the file", () => assert.equal(saved, true));
  const fileAgain = await office.evaluate(async file => { const tab = app.documentTabs.find(item => item.path === file); await app.closeTab(tab.id); return (await ready(await open(file))).plainText(); }, at("changed.docx"));
  check("the saved file holds the recovered work", () => assert.match(fileAgain, /typed before the crash/u));
  await office.evaluate(async file => { (await ready(await open(file))).appendPlainText("typed before the second crash"); }, at("changed.docx"));
  await wait(KEPT);
  await office.close();
  office = await start({ keep: true, file: at("changed.docx") });
  const direct = await office.evaluate(() => state());
  check("opening the file itself after a crash also brings its unsaved work back", () => assert.match(direct.find(tab => tab.path === at("changed.docx"))?.text || "", /before the second crash/u));
  // Don't Save, a new document meanwhile, Cancel: the window stays
  const stays = await office.evaluate(async () => {
    const copies = async () => (await app.recovery.store.all()).filter(copy => copy.path).length, seen = [await copies()], { showDialog } = app;
    let extra = null;
    app.showDialog = async () => {
      if (extra) { seen.push(await copies()); return "cancel"; }
      extra = { id: "tab-extra", path: null, title: "extra", docType: "writer", dirty: true };
      app.documentTabs.push(extra);
      return "discard";
    };
    const closed = await app.handleAppRequestClose();
    app.documentTabs.splice(app.documentTabs.indexOf(extra), 1);
    app.showDialog = showDialog;
    await until(async () => await copies() === seen[0]);
    return [closed, seen];
  });
  check("Don't Save and then Cancel: the copy went, and is back while the window stays", () => { const [closed, [before, during]] = stays; assert.deepEqual([closed, before > 0, during], [false, true, 0]); });
  await office.evaluate(async () => { app.showDialog = async () => "discard"; await app.handleAppRequestClose(); });
  await office.close();
  office = await start({ keep: true });
  const after = await office.evaluate(() => state());
  check("saved work and work given up with Don't Save do not come back", () => assert.deepEqual(after.filter(tab => tab.dirty), []));
  await office.close();

  // a copy that the editor cannot read is not thrown away
  office = await start({ keep: true });
  await office.evaluate(async file => { (await ready(await open(file))).appendPlainText("in a copy that gets damaged"); }, at("changed.docx"));
  await wait(KEPT);
  await office.evaluate(async () => { const { store } = app.recovery; for (const copy of await store.all()) await store.put({ ...copy, bytes: copy.bytes.slice(0, 300) }); });
  await office.close();
  const unread = async () => { office = await start({ keep: true }); return office.evaluate(async file => {
    const tab = app.documentTabs.find(item => item.path === file); app.selectTab(tab.id);
    const editor = await until(() => tab.copyAside && !tab.dirty && app.tabAdapters.get(tab.id)?.canExportDocx?.() && app.tabAdapters.get(tab.id));
    return { bar: app.changeBar.visible && app.changeBar.message, text: editor.plainText(), copies: (await app.recovery.store.all()).length }; }, at("changed.docx")); };
  for (const time of ["", ", and again at the next start"]) {
    const shown = await unread();
    check(`a copy that cannot be opened is kept and said${time}; the file itself is shown`, () => { assert.match(shown.bar, /could not open your unsaved changes/u); assert.equal(shown.copies, 1); assert.match(shown.text, /typed before the crash/u); });
    if (!time) await office.close();
  }
  await office.evaluate(async () => { for (const copy of await app.recovery.store.all()) await app.recovery.store.delete(copy.id); });
  await office.close();

  // what Office before 0.3.1 left behind: an empty file, and its content in the list of open tabs
  const content = (await readFile(at("emptied.docx"))).toString("base64");
  await writeFile(at("emptied.docx"), "");
  office = await openPage(page, devtools);
  await office.evaluate((file, content) => localStorage.setItem("oof-tabs-state", JSON.stringify({ activeIndex: 0, tabs: [{ path: file, title: "emptied.docx", content, originalContent: content, dirty: true }] })), at("emptied.docx"), content);
  await office.evaluate(startOffice, { keep: true });
  await office.evaluate(helpers);
  const [emptied] = await office.evaluate(() => state());
  check("an emptied file gets its content back when an earlier Office still had it", () => { assert.ok(emptied.text.length > 20); assert.match(emptied.bar, /is empty, but/u); });
  // an empty file has nothing to lose: a question about lost contents would make no sense, and its Cancel would leave the file empty
  const asked = await office.evaluate(async () => { const asked = []; app.showDialog = async (...question) => { asked.push(question[1]); return "cancel"; }; await app.saveActiveFile(); return asked; });
  check("saving asks nothing", () => assert.deepEqual(asked, []));
  const size = (await stat(at("emptied.docx"))).size;
  check("and saving puts it back", () => assert.ok(size > 5000, `${size} bytes`));
  await office.close();
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message}`); }
process.exitCode = failed ? 1 : 0;
