/** What a cell shows while it is edited, and what a typed text means: the way back and forth keeps the value. */

const NUMBER = 2, BOOLEAN = 3, FORCE_STRING = 4;
const DAY = 86_400_000;

const kindOf = (pattern) => {
  const plain = String(pattern || "").replace(/"[^"]*"|\[[^\]]*\]|\\./gu, "");
  return /[ymdhs]/iu.test(plain) && !/general/iu.test(plain) ? "date" : plain.includes("%") ? "percent" : "";
};

function dateOf(text, date1904) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u.exec(text);
  if (!match) return null;
  const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1).map(part => (part === undefined ? undefined : Number(part)));
  const time = Date.UTC(year, month - 1, day, hour, minute, second), date = new Date(time);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const serial = (time - Date.UTC(1899, 11, 30)) / DAY - (date1904 ? 1462 : 0);
  return serial >= (date1904 ? 0 : 61) ? serial : null;   // before March 1900 the file format counts differently
}

/** The moment a date cell stands for, in universal time; null for every other cell. */
export function cellTime(cell, pattern, { date1904 = false } = {}) {
  if (typeof cell?.v !== "number" || kindOf(pattern) !== "date" || cell.v < (date1904 ? 0 : 61)) return null;
  return new Date(Math.round((cell.v + (date1904 ? 1462 : 0)) * 86_400) * 1000 + Date.UTC(1899, 11, 30));
}

export function toEditText(cell, pattern, { date1904 = false } = {}) {
  if (!cell) return "";
  if (cell.f) return cell.f;
  if (cell.p?.body) return cell.p.body.dataStream.replace(/\r\n$/u, "").replace(/\r/gu, "\n");
  if (cell.v === undefined || cell.v === null) return "";
  if (cell.t === BOOLEAN) return Number(cell.v) ? "TRUE" : "FALSE";
  if (typeof cell.v !== "number") return cell.t !== NUMBER && (/^[=']/u.test(cell.v) || (cell.v.trim() !== "" && Number.isFinite(Number(cell.v)))) ? `'${cell.v}` : String(cell.v);
  const kind = kindOf(pattern);
  if (kind === "percent") return `${Number((cell.v * 100).toPrecision(15))}%`;
  const time = cellTime(cell, pattern, { date1904 });
  if (time) {
    const text = time.toISOString();
    return Number.isInteger(cell.v) ? text.slice(0, 10) : text.slice(0, 19).replace("T", " ");
  }
  return String(cell.v);
}

/** The cell for a typed text. An apostrophe in front keeps it text, as in every spreadsheet program. */
export function fromEditText(text, pattern, { date1904 = false } = {}) {
  const clear = { f: null, si: null, p: null };
  if (text === "") return { ...clear, v: null };
  if (text.startsWith("'")) return { ...clear, v: text.slice(1), t: FORCE_STRING };
  if (text.startsWith("=") && text.length > 1) return { ...clear, f: text, v: null };
  const kind = kindOf(pattern), trimmed = text.trim();
  if (kind === "date") { const serial = dateOf(trimmed, date1904); if (serial !== null) return { ...clear, v: serial, t: NUMBER }; }
  // in a percent cell a plain 20 means 20%, as in every spreadsheet program
  const percent = (kind === "percent" ? /^([+-]?\d*\.?\d+)\s*%?$/u : /^([+-]?\d*\.?\d+)\s*%$/u).exec(trimmed);
  if (percent) return { ...clear, v: Number((Number(percent[1]) / 100).toPrecision(15)), t: NUMBER, ...(kind === "percent" ? {} : { percent: true }) };
  if (/^(?:true|false)$/iu.test(trimmed)) return { ...clear, v: /^true$/iu.test(trimmed) ? 1 : 0, t: BOOLEAN };
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(trimmed) && trimmed.replace(/\D/gu, "").length <= 15) return { ...clear, v: Number(trimmed), t: NUMBER };
  return { ...clear, v: text, t: /^[+-]?[\d.]+$/u.test(trimmed) ? FORCE_STRING : 1 };   // more digits than a number can hold (a card or serial number) stay text
}
