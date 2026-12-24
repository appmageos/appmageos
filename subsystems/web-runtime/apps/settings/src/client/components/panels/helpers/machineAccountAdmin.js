// Machine-level AppMage Account actions sit behind the Settings lock (2026-12-07).
//
// Joining this computer to an account, leaving/releasing it and its remote access (who and as
// which user) are an administrator's: like every other admin setting, they are disabled with the
// lock until Settings is unlocked (the header lock or "Unlock", one administrator prompt that
// grants account.machine with the other admin scopes, OsSettingsShell.ensureElevated). While
// unlocked they work with no further prompt; when Settings locks again they lock again. A person
// who isn't an administrator sees them locked with "An administrator must unlock Settings".
// Personal sign-in is never locked. The server and Root1 check the same approval again
// (helpers/machine-account-admin.js, org.appmage.account.manage-machine).

import { escapeHtml } from "@appmage/app-sdk";
export const MACHINE_ACCOUNT_SCOPE = "account.machine";

const t = (shell, text, vars) => (typeof shell?.t === "function" ? shell.t(text, vars)
  : String(text).replace(/\{(\w+)\}/g, (all, k) => (vars && k in vars ? String(vars[k]) : all)));

/**
 * Whether the machine-level controls are locked, and what the lock says. `status.machineAdmin`
 * (AppMageAccountRpc.status) or `{ administrator }` says whether this person can unlock.
 */
export function machineLock(shell, status = null) {
  const locked = !shell?.elevationToken;
  const administrator = status?.machineAdmin ? status.machineAdmin.administrator !== false : status?.administrator !== false;
  return {
    locked,
    canUnlock: locked && administrator,
    text: !locked ? "" : administrator
      ? t(shell, "Unlock Settings to change this.")
      : t(shell, "An administrator must unlock Settings to change this."),
  };
}

/** The usual lock affordance beside a locked control: the lock and, for an administrator, Unlock. */
export function machineLockHtml(shell, lock, esc = escapeHtml) {
  if (!lock?.locked) return "";
  return ` <span class="oa-chip" data-testid="appmage-machine-locked"><i class="bi bi-lock-fill" aria-hidden="true"></i> ${esc(lock.text)}</span>`
    + (lock.canUnlock ? ` <button class="settings-btn" data-act="unlock-settings"><i class="bi bi-unlock-fill" aria-hidden="true"></i> ${esc(t(shell, "Unlock"))}</button>` : "");
}

/** Unlock Settings the usual way (one administrator prompt; the panel shows again unlocked). */
export async function unlockSettings(shell) {
  if (shell?.elevationToken) return shell.elevationToken;
  if (typeof shell?.toggleAdmin === "function") { await shell.toggleAdmin(); return shell.elevationToken || null; }
  return shell?.ensureElevated?.() ?? null;
}

/**
 * A machine-level call: only while Settings is unlocked, carrying its approval (no prompt here).
 * Locked, nothing is sent and `{ ok: false, locked: true, error }` comes back: a failure the card
 * shows (it used to say `cancelled`, which the card treated as "nothing to report", so a Leave
 * pressed after Settings locked again did nothing and said nothing; ACCOUNT-leave 2026-12-08).
 */
export async function machineAccountRpc(shell, method, params = {}) {
  const name = method.includes(".") ? method : `AppMageAccountRpc.${method}`;
  if (!shell?.elevationToken) return { ok: false, locked: true, error: t(shell, "Settings is locked. Unlock Settings, then try again.") };
  return shell.rpc(name, params, { elevationToken: shell.elevationToken });
}

/**
 * The words for "is this computer in an account, and am I signed in?" (AppMageAccountRpc
 * accountState, server helpers/account-state.js): one sentence per state, translated here.
 */
export function accountStateText(shell, accountState) {
  if (!accountState?.state) return "";
  const account = accountState.account || t(shell, "an AppMage Account");
  const words = {
    "joined-signed-in": "This computer is joined to {account}; you're signed in.",
    "joined-signed-in-other": "This computer is joined to {account}; you're signed in with a login from another account (personal use only).",
    "joined-signed-out": "This computer is joined to {account}; you're signed out.",
    "signed-in-not-joined": "You're signed in; this computer isn't joined to an account.",
    "not-joined": "This computer isn't joined to an AppMage Account, and you're signed out.",
  }[accountState.state];
  return words ? t(shell, words, { account }) : String(accountState.summary || "");
}

/** What a finished Leave says: freed in the portal, or left here only and why (never silent). */
export function leaveOutcomeText(shell, result) {
  if (!result || result.ok === false) return "";
  let text;
  if (result.portalNotified === false) {
    text = result.portalPending
      ? t(shell, "This computer left the account here. The portal couldn't be told now, so its seat stays counted there until this computer tells it, which it does by itself.")
      : t(shell, "This computer left the account here, but the portal refused, so its seat stays counted there: remove this computer on the portal's Machines page.");
  } else {
    text = t(shell, "This computer left the account and its seat is free. Another account can now join it.");
  }
  const problems = Array.isArray(result.problems) ? result.problems.filter(Boolean) : [];
  return problems.length ? `${text} ${t(shell, "Not everything here was undone: {problems}.", { problems: problems.join("; ") })}` : text;
}

/** Leaving is destructive: the OS dialog, with the destructive style, and an answer awaited. */
export function confirmLeave(shell, log = null) {
  const message = t(shell, "Leave the account? This computer leaves its AppMage Account and Supernet, and its seat is freed. Another account can then join it.");
  const options = { title: t(shell, "Leave the account"), labels: { primary: t(shell, "Leave the account"), secondary: t(shell, "Cancel") } };
  if (typeof shell?.destructiveDialog === "function") return shell.destructiveDialog(message, options);
  if (typeof shell?.confirmDialog === "function") return shell.confirmDialog(message, { ...options, isDestructive: true });
  log?.warn?.("No OS dialog to confirm leaving the account; not leaving.");
  return Promise.resolve(false);
}

/**
 * Leave the account from any Settings panel (Portal Connection, AppMage Account): confirm, then
 * AppMageAccountRpc.releaseMachine with the unlock's approval. Signed in or not. Returns
 * { ok, cancelled?, result?, text?, error? }; every outcome is logged and has words to show.
 */
export async function leaveAccount(shell, log = null) {
  if (!(await confirmLeave(shell, log))) return { ok: false, cancelled: true };
  let result;
  try {
    result = await machineAccountRpc(shell, "releaseMachine", {});
  } catch (error) {
    result = { ok: false, error: error?.message || String(error) };
  }
  if (!result || result.ok === false) {
    const error = result?.error || t(shell, "That did not work.");
    log?.warn?.("Leaving the account failed:", error);
    return { ok: false, result, error };
  }
  log?.info?.("Left the AppMage Account", { portalNotified: result.portalNotified !== false });
  return { ok: true, result, text: leaveOutcomeText(shell, result) };
}

/** The note for a sign-in that signed in for personal use only (no administrator approval). */
export function personalOnlyNote(shell, result) {
  return result?.joinSkipped === "needs-administrator"
    ? t(shell, "Signed in for personal use only: joining this computer to the account needs an administrator of this computer.")
    : "";
}
