const CALLS = ["fetchCalendars", "fetchCalendarEvents", "fetchCalendarEvent", "createCalendarEvent", "updateCalendarEvent", "deleteCalendarEvent", "respondCalendarEvent", "updateCalendarOccurrence", "deleteCalendarOccurrence", "respondCalendarOccurrence"];
/** The account tells the guests about every change, and can't be asked to keep one quiet. */
const NOTICES = Object.freeze({ choices: Object.freeze({ all: "all" }), quietReachesGuests: true });

/** Gives an account's provider the calendars that `calendars` reads and writes; returns them. */
export function provideCalendars(provider, calendars) {
  for (const name of CALLS) provider[name] = (...args) => calendars[name](...args);
  provider.guestNotices = NOTICES;
  return calendars;
}
