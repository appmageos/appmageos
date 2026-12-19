// Gregorian semantic dates are independent of translated labels and number glyphs.
export function validCalendarTimezone(value) {
  if (typeof value !== "string" || !value || value.length > 128) return null;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return value; }
  catch { return null; }
}

export function calendarWorldClocks(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.slice(0, 32).map(validCalendarTimezone).filter(Boolean))];
}

export function calendarMonthModel(now = new Date(), timeZone, firstDayOfWeek = 1) {
  if (![0, 1].includes(firstDayOfWeek)) throw new TypeError("Week start must be Sunday or Monday");
  const formatter = new Intl.DateTimeFormat("en", { calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit", ...(timeZone ? { timeZone } : {}) });
  const parts = Object.fromEntries(formatter.formatToParts(now).map(part => [part.type, part.value]));
  const year = Number(parts.year), month = Number(parts.month), today = Number(parts.day);
  const start = new Date(0); start.setUTCFullYear(year, month - 1, 1); start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start); end.setUTCMonth(month, 0);
  const days = end.getUTCDate();
  const offset = (start.getUTCDay() - firstDayOfWeek + 7) % 7;
  const monthKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
  const date = `${monthKey}-${String(today).padStart(2, "0")}`;
  const cells = Array.from({ length: Math.ceil((offset + days) / 7) * 7 }, (_, index) => {
    const day = index - offset + 1;
    return day < 1 || day > days ? null : { day, date: `${monthKey}-${String(day).padStart(2, "0")}`, today: day === today };
  });
  return { year, month, date, monthKey, days, firstDayOfWeek, timeZone: formatter.resolvedOptions().timeZone, cells };
}
