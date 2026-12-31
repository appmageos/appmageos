// The calendars of a CalDAV account (RFC 4791, sync by RFC 6578, invitations by RFC 6638), for the providers that have one.
// An event here is a calendar object at the server; its `providerEventId` is the object's path, and that of a day changed on its own
// the path, "#" and the original start.
import { DAV_NAMESPACES as NS, DavClient, findPrincipal, notFound, propfind, versionOf, xmlText } from "../dav/DavClient.js";
import { RecurrenceEngine } from "../../calendar/RecurrenceEngine.js";
import { decoded } from "../dav/contentLines.js";
import { IcsDocument } from "./icsDocument.js";
import { zoneNamed } from "./zoneNames.js";

const LIST_PROPS = ["d:resourcetype", "d:displayname", "d:current-user-privilege-set", "d:supported-report-set", "c:calendar-description", "c:calendar-timezone", "c:supported-calendar-component-set", "ical:calendar-color"];
const PER_READ = 50;
const CHANGE_TRIES = 4;
const ACCOUNT_MS = 10 * 60 * 1000;

const gone = (message = "The account no longer has this event") => Object.assign(new Error(message), { status: 404 });
/** An answer about one object that asking again won't change: it is there, and this account doesn't get it. */
const withheld = (error) => error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
const split = (id) => { const at = id.indexOf("#"); return at < 0 ? [id, null] : [id.slice(0, at), id.slice(at + 1)]; };

export class CalDavCalendars {
  /** @param {(serverUrl: string) => string[]} places where to look for the account's calendars, first to last */
  constructor({ places = (serverUrl) => [serverUrl, new URL("/.well-known/caldav", serverUrl).href, new URL("/", serverUrl).href], log = null } = {}) {
    this.places = places;
    this.log = log;
    this.accounts = new Map();
  }

  /** The person at the server: { homes, self (their addresses), mails (the server sends the invitations) }. */
  async #account(client, credentials) {
    const name = `${credentials.serverUrl}\n${credentials.username}\n${client.auth}`, known = this.accounts.get(name);
    if (known && Date.now() - known.at < ACCOUNT_MS) return known;
    const principal = await findPrincipal(client, this.places(credentials.serverUrl), "No calendars were found at this address");
    const [who] = await client.multi("PROPFIND", principal, propfind("c:calendar-home-set", "c:calendar-user-address-set"));
    const homes = who?.props.at("c:calendar-home-set")?.all("d:href").map((node) => client.url(node.text.trim(), client.url(principal)).href) || [];
    if (!homes.length) throw Object.assign(new Error("This account has no calendars at the server"), { status: 404 });
    const self = (who.props.at("c:calendar-user-address-set")?.all("d:href") || []).map((node) => node.text.trim()).filter((address) => /^mailto:/iu.test(address)).map((address) => decoded(address.slice(7)));
    if (!self.length && /^[^\s@]+@[^\s@]+$/u.test(credentials.username)) self.push(credentials.username);
    const options = await client.request("OPTIONS", homes[0]).catch((error) => { if (notFound(error)) return null; throw error; });
    const account = { homes, self, mails: /\bcalendar-auto-schedule\b/iu.test(String(options?.headers.dav || "")), at: Date.now() };
    this.accounts.set(name, account);
    return account;
  }

  async fetchCalendars(credentials) {
    const client = new DavClient(credentials), { homes, mails } = await this.#account(client, credentials);
    const items = (await Promise.all(homes.map((home) => client.multi("PROPFIND", home, propfind(...LIST_PROPS), "1")))).flat();
    return items.filter(({ props }) => props.at("d:resourcetype", "c:calendar")).filter(({ props }) => {
      const kinds = props.at("c:supported-calendar-component-set")?.all("c:comp").map((node) => node.attributes.name?.toUpperCase()) || [];
      return !kinds.length || kinds.includes("VEVENT");
    }).map(({ href, props }, index) => {
      const granted = props.at("d:current-user-privilege-set")?.all("d:privilege").flatMap((node) => node.children.map((child) => child.name));
      const may = (...names) => !granted || granted.some((name) => ["d:all", ...names].includes(name));
      const add = may("d:write", "d:write-content", "d:bind"), change = may("d:write", "d:write-content"), remove = may("d:write", "d:unbind");
      const color = /^#[0-9a-f]{6}/iu.exec(props.value("ical:calendar-color"))?.[0];
      return {
        providerCalendarId: href, name: props.value("d:displayname") || decoded(href.split("/").filter(Boolean).at(-1) || "Calendar"), description: props.value("c:calendar-description") || null,
        timezone: zoneNamed(/^TZID:(.+)$/mu.exec(props.value("c:calendar-timezone"))?.[1]) || "UTC", color: color || "#0082c9", foregroundColor: "#ffffff", isPrimary: index === 0, isVisible: true, isHidden: false, accessRole: add && change ? "owner" : "reader",
        capabilities: { read: true, create: add, update: change, delete: remove, respondToInvites: change, inviteAttendees: change, recurrence: change, editOccurrence: change, editFollowingOccurrences: change, reminders: true, conferenceLinks: true, createConference: false, attachments: false, freeBusy: true, specialEventTypes: ["default"],
          mailsGuests: mails },
      };
    });
  }

  /**
   * What changed since `cursor`, or everything. `replacedSeries` are the objects sent as a whole: a changed day of one of them that
   * isn't in `events` is no longer changed at the server. `listed`, when given, names every object there is. `unread` are the objects that are there and couldn't be read: they stay as they are.
   */
  async fetchCalendarEvents(credentials, calendarId, cursor = null, _onTokenRefreshed = null, { pageToken = null } = {}) {
    const client = new DavClient(credentials), { self } = await this.#account(client, credentials);
    const changes = await client.changes(calendarId, pageToken || cursor);
    if (changes.everything) this.log?.warn("Calendar sync mark expired, reading everything");
    const { objects, gone: missing, unread } = await this.#read(client, calendarId, changes.changed, self);
    const removed = [...changes.removed, ...missing];
    const events = [...objects].flatMap(([, { events: own }]) => own);
    for (const href of [...removed, ...[...objects].filter(([, { document }]) => !document).map(([href]) => href)]) events.push({ providerEventId: href, status: "cancelled", deletedAt: new Date().toISOString() });
    return { events, replacedSeries: [...removed, ...objects.keys()], unread, listed: changes.listed, nextSyncToken: changes.more ? null : changes.mark, nextPageToken: changes.more ? changes.mark : null, isFullResync: changes.everything };
  }

  /**
   * The objects as they are now: { objects: path → { document (null when it holds no event), etag }, gone, unread }. Only the server's own
   * "not found" means gone: what the answer leaves out, or has no content for, is asked for by itself.
   */
  async #read(client, calendarId, hrefs, self) {
    const objects = new Map(), gone = [], unread = [];
    for (let from = 0; from < hrefs.length; from += PER_READ) {
      const asked = hrefs.slice(from, from + PER_READ);
      const items = await client.multi("REPORT", calendarId, `<c:calendar-multiget ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop>${asked.map((href) => `<d:href>${xmlText(href)}</d:href>`).join("")}</c:calendar-multiget>`);
      const answers = new Map(items.map((item) => [item.href, item]));
      for (const href of asked) {
        const item = answers.get(href);
        let text = item?.props.at("c:calendar-data")?.text, etag = item?.props.value("d:getetag");
        if (!text) {
          try {
            const alone = await client.request("GET", href, { headers: { Accept: "text/calendar" } });
            text = alone.text; etag = alone.headers.etag || null;
          } catch (error) {
            if ([404, 410].includes(error.status)) { gone.push(href); continue; }
            if (!withheld(error)) throw error;
          }
        }
        let document = null, events = null;
        // One event that can't be taken apart stops neither the others nor the calendar.
        try { if (!IcsDocument.unreadable(text || "")) { document = IcsDocument.parse(text, self); events = document?.toCanonical(href, etag) || []; } } catch { events = null; }
        if (!events) { unread.push(href); this.log?.warn("An event of the calendar can't be read and stays as it is here", { status: item?.status ?? null }); }
        else objects.set(href, { document, etag, events });
      }
    }
    return { objects, gone, unread };
  }

  /** One event, or one day of a series ({ seriesId, key }), as it is at the server now; null when it isn't there any more. */
  async fetchCalendarEvent(credentials, _calendarId, where) {
    const client = new DavClient(credentials), { self } = await this.#account(client, credentials), [href, key] = where.seriesId ? [where.seriesId, where.key] : split(where);
    const found = await this.#get(client, href, self).catch((error) => { if ([404, 410].includes(error.status)) return null; throw error; });
    if (!found) return null;
    const [first, ...others] = found.document.toCanonical(href, found.etag), all = [first, ...others].filter(Boolean);
    const event = key ? all.find((item) => item.providerEventId === `${href}#${key}`) || this.#plainDay(all.find((item) => item.isRecurringMaster), href, key) : first;
    return !event || event.deletedAt ? null : event;
  }

  /** A day of a series that has no change of its own, as its rule makes it. */
  #plainDay(series, href, key) {
    const at = key.includes("T") ? key : `${key}T00:00:00.000Z`, day = series && RecurrenceEngine.expandMasterOccurrences(series, at, at).find((item) => (item.startAtUtc || item.startDate) === key);
    if (!day) return null;
    const { id: _id, occurrenceId: _occurrence, masterEventId: _master, isOccurrence: _is, isException: _exception, ...event } = day;
    return { ...event, providerEventId: `${href}#${key}`, appmageEventId: null, recurrence: null, isRecurringMaster: false, isRecurrenceException: true, recurringParentProviderId: href, ...(key.includes("T") ? { originalStartAt: key } : { originalStartDate: key }) };
  }

  async #get(client, href, self) {
    const { text, headers } = await client.request("GET", href, { headers: { Accept: "text/calendar" } });
    if (IcsDocument.unreadable(text)) throw Object.assign(new Error("The server's copy of this event can't be read"), { status: 422 });
    const document = IcsDocument.parse(text, self);
    if (!document) throw gone();
    return { document, etag: headers.etag || null };
  }

  /**
   * Reads an object, changes it and puts it back, unless somebody else changed it meanwhile: then once more on what is there now, so
   * only what `change(document)` writes is different. It returns "same" to leave the object, "remove" to take it away.
   */
  async #change(client, href, self, change) {
    for (let attempt = 1; ; attempt += 1) {
      const { document, etag } = await this.#get(client, href, self), wanted = change(document), match = etag ? { "If-Match": versionOf(etag) } : {};
      if (wanted === "same") return etag;
      try {
        if (wanted === "remove") { await client.request("DELETE", href, { headers: match }); return null; }
        return await this.#put(client, href, document, match);
      } catch (error) { if (error.status !== 412 || attempt === CHANGE_TRIES) throw error; }
    }
  }

  async #put(client, href, document, headers) {
    const { headers: answer } = await client.request("PUT", href, { body: document.toString(), headers: { "Content-Type": "text/calendar; charset=utf-8", ...headers } });
    // A server that stored something else than was sent gives no version (RFC 4791, 5.3.4).
    return answer.etag || (await client.multi("PROPFIND", href, propfind("d:getetag")))[0]?.props.value("d:getetag") || null;
  }

  async createCalendarEvent(credentials, calendarId, event) {
    const client = new DavClient(credentials), { self } = await this.#account(client, credentials);
    const href = client.short(client.url(`${calendarId.replace(/\/?$/u, "/")}${encodeURIComponent(event.id)}.ics`));
    const document = IcsDocument.create(event.icalUid || event.id, self);
    document.apply(document.master ?? document.events[0], event);
    try { return { providerEventId: href, providerEtag: await this.#put(client, href, document, { "If-None-Match": "*" }) }; }
    catch (error) {
      if (error.status !== 412) throw error;
      // Sent before, and the answer was lost: the object is there already.
      return { providerEventId: href, providerEtag: (await this.#get(client, href, self)).etag };
    }
  }

  /** Runs `change(document, part)` on the event `id` names, or on one of its days. */
  async #changeEvent(credentials, id, change) {
    const client = new DavClient(credentials), { self } = await this.#account(client, credentials), [href, key] = split(id);
    const etag = await this.#change(client, href, self, (document) => {
      const part = key ? document.ownDay(key) : document.master || document.events[0];
      if (!part) throw gone("The account no longer has this day of the event");
      return change(document, part);
    });
    return { providerEventId: id, providerEtag: etag };
  }

  updateCalendarEvent(credentials, _calendarId, id, patch, _scope = "event", _onTokenRefreshed = null, { guestsBefore = null } = {}) {
    return this.#changeEvent(credentials, id, (document, part) => { document.apply(part, patch, guestsBefore); });
  }

  async deleteCalendarEvent(credentials, _calendarId, id, _onTokenRefreshed = null, { notifyAttendees } = {}) {
    const client = new DavClient(credentials), { self } = await this.#account(client, credentials), [href, key] = split(id);
    if (!key) return void await client.request("DELETE", href, { headers: notifyAttendees === "none" ? { "Schedule-Reply": "F" } : {} });
    await this.#change(client, href, self, (document) => {
      if (!document.removeDay(key)) return "same"; // not in the series any more
      return document.events.length ? undefined : "remove";
    });
  }

  respondCalendarEvent(credentials, _calendarId, id, response) {
    return this.#changeEvent(credentials, id, (document, part) => {
      if (!document.answer(part, response)) throw Object.assign(new Error("This account is not a guest of the event"), { status: 400 });
      // An answer for all days is one for those that were changed on their own too.
      if (!id.includes("#")) for (const day of document.events) if (day !== part) document.answer(day, response);
    });
  }

  updateCalendarOccurrence(credentials, calendarId, { seriesId, key }, patch, onTokenRefreshed = null, told = {}) { return this.updateCalendarEvent(credentials, calendarId, `${seriesId}#${key}`, patch, "event", onTokenRefreshed, told); }
  deleteCalendarOccurrence(credentials, calendarId, { seriesId, key }) { return this.deleteCalendarEvent(credentials, calendarId, `${seriesId}#${key}`); }
  respondCalendarOccurrence(credentials, calendarId, { seriesId, key }, response) { return this.respondCalendarEvent(credentials, calendarId, `${seriesId}#${key}`, response); }
}
