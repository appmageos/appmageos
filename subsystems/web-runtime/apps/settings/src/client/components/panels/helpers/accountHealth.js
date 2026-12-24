// What Online Accounts shows for an account's health and the network (First-Run
// Experience and Connectivity spec §2 rule 6 and §4). Every sentence is a translation key.
//
// "Action required" means the provider rejected the account (UserAccountService sets it only on
// an explicit rejection); being offline, behind a network sign-in page or the provider not
// answering never reads as an account problem.

/** The badge of one account: { kind, icon, label }. connectivity is the one signal's state. */
export function accountHealthBadge(account = {}, connectivity = null) {
  const paused = Boolean(account.paused || account.health === "paused");
  if (paused) return { kind: "paused", icon: "bi-pause-circle-fill", label: "Paused" };
  if (account.health === "action_required") return { kind: "action", icon: "bi-exclamation-circle-fill", label: "Action Required" };
  const state = connectivity?.state || account.networkState;
  if (state === "blocked") return { kind: "offline", icon: "bi-wifi-off", label: "Waiting for network sign-in" };
  // "offline" health is the network, not the account: once the signal says reachable it is over
  // (the session flips it back at the same event; this does not wait for that redraw).
  const reachable = connectivity?.state === "available" || connectivity?.state === "degraded";
  if (state === "unavailable" || (account.health === "offline" && !reachable)) return { kind: "offline", icon: "bi-cloud-slash", label: "Offline (Cached)" };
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
