// A Google calendar account for the tests, in memory: events, series with their days, change lists, etags and who is mailed.
import { RecurrenceEngine } from "../../../system-ui-server/src/server/calendar/RecurrenceEngine.js";

export const refusal = (status, message = "refused") => Object.assign(new Error(`${status} ${message}`), { status });
const compact = (key) => key.replace(/[-:]|\.\d{3}/gu, "");

export class FakeGoogleCalendar {
  events = new Map();
  log = []; // [method, id, sendUpdates] of every write
  changes = [];
  answer = null; // (method, id, body) => an error to answer with
  #tag = 0;

  /** Puts the fake behind the real provider's four requests. */
  attach(provider) {
    for (const [name, method] of [["_httpGet", "GET"], ["_httpPost", "POST"], ["_httpPatch", "PATCH"], ["_httpDelete", "DELETE"]]) {
      provider[name] = async (address, body) => this.#request(method, new URL(address), ["POST", "PATCH"].includes(method) ? JSON.parse(body) : null);
    }
    return provider;
  }

  #store(event) {
    const stored = { status: "confirmed", ...event, etag: `"${this.#tag += 1}"`, ...(event.attendees ? { attendees: event.attendees.map((guest) => (guest.email === "me@example.test" ? { ...guest, self: true } : guest)) } : {}) };
    this.events.set(stored.id, stored);
    this.changes.push(stored.id);
    return structuredClone(stored);
  }

  /** Somebody changes an event at the account itself. */
  edit(id, change) { return this.#store({ ...this.#day(id) ?? this.events.get(id), ...change }); }

  #series(master) {
    return { allDay: Boolean(master.start.date), startDate: master.start.date, startAtUtc: master.start.dateTime && new Date(master.start.dateTime).toISOString(), endAtUtc: master.end.dateTime && new Date(master.end.dateTime).toISOString(),
      startTimezone: master.start.timeZone, id: master.id, recurrence: { rrule: master.recurrence } };
  }

  /** The day of a series by its own id: the stored one, or the one the rule makes. */
  #day(id) {
    if (this.events.has(id)) return this.events.get(id);
    const at = id.lastIndexOf("_"), master = this.events.get(id.slice(0, at));
    if (!master?.recurrence?.length || master.status === "cancelled") return null;
    const day = this.days(master.id).find((item) => item.id === id);
    return day && { ...master, ...day, recurrence: undefined, recurringEventId: master.id };
  }

  /** The days a series has at the account, changed ones included, without the cancelled. */
  days(masterId, { cancelled = false } = {}) {
    const master = this.events.get(masterId);
    if (!master || master.status === "cancelled") return [];
    const made = RecurrenceEngine.expandMasterOccurrences(this.#series(master), "2031-01-01T00:00:00.000Z", "2031-12-31T00:00:00.000Z").map((item) => {
      const key = item.startAtUtc || item.startDate, time = (value) => (master.start.date ? { date: value } : { dateTime: value });
      return { id: `${masterId}_${compact(key)}`, summary: master.summary, start: time(item.startAtUtc || item.startDate), end: time(item.endAtUtc || item.endDate), originalStartTime: time(key), recurringEventId: masterId, attendees: master.attendees };
    });
    return made.map((day) => this.events.get(day.id) || day).filter((day) => cancelled || day.status !== "cancelled");
  }

  /** What a person sees in the account: every event and day, as [title, start]. */
  shown() {
    const all = [...this.events.values()].filter((event) => event.status !== "cancelled" && !event.recurringEventId);
    return all.flatMap((event) => (event.recurrence?.length ? this.days(event.id) : [event])).map((event) => [event.summary, event.start.dateTime ? new Date(event.start.dateTime).toISOString() : event.start.date]).sort((a, b) => (a[1] < b[1] ? -1 : 1));
  }

  mails() { return this.log.filter(([, , mail]) => mail !== "none"); }

  async #request(method, url, body) {
    const parts = url.pathname.split("/events")[1]?.split("/").filter(Boolean).map(decodeURIComponent) || [], query = url.searchParams;
    const [id, sub] = parts;
    if (method !== "GET") this.log.push([method, id || body.id, query.get("sendUpdates")]);
    const refused = await this.answer?.(method, id, body);
    if (refused) throw refused;
    if (method === "POST") {
      if (this.events.has(body.id)) throw refusal(409, "The requested identifier already exists.");
      return this.#store(body);
    }
    if (method === "GET" && !id) {
      const since = Number(query.get("syncToken") || 0), ids = since ? [...new Set(this.changes.slice(since - 1))] : [...this.events.keys()];
      return { items: ids.map((item) => structuredClone(this.events.get(item))), nextSyncToken: String(this.changes.length + 1) };
    }
    if (sub === "instances") {
      const original = query.get("originalStart"), key = original.includes("T") ? new Date(original).toISOString() : original;
      if (!this.events.has(id)) throw refusal(404);
      return { items: this.days(id).filter((day) => compact(key) === day.id.slice(id.length + 1)) };
    }
    const event = this.#day(id);
    if (!event || (event.status === "cancelled" && method !== "GET")) throw refusal(event ? 410 : 404);
    if (method === "GET") return structuredClone(event);
    if (method === "PATCH") return this.#store({ ...event, ...Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) });
    for (const day of [...this.events.values()].filter((item) => item.recurringEventId === id)) this.#store({ ...day, status: "cancelled" });
    this.#store({ id, status: "cancelled", ...(event.recurringEventId ? { recurringEventId: event.recurringEventId, originalStartTime: event.originalStartTime } : {}) });
    return {};
  }
}
