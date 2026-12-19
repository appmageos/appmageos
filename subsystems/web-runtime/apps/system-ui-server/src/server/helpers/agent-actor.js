// Who is driving the UI right now: a person (or a developer's CLI) or the Assistant.
//
// A control marked human-only (an approval: "Allow <computer> to sync?", a permission prompt,
// a consent) must be clicked by the person. The Assistant's tool calls run inside
// runAsAgent(), so everything they reach -- in-process services and nested RPCs alike -- sees
// currentActor() === "assistant" (or "automation" for a stored workflow run). The check is made
// where the click is dispatched (UiControllerService and the page's UiController), never by the
// page deciding for itself. A developer's os-cfg run by hand has no actor and keeps working.
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage();

export const HUMAN_ONLY_MESSAGE = "This needs the person to click it themselves; the Assistant can't press approval controls. Tell them where it is.";

/** Run fn as the given non-human actor ("assistant" or "automation"). */
export function runAsAgent(fn, actor = "assistant") {
  return store.run({ actor }, fn);
}

/** "assistant", "automation", or null for a person or a developer's CLI. */
export function currentActor() {
  return store.getStore()?.actor || null;
}

/** An actor sent by a caller (an RPC context from the Assistant's sandboxed os-cfg). Only narrows. */
export function actorFrom(value) {
  return value === "assistant" || value === "automation" ? value : null;
}

export function humanOnlyError(id) {
  const error = new Error(`${id ? `${id}: ` : ""}${HUMAN_ONLY_MESSAGE}`);
  error.code = "HUMAN_ONLY";
  return error;
}
