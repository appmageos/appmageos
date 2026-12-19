// A Settings → Appearance change must reach the shared base styles every surface loads:
// the font size resizes body text and the type scale, the accent recolours focus and selection,
// high contrast strengthens secondary text. Runs the real AppearanceManager against a minimal
// document root, then resolves the base stylesheets' var() chains against what it set.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["CustomEvent", "document", "localStorage", "window"], after);

const assets = new URL("../src/client/assets/", import.meta.url);
const css = Object.fromEntries(await Promise.all(["styles.css", "framework-base.css", "themes.css"].map(async (f) => [f, await readFile(new URL(f, assets), "utf8")])));

/** A document root that records inline custom properties like CSSStyleDeclaration does. */
function fakeDom() {
  const props = new Map();
  const style = {
    setProperty(name, value) { props.set(name, String(value)); },
    removeProperty(name) { props.delete(name); },
    getPropertyValue(name) { return props.get(name) || ""; },
    get length() { return props.size; },
  };
  const proxyStyle = new Proxy(style, { get: (t, k) => (typeof k === "string" && /^\d+$/u.test(k) ? [...props.keys()][Number(k)] : t[k]) });
  const root = { dataset: {}, style: proxyStyle };
  const store = new Map();
  globalThis.document = { documentElement: root };
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, Logger: null };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  return { root, props };
}

/** Token definitions a stylesheet declares at :root (first one wins; inline values win over all). */
function rootDefinitions(text) {
  const defs = new Map();
  const block = /:root\s*\{([^}]*)\}/gu;
  for (const m of text.matchAll(block)) {
    for (const d of m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) if (!defs.has(d[1])) defs.set(d[1], d[2].trim());
  }
  return defs;
}

/** Resolves var(--x[, fallback]) chains: inline (set by AppearanceManager) first, then :root. */
function resolve(value, inline, defs, depth = 0) {
  if (depth > 12) throw new Error(`var() cycle in ${value}`);
  return value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/gu, (m, name, fallback) => {
    const raw = inline.get(name) ?? defs.get(name) ?? fallback;
    if (raw === undefined) throw new Error(`${name} is not defined`);
    return resolve(raw, inline, defs, depth + 1);
  });
}

/** The value of `prop` in the first rule whose selector contains `selector`. */
function declaration(text, selector, prop) {
  for (const m of text.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!m[1].includes(selector)) continue;
    const d = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "u").exec(m[2]);
    if (d) return d[1].trim();
  }
  throw new Error(`no ${prop} for ${selector}`);
}

const { AppearanceManager } = await import("../src/client/core/AppearanceManager.js");
const defs = new Map([...rootDefinitions(css["styles.css"]), ...rootDefinitions(css["themes.css"])]);

test("a font-size change reaches body text and the shared type scale", () => {
  const { props } = fakeDom();
  const manager = new AppearanceManager({ appClient: null });
  manager.apply({ uiFontSize: 18, theme: "dark" }, { persist: false, emit: false });
  assert.equal(resolve(declaration(css["styles.css"], "body", "font-size"), props, defs), "18px");
  assert.equal(resolve("var(--os-text-base)", props, defs), "18px");
  assert.equal(resolve("var(--os-text-sm)", props, defs), "16.72px");
  // A class from the shared base styles that apps reuse.
  assert.equal(resolve(declaration(css["framework-base.css"], ".os-nav-item", "font-size"), props, defs), "16.72px");
  manager.apply({ uiFontSize: 12 }, { persist: false, emit: false });
  assert.equal(resolve(declaration(css["styles.css"], "body", "font-size"), props, defs), "12px");
});

test("an accent change reaches the keyboard focus ring, selection and the semantic accent tokens", () => {
  const { props } = fakeDom();
  const manager = new AppearanceManager({ appClient: null });
  manager.apply({ accent: "#ff3366", theme: "light" }, { persist: false, emit: false });
  const ring = resolve(declaration(css["framework-base.css"], "input[type=\"range\"]):focus-visible", "outline"), props, defs);
  assert.equal(ring, "2px solid #ff3366");
  assert.equal(resolve("var(--os-accent)", props, defs), "#ff3366");
  assert.equal(resolve("var(--os-active-border)", props, defs), "#ff3366");
  assert.equal(resolve("var(--os-hover-primary-bg)", props, defs), "rgba(255, 51, 102, 0.08)");
  // Text on the accent is white only where white reaches 4.5:1; on #ff3366
  // white is 3.5:1 and near-black 5.3:1, so the token is the near-black ink.
  assert.equal(resolve("var(--os-on-accent)", props, defs), "#111111");
});

test("fonts from Settings reach the UI, content and monospace tokens apps use", () => {
  const { props } = fakeDom();
  new AppearanceManager({ appClient: null }).apply({ uiFont: "Inter, sans-serif", contentFont: "Noto Serif, serif", terminalFont: "Fira Code, monospace", contentFontSize: 17 }, { persist: false, emit: false });
  assert.equal(resolve(declaration(css["styles.css"], "body", "font-family"), props, defs), "Inter, sans-serif");
  assert.equal(resolve("var(--app-font-content) var(--app-font-content-size)", props, defs), "Noto Serif, serif 17px");
  assert.equal(resolve("var(--bs-font-monospace)", props, defs), "Fira Code, monospace");
});

test("high contrast brings secondary and muted text to full strength and thickens the focus ring", () => {
  const block = /\[data-contrast="high"\]\s*\{([^}]*)\}/u.exec(css["themes.css"])[1];
  const contrast = new Map([...block.matchAll(/(--[\w-]+)\s*:\s*([^;!]+)/gu)].map((d) => [d[1], d[2].trim()]));
  const { props } = fakeDom();
  new AppearanceManager({ appClient: null }).apply({ contrast: "high", theme: "dark" }, { persist: false, emit: false });
  const merged = new Map([...props, ...contrast]);
  merged.set("--os-text-primary", "#f1f5f9"); // whatever the theme sets
  assert.equal(resolve("var(--os-text-muted)", merged, defs), "#f1f5f9");
  assert.equal(resolve("var(--os-text-secondary)", merged, defs), "#f1f5f9");
  assert.equal(resolve(declaration(css["framework-base.css"], ":focus-visible", "outline"), merged, defs), "3px solid #f1f5f9".replace("#f1f5f9", resolve("var(--os-focus-border)", merged, defs)));
});
