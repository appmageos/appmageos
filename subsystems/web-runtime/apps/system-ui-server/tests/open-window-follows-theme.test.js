// An app window that is open while the theme changes takes the new theme's page colour: the colour
// index.html writes on the page before the stylesheets stayed until the app was opened again.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["CustomEvent", "document", "localStorage", "window"], after);

const style = () => ({ length: 0, setProperty() {}, removeProperty() {}, getPropertyValue: () => "" });
const root = { dataset: {}, style: style() }, body = { style: style() };
globalThis.document = { documentElement: root, body };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { addEventListener() {}, dispatchEvent() {}, Logger: null };
globalThis.CustomEvent = class {};
const { AppearanceManager } = await import("../src/client/core/AppearanceManager.js");
const themeTokens = { id: "orion", tokens: { light: { "--os-surface-0": "#fafafa" }, dark: { "--os-surface-0": "#111318" } } };
const apply = (settings) => new AppearanceManager({ appClient: null }).apply(settings, { persist: false, emit: false });

test("an open app window takes the theme's own colour, not the one of its first frame", () => {
  window.__appmageEarlyBackground = "#111318"; root.style.backgroundColor = body.style.backgroundColor = "#111318";
  apply({ themeId: "orion", theme: "light", themeTokens });
  for (const { style } of [root, body]) assert.match(style.backgroundColor, /^var\(--os-surface-0, .*var\(--bs-body-bg\)/u);
});

test("the desktop, the panel and the overlays keep their own background", () => {
  delete window.__appmageEarlyBackground; delete root.style.backgroundColor; delete body.style.backgroundColor;
  apply({ themeId: "orion", theme: "light", themeTokens });
  assert.deepEqual([root.style.backgroundColor, body.style.backgroundColor], [undefined, undefined]);
});
