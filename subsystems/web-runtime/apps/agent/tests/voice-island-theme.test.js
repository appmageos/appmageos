// The Assistant's voice pill follows the person's appearance (reported 2026-12-11: in light mode the voice
// box was still dark). The pill's styles (ISLAND_STYLES) take every colour from the --os-island-* tokens; the
// tokens have dark values on :root and light values under [data-bs-theme="light"] in themes.css. These tests
// keep literal colours out of the pill's styles and resolve the light tokens for every look's light tokens
// and every accent swatch, as AppearanceManager applies them (the look's tokens and the accent inline on
// the root), then measure the result: a light card with readable text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { ISLAND_STYLES } from "../src/client/components/AssistantIsland.js";
import { allThemeManifests } from "../../system-ui-server/tests/helpers/theme-manifests.js";

const THEMES_CSS = new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url);
// Settings > Appearance accent swatches and the default accent.
const ACCENTS = ["#4f8cff", "#4f46e5", "#3b82f6", "#0d9488", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6"];

// ---- a small resolver for the CSS colour forms the tokens use ----

function splitTop(s, sep = ",") {
  const parts = []; let depth = 0; let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === sep && depth === 0) { parts.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function inner(expr, fn) {
  assert.ok(expr.startsWith(`${fn}(`) && expr.endsWith(")"), `expected ${fn}(...): ${expr}`);
  return expr.slice(fn.length + 1, -1);
}

/** [r, g, b, a] (0-255, alpha 0-1) of a colour expression with var() looked up in env. */
function color(expr, env) {
  const e = String(expr).trim();
  if (e.startsWith("var(")) {
    const [name, ...fallback] = splitTop(inner(e, "var"));
    if (env[name] !== undefined) return color(env[name], env);
    assert.ok(fallback.length, `no value for ${name}`);
    return color(fallback.join(","), env);
  }
  if (e === "transparent") return [0, 0, 0, 0];
  if (e.startsWith("#")) {
    let h = e.slice(1);
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1);
  }
  if (e.startsWith("rgb")) {
    const v = splitTop(inner(e, e.startsWith("rgba") ? "rgba" : "rgb")).map(Number);
    return [v[0], v[1], v[2], v[3] ?? 1];
  }
  if (e.startsWith("color-mix(")) {
    const [space, a, b] = splitTop(inner(e, "color-mix"));
    assert.equal(space, "in srgb");
    const part = (s) => { const m = /^(.*?)\s+([\d.]+)%$/.exec(s); return m ? [m[1], Number(m[2]) / 100] : [s, null]; };
    const [ca, pa] = part(a); const [cb, pb] = part(b);
    const p1 = pa ?? (pb != null ? 1 - pb : 0.5); const p2 = pb ?? 1 - p1;
    const A = color(ca, env); const B = color(cb, env);
    const alpha = A[3] * p1 + B[3] * p2;
    const ch = (i) => (alpha ? (A[i] * A[3] * p1 + B[i] * B[3] * p2) / alpha : 0);
    return [ch(0), ch(1), ch(2), alpha];
  }
  throw new Error(`unsupported colour: ${e}`);
}

const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
const lum = ([r, g, b]) => {
  const c = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

/** The custom properties declared directly in the first top-level `selector {` block of css. */
function blockDecls(css, selector) {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} block in themes.css`);
  let i = css.indexOf("{", start) + 1; let depth = 1; const from = i;
  for (; depth && i < css.length; i++) { if (css[i] === "{") depth++; if (css[i] === "}") depth--; }
  const body = css.slice(from, i - 1).replace(/\/\*[\s\S]*?\*\//g, "");
  const decls = {};
  let d = 0; let flat = "";
  for (const ch of body) { if (ch === "{") d++; if (!d) flat += ch; if (ch === "}") d--; } // skip nested rules
  for (const m of flat.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) decls[m[1]] = m[2].trim();
  return decls;
}

/** The first (the :root token layer's) declaration of each --os-island-* token. */
function rootIslandDecls(css) {
  const decls = {};
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--os-island-[\w-]+)\s*:\s*([^;]+);/g)) decls[m[1]] ??= m[2].trim();
  return decls;
}

async function looks() {
  const out = {};
  for (const { id, theme } of allThemeManifests()) out[id] = theme;
  return out;
}

test("the voice pill's styles write no colour of their own: every colour is a theme token", () => {
  const css = ISLAND_STYLES.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, "no hex colour");
  assert.doesNotMatch(css, /\b(rgba?|hsla?|oklch|lab|lch)\(/i, "no colour function with literal channels");
  assert.doesNotMatch(css, /:\s*(black|white)\b/i, "no named colour");
  assert.match(css, /\.aiv-pill \{[^}]*background: var\(--isl-bg\)/, "the pill's background is the island token");
  assert.match(css, /--isl-bg: var\(--os-island-bg\)/);
  assert.match(css, /color: var\(--os-island-text\)/);
});

test("the island tokens have light values under [data-bs-theme=\"light\"]", async () => {
  const light = blockDecls(await readFile(THEMES_CSS, "utf8"), '[data-bs-theme="light"]');
  for (const name of ["--os-island-bg", "--os-island-text", "--os-island-text-2", "--os-island-dim", "--os-island-fill",
    "--os-island-fill-strong", "--os-island-line", "--os-island-mark", "--os-island-warn-text", "--os-island-danger-text"]) {
    assert.ok(light[name], `${name} has a light value`);
  }
});

test("light mode: a light pill with readable text for every look and accent", async () => {
  const css = await readFile(THEMES_CSS, "utf8");
  const base = { "--os-on-color": "#ffffff", "--os-scrim-color": "#000000", ...rootIslandDecls(css), ...blockDecls(css, '[data-bs-theme="light"]') };
  const all = await looks();
  assert.ok(Object.keys(all).length >= 6, "the shipped looks");
  for (const [id, look] of Object.entries(all)) {
    for (const accent of ACCENTS) {
      const env = { ...base, ...(look.tokens?.light || {}), "--os-accent": accent };
      const where = `${id} (light) with accent ${accent}`;
      const bg = color("var(--os-island-bg)", env);
      assert.equal(bg[3], 1, `${where}: the pill is opaque`);
      assert.ok(lum(bg) > 0.5, `${where}: the pill is light (luminance ${lum(bg).toFixed(2)})`);
      const min = { "--os-island-text": 7, "--os-island-text-2": 4.5, "--os-island-dim": 4.5, "--os-island-warn-text": 4.5, "--os-island-danger-text": 4.5 };
      for (const [token, ratio] of Object.entries(min)) {
        const c = contrast(over(color(`var(${token})`, env), bg), bg);
        assert.ok(c >= ratio, `${where}: ${token} contrast ${c.toFixed(2)} >= ${ratio}`);
      }
      // Text on the filled parts (buttons, approval and shown cards, the type box) and on the spoken word.
      const text = color("var(--os-island-text)", env);
      assert.ok(contrast(text, over(color("var(--os-island-fill-strong)", env), bg)) >= 7, `${where}: text on a filled button`);
      assert.ok(contrast(text, color("var(--os-island-mark)", env)) >= 4.5, `${where}: the word being spoken`);
      // The end button: the on-colour icon on the danger fill; Approve: the pill colour on the text colour.
      assert.ok(contrast(color("var(--os-on-color)", env), color("var(--os-island-danger)", env)) >= 4.5, `${where}: end button icon`);
      assert.ok(contrast(bg, text) >= 7, `${where}: Approve button label`);
    }
  }
});

test("dark mode keeps the dark pill (the :root defaults)", async () => {
  const css = await readFile(THEMES_CSS, "utf8");
  for (const accent of ACCENTS) {
    const env = { "--os-on-color": "#ffffff", ...rootIslandDecls(css), "--os-accent": accent };
    const bg = color("var(--os-island-bg)", env);
    assert.ok(lum(bg) < 0.05, `dark pill with accent ${accent}`);
    assert.ok(contrast(color("var(--os-island-text)", env), bg) >= 7);
    assert.ok(contrast(color("var(--os-island-text)", env), color("var(--os-island-mark)", env)) >= 3, `spoken word, accent ${accent}`);
  }
});
