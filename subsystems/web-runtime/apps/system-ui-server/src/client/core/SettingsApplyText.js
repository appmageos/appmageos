// The words for a setting that was stored but is not, or not yet, in force: the same in Settings and in the notification.
// The codes come from helpers/settings-apply.js; an unknown one gets the general sentence.
const REASONS = {
  APPS_NOT_TOLD: (t) => t("Other programs did not take it over."),
  CAPTIONS_NOT_STARTED: (t) => t("Live captions could not be started."),
  CLOCK_NOT_CHANGED: (t) => t("The clock of this computer did not accept it."),
  DESKTOP_NOT_CHANGED: (t) => t("The desktop did not accept it."),
  DISPLAY_NOT_CHANGED: (t) => t("The screen did not accept it."),
  FILE_SEARCH_NOT_CHANGED: (t) => t("The file search did not accept it."),
  IDLE_NOT_CHANGED: (t) => t("Dimming and locking the screen could not be changed."),
  LID_DOES_NOT_LOCK: (t) => t("Not protected: closing the lid does not lock this computer."),
  LOCK_NOT_IN_FORCE: (t) => t("Not protected: the screen does not lock by itself right now. Lock it yourself before you leave."),
  NETWORK_TIME_NEEDS_ADMINISTRATOR: (t) => t("Only an administrator can change automatic network time."),
  NIGHT_LIGHT_NOT_CHANGED: (t) => t("Night light could not be changed."),
  POWER_BUTTONS_NOT_CHANGED: (t) => t("What the lid and the power button do could not be changed here."),
  SCREEN_READER_MISSING: (t) => t("The screen reader is not installed."),
  SCREEN_READER_NOT_CHANGED: (t) => t("The screen reader could not be started or stopped."),
  SHORTCUT_NOT_POSSIBLE: (t) => t("These keys are used by something else."),
  SOUND_NOT_CHANGED: (t) => t("The sound system did not accept it."),
  TOO_SLOW: (t) => t("It took too long."),
};

/** Something that protects does not work: said first, and never as "saved". */
const PROTECTS = new Set(["LID_DOES_NOT_LOCK", "LOCK_NOT_IN_FORCE"]);

export const APPLY_REASONS = Object.freeze(Object.keys(REASONS));

/** Not in force: SAVED says whether the new value is kept, NEITHER that the earlier one does not work any more either. */
export function notAppliedText({ reason, saved, neither } = {}, t) {
  const why = (Object.hasOwn(REASONS, reason) ? REASONS[reason] : (tr) => tr("This computer did not accept it."))(t);
  if (neither) return PROTECTS.has(reason) ? t("{why} The earlier setting does not work either.", { why }) : t("That did not work, and the earlier setting does not work either. {why}", { why });
  if (PROTECTS.has(reason)) return saved ? why : t("{why} The earlier setting is back.", { why });
  return saved ? t("Saved, but not in force everywhere. {why}", { why }) : t("That did not work, so the earlier setting is back. {why}", { why });
}

/** Stored, and in force by itself later. APPLIED is the save's answer: "pending" or "later". */
export function appliedLaterText(applied, t) {
  if (applied === "pending") return t("Saved. It is still being applied; you are told if it does not work.");
  if (applied === "later") return t("Saved. It takes effect the next time you sign in.");
  return "";
}
