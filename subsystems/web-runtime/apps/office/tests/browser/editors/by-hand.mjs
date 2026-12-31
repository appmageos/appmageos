// The steps of tests/live/everyday.live.mjs that act for a person's hands, in the real editors: each one must change the document.
// Usage: node by-hand.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { smallPdf } from "../../../../../../../scripts/test/small-pdf.mjs";
import { CHOOSE_ALL, FILL_CELL, MARK_SECOND_LINE, PRESS, TYPE_AT_END, TYPE_INTO } from "../../by-hand.mjs";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
const expect = async (name, read, expected) => { try { assert.deepEqual(await read(), expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 600)}`); } };
const step = code => evaluate(async code => { const done = await new (async () => {}).constructor(code)(); await sleep(600); return done; }, code);
const words = async () => (await evaluate(async () => (await app.readWriterText({})).result.text));

try {
  await evaluate(startOffice);
  await evaluate(async () => { document.querySelector('.oof-picker-card[data-type="writer"]').click(); await until(() => app.openEdits?.view); });
  await expect("typing", async () => { await step(TYPE_AT_END("Dear Anna")); return words(); }, "Dear Anna");
  await expect("bold with the button", async () => { await step(CHOOSE_ALL); await step(PRESS("bi-type-bold", 0)); return evaluate(() => { let bold = false; app.openEdits.view.state.doc.descendants(node => { if (node.isText) bold = node.marks.some(mark => mark.type.name === "bold"); }); return bold; }); }, true);
  await expect("replacing in the find window", async () => {
    await step(PRESS("bi-arrow-left-right", 0));
    await evaluate(() => until(() => Boolean(document.querySelector("#replace-text"))));
    await step(TYPE_INTO("#find-text", "Anna")); await step(TYPE_INTO("#replace-text", "Ben"));
    await step('document.querySelectorAll(".docx-find-replace-dialog-button")[1].click();');
    return words();
  }, "Dear Ben");
  await expect("a word that isn't there, then one that is", async () => {
    const seen = () => evaluate(() => [document.querySelector(".docx-find-replace-dialog").innerText.includes("No results"), document.querySelectorAll(".docx-find-replace-dialog-button")[1].disabled]);
    await step(TYPE_INTO("#find-text", "Rome")); await step(TYPE_INTO("#replace-text", "Ben"));
    const missing = await seen();
    await step(TYPE_INTO("#find-text", "Dear")); await step(TYPE_INTO("#replace-text", "My"));
    return [missing, await seen()];
  }, [[true, true], [false, false]]);
  await step(CHOOSE_ALL);
  await evaluate(async () => { const before = app.openEdits.view; app.newUntitledTab("writer"); await until(() => app.openEdits?.view && app.openEdits.view !== before); });
  await expect("the find window doesn't start with words chosen in another document", async () => {
    await step(PRESS("bi-arrow-left-right", 0));
    return evaluate(async () => { await until(() => document.querySelectorAll("#find-text").length); await sleep(300); return [...document.querySelectorAll("#find-text")].at(-1).value; });
  }, "");
  await evaluate(async () => { app.newUntitledTab("sheets"); await until(() => app.currentAdapter?.ready ?? app.tabAdapters.get(app.activeTabId)?.ready); });
  const cells = range => evaluate(async range => (await app.readSheet({ range })).result.rows, range).catch(error => error.message);
  await expect("a formula in the bar", async () => { await step(FILL_CELL("=6*7")); return cells("A1:A1"); }, [["42"]]);
  await evaluate(async () => { await app.createSheet({ rows: [["Price"], ["4"], ["3"], ["2"]] }); });
  await expect("sorting with the button", async () => { await step(PRESS("bi-sort-alpha-down", 2)); return cells("A1:A4"); }, [["Price"], ["2"], ["3"], ["4"]]);
  const file = path.join(folder, "by-hand.pdf");
  await writeFile(file, smallPdf(["Agreement", "The price is 40 euros."]), "latin1");
  await evaluate(async file => { await app.openDocumentFile({ path: file }); await until(() => app.tabAdapters.get(app.activeTabId)?.markTools && document.querySelector(".oof-pdf-page-container canvas")); await sleep(800); }, file);
  await expect("marking words in a PDF", async () => { await step(MARK_SECOND_LINE); return evaluate(async () => (await app.readPdfMarks({})).result.count); }, 1);
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message.slice(0, 600)}`); } finally { await close(); }
process.exitCode = failed ? 1 : 0;
