// The native browser rejects any action missing from its known_action allowlist with
// UNKNOWN_ACTION before its match runs. "set_language" was handled but not listed, so the OS
// language never reached page languages (navigator.languages, Accept-Language), even after reload.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");

test("every action the native browser handles is in its allowlist", () => {
  const start = source.indexOf("let known_action = matches!(");
  assert.ok(start > 0, "allowlist found");
  const end = source.indexOf(");", start);
  const known = new Set([...source.slice(start, end).matchAll(/"([a-z_]+)"/gu)].map((m) => m[1]));
  const matchAt = source.indexOf("match action {", end);
  const handled = [...source.slice(matchAt).matchAll(/\n {12}"([a-z_]+)"(?: \| "[a-z_]+")* =>/gu)].map((m) => m[1]);
  assert.ok(handled.length > 20, "handled actions found");
  assert.deepEqual(handled.filter((action) => !known.has(action)), [], "handled but rejected as UNKNOWN_ACTION");
  assert.ok(known.has("set_language"), "the OS language reaches page languages");
});

test("the browser sends the OS language to the native side", async () => {
  const bus = await readFile(new URL("../src/client/OsBrowserBus.js", import.meta.url), "utf8");
  assert.match(bus, /setLanguage\(language\) \{\s*this\.send\("set_language", \{ language \}\);/u);
});

test("navigator.languages has no repeated language", () => {
  const overrides = [...source.matchAll(/const languages = (.+);/gu)].map((m) => m[1]);
  assert.ok(overrides.length >= 1, "the override script is found");
  for (const expr of overrides) assert.match(expr, /new Set\(/u, `deduplicated: ${expr}`);
});
