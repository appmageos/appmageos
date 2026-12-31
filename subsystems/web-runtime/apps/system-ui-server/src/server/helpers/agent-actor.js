// Who is driving the UI right now: a person (or a developer's CLI) or the Assistant.
//
// A control marked human-only (an approval: "Allow <computer> to sync?", a permission prompt,
// a consent) must be clicked by the person. The Assistant's tool calls run inside
// runAsAgent(), so everything they reach -- in-process services and nested RPCs alike -- sees
// currentActor() === "assistant" (or "automation" for a stored workflow run). The check is made
// where the click is dispatched (UiControllerService and the page's UiController), never by the
// page deciding for itself. A developer's os-cfg run by hand has no actor and keeps working.
import { AsyncLocalStorage } from "node:async_hooks";
import { personAgreed } from "./persons-yes.js";

const store = new AsyncLocalStorage();

export const HUMAN_ONLY_MESSAGE = "This needs the person to click it themselves; the Assistant can't press approval controls. Tell them where it is.";

/** Run fn as the given non-human actor ("assistant" or "automation"). */
export function runAsAgent(fn, actor = "assistant", { thread = null } = {}) {
  return store.run({ actor, thread }, fn);
}

/** The conversation or run the actor works in, when it said so. */
export function actorThread() { return store.getStore()?.thread || null; }

/** One name for a conversation of the Assistant or a run of an automation; null without one. A tool call's scope says both. */
export const taskOfScope = (scope) => (scope?.threadId ? `${scope.actor === "automation" ? "automation" : "assistant"}:${scope.threadId}` : null);
/** The same for the tool call that is running here. A program that only says which conversation it runs for has none. */
export const currentTask = () => taskOfScope({ actor: currentActor(), threadId: currentActor() && actorThread() });

/** "assistant", "automation", or null for a person or a developer's CLI. */
export function currentActor() {
  return store.getStore()?.actor || null;
}

/** An actor sent by a caller (an RPC context from the Assistant's sandboxed os-cfg). Only narrows. */
export function actorFrom(value) {
  return value === "assistant" || value === "automation" ? value : null;
}

/** Refuses the Assistant and automations, unless a person has just said yes to this very call on its card. */
export function refuseAgentWithoutYes(method) {
  if (currentActor() && !personAgreed(method)) throw humanOnlyError(method);
}

export function humanOnlyError(id) {
  const error = new Error(`${id ? `${id}: ` : ""}${HUMAN_ONLY_MESSAGE}`);
  error.code = "HUMAN_ONLY";
  return error;
}

/** Losing changes that were never sent to an account is the person's own yes, in Settings or their own terminal. */
export function losesUnsentError() {
  return Object.assign(new Error("Only the person can agree to lose changes that were never sent to the account. Nothing was removed. Tell them how many there are; Remove in Settings › Online Accounts asks them and can send the changes first."), { code: "HUMAN_ONLY" });
}
