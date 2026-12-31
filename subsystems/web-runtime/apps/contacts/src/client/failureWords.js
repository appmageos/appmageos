/** What the window says when an action fails: whole sentences by the reason's code. The technical reason is only in the log and in the command's answer. */
const WORDS = {
  TARGET_NOT_FOUND: "This contact or list isn't there any more.",
  INVALID_COMMAND_INPUT: "Contacts can't do that with these details. Check them and try again.",
  DIALOG_OPEN: "Finish or close the open dialog first.",
  COMMAND_BUSY: "Contacts is still busy. Try again in a moment."
};

export const failureWords = error => WORDS[error?.code] || "That didn't work. Try again in a moment.";

/** Which accounts a failed synchronization is about, by the names the sidebar shows. */
export function syncFailureWords({ lastSync, sources }, t) {
  const names = (lastSync?.results || []).filter(result => !result.success).map(result => sources.find(source => source.id === result.sourceId)?.displayName).filter(Boolean);
  return names.length ? t("The contacts of {accounts} couldn't be synchronized. Look at the account in Settings.", { accounts: [...new Set(names)].join(", ") }) : t("The contacts couldn't be synchronized. Try again.");
}
