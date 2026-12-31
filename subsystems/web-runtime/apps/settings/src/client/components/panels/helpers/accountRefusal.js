import { failureText } from "../../OperationError.js";

// How long a page waits for a change of an account: longer than the server waits for root (HomedUserService.mutate).
export const ACCOUNT_CHANGE = Object.freeze({ timeoutMs: 190_000 });
export const ACCOUNT_CREATE_OR_DELETE = Object.freeze({ timeoutMs: 910_000 });
// Without an answer nobody knows whether root made the change.
const NOT_CONFIRMED = ["CHANGE_NOT_CONFIRMED", "RPC_TIMEOUT", "TRANSPORT_DISCONNECTED"];

const WORDS = Object.freeze({
  ACCOUNT_BUSY: "Another account is being changed. Try again in a moment.",
  ACCOUNT_EXISTS: "This username is already in use. Choose another one.",
  INVALID_USERNAME: "A username starts with a small letter and has small letters, digits, _ and - only, 31 characters at most.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Wait a minute, then try again.",
  WRONG_PASSWORD: "The current password is not right.",
  PASSWORD_CHECK_UNAVAILABLE: "The password couldn't be checked. Try again.",
});

/** The status line for a change of an account that failed: why, or what was not done. A program's own text only goes to the log. */
export function accountFailureText(shell, error, what, name = "") {
  shell.log?.warn?.("settings.account.failed", { code: error?.code || null, error: error?.message });
  return accountRefusalText(shell, error, name) || failureText(error, shell.t(what), (key, params) => shell.t(key, params));
}

/** Why root refused or could not confirm the change of an account, when the person can do something about it; else "". */
export function accountRefusalText(shell, error, name = "") {
  if (error?.code === "LAST_ADMINISTRATOR") return shell.t("This computer needs at least one administrator who can sign in. Make another person an administrator first.");
  if (WORDS[error?.code]) return shell.t(WORDS[error.code]);
  if (error?.code === "HOME_LIMIT_BELOW_USE") return shell.t("{name} already uses more than that.", { name });
  if (NOT_CONFIRMED.includes(error?.code)) return shell.t("The change of this account is not confirmed yet. Look at the account again in a moment.");
  return "";
}
