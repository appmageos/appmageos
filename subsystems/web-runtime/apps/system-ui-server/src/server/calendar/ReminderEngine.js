// Reminders of calendar events (calendar docs/usage.md, "Reminders"): each is shown once, at its time, for
// every occurrence of a repeating event. What was shown is stored, so a restart doesn't show it again, and
// one whose time passed while the computer slept or was off is shown late, once.
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../desktop/serverText.js";
import { RecurrenceEngine } from "./RecurrenceEngine.js";
import { systemTimeZone } from "../helpers/system-time-zone.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const TICK = 30 * 1000;             // timers stand still while the computer sleeps, so the clock is read again
const RELOAD = 15 * MINUTE;         // how often the list of coming reminders is made anew without a change
const AHEAD = 60 * MINUTE;          // how far that list reaches
const LATE = 7 * DAY;               // a reminder missed for longer than this is not shown any more
const LATE_POPUPS = 5;              // more missed ones than this go to the notification list only

export class ReminderEngine extends BaseClass {
  /**
   * @param {object} storage CalendarStorage (what was shown, the longest reminder)
   * @param {(range: {start: string, end: string}) => Promise<object[]>} occurrences events and occurrences in a range
   */
  constructor(storage, appServer = null, { occurrences, now = Date.now } = {}) {
    super(appServer);
    this.storage = storage;
    this.occurrences = occurrences;
    this.now = now;
    this.coming = [];        // [{ key, at, minutes, event }] by time
    this.checkedUntil = null; // reminders due up to here were dealt with
    this.savedUntil = 0;
    this.loadedAt = 0;
    this.stopped = true;
    this.timer = null;
  }

  start() {
    this.stopped = false;
    this.reschedule();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    await this._running;
    if (this.checkedUntil) await this.storage.setMeta("reminders.checkedUntil", String(this.checkedUntil)).catch(() => {});
  }

  /** Read the events again (something changed) and show what is due. Calls made meanwhile join one more round. */
  reschedule() {
    this.loadedAt = 0;
    return this.check();
  }

  /** One round at a time: two would show the same reminder twice. Never rejects. */
  check() {
    if (this._running) { this._again = true; return this._running; }
    this._running = (async () => {
      do { this._again = false; await this._round(); } while (this._again && !this.stopped);
    })();
    // After a failure not at once again: what is due stays due, and is tried at the next look at the clock.
    this._running = this._running.then(() => 250, (error) => { this.log.warn("Reminders could not be shown yet", { error: error?.message }); return TICK; })
      .then((soonest) => { this._running = null; this._arm(soonest); });
    return this._running;
  }

  _arm(soonest) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const next = this.coming[0] ? this.coming[0].at - this.now() : TICK;
    this.timer = setTimeout(() => { this.check(); }, Math.min(TICK, Math.max(soonest, next)));
    this.timer.unref?.();
  }

  async _round() {
    const now = this.now();
    if (this.checkedUntil === null) this.checkedUntil = Number(await this.storage.getMeta("reminders.checkedUntil")) || now;
    // Read again after a while, and at once when the clock moved on by itself (sleep, a new time set).
    if (now - this.loadedAt >= RELOAD || now < this.loadedAt) await this._load(now);
    const due = this.coming.filter((item) => item.at <= now);
    if (due.length) await this._show(due, now);
    this.coming = this.coming.filter((item) => item.at > now);
    if (now > this.checkedUntil || this.checkedUntil > now + DAY) this.checkedUntil = now;
    if (Math.abs(this.checkedUntil - this.savedUntil) >= RELOAD) {
      this.savedUntil = this.checkedUntil;
      await this.storage.setMeta("reminders.checkedUntil", String(this.checkedUntil));
      await this.storage.forgetShownReminders(new Date(now - 5 * LATE).toISOString());
    }
  }

  async _load(now) {
    const longest = await this.storage.longestReminder();
    const items = [];
    if (longest !== null) {
      const from = Math.max(now - LATE, Math.min(this.checkedUntil, now));
      const events = await this.occurrences({ start: new Date(from - DAY).toISOString(), end: new Date(now + AHEAD + longest * MINUTE + DAY).toISOString() });
      for (const event of events) {
        if (event.status === "cancelled" || event.userResponse === "declined") continue;
        const start = this._startOf(event);
        if (!Number.isFinite(start)) continue;
        // The account mails its own e-mail reminders.
        for (const minutes of new Set((event.reminders || []).filter((item) => item.method !== "email").map((item) => Number(item.minutesBefore)))) {
          const at = start - minutes * MINUTE;
          // Due since the last check, or still to come. One already past when the event was made is
          // worth showing only while the event itself is ahead.
          if (!(minutes >= 0) || at > now + AHEAD || (at <= this.checkedUntil && start < now) || at < now - LATE - longest * MINUTE) continue;
          items.push({ key: `${event.occurrenceId || event.id}|${start}|${minutes}`, series: event.masterEventId || event.id, at, start, minutes, event });
        }
      }
    }
    const shown = await this.storage.shownReminders(items.map((item) => item.key));
    this.coming = items.filter((item) => !shown.has(item.key)).sort((a, b) => a.at - b.at);
    this.loadedAt = now;
  }

  /** When an event starts; an all-day one at the beginning of its day here. */
  _startOf(event) {
    if (!event.allDay) return Date.parse(event.startAtUtc);
    try { return RecurrenceEngine.moment(Temporal.PlainDateTime.from(`${event.startDate}T00:00:00`), systemTimeZone()); } catch { return NaN; }
  }

  async _show(due, now) {
    // Of several of one event, and of a series missed several times, only the latest says anything new.
    const latest = new Map();
    for (const item of due) latest.set(item.series, item);
    const list = [...latest.values()].sort((a, b) => a.at - b.at);
    const config = await this._service("OSConfigurationService");
    const notifications = await this._service("OSNotificationService");
    if (!notifications?.addNotification) throw new Error("Notifications are not ready yet");
    const asPerson = (run) => (config?.runAsSessionOwner ? config.runAsSessionOwner(run) : run());
    await asPerson(async () => {
      const t = await serverText(this.appServer);
      for (const [index, item] of list.entries()) {
        // Stored only after it was handed over: one that could not be shown is tried again.
        await notifications.addNotification({ ...this._notice(item, now, t), ...(index < list.length - LATE_POPUPS ? { toast: false } : {}) });
        await this.storage.markRemindersShown(due.filter((other) => other.series === item.series).map((other) => other.key), new Date(now).toISOString());
      }
    });
  }

  async _service(name) {
    try { return await this.appServer?.getService?.(name); } catch { return null; }
  }

  _notice({ key, start, minutes, event }, now, t) {
    const language = t.language || "en";
    const zone = systemTimeZone();
    const day = (ms) => RecurrenceEngine.wallTime(ms, zone).toPlainDate();
    const days = day(now).until(day(start)).days;
    const date = () => new Intl.DateTimeFormat(language, { timeZone: zone, weekday: "long", day: "numeric", month: "long" }).format(start);
    const time = () => `${days === 0 ? "" : `${date()} · `}${new Intl.DateTimeFormat(language, { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(start)}`;
    const left = Math.round((start - now) / MINUTE);
    let text;
    if (event.allDay) text = `${days === 0 ? t("Today") : days === 1 ? t("Tomorrow") : date()} · ${t("All day")}`;
    else if (left > 0) {
      const [value, unit] = left % 1440 === 0 ? [left / 1440, "day"] : left % 60 === 0 ? [left / 60, "hour"] : left < 180 ? [left, "minute"] : [null];
      text = value === null ? t("Starts at {time}", { time: time() }) : t("Starts {when}", { when: new Intl.RelativeTimeFormat(language).format(value, unit) });
    } else if (minutes === 0) text = now - start < 2 * MINUTE ? t("Reminder") : t("Reminder for {time}", { time: time() });
    else text = left === 0 ? t("Starts now") : t("Started at {time}", { time: time() });
    return {
      id: `calendar-reminder:${key}`, title: event.title || t("Reminder"), text: event.location ? `${text} · ${event.location}` : text,
      appName: t("Calendar"), icon: "appmage-calendar", appId: "org.appmage.Calendar", category: "calendar-reminder",
      target: { eventId: event.occurrenceId || event.id },
    };
  }
}
