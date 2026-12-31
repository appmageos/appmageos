// A file Office can't show, in a real browser: Office's page and the Open With chooser offer the app that can, wide and narrow, in five languages.
// Usage: node elsewhere.mjs <page address> <devtools address> <work folder>. SHOTS=1 prints pictures as "SHOT <name> <base64>".
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, work] = process.argv.slice(2);
let failed = 0;
const check = (name, run) => { try { run(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 400)}`); } };
const talk = path.join(work, "talk.pptx");

/** In the page: the registry's answer while no app here opens the file; what is launched is written down. */
const connect = async (language, which, file) => {
  const words = await (await fetch(`/i18n/${language}.json`)).json(), files = app.rpc.bind(app);
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
  window.launches = [];
  window.answer = { mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", apps: [], otherApps: [{ id: "org.appmage.Files", name: "Files" }], defaultAppId: null,
    suggestedApp: { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" } };
  const connected = target => Object.assign(target, {
    t: (text, values = {}) => String(words[text] ?? text).replace(/\{(\w+)\}/gu, (_, key) => values?.[key] ?? ""),
    rpc: async (method, params) => method.endsWith("getAssociationsForFile") ? answer : method.endsWith("launchApp") ? (launches.push(params), { success: true }) : files(method, params)
  });
  connected(app);
  if (which === "office") { await app.loadFile(file); return Boolean(await until(() => app.currentTab.elsewhere && document.querySelector(".oof-unopened-button[data-primary]"))); }
  const { OsOpenWithApp } = await import("/app-packages/open-with/src/client/components/OsOpenWithApp.js");
  const { appClient } = app, taken = [appClient.uiController, app.uiController].filter(Boolean);   // one app to a page
  app.destroy();
  for (const controller of taken) controller.commands?.clear();
  document.getElementById("host").replaceChildren();
  const chooser = window.chooser = connected(new OsOpenWithApp({ appClient, filePath: file }));
  await chooser.initialize();
  document.getElementById("host").append(chooser.container);
  return Boolean(await until(() => document.querySelector(".oow-get")));
};
/** Whether the button is whole on screen, and nothing is wider than the window. */
const layout = selector => {
  const button = document.querySelector(selector), { left, right, top, bottom, width } = button.getBoundingClientRect();
  return { whole: width > 40 && left >= 0 && right <= innerWidth + 1 && top >= 0 && bottom <= innerHeight + 1 && button.scrollWidth <= button.clientWidth + 1, wide: document.documentElement.scrollWidth <= innerWidth + 1, label: button.textContent.trim() };
};

try {
  await writeFile(talk, "PK");
  for (const [which, selector] of [["office", ".oof-unopened-button[data-primary]"], ["chooser", ".oow-get"]]) for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const opened = await openPage(page, devtools);
    await opened.evaluate(startOffice, {});
    await opened.evaluate(connect, language, which, talk);
    for (const [width, height] of [[1000, 640], [420, 640]]) {
      await opened.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await new Promise(resolve => setTimeout(resolve, 300));
      const seen = await opened.evaluate(layout, selector);
      check(`${which}, ${language}, ${width} wide: ${seen.label}`, () => assert.deepEqual([seen.whole, seen.wide, /LibreOffice/u.test(seen.label)], [true, true, true]));
      if (process.env.SHOTS) console.log(`SHOT ${which}-${language}-${width} ${(await opened.send("Page.captureScreenshot", { format: "jpeg", quality: 60 })).result.data}`);
    }
    if (language === "en") {
      const point = await opened.evaluate(target => { const { x, y, width, height } = document.querySelector(target).getBoundingClientRect(); return [x + width / 2, y + height / 2, launches.length]; }, selector);
      await opened.click(point[0], point[1]);
      const launched = await opened.evaluate(async () => { await until(() => launches.length, 5000).catch(() => {}); return launches; });
      check(`${which}: only the click opens App Center, at the app's page`, () => assert.deepEqual([point[2], launched], [0, [{ id: "org.appmage.AppCenter", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" }]]));
    }
    await opened.close();
  }
} catch (error) { failed += 1; console.log(`FAIL ${error.stack}`); }
process.exit(failed ? 1 : 0);
