// TypedSecrets -- a password the person gives the Assistant in their own words (typed, said on a
// call) is taken out of the message the moment it arrives and kept here, in memory, under a
// reference ("typed-k3f9q2"). Everything after that -- the stored message, thread history, the
// run queue, logs, the turn trace, the model's context and any sub-agent task -- carries only
// the reference and a mask. The password reaches a page only through `secrets fill <ref>`
// (approved every time), and Wallet only when the person says to keep it (`secrets keep`).
// Nothing here is ever written to disk; references expire with the session.

import { randomBytes } from "node:crypto";

export const TYPED_MASK = "••••";
const TTL_MS = 60 * 60 * 1000;
const MAX_KEPT = 64;

// "my password is X", "password: X", "the passcode for the shop is X", "pw X". The value is the
// next word; filler words ("my password is in the wallet", "password field") are not values.
const STATED = /\b((?:my\s+|the\s+|our\s+)?(?:pass(?:word|code|phrase)|pwd|pw|pin)(?:\s+(?:for|on|to)\s+[\p{L}\p{N}.\-' ]{1,40}?)?(?:\s+(?:is|was|=)|\s*[:=])\s*)(["'`“”]?)([^\s"'`“”,;]{4,128})\2/giu;
const NOT_A_VALUE = /^(?:the|a|an|in|on|at|my|your|this|that|saved|stored|kept|here|there|field|box|wrong|correct|right|same|new|strong|weak|secret|hidden|empty|blank|missing|unknown|generate|generated|random|something|nothing|fine|ok|okay|good|bad|long|short|written|below|above|attached|copied|clipboard|username|user|name|email|e-mail|login|account|and|or|for|with|please|should|must|will|needs?|has|have|of|to|is|it|then|too|also|later)$/iu; // field labels and plain words ("a new password: username corpus.test")

const kept = new Map(); // ref -> { value, threadId, at }

function prune(now = Date.now()) {
  for (const [ref, entry] of kept) if (now - entry.at > TTL_MS) kept.delete(ref);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
}

/** The reference a phrase names ("typed-k3f9q2"), or null. */
export function isTypedRef(name) { return /^typed-[a-z0-9]{6,}$/u.test(String(name || "").trim()); }

/**
 * Takes every password the person states out of `text`. Returns the text to store and show the
 * model (each value replaced by a mask and its reference) and the references made.
 */
export function captureTyped(threadId, text) {
  if (typeof text !== "string" || !text) return { text, refs: [] };
  prune();
  const refs = [];
  const out = text.replace(STATED, (whole, lead, quote, value) => {
    if (NOT_A_VALUE.test(value) || isTypedRef(value) || /^•+$/u.test(value)) return whole;
    const ref = `typed-${randomBytes(4).toString("hex")}`;
    kept.set(ref, { value, threadId: String(threadId || ""), at: Date.now() });
    refs.push(ref);
    // How to use it, where it is read: "log me in, my password is X" showed it, typed it and was
    // refused, then asked the person to type it (2026-12-08 test laptop rerun, g.acct.typed).
    return `${lead}${TYPED_MASK} (kept unseen as secret "${ref}"; into a page only with secrets fill ${ref})`;
  });
  return { text: out, refs };
}

/** `text` with any stated password masked, keeping nothing (a log line, a partial transcript). */
export function maskTyped(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(STATED, (whole, lead, _quote, value) => (NOT_A_VALUE.test(value) || isTypedRef(value) || /^•+$/u.test(value) ? whole : `${lead}${TYPED_MASK}`));
}

/** The kept value for a reference (for a fill or a keep only; never returned to the model). */
export function typedValue(ref) {
  prune();
  return kept.get(String(ref || "").trim())?.value ?? null;
}

/** Every kept value, for redaction of anything that might still echo one. */
export function typedValues() {
  prune();
  return [...kept.values()].map((entry) => entry.value);
}

/** Tests only. */
export function _resetTyped() { kept.clear(); }
