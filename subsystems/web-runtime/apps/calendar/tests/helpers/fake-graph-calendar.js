// Calendars for the fake Microsoft of system-ui-server's tests: events, series with changed and cancelled days, versions, and who
// is mailed. It does what Graph's documentation says, also the parts that hurt: a new rule or start forgets a series' changed days.
import "../../../system-ui-server/src/server/accounts/calendars/zoneNames.js"; // brings Temporal, from the package of the server

const ZONES = { UTC: "UTC", "W. Europe Standard Time": "Europe/Berlin", "India Standard Time": "Asia/Kolkata", "Eastern Standard Time": "America/New_York" };
const NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"], INDEX = ["first", "second", "third", "fourth"];
const refusal = (status, code, message = code) => ({ status, json: { error: { code, message } } });
const day = (date) => Temporal.PlainDate.from(date);
const instant = (time) => (ZONES[time.timeZone] ? Temporal.PlainDateTime.from(time.dateTime).toZonedDateTime(ZONES[time.timeZone]).epochMilliseconds : NaN);
const asUtc = (ms) => ({ dateTime: new Date(ms).toISOString().replace("Z", "0000"), timeZone: "UTC" });

export function graphCalendar(ms, { pageSize = 3 } = {}) {
  const events = new Map(), graph = { events, mails: [], calendarId: "cal=1", pageSize };
  let version = 0, count = 0;
  const touch = (event) => Object.assign(event, { changeKey: `ck${version += 1}`, lastModifiedDateTime: "2031-01-01T00:00:00Z" });
  const others = (event) => (event.attendees || []).filter((guest) => guest.emailAddress.address !== ms.me.mail);

  const dates = ({ recurrence: { pattern, range } }) => {
    const out = [], first = day(range.startDate), last = range.type === "endDate" ? day(range.endDate) : first.add({ years: 1 });
    const index = (date) => (pattern.index === "last" ? date.day + 7 > date.daysInMonth : Math.ceil(date.day / 7) === INDEX.indexOf(pattern.index) + 1);
    const fits = {
      daily: (date) => first.until(date).days % pattern.interval === 0, weekly: (date) => pattern.daysOfWeek.includes(NAMES[date.dayOfWeek - 1]) && Math.floor((first.until(date).days + first.dayOfWeek - 1) / 7) % pattern.interval === 0,
      absoluteMonthly: (date) => date.day === Math.min(pattern.dayOfMonth, date.daysInMonth), relativeMonthly: (date) => pattern.daysOfWeek.includes(NAMES[date.dayOfWeek - 1]) && index(date),
    }[pattern.type];
    for (let date = first; Temporal.PlainDate.compare(date, last) <= 0 && out.length < (range.numberOfOccurrences || 1000); date = date.add({ days: 1 })) if (fits(date)) out.push(date.toString());
    return out;
  };
  /** The days of a series, changed ones with their own fields, without the cancelled. */
  const days = (event) => dates(event).filter((date) => !event.cancelled.has(date)).map((date) => {
    const at = (time) => { const wall = Temporal.PlainDateTime.from(time.dateTime); return { dateTime: day(date).toPlainDateTime(wall.toPlainTime()).toString(), timeZone: time.timeZone }; };
    const start = at(event.start), length = instant(event.end) - instant(event.start), own = event.changed.get(date), { recurrence: _rule, changed: _changed, cancelled: _cancelled, transactionId: _transaction, ...rest } = event;
    return { ...rest, start, end: asUtc(instant(start) + length), ...own, id: `${event.id}_${date}`, seriesMasterId: event.id, type: own ? "exception" : "occurrence", originalStart: new Date(instant(start)).toISOString(), occurrenceId: `OID.${event.id}.${date}` };
  });
  const named = (id) => { if (events.has(id)) return { event: events.get(id) }; const [master, date] = [id.slice(0, id.lastIndexOf("_")), id.slice(id.lastIndexOf("_") + 1)], event = events.get(master); return event?.recurrence && days(event).some((item) => item.id === id) ? { event, date } : null; };
  const shown = (event, whole = false) => {
    const { changed, cancelled, transactionId: _transaction, ...rest } = event;
    return { ...rest, "@odata.etag": `W/"${event.changeKey}"`, type: event.type || (event.recurrence ? "seriesMaster" : "singleInstance"), start: asUtc(instant(event.start)), end: asUtc(instant(event.end)), originalStartTimeZone: event.originalStartTimeZone || event.start.timeZone, originalEndTimeZone: event.originalEndTimeZone || event.end.timeZone,
      ...(whole && event.recurrence ? { cancelledOccurrences: [...cancelled].map((date) => `OID.${event.id}.${date}`), exceptionOccurrences: days(event).filter((item) => item.type === "exception").map((item) => shown(item)) } : {}) };
  };
  const fault = (body) => {
    if ([body.start, body.end].some((time) => time && !ZONES[time.timeZone])) return refusal(400, "TimeZoneNotSupportedException");
    if (body.isAllDay && [body.start, body.end].some((time) => !time.dateTime.includes("T00:00:00"))) return refusal(400, "ErrorInvalidRequest", "The Event.Start property for an all-day event needs to be set to midnight.");
    return body.recurrence && body.start && body.recurrence.range.startDate !== body.start.dateTime.slice(0, 10) ? refusal(400, "ErrorPropertyValidationFailure") : null;
  };

  /** Somebody makes an event at Microsoft itself. */
  graph.put = (fields) => { const id = `ev${count += 1}`; events.set(id, touch({ id, subject: "Event", body: { contentType: "text", content: "" }, location: { displayName: "" }, isAllDay: false, isOrganizer: true, organizer: { emailAddress: { address: ms.me.mail, name: "Me" } }, attendees: [], responseStatus: { response: "organizer" }, showAs: "busy", sensitivity: "normal", isReminderOn: false, reminderMinutesBeforeStart: 15, changed: new Map(), cancelled: new Set(), ...fields })); return id; };
  graph.edit = (id, fields) => { const { event, date } = named(id); if (date) event.changed.set(date, { ...event.changed.get(date), ...fields }); else Object.assign(event, fields); touch(event); };
  /** What a person sees at Microsoft: [title, start] of every event and day. */
  graph.shown = () => [...events.values()].flatMap((event) => (event.recurrence ? days(event) : [event])).map((event) => [event.subject, event.isAllDay ? event.start.dateTime.slice(0, 10) : new Date(instant(event.start)).toISOString()]).sort((a, b) => (a[1] < b[1] ? -1 : 1));

  ms.route("GET", /^me\/calendars$/u, () => ({ json: { value: [{ id: graph.calendarId, name: "Calendar", isDefaultCalendar: true, canEdit: true, hexColor: "" }, { id: "birthdays", name: "Birthdays", canEdit: false, hexColor: "#112233" }] } }));
  ms.route("GET", /^me\/calendars\/([^/]+)\/events$/u, ({ match, url }) => {
    const query = url.searchParams, filter = /value eq '([^']+)'/u.exec(query.get("$filter") || "")?.[1];
    const all = match[1] === graph.calendarId ? [...events.values()].filter((event) => !filter || event.singleValueExtendedProperties?.some((item) => item.value === filter)) : [], from = Number(query.get("$skip") || 0);
    const next = new URL(url.pathname + url.search, ms.origin); next.searchParams.set("$skip", from + graph.pageSize);
    return { json: { value: all.slice(from, from + graph.pageSize).map((event) => shown(event)), ...(all.length > from + graph.pageSize ? { "@odata.nextLink": next.href } : {}) } };
  });
  ms.route("GET", /^me\/calendars\/[^/]+\/events\/([^/]+)$/u, ({ match }) => (graph.events.has(match[1]) ? { json: { id: match[1] } } : undefined));
  ms.route("GET", /^me\/events\/([^/]+)$/u, ({ match }) => {
    const found = named(match[1]);
    return found && { json: found.date ? shown(days(found.event).find((item) => item.id === match[1])) : shown(found.event, true) };
  });
  ms.route("GET", /^me\/events\/([^/]+)\/instances$/u, ({ match, url }) => {
    const event = events.get(match[1]), [from, to] = ["startDateTime", "endDateTime"].map((name) => Date.parse(`${url.searchParams.get(name)}Z`));
    return event?.recurrence ? { json: { value: days(event).filter((item) => instant(item.start) < to && instant(item.end) > from).map((item) => shown(item)) } } : null;
  });
  ms.route("POST", /^me\/calendars\/([^/]+)\/events$/u, ({ json }) => {
    const wrong = fault(json);
    if (wrong) return wrong;
    const id = graph.put({ ...json });
    if (others(json).length) graph.mails.push("invitation");
    return { status: 201, json: shown(events.get(id)) };
  });
  ms.route("PATCH", /^me\/events\/([^/]+)$/u, ({ match, json }) => {
    const found = named(match[1]), wrong = fault(json);
    if (!found || wrong) return wrong;
    const { event, date } = found;
    if (date) event.changed.set(date, { ...event.changed.get(date), ...json });
    else { Object.assign(event, json); if (json.recurrence || json.start) { event.changed.clear(); event.cancelled.clear(); } }
    touch(event);
    if (others(event).length) graph.mails.push("update");
    return { json: date ? shown(days(event).find((item) => item.id === match[1])) : shown(event) };
  });
  ms.route("DELETE", /^me\/events\/([^/]+)$/u, ({ match }) => {
    const found = named(match[1]);
    if (!found) return null;
    if (found.date) { found.event.changed.delete(found.date); found.event.cancelled.add(found.date); touch(found.event); } else events.delete(match[1]);
    if (found.event.isOrganizer && others(found.event).length) graph.mails.push("cancellation");
    return { status: 204 };
  });
  ms.route("POST", /^me\/events\/([^/]+)\/(accept|tentativelyAccept|decline)$/u, ({ match, json }) => {
    const found = named(match[1]);
    if (!found || found.event.isOrganizer) return refusal(400, "ErrorInvalidRequest", "You can't respond to this meeting because you're the meeting organizer.");
    const responseStatus = { response: { accept: "accepted", tentativelyAccept: "tentativelyAccepted", decline: "declined" }[match[2]] };
    if (json.sendResponse) graph.mails.push(match[2]);
    if (match[2] === "decline") { if (found.date) found.event.cancelled.add(found.date); else events.delete(match[1]); } else if (found.date) found.event.changed.set(found.date, { ...found.event.changed.get(found.date), responseStatus }); else found.event.responseStatus = responseStatus;
    touch(found.event);
    return { status: 202 };
  });
  return graph;
}
