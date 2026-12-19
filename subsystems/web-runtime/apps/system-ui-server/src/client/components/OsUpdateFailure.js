// Why a system update failed, in the person's words: one set for Settings > Updates and the notification.
// The codes are Root1's (system_update.FAILURE_CODES). Root1's own text is for the log only.
export const FAILURE_WORDS = Object.freeze({
  "no-space": "There isn't enough free space for this update. Free some space, then try again.",
  "slot-too-small": "This update doesn't fit this computer's system partition. AppMageOS has to be reinstalled to get it.",
  download: "The update couldn't be downloaded. Check your connection, then try again.",
  verify: "The downloaded update didn't pass its safety check, so it was not installed. Try again later.",
  "restart-prepare": "The update was downloaded, but the restart couldn't be prepared. Try again.",
  failed: "Something went wrong while preparing the update. Try again later.",
});
const NO_SPACE_WITH_SIZES = "This update needs {need} of free space and {free} is free. Free some space, then try again.";

export function updateSize(bytes) {
  const mb = Number(bytes) / 1e6;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** The reason for a FAILED update status, translated by `t(key, params)`; an unknown code reads as "failed". */
export function updateFailureText(t, { failureCode, failureNeedBytes, failureFreeBytes } = {}) {
  if (failureCode === "no-space" && Number(failureNeedBytes) > 0 && Number.isFinite(failureFreeBytes)) {
    return t(NO_SPACE_WITH_SIZES, { need: updateSize(failureNeedBytes), free: updateSize(failureFreeBytes) });
  }
  return t(Object.hasOwn(FAILURE_WORDS, failureCode) ? FAILURE_WORDS[failureCode] : FAILURE_WORDS.failed);
}

/** False for a failure that trying again can never fix. */
export const updateCanRetry = ({ failureCode } = {}) => failureCode !== "slot-too-small";
