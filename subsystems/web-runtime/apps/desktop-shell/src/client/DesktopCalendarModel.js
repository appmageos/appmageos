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

/** The month of `now` in a time zone, or the `shown` one ({ year, month } with month 1-12). `date` is today in both cases. */
export function calendarMonthModel(now = new Date(), timeZone, firstDayOfWeek = 1, shown = null) {
  if (![0, 1].includes(firstDayOfWeek)) throw new TypeError("Week start must be Sunday or Monday");
  const formatter = new Intl.DateTimeFormat("en", { calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit", ...(timeZone ? { timeZone } : {}) });
  const parts = Object.fromEntries(formatter.formatToParts(now).map(part => [part.type, part.value]));
  const year = shown?.year ?? Number(parts.year), month = shown?.month ?? Number(parts.month);
  const start = new Date(0); start.setUTCFullYear(year, month - 1, 1); start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start); end.setUTCMonth(month, 0);
  const days = end.getUTCDate();
  const offset = (start.getUTCDay() - firstDayOfWeek + 7) % 7;
  const monthKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
  const date = `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
  const cells = Array.from({ length: Math.ceil((offset + days) / 7) * 7 }, (_, index) => {
    const day = index - offset + 1;
    if (day < 1 || day > days) return null;
    const cell = `${monthKey}-${String(day).padStart(2, "0")}`;
    return { day, date: cell, today: cell === date };
  });
  return { year, month, date, monthKey, days, firstDayOfWeek, timeZone: formatter.resolvedOptions().timeZone, cells };
}

/** The first day of the week the person chose in Calendar: 0 Sunday, 1 Monday (the default). */
export function savedWeekStart(storage = globalThis.localStorage) {
  let saved = null;
  try { saved = storage?.getItem("appmage.calendar.firstDayOfWeek"); } catch { /* no storage: the default */ }
  return saved === "0" ? 0 : 1;
}

/** The seven weekdays from `firstDayOfWeek` on, in the person's language: { short, long } each. */
export function weekdayNames(language, firstDayOfWeek = 1) {
  const names = width => new Intl.DateTimeFormat(language || undefined, { weekday: width, timeZone: "UTC" });
  const short = names("narrow"), long = names("long");
  // 1 January 2023 was a Sunday.
  return Array.from({ length: 7 }, (_, index) => new Date(Date.UTC(2023, 0, 1 + firstDayOfWeek + index))).map(day => ({ short: short.format(day), long: long.format(day) }));
}
