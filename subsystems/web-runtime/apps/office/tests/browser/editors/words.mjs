// The Writer's own words in the person's language, and ribbons that fit a narrow window. Usage: node words.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { send, evaluate, type, close } = await openPage(page, devtools);
let failed = 0;
const check = async (name, run) => { try { await run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 700)}`); } };
const show = file => evaluate(async file => {
  await app.loadFile(file);
  await until(() => app.currentTab.path === file && app.tabAdapters.get(app.currentTab.id));
  window.editor = app.tabAdapters.get(app.currentTab.id);
  await sleep(1500);
}, file);

try {
  await evaluate(startOffice);
  await show(path.join(folder, "plain-lines.docx"));
  const bar = () => evaluate(() => document.querySelector('[data-testid="status-bar"]').textContent);
  await evaluate(() => until(() => /\d word/u.test(document.querySelector('[data-testid="status-bar"]')?.textContent)));
  await check("the status bar counts pages and words", async () => assert.match(await bar(), /^Page 1 of \d+.*\d+ words.*\d+ characters.*min read/u));
  await evaluate(() => { document.querySelector(".ProseMirror").focus(); });
  await type("Typed");
  await evaluate(async () => {
    const words = await (await fetch("/i18n/es.json")).json(), say = (key, values = {}) => (words[key] ?? key).replace(/\{(\w+)\}/gu, (all, name) => values?.[name] ?? all);
    app.t = editor.t = say;
    editor.appClient.tx = { currentLanguage: "es", t: say, applyTranslations() {} };
    window.version = editor.documentVersion;
    editor.onLanguageChanged();
    await sleep(500);
  });
  await check("another language: its words are there, and the text just typed stays", async () => {
    assert.match(await bar(), /^Página 1 de \d+.*\d+ palabras.*\d+ caracteres.*min de lectura/u);
    assert.equal(await evaluate(() => document.querySelector(".ProseMirror").textContent.includes("Typed") && editor.documentVersion === version), true);
  });
  await evaluate(() => { document.querySelector(".ProseMirror p").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 500, clientY: 400 })); });
  await check("the right-click menu too", async () => assert.match(await evaluate(async () => { await sleep(300); return [...document.querySelectorAll('[role="menu"]')].map(menu => menu.textContent).join("|"); }), /Cortar.*Copiar.*Pegar.*Seleccionar todo/u));

  for (const [name, row] of [["plain-lines.docx", ".orb-content-row"], ["plain-list.xlsx", ".orb-content-row"], ["agreement.pdf", ".oof-pdf-toolbar"]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });
    await show(path.join(folder, name));
    await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 900, deviceScaleFactor: 1, mobile: false });
    await check(`${name}: at 480 points every control of the ribbon is in the window`, async () => assert.deepEqual(await evaluate(async row => {
      await sleep(400);
      const host = [...document.querySelectorAll(row)].find(item => item.offsetWidth), controls = [...host.querySelectorAll("button, select, input")].filter(item => item.offsetWidth);
      return [controls.length > 5, controls.filter(item => { const box = item.getBoundingClientRect(); return box.left < 0 || box.right > innerWidth; }).map(item => item.title || item.className), host.getBoundingClientRect().height <= innerHeight / 4];
    }, row), [true, [], true]));
  }
} catch (error) { failed += 1; console.log(`FAIL stopped: ${error.message}`); } finally { await close(); }
process.exitCode = failed ? 1 : 0;
