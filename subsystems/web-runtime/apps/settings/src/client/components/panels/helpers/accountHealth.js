// What Online Accounts shows for an account's health and the network (First-Run
// Experience and Connectivity spec §2 rule 6 and §4). Every sentence is a translation key.
//
// "Action required" means the provider rejected the account (UserAccountService sets it only on
// an explicit rejection); being offline, behind a network sign-in page or the provider not
// answering never reads as an account problem.

/** The badge of one account: { kind, icon, label, note? }; the note is a sentence below the account. connectivity is the one signal's state. */
export function accountHealthBadge(account = {}, connectivity = null) {
  const paused = Boolean(account.paused || account.health === "paused");
  if (paused) return { kind: "paused", icon: "bi-pause-circle-fill", label: "Paused" };
  if (account.health === "action_required") return { kind: "action", icon: "bi-exclamation-circle-fill", label: "Action Required" };
  // WhatsApp says itself that this computer was unlinked, so this is so also without a network.
  if (account.connection?.state === "logged_out") return { kind: "action", icon: "bi-exclamation-circle-fill", label: "Unlinked on the phone", note: "Add WhatsApp again to go on. Your chats stay." };
  const state = connectivity?.state || account.networkState;
  if (state === "blocked") return { kind: "offline", icon: "bi-wifi-off", label: "Waiting for network sign-in" };
  // "offline" health is the network, not the account: once the signal says reachable it is over
  // (the session flips it back at the same event; this does not wait for that redraw).
  const reachable = connectivity?.state === "available" || connectivity?.state === "degraded";
  if (state === "unavailable" || (account.health === "offline" && !reachable)) return { kind: "offline", icon: "bi-cloud-slash", label: "Offline (Cached)" };
  if (account.connection?.state === "disconnected") return { kind: "offline", icon: "bi-cloud-slash", label: "Not connected", note: "It connects again by itself." };
  if (account.health === "connected" || account.health === "offline") return { kind: "connected", icon: "bi-check-circle-fill", label: "Connected & Synced" };
  return { kind: "unknown", icon: "bi-circle", label: "Not checked yet" };
}

export const ACCOUNTS_NETWORK_WORDS = Object.freeze({
  unavailable: "You're offline. Your accounts reconnect by themselves when you're back online.",
  blocked: "This network needs you to sign in first. Your accounts reconnect once you're signed in.",
});

/** The note above the account list while the signal says offline or "sign in to this network", else null. */
export function accountsNetworkNote(connectivity) {
  return ACCOUNTS_NETWORK_WORDS[connectivity?.state] || null;
}

// The answer of AccountRpc.testConnection, by status.
export const CONNECTION_TEST_WORDS = Object.freeze({
  healthy: "Connection verified successfully!",
  offline: "You're offline. Connect to the internet to test this account.",
  "network-sign-in": "This network needs you to sign in first. Then test the account again.",
  "portal-unreachable": "The account's server didn't answer. The account is unchanged; try again later.",
  action_required: "This account needs you to sign in again.",
  "certificate-not-trusted": "The server's certificate can't be verified, so your password was not sent.",
  "not-encrypted": "The server doesn't offer an encrypted connection, so your password was not sent.",
  other: "Connection issue detected.",
});

/** { words, ok } for a connection test answer (or a failed call: words only, never its raw text). */
export function connectionTestWords(result, failed = false) {
  if (failed) return { ok: false, words: "Couldn't test the connection. Try again later." };
  if (result?.healthy) return { ok: true, words: CONNECTION_TEST_WORDS.healthy };
  return { ok: false, words: CONNECTION_TEST_WORDS[result?.status] || CONNECTION_TEST_WORDS.other };
}

// What became of "Sync" (AccountRpc.syncNow), by its reason.
export const ACCOUNT_SYNC_WORDS = Object.freeze({
  done: "Account synced.",
  running: "This account is still syncing. It goes on by itself.",
  offline: "You're offline. This account syncs by itself when you're back online.",
  "network-sign-in": "This network needs you to sign in first. Then sync again.",
  paused: "This account is paused. Resume it to sync it.",
  nothing: "This account has nothing to sync by hand.",
  failed: "Not everything was synced: {services}. Try again later, or test the connection in Configure.",
  other: "This account couldn't be synced. Try again later.",
});
const SERVICE_NAMES = Object.freeze({ mail: "Mail", contacts: "Contacts", calendar: "Calendar" });

/** { words, ok, running?, failed?: [service name] } for the answer of a sync; null for a call that failed. */
export function accountSyncWords(result) {
  if (result?.success) return result.status === "running" ? { ok: true, running: true, words: ACCOUNT_SYNC_WORDS.running } : { ok: true, words: ACCOUNT_SYNC_WORDS.done };
  const failed = Object.keys(SERVICE_NAMES).filter((name) => result?.services?.[name] === "failed").map((name) => SERVICE_NAMES[name]);
  if (result?.reason === "failed") return failed.length ? { ok: false, failed, words: ACCOUNT_SYNC_WORDS.failed } : { ok: false, words: ACCOUNT_SYNC_WORDS.other };
  return { ok: false, words: ACCOUNT_SYNC_WORDS[result?.reason] || ACCOUNT_SYNC_WORDS.other };
}

// Why a sign-in ended without an account, by the server's code.
export const SIGN_IN_PROBLEM_WORDS = Object.freeze({
  expired: "The sign-in took too long, so it was ended. Start it again.",
  denied: "The sign-in was refused on the sign-in page. No account was added.",
  offline: "You're offline. Connect to the internet and sign in again.",
  "network-sign-in": "This network needs you to sign in first. Then sign in to the account again.",
  "portal-unreachable": "The account's server didn't answer. Try signing in again later.",
  other: "The sign-in didn't finish. Try signing in again.",
});

export function signInProblemWords(code) { return SIGN_IN_PROBLEM_WORDS[code] || SIGN_IN_PROBLEM_WORDS.other; }
