// Working in a spreadsheet with the keyboard, in the real grid and the system's theme: the sheet is readable, every key does
// what it says, and the saved file holds it. Usage: node spreadsheet.mjs <page address> <devtools address> <workbook>
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, file] = process.argv.slice(2);
const { evaluate, key, type, click, close } = await openPage(page, devtools);
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 300)}`); } };
/** The selected cell, its content in the formula bar and whether the tab has unsaved changes. */
const now = async () => { await new Promise(resolve => setTimeout(resolve, 300)); return evaluate(() => [sheet.ribbonBar.coordEl.textContent, sheet.ribbonBar.formulaInput.value, app.currentTab.dirty]); };
const expect = async (name, ...expected) => { const state = await now(); check(name, () => assert.deepEqual(state.slice(0, expected.length), expected)); };

try {
  await evaluate(startOffice);
  const grid = await evaluate(async file => {
    await app.loadFile(file);
    const { id } = app.currentTab;
    window.sheet = await until(() => app.tabAdapters.get(id)?.ready && app.tabAdapters.get(id));
    const canvas = await until(() => sheet.canvasWrapper.querySelector("canvas"));
    await sleep(700);
    const { x, y } = canvas.getBoundingClientRect();
    return { x, y, paper: getComputedStyle(canvas).backgroundColor };
  }, file);
  check("cells are dark on white, in a dark theme too", () => assert.equal(grid.paper, "rgb(255, 255, 255)"));
  await click(grid.x + 90, grid.y + 60);
  await expect("a click selects the cell and shows its content", "A2", "Pears", false);
  await key("ArrowUp"); await expect("Up", "A1", "Apples", false);
  await key("ArrowRight"); await expect("Right", "B1");
  await key("ArrowLeft"); await key("ArrowDown"); await expect("Left and Down", "A2", "Pears", false);
  await type("figs"); await key("Enter"); await expect("typing and Enter go on to the next row", "A3");
  await key("ArrowUp"); await expect("the cell holds what was typed", "A2", "figs", true);
  await key("z", { ctrl: true }); await expect("undo", "A2", "Pears");
  await key("y", { ctrl: true }); await expect("redo", "A2", "figs");
  await key("Delete"); await expect("Delete empties the cell", "A2", "");
  await key("z", { ctrl: true }); await expect("undo brings it back", "A2", "figs");
  await key("F2"); await type("s"); await key("Tab"); await key("ArrowLeft"); await expect("F2 changes the content, Tab goes right", "A2", "figss");
  await type("no"); await key("Escape"); await expect("Escape gives up what was typed", "A2", "figss");
  await key("b", { ctrl: true }); await now();
  const saved = await evaluate(() => app.saveActiveFile());
  check("Save", () => assert.equal(saved, true));
  const workbook = await ZipPackage.open(new Uint8Array(await readFile(file)));
  const cells = await workbook.text("xl/worksheets/sheet1.xml"), styles = await workbook.text("xl/styles.xml"), strings = await workbook.text("xl/sharedStrings.xml") || "";
  check("the saved file holds the typed cell", () => assert.match(cells + strings, /figss/u));
  check("the saved cell is bold", () => {
    const style = Number(/<c [^>]*r="A2"[^>]*>/u.exec(cells)[0].match(/ s="(\d+)"/u)[1]);
    const format = styles.match(/<cellXfs.*?<\/cellXfs>/su)[0].match(/<xf .*?(?:\/>|<\/xf>)/gsu)[style];
    const font = styles.match(/<fonts.*?<\/fonts>/su)[0].match(/<font\/>|<font>.*?<\/font>/gsu)[Number(/fontId="(\d+)"/u.exec(format)[1])];
    assert.match(font, /<b(?:\/| val="1")/u);
  });
} finally {
  await close();
}
process.exitCode = failed ? 1 : 0;
