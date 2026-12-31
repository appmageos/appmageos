/** The question of a private read, translated: what was read before it, and what the Assistant wants to read now
 * (server: ai/permissions/PrivateReads.js). `t(text, vars)` is the app's translator. */
const WANTS = {
  mail: "After reading {{source}}, the Assistant wants to read your mail.",
  chats: "After reading {{source}}, the Assistant wants to read your chats.",
  calls: "After reading {{source}}, the Assistant wants to read your calls.",
  clipboard: "After reading {{source}}, the Assistant wants to read your clipboard.",
  terminal: "After reading {{source}}, the Assistant wants to read what is in your Terminal.",
  notifications: "After reading {{source}}, the Assistant wants to read your notifications.",
  history: "After reading {{source}}, the Assistant wants to read your browsing history.",
};
// What an approved workflow reads by itself (server: ai/permissions/WorkflowReads.js).
const THINGS = { mail: "your mail", chats: "your chats", calls: "your calls", clipboard: "your clipboard", terminal: "the Terminal", notifications: "your notifications", history: "your browsing history" };

export function privateReadWords(read, t) {
  const text = Object.hasOwn(WANTS, String(read?.kind)) ? WANTS[read.kind] : null;
  return text ? t(text, { source: t(String(read.source || "")) }) : "";
}

/** The question of approving a workflow that reads the person's things; "" when it reads none. */
export function workflowReadWords(kinds, t) {
  if (kinds === "unknown") return t("What this workflow reads of your mail, chats, calls, clipboard, Terminal, notifications and browsing history could not be looked up. It will read it without asking again.");
  const things = (kinds || []).filter((kind) => Object.hasOwn(THINGS, kind)).map((kind) => t(THINGS[kind]));
  return things.length ? t("Whenever this workflow runs, it reads the following without asking again: {{things}}.", { things: things.join(", ") }) : "";
}

/**
 * What an approval card says: for a private read, or a workflow that makes some, the question, translated ("" for any other card), and all the call
 * does. They are apart so that the question stays in view while the rest scrolls.
 */
export function approvalWords(approval, t) {
  const said = String(approval.description || approval.toolName || "");
  const question = privateReadWords(approval.permission?.privateRead, t) || workflowReadWords(approval.permission?.approves, t);
  const reason = question ? String(approval.permission.reason || "") : "";
  return { question, does: reason && said.startsWith(reason) ? said.slice(reason.length).trim() : said };
}
