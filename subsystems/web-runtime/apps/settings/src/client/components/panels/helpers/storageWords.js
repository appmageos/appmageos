import { PersonError } from "../../OperationError.js";

// What the Cloud Drives, File Sync and Backup pages say about a state, a last result, a plan and a failure: in words, never with the storage
// service's own codes and messages. A code nobody named here says nothing; the log and Tasks have it.

const STATES = {
  active: "Active", inactive: "Not running", failed: "Failed", idle: "Idle", queued: "Queued", running: "Working…", ready: "Ready",
  suspended: "Needs repair", "needs-initialization": "Needs repair", blocked: "Blocked", waiting: "Queued",
};
const LAST_RUN_FAILED = "The last run failed. Details are in Tasks.";
const REASONS = {
  synchronized: "Everything is up to date.", reconciled: "Everything is up to date.", "backup-complete": "The last backup worked.",
  "repository-verified": "The backup was checked and is in order.", "retention-complete": "Old backups were removed.", "restore-staged": "The restore is ready for its security scan.",
  "restore-cancelled": "The restore was cancelled.", "backup-cancelled": "The backup was cancelled.", "recovery-key-added": "The recovery key was added.",
  "account-paused": "Its storage account is paused in Online Accounts.", "account-identity-changed": "The user it belongs to was made anew. Remove it, then create it again.",
  "provider-timeout": "The cloud storage did not answer in time.", "repository-not-initialized": "Initialize it before the first backup.",
  "sentinel-not-established": "Repair compares both sides before the first sync.",
};

export const stateWords = (state, panel) => (STATES[state] ? panel.t(STATES[state]) : "");
export function reasonWords(reason, panel) {
  if (REASONS[reason]) return panel.t(REASONS[reason]);
  return /fail|error|timeout|unavailable|denied/iu.test(String(reason || "")) ? panel.t(LAST_RUN_FAILED) : "";
}
export const modeWords = (mode, panel) => panel.t({ "upload-replica": "This device to cloud", "download-replica": "Cloud to this device" }[mode] || "Keep both sides the same");
export const retentionWords = (retention, panel) => panel.t(retention === "extended" ? "Keeps a longer history" : "Keeps the standard history");
export function scheduleWords(schedule, panel) {
  const plan = typeof schedule === "string" ? { mode: schedule } : schedule || {};
  if (plan.mode === "daily") return plan.time ? panel.t("Every day at {time}", { time: plan.time }) : panel.t("Every day");
  if (plan.mode === "weekly") return plan.time ? panel.t("Every week, days: {count}, at {time}", { count: plan.weekdays?.length || 1, time: plan.time }) : panel.t("Every week");
  if (plan.mode === "interval") return panel.t({ hours: "Hours between backups: {count}", days: "Days between backups: {count}", weeks: "Weeks between backups: {count}" }[plan.unit] || "Every day", { count: plan.every });
  return panel.t("Only when I run it");
}

/** An error whose message is already a translated sentence for the person. */
export const told = (message) => new PersonError(message);
/** What the person reads about a failed action. */
export function storageProblem(error, panel) {
  if (error instanceof PersonError) return error.message;
  panel.log?.warn?.("A storage action failed", { code: error?.code, error: error?.message });
  const text = String(error?.message || "");
  if (/elevation not granted/iu.test(text)) return panel.t("Nothing was changed: an administrator has to approve this.");
  if (/administrator|NotAuthorized/iu.test(text)) return panel.t("Your account can't make this change. Ask an administrator of this computer to sign in and do it.");
  if (error?.code === "UPLOADS_WAITING") return panel.t("Files are still waiting to be uploaded. Wait for the upload, or remove the drive again and decide.");
  return panel.t("That didn't work. Try again.");
}
