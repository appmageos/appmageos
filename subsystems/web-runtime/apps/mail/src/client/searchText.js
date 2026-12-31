const UNITS = [["d", 1], ["w", 7], ["m", 30], ["y", 365]];
const daysOf = (span) => { const m = /^(\d+)([dwmy])$/u.exec(span || ""); return m ? Number(m[1]) * new Map(UNITS).get(m[2]) : 0; };
/** A value of more than one word stands in quotes, or only its first word would count. */
const one = (value) => { const text = String(value).replace(/"/gu, "").trim(); return /\s/u.test(text) ? `"${text}"` : text; };
const words = (text) => String(text || "").match(/"[^"]*"|[^\s"]+/gu) || [];

/** What the advanced search asks, as the text of the search field (docs/usage.md R7). */
export function searchText({ from, to, cc, subject, has, without, filename, larger, files, unread, starred, within, until, everywhere } = {}) {
  const parts = Object.entries({ from, to, cc, subject, filename, larger }).filter(([, value]) => value && one(value)).map(([name, value]) => `${name}:${one(value)}`);
  parts.push(...words(has), ...words(without).map((w) => `-${w}`));
  if (files) parts.push("has:attachment");
  if (unread) parts.push("is:unread");
  if (starred) parts.push("is:starred");
  const days = daysOf(within);
  if (days) {
    const at = until ? new Date(until) : new Date();
    at.setDate(at.getDate() - days);
    parts.push(`after:${at.toISOString().slice(0, 10)}`);
  }
  if (parts.length && everywhere) parts.push("in:all");
  return parts.join(" ");
}
