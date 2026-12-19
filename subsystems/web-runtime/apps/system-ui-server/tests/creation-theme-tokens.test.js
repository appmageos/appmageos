// A creation's token must be one the theme defines, or its fallback always shows (the
// Water Tracker's progress track stayed light on a dark window: --os-surface-card was taught by
// the starter and the lint, but no theme defined it).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fullAppStarter } from "../src/server/creations/AppStarters.js";
import { definedTokens, RULE_FIXES, TOKEN_ALIASES, unknownTokens, withTokenAliases } from "../src/server/creations/UiKitLint.js";
import { knownThemeTokens } from "../src/server/creations/CreationChecks.js";

const themes = await readFile(fileURLToPath(new URL("../src/client/assets/themes.css", import.meta.url)), "utf8");
const known = definedTokens(themes);
const used = (text) => [...new Set([...String(text).matchAll(/var\(\s*(--os-[\w-]+)/gu)].map((m) => m[1]).filter((name) => !name.endsWith("-")))]; // "--os-radius-*" names a family

test("every token the app starter and the lint's advice use is defined by the theme", async () => {
  // 2026-12-07: the starter styles itself through the SDK app shell's UI kit, so the shell's
  // tokens are the ones the template teaches.
  const shell = await readFile(fileURLToPath(new URL("../../../packages/app-sdk/src/client/app-shell.js", import.meta.url)), "utf8");
  const starter = `${Object.values(fullAppStarter({ id: "local.me.Test", name: "Test" })).join("\n")}\n${shell}`;
  assert.ok(used(starter).length > 5);
  assert.deepEqual(used(starter).filter((name) => !known.has(name)), []);
  assert.deepEqual(used(Object.values(RULE_FIXES).join("\n")).filter((name) => !known.has(name)), []);
  for (const name of ["--os-surface-card", "--os-surface-window", "--os-border-subtle", "--os-accent-default", "--os-text-on-accent"]) assert.ok(known.has(name), name);
});

test("the creation check names tokens the theme does not define", async () => {
  assert.equal((await knownThemeTokens()).has("--os-surface-card"), true);
  const css = `.bar { background: var(--os-surface-card, #e0e0e0); }\n.x { color: var(--os-made-up, red); }\n:host { --os-own: 1px; }\n.y { margin: var(--os-own); }`;
  const findings = unknownTokens(css, known, { file: "src/client/App.js" });
  assert.deepEqual(findings.map((f) => [f.text, f.line]), [["--os-made-up", 2]]);
  assert.match(findings[0].fix, /fallback always shows/u);
});

test("an installed app's own page gets the creation-facing names too, from the theme's values", () => {
  for (const alias of Object.keys(TOKEN_ALIASES)) assert.ok(known.has(alias), `themes.css defines ${alias}`);
  const dark = withTokenAliases({ "--os-surface-0": "#000", "--os-surface-1": "#111", "--os-surface-2": "#222", "--os-border-color": "#333", "--os-accent-default": "#7c5cff" });
  assert.equal(dark["--os-surface-card"], "#111", "the progress track follows the dark card surface");
  assert.equal(dark["--os-surface-window"], "#000");
  assert.equal(dark["--os-border-subtle"], "#333");
  assert.equal(dark["--os-accent-default"], "#7c5cff", "a set token is kept");
  assert.equal(withTokenAliases({ "--os-surface-card": "#abc", "--os-surface-1": "#111" })["--os-surface-card"], "#abc");
});
