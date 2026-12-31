// A focus ring only for keyboard use (a tall rectangle of accent lines
// around the panel's round Assistant orb after a click; the same on the selected Settings page).
// One rule in framework-base.css, keyed on <html data-input-modality> (core/FocusModality.js);
// no component re-adds a ring on a bare `:focus` or `:focus-within`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installFocusModality, modalityForKey, MODALITY_ATTRIBUTE } from "../src/client/core/FocusModality.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const APPS = path.resolve(here, "../..");
const read = (rel) => readFile(path.join(APPS, rel), "utf8");
const SKIP = new Set(["node_modules", "vendor", "vendors", "smoke-tests", "tests", "dist", "prebuilt"]);
const ALLOW = "focus-ring-on-click:";

async function* sources(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(full);
    else if (/\.(css|js|mjs)$/u.test(entry.name) && !/\.min\.|transpiled|\.test\./u.test(entry.name)) yield full;
  }
}

// Comments carrying the allow marker become a token in the block; every other comment goes.
const clean = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, (c) => (c.includes(ALLOW) ? "__FOCUS_RING_ALLOWED__;" : " "));
// A declaration that draws something: outline or box-shadow other than none/0.
const RING = /(?:^|[;{\s])(outline|box-shadow)\s*:(?!\s*(?:none|0)\s*(?:!important\s*)?(?:;|$))[^;]+/iu;
// A text field keeps its focus look after a click: the caret is there.
const FIELD = /(?:^|[\s>+~.#-])(?:input|textarea|[\w-]*(?:field|search|textarea|form-control|form-select|editor|composer|omnibox|query|url|octal|goto|reply)[\w-]*|select)\b/iu;

/** Rules that draw a ring on a bare :focus (or :focus-within) of something that isn't a text field. */
export function findClickRings(text, file = "") {
  const out = [];
  const body = clean(text);
  for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    const ring = RING.exec(m[2]);
    if (!ring || m[2].includes("__FOCUS_RING_ALLOWED__")) continue;
    for (const part of m[1].split(",").map((s) => s.trim())) {
      const pseudo = /:focus(?:-within)?(?![-\w])/u.exec(part);
      if (!pseudo) continue;
      const target = part.slice(0, pseudo.index).split(/\s+/u).pop();
      if (FIELD.test(target) && !/check|radio|range|switch|toggle/iu.test(target)) continue;
      out.push(`${file}: \`${part.slice(-120)}\` -> ${ring[0].trim().slice(0, 60)}`);
    }
  }
  return out;
}

test("no first-party style draws a ring on a bare :focus or :focus-within (keyboard only: :focus-visible)", async () => {
  const found = [];
  for (const app of await readdir(APPS)) {
    for (const sub of ["src/client", "assets"]) {
      for await (const file of sources(path.join(APPS, app, sub))) {
        found.push(...findClickRings(await readFile(file, "utf8"), path.relative(APPS, file)));
      }
    }
  }
  assert.deepEqual(found, [], `use :focus-visible, or explain the exception in the rule's own /* ${ALLOW} why */ comment`);
});

test("the scanner catches the old patterns and lets fields and opt-outs through", () => {
  assert.equal(findClickRings(".a:focus { outline: 2px solid red; }").length, 1);
  assert.equal(findClickRings(".card:focus-within { box-shadow: 0 0 0 3px blue; }").length, 1);
  assert.equal(findClickRings(".form-check-input:focus { box-shadow: var(--os-focus-ring); }").length, 1);
  assert.equal(findClickRings(".a:focus { outline: none !important; }").length, 0);
  assert.equal(findClickRings(".a:focus-visible { outline: 2px solid red; }").length, 0);
  assert.equal(findClickRings(".x-search-input:focus { box-shadow: 0 0 0 3px blue; }").length, 0);
  assert.equal(findClickRings(`.c:focus { /* ${ALLOW} a select */ box-shadow: 0 0 0 3px blue; }`).length, 0);
});

// A fake document: capture-phase listeners and attributes on <html>.
function fakeDocument() {
  const attrs = new Map();
  const listeners = new Map();
  return {
    documentElement: { getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null), setAttribute: (k, v) => attrs.set(k, String(v)) },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    fire(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ type, ...event }); },
    get modality() { return attrs.get(MODALITY_ATTRIBUTE); },
  };
}

test("the page records pointer vs keyboard use, starting as pointer", () => {
  const doc = fakeDocument();
  assert.equal(installFocusModality(doc), true);
  assert.equal(installFocusModality(doc), false, "once per document");
  assert.equal(doc.modality, "pointer", "no ring until a key moves focus");
  doc.fire("keydown", { key: "Tab" });
  assert.equal(doc.modality, "keyboard");
  doc.fire("pointerdown");
  assert.equal(doc.modality, "pointer");
  doc.fire("keydown", { key: "s", ctrlKey: true });
  assert.equal(doc.modality, "pointer", "a shortcut is not navigation");
  doc.fire("keydown", { key: "a" });
  assert.equal(doc.modality, "pointer", "typing is not navigation");
  doc.fire("keydown", { key: "ArrowDown" });
  assert.equal(doc.modality, "keyboard");
  doc.fire("touchstart");
  assert.equal(doc.modality, "pointer");
  doc.fire("keydown", { key: "Tab", shiftKey: true, ctrlKey: true });
  assert.equal(doc.modality, "keyboard", "Ctrl+Tab still moves focus");
  assert.equal(modalityForKey({ key: "Enter" }), "keyboard");
  assert.equal(modalityForKey({ key: "Shift" }), null);
});

test("every first-party page installs it (ApplicationClient)", async () => {
  const src = await read("system-ui-server/src/client/core/ApplicationClient.js");
  assert.match(src, /import \{ installFocusModality \} from "\.\/FocusModality\.js";/u);
  assert.match(src, /installFocusModality\(document\)/u);
});

// A rule's selector, without a preceding `@layer …;` statement.
const rules = (css) => [...clean(css).matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((m) => ({ sel: m[1].split(";").pop().trim(), body: m[2] }));
const BUTTON_ARGS = /^:is\(button,/u;
const KEYBOARD_ONLY = ':root:not([data-input-modality="pointer"])';

test("framework-base: the ring for keyboard focus, none after a pointer press (buttons included), one place", async () => {
  const base = rules(await read("system-ui-server/src/client/assets/framework-base.css"));
  const keyboard = base.find((r) => BUTTON_ARGS.test(r.sel) && r.sel.endsWith(":focus-visible"));
  assert.ok(keyboard, "keyboard ring rule");
  assert.match(keyboard.body, /outline: var\(--os-focus-outline-width\) solid var\(--os-focus-border\)/u);
  const pointer = base.find((r) => r.sel.startsWith(':root[data-input-modality="pointer"] :focus-visible:not('));
  assert.ok(pointer, "pointer suppression rule");
  assert.match(pointer.body, /outline: none !important/u);
  assert.match(pointer.body, /--os-focus-ring: 0 0 #0000/u, "token rings go too");
  const excluded = pointer.sel.slice(pointer.sel.indexOf(":not(") + 5);
  assert.doesNotMatch(excluded, /(?:^|[(,\s])(?:button|a\[href\]|select|\[role=)/u, "only text fields keep a ring after a click");
  const parked = base.find((r) => r.sel.includes('[tabindex="-1"]:focus'));
  assert.ok(parked && /outline: none/u.test(parked.body), "a script-focused container never shows a ring");
});

test("no shared stylesheet forces a ring with !important (it beat every component's opt-out)", async () => {
  for (const rel of ["system-ui-server/src/client/assets/themes.css", "system-ui-server/src/client/assets/framework-base.css",
    "system-ui-server/src/client/assets/styles.css", "system-ui-server/src/client/assets/theme-ux.css"]) {
    for (const r of rules(await read(rel))) {
      // Text fields may keep a forced focus look; controls may not.
      const controls = r.sel.split(",").filter((part) => /:focus/u.test(part) && !part.trim().startsWith(KEYBOARD_ONLY) && !(FIELD.test(part.split(":focus")[0]) && !/check|radio|range|switch/iu.test(part)));
      if (!controls.length) continue;
      const forced = /(?:outline|box-shadow)\s*:(?!\s*(?:none|0)\b)[^;]*!important/u.exec(r.body);
      assert.equal(forced, null, `${rel}: ${r.sel.slice(0, 120)} forces ${forced?.[0]}`);
    }
  }
});

test("panel orb: no box ring at all, its own round ring only for keyboard focus", async () => {
  const src = await read("desktop-shell/src/client/components/applets/AgentTriggerApplet.js");
  const css = rules(/const ORB_STYLES = `([\s\S]*?)`;/u.exec(src)[1]);
  const button = css.find((r) => r.sel === ".os-panel-orb");
  assert.match(button.body, /outline: none !important/u, "the button's tall box never gets an outline");
  const ringRules = css.filter((r) => r.sel.includes(".os-panel-orb:focus-visible"));
  assert.ok(ringRules.length > 0);
  for (const r of ringRules) {
    for (const part of r.sel.split(",").filter((p) => p.includes(":focus-visible"))) {
      assert.match(part, /^:root:not\(\[data-input-modality="pointer"\]\) /u, `${part.trim()}: keyboard only`);
    }
  }
  const round = css.find((r) => r.sel === ".os-orb-ring");
  assert.match(round.body, /border-radius: 50%/u, "the ring follows the orb's shape");
});

test("Settings nav: a sidebar page button rings for the keyboard, never after a click or the shell's focus()", async () => {
  const settings = await read("settings/src/client/components/OsSettingsShell.js");
  assert.match(settings, /<button data-tab="[^"]*" class="sidebar-btn os-sidebar-item/u, "a real <button>: the base rules apply");
  const base = await read("system-ui-server/src/client/assets/framework-base.css");
  // After a click (or AdaptiveLayout/the shell focusing the page button), the pointer rule hides the ring on a <button>.
  const pointer = rules(base).find((r) => r.sel.startsWith(':root[data-input-modality="pointer"] :focus-visible:not('));
  assert.ok(pointer && /outline: none !important/u.test(pointer.body), "no ring after a pointer press");
  // With the keyboard, the base ring applies to it.
  assert.ok(rules(base).some((r) => BUTTON_ARGS.test(r.sel) && r.sel.endsWith(":focus-visible") && /outline: var\(--os-focus-outline-width\)/u.test(r.body)));
  for (const src of [settings, base]) {
    for (const r of rules(src)) {
      if (!/(?:sidebar-btn|os-sidebar-item)[^,]*:focus/u.test(r.sel)) continue;
      assert.doesNotMatch(r.body, /outline\s*:\s*(?:none|0)/u, `${r.sel}: keyboard users keep the ring`);
      assert.doesNotMatch(r.body, /!important/u, `${r.sel}: may not override the pointer rule`);
    }
  }
});

// A ring is a spread-only shadow (`0 0 0 2px`, `inset 0 0 0 2px`), not a glow with blur or offset.
const SPREAD_RING = /box-shadow\s*:\s*(?:inset\s+)?0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+(?!0[\s;)!])[^;]+/iu;
const TOKEN_RING = /box-shadow\s*:\s*var\(--(?:os|ab)-focus-ring/iu;

/** :focus-visible rings the pointer rule cannot reach (a hard-coded shadow, a child's or an ancestor's look). */
export function findUngatedRings(text, file = "") {
  const out = [];
  for (const { sel, body } of rules(text)) {
    if (body.includes("__FOCUS_RING_ALLOWED__")) continue;
    for (const part of sel.split(",").map((s) => s.trim())) {
      if (!/:focus-visible/u.test(part) || part.startsWith(KEYBOARD_ONLY)) continue;
      const target = part.slice(0, part.indexOf(":focus-visible")).split(/\s+/u).pop();
      if (!/:has\(/u.test(part) && FIELD.test(target) && !/check|radio|range|switch|toggle/iu.test(target)) continue; // a text field: the caret is there
      const own = /:focus-visible$/u.test(part) && !/:has\(/u.test(part);
      const ring = (SPREAD_RING.test(body) && !TOKEN_RING.test(body)) || (!own && /(?:outline|box-shadow|border-color|opacity)\s*:(?!\s*(?:none|0)\b)/u.test(body));
      if (ring) out.push(`${file}: \`${part.slice(-120)}\``);
    }
  }
  return out;
}

test("rings a component draws itself are keyboard-only (token, or the modality gate) in the panel, overlays, Settings and the installer", async () => {
  const found = [];
  for (const dir of ["desktop-shell/src/client", "settings/src/client", "installer/src/client", "system-ui-server/src/client/components", "system-ui-server/src/client/assets"]) {
    for await (const file of sources(path.join(APPS, dir))) found.push(...findUngatedRings(await readFile(file, "utf8"), path.relative(APPS, file)));
  }
  assert.deepEqual(found, [], `draw it with var(--os-focus-ring), or start the selector with ${KEYBOARD_ONLY}`);
  assert.equal(findUngatedRings(".a:focus-visible { box-shadow: inset 0 0 0 2px red; }").length, 1);
  assert.equal(findUngatedRings(".a:focus-visible .b { opacity: 1; }").length, 1);
  assert.equal(findUngatedRings(".a:has(input:focus-visible) { outline: 2px solid red; }").length, 1);
  assert.equal(findUngatedRings(".x-search:focus-visible { box-shadow: 0 0 0 2px red; }").length, 0, "a text field keeps its look");
  assert.equal(findUngatedRings(".a:focus-visible { box-shadow: var(--os-focus-ring); }").length, 0);
  assert.equal(findUngatedRings(".a:focus-visible { box-shadow: 0 6px 20px red; }").length, 0, "a glow is a hover look, not a ring");
  assert.equal(findUngatedRings(`${KEYBOARD_ONLY} .a:focus-visible .b { opacity: 1; }`).length, 0);
});

test("the ring of text fields and lists follows the accent the person chose, in every theme", async () => {
  const css = await read("system-ui-server/src/client/assets/themes.css");
  const values = [...clean(css).matchAll(/--os-shadow-focus\s*:\s*([^;]+);/gu)].map((m) => m[1].trim());
  assert.ok(values.length > 0);
  assert.deepEqual([...new Set(values)], ["var(--os-focus-ring)"], "a fixed colour stays when the accent changes; --os-focus-ring is set with the accent");
});
