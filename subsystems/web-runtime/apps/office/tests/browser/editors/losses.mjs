// A Word document whose text boxes the editor can't keep, in the real editor: opened, changed, saved.
// Usage: node losses.mjs <page address> <devtools address> <work folder>. SHOTS=1 prints pictures as "SHOT <name> <base64>".
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { paragraph, smallDocx, textBoxes } from "../../small-docx.mjs";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, work] = process.argv.slice(2), at = name => path.join(work, name);
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 400)}`); } };
/** In the page: the file open and changed, the questions written down, the answer given. */
const change = async (file, language) => {
  const words = await (await fetch(`/i18n/${language}.json`)).json(), files = app.rpc.bind(app);
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
  const get = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  window.questions = []; window.answer = "cancel";
  Object.assign(app, { t: (text, values = {}) => String(words[text] ?? text).replace(/\{(\w+)\}/gu, (_, key) => values?.[key] ?? ""),
    rpc: async (method, params) => method.endsWith("getAssociationsForFile") ? { apps: [], defaultAppId: null, suggestedApp: get } : files(method, params),
    showDialog: async (_kind, message, options) => { questions.push({ message, items: options.items || [] }); return answer; } });
  await app.loadFile(file);
  const tab = window.tab = app.documentTabs.find(item => item.path === file), editor = await until(() => { const ready = app.tabAdapters.get(tab.id); return ready?.canExportDocx?.() && ready.losses && ready; });
  await editor.losses;
  await until(() => app.changeBar.visible, 5000).catch(() => {});
  editor.appendPlainText("one more line");
  await sleep(800);
  return app.changeBar.visible ? app.changeBar.message : null;
};
const layout = () => { const bar = app.changeBar.element.getBoundingClientRect(), buttons = [...app.changeBar.element.querySelectorAll("button")].map(button => button.getBoundingClientRect());
  return { inside: buttons.every(({ left, right, width }) => width > 20 && left >= 0 && right <= innerWidth + 1), wide: document.documentElement.scrollWidth <= innerWidth + 1, height: bar.height }; };

try {
  const full = await smallDocx(paragraph("Before") + textBoxes(["Board", "Kitchen", "Garden", "Office"]) + paragraph("After"));
  await writeFile(at("boxes.docx"), full);
  await writeFile(at("simple.docx"), await smallDocx(paragraph("Before") + paragraph("After")));
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const opened = await openPage(page, devtools);
    await opened.evaluate(startOffice, {});
    const bar = await opened.evaluate(change, at("boxes.docx"), language);
    check(`${language}: the bar names the losses and the other app`, () => { assert.match(bar || "", /3/u); assert.match(bar, /LibreOffice/u); });
    for (const width of [1000, 420]) {
      await opened.send("Emulation.setDeviceMetricsOverride", { width, height: 640, deviceScaleFactor: 1, mobile: false });
      await new Promise(resolve => setTimeout(resolve, 300));
      const seen = await opened.evaluate(layout);
      check(`${language}, ${width} wide: the bar fits`, () => assert.deepEqual([seen.inside, seen.wide, seen.height < 260], [true, true, true]));
      if (process.env.SHOTS) console.log(`SHOT losses-${language}-${width} ${(await opened.send("Page.captureScreenshot", { format: "jpeg", quality: 60 })).result.data}`);
    }
    if (language === "en") {
      const refused = await opened.evaluate(async () => [await app.saveActiveFile(), questions]);
      check("saving asks and Cancel writes nothing", () => { assert.equal(refused[0], false); assert.deepEqual(refused[1].map(({ items }) => items), [["3 text boxes with their text"]]); });
      const kept = await readFile(at("boxes.docx"));
      check("the file is byte for byte as it was", () => assert.equal(Buffer.compare(kept, Buffer.from(full)), 0));
      const replaced = await opened.evaluate(async () => { answer = "write"; return [await app.saveActiveFile(), tab.dirty, questions.length, await app.saveActiveFile(), questions.length]; });
      check("replacing works and is not asked again", () => assert.deepEqual(replaced, [true, false, 2, true, 2]));
      const beside = await readFile(at("boxes (original).docx"));
      check("the original is beside it", () => assert.equal(Buffer.compare(beside, Buffer.from(full)), 0));
      const simple = await opened.evaluate(change, at("simple.docx"), "en"), quiet = await opened.evaluate(async () => [await app.saveActiveFile(), questions.length]);
      check("a document that keeps everything has no bar and no question", () => assert.deepEqual([/lose/u.test(simple || ""), quiet], [false, [true, 0]]));
      await writeFile(at("boxes.docx"), full);
    }
    await opened.close();
  }
} catch (error) { failed += 1; console.log(`FAIL ${error.stack}`); }
process.exit(failed ? 1 : 0);
