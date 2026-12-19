/** Shared job identity/state vocabulary; not a command or application registry. */
export const TASK_STATUSES = ["pending", "running", "paused", "completed", "failed", "cancelled", "done", "error"];
export const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled", "done", "error"];
export const INTERACTION_ACTIONS = ["quarantine", "delete", "keep-blocked", "ignore-once", "cancel", "confirm", "retry", "reauthenticate"];
export const taskIdentitySchema = { type: "object", additionalProperties: false, required: ["id", "startTime", "systemJob", "status"], properties: {
  id: { type: "string", maxLength: 128 }, startTime: { type: "integer", minimum: 1 }, systemJob: { type: "boolean" },
  status: { type: "string", enum: TASK_STATUSES }
} };
const fail = (code, message) => Object.assign(new Error(message), { code });
export const terminalTask = task => TERMINAL_TASK_STATUSES.includes(task?.status);
export function backgroundTaskIdentity(task) {
  if (!task || typeof task.id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/u.test(task.id) || !Number.isSafeInteger(task.startTime) || task.startTime < 1 || !TASK_STATUSES.includes(task.status) || task.systemJob !== undefined && typeof task.systemJob !== "boolean")
    throw fail("STATE_UNAVAILABLE", "Background task identity/state is malformed");
  return { id: task.id, startTime: task.startTime, systemJob: task.systemJob === true, status: task.status };
}
export function assertBackgroundTaskIdentity(task, expected) {
  if (!task) throw fail("TARGET_NOT_FOUND", "The background task no longer exists");
  const current = backgroundTaskIdentity(task);
  if (!expected || ["id", "startTime", "systemJob", "status"].some(key => current[key] !== expected[key]))
    throw fail("STALE_TARGET", "The background task incarnation or status changed");
  return current;
}
export function taskControlAvailable(task, action) {
  if (action === "remove") return terminalTask(task);
  if (action === "pause") return !task.systemJob && task.pausable === true && task.status === "running";
  if (action === "resume") return !task.systemJob && task.pausable === true && task.status === "paused";
  if (action === "cancel") return task.cancellable === true && ["pending", "running", "paused"].includes(task.status);
  return false;
}
export function validateBackgroundTasks(tasks) {
  if (!Array.isArray(tasks)) throw fail("STATE_UNAVAILABLE", "Background task inventory is unavailable");
  const seen = new Set();
  for (const task of tasks) {
    const identity = backgroundTaskIdentity(task);
    if (seen.has(identity.id)) throw fail("AMBIGUOUS_TARGET", "Background task IDs are duplicated");
    seen.add(identity.id);
  }
  return tasks;
}
export async function backgroundHistorySnapshot(tasks) {
  const targets = validateBackgroundTasks(tasks).filter(terminalTask).map(backgroundTaskIdentity).sort((a, b) => a.id.localeCompare(b.id));
  const bytes = new TextEncoder().encode(JSON.stringify(targets));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return { targets, revision: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("") };
}
