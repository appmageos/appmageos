// One motion system. Shell transitions and one-shot animations take their timing from the
// theme's motion tokens (--os-motion-*), and one switch (the system preference or Settings > Reduce
// motion) turns all motion off. Looping ambient animations (a spinner, a pulse) keep their own period;
// the switch stops them too.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const themes = path.join(here, "../src/client/assets/themes.css");
const shell = path.join(here, "../../desktop-shell/src/client/components");

/** Every transition/animation declaration whose timing is a literal and not a looping animation. */
export function literalMotion(source) {
  const found = [];
  const pattern = /(?<![\w-])(transition|animation)\s*:\s*([^;{}`"]+)/gu;
  for (const match of source.matchAll(pattern)) {
    const value = match[2];
    if (/\binfinite\b/u.test(value)) continue;
    const withoutTokens = value.replace(/var\(--os-[\w-]+(?:,[^()]*(?:\([^()]*\))?[^()]*)?\)/gu, "");
    if (/(?<![\w.-])\d*\.?\d+(?:ms|s)\b/u.test(withoutTokens)) found.push(`${match[1]}: ${value.trim()}`);
  }
  return found;
}

async function jsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await jsFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

test("theme styles time every transition and one-shot animation with motion tokens", async () => {
  assert.deepEqual(literalMotion(await readFile(themes, "utf8")), []);
});

test("shell overlays, panels, applets and dock time their motion with motion tokens", async () => {
  const offenders = [];
  for (const dir of ["overlays", "panel", "applets", "dock"]) {
    const files = await jsFiles(path.join(shell, dir)).catch(() => []);
    for (const file of files) {
      for (const hit of literalMotion(await readFile(file, "utf8"))) offenders.push(`${path.relative(shell, file)}: ${hit}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the detector catches literal timings and allows tokens and loops", () => {
  assert.equal(literalMotion("a { transition: opacity 0.2s ease; }").length, 1);
  assert.equal(literalMotion("a { animation: pop 180ms ease-out; }").length, 1);
  assert.equal(literalMotion("a { transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard); }").length, 0);
  assert.equal(literalMotion("a { transition: var(--os-overlay-transition, opacity var(--os-motion-duration-fast) ease); }").length, 0);
  assert.equal(literalMotion("a { animation: spin 1s linear infinite; }").length, 0);
});

test("Settings > Reduce motion zeroes every motion token and stops all motion", async () => {
  const css = await readFile(themes, "utf8");
  const block = css.match(/:root\[data-reduced-motion="true"\],\s*:root\[data-reduced-motion="true"\] \[data-theme\] \{([^}]*)\}/u);
  assert.ok(block, "a rule keyed on the Settings switch (data-reduced-motion), not only the media query");
  for (const token of ["instant", "fast", "base", "slow"]) assert.match(block[1], new RegExp(`--os-motion-duration-${token}: 0ms !important`, "u"));
  assert.match(css, /:root\[data-reduced-motion="true"\] \*,[\s\S]{0,120}transition: none !important;\s*animation: none !important;/u);
});

test("every theme block that defines the motion scale also defines instant and decelerate", async () => {
  const css = await readFile(themes, "utf8");
  const fast = (css.match(/--os-motion-duration-fast:\s*150ms;/gu) || []).length;
  assert.ok(fast > 0);
  assert.equal((css.match(/--os-motion-duration-instant:\s*90ms;/gu) || []).length, fast);
  assert.ok((css.match(/--os-motion-easing-decelerate:/gu) || []).length >= fast);
});
