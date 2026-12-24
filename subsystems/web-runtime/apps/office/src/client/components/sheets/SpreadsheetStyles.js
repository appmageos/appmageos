import { attributes, attributeText, element, elements, encodeXml } from "./SpreadsheetXml.js";

/**
 * Cell formats of a workbook: read from styles.xml for the grid, and added to it when the person formats a cell. Formats
 * already in the file are never changed or renumbered; a new one keeps every part of the cell's old format it did not touch.
 */

const BORDER_STYLES = ["none", "thin", "hair", "dotted", "dashed", "dashDot", "dashDotDot", "double", "medium", "mediumDashed", "mediumDashDot", "mediumDashDotDot", "slantDashDot", "thick"];
const HORIZONTAL = { left: 1, center: 2, right: 3, justify: 4 };
const VERTICAL = { top: 1, center: 2 };   // bottom is what a cell has when nothing is said
const SIDES = { l: "left", r: "right", t: "top", b: "bottom" };
const THEME_ORDER = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
const INDEXED = ("000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 "
  + "9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 "
  + "3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333").split(" ");

const nameOf = (table, value) => Object.keys(table).find(key => table[key] === value);
const isOn = (item) => Boolean(item) && !["0", "false"].includes(item.attrs.val);

function tinted(hex, tint) {
  if (!tint) return hex;
  return [0, 2, 4].map(at => {
    const part = parseInt(hex.slice(at, at + 2), 16);
    return Math.round(tint < 0 ? part * (1 + tint) : part + (255 - part) * tint).toString(16).padStart(2, "0");
  }).join("");
}

export class SpreadsheetStyles {
  constructor(xml, themeXml) {
    this.xml = xml;
    const section = (name, item) => elements(element(xml, name)?.inner, item).map(found => found.xml);
    this.fonts = section("fonts", "font");
    this.fills = section("fills", "fill");
    this.borders = section("borders", "border");
    this.formats = section("cellXfs", "xf");
    this.numberFormats = new Map(elements(element(xml, "numFmts")?.inner, "numFmt").map(item => [Number(item.attrs.numFmtId), item.attrs.formatCode]));
    this.theme = THEME_ORDER.map(name => {
      const color = element(themeXml, name)?.inner;
      return attributes(color).lastClr || attributes(color).val || null;
    });
    this.changed = false;
    this.gridStyles = new Map();
  }

  color(item) {
    if (!item) return null;
    const { rgb, theme, indexed, tint } = item.attrs;
    const hex = rgb ? rgb.slice(-6) : theme !== undefined ? this.theme[Number(theme)] : indexed !== undefined ? INDEXED[Number(indexed)] : null;
    return hex && /^[0-9a-f]{6}$/iu.test(hex) ? `#${tinted(hex, Number(tint) || 0).toUpperCase()}` : null;
  }

  /** Format number `index` as the grid's style object. */
  toGrid(index, builtinFormats = {}) {
    if (this.gridStyles.has(index)) return this.gridStyles.get(index);
    const source = this.formats[index];
    const style = {};
    if (source) {
      const xf = attributes(source.slice(0, source.indexOf(">")));
      Object.assign(style, this.fontToGrid(this.fonts[Number(xf.fontId) || 0]));
      const pattern = element(this.fills[Number(xf.fillId) || 0], "patternFill");
      const fill = pattern?.attrs.patternType === "solid" ? this.color(element(pattern.inner, "fgColor")) : null;
      if (fill) style.bg = { rgb: fill };
      const border = this.borders[Number(xf.borderId) || 0], sides = {};
      for (const [key, name] of Object.entries(SIDES)) {
        const side = element(border, name), kind = BORDER_STYLES.indexOf(side?.attrs.style);
        if (kind > 0) sides[key] = { s: kind, cl: { rgb: this.color(element(side.inner, "color")) || "#000000" } };
      }
      if (Object.keys(sides).length) style.bd = sides;
      const alignment = element(source, "alignment")?.attrs || {};
      if (HORIZONTAL[alignment.horizontal]) style.ht = HORIZONTAL[alignment.horizontal];
      if (VERTICAL[alignment.vertical]) style.vt = VERTICAL[alignment.vertical];
      if (alignment.wrapText === "1" || alignment.wrapText === "true") style.tb = 3;
      const id = Number(xf.numFmtId) || 0;
      const format = this.numberFormats.get(id) ?? builtinFormats[id];
      if (format && format !== "General") style.n = { pattern: format };
    }
    this.gridStyles.set(index, style);
    return style;
  }

  fontToGrid(xml) {
    const inner = element(xml, "font")?.inner, style = {};
    const name = element(inner, "name")?.attrs.val, size = Number(element(inner, "sz")?.attrs.val), color = this.color(element(inner, "color"));
    if (name) style.ff = name;
    if (size) style.fs = size;
    if (color) style.cl = { rgb: color };
    if (isOn(element(inner, "b"))) style.bl = 1;
    if (isOn(element(inner, "i"))) style.it = 1;
    const underline = element(inner, "u");
    if (underline && underline.attrs.val !== "none") style.ul = { s: 1 };
    if (isOn(element(inner, "strike"))) style.st = { s: 1 };
    return style;
  }

  /** The inner XML of a font for a grid style; the same order works for a cell font and for a rich text run. */
  static fontXml(style, { run = false } = {}) {
    const color = rgbHex(style.cl);
    return [style.bl ? "<b/>" : "", style.it ? "<i/>" : "", style.st?.s ? "<strike/>" : "", style.ul?.s ? "<u/>" : "", style.va === 2 ? "<vertAlign val=\"subscript\"/>" : style.va === 3 ? "<vertAlign val=\"superscript\"/>" : "",
      style.fs ? `<sz val="${Number(style.fs)}"/>` : "", color ? `<color rgb="FF${color}"/>` : "", style.ff ? `<${run ? "rFont" : "name"} val="${encodeXml(style.ff)}"/>` : ""].join("");
  }

  _add(list, xml) {
    const known = list.indexOf(xml);
    if (known >= 0) return known;
    this.changed = true;
    return list.push(xml) - 1;
  }

  /** The number of the format for a grid style, made from format `base` (the cell's format in the file). */
  fromGrid(style, base = 0, builtinFormats = {}) {
    const before = this.toGrid(base, builtinFormats);
    const source = this.formats[base] || "<xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/>";
    const xf = attributes(source.slice(0, source.indexOf(">")));
    style = { ff: before.ff, fs: before.fs, ...style, vt: style.vt === 3 ? undefined : style.vt };
    const pick = (value, ...keys) => JSON.stringify(keys.map(key => plain(value?.[key])));
    const same = (...keys) => pick(style, ...keys) === pick(before, ...keys);
    if (!same("ff", "fs", "cl", "bl", "it", "ul", "st", "va")) {
      xf.fontId = this._add(this.fonts, `<font>${SpreadsheetStyles.fontXml(style)}</font>`);
      xf.applyFont = 1;
    }
    if (!same("bg")) {
      const color = rgbHex(style.bg);
      xf.fillId = color ? this._add(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
      xf.applyFill = 1;
    }
    if (!same("bd")) {
      const side = (key) => { const line = style.bd?.[key]; return line?.s ? `<${SIDES[key]} style="${BORDER_STYLES[line.s] || "thin"}"><color rgb="FF${rgbHex(line.cl) || "000000"}"/></${SIDES[key]}>` : `<${SIDES[key]}/>`; };
      xf.borderId = this._add(this.borders, `<border>${side("l")}${side("r")}${side("t")}${side("b")}<diagonal/></border>`);
      xf.applyBorder = 1;
    }
    if (!same("n")) {
      xf.numFmtId = this.numberFormatId(style.n?.pattern, builtinFormats);
      xf.applyNumberFormat = 1;
    }
    let inner = source.endsWith("/>") ? "" : source.slice(source.indexOf(">") + 1, source.lastIndexOf("</"));
    if (!same("ht", "vt", "tb")) {
      const kept = element(inner, "alignment");
      const alignment = { ...kept?.attrs, horizontal: nameOf(HORIZONTAL, style.ht), vertical: nameOf(VERTICAL, style.vt), wrapText: style.tb === 3 ? 1 : undefined };
      inner = `<alignment${attributeText(alignment)}/>${kept ? inner.replace(kept.xml, "") : inner}`;
      xf.applyAlignment = 1;
    }
    return this._add(this.formats, inner ? `<xf${attributeText(xf)}>${inner}</xf>` : `<xf${attributeText(xf)}/>`);
  }

  numberFormatId(pattern, builtinFormats) {
    if (!pattern || pattern === "General") return 0;
    for (const [id, format] of Object.entries(builtinFormats)) if (format === pattern && !this.numberFormats.has(Number(id))) return Number(id);
    for (const [id, format] of this.numberFormats) if (format === pattern) return id;
    const id = Math.max(163, ...this.numberFormats.keys()) + 1;
    this.numberFormats.set(id, pattern);
    this.changed = true;
    return id;
  }

  toXml() {
    let xml = this.xml;
    const section = (name, items) => {
      const found = element(xml, name), inner = items.join("");
      const { count, ...rest } = found?.attrs || {};
      const next = `<${name}${attributeText({ count: items.length, ...rest })}>${inner}</${name}>`;
      if (found) xml = xml.slice(0, found.index) + next + xml.slice(found.index + found.xml.length);
      else xml = xml.replace(/(<styleSheet[^>]*>)/u, (match) => match + next);
    };
    section("cellXfs", this.formats);
    section("borders", this.borders);
    section("fills", this.fills);
    section("fonts", this.fonts);
    if (this.numberFormats.size) section("numFmts", [...this.numberFormats].map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${encodeXml(code)}"/>`));
    this.xml = xml;
    this.changed = false;
    return xml;
  }
}

function rgbHex(color) {
  const value = typeof color === "string" ? color : color?.rgb;
  const hex = /^#?([0-9a-f]{6})$/iu.exec(String(value || ""));
  if (hex) return hex[1].toUpperCase();
  const parts = /^rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/iu.exec(String(value || ""));
  return parts ? parts.slice(1, 4).map(part => Number(part).toString(16).padStart(2, "0")).join("").toUpperCase() : null;
}

/** A style value in one spelling, so "no underline" and "underline off" compare equal. */
function plain(value) {
  if (value === undefined || value === null || value === 0) return null;
  if (typeof value !== "object") return value;
  if ("rgb" in value) return rgbHex(value);
  if ("s" in value && !value.s) return null;
  const kept = Object.entries(value).map(([key, item]) => [key, plain(item)]).filter(([, item]) => item !== null).sort(([a], [b]) => (a < b ? -1 : 1));
  return kept.length ? kept : null;
}

