/** Local calendar-date helpers shared by the sidebar and views. */
export function isoLocalDate(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A YYYY-MM-DD as that day here; `new Date` alone reads it as midnight UTC, which is the day before in the Americas. */
export function dayOf(key) { const [y, m, d] = String(key).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); }

/** Whether an occurrence belongs to a series, also a day of an online series that was changed on its own. */
export const inSeries = (occ) => Boolean(occ.isRecurringMaster || occ.isOccurrence || occ.masterEventId);

const dayAfter = (key, days = 1) => { const [y, m, d] = key.split("-").map(Number); return isoLocalDate(new Date(y, m - 1, d + days)); };

/** The first and last local day of an occurrence. One that ends at midnight does not touch the day that begins then. */
export function eventSpan(occ) {
  if (occ.allDay) { const first = occ.startDate?.slice(0, 10); return first ? { first, last: [first, (occ.endDate || first).slice(0, 10)].sort()[1] } : null; }
  if (!occ.startAtUtc) return null;
  const start = Date.parse(occ.startAtUtc), end = Math.max(start, (Date.parse(occ.endAtUtc) || start) - 1);
  return { first: isoLocalDate(start), last: isoLocalDate(end) };
}

/** Each local day (YYYY-MM-DD) an occurrence touches, within first..last when given. */
export function eventDays(occ, first = "0000", last = "9999") {
  const span = eventSpan(occ);
  if (!span) return [];
  const days = [];
  for (let day = span.first > first ? span.first : first; day <= span.last && day <= last; day = dayAfter(day)) days.push(day);
  return days;
}

/** The minutes of a local day a timed occurrence takes, by the clock: 0 to 1440. */
export function dayMinutes(occ, day) {
  const { first, last } = eventSpan(occ), clock = (value) => { const d = new Date(value); return d.getHours() * 60 + d.getMinutes(); };
  return { start: day === first ? clock(occ.startAtUtc) : 0, end: day === last ? clock(occ.endAtUtc || occ.startAtUtc) || (occ.endAtUtc > occ.startAtUtc ? 1440 : 0) : 1440 };
}

/** The days between two YYYY-MM-DD. */
export function daysBetween(from, to) { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000); }

/** When an occurrence is, in words: its day and times, or the first and last of both when it is longer than a day. */
export function eventWhen(occ, { use24h = true, language, allDay = "All Day" } = {}) {
  const span = eventSpan(occ);
  if (!span) return "";
  const date = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(language, { weekday: "long", month: "long", day: "numeric" }); };
  const time = (value) => new Date(value).toLocaleTimeString(language, { hour: "numeric", minute: "2-digit", hour12: !use24h });
  if (occ.allDay) return `${date(span.first)}${span.last > span.first ? ` – ${date(span.last)}` : ""} (${allDay})`;
  const end = occ.endAtUtc || occ.startAtUtc;
  return span.last > span.first ? `${date(span.first)}, ${time(occ.startAtUtc)} – ${date(isoLocalDate(end))}, ${time(end)}` : `${date(span.first)} · ${time(occ.startAtUtc)} – ${time(end)}`;
}

/** The same day-of-month in the month `delta` away, clamped so Jan 31 + 1 month is Feb 28/29, never March 3. */
export function shiftMonth(date, delta) {
  const d = new Date(date);
  const target = new Date(d.getFullYear(), d.getMonth() + delta, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), last), 12, 0, 0);
}
