// The "Approve N actions for this task up front" card in plain words (2026-12-10 s12 frame: the card
// showed "request_permissions" and monospace items such as `Delete capture (path: "/home/<user>/Pictures/…")`,
// which named the method and leaked the username). The card shows the task and one plain line per action,
// paths shortened to a file name; the raw list stays behind Details, with home folders as ~.

const HOME = /\/(?:home|var\/home)\/[^/\s"'`]+(?=\/|\b)/gu;
const ROOT_HOME = /\/root(?=\/|\b)/gu;

// Invisible, direction-changing and look-alike-space characters. A joiner between letters of a script
// that uses it (Hindi, Arabic, emoji) is part of the word and stays.
const UNSEEN = /[\x00-\x08\x0b-\x1f\x7f-\xa0\xad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180e\u2000-\u200b\u200e\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]|(?<![^\x00-\x7f])[\u200c\u200d]|[\u200c\u200d](?![^\x00-\x7f])/gu;
// Letters that look Latin, inside a word that has Latin letters ("p\u0430cman").
const MIXED_WORD = /[\w\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\uff01-\uff5e]+/gu;
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\uff01-\uff5e]/gu;
const visible = (c) => `\\u{${c.codePointAt(0).toString(16)}}`;

/** The server's visibleText (permissions/VisibleText.js), for what the card draws from the raw call. */
export function visibleText(text) {
  return String(text ?? "").replace(UNSEEN, visible)
    .replace(MIXED_WORD, (word) => (/[A-Za-z]/u.test(word) ? word.replace(LOOKALIKE, visible) : word));
}

/** A path the person can read: their home folder as ~, never their username. */
export function shortHomePaths(text) {
  return visibleText(text).replace(HOME, "~").replace(ROOT_HOME, "~");
}

const PATH_KEYS = ["path", "from", "source", "file", "filePath", "target", "to", "destination", "dir", "directory"];

/** The file or folder an action is about, as a name ("Screenshot 2025-03-01.png"), or "". */
function subjectOf(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of PATH_KEYS) {
    const value = args[key] ?? args.args?.[key];
    if (typeof value === "string" && value.includes("/")) {
      const name = value.replace(/\/+$/u, "").split("/").pop();
      return visibleText(name) || shortHomePaths(value);
    }
  }
  return "";
}

/** The action's own words without its technical parenthetical ("Delete capture (path: …)" -> "Delete capture"). */
function plainWords(line) {
  return shortHomePaths(String(line || "").replace(/^\s*[•*-]\s*/u, "").replace(/\s*\((?:[\w.]+\s*:|\{)[^]*$/u, "").trim());
}

/** Root work whose description nobody could compare with its script: said above the script, which is open. */
/** A command outside the sandbox or as administrator is answered for this one time: the two buttons say so. One yes that covers a
 * folder (`folderYes`) is not. */
export const approveText = (approval) => (approval?.onceOnly && !approval.folderYes ? "Run once" : "Approve");
export const denyText = (approval) => (approval?.onceOnly && !approval.folderYes ? "Don't run" : "Deny");
export const FILES_CHANGED = "A file this command uses changed while you were deciding. Check it again before you run it.";
export const CHECKED_WHEN_RUN = "Commands outside the sandbox or as administrator are checked again when they run.";
const runsOutside = (item) => item?.tool === "run_privileged" || item?.args?.unsandboxed === true;
export const UNCHECKED_DESCRIPTION = "This description could not be checked. The script below is exactly what runs. If you are not sure, choose Deny.";

/**
 * The plan for the card: `summary` (the task, in the model's words) and `items` ({ text, subject }), one per
 * action, from each item's own reason ("why"; a root command's plain words) or else its description line in the approval's formatted input.
 */
export function plainPlan({ args = {}, formattedInput = "" } = {}) {
  const items = Array.isArray(args?.items) ? args.items : [];
  const bullets = String(formattedInput || "").split("\n").filter((line) => /^\s*•/u.test(line));
  const summary = shortHomePaths(String(args?.reason || "").trim()).slice(0, 300);
  return {
    summary,
    checkedWhenRun: items.some(runsOutside),
    items: items.map((item, index) => {
      // Root work is told by the words that were checked against its script, not by a second text.
      const words = item?.tool === "run_privileged" ? item.args?.reason : item?.why;
      const why = typeof words === "string" ? words.trim() : "";
      return { text: shortHomePaths(why) || plainWords(bullets[index]) || "One action", subject: subjectOf(item?.args) };
    }),
  };
}
