// Text that Writer lays out outside the paper, in the real editor: table rows taller than a page, and tables wider than the text.
// Usage: node cut.mjs <page address> <devtools address> <work folder>. CUT_ONLY=<pattern> looks only at the documents with such a name, SHOTS=1 prints pictures as "SHOT <name> <base64>".
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipPackage } from "../../../src/client/core/ZipPackage.js";
import { paragraph, smallDocx, table, textBoxes } from "../../small-docx.mjs";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, work] = process.argv.slice(2), at = name => path.join(work, name);
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 400)}`); } };

/** Paragraphs of numbered words: each word is in the document once, so a missing or doubled one is seen. */
const numbered = (mark, paragraphs, words = 12) => Array.from({ length: paragraphs }, (_, line) => paragraph(Array.from({ length: words }, (_, word) => `${mark}${line * words + word}`).join(" "))).join("");
const wordsOf = xml => [...xml.matchAll(/<w:t [^>]*>([^<]*)/gu)].flatMap(([, text]) => text.split(" ")).filter(Boolean);
const WIDE = [1737, 1733, 1733, 1501, 1380, 1522, 1556, 500], names = row => WIDE.map((_, column) => `${row}${column}`);   // 11662 of the paper's 11906, the text is 9906 wide
const tall = (rows, columns) => Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => `${row}${"abcdefgh"[column]}`));
const section = (width, height) => `<w:p><w:pPr><w:sectPr><w:pgSz w:w="${width}" w:h="${height}"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000"/></w:sectPr></w:pPr></w:p>`;
const documents = {
  "tall-row": paragraph("before") + table([[numbered("a", 90), numbered("b", 20, 3)]], [7400, 1500]) + paragraph("after"),
  "tall-row-between": numbered("p", 12) + table([["head", "row"], [numbered("a", 90), numbered("b", 70, 3)], ["last", "one"]], [7400, 1500]) + numbered("q", 5),
  "tall-row-header": table([["head", "row"]], [7400, 1500], { row: "<w:tblHeader/>" }).replace(/<\/w:tbl>.*$/su, "") + table([[numbered("a", 90), "side"]], [7400, 1500]).replace(/^.*?<\/w:tblGrid>/su, "") + paragraph("after"),
  "tall-row-inner-table": table([[numbered("a", 40) + table([["in1", "in2"], ["in3", "in4"]], [2000, 2000]) + numbered("c", 50), "side"]], [7400, 1500]) + paragraph("after"),
  "floating-centre": paragraph("before") + table([names("x"), names("y")], WIDE, { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="center" w:tblpY="226"' }) + paragraph("after"),
  "floating-left-of-margin": paragraph("before") + table([names("x"), names("y")], WIDE, { place: 'w:vertAnchor="text" w:horzAnchor="page" w:tblpX="400" w:tblpY="226"' }) + paragraph("after"),
  "floating-in-the-text": numbered("p", 10) + table([names("x").slice(0, 2), names("y").slice(0, 2)], [2000, 2000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpX="0" w:tblpY="60"' }) + numbered("q", 10),
  "floating-right": numbered("p", 3) + table([names("x").slice(0, 3), names("y").slice(0, 3)], [2200, 2200, 1500], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="right" w:tblpY="60"' }) + numbered("q", 10),
  "floating-page-foot": paragraph("before") + table([names("x"), names("y")], WIDE, { place: 'w:vertAnchor="page" w:horzAnchor="margin" w:tblpXSpec="center" w:tblpY="13000"' }) + numbered("q", 70),
  // the last column holds four letters: a longer word is painted in two pieces there
  "floating-taller-than-a-page": paragraph("before") + table(tall(80, WIDE.length), WIDE, { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="center" w:tblpY="226"' }) + paragraph("after"),
  "floating-tall-with-room-beside": numbered("p", 5) + table(tall(120, 2), [2000, 2000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpX="0" w:tblpY="60"' }) + numbered("q", 30),
  "floating-tall-right": numbered("p", 5) + table(tall(120, 2), [2000, 2000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="right" w:tblpY="60"' }) + numbered("q", 30),
  "floating-tall-on-a-place": numbered("p", 5) + table(tall(120, 2), [2000, 2000], { place: 'w:vertAnchor="page" w:horzAnchor="page" w:tblpX="1500" w:tblpY="3000"' }) + numbered("q", 30),
  "floating-tall-row": numbered("p", 5) + table([[numbered("a", 90, 6), "side"]], [3500, 1000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpX="0" w:tblpY="60"' }) + numbered("q", 5),
  "floating-far-below-the-text": paragraph("before") + table(tall(45, 2), [2000, 2000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpX="0" w:tblpY="6000"' }) + numbered("q", 5),
  "floating-low-on-the-page": paragraph("before") + table(tall(20, 2), [2000, 2000], { place: 'w:vertAnchor="page" w:horzAnchor="margin" w:tblpX="0" w:tblpY="14000"' }) + numbered("q", 5),
  "floating-in-a-lower-page": numbered("p", 3) + section(11906, 16838) + numbered("s", 2) + table(tall(45, 2), [2000, 2000], { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpX="0" w:tblpY="60"' }) + numbered("q", 5) + section(16838, 11906) + numbered("t", 3),
};
const TOO_WIDE = [4000, 4000, 4000, 4000], tooWide = table([["one", "two", "three", "hidden words here"]], TOO_WIDE, { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="center" w:tblpY="226"' });

/** In the page: the file open, and Writer's own measurement of it. */
const open = async (file, language = "en", installed = null) => {
  const words = await (await fetch(`/i18n/${language}.json`)).json(), files = app.rpc.bind(app);
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
  const get = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  window.launched = [];
  for (const old of [...app.documentTabs]) { old.dirty = false; await app.closeTab(old.id); }   // one document at a time
  Object.assign(app, { t: (text, values = {}) => String(words[text] ?? text).replace(/\{(\w+)\}/gu, (_, key) => values?.[key] ?? ""),
    rpc: async (method, params) => method.endsWith("getAssociationsForFile") ? { apps: installed ? [installed] : [], defaultAppId: installed?.id || null, suggestedApp: get } : method.endsWith("launchApp") ? (launched.push(params), { success: true }) : files(method, params) });
  await app.loadFile(file);
  const tab = window.tab = app.documentTabs.find(item => item.path === file), editor = window.editor = await until(() => { const ready = app.tabAdapters.get(tab.id); return ready?.canExportDocx?.() && ready; });
  await editor.losses;
  await until(() => editor.cutText?.checked, 15000).catch(() => {});
  return { cut: editor.cutText ?? null, bar: app.changeBar.visible ? app.changeBar.message : null, state: tab && app._cutTextState ? app._cutTextState(tab, editor) : null };
};
/** In the page: every word that can be seen on paper, page by page, measured letter by letter without Writer's own measurement. */
const seen = async () => {
  const words = [], boxes = [], over = [], host = app.tabContainers.get(tab.id);
  for (let index = 0; index < host.querySelectorAll(".layout-page").length; index += 1) {
    const sheet = host.querySelectorAll(".layout-page")[index];
    sheet.scrollIntoView({ block: "center" });
    await sleep(150);
    const paper = sheet.getBoundingClientRect(), walk = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) for (const { 0: word, index: start } of walk.currentNode.data.matchAll(/\S+/gu)) {
      const range = document.createRange();
      range.setStart(walk.currentNode, start); range.setEnd(walk.currentNode, start + word.length);
      const { left, right, top, bottom } = range.getBoundingClientRect(), clip = walk.currentNode.parentElement.closest(".layout-page-content > .layout-table")?.getBoundingClientRect() || paper;
      if (left >= paper.left - 1 && right <= paper.right + 1 && top >= Math.max(paper.top, clip.top) - 2 && bottom <= Math.min(paper.bottom, clip.bottom) + 2) words.push(word); else continue;
      const middle = (top + bottom) / 2, below = boxes.find(other => other.index === index && other.left < right - 1 && other.right > left + 1 && other.top < middle && other.bottom > middle);
      if (below) over.push(`${word} on ${below.word}`);
      boxes.push({ word, index, left, right, top, bottom });
    }
  }
  return { words, over };
};

try {
  const opened = await openPage(page, devtools);
  await opened.evaluate(startOffice, {});
  for (const [name, body] of Object.entries(documents)) {
    await writeFile(at(`${name}.docx`), await smallDocx(body));
    if (process.env.CUT_ONLY && !new RegExp(process.env.CUT_ONLY, "u").test(name)) continue;
    const { cut, bar } = await opened.evaluate(open, at(`${name}.docx`)), { words, over } = await opened.evaluate(seen), all = wordsOf(body), counts = new Map();
    const foot = await opened.evaluate(() => { const sheet = app.tabContainers.get(tab.id).querySelector(".layout-page"), grid = sheet.querySelector(".layout-page-content > .layout-table"); return grid ? (grid.getBoundingClientRect().top - sheet.getBoundingClientRect().top) / sheet.getBoundingClientRect().height : 0; });
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    const repeats = name === "tall-row-header" ? ["head", "row"] : [];
    check(`${name}: every word is on paper`, () => assert.deepEqual(all.filter(word => !counts.has(word)).length, 0, `${all.filter(word => !counts.has(word)).length} of ${all.length} words can't be seen, the first is ${all.find(word => !counts.has(word))}`));
    check(`${name}: no word is there twice`, () => assert.deepEqual([...counts].filter(([word, count]) => count > 1 && !repeats.includes(word)).map(([word]) => word).slice(0, 5), []));
    check(`${name}: no word lies on another`, () => assert.deepEqual(over.slice(0, 3), []));
    if (name === "floating-page-foot") check("a table the file puts at the foot of the page stays there", () => assert.ok(words.indexOf("x0") > words.indexOf("before") && foot > 0.7, `at ${foot} of the page`));
    check(`${name}: measured, and nothing is said`, () => assert.deepEqual([cut, bar], [{ checked: true, pages: [], characters: 0 }, null]));
    if (process.env.SHOTS) for (const number of [1, 2]) {
      if (!await opened.evaluate(async number => { const sheet = document.querySelector(`.layout-page[data-page-number="${number}"]`); sheet?.scrollIntoView({ block: "end" }); await sleep(300); return Boolean(sheet); }, number)) continue;
      console.log(`SHOT cut-${name}-${number} ${(await opened.send("Page.captureScreenshot", { format: "jpeg", quality: 60 })).result.data}`);
    }
  }

  // a text box can't go on on the next page, in Word neither: what runs off the paper is said
  const lines = Array.from({ length: 120 }, (_, line) => paragraph(`w${line}`)).join("");
  await writeFile(at("tall-text-box.docx"), await smallDocx(textBoxes(["@"]).replaceAll(paragraph("@"), lines)));
  const box = await opened.evaluate(open, at("tall-text-box.docx"));
  check("a text box taller than the paper is said", () => { assert.deepEqual(box.cut?.pages, [1]); assert.match(box.bar || "", /some text runs off the paper/u); });

  // a word in the second piece of a tall row: click, type, save
  await opened.evaluate(open, at("tall-row.docx"));
  const spot = await opened.evaluate(async () => {
    const runs = [...document.querySelectorAll(".layout-page[data-page-number='2'] .layout-table .layout-run-text")], run = runs[3];
    run.scrollIntoView({ block: "center" });
    await sleep(400);
    const box = run.getBoundingClientRect();
    return { x: box.left + 1, y: box.top + box.height / 2, text: run.textContent };
  });
  await opened.click(spot.x + 0.5, spot.y);
  await opened.type("typed");
  await new Promise(resolve => setTimeout(resolve, 900));
  const xml = await ZipPackage.open(new Uint8Array(await opened.evaluate(async () => [...await editor.exportBytes(".docx")]))).text("word/document.xml");
  check("a click in the second piece of a tall row puts the letters there", () => assert.ok(xml.replace(/<[^>]+>/gu, "").includes(`typed${spot.text.trim().slice(0, 12)}`), `not before “${spot.text.slice(0, 12)}”`));

  // from a change until it is measured the state claims nothing: read at once, then again when the pages have settled
  await opened.evaluate(open, at("tall-row.docx"));
  const changed = await opened.evaluate(async () => {
    const before = editor.cutText.checked;
    editor.appendPlainText("one more line");
    const appended = app.officeState().activeTab.cutText.checked;
    await until(() => editor.cutText.checked, 15000);
    editor.insertTable();
    const inserted = app.officeState().activeTab.cutText.checked;
    await until(() => editor.cutText.checked, 15000);
    return [before, appended, inserted, app.officeState().activeTab.cutText.checked];
  });
  check("right after a change the state says that it is not measured, and later that it is", () => assert.deepEqual(changed, [true, false, false, true]));

  // tables wider than the paper: no layout can show them, so it is said
  const long = numbered("p", 900) + tooWide + paragraph("after");
  await writeFile(at("too-wide.docx"), await smallDocx(paragraph("before") + tooWide + paragraph("after")));
  await writeFile(at("too-wide-far.docx"), await smallDocx(long));
  const far = await opened.evaluate(open, at("too-wide-far.docx"));
  const painted = await opened.evaluate(() => [...app.tabContainers.get(tab.id).querySelectorAll(".layout-page")].map(sheet => sheet.childElementCount > 0));
  check("a page nobody scrolled to is measured too, and left empty again", () => { assert.ok(painted.length > 8, `${painted.length} pages`); assert.deepEqual([far.cut?.pages, painted.at(-1)], [[painted.length], false]); });
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const said = await opened.evaluate(open, at("too-wide.docx"), language);
    if (language === "en") check("the bar, and what the Assistant reads", () => {
      assert.match(said.bar || "", /^On page 1 of “too-wide\.docx”, some text runs off the paper\..*LibreOffice/u);
      assert.deepEqual({ ...said.state, characters: said.state?.characters > 5 }, { checked: true, pages: [1], pageCount: 1, characters: true, openIn: null, inAppCenter: { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak" } });
    });
    else check(`${language}: the bar is in that language`, () => { assert.match(said.bar || "", /LibreOffice/u); assert.doesNotMatch(said.bar, /paper|App Center/u); });
    for (const width of [1000, 420]) {
      await opened.send("Emulation.setDeviceMetricsOverride", { width, height: 640, deviceScaleFactor: 1, mobile: false });
      await new Promise(resolve => setTimeout(resolve, 300));
      const fits = await opened.evaluate(() => { const bar = app.changeBar.element.getBoundingClientRect(), buttons = [...app.changeBar.element.querySelectorAll("button")].map(button => button.getBoundingClientRect());
        return [buttons.length === 2 && buttons.every(({ left, right, width }) => width > 20 && left >= 0 && right <= innerWidth + 1), document.documentElement.scrollWidth <= innerWidth + 1, bar.height > 20 && bar.height < 260]; });
      check(`${language}, ${width} wide: the bar fits`, () => assert.deepEqual(fits, [true, true, true]));
      if (process.env.SHOTS) console.log(`SHOT cut-${language}-${width} ${(await opened.send("Page.captureScreenshot", { format: "jpeg", quality: 60 })).result.data}`);
    }
    await opened.send("Emulation.clearDeviceMetricsOverride");
    if (language === "en") {
      const answered = await opened.evaluate(async () => { const buttons = [...app.changeBar.element.querySelectorAll("button")]; buttons[0].click(); await sleep(300); [...app.changeBar.element.querySelectorAll("button")].at(-1).click(); await sleep(100); await until(() => editor.cutText.checked, 15000); return [launched.map(({ id }) => id), app.changeBar.visible, editor.cutText.pages]; });
      check("Get LibreOffice opens App Center, OK closes the bar, and it stays known", () => assert.deepEqual(answered, [["org.appmage.AppCenter"], false, [1]]));
    }
  }
  const own = await opened.evaluate(open, at("too-wide.docx"), "en", { id: "org.libreoffice.LibreOffice", name: "LibreOffice" });
  const handed = await opened.evaluate(async () => { app.changeBar.element.querySelector("button").click(); await sleep(300); return launched; });
  check("with LibreOffice installed the file opens there", () => { assert.deepEqual(own.state?.openIn, { id: "org.libreoffice.LibreOffice", name: "LibreOffice" }); assert.deepEqual(handed, [{ id: "org.libreoffice.LibreOffice", filePath: at("too-wide.docx") }]); });
  await opened.close();
} catch (error) { failed += 1; console.log(`FAIL ${error.stack}`); }
process.exit(failed ? 1 : 0);
