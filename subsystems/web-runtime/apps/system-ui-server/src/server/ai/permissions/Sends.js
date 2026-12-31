// Whether a change on this computer also sends something to other people. An event of an online calendar is
// kept here and, saved, mailed to everybody invited to it: the account sends the invitation, the new time or
// the new text by itself. So an operation is judged by what it is given, not by its class alone:
//
//   - a call that names people to invite sends to them, whichever operation and however deep the input is;
//   - so does a calendar file with invited people in it;
//   - a change of an event that already has guests sends to those guests, whatever it changes.
//
// The calendar then says whether a write really reaches the guests: one kept on this computer tells nobody, and an
// online one is quiet only when the person chose "none" and the account neither mails the guests nor shows them the
// event (`guestNotices` of its provider).
//
// Such a call is outward (AgentToolLoop._riskClass), on every route: a tool, an RPC, an app command, an os-cfg
// line. What can't be looked up counts as sent.
import { ANY_APP, commandsNamed, realOperations } from "./RealOperation.js";
import { osCfgCommand, osCfgLine } from "../commands/cli/osCfgCommand.js";

/** The names of an input that lists people who are told. A draft's "to" and a group's members are not. */
export const INVITED_INPUT = /^(?:attendees?|invitees?|invited|guests?|recipients?)$/iu;
const INVITED_IN_FILE = /^[ \t]*ATTENDEE[;:]/imu;

/**
 * The calendar's own operations: the event they change (`eventId`) or the calendar they add to (`calendarId`: null is the
 * default calendar of this computer, undefined is not known), and the person's choice about mailing the guests.
 */
const add = (calendarId, notifyAttendees) => ({ calendarId, notifyAttendees });
const change = (params) => ({ eventId: params?.eventId, notifyAttendees: params?.notifyAttendees, moves: Boolean(params?.patch?.calendarId ?? params?.calendarId) });
const CALENDAR = new Map(Object.entries({
  "rpc:CalendarRpc.createEvent": (params) => add(params?.calendarId || null, params?.notifyAttendees),
  "rpc:CalendarRpc.importIcs": (params) => add(params?.targetCalendarId || null, "none"),
  "rpc:CalendarRpc.updateEvent": change,
  "app:org.appmage.Calendar:calendar.event.create": (params) => add(params?.calendarId || undefined, params?.notifyAttendees ?? "none"),
  "app:org.appmage.Calendar:calendar.ics.import": (params) => add(params?.calendarId || undefined, "none"),
  "app:org.appmage.Calendar:calendar.event.update": (params) => change({ ...params, notifyAttendees: params?.notifyAttendees ?? "none" }),
}));

/** The os-cfg commands that make such a change, with the method each one calls. */
const CHANGING_COMMANDS = Object.freeze({ "calendar update": "CalendarRpc.updateEvent" });

const filled = (value) => (Array.isArray(value) ? value.some(filled) : value && typeof value === "object" ? Object.values(value).some(filled) : typeof value === "string" ? Boolean(value.trim()) : value === true || typeof value === "number");

/** Whether an input, at any depth, names people to invite. */
export function namesInvited(value) {
  if (typeof value === "string") return INVITED_IN_FILE.test(value.replace(/\r?\n[ \t]/gu, "")); // a long line goes on after a space
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([name, item]) => (INVITED_INPUT.test(name) ? filled(item) : namesInvited(item)));
}

/** Whether anybody but the person is invited to a stored event. */
const hasGuests = (event) => (event?.attendees || []).some((guest) => guest?.isSelf !== true);

/**
 * @param {(id: string) => Promise<object|null>} eventOf the stored event of an id, or null
 * @param {(change: {calendarId: string|null, notifyAttendees?: string}) => Promise<boolean>} reachesGuests whether a write
 *   to a calendar, with that choice, reaches guests (UnifiedCalendarService.reachesGuests)
 */
export async function sendsToPeople(toolName, args, { eventOf = async () => null, reachesGuests = async () => true } = {}) {
  for (const { id, params } of realOperations(toolName, args)) {
    const named = namesInvited(params);
    // A target may name no app, or another one: a command with the name of a calendar command is judged as that one.
    const write = commandsNamed(id, CALENDAR)[0]?.(params);
    const calendars = CALENDAR.has(id) || String(id).startsWith(`app:${ANY_APP}:`);
    if (!write || (named && !calendars)) {
      if (named) return true;
      continue;
    }
    let { calendarId } = write;
    if ("eventId" in write) {
      const event = await Promise.resolve(eventOf(String(write.eventId ?? ""))).catch(() => null);
      if (!event) return true;
      if (!named && !hasGuests(event)) continue;
      calendarId = write.moves ? undefined : event.calendarId || undefined;
    } else if (!named) continue;
    if (calendarId === undefined || (await Promise.resolve(reachesGuests({ calendarId, notifyAttendees: write.notifyAttendees })).catch(() => true)) !== false) return true;
  }
  return false;
}

/** The call an os-cfg line makes on an event that exists, for the same judgement; null for any other line. */
export function eventChangeOf(given) {
  const command = osCfgCommand(given);
  const name = command?.help ? "" : command?.path.join(" ") ?? "";
  const method = Object.hasOwn(CHANGING_COMMANDS, name) ? CHANGING_COMMANDS[name] : null;
  if (!method) return null;
  // Moving it (--cal) and not mailing the guests (--notify) count as they do in the os tool. A line the shell still
  // changes, or os-cfg would refuse, may say anything: a move, with the guests told.
  // There the event is only the first word after the command.
  const line = osCfgLine(given), argv = Array.isArray(given) ? given : given.argv;
  const read = !line.refused && !line.later ? line.input : { eventId: argv[1 + command.path.length], calendarId: "unknown" };
  return { method, params: { eventId: read.eventId ?? "", ...(read.notifyAttendees ? { notifyAttendees: read.notifyAttendees } : {}), ...(read.calendarId ? { patch: { calendarId: read.calendarId } } : {}) } };
}
