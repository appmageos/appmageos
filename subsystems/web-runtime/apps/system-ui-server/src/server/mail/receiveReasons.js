import { ACCOUNT_PRIVACY_WORDS, isPrivacyError } from "../accounts/accountPrivacy.js";
import { ACCOUNT_BEING_REMOVED } from "../accounts/accountRemoval.js";
import { isExplicitRejection } from "../accounts/accountFailure.js";
import { isNetworkError } from "../helpers/online-gate.js";

/** Why receiving, loading or changing mail did not work, as a person reads it (translation keys). Technical words go to the log. */
export const RECEIVE_REASONS = Object.freeze({
  OFFLINE: "The mail server can't be reached. Mail tries again by itself.",
  TEMPORARY: "The mail server is busy. Mail tries again by itself.",
  SIGN_IN: "The account needs you to sign in again. Do that in Settings.",
  CERTIFICATE: ACCOUNT_PRIVACY_WORDS["certificate-not-trusted"],
  NOT_ENCRYPTED: ACCOUNT_PRIVACY_WORDS["not-encrypted"],
  NO_SPACE: "There is no space left on the disk. No mail is lost: it stays on the mail server.",
  NOT_WRITABLE: "Mail can't write to its folder. No mail is lost: it stays on the mail server.",
  GONE: "This is no longer on the mail server.",
  MAILBOX_FULL: "Your mailbox on the mail server is full. Delete mails you don't need, and empty Trash.",
  TOO_LARGE: "This is too large to open in Mail.",
  NOT_FOR_GOOD: "There is no connection to the mail server, so this is not deleted for good. It is in Trash. Try again when you're connected.",
  STILL_IN_TRASH: "The mail server did not delete this for good. It is still in Trash.",
  REFUSED: "The mail server refused this.",
  OTHER_ACCOUNT: "A mail can't be moved to a folder of another account.",
  ACCOUNT_BEING_REMOVED,
  FOLDER_GONE: "This folder no longer exists. Choose another one.",
  FOLDER_NAME: "This name can't be used for a folder here.",
  FOLDER_EXISTS: "There is a folder with this name already.",
  FOLDER_NOT_EMPTY: "This folder is not empty. Move or delete its mails and folders first.",
  FAILED: "That did not work. Mail tries again by itself."
});

/** The code of a failure (a key of RECEIVE_REASONS). */
export function receiveFailure(error) {
  const words = `${error?.code || ""} ${error?.message || ""}`, status = Number(error?.status);
  if (isPrivacyError(error)) return error.code === "not-encrypted" ? "NOT_ENCRYPTED" : "CERTIFICATE";
  if (error?.code === "MAIL_GONE") return "GONE";
  if (error?.code === "TOO_LARGE") return "TOO_LARGE";
  if (["OTHER_ACCOUNT", "FOLDER_NAME", "FOLDER_EXISTS", "FOLDER_NOT_EMPTY"].includes(error?.code)) return error.code;
  if (error?.code === "MAIL_NO_CREDENTIALS") return "SIGN_IN";
  if (error?.imapCode === "OVERQUOTA" || (error?.code === "IMAP_REFUSED" && /quota/iu.test(words)) || status === 507 || error?.code === "ErrorQuotaExceeded") return "MAILBOX_FULL";
  if (/ENOSPC|EDQUOT|NO_SPACE|SQLITE_FULL|disk is full/iu.test(words)) return "NO_SPACE";
  if (/EACCES|EPERM|EROFS|NOT_WRITABLE|READ_ONLY|readonly|unable to open/iu.test(words)) return "NOT_WRITABLE";
  // Google answers 403 both for "not allowed" and for "too many requests".
  if (status === 408 || status === 429 || status >= 500 || /rate ?limit|quota|too many/iu.test(words)) return "TEMPORARY";
  if (isNetworkError(error)) return "OFFLINE";
  if (isExplicitRejection(error)) return "SIGN_IN";
  if (error?.code === "IMAP_REFUSED") return /^(?:UNAVAILABLE|INUSE|LIMIT|SERVERBUG|CONTACTADMIN)$/u.test(error.imapCode || "") ? "TEMPORARY" : "REFUSED";
  if (status >= 400) return "REFUSED";
  return "FAILED";
}

/** True when the same request can work later without anybody doing something. */
export const passes = (code) => code === "OFFLINE" || code === "TEMPORARY";
/** True when the next request to the server would fail as well; otherwise only this one mail can't be read. */
export const stopsAll = (error) => { const code = receiveFailure(error); return passes(code) || code === "SIGN_IN" || code === "CERTIFICATE" || code === "NOT_ENCRYPTED"; };
export const reason = (code) => ({ code, text: RECEIVE_REASONS[code] });
