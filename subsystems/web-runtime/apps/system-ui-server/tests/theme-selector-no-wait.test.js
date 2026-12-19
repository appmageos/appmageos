// Every app layout mounts OSThemeSelector first and the layout mounts components one
// after another, so its appearance round trip held every app's own mount. The page already
// wears the saved theme (index.html); the settings revalidate it without holding the mount.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["document", "localStorage", "window"], after);

const listeners = [];
globalThis.window = { addEventListener: (...a) => listeners.push(a), removeEventListener() {} };
globalThis.document = { addEventListener: (...a) => listeners.push(a), removeEventListener() {}, documentElement: { getAttribute: () => "dark", setAttribute() {} } };
globalThis.localStorage = { getItem: () => "dark", setItem() {}, removeItem() {} };

const { OSThemeSelector } = await import("../src/client/components/OSThemeSelector.js");

function selector(rpc) {
  const s = Object.create(OSThemeSelector.prototype);
  const applied = [];
  Object.assign(s, { rpc, appClient: { appearance: { apply: (x) => x } }, handleThemeUpdate: (t) => applied.push(t) });
  Object.defineProperty(s, "log", { value: { warn() {}, info() {}, debug() {} } });
  return { s, applied };
}

test("the theme selector is mounted while the appearance call is still out", async () => {
  const base = Object.getPrototypeOf(OSThemeSelector.prototype);
  const original = base.initialize;
  base.initialize = async () => {};
  try {
    const { s } = selector(() => new Promise(() => {}));
    const outcome = await Promise.race([s.initialize().then(() => "mounted"), new Promise(r => setTimeout(() => r("waiting"), 200))]);
    assert.equal(outcome, "mounted");
  } finally {
    base.initialize = original;
  }
});

test("the settings still apply when they answer", async () => {
  const base = Object.getPrototypeOf(OSThemeSelector.prototype);
  const original = base.initialize;
  base.initialize = async () => {};
  try {
    const { s, applied } = selector(async () => ({ theme: "light" }));
    await s.initialize();
    await s.revalidated;
    assert.equal(applied.at(-1), "light");
  } finally {
    base.initialize = original;
  }
});
