// The dock's right-click menu said "Instance 2" and "Close 3 Windows" in English in every language,
// and six more of its texts had no translation.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

const words = (lang) => JSON.parse(fs.readFileSync(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"));

async function dockMenu(lang, windows, { pinned = false, onDesktop = false, autostart = false } = {}) {
  const dictionary = words(lang);
  const t = (key, values = {}) => (dictionary[key] ?? key).replace(/\{(\w+)\}/gu, (all, name) => values[name] ?? all);
  const root = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(root, "log", { value: { info() {}, warn() {} } });
  let menu;
  Object.assign(root, {
    windows: windows.map((title, index) => ({ id: `w${index}`, appId: "app", title })),
    desktopCanvas: { hasAppShortcut: () => onDesktop },
    rpc: async (method) => (method === "SystemRpc.isAppAutostart" ? autostart : []),
    t,
    spawnNativeContextMenu: (x, y, type, items) => { menu = items; },
  });
  await root.showDockContextMenu(0, 0, { id: "app", name: "App", allowElevatedLaunch: true }, pinned);
  // The menu draws each label through t(): a finished text comes back unchanged.
  return { labels: menu.filter((item) => item.label && item.type !== "header").map((item) => t(item.label)), keys: menu.map((item) => item.label), dictionary };
}

test("windows without a title and closing several of them are said in the person's language", async () => {
  const { labels } = await dockMenu("es", ["Notas", ""]);
  assert.equal(labels[0], "Notas");
  assert.equal(labels[1], "Ventana 2");
  assert.equal(labels.at(-1), "Cerrar 2 ventanas");
  assert.equal((await dockMenu("es", ["Notas"])).labels.at(-1), "Cerrar ventana");
  assert.equal((await dockMenu("en", ["Notes", "More"])).labels.at(-1), "Close 2 Windows");
});

test("no text of the dock menu stays in English", async () => {
  for (const lang of ["es", "ar", "ta", "hi"]) {
    for (const state of [{}, { pinned: true, onDesktop: true, autostart: true }]) {
      const { labels } = await dockMenu(lang, ["", ""], state);
      const english = new Set((await dockMenu("en", ["", ""], state)).labels);
      assert.deepEqual(labels.filter((label) => english.has(label)), [], lang);
    }
  }
});
