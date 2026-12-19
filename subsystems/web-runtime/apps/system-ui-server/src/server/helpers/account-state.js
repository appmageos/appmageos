// One answer to "is this computer in an AppMage Account, and am I signed in?"
// (2026-12-08). Joining is the computer's (an administrator joins or leaves it); signing in is the
// person's. A person signed out, then found Online Accounts saying "signed out" while Portal
// Connection and Quick Settings said "signed in and connected": each surface worded only half of
// it. AppMageAccountRpc.status and .devices carry this; Settings, Quick Settings and the Assistant
// word the same `state` (the clients translate the same English sentences).

/** The account's name as the person saw it, or a plain "an AppMage Account". */
export function accountLabel(account) {
  const name = String(account?.name || "").trim();
  const email = String(account?.email || "").trim();
  if (name && email && name !== email) return `${name} (${email})`;
  return name || email || "";
}

/**
 * state: 'joined-signed-in' (this computer's account is signed in here), 'joined-signed-in-other'
 * (only a login from another account: personal use), 'joined-signed-out', 'signed-in-not-joined',
 * 'not-joined'. canLeave: the computer is joined (leaving needs an administrator, not a sign-in).
 */
export function describeAccountState({ joined = false, signedIn = false, machineAccountSignedIn = false, account = null } = {}) {
  const label = accountLabel(account);
  const named = label || "an AppMage Account";
  let state;
  let summary;
  if (joined && signedIn && machineAccountSignedIn) {
    state = "joined-signed-in";
    summary = `This computer is joined to ${named}; you're signed in.`;
  } else if (joined && signedIn) {
    state = "joined-signed-in-other";
    summary = `This computer is joined to ${named}; you're signed in with a login from another account (personal use only).`;
  } else if (joined) {
    state = "joined-signed-out";
    summary = `This computer is joined to ${named}; you're signed out.`;
  } else if (signedIn) {
    state = "signed-in-not-joined";
    summary = "You're signed in; this computer isn't joined to an account.";
  } else {
    state = "not-joined";
    summary = "This computer isn't joined to an AppMage Account, and you're signed out.";
  }
  return { state, joined: Boolean(joined), signedIn: Boolean(signedIn), account: label || null, canLeave: Boolean(joined), summary };
}
