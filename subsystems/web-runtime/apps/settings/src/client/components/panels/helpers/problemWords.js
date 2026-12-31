import { PersonError } from "../../OperationError.js";

// What a service's refusal means, in our own words. A service answers with a code and a message for the log; the message can
// be another program's or in English only, so a page shows the sentence of the code, or its own sentence for the action.
const WORDS = {
  ADMIN_REQUIRED: "Settings is locked. Unlock Settings, then try again.",
  STORE_SIGN_IN_REQUIRED: "Sign in to your AppMage Account again, then try again.",
  SYNC_OFFLINE: "Offline, will sync when connected",
  SYNC_UNREACHABLE: "Couldn't reach the sync service. Sync tries again shortly.",
  SYNC_SIGN_IN: "Sign in to your AppMage Account again to allow sync.",
  SYNC_SIGN_IN_AGAIN: "Sign in to your AppMage Account again to allow sync.",
  SYNC_QUOTA: "Your cloud storage is full, so nothing new syncs. Free some space, then press Sync now.",
  SYNC_ROTATING: "Your computers are switching to a new sync key. Sync continues when that is done.",
  SYNC_STALE_GENERATION: "Your computers are switching to a new sync key. Sync continues when that is done.",
  SYNC_ACCOUNT_CHANGED: "You signed in with another AppMage Account. Sync is off, so that your things don't go there unasked. Turn it on if you want them in this account.",
  SYNC_NEEDS_CODE: "This computer needs your sync key. Approve it on another device, or use your recovery code.",
  SYNC_KEY_MISMATCH: "This computer's sync key is out of date. Approve this computer on another device, or use your recovery code.",
  SYNC_CODE_INVALID: "That recovery code isn't right. Check it and try again.",
  SYNC_PASSWORD_NEEDED: "Type your password first.",
  SYNC_PASSWORD_WRONG: "That password isn't right.",
  SYNC_PASSWORD_WAIT: "Too many attempts. Wait a few minutes, then try again.",
  SYNC_REQUEST_GONE: "That computer's request has ended. Ask it to try again.",
  SYNC_NO_SUCH_COMPUTER: "That computer isn't syncing any more.",
};

/** The sentence for PROBLEM's code, else FALLBACK; both translated with SPEAKER's t (a page, a card or the shell). */
export function problemWords(speaker, problem, fallback = "That didn't work. Try again.") {
  if (problem instanceof PersonError) return problem.message;
  const code = problem?.code;
  return speaker.t(Object.hasOwn(WORDS, code ?? "") ? WORDS[code] : fallback);
}

/** OPERATION, whose refusal (an error, or an answer with ok false) becomes a PersonError: the status line shows its words. */
export async function inWords(speaker, log, operation, fallback) {
  try {
    const result = await operation();
    if (result?.ok === false) throw Object.assign(new Error(result.error || "Refused"), { code: result.code });
    return result;
  } catch (cause) {
    log?.warn?.("A Settings action failed", { code: cause?.code, error: cause?.message || String(cause) });
    throw new PersonError(problemWords(speaker, cause, fallback), { code: cause?.code, cause });
  }
}
