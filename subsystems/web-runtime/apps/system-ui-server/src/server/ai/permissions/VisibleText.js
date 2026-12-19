// Characters that make what is read differ from what runs (security review 2026-12-17).

// Every control character but tab and line feed. In a command, nothing but the person's own answer covers them.
const HIDDEN_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u;
export const hasHiddenControl = (text) => HIDDEN_CONTROL.test(String(text ?? ""));

/** Throws for a path no file the Assistant works with has: one with any control character, a line break included. */
export function assertPlainPath(value) {
  if (typeof value === "string" && /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw Object.assign(new Error("A path cannot contain control characters."), { code: "INVALID_PATH" });
  return value;
}

// Invisible, direction-changing and look-alike-space characters. A joiner between letters of a script
// that uses it (Hindi, Arabic, emoji) is part of the word and stays.
const UNSEEN = /[\x00-\x08\x0b-\x1f\x7f-\xa0\xad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180e\u2000-\u200b\u200e\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]|(?<![^\x00-\x7f])[\u200c\u200d]|[\u200c\u200d](?![^\x00-\x7f])/gu;
// Letters that look Latin, inside a word that has Latin letters ("p\u0430cman").
const MIXED_WORD = /[\w\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\uff01-\uff5e]+/gu;
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\uff01-\uff5e]/gu;
const escape = (c) => `\\u{${c.codePointAt(0).toString(16)}}`;

/** Text for an approval card: what the eye cannot see or would misread is written out as \u{...}. The
 * Agent app has the same function for what it draws itself (planApproval.js); a test compares the two. */
export function visibleText(text) {
  return String(text ?? "").replace(UNSEEN, escape)
    .replace(MIXED_WORD, (word) => (/[A-Za-z]/u.test(word) ? word.replace(LOOKALIKE, escape) : word));
}
