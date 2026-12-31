// The lines iCalendar (RFC 5545) and vCard (RFC 6350) objects are made of, read and written back without losing what this program
// doesn't know: every component, property and parameter that isn't changed stays as it was.
export const escapeText = (text) => String(text ?? "").replace(/\\/gu, "\\\\").replace(/;/gu, "\\;").replace(/,/gu, "\\,").replace(/\r\n|\r|\n/gu, "\\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
export const unescapeText = (text) => text.replace(/\\([\\;,nN])/gu, (_all, char) => (/n/iu.test(char) ? "\n" : char));
const LINE = /^([\w.-]+)((?:;[\w-]+=(?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)*):(.*)$/su;
const PARAM = /;([\w-]+)=((?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)/gu;

/** The text of a link; as it is when its percent signs mean nothing. */
export const decoded = (text) => { try { return decodeURIComponent(text); } catch { return text; } };

export class Property {
  constructor(name, params, value) { Object.assign(this, { name: name.toUpperCase(), params, value }); }
  static read(line) {
    const parts = LINE.exec(line);
    return parts && new Property(parts[1], [...parts[2].matchAll(PARAM)].map((item) => [item[1].toUpperCase(), item[2]]), parts[3]);
  }
  param(name) { return this.params.find(([key]) => key === name)?.[1].replace(/^"|"$/gu, "") ?? ""; }
  setParam(name, value) { this.params = [...this.params.filter(([key]) => key !== name), ...(value === null ? [] : [[name, value]])]; }
  text() { return this.raw ?? `${this.name}${this.params.map(([key, value]) => `;${key}=${value}`).join("")}:${this.value}`; }
}

export class Component {
  constructor(name) { Object.assign(this, { name, props: [], parts: [] }); }
  get(name) { return this.props.find((item) => item.name === name) || null; }
  all(name) { return this.props.filter((item) => item.name === name); }
  drop(...names) { this.props = this.props.filter((item) => !names.includes(item.name)); }
  /** Replaces a property where it stood; null takes it away. */
  set(name, value, params = []) {
    const at = this.props.findIndex((item) => item.name === name);
    this.drop(name);
    if (value !== null) this.props.splice(at < 0 ? this.props.length : at, 0, new Property(name, params, value));
  }
  copy() { const out = new Component(this.name); out.props = this.props.map((item) => Object.assign(new Property(item.name, item.params.map((pair) => [...pair]), item.value), item.raw ? { raw: item.raw } : {})); out.parts = this.parts.map((part) => part.copy()); return out; }
  lines() { return [`BEGIN:${this.name}`, ...this.props.map((item) => item.text()), ...this.parts.flatMap((part) => part.lines()), `END:${this.name}`]; }
}

/** Lines of at most 75 bytes, never cut inside a character. */
export function fold(line) {
  if (Buffer.byteLength(line) <= 75) return line;
  const out = [];
  let part = "", size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 74) { out.push(part); part = ""; size = 0; }
    part += char; size += bytes;
  }
  return [...out, part].join("\r\n ");
}

/** The first component of a name in a text, with everything in it; null when there is none. */
export function readComponent(text, name) {
  const root = new Component(""), open = [root];
  for (const line of String(text).replace(/\r?\n[ \t]/gu, "").split(/\r?\n/u)) {
    const mark = /^(BEGIN|END):(.+)$/iu.exec(line.trim());
    if (mark?.[1].toUpperCase() === "BEGIN") { const part = new Component(mark[2].toUpperCase()); open.at(-1).parts.push(part); open.push(part); }
    else if (mark) { if (open.length > 1) open.pop(); }
    else { if (line) open.at(-1).props.push(Property.read(line) || Object.assign(new Property("", [], ""), { raw: line })); }
  }
  return root.parts.find((part) => part.name === name) || null;
}
