const DAY = 86_400_000;
const RETRY_MS = 30_000;
/** A series or an open-ended event can't mark more days than two months show. */
const MAX_DAYS = 62;
const key = (date) => `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/**
 * The events the Calendar widget shows: one month at a time from the calendar service, by the day they fall on here.
 * All calendar widgets share it. A month that can't be read says so; it never looks like a month without events.
 */
export class CalendarWidgetEvents {
  /** @param {{ read: (range: {start: string, end: string}) => Promise<object[]>, changed: () => void }} options */
  constructor({ read, changed }) {
    this.read = read;
    this.changed = changed;
    this.months = new Map();   // "2026-12" -> { phase: "loading" | "ready" | "failed", days: Map(date -> events), version }
    this.version = 0;
    this.revision = 0;         // part of the widget's render key: grows with every answer
  }

  /** What is known for a month (0-based MONTH), reading it when it isn't there yet. */
  month(year, month) {
    const name = `${year}-${month}`;
    let entry = this.months.get(name);
    if (!entry) {
      if (this.months.size >= 6) this.months.delete(this.months.keys().next().value);
      this.months.set(name, entry = { phase: "loading", days: new Map() });
    }
    // A month that failed (the service was still starting) is tried again at the widget's next minute.
    if (entry.version !== this.version || (entry.phase === "failed" && Date.now() - entry.failedAt > RETRY_MS)) {
      entry.failedAt = Date.now();
      entry.version = this.version;
      void this.load(entry, year, month, this.version);
    }
    return entry;
  }

  async load(entry, year, month, version) {
    try {
      // A day more on both sides: an all-day event has a date and no time zone.
      const events = await this.read({ start: new Date(new Date(year, month, 1) - DAY).toISOString(), end: new Date(Number(new Date(year, month + 1, 1)) + DAY).toISOString() });
      if (!Array.isArray(events)) throw new Error("Invalid calendar answer");
      if (entry.version !== version) return;
      entry.days = byDay(events, new Date(year, month, 1));
      entry.phase = "ready";
    } catch {
      if (entry.version !== version) return;
      // What was read before stays; a month never read says that it can't be shown.
      if (entry.phase !== "ready") Object.assign(entry, { phase: "failed", failedAt: Date.now() });
    }
    this.revision += 1;
    this.changed();
  }

  /** The calendar changed: read again, and keep showing what is there meanwhile. */
  refresh() { this.version += 1; this.changed(); }
}

/** Events by local day, all-day ones first, then by time. An event over several days is on each of them (FROM on, if it began earlier). */
export function byDay(events, from = null) {
  const days = new Map();
  const put = (day, event) => { if (!days.has(day)) days.set(day, []); days.get(day).push(event); };
  for (const event of events) {
    if (!event || event.status === "cancelled") continue;
    const item = { title: String(event.title || ""), allDay: event.allDay === true, at: event.allDay ? null : new Date(event.startAtUtc) };
    if (item.allDay ? !/^\d{4}-\d{2}-\d{2}/u.test(event.startDate || "") : Number.isNaN(item.at.getTime())) continue;
    const [year, month, date] = item.allDay ? event.startDate.slice(0, 10).split("-").map(Number) : [item.at.getFullYear(), item.at.getMonth() + 1, item.at.getDate()];
    // The last moment of a timed event that ends at midnight belongs to the day before.
    const end = item.allDay ? null : new Date(Math.max(item.at.getTime(), new Date(event.endAtUtc || event.startAtUtc).getTime() - 1 || 0));
    const last = item.allDay ? String(event.endDate || event.startDate).slice(0, 10) : key(end);
    const first = from ? Math.max(0, Math.round((from - new Date(year, month - 1, date)) / DAY)) : 0;
    for (let offset = first; offset < first + MAX_DAYS; offset++) {
      const day = key(new Date(year, month - 1, date + offset));
      if (offset && day > last) break;
      put(day, item);
    }
  }
  for (const list of days.values()) list.sort((a, b) => (b.allDay - a.allDay) || (a.at || 0) - (b.at || 0));
  return days;
}

/** What to say about one day of a month (`events`: what month() answers): rows of { time?, text }, at most `limit` events. */
export function dayAgenda(events, date, { t, language, hour12 = false, limit = 4 }) {
  const list = events?.days.get(date) || [];
  if (!list.length) return [{ text: t(events?.phase === "failed" ? "The events can't be shown right now." : events?.phase === "ready" ? "No events" : "Loading…") }];
  const time = event => (event.allDay ? t("All day") : event.at.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12 }));
  const rows = list.slice(0, limit).map(event => ({ time: time(event), text: event.title || t("Untitled"), own: Boolean(event.title) }));
  if (list.length > rows.length) rows.push({ text: t("{count} more", { count: list.length - rows.length }) });
  return rows;
}
