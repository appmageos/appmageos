// A guide for the Assistant never shows a command line for a call that wants the person's own yes: such a line is refused
// for it (system-ui-server's ai/permissions/AsksPerson.js). It names the os tool's command instead, without "os-cfg".
import { lineAsksPerson } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/ai/permissions/AsksPerson.js";

/** The lines of a guide that show such a command: ["os-cfg workflow approve x", ...]. `methods` is the catalogue's RPC list. */
export async function linesThatAskPerson(text, methods) {
  const declared = new Map(methods.map((method) => [`rpc:${method.id}`, method]));
  const found = [];
  for (const [line] of String(text).matchAll(/\bos-cfg\s[^`\n]*/gu)) if (await lineAsksPerson(line, { declarationOf: async (id) => declared.get(id) })) found.push(line.trim());
  return found;
}
