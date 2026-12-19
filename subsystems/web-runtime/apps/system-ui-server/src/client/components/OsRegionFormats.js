// Regional formats: how dates, times, numbers, currency, units and paper sizes
// are written, separate from the interface language. An English speaker in India gets 16/12/2026
// and 1,23,456.78 (en_IN), not 12/16/2026 (en_US). Used by the installer's Before you start strip
// ("Formats: India" with Change) and Settings › Language & Region. Apps import it through
// "@appmage/app-sdk/region-formats".
//
// The value is a POSIX locale the system has ("en_IN.UTF-8"). Until the person picks one it
// follows the country of the chosen time zone in the chosen language (en + Asia/Kolkata -> en_IN,
// es + America/Mexico_City -> es_MX). A locale this system lacks is never offered: the closest is
// the language's own locale, and the strip says so. Installed, it becomes LC_TIME, LC_NUMERIC,
// LC_MONETARY, LC_MEASUREMENT and LC_PAPER (appmage-installerd, `locale.formats` in the session);
// web pages format with its BCP 47 tag (formatsTag).
import { TimezonePickerController, installTimezonePickerStyles, normalizeQuery, canonicalZone, COUNTRY_ALIASES, PRIMARY_ZONE, fieldButtonHtml, updateFieldButton } from "./OsTimezonePicker.js";

export const FORMAT_CATEGORIES = Object.freeze(["LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_MEASUREMENT", "LC_PAPER"]);
const LOCALE = /^([a-z]{2,3})_([A-Z]{2})(?:\.(?:UTF-8|utf8|utf-8))?(@[a-z]+)?$/u;
const RESULT_MAX = 40;
// A bare UI language code's own locale (the installer's LANGUAGES list uses the same ones).
const LANGUAGE_REGION = Object.freeze({ en: "US", es: "ES", ar: "EG", ta: "IN", hi: "IN" });

function translate(key, replacements = null, own = null) {
  if (typeof own === "function") return own(key, replacements);
  const manager = globalThis.translationManager || globalThis.desktopApp?.translationManager;
  if (manager?.t) return manager.t(key, replacements);
  if (!replacements) return key;
  return String(key).replace(/\{\{?(\w+)\}?\}/g, (match, name) => (name in replacements ? String(replacements[name]) : match));
}

const escapeHtml = value => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** { language, country, modifier } of "en_IN.UTF-8", or null when it is not a country locale. */
export function parseFormatsLocale(locale) {
  const match = String(locale || "").trim().match(LOCALE);
  return match ? { language: match[1], country: match[2], modifier: match[3] || "" } : null;
}

/** The one spelling stored and written: "en_IN.UTF-8" (glibc finds it for "en_IN" and "en_IN.utf8"). */
export function normalizeFormatsLocale(locale) {
  const parsed = parseFormatsLocale(locale);
  return parsed ? `${parsed.language}_${parsed.country}.UTF-8${parsed.modifier}` : "";
}

/** "en-IN" for "en_IN.UTF-8", for Intl and toLocale*String; undefined when there is none. */
export function formatsTag(locale) {
  const parsed = parseFormatsLocale(locale);
  return parsed ? `${parsed.language}-${parsed.country}` : undefined;
}

/** The country of a zone: its first country in the zone table, else the country it is the main zone of. */
export function countryForZone(zone, rows = null) {
  const name = canonicalZone(zone);
  if (!name || name === "UTC") return "";
  const row = (rows || []).find(item => canonicalZone(item.zone) === name);
  const code = row ? (row.countryCodes || [row.countryCode])[0] : "";
  if (code) return String(code).toUpperCase();
  return Object.entries(PRIMARY_ZONE).find(([, primary]) => primary === name)?.[0] || "";
}

/**
 * The formats for a language and a country: { locale, country, wanted, exact }. The locale is
 * "<language>_<country>" when this system has it; otherwise the language's own locale, with exact
 * false so the screen can say the country's formats are not available. `available` is the system's
 * list (SystemRpc.listFormatLocales); while it is unknown only the language's own locale is trusted.
 */
export function formatsLocaleFor({ language, country, available = null } = {}) {
  const own = parseFormatsLocale(language);
  const code = own?.language || String(language || "en").toLowerCase().split(/[-_.@]/u)[0] || "en";
  const fallback = own ? normalizeFormatsLocale(language) : (LANGUAGE_REGION[code] ? `${code}_${LANGUAGE_REGION[code]}.UTF-8` : "en_US.UTF-8");
  const wanted = String(country || "").toUpperCase();
  const has = name => Boolean(available?.some(item => normalizeFormatsLocale(item) === name));
  if (/^[A-Z]{2}$/u.test(wanted)) {
    const candidate = `${code}_${wanted}.UTF-8`;
    if (candidate === fallback || has(candidate)) return { locale: candidate, country: wanted, wanted, exact: true };
  }
  return { locale: fallback, country: parseFormatsLocale(fallback)?.country || "", wanted, exact: !wanted || parseFormatsLocale(fallback)?.country === wanted };
}

function displayNames(type, locale) {
  try { return new Intl.DisplayNames([locale || "en", "en"], { type }); } catch { /* engine without DisplayNames */ }
  return null;
}

function uiLocale() {
  const lang = globalThis.document?.documentElement?.lang || globalThis.navigator?.language || "en";
  return String(lang).replace("_", "-").split(".")[0] || "en";
}

const nameOf = (namer, code) => { try { return namer?.of(code) || code; } catch { return code; } };

/** "India" for "en_IN.UTF-8", in the UI language. */
export function formatsPlace(locale, ui = uiLocale()) {
  const parsed = parseFormatsLocale(locale);
  return parsed ? nameOf(displayNames("region", ui), parsed.country) : "";
}

/** "16/12/2026 · 1,23,456.78": what the formats look like. */
export function formatsSample(locale, date = new Date()) {
  const tag = formatsTag(locale);
  if (!tag) return "";
  try {
    return `${new Intl.DateTimeFormat(tag, { dateStyle: "short" }).format(date)} · ${new Intl.NumberFormat(tag).format(123456.78)}`;
  } catch { return ""; }
}

/** One choice per locale the system has: { locale, country, language, place, languageName, keys }. */
export function formatOptions(available = [], ui = uiLocale()) {
  const regions = displayNames("region", ui), english = displayNames("region", "en"), languages = displayNames("language", ui);
  const seen = new Set(), out = [];
  for (const item of available || []) {
    const locale = normalizeFormatsLocale(item);
    if (!locale || seen.has(locale) || parseFormatsLocale(locale).modifier) continue;
    seen.add(locale);
    const { language, country } = parseFormatsLocale(locale);
    const place = nameOf(regions, country), languageName = nameOf(languages, language);
    const aliases = Object.entries(COUNTRY_ALIASES).filter(([, code]) => code === country).map(([alias]) => alias);
    out.push({ locale, country, language, place, languageName,
      keys: [place, nameOf(english, country), languageName, country, `${language} ${country}`, ...aliases].map(normalizeQuery) });
  }
  return out.sort((a, b) => a.place.localeCompare(b.place) || a.languageName.localeCompare(b.languageName));
}

/** Matches for what the person typed: a country, a language or a code ("en_IN", "uk"). */
export function searchFormats(options, query, { limit = RESULT_MAX } = {}) {
  const q = normalizeQuery(query);
  if (!q) return [];
  const scored = [];
  for (const option of options || []) {
    let score = 0;
    option.keys.forEach((key, i) => {
      const weight = i < 2 ? 10 : 0; // the country's own name first
      if (key === q) score = Math.max(score, 100 + weight);
      else if (key.startsWith(q)) score = Math.max(score, 80 + weight);
      else if (key.includes(` ${q}`)) score = Math.max(score, 60 + weight);
      else if (q.length >= 3 && key.includes(q)) score = Math.max(score, 40 + weight);
    });
    if (score) scored.push({ option, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.option.place.localeCompare(b.option.place)).slice(0, limit).map(item => item.option);
}

/** Groups shown before anything is typed: the suggestion, the current choice, the rest in this language. */
export function defaultFormatGroups(options, { value = "", suggestion = "", language = "", t = translate } = {}) {
  const byLocale = new Map(options.map(option => [option.locale, option]));
  const used = new Set(), groups = [];
  const take = (label, locales) => {
    const items = locales.map(normalizeFormatsLocale).filter(locale => locale && !used.has(locale) && byLocale.has(locale)).map(locale => byLocale.get(locale));
    items.forEach(item => used.add(item.locale));
    if (items.length) groups.push({ label, items });
  };
  if (suggestion) take(t("Suggested"), [suggestion]);
  if (value) take(t("Selected"), [value]);
  const code = parseFormatsLocale(value)?.language || String(language || "").split(/[-_.]/u)[0];
  take(t("More"), options.filter(option => option.language === code).map(option => option.locale));
  return groups;
}

// ── Picker: the time zone picker's look and keyboard behaviour over the format choices ───────

const pending = new WeakMap();

/**
 * The formats picker's HTML: the same summary + search + list as the time zone picker (classes
 * os-tz-*). Options: idPrefix, name (hidden form field, default "formats"), open, popup, suggested,
 * note (a line under the summary, e.g. the fallback sentence), className, summaryClass, t, and
 * field/labelledBy (the time zone picker's select-like button).
 */
export function renderFormatsPicker(value, options = {}) {
  const { idPrefix = "os-formats", name = "formats", suggested = false, open = false, popup = false, className = "", summaryClass = "", note = "", field = false, labelledBy = "", t: own = null } = options;
  const t = (key, replacements) => translate(key, replacements, own);
  const locale = normalizeFormatsLocale(value) || "en_US.UTF-8";
  const placeholder = t("Type a country or language");
  return `<div class="os-tz os-formats ${popup ? "os-tz--popup" : ""} ${escapeHtml(className)}" data-os-formats-picker data-id-prefix="${escapeHtml(idPrefix)}" data-mode="choose" data-open="${open ? "true" : "false"}" data-value="${escapeHtml(locale)}" data-suggested="${suggested ? "true" : "false"}"${field ? ' data-field="true"' : ""}>
    <input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(locale)}">
    ${field ? `<div class="os-tz-summary os-tz-summary--field">${fieldButtonHtml(idPrefix, labelledBy, summaryClass, formatsField(locale))}</div>` : `<div class="os-tz-summary">
      <p class="os-tz-summary-text ${escapeHtml(summaryClass)}">${formatsSummaryHtml(locale, suggested, t)}</p>
      <button type="button" class="os-tz-change" id="${escapeHtml(idPrefix)}-change" aria-expanded="${open ? "true" : "false"}" aria-label="${escapeHtml(t("Change formats"))}" ${open ? "hidden" : ""}>${escapeHtml(t("Change"))}</button>
    </div>`}
    ${note ? `<p class="os-formats-note">${escapeHtml(note)}</p>` : ""}
    <div class="os-tz-search" ${open ? "" : "hidden"}>
      <div class="os-tz-field"><i class="bi bi-search" aria-hidden="true"></i>
        <input type="text" id="${escapeHtml(idPrefix)}-filter" class="os-tz-input" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="${escapeHtml(idPrefix)}-list" aria-label="${escapeHtml(placeholder)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" spellcheck="false" enterkeyhint="done">
      </div>
      <ul id="${escapeHtml(idPrefix)}-list" class="os-tz-list" role="listbox" aria-label="${escapeHtml(t("Regional formats"))}" hidden></ul>
      <p class="os-tz-empty" hidden>${escapeHtml(t("No matching formats. Try the country name."))}</p>
      <p class="os-tz-status" aria-live="polite"></p>
    </div>
  </div>`;
}

/** The field look's value: the country, a short date ("12/16/26"), and "India · 16/12/26 · 1,23,456.78" in full. */
function formatsField(locale, date = new Date()) {
  const place = formatsPlace(locale), sample = formatsSample(locale, date);
  let day = "";
  try { day = new Intl.DateTimeFormat(formatsTag(locale), { dateStyle: "short" }).format(date); } catch { /* no sample */ }
  return { short: place, detail: day, full: sample ? `${place} · ${sample}` : place };
}

function formatsSummaryHtml(locale, suggested, t) {
  return `<strong class="os-tz-place">${escapeHtml(formatsPlace(locale))}</strong>
    <span class="os-tz-meta">· ${escapeHtml(formatsSample(locale))}</span>
    ${suggested ? `<span class="os-tz-badge" title="${escapeHtml(t("Suggested from your time zone and language. Change it if it is wrong."))}">${escapeHtml(t("Suggested"))}</span>` : ""}`;
}

function formatOptionHtml(option, { id, active, current }) {
  return `<li role="option" id="${escapeHtml(id)}" class="os-tz-option${active ? " is-active" : ""}${current ? " is-current" : ""}" data-zone="${escapeHtml(option.locale)}" aria-selected="${active ? "true" : "false"}">
    <span class="os-tz-option-main"><span class="os-tz-option-city">${escapeHtml(option.place)}</span><span class="os-tz-option-country">${escapeHtml(option.languageName)}</span></span>
    <span class="os-tz-option-side"><span class="os-tz-option-time">${escapeHtml(formatsSample(option.locale))}</span></span>
    ${current ? `<i class="bi bi-check2 os-tz-option-check" aria-hidden="true"></i>` : ""}
  </li>`;
}

/** One formats picker; created by attachFormatsPicker. `data-zone` on an option holds its locale. */
export class FormatsPickerController extends TimezonePickerController {
  constructor(root, { onChange = () => {}, t = null, available = [], suggestion = "", language = "" } = {}) {
    pending.set(root, { available, language });
    super(root, { onChange, t, suggestion });
    clearInterval(this.clock); // no clock in this summary
    this.language = language;
  }

  get formatOptions() {
    if (!this._formatOptions) this._formatOptions = formatOptions(pending.get(this.root)?.available || []);
    return this._formatOptions;
  }

  /** The system's list arrived later (SystemRpc.listFormatLocales). */
  setAvailable(available) {
    pending.set(this.root, { ...(pending.get(this.root) || {}), available });
    this._formatOptions = null;
    this.refresh();
  }

  setSuggestion(locale) {
    this.suggestion = normalizeFormatsLocale(locale);
    if (this.search && !this.search.hidden && !this.input?.value) this.renderList();
  }

  refreshSummary() {
    if (this.root.dataset.field === "true") return updateFieldButton(this.changeButton, formatsField(this.value));
    const text = this.root.querySelector(".os-tz-summary-text");
    if (text) text.innerHTML = formatsSummaryHtml(this.value, this.suggested, (k, r) => this.t(k, r));
  }

  renderList() {
    if (!this.list) return;
    const query = this.input?.value || "";
    let groups;
    if (query.trim()) {
      const matches = searchFormats(this.formatOptions, query);
      groups = matches.length ? [{ label: "", items: matches }] : [];
      if (this.empty) this.empty.hidden = matches.length > 0;
      if (this.status) this.status.textContent = this.t("Places found: {count}", { count: matches.length });
    } else {
      groups = defaultFormatGroups(this.formatOptions, { value: this.value, suggestion: this.suggestion, language: pending.get(this.root)?.language, t: (k, r) => this.t(k, r) });
      if (this.empty) this.empty.hidden = true;
      if (this.status) this.status.textContent = "";
    }
    this.renderGroups(groups, query.trim() ? 0 : -1);
  }

  renderGroups(groups, active) {
    const items = [];
    let html = "";
    groups.forEach((group, g) => {
      if (group.label) html += `<li role="presentation" class="os-tz-group" id="${escapeHtml(this.prefix)}-group-${g}">${escapeHtml(group.label)}</li>`;
      for (const option of group.items) {
        const i = items.length;
        items.push(option.locale);
        html += formatOptionHtml(option, { id: `${this.prefix}-option-${i}`, active: i === active, current: option.locale === this.value });
      }
    });
    this.list.innerHTML = html;
    this.setItems(items, active);
  }

  choose(locale) {
    const value = normalizeFormatsLocale(locale);
    if (!value) return;
    this.value = value;
    this.suggested = false;
    this.root.dataset.value = value;
    this.root.dataset.suggested = "false";
    if (this.hidden) this.hidden.value = value;
    this.root.querySelector(".os-formats-note")?.remove?.();
    this.refreshSummary();
    if (this.status) this.status.textContent = this.t("Formats set to {place}", { place: formatsPlace(value) });
    this.onChange(value);
    if (this.forcedOpen) {
      this.input.value = "";
      this.renderList();
    } else {
      this.close();
    }
  }
}

/** Wire up every formats picker under `root`; returns the controllers. */
export function attachFormatsPicker(root, options = {}) {
  installTimezonePickerStyles();
  const doc = globalThis.document;
  if (doc?.head && !doc.getElementById?.("os-formats-picker-style")) {
    const style = doc.createElement("style");
    style.id = "os-formats-picker-style";
    style.textContent = ".os-formats-note { margin: 0; font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }";
    doc.head.appendChild(style);
  }
  const pickers = root?.matches?.("[data-os-formats-picker]") ? [root] : [...(root?.querySelectorAll?.("[data-os-formats-picker]") || [])];
  return pickers.map(element => new FormatsPickerController(element, options));
}

// ── The session's formats for web pages (panel clock, Files) ────────────────────────────────────

let sessionFormats = "";
const formatListeners = new Set();
let watching = null;

/** The BCP 47 tag pages format dates and numbers with now ("en-IN"); undefined: the language's own. */
export function sessionFormatsTag() { return formatsTag(sessionFormats); }

/** Follow `locale.formats`: read once, then every SETTINGS_CHANGED for "locale". onChange(tag) after each change. */
export function watchSessionFormats({ rpc, socket = null, onChange = null } = {}) {
  if (typeof onChange === "function") formatListeners.add(onChange);
  const apply = (settings) => {
    const next = normalizeFormatsLocale(settings?.formats);
    if (next === sessionFormats) return;
    sessionFormats = next;
    for (const listener of formatListeners) { try { listener(sessionFormatsTag()); } catch { /* a page's own redraw */ } }
  };
  if (!watching) {
    watching = Promise.resolve()
      .then(() => (typeof rpc === "function" ? rpc("OSConfigurationRpc.getSettings", { name: "locale" }) : null))
      .then(apply)
      .catch(() => {});
    socket?.on?.("SETTINGS_CHANGED", (data) => { if (data?.name === "locale" && data.settings) apply(data.settings); });
  }
  return () => { if (onChange) formatListeners.delete(onChange); };
}

/** Test seam. */
export function resetSessionFormats() { sessionFormats = ""; formatListeners.clear(); watching = null; }
