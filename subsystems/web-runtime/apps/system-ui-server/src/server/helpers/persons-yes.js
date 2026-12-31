// The yes a person gave on a card, on its way to the one call it was given for. The tool that runs the approved call
// puts it in (AgentToolRegistry.execute); the session's router looks for it before a method that asks a person runs
// (core/asks-person.js). It holds for this method with exactly these inputs, once: a call that went through used it up.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";

const store = new AsyncLocalStorage();

/** Runs fn with a person's yes to this one call. */
export const withPersonsYes = ({ method, params = {} }, fn) => store.run({ method, params: structuredClone(params), used: false }, fn);

/** The yes for this call, or null. `use()` it when the call is made, `giveBack()` when the call failed. */
export function personsYes(method, params = {}) {
  const yes = store.getStore();
  if (!yes || yes.used || yes.method !== method || !isDeepStrictEqual(yes.params, params ?? {})) return null;
  return { use: () => { yes.used = yes.running = true; }, giveBack: () => { yes.used = yes.running = false; }, done: () => { yes.running = false; } };
}

/** Whether a service now carries out this very method for the Assistant after a person's yes. */
export const personAgreed = (method) => { const yes = store.getStore(); return yes?.running === true && yes.method === method; };
