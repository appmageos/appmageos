// Review 2026-12-10: the Assistant's action strip ("Create event ✓", bottom centre) was near-invisible on camera.
// Its border was the theme's --os-border-color (Orion dark: rgba(255,255,255,0.03)) and its background 92% of the body
// background, the same as the window under it. The strip now has its own surface a step from the windows, a visible
// edge and a deep shadow in every theme, and it moves clear of the window a step changed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { themeManifest } from "../../system-ui-server/tests/helpers/theme-manifests.js";

globalThis.window = globalThis.window || globalThis;
window.Logger = class { warn() {} info() {} };
const { ASSISTANT_ACTION_STYLES } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
const { MAX_STEPS } = await import("../src/client/components/overlays/assistantActionState.js");

// --- a small colour resolver: hex, rgb(a), var(), color-mix(in srgb, A p%, B) -------------------------------------
const BASE = { "--os-shadow-color": "#000000", "--os-on-color": "#ffffff", "--bs-success": "#10b981", "--bs-danger": "#ef4444", "--os-success": "var(--bs-success)", "--os-danger": "var(--bs-danger)" };
function tokens(theme, mode) {
  const t = themeManifest(theme).tokens[mode];
  return { ...BASE, ...t, "--os-accent": t["--os-accent-default"], "--bs-body-bg": "var(--os-surface-1)" };
}
function split(args) { const out = []; let depth = 0, cur = ""; for (const ch of args) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; }
function color(expr, vars) {
  const e = expr.trim();
  if (e === "transparent") return [0, 0, 0, 0];
  let m = e.match(/^#([0-9a-f]{6})$/iu);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(1);
  m = e.match(/^rgba?\((.*)\)$/u);
  if (m) { const p = m[1].split(",").map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; }
  m = e.match(/^var\((--[\w-]+)(?:,\s*(.*))?\)$/u);
  if (m) return vars[m[1]] != null ? color(vars[m[1]], vars) : color(m[2], vars);
  m = e.match(/^color-mix\(in srgb,(.*)\)$/u);
  if (m) {
    const [a, b] = split(m[1]);
    const pa = a.match(/^(.*)\s(\d+(?:\.\d+)?)%$/u), pb = b.match(/^(.*)\s(\d+(?:\.\d+)?)%$/u);
    let wa = pa ? Number(pa[2]) / 100 : null, wb = pb ? Number(pb[2]) / 100 : null;
    if (wa == null && wb == null) { wa = 0.5; wb = 0.5; } else if (wa == null) wa = 1 - wb; else if (wb == null) wb = 1 - wa;
    const ca = color(pa ? pa[1] : a, vars), cb = color(pb ? pb[1] : b, vars);
    const total = wa + wb, alpha = (ca[3] * wa + cb[3] * wb) / total;
    const rgb = [0, 1, 2].map((i) => (alpha ? (ca[i] * ca[3] * wa + cb[i] * cb[3] * wb) / total / alpha : 0));
    return [...rgb, alpha * Math.min(1, total)];
  }
  throw new Error(`colour not understood: ${e}`);
}
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
const lum = (c) => { const f = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** The declarations that apply to the strip itself (rules whose selector list names `.os-assist-strip` alone), in order. */
function stripDeclarations(css) {
  const decls = {};
  for (const m of css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!m[1].split(",").some((s) => s.trim() === ".os-assist-strip")) continue;
    for (const d of m[2].split(/;(?![^(]*\))/u)) { const i = d.indexOf(":"); if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim(); }
  }
  return decls;
}

const LOOKS = [["orion", "light"], ["orion", "dark"], ["redmond-mica", "light"], ["redmond-mica", "dark"], ["cupertino-silk", "light"], ["cupertino-silk", "dark"]];

test("the strip has its own surface and a visible edge over a window in every look", () => {
  const decls = stripDeclarations(ASSISTANT_ACTION_STYLES);
  const border = decls.border.replace(/^\S+\s+\S+\s+/u, "");
  for (const [theme, mode] of LOOKS) {
    const vars = { ...tokens(theme, mode) };
    for (const [k, v] of Object.entries(decls)) if (k.startsWith("--")) vars[k] = v;
    const window = color("var(--os-surface-1)", vars);
    const bg = over(color(decls.background, vars), window);
    const edge = over(color(border, vars), bg); // the border is drawn over the strip's own background
    const where = `${theme} ${mode}`;
    assert.ok(contrast(bg, window) >= 1.15, `${where}: the strip's background is the window's (${contrast(bg, window).toFixed(2)})`);
    assert.ok(contrast(edge, window) >= 3, `${where}: the edge does not stand out from the window (${contrast(edge, window).toFixed(2)})`);
    assert.ok(contrast(edge, bg) >= 2.5, `${where}: the edge does not stand out from the strip (${contrast(edge, bg).toFixed(2)})`);
    assert.ok(contrast(color("var(--os-text-primary)", vars), bg) >= 7, `${where}: text on the strip`);
  }
  const edgeExpr = border.replace(/var\((--[\w-]+)\)/gu, (whole, k) => decls[k] || whole);
  assert.doesNotMatch(edgeExpr, /--os-border-color/u, "not the theme's border token (near-invisible in Orion dark)");
  assert.match(edgeExpr, /--os-accent/u, "an accent hint in the edge");
});

test("the accent \"Assistant\" label reads on the strip (4.5:1) in every look", () => {
  const css = ASSISTANT_ACTION_STYLES.replace(/\/\*[\s\S]*?\*\//gu, "");
  const decls = stripDeclarations(ASSISTANT_ACTION_STYLES);
  // The strip's own rule for the label wins over the shared one (the card keeps the plain accent).
  const own = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].filter((m) => m[1].split(",").some((sel) => sel.trim() === ".os-assist-strip .os-assist-who"));
  const shared = css.match(/(?:^|\})\s*\.os-assist-who\s*\{([^}]*)\}/u)?.[1] || "";
  const labelColor = (own.map((m) => m[2].match(/(?:^|;)\s*color:\s*([^;]+)/u)?.[1]).filter(Boolean).pop()) || shared.match(/(?:^|;)\s*color:\s*([^;]+)/u)?.[1];
  assert.ok(labelColor, "the label has a colour");
  assert.match(labelColor, /--os-accent/u, "still the accent");
  for (const [theme, mode] of LOOKS) {
    const vars = { ...tokens(theme, mode) };
    for (const [k, v] of Object.entries(decls)) if (k.startsWith("--")) vars[k] = v;
    const bg = over(color(decls.background, vars), color("var(--os-surface-1)", vars));
    const c = contrast(over(color(labelColor, vars), bg), bg);
    assert.ok(c >= 4.5, `${theme} ${mode}: "Assistant" on the strip is ${c.toFixed(2)}:1`);
  }
});

test("the result is a coloured badge: ✓ on success, ✗ on danger, white mark readable on it", () => {
  const css = ASSISTANT_ACTION_STYLES;
  const rule = (sel) => css.match(new RegExp(`${sel.replace(/[[\].]/gu, "\\$&")}[^{]*\\{([^}]*)\\}`, "u"))?.[1] || "";
  const done = rule('.os-assist-row[data-status="done"] .os-assist-state');
  const failed = rule('.os-assist-row[data-status="failed"] .os-assist-state');
  for (const [name, decl, token] of [["done", done, "--os-success"], ["failed", failed, "--os-danger"]]) {
    const bg = decl.match(/background:\s*([^;]+)/u)?.[1];
    assert.ok(bg && bg.includes(token), `${name}: a ${token} badge`);
    const vars = tokens("orion", "dark");
    assert.ok(contrast(color("var(--os-on-color)", vars), over(color(bg, vars), [0, 0, 0, 1])) >= 3, `${name}: mark on the badge`);
  }
});

// --- placement -------------------------------------------------------------------------------------------------
test("the strip stays at the bottom centre unless it covers what the step changed, then moves along the bottom edge", async () => {
  const { stripPlacement } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  assert.equal(typeof stripPlacement, "function");
  const screen = { vw: 1920, vh: 1080, width: 480, height: 80 };
  const meet = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // A window away from the bottom centre: default spot.
  assert.equal(stripPlacement({ ...screen, target: { x: 40, y: 60, width: 500, height: 400 } }), null);
  const bottomY = screen.vh - 96 - screen.height;
  // Only the window is known and it sits under the spot: the nearest clear spot along the bottom edge.
  const side = stripPlacement({ ...screen, target: { x: 700, y: 300, width: 520, height: 700 } });
  assert.ok(side, "moved along the bottom");
  assert.equal(side.y, bottomY, "same height as the default spot");
  assert.ok(!meet({ ...side, width: 480, height: 80 }, { x: 700, y: 300, width: 520, height: 700 }));
  assert.equal(side.x, 700 - 12 - 480, "the nearer side");
  // A big centred window (test VM, 2026-12-10: Calendar 1100 x 760 on 1536 x 816), nothing clear along the bottom:
  // it stays at the bottom centre; never a far corner straddling the window's edge.
  const small = { vw: 1536, vh: 816, width: 480, height: 84 };
  assert.equal(stripPlacement({ ...small, target: { x: 218, y: 28, width: 1100, height: 760 } }), null);
  assert.equal(stripPlacement({ ...screen, target: { x: 0, y: 0, width: 1920, height: 1080 } }), null);
  // The element the step changed is known: the window does not count, only the element.
  const away = { x: 300, y: 120, width: 200, height: 60 };
  assert.equal(stripPlacement({ ...small, target: { x: 218, y: 28, width: 1100, height: 760 }, element: away }), null, "the event is elsewhere: stay");
  const under = { x: 600, y: 650, width: 220, height: 40 }; // an event cell right under the strip
  const moved = stripPlacement({ ...small, target: { x: 218, y: 28, width: 1100, height: 760 }, element: under });
  assert.ok(moved, "moved off the event");
  const r = { ...moved, width: 480, height: 84 };
  assert.ok(!meet(r, under), JSON.stringify(r));
  assert.equal(moved.y, 816 - 96 - 84, "along the bottom edge");
  assert.ok(r.x >= 0 && r.x + r.width <= 1536, "on screen");
});

test("a step shown whole has a height limit, and three of them stay on the screen", () => {
  const rule = ASSISTANT_ACTION_STYLES.match(/\.os-assist-label\.is-whole \{([^}]*)\}/u)?.[1] || "";
  const share = Number(rule.match(/max-block-size: min\((\d+)vh/u)?.[1]);
  assert.ok(share > 0, "a long step can't grow the strip past the screen");
  assert.ok(MAX_STEPS * share <= 60, `${MAX_STEPS} steps of ${share}vh leave no room for the panel below the strip`);
  assert.match(rule, /overflow: hidden auto/u, "what doesn't fit can be scrolled to");
});
