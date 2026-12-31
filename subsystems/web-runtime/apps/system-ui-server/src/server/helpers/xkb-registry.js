// Every keyboard layout this system has, with its variants: the XKB registry xkeyboard-config ships
// (rules/evdev.lst), named in the person's language from xkeyboard-config's own translations
// (xkeyboard-config.mo), else in English. The installer and Settings › Language & Region both list
// it (OSConfigurationRpc.getKeyboardState); nothing keeps a second, hand-written layout list.
import { readFile } from "node:fs/promises";

export const XKB_RULES_LIST = "/usr/share/X11/xkb/rules/evdev.lst";
export const XKB_RULES_XML = "/usr/share/X11/xkb/rules/evdev.xml";
export const LOCALE_DIR = "/usr/share/locale";
export const LAYOUT_CODE = /^[a-z][a-z0-9_-]{0,39}$/u;
export const VARIANT_CODE = /^[A-Za-z0-9_-]{1,40}$/u;

// Offered when the registry cannot be read: never an empty picker.
export const FALLBACK_LAYOUTS = Object.freeze([
  ["us", "English (US)"], ["gb", "English (UK)"], ["in", "Indian"], ["es", "Spanish"], ["fr", "French"],
  ["de", "German"], ["it", "Italian"], ["ara", "Arabic"], ["jp", "Japanese"],
].map(([code, name]) => Object.freeze({ code, name, variants: Object.freeze([]) })));

/** evdev.lst text -> [{ code, name, variants: [{ code, name }] }] in the file's order. */
export function parseRulesList(text) {
  const layouts = new Map();
  const variants = [];
  let section = null;
  for (const raw of String(text || "").split("\n")) {
    const header = raw.match(/^!\s*(\w+)/u);
    if (header) { section = header[1]; continue; }
    const row = raw.match(/^\s+(\S+)\s+(.+?)\s*$/u);
    if (!row) continue;
    // "custom" is a place for a file the person wrote, not a layout this system has.
    if (section === "layout" && LAYOUT_CODE.test(row[1]) && row[1] !== "custom") layouts.set(row[1], { code: row[1], name: row[2], variants: [] });
    else if (section === "variant") {
      const named = row[2].match(/^([a-z][a-z0-9_-]*):\s*(.+)$/u);
      if (named && VARIANT_CODE.test(row[1])) variants.push({ layout: named[1], code: row[1], name: named[2] });
    }
  }
  for (const variant of variants) layouts.get(variant.layout)?.variants.push({ code: variant.code, name: variant.name });
  return [...layouts.values()];
}

/** evdev.xml text -> Map(a layout's or variant's English name -> its short label, "ta"). */
export function parseShortNames(text) {
  const names = new Map();
  const plain = (value) => value.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/&amp;/gu, "&").trim();
  for (const [, short, name] of String(text || "").matchAll(/<shortDescription>([^<]{1,12})<\/shortDescription>\s*<description>([^<]+)<\/description>/gu)) {
    if (!names.has(plain(name))) names.set(plain(name), plain(short));
  }
  return names;
}

/** A gettext .mo file -> Map(msgid -> msgstr). Plural and context entries are skipped. */
export function parseMo(buffer) {
  const out = new Map();
  if (!buffer || buffer.length < 28) return out;
  const magic = buffer.readUInt32LE(0);
  const read = magic === 0x950412de ? (o) => buffer.readUInt32LE(o) : magic === 0xde120495 ? (o) => buffer.readUInt32BE(o) : null;
  if (!read) return out;
  const count = read(8), originals = read(12), translations = read(16);
  if (originals + count * 8 > buffer.length || translations + count * 8 > buffer.length) return out;
  const text = (table, i) => {
    const length = read(table + i * 8), offset = read(table + i * 8 + 4);
    return offset + length <= buffer.length ? buffer.toString("utf8", offset, offset + length) : null;
  };
  for (let i = 0; i < count; i += 1) {
    const id = text(originals, i), value = text(translations, i);
    if (!id || !value || id.includes("\u0000") || id.includes("\u0004")) continue;
    out.set(id, value);
  }
  return out;
}

const compare = (language) => {
  try { return new Intl.Collator(language || "en").compare; } catch { return (a, b) => a.localeCompare(b); }
};

export class XkbRegistry {
  constructor({ rulesList = XKB_RULES_LIST, rulesXml = XKB_RULES_XML, localeDir = LOCALE_DIR, read = readFile } = {}) {
    this.rulesList = rulesList;
    this.rulesXml = rulesXml;
    this.localeDir = localeDir;
    this.read = read;
    this._layouts = null;
    this._short = null;
    this._catalogues = new Map();
  }

  /** The registry's layouts, read once; the fallback list when it cannot be read. */
  async layouts() {
    if (!this._layouts) {
      this._layouts = this.read(this.rulesList, "utf8").then(parseRulesList, () => []).then((list) => (list.length ? list : null));
    }
    return (await this._layouts) || FALLBACK_LAYOUTS;
  }

  /** xkeyboard-config's translations for a language code ("es", "pt_BR"), or an empty map. */
  async catalogue(language) {
    const code = String(language || "").replace(/[.@].*$/u, "");
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/u.test(code) || code === "en") return new Map();
    if (!this._catalogues.has(code)) {
      const candidates = code.includes("_") ? [code, code.split("_")[0]] : [code];
      this._catalogues.set(code, (async () => {
        for (const candidate of candidates) {
          const buffer = await this.read(`${this.localeDir}/${candidate}/LC_MESSAGES/xkeyboard-config.mo`).catch(() => null);
          if (buffer) return parseMo(Buffer.from(buffer));
        }
        return new Map();
      })());
    }
    return this._catalogues.get(code);
  }

  /** Every layout with its variants, named in LANGUAGE where translated, sorted by that name. */
  async list(language = "en") {
    const [layouts, names] = await Promise.all([this.layouts(), this.catalogue(language)]);
    const order = compare(language);
    const name = (english) => names.get(english) || english;
    return layouts
      .map((layout) => ({
        code: layout.code,
        name: name(layout.name),
        variants: layout.variants.map((variant) => ({ code: variant.code, name: name(variant.name) })).sort((a, b) => order(a.name, b.name)),
      }))
      .sort((a, b) => order(a.name, b.name));
  }

  /** The layout a keymap names in English ("Tamil (InScript)"): its name in LANGUAGE, its short label, and
   *  its codes ("" when the registry does not know it). */
  async named(english, language = "en") {
    this._short ||= this.read(this.rulesXml, "utf8").then(parseShortNames, () => new Map());
    const [layouts, names, short] = await Promise.all([this.layouts(), this.catalogue(language), this._short]);
    let codes = { layout: "", variant: "" };
    for (const layout of layouts) {
      const variant = layout.name === english ? { code: "" } : layout.variants.find((entry) => entry.name === english);
      if (variant) { codes = { layout: layout.code, variant: variant.code }; break; }
    }
    return { ...codes, name: names.get(english) || english || codes.layout, short: short.get(english) || (codes.layout || english).slice(0, 2).toLowerCase() };
  }

  /** Whether LAYOUT (and VARIANT, when given) is in the registry. */
  async has(layout, variant = "") {
    const entry = (await this.layouts()).find((item) => item.code === layout);
    return Boolean(entry) && (!variant || entry.variants.some((item) => item.code === variant));
  }
}

export const xkbRegistry = new XkbRegistry();
