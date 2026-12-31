// The app shell for installed apps: apps the Assistant builds use the OS's own methods, so apps are
// uniform, including window controls like ours, for single-tab and multi-tab.
//
// The built-in apps' shell (OsAppShellBase) runs on the system origin with the session's RPC and
// the desktop bridges. An installed app runs on its own origin with neither, so this is the same
// chrome and the same authoring helpers rebuilt on the sandboxed SDK only (/app-sdk/app): no
// privileged bridge, nothing the app could not already do itself. What it gives an app:
//
//   - the built-in chrome: app menu, a tab strip (static tabs = true) or the slim single-view bar,
//     the drag surface and minimize / maximize-restore / close window controls (AppMageWindow,
//     the window's own bridge), placed where the theme puts them;
//   - theme tokens (light/dark, accent, fonts, live changes; the SDK applies them) and a small UI
//     kit (.app-button, .app-card, .app-field, .app-list, ...), all token-only;
//   - command(...) / state(...) fields: one executor for a person's click and the Assistant's call,
//     with input validated against the schema, a risk on every command and humanOnly controls;
//   - declarative bindings: data-command on buttons and forms (front-end or backend commands);
//   - live data: when a backend command changes the app's data from elsewhere (the Assistant,
//     another window), load() and render() run again ("data-changed", onDataChanged());
//   - ask()/askText()/toast() in place of prompt()/confirm()/alert();
//   - i18n: t() over assets/locales/<language>.json, OS-locale number/date formatting, logical
//     (RTL-safe) layout, lang/dir on the root;
//   - accessibility names on every chrome control, roles for tabs/menu/dialogs, keyboard use;
//   - remembered state (tabs, remember/recall), beforeClose() to save, offline banner, size classes
//     (phone/tablet/desktop) like AdaptiveLayout, a bounded log instead of console, and scenes for
//     the store's screenshots (?scene=<id>).
//
//   import { AppShell, command, state } from "/app-sdk/app-shell";
//   export class NotesApp extends AppShell {
//     static tabs = false;
//     clear = command({ id: "clear-filter", description: "Show every note", risk: "read" }, function () { ... });
//     view = state({ id: "notes.view", description: "What the window shows" }, function () { return {...}; });
//     renderWorkspace(tab) { return this.html`<h1>${this.t("Notes")}</h1>${this.button({ labelKey: "Clear", commandId: "clear-filter" })}`; }
//   }
import { appmage } from "/app-sdk/app";

export { appmage };

export const RISKS = Object.freeze(["read", "local-write", "outward", "destructive"]);
const CAPABILITY = Symbol.for("appmage.app-shell.capability");
const BOUND = Symbol.for("appmage.app-shell.bound");
const ID = /^[a-z0-9][a-z0-9.-]{0,79}$/u;
const SIZE_CLASSES = Object.freeze([["phone", 600], ["tablet", 1000], ["desktop", Infinity]]);
const LOG_LIMIT = 200;

// ── capabilities ──

function checkMetadata(kind, metadata) {
  if (!metadata || typeof metadata !== "object") throw new TypeError(`${kind}({ id, description${kind === "command" ? ", risk" : ""} }, fn)`);
  if (typeof metadata.id !== "string" || !ID.test(metadata.id)) throw new TypeError(`${kind} id "${metadata.id}": lowercase letters, digits, dots and dashes`);
  if (typeof metadata.description !== "string" || !metadata.description.trim()) throw new TypeError(`${kind} "${metadata.id}" needs a description`);
  if (kind === "command") {
    if (!RISKS.includes(metadata.risk)) throw new TypeError(`command "${metadata.id}" needs risk: ${RISKS.join(" | ")}`);
    if (metadata.humanOnly && metadata.everyday) throw new TypeError(`command "${metadata.id}": a human-only command can't be everyday`);
  }
}

/** A command field: the same call for a person's click, the app's own code and the Assistant. */
export function command(metadata, execute) {
  checkMetadata("command", metadata);
  if (typeof execute !== "function") throw new TypeError(`command "${metadata.id}" needs a function`);
  const wrapper = function (input) {
    const shell = wrapper[BOUND];
    if (!shell) return Promise.reject(Object.assign(new Error(`Command "${metadata.id}" is not registered (its window is not open).`), { code: "TARGET_NOT_READY" }));
    return shell.runCommand(metadata.id, input, { source: "app" });
  };
  Object.defineProperty(wrapper, CAPABILITY, { value: Object.freeze({ kind: "command", metadata: Object.freeze({ ...metadata }), execute }) });
  Object.defineProperty(wrapper, BOUND, { value: null, writable: true });
  return wrapper;
}

/** A state field: a small summary of what the window shows, read by the Assistant. */
export function state(metadata, read) {
  checkMetadata("state", metadata);
  if (typeof read !== "function") throw new TypeError(`state "${metadata.id}" needs a function`);
  const wrapper = function (query) { return read.call(wrapper[BOUND] || this, query); };
  Object.defineProperty(wrapper, CAPABILITY, { value: Object.freeze({ kind: "state", metadata: Object.freeze({ ...metadata }), read }) });
  Object.defineProperty(wrapper, BOUND, { value: null, writable: true });
  return wrapper;
}

/** The capability a field carries, or null. */
export function capabilityOf(value) {
  return (typeof value === "function" && value[CAPABILITY]) || null;
}

/**
 * Checks input against the subset of JSON schema app.json commands use (type, properties,
 * required, additionalProperties false, enum, min/max, minLength/maxLength, items). Returns an
 * error sentence or null. The OS checks the same before the app sees an Assistant's call.
 */
export function validateInput(schema, value, where = "input") {
  if (!schema) return value === undefined || value === null || (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length) ? null : `${where}: this command takes no input.`;
  const type = schema.type;
  const isType = { object: (v) => v && typeof v === "object" && !Array.isArray(v), array: Array.isArray, string: (v) => typeof v === "string",
    number: (v) => typeof v === "number" && Number.isFinite(v), integer: Number.isInteger, boolean: (v) => typeof v === "boolean" };
  if (type && isType[type] && !isType[type](value)) return `${where}: expected ${type === "integer" ? "a whole number" : `a ${type}`}.`;
  if (schema.enum && !schema.enum.includes(value)) return `${where}: one of ${schema.enum.join(", ")}.`;
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${where}: at least ${schema.minimum}.`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${where}: at most ${schema.maximum}.`;
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return schema.minLength === 1 ? `${where}: required.` : `${where}: at least ${schema.minLength} characters.`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${where}: at most ${schema.maxLength} characters.`;
  }
  if (Array.isArray(value) && schema.items) {
    for (const [i, item] of value.entries()) { const e = validateInput(schema.items, item, `${where}[${i}]`); if (e) return e; }
  }
  if (type === "object") {
    for (const key of schema.required || []) if (value[key] === undefined || value[key] === "") return `${key}: required.`;
    const props = schema.properties || {};
    for (const [key, item] of Object.entries(value)) {
      if (!props[key]) { if (schema.additionalProperties === false) return `${key}: not an input of this command.`; continue; }
      const e = validateInput(props[key], item, key);
      if (e) return e;
    }
  }
  return null;
}

/** Turns form/field text into the schema's types (numbers, booleans), dropping empty optionals. */
/**
 * A form's values as a command's input: FormData gives text, so a number field is made a number here, from the field
 * itself. A form naming a backend command has no schema in the window, and its numbers went to the backend as text
 * and were refused ("input.monthlyCost: a number", s08 on the default VM, 2026-12-09): every person-submitted form
 * with a number field failed.
 */
export function formValues(form) {
  const out = Object.fromEntries(new FormData(form).entries());
  for (const field of form.elements || []) {
    if (!field?.name || !(field.name in out) || !["number", "range"].includes(field.type)) continue;
    const text = String(out[field.name]).trim();
    if (text !== "" && Number.isFinite(Number(text))) out[field.name] = Number(text);
  }
  return out;
}

export function coerceInput(schema, raw) {
  if (!schema || schema.type !== "object") return raw;
  const out = {};
  for (const [key, value] of Object.entries(raw || {})) {
    const type = schema.properties?.[key]?.type;
    if (value === "" && !(schema.required || []).includes(key)) continue;
    if ((type === "number" || type === "integer") && typeof value === "string") out[key] = value.trim() === "" ? value : Number(value);
    else if (type === "boolean" && typeof value === "string") out[key] = value === "true" || value === "on";
    else out[key] = value;
  }
  return out;
}

// ── safe HTML ──

export class SafeHtml {
  constructor(text) { this.text = String(text); }
  toString() { return this.text; }
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}

/** html`...`: interpolated values are escaped unless they are SafeHtml (or arrays of it). */
export function html(strings, ...values) {
  const piece = (v) => (v instanceof SafeHtml ? v.text : Array.isArray(v) ? v.map(piece).join("") : v === false || v === null || v === undefined ? "" : escapeHtml(v));
  return new SafeHtml(strings.reduce((out, s, i) => out + s + (i < values.length ? piece(values[i]) : ""), ""));
}

// ── i18n ──

/** A translator over one message catalog: t("Hello {name}", { name }). Keys are the English text. */
export function createTranslator(catalog = {}) {
  return (key, vars = {}) => String(Object.hasOwn(catalog, key) ? catalog[key] : key).replace(/\{(\w+)\}/gu, (m, name) => (vars[name] !== undefined ? String(vars[name]) : m));
}

/** How often a window with unsaved work repeats that to the session (its lease is ten minutes). */
const UNSAVED_RENEW_MS = 60_000;
// The close question's own words: every app shows it, so no app has to translate it.
const UNSAVED_WORDS = {
  en: { title: "Save changes?", one: "“{name}” has unsaved changes. Save them first?", many: "{count} items have unsaved changes. Save them first?", save: "Save", all: "Save All", discard: "Don't Save", cancel: "Cancel", failed: "“{name}” could not be saved. Your changes are still here." },
  es: { title: "¿Guardar los cambios?", one: "«{name}» tiene cambios sin guardar. ¿Quieres guardarlos primero?", many: "{count} elementos tienen cambios sin guardar. ¿Quieres guardarlos primero?", save: "Guardar", all: "Guardar todo", discard: "No guardar", cancel: "Cancelar", failed: "No se pudo guardar «{name}». Tus cambios siguen aquí." },
  ar: { title: "هل تريد حفظ التغييرات؟", one: "في «{name}» تغييرات غير محفوظة. هل تريد حفظها أولاً؟", many: "عدد العناصر التي فيها تغييرات غير محفوظة: {count}. هل تريد حفظها أولاً؟", save: "حفظ", all: "حفظ الكل", discard: "عدم الحفظ", cancel: "إلغاء", failed: "تعذّر حفظ «{name}». تغييراتك ما زالت هنا." },
  ta: { title: "மாற்றங்களைச் சேமிக்கவா?", one: "“{name}” இல் சேமிக்காத மாற்றங்கள் உள்ளன. முதலில் சேமிக்கவா?", many: "{count} உருப்படிகளில் சேமிக்காத மாற்றங்கள் உள்ளன. முதலில் சேமிக்கவா?", save: "சேமி", all: "அனைத்தையும் சேமி", discard: "சேமிக்க வேண்டாம்", cancel: "ரத்துசெய்", failed: "“{name}” ஐச் சேமிக்க முடியவில்லை. உங்கள் மாற்றங்கள் இங்கேயே உள்ளன." },
  hi: { title: "बदलाव सहेजें?", one: "“{name}” में बिना सहेजे बदलाव हैं। पहले उन्हें सहेजें?", many: "{count} आइटम में बिना सहेजे बदलाव हैं। पहले उन्हें सहेजें?", save: "सहेजें", all: "सभी सहेजें", discard: "न सहेजें", cancel: "रद्द करें", failed: "“{name}” सहेजा नहीं जा सका। आपके बदलाव अभी भी यहीं हैं।" },
};

/** Languages to try, most specific first, ending in English: "pt-BR" -> ["pt-BR", "pt", "en"]. */
export function languageChain(language = "en") {
  const out = [];
  const tag = String(language || "en");
  out.push(tag);
  if (tag.includes("-")) out.push(tag.split("-")[0]);
  if (!out.includes("en")) out.push("en");
  return out.filter((l, i) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u.test(l) && out.indexOf(l) === i);
}

const RTL = new Set(["ar", "fa", "he", "ur", "ps", "dv", "yi", "ckb"]);
export const isRtl = (language) => RTL.has(String(language || "").split("-")[0]);

export function sizeClass(width) {
  return SIZE_CLASSES.find(([, max]) => width < max)[0];
}

/**
 * Whether the OS draws this window's trusted frame (app-spec §11.2 security 6): installed apps
 * run on their own <label>.app.localhost origin and the shell gives every such window a native
 * title bar with the app's name, icon, where it comes from and the window buttons, which the page
 * can't draw over or hide. Inside it the shell draws no window controls of its own, only the app
 * menu and tabs as a toolbar. `AppMageWindow.trustedFrame` (when the shell says so) wins.
 */
export function hasTrustedFrame(loc = globalThis.location, bridge = globalThis.AppMageWindow) {
  if (typeof bridge?.trustedFrame === "boolean") return bridge.trustedFrame;
  return /\.app\.localhost$/iu.test(String(loc?.hostname || ""));
}

// ── tabs ──

/** The tab list a tabbed shell keeps (pure, so it is testable without a page). */
export class TabModel {
  constructor({ tabs = [], active = null } = {}) {
    this.tabs = tabs.map((t) => ({ id: String(t.id), title: String(t.title || ""), state: t.state ?? {} }));
    this.active = this.tabs.some((t) => t.id === active) ? active : (this.tabs[0]?.id ?? null);
    this.next = 1 + Math.max(0, ...this.tabs.map((t) => Number(String(t.id).replace(/\D/gu, "")) || 0));
  }

  get current() { return this.tabs.find((t) => t.id === this.active) || null; }

  open({ title = "", state = {} } = {}, { select = true } = {}) {
    const tab = { id: `tab-${this.next++}`, title, state };
    this.tabs.push(tab);
    if (select || !this.active) this.active = tab.id;
    return tab;
  }

  close(id) {
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index < 0) return false;
    this.tabs.splice(index, 1);
    if (this.active === id) this.active = this.tabs[Math.min(index, this.tabs.length - 1)]?.id ?? null;
    return true;
  }

  select(id) {
    if (!this.tabs.some((t) => t.id === id)) return false;
    this.active = id;
    return true;
  }

  step(delta) {
    if (!this.tabs.length) return null;
    const index = this.tabs.findIndex((t) => t.id === this.active);
    this.active = this.tabs[(index + delta + this.tabs.length) % this.tabs.length].id;
    return this.active;
  }

  toJSON() { return { tabs: this.tabs, active: this.active }; }
}

// ── the bounded log (no console in app code) ──

export function createLog(name, sink = []) {
  const write = (level) => (message, detail) => {
    sink.push({ at: new Date().toISOString(), level, name, message: String(message).slice(0, 500), ...(detail !== undefined ? { detail: safeDetail(detail) } : {}) });
    if (sink.length > LOG_LIMIT) sink.splice(0, sink.length - LOG_LIMIT);
  };
  return Object.freeze({ debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error"), entries: sink });
}

function safeDetail(detail) {
  if (detail instanceof Error) return { error: detail.message, code: detail.code };
  try { return JSON.parse(JSON.stringify(detail)); } catch { return String(detail); }
}

// ── icons (inline: an app page loads no icon font) ──

const ICONS = {
  menu: "<path d=\"M3 5h12M3 9h12M3 13h12\"/>",
  plus: "<path d=\"M9 4v10M4 9h10\"/>",
  minimize: "<path d=\"M4 9.5h10\"/>",
  maximize: "<rect x=\"4.5\" y=\"4.5\" width=\"9\" height=\"9\" rx=\"1\"/>",
  restore: "<rect x=\"4.5\" y=\"6.5\" width=\"7\" height=\"7\" rx=\"1\"/><path d=\"M7 4.5h5.5a1 1 0 0 1 1 1V11\"/>",
  close: "<path d=\"M5 5l8 8M13 5l-8 8\"/>",
  back: "<path d=\"M11 4L6 9l5 5\"/>",
  trash: "<path d=\"M4 5.5h10M7.5 5.5V4h3v1.5M5.5 5.5l.7 8.5h5.6l.7-8.5\"/>",
  clock: "<circle cx=\"9\" cy=\"9\" r=\"5.5\"/><path d=\"M9 6v3l2 1.5\"/>",
  check: "<path d=\"M4.5 9.5l3 3 6-7\"/>",
  drop: "<path d=\"M9 3.5c2.6 3.1 4 5.3 4 7a4 4 0 0 1-8 0c0-1.7 1.4-3.9 4-7z\"/>",
  sparkle: "<path d=\"M9 3.5l1.3 3.7 3.7 1.3-3.7 1.3L9 13.5l-1.3-3.7L4 8.5l3.7-1.3z\"/>",
  search: "<circle cx=\"8\" cy=\"8\" r=\"4\"/><path d=\"M11 11l3.5 3.5\"/>",
  note: "<rect x=\"4.5\" y=\"3.5\" width=\"9\" height=\"11\" rx=\"1.5\"/><path d=\"M7 7h4M7 10h4\"/>",
};
/** The icon names this kit draws (icon(name), iconName on buttons and emptyState). */
export const ICON_NAMES = Object.freeze(Object.keys(ICONS));
export const icon = (name) => new SafeHtml(`<svg class="app-icon" viewBox="0 0 18 18" aria-hidden="true" focusable="false">${ICONS[name] || ""}</svg>`);

// ── styles: the built-in shell (OsAppShellBase + TitlebarControls) on theme tokens only ──

const SHELL_STYLES = `
:host { display: block; block-size: 100dvh; --app-text-xs: 0.75rem; --app-text-sm: 0.8125rem; --app-text-base: 0.9375rem; --app-text-lg: 1.125rem; --app-text-xl: 1.5rem;
  --app-hover-bg: color-mix(in srgb, var(--os-text-primary, CanvasText) 9%, transparent);
  --app-active-bg: color-mix(in srgb, var(--os-accent-default, Highlight) 16%, transparent);
  --app-focus-ring: var(--os-shadow-focus, 0 0 0 2px var(--os-accent-default, Highlight));
  --app-space-1: 4px; --app-space-2: 8px; --app-space-3: 12px; --app-space-4: 16px; --app-space-6: 24px; }
* { box-sizing: border-box; }
.oas-root { inline-size: 100%; block-size: 100dvh; display: flex; flex-direction: column; overflow: hidden; position: relative;
  background: var(--os-surface-0, Canvas); color: var(--os-text-primary, CanvasText); font-family: var(--os-font-family, system-ui), sans-serif; font-size: var(--app-text-base); }
.oas-chrome { min-block-size: 32px; display: flex; align-items: stretch; border-block-end: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, GrayText);
  background: var(--os-surface-1, Canvas); user-select: none; -webkit-app-region: drag; }
.oas-root[data-tabs-enabled="false"] .oas-chrome { min-block-size: 26px; }
.oas-root[data-tabs-enabled="false"] .oas-tabs-host { display: none; }
.oas-menu-wrap { position: relative; display: flex; align-items: center; padding-inline: 4px; -webkit-app-region: no-drag; }
.oas-chrome-button { inline-size: 20px; block-size: 20px; min-inline-size: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--os-radius-sm, 4px); color: inherit; background: transparent;
  display: inline-grid; place-items: center; cursor: pointer; transition: background var(--os-motion-duration-fast, 0ms); -webkit-app-region: no-drag; }
@media (hover: hover) { .oas-chrome-button:hover { background: var(--app-hover-bg); } }
.oas-chrome-button:active { opacity: .8; }
.oas-chrome-button:focus-visible { outline: none; box-shadow: var(--app-focus-ring); }
.app-icon { inline-size: 14px; block-size: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.oas-menu { position: absolute; inset-block-start: calc(100% + 2px); inset-inline-start: 4px; z-index: 50; min-inline-size: 240px; max-inline-size: min(360px, calc(100vw - 16px));
  max-block-size: min(70vh, 560px); overflow: auto; padding: 6px; border: var(--os-border-width, 1px) solid var(--os-border-color, GrayText); border-radius: var(--os-radius-md, 8px);
  box-shadow: var(--os-shadow-lg, none); background: var(--os-surface-2, Canvas); -webkit-app-region: no-drag; }
.oas-menu[hidden] { display: none; }
.oas-menu-group { padding: 3px 0; }
.oas-menu-group + .oas-menu-group { border-block-start: var(--os-border-width, 1px) solid var(--os-border-color, GrayText); }
.oas-menu-item { inline-size: 100%; min-block-size: 34px; padding: 6px 9px; border: 0; border-radius: var(--os-radius-sm, 4px); display: grid; grid-template-columns: minmax(0, 1fr) auto;
  align-items: center; gap: 8px; color: inherit; background: transparent; text-align: start; font: inherit; font-size: var(--app-text-sm); cursor: pointer; }
@media (hover: hover) { .oas-menu-item:hover { background: var(--app-hover-bg); } }
.oas-menu-item:focus-visible { outline: none; box-shadow: var(--app-focus-ring); }
.oas-menu-hint { color: var(--os-text-muted, GrayText); font-size: var(--app-text-xs); }
.oas-tabs-host { min-inline-size: 0; flex: 1 1 auto; display: flex; align-items: stretch; overflow: hidden; -webkit-app-region: no-drag; }
.oas-tabs-list { min-inline-size: 0; flex: 0 1 auto; display: flex; align-items: stretch; gap: 1px; overflow-x: auto; scrollbar-width: none; }
.oas-tab-row { position: relative; flex: 0 1 auto; inline-size: 180px; min-inline-size: 52px; max-inline-size: 240px; display: flex; border-radius: var(--os-radius-sm, 4px) var(--os-radius-sm, 4px) 0 0; overflow: hidden; }
.oas-tab { flex: 1 1 auto; min-inline-size: 0; padding-inline: 10px 30px; border: 0; border-block-end: 2px solid transparent; display: flex; align-items: center; color: var(--os-text-secondary, GrayText);
  background: transparent; font: inherit; font-size: var(--app-text-sm); cursor: pointer; text-align: start; }
@media (hover: hover) { .oas-tab:hover { background: var(--app-hover-bg); color: var(--os-text-primary, CanvasText); } }
.oas-tab[aria-selected="true"] { color: var(--os-text-primary, CanvasText); background: var(--app-active-bg); border-block-end-color: var(--os-accent-default, Highlight); }
.oas-tab:focus-visible, .oas-tab-close:focus-visible { outline: none; box-shadow: inset var(--app-focus-ring); }
.oas-tab-title { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oas-tab-close { position: absolute; inset-inline-end: 4px; inset-block-start: 50%; transform: translateY(-50%); inline-size: 22px; block-size: 22px; padding: 0; border: 0; border-radius: var(--os-radius-xs, 3px);
  display: grid; place-items: center; background: transparent; color: inherit; opacity: 0; cursor: pointer; }
.oas-tab-row:hover .oas-tab-close, .oas-tab[aria-selected="true"] ~ .oas-tab-close, .oas-tab-close:focus-visible { opacity: .75; }
@media (hover: hover) { .oas-tab-close:hover { background: var(--app-hover-bg); opacity: 1; } }
.oas-add-tab { align-self: center; margin-inline-start: 2px; }
.oas-tabs-drag-tail, .oas-drag-surface { flex: 1 1 48px; min-inline-size: 24px; -webkit-app-region: drag; }
.oas-root[data-tabs-enabled="true"] .oas-drag-surface { display: none; }
.oas-title { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
.oas-actions-host { display: flex; align-items: center; gap: 2px; margin-inline-start: auto; -webkit-app-region: no-drag; }
.oas-root[data-frame="trusted"] .oas-chrome { min-block-size: 36px; padding-inline: var(--app-space-1); background: var(--os-surface-0, Canvas); -webkit-app-region: no-drag; }
.oas-root[data-frame="trusted"] .oas-tabs-drag-tail, .oas-root[data-frame="trusted"] .oas-drag-surface { -webkit-app-region: no-drag; }
.oas-root[data-frame="trusted"] .oas-chrome-button { inline-size: 28px; block-size: 28px; }
.oas-window-controls { display: flex; align-items: stretch; -webkit-app-region: no-drag; }
.oas-root[data-controls="start"] .oas-window-controls { order: -1; flex-direction: row-reverse; }
.otc-button { inline-size: 30px; min-inline-size: 0; min-block-size: 20px; padding: 0; border: 0; display: grid; place-items: center; overflow: hidden; color: inherit; background: transparent; cursor: pointer; }
@media (hover: hover) { .otc-button:hover { background: var(--app-hover-bg); } .otc-button[data-action="close"]:hover { color: white; background: #c42b1c; } }
.otc-button:active { opacity: .78; }
.oas-body { flex: 1 1 auto; min-block-size: 0; min-inline-size: 0; display: flex; overflow: hidden; }
.oas-workspace { flex: 1 1 auto; min-block-size: 0; min-inline-size: 0; overflow: auto; padding: var(--app-space-6); }
.oas-root[data-os-size="phone"] .oas-workspace { padding: var(--app-space-4); }
.oas-root[data-os-size="phone"] .oas-chrome { min-block-size: 40px; }
.oas-root[data-os-size="phone"] .oas-chrome-button, .oas-root[data-os-size="phone"] .otc-button { inline-size: 40px; min-block-size: 38px; }
.oas-offline { padding: 6px 12px; font-size: var(--app-text-sm); background: var(--os-surface-2, Canvas); border-block-end: 1px solid var(--os-border-color, GrayText); }
.oas-offline[hidden] { display: none; }
.oas-toast { position: absolute; inset-inline: 0; inset-block-end: var(--app-space-4); margin-inline: auto; inline-size: fit-content; max-inline-size: calc(100% - 32px); padding: 8px 14px;
  border-radius: var(--os-radius-md, 8px); background: var(--os-surface-3, Canvas); color: var(--os-text-primary, CanvasText); box-shadow: var(--os-shadow-md, none); font-size: var(--app-text-sm);
  opacity: 0; transform: translateY(8px); pointer-events: none; transition: opacity var(--os-motion-duration-base, 0ms), transform var(--os-motion-duration-base, 0ms); }
.oas-toast[data-shown] { opacity: 1; transform: none; }
.oas-toast[data-tone="error"] { border-inline-start: 3px solid #c42b1c; }
.oas-dialog-backdrop { position: absolute; inset: 0; z-index: 100; display: grid; place-items: center; background: color-mix(in srgb, var(--os-surface-0, Canvas) 45%, transparent); }
.oas-dialog { inline-size: min(420px, calc(100% - 32px)); padding: var(--app-space-6); border-radius: var(--os-radius-lg, 12px); background: var(--os-surface-2, Canvas); color: inherit;
  box-shadow: var(--os-shadow-lg, none); border: var(--os-border-width, 1px) solid var(--os-border-color, GrayText); }
.oas-dialog h2 { margin: 0 0 var(--app-space-2); font-size: var(--app-text-lg); }
.oas-dialog p { margin: 0 0 var(--app-space-4); color: var(--os-text-secondary, GrayText); white-space: pre-wrap; }
.oas-dialog-actions { display: flex; gap: var(--app-space-2); justify-content: flex-end; margin-block-start: var(--app-space-4); }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }

/* The UI kit for app content: token-only, so the theme, accent and dark mode reach it. */
.app-stack { display: flex; flex-direction: column; gap: var(--app-space-4); }
.app-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--app-space-2); }
.app-heading { margin: 0; font-family: var(--os-font-display, inherit); font-size: var(--app-text-xl); font-weight: var(--os-font-heading-weight, 600); text-transform: var(--os-text-transform-heading, none); }
.app-subheading { margin: 0; font-size: var(--app-text-lg); font-weight: 600; }
.app-muted { color: var(--os-text-secondary, GrayText); }
.app-card { padding: var(--app-space-4); border-radius: var(--os-radius-lg, 12px); background: var(--os-surface-1, Canvas); border: var(--os-border-width, 1px) solid var(--os-border-color, GrayText); box-shadow: var(--os-shadow-sm, none); }
.app-button { font: inherit; font-size: var(--app-text-sm); min-block-size: 32px; padding: 6px 14px; border-radius: var(--os-radius-md, 8px); border: var(--os-border-width, 1px) solid var(--os-border-color, GrayText);
  background: var(--os-surface-2, Canvas); color: var(--os-text-primary, CanvasText); cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
  transition: filter var(--os-motion-duration-fast, 0ms), transform var(--os-motion-duration-fast, 0ms); }
.app-button[data-variant="primary"] { background: var(--os-accent-default, Highlight); border-color: transparent; color: var(--os-text-on-accent, HighlightText); }
.app-button[data-variant="danger"] { color: #c42b1c; }
@media (hover: hover) { .app-button:hover { filter: brightness(1.06); transform: var(--os-motion-lift-hover, none); } }
.app-button:active { filter: brightness(.94); transform: none; }
.app-button:focus-visible, .app-field input:focus-visible, .app-field select:focus-visible, .app-field textarea:focus-visible { outline: none; box-shadow: var(--app-focus-ring); }
.app-button[aria-busy="true"] { opacity: .6; cursor: progress; }
.app-button:disabled { opacity: .45; cursor: not-allowed; }
.app-field { display: flex; flex-direction: column; gap: 4px; font-size: var(--app-text-sm); color: var(--os-text-secondary, GrayText); }
/* A field is a column: a flex size an app gives its input (".grow", flex: 1 1 12rem, meant for a
   row) would make it 12rem tall there (2026-12-09: Habit Tracker's name box). Inputs keep their height. */
.app-field > input, .app-field > select { flex: none; }
.app-field input, .app-field select, .app-field textarea { font: inherit; font-size: var(--app-text-base); min-block-size: 32px; padding: 6px 10px; border-radius: var(--os-radius-sm, 4px);
  border: var(--os-border-width, 1px) solid var(--os-border-color, GrayText); background: var(--os-surface-0, Canvas); color: var(--os-text-primary, CanvasText); }
.app-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.app-list > li { display: flex; align-items: center; gap: var(--app-space-2); padding: 8px 10px; border-radius: var(--os-radius-sm, 4px); }
@media (hover: hover) { .app-list > li:hover { background: var(--app-hover-bg); } }
.app-empty { padding: var(--app-space-6); text-align: center; color: var(--os-text-secondary, GrayText); }
.app-progress { block-size: 10px; border-radius: var(--os-radius-pill, 999px); background: var(--os-surface-2, Canvas); overflow: hidden; }
.app-progress > span { display: block; block-size: 100%; background: var(--os-accent-default, Highlight); transition: inline-size var(--os-motion-duration-base, 0ms) var(--os-motion-easing-standard, ease); }
.app-stat { font-size: var(--app-text-xl); font-weight: 600; font-variant-numeric: tabular-nums; }
.app-button[data-variant="chip"] { min-block-size: 36px; padding-inline: var(--app-space-4); border-radius: var(--os-radius-pill, 999px); font-weight: 600;
  background: color-mix(in srgb, var(--os-accent-default, Highlight) 12%, var(--os-surface-1, Canvas)); border-color: color-mix(in srgb, var(--os-accent-default, Highlight) 35%, transparent); }
.app-button[data-variant="quiet"] { background: transparent; border-color: transparent; color: var(--os-text-secondary, GrayText); }
@media (hover: hover) { .app-button[data-variant="quiet"]:hover { background: var(--app-hover-bg); color: var(--os-text-primary, CanvasText); } }
.app-button[data-variant="icon"] { inline-size: 32px; padding: 0; justify-content: center; background: transparent; border-color: transparent; color: var(--os-text-secondary, GrayText); }
@media (hover: hover) { .app-button[data-variant="icon"]:hover { background: var(--app-hover-bg); color: #c42b1c; } }
.app-chips { display: flex; flex-wrap: wrap; gap: var(--app-space-2); }
/* The hero: the one thing the app is for, big, with its primary actions beside it. */
.app-hero { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: var(--app-space-6); padding: var(--app-space-6);
  border-radius: var(--os-radius-xl, 16px); border: var(--os-border-width, 1px) solid color-mix(in srgb, var(--os-accent-default, Highlight) 22%, var(--os-border-color, GrayText));
  background: linear-gradient(135deg, color-mix(in srgb, var(--os-accent-default, Highlight) 14%, var(--os-surface-1, Canvas)), var(--os-surface-1, Canvas) 70%); box-shadow: var(--os-shadow-sm, none); }
.app-hero-body { display: flex; flex-direction: column; gap: var(--app-space-3); min-inline-size: 0; }
.oas-root[data-os-size="phone"] .app-hero { grid-template-columns: minmax(0, 1fr); justify-items: center; text-align: center; padding: var(--app-space-4); }
.oas-root[data-os-size="phone"] .app-hero .app-chips { justify-content: center; }
.app-ring { --app-ring-size: 168px; position: relative; inline-size: var(--app-ring-size); block-size: var(--app-ring-size); flex: none; }
.app-ring svg { inline-size: 100%; block-size: 100%; transform: rotate(-90deg); }
.app-ring circle { fill: none; stroke-width: 10; }
.app-ring-track { stroke: color-mix(in srgb, var(--os-text-primary, CanvasText) 10%, transparent); }
.app-ring-fill { stroke: var(--os-accent-default, Highlight); stroke-linecap: round; transition: stroke-dasharray var(--os-motion-duration-slow, 0ms) var(--os-motion-easing-standard, ease); }
.app-ring[data-done] .app-ring-value { color: var(--os-accent-default, Highlight); }
.app-ring-center { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; gap: 2px; }
.app-ring-value { font-size: var(--app-text-xl); font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.1; }
.app-ring-caption { font-size: var(--app-text-xs); color: var(--os-text-secondary, GrayText); }
.app-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: var(--app-space-3); }
.app-stat-block { display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; }
.app-stat-label { font-size: var(--app-text-xs); color: var(--os-text-secondary, GrayText); text-transform: uppercase; letter-spacing: .04em; }
.app-unit { font-size: var(--app-text-sm); font-weight: 500; color: var(--os-text-secondary, GrayText); margin-inline-start: 2px; }
.app-section-title { margin: 0; font-size: var(--app-text-sm); font-weight: 600; color: var(--os-text-secondary, GrayText); }
.app-entries > li { padding: var(--app-space-2) var(--app-space-3); }
.app-entry-icon { inline-size: 32px; block-size: 32px; flex: none; display: grid; place-items: center; border-radius: var(--os-radius-pill, 999px);
  background: color-mix(in srgb, var(--os-accent-default, Highlight) 14%, transparent); color: var(--os-accent-default, Highlight); }
.app-entry-main { flex: 1 1 auto; min-inline-size: 0; display: flex; flex-direction: column; overflow-wrap: anywhere; }
.app-entry-primary { font-weight: 600; }
.app-entry-secondary { font-size: var(--app-text-sm); color: var(--os-text-secondary, GrayText); }
.app-entry-time { font-size: var(--app-text-sm); color: var(--os-text-secondary, GrayText); font-variant-numeric: tabular-nums; }
.app-entries > li .app-button[data-variant="icon"] { opacity: 0; }
.app-entries > li:hover .app-button[data-variant="icon"], .app-entries > li:focus-within .app-button[data-variant="icon"] { opacity: 1; }
@media (hover: none) { .app-entries > li .app-button[data-variant="icon"] { opacity: 1; } }
.app-empty-state { display: flex; flex-direction: column; align-items: center; gap: var(--app-space-2); padding: var(--app-space-6); text-align: center;
  border-radius: var(--os-radius-lg, 12px); border: var(--os-border-width, 1px) dashed var(--os-border-color, GrayText); color: var(--os-text-secondary, GrayText); }
.app-empty-art { inline-size: 48px; block-size: 48px; display: grid; place-items: center; border-radius: var(--os-radius-pill, 999px);
  background: color-mix(in srgb, var(--os-accent-default, Highlight) 12%, transparent); color: var(--os-accent-default, Highlight); }
.app-empty-art .app-icon { inline-size: 24px; block-size: 24px; }
.app-empty-state h2 { margin: 0; font-size: var(--app-text-lg); color: var(--os-text-primary, CanvasText); }
.app-empty-state p { margin: 0; max-inline-size: 32rem; }
.app-visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
`;

const storage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

/**
 * The app window. Subclasses override renderWorkspace(tab) and, as needed, load(), createTab(),
 * menuItems(), beforeClose(), showScene(id) and commandInput(commandId, element).
 */
export class AppShell extends (globalThis.HTMLElement || class {}) {
  /** true: the tab strip (documents, places or lists the person opens side by side). */
  static tabs = false;
  /** App styles, added after the shell's own. Use var(--os-...) tokens only. */
  static styles = "";
  /** Remember open tabs between launches (tabbed apps). */
  static rememberTabs = true;

  #root = null;
  #capabilities = new Map();
  #states = new Map();
  #messages = createTranslator();
  #closeQuestion = null;
  #unsavedLabel = null;
  #unsavedReported = null;
  #unsavedTimer = null;
  #unsavedSending = Promise.resolve();
  #windowId = crypto.randomUUID().slice(0, 18);
  #language = "en";
  #tabs = null;
  #cleanups = [];
  #toastTimer = null;
  #rendering = null;
  #logEntries = [];
  #dataRefresh = null;
  #dataPending = false;
  #dataDeferred = false;

  constructor() {
    super();
    this.log = createLog(this.constructor.name, this.#logEntries);
    // The OS's connectivity signal sets it (appmage.on("network")); until then "unknown", not offline.
    this.online = true;
    this.size = "desktop";
  }

  get appName() { return document.title || this.constructor.name; }
  get language() { return this.#language; }
  get tabsEnabled() { return this.constructor.tabs === true; }
  get tabs() { return this.#tabs; }
  get currentTab() { return this.#tabs?.current || null; }
  get root() { return this.#root; }
  /** true when the OS draws the trusted frame (with the window buttons) around this window. */
  get inTrustedFrame() { return hasTrustedFrame(); }

  // ── lifecycle ──

  async connectedCallback() {
    if (this.#root) return;
    const shadow = this.shadowRoot || this.attachShadow({ mode: "open" });
    // html-ok: the app's own style sheet
    shadow.innerHTML = `<style>${SHELL_STYLES}\n${this.constructor.styles || ""}</style>`;
    this.registerCapabilities();
    await this.#loadMessages(appmage.language);
    this.#tabs = this.#restoreTabs();
    this.#root = this.#buildChrome();
    shadow.append(this.#root);
    this.#watch();
    try { await this.load(); } catch (error) { this.log.error("load failed", error); this.toast(this.t("Couldn't load: {reason}", { reason: error.message }), { tone: "error" }); }
    await this.render();
    const scene = new URLSearchParams(location.search).get("scene");
    if (scene) await this.showScene(scene).catch((error) => this.log.warn("scene failed", error));
    this.#root.dataset.ready = "true";
    this.dispatchEvent(new CustomEvent("app-ready"));
  }

  disconnectedCallback() {
    this.#tellSession(null);
    for (const cleanup of this.#cleanups.splice(0)) { try { cleanup(); } catch {} }
    for (const [, cap] of this.#capabilities) cap.wrapper[BOUND] = null;
  }

  /** Load data before (and after each human command) rendering. */
  async load() {}
  /** The view for one tab (the only tab of a single-view app): a Node or html`...`. */
  renderWorkspace() { return html`<p class="app-empty">${this.t("Nothing here yet.")}</p>`; }
  /** A new tab's title and state (tabbed apps). */
  createTab() { return { title: this.t("New tab"), state: {} }; }
  /** Extra menu groups: [{ items: [{ labelKey, commandId, input, hint }] }]. */
  menuItems() { return []; }
  /** What would be lost if the window closed now: [{ id, title }]. With this and saveUnsavedWork()
   *  the shell asks Save / Don't Save / Cancel before every close, however it was asked for. */
  unsavedWork() { return []; }
  /** Stores one entry of unsavedWork(); return true only when it is really stored. */
  async saveUnsavedWork() { return false; }
  /** Call when unsavedWork() may answer differently. The window and the session hear of it: a log
   *  out, restart, shutdown or update names the unsaved work to the person first. */
  unsavedWorkChanged() {
    const items = this.#unsaved();
    window.AppMageWindow?.control?.("set-unsaved", { unsaved: items.length > 0 });
    this.#tellSession(items.length ? items.map((item) => String(item.title || "").trim()).filter(Boolean).join(", ").slice(0, 160) || this.appName : null);
  }

  #tellSession(label) {
    if (label === this.#unsavedLabel) return;
    this.#unsavedLabel = label;
    clearInterval(this.#unsavedTimer);
    // The session holds it as a lease: a window that crashed must not be named for ever.
    if (label) this.#unsavedTimer = setInterval(() => this.#reportUnsaved(), UNSAVED_RENEW_MS);
    this.#reportUnsaved();
  }

  /** In order, and always the newest state: a late "unsaved" never overtakes "saved". */
  #reportUnsaved() {
    this.#unsavedSending = this.#unsavedSending.then(async () => {
      const label = this.#unsavedLabel;
      if (label === null && this.#unsavedReported === null) return;
      try {
        await appmage.rpc("SessionEndRpc.appUnsaved", { appId: await appmage.appId(), windowId: this.#windowId, ...(label ? { label } : {}) }, { keepalive: true });
        this.#unsavedReported = label;
      } catch (error) { this.log.warn("the session was not told about unsaved work", error); }
    });
  }
  /** Last thing before the window closes. Return false to keep it open. */
  async beforeClose() {}
  /** Show a named scene for the store's screenshots (app.json "screenshots"). */
  async showScene() {}
  /** Input for a data-command element with no data-input/form: override per command. */
  commandInput() { return undefined; }

  async refresh() {
    try { await this.load(); } catch (error) { this.log.error("load failed", error); }
    await this.render();
  }

  /** The app's data changed elsewhere (the Assistant ran a backend command, another window did):
   *  reload and redraw. Override to do less (or more). */
  async onDataChanged() { await this.refresh(); }

  /** Coalesced; held while the person is typing in the view, then applied when they leave the field. */
  #dataChanged() {
    if (this.#dataRefresh) { this.#dataPending = true; return; }
    const active = this.shadowRoot?.activeElement;
    const typing = active && this.#root?.querySelector(".oas-workspace")?.contains(active)
      && (active.isContentEditable || (/^(INPUT|TEXTAREA)$/u.test(active.tagName) && !/^(checkbox|radio|button|submit|reset|range|color)$/u.test(active.type || "") && active.value !== ""));
    if (typing) {
      if (!this.#dataDeferred) {
        this.#dataDeferred = true;
        active.addEventListener("blur", () => { this.#dataDeferred = false; this.#dataChanged(); }, { once: true });
      }
      return;
    }
    this.#dataRefresh = (async () => {
      try { await this.onDataChanged(); } catch (error) { this.log.warn("refresh after a data change failed", error); }
    })().finally(() => {
      this.#dataRefresh = null;
      if (this.#dataPending) { this.#dataPending = false; this.#dataChanged(); }
    });
  }

  async render() {
    if (!this.#root) return;
    this.#rendering = (async () => {
      this.#renderTabs();
      const workspace = this.#root.querySelector(".oas-workspace");
      const view = await this.renderWorkspace(this.currentTab);
      if (view instanceof SafeHtml || typeof view === "string") workspace.innerHTML = view instanceof SafeHtml ? view.text : escapeHtml(view);
      else if (view && typeof view === "object" && "nodeType" in view) workspace.replaceChildren(view);
      if (this.currentTab) workspace.setAttribute("aria-labelledby", this.currentTab.id);
    })();
    return this.#rendering;
  }

  // ── i18n ──

  t(key, vars) { return this.#messages(key, vars); }
  formatNumber(value, options) { return new Intl.NumberFormat(this.#language, options).format(value); }
  formatDate(value, options = { dateStyle: "medium" }) { return new Intl.DateTimeFormat(this.#language, options).format(new Date(value)); }
  formatTime(value, options = { timeStyle: "short" }) { return new Intl.DateTimeFormat(this.#language, options).format(new Date(value)); }
  html(strings, ...values) { return html(strings, ...values); }

  async #loadMessages(language) {
    this.#language = language || "en";
    for (const lang of languageChain(this.#language)) {
      const catalog = await fetch(`/assets/locales/${lang}.json`, { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (catalog && typeof catalog === "object") { this.#messages = createTranslator(catalog); break; }
    }
    document.documentElement.lang = this.#language;
    if (this.#root) this.#root.dir = isRtl(this.#language) ? "rtl" : "ltr";
  }

  // ── commands and state ──

  /** Finds this window's command(...)/state(...) fields and registers them (connectedCallback does this). */
  registerCapabilities() {
    if (this.#cleanups.length) return;
    for (const key of Object.keys(this)) {
      const cap = capabilityOf(this[key]);
      if (!cap) continue;
      const id = cap.metadata.id;
      const map = cap.kind === "command" ? this.#capabilities : this.#states;
      if (map.has(id)) throw new Error(`Two ${cap.kind}s with the id "${id}".`);
      this[key][BOUND] = this;
      map.set(id, { ...cap, wrapper: this[key] });
      if (cap.kind === "command") this.#cleanups.push(appmage.commands.register(id, (input) => this.runCommand(id, input, { source: "agent" })));
      else this.#cleanups.push(appmage.states.register(id, (query) => cap.read.call(this, query)));
    }
    this.#cleanups.push(appmage.states.register("shell.view", () => this.viewSummary()));
    // What the window shows stays current when its data changes elsewhere (the Assistant ran a
    // backend command): the same load() and render() as after a person's own command.
    this.#cleanups.push(appmage.on("data-changed", () => this.#dataChanged()));
  }

  /** What the shell shows, for the Assistant: tabs, size, language, recent problems. */
  viewSummary() {
    return { app: this.appName, tabs: this.tabsEnabled ? this.#tabs.tabs.map((t) => ({ id: t.id, title: t.title, active: t.id === this.#tabs.active })) : undefined,
      size: this.size, language: this.#language, online: this.online,
      problems: this.#logEntries.filter((e) => e.level === "warn" || e.level === "error").slice(-5).map((e) => e.message) };
  }

  /** Every front-end command this window registered: { id, description, risk, humanOnly }. */
  commandList() {
    return [...this.#capabilities.values()].map(({ metadata: m }) => ({ id: m.id, description: m.description, risk: m.risk, ...(m.humanOnly ? { humanOnly: true } : {}) }));
  }

  /**
   * One executor for every caller: a person's click ("human"), the app's own code ("app") and
   * the Assistant ("agent"). Validates input, refuses human-only commands to the Assistant,
   * runs, then verifies when the command says how. A command id this window doesn't register is
   * the app's backend command (app.json handler "backend").
   */
  async runCommand(id, input, { source = "app" } = {}) {
    const cap = this.#capabilities.get(id);
    if (!cap) {
      if (source === "agent") throw Object.assign(new Error(`No command "${id}" in this window.`), { code: "TARGET_NOT_FOUND" });
      return appmage.backend.call(id, input ?? {});
    }
    const m = cap.metadata;
    if (m.humanOnly && source === "agent") throw Object.assign(new Error(`"${id}" is the person's own decision; the Assistant can't press it.`), { code: "HUMAN_ONLY" });
    if (typeof m.enabled === "function" && !m.enabled.call(this)) throw Object.assign(new Error(`"${id}" isn't available right now.`), { code: "TARGET_NOT_READY" });
    const problem = validateInput(m.inputSchema, input);
    if (problem) throw Object.assign(new Error(problem), { code: "INVALID_COMMAND_INPUT" });
    const result = await cap.execute.call(this, input);
    if (typeof m.verify === "function") {
      const verdict = await m.verify.call(this, input, result);
      const passed = typeof verdict === "object" ? verdict?.passed === true : verdict === true;
      if (!passed) throw Object.assign(new Error(`"${id}" ran but its result could not be confirmed.`), { code: "VERIFICATION_FAILED", result });
      return { ok: true, verified: true, ...(verdict?.pending === true ? { pending: true } : {}), result };
    }
    return { ok: true, verified: false, result };
  }

  /** A button bound to a command (front-end or backend), labelled through t(). */
  button({ labelKey, label, commandId, input, inputFrom, variant, iconName, confirmKey, humanOnly, type = "button", ariaLabelKey } = {}) {
    const text = label ?? this.t(labelKey || "");
    return html`<button type="${type}" class="app-button"${variant ? html` data-variant="${variant}"` : ""}${commandId ? html` data-command="${commandId}"` : ""}${input !== undefined ? html` data-input="${JSON.stringify(input)}"` : ""}${inputFrom ? html` data-input-from="${inputFrom}"` : ""}${confirmKey ? html` data-confirm-key="${confirmKey}"` : ""}${humanOnly ? html` data-human-only` : ""}${ariaLabelKey ? html` aria-label="${this.t(ariaLabelKey)}"` : ""}>${iconName ? icon(iconName) : ""}${text}</button>`;
  }

  // ── the UI kit's pieces (labels through t(), numbers in the person's locale) ──

  /** A goal or proportion as a ring: the hero of a tracker. value/max; valueText and caption under it. */
  progressRing({ value = 0, max = 100, labelKey, label, valueText, caption, size } = {}) {
    const pct = max > 0 ? Math.max(0, Math.min(100, (Number(value) / Number(max)) * 100)) : 0;
    const name = label ?? this.t(labelKey || "");
    return html`<div class="app-ring" role="progressbar" aria-label="${name}" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${Math.min(Number(value) || 0, max)}"${pct >= 100 ? html` data-done` : ""}${size ? html` style="--app-ring-size: ${Number(size)}px"` : ""}>
      <svg viewBox="0 0 120 120" aria-hidden="true" focusable="false"><circle class="app-ring-track" cx="60" cy="60" r="52"/><circle class="app-ring-fill" cx="60" cy="60" r="52" pathLength="100" stroke-dasharray="${pct.toFixed(2)} 100"/></svg>
      <div class="app-ring-center"><span class="app-ring-value">${valueText ?? `${this.formatNumber(Math.round(pct))}%`}</span>${caption ? html`<span class="app-ring-caption">${caption}</span>` : ""}</div>
    </div>`;
  }

  /** A thin progress bar with an accessible name. */
  progressBar({ value = 0, max = 100, labelKey, label } = {}) {
    const pct = max > 0 ? Math.max(0, Math.min(100, (Number(value) / Number(max)) * 100)) : 0;
    return html`<div class="app-progress" role="progressbar" aria-label="${label ?? this.t(labelKey || "")}" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${Math.min(Number(value) || 0, max)}"><span style="inline-size: ${pct.toFixed(2)}%"></span></div>`;
  }

  /** A number with its label and unit, e.g. stat({ labelKey: "Remaining", value: 750, unitKey: "ml" }). */
  stat({ labelKey, label, value, unitKey, unit, format } = {}) {
    const shown = typeof value === "number" ? this.formatNumber(value, format) : value ?? "";
    const u = unit ?? (unitKey ? this.t(unitKey) : "");
    return html`<div class="app-stat-block"><span class="app-stat-label">${label ?? this.t(labelKey || "")}</span><span class="app-stat">${shown}${u ? html`<span class="app-unit">${u}</span>` : ""}</span></div>`;
  }

  /** Quick actions as chips: [{ label|labelKey, commandId, input, iconName }]. One tap runs the command. */
  quickActions(actions = [], { labelKey = "Quick actions" } = {}) {
    return html`<div class="app-chips" role="group" aria-label="${this.t(labelKey)}">${actions.map((a) => this.button({ ...a, variant: a.variant || "chip" }))}</div>`;
  }

  /**
   * A list of entries: [{ primary, secondary?, at?, iconName?, actions? }]. `at` is shown as a time
   * (or date and time when not today); `actions` is html (e.g. a delete button).
   */
  entryList(entries = [], { labelKey } = {}) {
    const today = new Date().toDateString();
    const when = (at) => (new Date(at).toDateString() === today ? this.formatTime(at) : this.formatDate(at, { dateStyle: "medium", timeStyle: "short" }));
    return html`<ul class="app-list app-entries"${labelKey ? html` aria-label="${this.t(labelKey)}"` : ""}>${entries.map((e) => html`<li>
      ${e.iconName ? html`<span class="app-entry-icon">${icon(e.iconName)}</span>` : ""}
      <span class="app-entry-main"><span class="app-entry-primary">${e.primary ?? ""}</span>${e.secondary ? html`<span class="app-entry-secondary">${e.secondary}</span>` : ""}</span>
      ${e.at ? html`<time class="app-entry-time" datetime="${new Date(e.at).toISOString()}">${when(e.at)}</time>` : ""}${e.actions ?? ""}</li>`)}</ul>`;
  }

  /** A delete (or other) icon button for a list entry, bound to a command, with a confirmation. */
  iconButton({ iconName = "trash", labelKey, commandId, input, confirmKey } = {}) {
    return html`<button type="button" class="app-button" data-variant="icon" aria-label="${this.t(labelKey || "")}" title="${this.t(labelKey || "")}"${commandId ? html` data-command="${commandId}"` : ""}${input !== undefined ? html` data-input="${JSON.stringify(input)}"` : ""}${confirmKey ? html` data-confirm-key="${confirmKey}"` : ""}>${icon(iconName)}</button>`;
  }

  /** What an empty view says: an icon, a title, one helpful sentence and, ideally, the first action. */
  emptyState({ iconName = "sparkle", titleKey, title, messageKey, message, action, vars } = {}) {
    return html`<div class="app-empty-state"><div class="app-empty-art">${icon(iconName)}</div><h2>${title ?? this.t(titleKey || "", vars)}</h2>${(message ?? messageKey) ? html`<p>${message ?? this.t(messageKey, vars)}</p>` : ""}${action ?? ""}</div>`;
  }

  async #invokeFrom(element, raw) {
    const id = element.dataset.command;
    let input = raw;
    if (input === undefined && element.dataset.input !== undefined) { try { input = JSON.parse(element.dataset.input); } catch { input = element.dataset.input; } }
    if (input === undefined && element.dataset.inputFrom) {
      const field = this.#root.querySelector(element.dataset.inputFrom);
      input = field ? { [field.name || "value"]: field.value } : undefined;
    }
    if (input === undefined) input = this.commandInput(id, element);
    const schema = this.#capabilities.get(id)?.metadata.inputSchema;
    input = coerceInput(schema, input);
    if (element.dataset.confirmKey && !(await this.ask({ titleKey: element.dataset.confirmKey, confirmKey: "Continue", danger: true }))) return;
    const busy = element.matches("form") ? element.querySelector("[type=submit]") : element;
    busy?.setAttribute("aria-busy", "true");
    try {
      await this.runCommand(id, input, { source: "human" });
      if (element.matches("form")) element.reset();
      await this.refresh();
    } catch (error) {
      this.log.warn(`${id} failed`, error);
      this.toast(error.message, { tone: "error" });
    } finally {
      busy?.removeAttribute("aria-busy");
    }
  }

  // ── dialogs, toasts, remembered state ──

  /** An in-window confirmation (never window.confirm). Resolves true on confirm. */
  ask({ titleKey, title, messageKey, message, confirmKey = "OK", cancelKey = "Cancel", danger = false, vars } = {}) {
    return this.#dialog({ title: title ?? this.t(titleKey || "", vars), message: message ?? (messageKey ? this.t(messageKey, vars) : ""), confirm: this.t(confirmKey), cancel: this.t(cancelKey), danger });
  }

  /** An in-window text question (never window.prompt). Resolves the text, or null on cancel. */
  askText({ titleKey, title, labelKey, value = "", type = "text", confirmKey = "OK", cancelKey = "Cancel" } = {}) {
    return this.#dialog({ title: title ?? this.t(titleKey || ""), field: { label: this.t(labelKey || titleKey || ""), value, type }, confirm: this.t(confirmKey), cancel: this.t(cancelKey) });
  }

  #dialog({ title, message = "", field, confirm, cancel, danger, discard = "" }) {
    return new Promise((resolve) => {
      const backdrop = document.createElement("div");
      backdrop.className = "oas-dialog-backdrop";
      const titleId = `dlg-${Math.random().toString(36).slice(2, 8)}`;
      backdrop.innerHTML = html`<div class="oas-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
        <h2 id="${titleId}">${title}</h2>${message ? html`<p>${message}</p>` : ""}
        ${field ? html`<label class="app-field">${field.label}<input name="value" type="${field.type}" value="${field.value}"></label>` : ""}
        <div class="oas-dialog-actions"><button type="button" class="app-button" data-act="cancel">${cancel}</button>
        ${discard ? html`<button type="button" class="app-button" data-act="discard" data-variant="danger">${discard}</button>` : ""}
        <button type="button" class="app-button" data-act="ok" data-variant="${danger ? "danger" : "primary"}">${confirm}</button></div></div>`.text;
      const previous = this.shadowRoot.activeElement;
      const done = (ok) => {
        backdrop.remove();
        previous?.focus?.();
        resolve(field ? (ok ? backdrop.querySelector("input").value : null) : ok);
      };
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) done(false); const act = e.target.closest?.("[data-act]")?.dataset.act; if (act) done(act === "discard" ? "discard" : act === "ok"); });
      backdrop.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.preventDefault(); done(false); }
        else if (e.key === "Enter" && field) { e.preventDefault(); done(true); }
        else if (e.key === "Tab") {
          const items = [...backdrop.querySelectorAll("input, button")];
          const index = items.indexOf(this.shadowRoot.activeElement);
          const next = items[(index + (e.shiftKey ? -1 : 1) + items.length) % items.length];
          e.preventDefault(); next.focus();
        }
      });
      this.#root.append(backdrop);
      (backdrop.querySelector("input") || backdrop.querySelector(danger ? "[data-act=cancel]" : "[data-act=ok]")).focus();
    });
  }

  /** A short status line at the bottom of the window (role=status, read by screen readers). */
  toast(message, { tone = "info", ms = 3200 } = {}) {
    const el = this.#root?.querySelector(".oas-toast");
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.dataset.shown = "";
    clearTimeout(this.#toastTimer);
    this.#toastTimer = setTimeout(() => delete el.dataset.shown, ms);
  }

  /** Remember a small value across launches (this app's own origin only). */
  remember(key, value) {
    try { storage()?.setItem(`appmage:${key}`, JSON.stringify(value)); return true; } catch { return false; }
  }

  recall(key, fallback = null) {
    try { const raw = storage()?.getItem(`appmage:${key}`); return raw === null || raw === undefined ? fallback : JSON.parse(raw); } catch { return fallback; }
  }

  // ── tabs ──

  #restoreTabs() {
    const saved = this.tabsEnabled && this.constructor.rememberTabs ? this.recall("shell.tabs") : null;
    const model = new TabModel(saved || {});
    if (!model.tabs.length) model.open(this.tabsEnabled ? this.createTab() : { title: "", state: {} });
    return model;
  }

  #saveTabs() {
    if (this.tabsEnabled && this.constructor.rememberTabs) this.remember("shell.tabs", this.#tabs.toJSON());
  }

  async newTab(init) {
    this.#tabs.open(init || this.createTab());
    this.#saveTabs();
    await this.render();
    this.#root.querySelector(`#${this.#tabs.active}`)?.focus();
  }

  async closeTab(id = this.#tabs.active) {
    this.#tabs.close(id);
    if (!this.#tabs.tabs.length) this.#tabs.open(this.createTab());
    this.#saveTabs();
    await this.render();
  }

  async selectTab(id) {
    if (this.#tabs.select(id)) { this.#saveTabs(); await this.render(); }
  }

  /** Rename a tab (its state is the app's own). */
  setTabTitle(id, title) {
    const tab = this.#tabs.tabs.find((t) => t.id === id);
    if (!tab) return;
    tab.title = String(title);
    this.#saveTabs();
    this.#renderTabs();
  }

  saveTabState() { this.#saveTabs(); }

  #renderTabs() {
    if (!this.tabsEnabled) return;
    const list = this.#root.querySelector(".oas-tabs-list");
    list.innerHTML = this.#tabs.tabs.map((tab) => html`<div class="oas-tab-row"><button class="oas-tab" role="tab" id="${tab.id}" aria-selected="${tab.id === this.#tabs.active}" tabindex="${tab.id === this.#tabs.active ? 0 : -1}" data-tab="${tab.id}"><span class="oas-tab-title">${tab.title || this.t("Untitled")}</span></button><button class="oas-tab-close" data-close-tab="${tab.id}" aria-label="${this.t("Close {title}", { title: tab.title || this.t("Untitled") })}" tabindex="-1">${icon("close")}</button></div>`.text).join("");
  }

  // ── chrome ──

  #buildChrome() {
    const root = document.createElement("div");
    root.className = "oas-root";
    root.dataset.tabsEnabled = String(this.tabsEnabled);
    root.dataset.frame = this.inTrustedFrame ? "trusted" : "own";
    root.dir = isRtl(this.#language) ? "rtl" : "ltr";
    root.innerHTML = html`<header class="oas-chrome">
        <div class="oas-menu-wrap"><button type="button" class="oas-chrome-button oas-menu-button" aria-haspopup="menu" aria-expanded="false" aria-label="${this.t("Menu")}" title="${this.t("Menu")}">${icon("menu")}</button><div class="oas-menu" role="menu" hidden></div></div>
        <div class="oas-tabs-host"><div class="oas-tabs-list" role="tablist" aria-label="${this.t("Tabs")}"></div><button type="button" class="oas-chrome-button oas-add-tab" aria-label="${this.t("New tab")}" title="${this.t("New tab")}">${icon("plus")}</button><div class="oas-tabs-drag-tail"></div></div>
        <div class="oas-drag-surface"><span class="oas-title">${this.appName}</span></div>
        <div class="oas-actions-host"></div>
        ${this.inTrustedFrame ? "" : html`<div class="oas-window-controls" role="group" aria-label="${this.t("Window controls")}">
          <button type="button" class="otc-button" data-action="minimize" tabindex="-1" aria-label="${this.t("Minimize")}" title="${this.t("Minimize")}">${icon("minimize")}</button>
          <button type="button" class="otc-button" data-action="toggle-maximize" tabindex="-1" aria-label="${this.t("Maximize")}" title="${this.t("Maximize")}">${icon("maximize")}</button>
          <button type="button" class="otc-button" data-action="close" tabindex="-1" aria-label="${this.t("Close")}" title="${this.t("Close")}">${icon("close")}</button>
        </div>`}</header>
      <div class="oas-offline" role="status" hidden>${this.t("You're offline. Changes are kept on this computer.")}</div>
      <main class="oas-body"><div class="oas-workspace" role="${this.tabsEnabled ? "tabpanel" : "region"}" aria-label="${this.appName}"></div></main>
      <div class="oas-toast" role="status" aria-live="polite"></div>`.text;
    root.querySelector(".oas-offline").hidden = this.online;
    for (const button of root.querySelectorAll(".otc-button")) {
      button.addEventListener("mousedown", (e) => e.preventDefault()); // window buttons never take focus
      button.addEventListener("click", () => this.windowControl(button.dataset.action));
    }
    root.querySelector(".oas-menu-button").addEventListener("click", () => this.toggleMenu());
    root.querySelector(".oas-add-tab").addEventListener("click", () => this.newTab());
    root.querySelector(".oas-tabs-list").addEventListener("click", (e) => {
      const close = e.target.closest("[data-close-tab]");
      if (close) { e.stopPropagation(); this.closeTab(close.dataset.closeTab); return; }
      const tab = e.target.closest("[data-tab]");
      if (tab) this.selectTab(tab.dataset.tab);
    });
    root.querySelector(".oas-tabs-list").addEventListener("auxclick", (e) => { const tab = e.target.closest("[data-tab]"); if (tab && e.button === 1) this.closeTab(tab.dataset.tab); });
    const workspace = root.querySelector(".oas-workspace");
    workspace.addEventListener("click", (e) => {
      const el = e.target.closest?.("[data-command]");
      if (!el || el.matches("form")) return;
      e.preventDefault();
      this.#invokeFrom(el);
    });
    workspace.addEventListener("submit", (e) => {
      const form = e.target.closest?.("form[data-command]");
      if (!form) return;
      e.preventDefault();
      this.#invokeFrom(form, formValues(form));
    });
    return root;
  }

  /** minimize | toggle-maximize | close, through the window's own bridge (no privileged API). */
  async windowControl(action) {
    if (action !== "close") return window.AppMageWindow?.control?.(action);
    if (!(await this.confirmClose())) return undefined;
    return window.AppMageWindow?.control?.("close", { confirmed: true });
  }

  #unsaved() {
    try { return this.unsavedWork() || []; }
    catch (error) { this.log.error("unsavedWork failed; the window stays open", error); return [{ id: "unknown", title: this.appName }]; }
  }

  /** May the window close? The shell's window buttons and the OS (Alt+F4, the dock, the Assistant)
   *  all ask this; one question at a time, and only "Don't Save" gives work up. */
  confirmClose() {
    this.#closeQuestion ||= this.#confirmClose()
      .catch((error) => { this.log.error("the close question failed; the window stays open", error); return false; })
      .finally(() => { this.#closeQuestion = null; });
    return this.#closeQuestion;
  }

  async #confirmClose() {
    const items = this.#unsaved();
    if (items.length) {
      window.AppMageWindow?.control?.("close-question-open");
      const words = UNSAVED_WORDS[String(this.#language).split("-")[0]] || UNSAVED_WORDS.en;
      const say = (text, vars) => createTranslator()(text, vars);
      const one = items.length === 1;
      const answer = await this.#dialog({ title: words.title, message: one ? say(words.one, { name: items[0].title }) : say(words.many, { count: items.length }),
        confirm: one ? words.save : words.all, discard: words.discard, cancel: words.cancel });
      if (answer !== true && answer !== "discard") return false;
      if (answer === true) {
        for (const item of items) {
          let saved = false;
          try { saved = (await this.saveUnsavedWork(item)) === true; } catch (error) { this.log.error("saving before closing failed", error); }
          if (!saved) { this.toast(say(words.failed, { name: item.title }), { tone: "error" }); return false; }
        }
        if (this.#unsaved().length) return false; // changed again while it was being saved
      }
    }
    if ((await this.beforeClose()) === false) return false;
    if (items.length) {
      // The person let it go or it is saved: the session must not name it once the window is gone.
      this.#tellSession(null);
      await Promise.race([this.#unsavedSending, new Promise((resolve) => setTimeout(resolve, 500))]);
    }
    return true;
  }

  toggleMenu(open) {
    const menu = this.#root.querySelector(".oas-menu");
    const button = this.#root.querySelector(".oas-menu-button");
    const show = open ?? menu.hidden;
    if (show) {
      const groups = [...this.menuItems(), { items: [
        ...(this.tabsEnabled ? [{ labelKey: "New tab", hint: "Ctrl+T", run: () => this.newTab() }, { labelKey: "Close tab", hint: "Ctrl+W", run: () => this.closeTab() }] : []),
        { labelKey: "About {name}", vars: { name: this.appName }, run: () => this.ask({ title: this.appName, message: this.t("Made with AppMageOS. Its commands work from the Assistant too."), cancelKey: "Close", confirmKey: "OK" }) },
        { labelKey: "Close window", run: () => this.windowControl("close") },
      ] }];
      menu.innerHTML = groups.map((group, g) => html`<div class="oas-menu-group" role="group">${(group.items || []).map((item, i) => html`<button type="button" class="oas-menu-item" role="menuitem" data-item="${g}.${i}"><span>${this.t(item.labelKey || "", item.vars)}</span>${item.hint ? html`<span class="oas-menu-hint">${item.hint}</span>` : ""}</button>`)}</div>`.text).join("");
      menu.onclick = async (e) => {
        const ref = e.target.closest("[data-item]")?.dataset.item;
        if (!ref) return;
        const [g, i] = ref.split(".").map(Number);
        const item = groups[g].items[i];
        this.toggleMenu(false);
        try {
          if (item.run) await item.run();
          else if (item.commandId) { await this.runCommand(item.commandId, item.input, { source: "human" }); await this.refresh(); }
        } catch (error) { this.toast(error.message, { tone: "error" }); }
      };
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      menu.querySelector(".oas-menu-item")?.focus();
    } else {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
    }
  }

  #watch() {
    const on = (topic, fn) => this.#cleanups.push(appmage.on(topic, fn));
    on("network", ({ online }) => { this.online = online; this.#root.querySelector(".oas-offline").hidden = online; this.onNetworkChange(online); });
    on("locale", async ({ language }) => { await this.#loadMessages(language); this.#root.remove(); this.#root = this.#buildChrome(); this.shadowRoot.append(this.#root); await this.render(); });
    on("theme", () => this.#placeControls());
    // The page can also go without a close (a log out, a shutdown): the last chance to save state.
    on("lifecycle", ({ phase }) => { if (phase === "before-close") Promise.resolve().then(() => this.beforeClose()).catch((error) => this.log.error("beforeClose failed", error)); });
    // The OS asks here before it closes the window (close_guard.rs).
    const confirmClose = () => this.confirmClose();
    window.__appmageConfirmClose = confirmClose;
    this.#cleanups.push(() => { if (window.__appmageConfirmClose === confirmClose) delete window.__appmageConfirmClose; });
    this.unsavedWorkChanged();
    const offMax = window.AppMageWindow?.onMaximizeChange?.((maximized) => {
      const button = this.#root?.querySelector("[data-action=toggle-maximize]");
      if (!button) return;
      button.innerHTML = icon(maximized ? "restore" : "maximize").text; // html-ok: one of our own icons
      button.setAttribute("aria-label", this.t(maximized ? "Restore" : "Maximize"));
      button.title = this.t(maximized ? "Restore" : "Maximize");
    });
    if (offMax) this.#cleanups.push(offMax);
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(([entry]) => {
        const next = sizeClass(entry.contentRect.width);
        if (next !== this.size) { this.size = next; this.#root.dataset.osSize = next; this.onSizeChange(next); }
      });
      observer.observe(this);
      this.#cleanups.push(() => observer.disconnect());
    }
    const keys = (e) => this.#onKey(e);
    addEventListener("keydown", keys);
    this.#cleanups.push(() => removeEventListener("keydown", keys));
    this.#placeControls();
  }

  #placeControls() {
    const align = getComputedStyle(document.documentElement).getPropertyValue("--os-window-controls-align").trim();
    if (this.#root) this.#root.dataset.controls = align === "left" || align === "start" ? "start" : "end";
  }

  /** Hooks: the network came or went; the window changed size class. */
  onNetworkChange() {}
  onSizeChange() {}

  #onKey(e) {
    const menu = this.#root.querySelector(".oas-menu");
    if (e.key === "Escape" && !menu.hidden) { e.preventDefault(); this.toggleMenu(false); this.#root.querySelector(".oas-menu-button").focus(); return; }
    if (!menu.hidden && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      const items = [...menu.querySelectorAll(".oas-menu-item")];
      const index = items.indexOf(this.shadowRoot.activeElement);
      items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      e.preventDefault();
      return;
    }
    if (e.key === "F10" || (e.altKey && e.key === "m")) { e.preventDefault(); this.toggleMenu(true); return; }
    if (!this.tabsEnabled || !(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "t") { e.preventDefault(); this.newTab(); }
    else if (key === "w") { e.preventDefault(); this.closeTab(); }
    else if (key === "tab") { e.preventDefault(); this.#tabs.step(e.shiftKey ? -1 : 1); this.#saveTabs(); this.render(); }
    else if (/^[1-9]$/u.test(key)) { const tab = this.#tabs.tabs[Number(key) - 1]; if (tab) { e.preventDefault(); this.selectTab(tab.id); } }
  }
}
