import { SyncLossGuard } from "../helpers/sync-loss-guard.js";

const META = "sync-loss";
/** What a person is asked about an online calendar as a whole (translation keys), and what they can answer. */
export const CALENDAR_QUESTIONS = Object.freeze({
  "gone-there": { text: "{calendar} no longer has {count} of the events you have here. Nothing was deleted here.", choices: ["keep-here", "delete-here"] },
  "deleted-here": { text: "You deleted {count} events here. {calendar} still has them.", choices: ["restore", "delete-there"] },
  // Not from a sync: an earlier version left the calendar behind when its account was removed (UnifiedCalendarService._leftBehind).
  "account-gone": { text: "The account of {calendar} was removed. Its events are still on this computer: {count}", choices: ["keep-calendar", "remove-calendar"] },
});
export const CHOICES = Object.freeze(Object.values(CALENDAR_QUESTIONS).flatMap((question) => question.choices));

/**
 * Keeps a sync from emptying a calendar by mistake, on either side (docs/usage.md, "Many events at once"; the rule is
 * sync-never-deletes-by-mistake.md). A series counts as one event. What is asked is kept in the database, so it is asked once.
 */
export class CalendarLossGuard {
  /** @param {{ storage: import("./CalendarStorage.js").CalendarStorage, remove: (eventId: string) => Promise<void>, bringBack: (waiting: { id: string, eventId: string }) => Promise<void>, ask?: (calendarId: string) => void, log?: object }} deps */
  constructor({ storage, remove, bringBack, ask = () => {}, log = null, now = Date.now }) {
    this.storage = storage;
    this.remove = remove;
    this.bringBack = bringBack;
    this.states = null;
    this.rule = new SyncLossGuard({ state: (id) => (this.states[id] ||= {}), ask, log, now });
  }

  /** Runs `work` with the kept state, one after the other, and keeps what it changed. */
  #with(work) {
    const run = (this.running || Promise.resolve()).catch(() => {}).then(async () => {
      this.states ||= JSON.parse(await this.storage.getMeta(META) || "{}");
      const before = JSON.stringify(this.states), result = await work();
      if (JSON.stringify(this.states) !== before) await this.storage.setMeta(META, JSON.stringify(this.states));
      return result;
    });
    this.running = run;
    return run;
  }

  /**
   * The events to delete here after a whole answer of the account. `present`: the account's ids in it; `deleted`: those it reports as
   * deleted; `everything`: whether the answer has all events with their days, and not only what changed; `listed`: whether it at least names all
   * events; `known`: the ids here that the account had when reading began; `unread`: ids that are there but couldn't be read.
   */
  gone(calendarId, { known, present, deleted, everything, listed, unread }) {
    return this.#with(async () => {
      const rows = (await this.storage.getSynced(calendarId)).filter((row) => known.has(row.id) || present.has(row.providerEventId)), events = rows.filter((row) => !row.day), ids = (list) => list.map((row) => row.id);
      const there = (row) => present.has(row.providerEventId) || unread.has(row.providerEventId) || unread.has(row.parent);
      const { remove, held } = await this.rule.decide(calendarId, {
        known: ids(events), seen: ids(events.filter(there)), complete: true,
        listed: everything || listed ? ids(events.filter(there)) : null, deleted: ids(events.filter((row) => deleted.has(row.providerEventId))),
      });
      // A changed day that isn't there any more is as its series again; that of a series that waits for the answer waits with it.
      const kept = new Set(rows.filter((row) => held.includes(row.id)).map((row) => row.providerEventId));
      return [...remove, ...ids(rows.filter((row) => row.day && !kept.has(row.parent) && (deleted.has(row.providerEventId) || (everything && !there(row)))))];
    });
  }

  /**
   * The changed days that a series the account sent as a whole doesn't have any more: they are as the series again, so nothing is lost.
   * The days of a series that is gone itself go with it, or wait with it.
   */
  async daysReset(calendarId, { events, replacedSeries = [] }) {
    if (!replacedSeries.length) return [];
    const given = new Set(events.map((event) => event.providerEventId)), gone = new Set(events.filter((event) => event.status === "cancelled" || event.deletedAt).map((event) => event.providerEventId));
    const whole = new Set(replacedSeries.filter((id) => !gone.has(id)));
    return (await this.storage.getSynced(calendarId)).filter((row) => row.day && whole.has(row.parent) && !given.has(row.providerEventId)).map((row) => row.id);
  }

  /** Deletions made here that would take many events out of the account wait for an answer. True when they wait now. */
  holdDeletes(calendarId) {
    return this.#with(async () => {
      const waiting = await this.storage.getWaitingDeletes(calendarId), open = waiting.filter((item) => !item.confirmed);
      const live = (await this.storage.getSynced(calendarId)).filter((row) => !row.day).length;
      if (!this.rule.holdDeletes(calendarId, open.length, live, { asked: open.some((item) => item.state === "ask") })) return false;
      for (const { id } of open) await this.storage.updateMutation(id, { state: "ask" });
      return true;
    });
  }

  deleteSent(calendarId) { return this.#with(async () => this.rule.deleteSent(calendarId)); }

  /** What is open for a calendar: [{ kind, count, text, choices }]. */
  questions(calendarId) {
    return this.#with(async () => {
      const counts = { "gone-there": (await this.#held(calendarId)).length, "deleted-here": (await this.#asked(calendarId)).length };
      return Object.entries(counts).filter(([, count]) => count).map(([kind, count]) => ({ kind, count, ...CALENDAR_QUESTIONS[kind] }));
    });
  }

  async #held(calendarId) {
    const held = new Set(this.rule.held(calendarId));
    return (await this.storage.getSynced(calendarId)).filter((row) => held.has(row.id));
  }

  async #asked(calendarId) { return (await this.storage.getWaitingDeletes(calendarId)).filter((item) => item.state === "ask"); }

  /** Carries out the person's answer; resolves to the number of events it was about. */
  answer(calendarId, choice) {
    return this.#with(async () => {
      if (choice === "keep-here" || choice === "delete-here") {
        const held = await this.#held(calendarId);
        const into = held.length && choice === "keep-here" ? (await this.storage.ensureDefaultLocalCalendar()).id : null;
        for (const { id } of held) await (into ? this.storage.keepHere(id, into) : this.remove(id));
        this.rule.answered(calendarId); // only now: what failed is asked about again
        return held.length;
      }
      const asked = await this.#asked(calendarId);
      for (const waiting of asked) await (choice === "delete-there" ? this.storage.confirmDelete(waiting.id) : this.bringBack(waiting));
      if (choice === "delete-there") this.rule.deletesAllowed(calendarId);
      return asked.length;
    });
  }
}
