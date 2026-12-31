// Settings (theme, accent, fonts, font sizes, dark/light) reach every surface only through the
// design tokens. A px font size, a literal font family, colour, corner radius, shadow or
// transition duration in an app's styles is a place a setting or theme cannot reach. See
// project/docs/architecture/design/ui/ui-token-consistency.md.
import test from "node:test";
import assert from "node:assert/strict";
import { FIXED, overLimits, scanApps, scanText, sources } from "./helpers/ui-token-scan.js";
import { valuesOf } from "../src/server/creations/UiKitLint.js";

test("the scanner sees literals and ignores token fallbacks and token definitions", () => {
  assert.deepEqual(scanText(".a { font-size: 13px; color: #334155; border-radius: 8px; font-family: Inter, sans-serif; }"),
    { fontSize: 1, fontFamily: 1, color: 1, radius: 1, shadow: 0, motion: 0 });
  assert.deepEqual(scanText(".a { box-shadow: 0 2px 8px var(--os-shadow-color); transition: opacity .2s ease 0s; }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 1, motion: 1 });
  assert.deepEqual(scanText(".a { box-shadow: var(--os-shadow-sm); transition: opacity var(--os-motion-duration-fast) 0s; } .b { box-shadow: none; }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
  assert.deepEqual(scanText(".a { font-size: var(--os-text-sm); color: var(--os-text-primary, #0f172a); border-radius: var(--os-radius-sm); font-family: var(--app-font-ui); }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
  assert.deepEqual(scanText("  --os-accent-default: #4f8cff;\nel.style.fontSize = \"12px\";"), { fontSize: 1, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
});

const none = { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 };

test("rings and glows in theme colours, hairlines and long loops are no findings", () => {
  assert.deepEqual(scanText(".a { box-shadow: 0 0 0 3px color-mix(in srgb, var(--os-accent) 25%, transparent), var(--os-shadow-md); border-radius: 2px; animation: spin 1.2s linear infinite; }"), none);
  assert.deepEqual(scanText(".a { box-shadow: 0 0 0 3px #fff; } .b { box-shadow: 0 0 0 3px red; } .c { box-shadow: var(--os-shadow-md), 0 4px 14px var(--os-shadow-color); }"), { ...none, color: 1, shadow: 3 });
  assert.deepEqual(scanText(".a { border-radius: 4px; transition: opacity 1.2s; animation: in .3s; }"), { ...none, radius: 1, motion: 2 });
});

test("a fallback ends where its bracket ends, and a comment is no style", () => {
  assert.deepEqual(scanText(".a { transition: transform var(--x, cubic-bezier(.3, calc(1 + (2 * 3)), 1, 1)); color: #fff; background: var(--y, #000); }"), { ...none, color: 1 });
  assert.deepEqual(scanText("/* once\n rgba(255,255,255,.03) */\n.a { color: #fff; }"), { ...none, color: 1 });
  assert.deepEqual(scanText("accept = \"image/*\"; color = \"#fff\"; other = \"*/\";"), { ...none, color: 1 });
});

test("no app writes out more sizes, fonts, colours, corners, shadows or durations than it may", async () => {
  assert.deepEqual(overLimits(await scanApps()), []);
});

test("every fixed value is still in its file and has its reason", async () => {
  const left = structuredClone(FIXED);
  for await (const [file, text] of sources()) {
    if (!left[file]) continue;
    assert.ok(left[file].why.length > 10, file);
    const found = new Set(Object.values(valuesOf(text)).flat());
    left[file] = left[file].values.filter(value => !found.has(value));
    if (!left[file].length) delete left[file];
  }
  assert.deepEqual(left, {});
});
