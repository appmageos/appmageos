// Notifications show the person's mail, chats and calls by name. When the Assistant reads them after somebody else's
// text came into the conversation, the ones of a kind the person did not ask for are left out, and the answer says how
// many (PrivateReads.js has the rule). Asking for the notifications themselves asks for all of them. A caller of the
// Assistant's whose conversation is not known counts as one that was asked for nothing. A workflow's run gets the kinds the person approved for it (WorkflowReads.js). The person's own pages always
// get all of them.
import { actorFrom, currentActor } from "../../helpers/agent-actor.js";
import { currentThread } from "../../helpers/settings-history.js";
import { SENDER } from "../../helpers/notification-sender.js";

const APPS = Object.freeze({ "org.appmage.Mail": "mail", "org.appmage.Chat": "chats", "org.appmage.Phone": "calls" });
// By the first part of the category: other programs send the standard ones ("email.arrived", "im.received").
const CATEGORIES = Object.freeze({ mail: "mail", email: "mail", chat: "chats", im: "chats", call: "calls", "incoming-call": "calls", "missed-call": "calls", "agent-call": "calls",
  terminal: "terminal", "web-page": "other" });
// What a program of another maker says about the computer, not about the person.
const ABOUT_THE_COMPUTER = new Set(["device", "network", "transfer"]);

/**
 * What of the person's a notification shows: "mail", "chats", "calls", "terminal", "other" (another program or a web
 * page that does not say what it is about), or null.
 */
export function kindOfNotification(item) {
  const category = String(item?.category ?? "").toLowerCase().split(".")[0];
  if (Object.hasOwn(CATEGORIES, category)) return CATEGORIES[category];
  if (Object.hasOwn(APPS, item?.appId ?? "")) return APPS[item.appId];
  return [SENDER.APP, SENDER.BUS].includes(item?.from) && !ABOUT_THE_COMPUTER.has(category) ? "other" : null;
}

/**
 * The conversation of the Assistant's that reads, or null for the person: { thread, steers(kind) }. `trailOf(threadId)`:
 * what a conversation has read and was asked for (Destinations.js AddressTrail).
 */
export function readerOf(context, trailOf) {
  const actor = currentActor() || actorFrom(context?.actor);
  const thread = currentThread() || (actor && context?.thread) || null;
  if (!thread && !actor) return null;
  const trail = thread ? trailOf(thread) : null;
  return { thread, steers: (kind) => !trail || Boolean(trail.steers(kind)), askedForNotifications: Boolean(trail?.asked.has("notifications")) };
}

/** The notifications an answer may show: { shown, left }. `left` is null, or { leftOut: { mail: 2 }, note } to say what is missing. */
export function notificationsFor(items, { context = {}, trailOf = () => null } = {}) {
  const reader = readerOf(context, trailOf);
  const leftOut = {};
  const shown = reader && !reader.askedForNotifications ? items.filter((item) => {
    // One a workflow made may repeat what the workflow read.
    const kind = [kindOfNotification(item), ...(item.holds || [])].find((one) => one && reader.steers(one));
    if (!kind) return true;
    leftOut[kind] = (leftOut[kind] || 0) + 1;
    return false;
  }) : items;
  if (!Object.keys(leftOut).length) return { shown, left: null };
  return { shown, left: { leftOut, note: "These notifications were left out, because the person did not ask for them (other: from another program or a web page). Say how many, and ask whether to read them." } };
}

/** The Assistant's helpers without the calls of other conversations, which say who was called and why, in the same way. */
export function helpersFor(agents, { context = {}, trailOf = () => null } = {}) {
  const reader = readerOf(context, trailOf);
  if (!reader?.steers("calls")) return { agents };
  const shown = agents.filter((agent) => agent.kind !== "call" || (reader.thread && [agent.rootThreadId, agent.parentThreadId, agent.childThreadId].includes(reader.thread)));
  const calls = agents.length - shown.length;
  return { agents: shown, ...(calls ? { leftOut: { calls }, note: `${calls} from phone calls of other conversations left out: the person did not ask for their calls. Say so if it matters.` } : {}) };
}
