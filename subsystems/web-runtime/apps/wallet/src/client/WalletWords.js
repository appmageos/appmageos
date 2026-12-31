// The keyring service's codes in words for the person. A service's own message is for the log.
const WORDS = {
  WRONG_PASSPHRASE: "That passphrase isn't right.",
  FILE_MISSING: "The keyring's file isn't there. If it is on another disk, connect it and try again.",
  FILE_DAMAGED: "This file isn't a keyring that opens with a passphrase, or it is damaged.",
  FILE_EXISTS: "A file with that name already exists. Choose another name.",
  ALREADY_OPEN: "This keyring is already in the list.",
  DEFAULT_KEYRING: "The default keyring can't be removed.",
  KEY_NOT_READY: "The keyring's key could not be opened yet. Try again in a moment.",
  LOCKED: "The keyring was locked meanwhile. Unlock it and try again.",
  LOGIN_EXISTS: "This username is already saved for this website. Edit that entry instead.",
  NOT_FOUND: "This entry is no longer there.",
  ENOSPC: "The disk is full.",
  EDQUOT: "The disk is full.",
  EACCES: "This place can't be written to.",
  EPERM: "This place can't be written to.",
  EROFS: "This place can't be written to.",
  IMPORT_NOT_PASSWORDS: "This file isn't a list of passwords. Export them as a CSV file and choose that one.",
  IMPORT_EMPTY: "There are no passwords in this file.",
  IMPORT_FILE_DAMAGED: "This file ends in the middle of an entry. Export it again.",
  IMPORT_TOO_BIG: "This file is too big to be a list of passwords.",
  IMPORT_FILE_UNREADABLE: "This file couldn't be read.",
  IMPORT_GONE: "That took too long, or the keyring was locked. Choose the file again.",
  IMPORT_NOT_SAVED: "The passwords could not be saved. Nothing was changed."
};

/** English text for `this.t`; `other` when the code says nothing to a person. */
export const problemWords = (code, other) => WORDS[code] || other;
export const allProblemWords = () => [...new Set(Object.values(WORDS))];
