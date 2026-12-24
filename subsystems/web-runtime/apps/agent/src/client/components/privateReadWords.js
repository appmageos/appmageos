/** The question of a private read, translated: what was read before it, and what the Assistant wants to read now
 * (server: ai/permissions/PrivateReads.js). `t(text, vars)` is the app's translator. */
const WANTS = {
  mail: "After reading {{source}}, the Assistant wants to read your mail.",
  chats: "After reading {{source}}, the Assistant wants to read your chats.",
  clipboard: "After reading {{source}}, the Assistant wants to read your clipboard.",
  terminal: "After reading {{source}}, the Assistant wants to read what is in your Terminal.",
};

export function privateReadWords(read, t) {
  const text = Object.hasOwn(WANTS, String(read?.kind)) ? WANTS[read.kind] : null;
  return text ? t(text, { source: t(String(read.source || "")) }) : "";
}

/**
 * What an approval card says: for a private read the question, translated ("" for any other card), and all the call
 * does. They are apart so that the question stays in view while the rest scrolls.
 */
export function approvalWords(approval, t) {
  const said = String(approval.description || approval.toolName || "");
  const question = privateReadWords(approval.permission?.privateRead, t);
  const reason = question ? String(approval.permission.reason || "") : "";
  return { question, does: reason && said.startsWith(reason) ? said.slice(reason.length).trim() : said };
}
