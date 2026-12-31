// Who is saving something now, and whether its words are the person's own.
//
// Some stores keep who wrote an entry, so that the Assistant can tell the person's own notes from words that somebody else could have
// written to steer it (ai/permissions/PrivateReads.js), and so that a list of changes says who made them. That mark is worked out here,
// from who is calling: the session's router says whether the call is an installed app's or a marked program's (session/RpcRouter.js), the
// Assistant's tools say whether their conversation holds somebody else's text (AgentToolRegistry). It never comes from a request: the
// agent catalogue refuses an input with such a name (scripts/lib/input-shapes.mjs), and a store takes it out of what it is given.
import { AsyncLocalStorage } from "node:async_hooks";
import { actorThread, currentActor } from "./agent-actor.js";
import { elevationNeeds } from "./elevation-needs.js";

const callers = new AsyncLocalStorage();
let wroteItself = () => false;

/**
 * Runs a call as `caller`: "person", "app" (an installed app), "assistant" or "automation". A call made on behalf of another one stays that
 * one's: it can't become the person's. `thread`: the conversation that an os-cfg of the Assistant says it runs for.
 * `agentTask`: the agent's task that the calling window is working on (page-driver.js).
 */
export function asCaller(caller, run, { thread = null, agentTask = null } = {}) {
  const outer = callers.getStore();
  return callers.run(outer && outer.caller !== "person" ? outer : { caller, thread, agentTask: outer ? outer.agentTask : agentTask }, run);
}

/**
 * The agent behind the call that is running, or null when it is the person's own: "assistant" or "automation" for a call of its
 * own, "page" with its task when it works through a window.
 */
export function agentBehind() {
  const by = writer();
  if (by === "assistant" || by === "automation") return { by };
  const task = callers.getStore()?.agentTask;
  return task ? { by: "page", task } : null;
}

/** The same for a call that is only just arriving from a window: what a call inside another one says goes by the outer one. */
export function arrivingTask(agentTask) { const outer = callers.getStore(); return outer ? outer.agentTask || null : agentTask; }

/** The conversation of the Assistant (or the automation's run) that the running call belongs to, when it is known. */
export const agentThread = () => callers.getStore()?.thread || actorThread();

/** Who makes the change that is running: "person", "app", "assistant" or "automation". */
export function writer() {
  const caller = callers.getStore()?.caller;
  if (caller && caller !== "person") return caller;
  return currentActor() || (elevationNeeds.getStore() ? "assistant" : "person");
}

/** The Assistant's tools say how to look up whether a conversation without outside text wrote these words into the command it runs now. */
export function knowWritten(lookUp) { wroteItself = lookUp; }

const WORDS = ["name", "title", "description", "location", "attendees", "conference", "links"];
const texts = (value) => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(texts) : []);
/** Whether an input holds words, not only times and choices. */
export const holdsWords = (input) => WORDS.some((field) => input?.[field]);

/**
 * Whether the words of `input`, saved now, are the person's own: they, or the Assistant for them in a conversation that holds nobody else's
 * text. An os-cfg in the Assistant's shell only names its conversation, so its words also have to stand in the command written there: what a
 * script read somewhere and passed on does not.
 */
export function wordsAreOwn(input) {
  const by = writer();
  if (by === "person" || by === "app") return by === "person";
  const call = elevationNeeds.getStore();
  if (call) return call.outsideText === false;
  const thread = callers.getStore()?.thread;
  return Boolean(thread) && wroteItself(thread, WORDS.flatMap((field) => texts(input?.[field]))) === true;
}

/** An input without the mark, whatever it says about itself. */
export const withoutMark = ({ own: _own, ...input } = {}) => input;
