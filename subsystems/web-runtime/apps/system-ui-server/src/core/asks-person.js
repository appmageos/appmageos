// Calls that need a person's yes each time (`asksPerson` on the method), in one place for the session's router, the
// Assistant's tools and the catalogue. Called by the Assistant or an automation, a card names what will happen and to
// what, a person answers it, and the yes holds for that one call with those inputs. The person's own windows and
// terminal are not asked.
//
//   asksPerson: true
//   asksPerson: "app store install <appId>"          the os tool's command, named to a program that is refused
//   asksPerson: (params) => params.accept === true   only with these inputs
//   asksPerson: { command, when: (params) => ..., says: async (params, appServer, t) => t("...") }
//   asksPerson: { own: true, says }                  changes what the Assistant itself may do (see below)
//
// `says` is the sentence, in the person's language (`t`, desktop/serverText.js), of the card when the inputs alone don't tell (the text of a question, what is on a drive). It
// only reads. When it can't be told, nobody is asked and nothing is done.
//
// `own`: the Assistant asks for more rights for itself. Its card says what will no longer be asked, is answered only in
// the Assistant's window (not on a notification or a phone), and doesn't appear when somebody else's text is in the
// conversation, unless the person's own message of this turn speaks of it (ai/permissions/AsksPerson.js).

/** The declaration in one shape, or null when the method asks nobody. */
export function askOf(metadata) {
  const said = metadata?.asksPerson;
  if (!said) return null;
  if (typeof said === "function") return { when: said };
  if (typeof said === "string") return { command: said };
  return said === true ? {} : said;
}

/** Whether a call with these inputs asks. A condition that fails counts as yes. */
export function asksWith(metadata, params) {
  const ask = askOf(metadata);
  if (!ask) return false;
  if (!ask.when) return true;
  try { return ask.when(params ?? {}) !== false; } catch { return true; }
}

/** The os tool's command that asks, for a method that names none. */
export const askCommand = (method, command) => command || `do rpc:${method} {...}`;

/** What a program or a command line hears that wants the person's own yes. */
export const useOsTool = (command) => `The person says yes to this on a card, which a command line or a program can't show. Use the os tool's command by itself: ${command}.`;
export const NEEDS_YES = "A person has to say yes to this, for this one call with these inputs. Nothing was done.";
