// What the wake word sounds like in a transcript: the default wake phrases (WakeWordRpc) as the STT
// writes them ("Hey, AppMage.", "hey app mage", "OK AppMage!"), with or without the greeting.
const NAME = String.raw`(?:app\s?mage|app\s?make|assistant|avatar|ava\s?tar)`;
const GREETING = String.raw`(?:hey|hi|ok|okay|hello)`;
const WAKE_ONLY = new RegExp(String.raw`^\s*(?:${GREETING}[\s,]+)?${NAME}[\s.,!?]*$`, "iu");
// A leading wake phrase: with its greeting, or the bare name set off by a comma or stop.
const LEADING = new RegExp(String.raw`^\s*(?:${GREETING}[\s,]+${NAME}[\s.,!?]*|${NAME}\s*[.,!?]+\s*)`, "iu");

// The names as one word each, for a near miss the STT wrote after a greeting ("Hey, Amage.",
// 2026-12-10 s04b take 3): at most two letters off.
const NAMES = ["appmage", "appmake", "assistant", "avatar"];
const GREETED = new RegExp(String.raw`^\s*${GREETING}[\s,]+([\p{L}' ]{3,20}?)[\s.,!?]*$`, "iu");

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Only a wake phrase was said ("Hey, AppMage.", or a greeting and a near miss of a name): the request is still to come. */
export function isWakeOnly(text) {
  const value = String(text || "");
  if (WAKE_ONLY.test(value)) return true;
  const name = GREETED.exec(value)?.[1];
  if (!name || name.trim().split(/\s+/u).length > 2) return false;
  const word = name.toLowerCase().replace(/[^a-z]/gu, "");
  return word.length >= 4 && NAMES.some((n) => editDistance(word, n) <= 2);
}

/** The request without a wake phrase in front of it; a wake phrase alone is left as said. */
export function withoutWakePhrase(text) {
  const value = String(text || "");
  if (isWakeOnly(value)) return value;
  // A near miss in front: the first sentence alone is a wake phrase ("Hey, Amage. Set a timer.").
  const first = /^[^.!?]*[.!?]+\s*/u.exec(value)?.[0];
  if (first && first.length < value.length && isWakeOnly(first)) return value.slice(first.length);
  const rest = value.replace(LEADING, "");
  return rest.trim() ? rest.trimStart() : value;
}
