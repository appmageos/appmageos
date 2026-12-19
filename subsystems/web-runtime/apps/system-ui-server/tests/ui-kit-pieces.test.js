// UI kit pieces in every app (ui-kit.md): a text button, a field, a card and a tab get their font,
// size, weight, height and corners from the kit tokens, so Settings and themes change them in all
// apps at once (2026-12-06: Settings, Files and Resources each used their own sizes). Round and
// square icon buttons, and big display inputs, keep their own shape. So does the Screenshot editor's
// in-place annotation box (ce-text-input): it must look exactly like the text the canvas draws
// (Annotations.js: 600 system-ui), so it is not a kit field.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const APPS = new URL("../../", import.meta.url).pathname;
const ASSETS = join(APPS, "system-ui-server/src/client/assets");
const SKIP = /^(ce-text|osa-calc|phone-dial|aga-voice|aga-vc|win|oas-[a-z-]*tab-button|os-win|qs-|cat-nav|grid-|dock|os-dock|media-btn-video|split)/;
function classify(sel) {
  const m = sel.match(/^\.([a-z0-9]+(?:-[a-z0-9]+)*-(btn|button|input|field|card|tab))$/);
  if (!m || SKIP.test(m[1])) return null;
  return { btn: "button", button: "button", input: "field", field: "field", card: "card", tab: "tab" }[m[2]];
}
const ROUND = /50%|pill|full|9999/;
function sizeClass(v) {
  if (!v) return null;
  let m;
  if (/var\(--os-text-(sm|base|md)\b/.test(v) && !/calc/.test(v)) return "std";
  if (/var\(--os-text-(xs|2xs)\b/.test(v) && !/calc/.test(v)) return "small";
  if ((m = v.match(/calc\(var\(--os-text-base\)\s*\*\s*([\d.]+)\)/))) { const k = +m[1]; return k < 0.88 ? "small" : k <= 1.08 ? "std" : "large"; }
  if ((m = v.match(/^([\d.]+)rem$/))) { const k = +m[1]; return k < 0.8 ? "small" : k <= 1.0 ? "std" : "large"; }
  if ((m = v.match(/^([\d.]+)px$/))) { const k = +m[1]; return k < 12.5 ? "small" : k <= 15 ? "std" : "large"; }
  return null;
}
const px = (v) => { const m = String(v).match(/^([\d.]+)px$/); return m ? +m[1] : null; };
function kitValueFor(kind, prop, raw, all) {
  const val = raw.replace(/\s*!important$/, "");
  const round = ROUND.test(all["border-radius"] || "");
  const icon = round || (all["inline-size"] && all["block-size"] && all["inline-size"] === all["block-size"]) || (all.width && all.height && all.width === all.height);
  const size = sizeClass(all["font-size"]);
  if (kind === "button") {
    if (icon) return null;
    if (prop === "font-family" && val !== "inherit") return "var(--os-button-font)";
    if (prop === "font-size" && sizeClass(val) === "std") return "var(--os-button-size)";
    if (prop === "font-weight" && /^(500|600|var\(--os-weight-(medium|semibold)[^)]*\))$/.test(val)) return "var(--os-button-weight)";
    if (prop === "border-radius" && /^var\(--os-radius-(xs|sm|md)\b[^)]*\)$|^([4-9]|1[0-2])px$/.test(val)) return "var(--os-button-radius)";
    if (/^(height|min-height|block-size|min-block-size)$/.test(prop) && size !== "small" && size !== "large" && px(val) >= 28 && px(val) <= 44) return "var(--os-button-height)";
  }
  if (kind === "field") {
    if (prop === "font-family" && val !== "inherit") return "var(--os-font-ui)";
    if (prop === "font-size" && sizeClass(val) === "std") return "var(--os-field-size)";
    if (prop === "border-radius" && !round && /^var\(--os-radius-(xs|sm|md)\b[^)]*\)$|^([4-9]|1[0-2])px$/.test(val)) return "var(--os-field-radius)";
    if (/^(height|min-height|block-size|min-block-size)$/.test(prop) && size !== "large" && px(val) >= 30 && px(val) <= 44) return "var(--os-field-height)";
  }
  if (kind === "card") {
    if (prop === "border-radius" && !round && /^var\(--os-radius-(sm|md|lg)\b[^)]*\)$|^(8|9|1[0-9]|2[0-4])px$/.test(val)) return "var(--os-card-radius)";
  }
  if (kind === "tab") {
    if (prop === "font-size" && sizeClass(val) === "std") return "var(--os-tab-size)";
    if (prop === "font-weight" && /^(500|600|var\(--os-weight-(medium|semibold)[^)]*\))$/.test(val)) return "var(--os-tab-weight)";
  }
  return null;
}

async function* walk(d) {
  for (const e of await readdir(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (!/node_modules|vendor|smoke|\.runtime|^tests?$|bun-cache|i18n/u.test(e.name)) yield* walk(p); }
    else if (/\.(js|css)$/u.test(e.name) && !/\.min\.|transpiled|generated/u.test(e.name)) yield p;
  }
}

test("every app's button, field, card and tab base rules use the kit tokens", async () => {
  const left = [];
  for await (const f of walk(APPS)) {
    if (!f.includes("/src/client/") || /OsLoginShell|OsLockScreen/u.test(f)) continue;
    const s = await readFile(f, "utf8");
    for (const m of s.matchAll(/(?:^|[}\s`;])([^{}`;]*?)\{([^{}]*)\}/gu)) {
      const sels = m[1].trim().split(",").map((x) => x.trim()).filter(Boolean);
      const kinds = sels.map(classify);
      if (!sels.length || kinds.some((k) => !k) || !kinds.every((k) => k === kinds[0])) continue;
      const decls = m[2].split(";").map((d) => { const i = d.indexOf(":"); return i < 0 ? null : [d.slice(0, i).trim(), d.slice(i + 1).trim()]; }).filter(Boolean);
      const all = Object.fromEntries(decls);
      for (const [prop, val] of decls) {
        const kit = kitValueFor(kinds[0], prop, val, all);
        if (kit && kit !== val.replace(/\s*!important$/u, "")) left.push(`${f.replace(APPS, "")}: ${sels[0]} ${prop}: ${val} -> ${kit}`);
      }
    }
  }
  assert.deepEqual(left, [], `own values where the kit has a token:\n${left.slice(0, 20).join("\n")}`);
});

test("Bootstrap buttons, inputs and selects take the kit's size, height and corners", async () => {
  const css = await readFile(join(ASSETS, "themes.css"), "utf8");
  const rule = (sel) => css.slice(css.indexOf(sel), css.indexOf("}", css.indexOf(sel)));
  assert.match(rule("[data-theme] .btn {"), /font-size: var\(--os-button-size\)/u);
  assert.match(rule("[data-theme] .btn {"), /border-radius: var\(--os-button-radius\)/u);
  assert.match(rule("[data-theme] .form-control,"), /font-size: var\(--os-field-size\)/u);
  assert.match(rule("[data-theme] .form-select,"), /min-height: var\(--os-field-height\)/u);
  assert.doesNotMatch(rule("  .form-select option {"), /background-color: #141622/u, "dropdown items follow the theme");
});

test("white highlights over wallpaper, notes and media stay white in light mode (--os-on-color)", async () => {
  const canvas = await readFile(join(APPS, "desktop-shell/src/client/components/desktop/OsDesktopCanvas.js"), "utf8");
  for (const sel of [".desktop-icon:hover,.desktop-icon:focus-visible{", ".note-task-form button{", ".desktop-widget.widget-note .widget-header{"]) {
    const body = canvas.slice(canvas.indexOf(sel), canvas.indexOf("}", canvas.indexOf(sel)));
    assert.ok(body.length > sel.length, sel);
    assert.doesNotMatch(body, /var\(--os-text-primary\)/u, `${sel} uses the text colour as a highlight`);
  }
});
