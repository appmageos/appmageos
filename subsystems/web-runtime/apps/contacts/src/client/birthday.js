/** A birthday is YYYY-MM-DD, or --MM-DD without a year. */
export function birthdayParts(text) {
  const [, year, month, day] = /^(\d{4}|-)-(\d{2})-(\d{2})$/u.exec(text || "") || [];
  return day ? { year: year === "-" ? "" : String(Number(year)), month: Number(month), day: Number(day) } : { year: "", month: "", day: "" };
}

const dateOf = (year, month, day) => { const date = new Date(0); date.setUTCFullYear(year, month - 1, day); return date; };

/** @returns {string|null} null when it is no day; "" when nothing was typed. */
export function birthdayText({ year, month, day }) {
  if (!year && !month && !day) return "";
  const [y, m, d] = [Number(year || 2000), Number(month), Number(day)];
  if (!m || !d || !(y >= 1 && y <= 9999) || ![y, m, d].every(Number.isInteger)) return null;
  const date = dateOf(y, m, d);
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${year ? String(y).padStart(4, "0") : "-"}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function birthdayWords(text, language) {
  const { year, month, day } = birthdayParts(text);
  if (!day) return String(text ?? "");
  return new Intl.DateTimeFormat(language || undefined, { day: "numeric", month: "long", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" }).format(dateOf(Number(year || 2000), month, day));
}

export const monthNames = language => Array.from({ length: 12 }, (_, at) => new Intl.DateTimeFormat(language || undefined, { month: "long", timeZone: "UTC" }).format(dateOf(2000, at + 1, 1)));
