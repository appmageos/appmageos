import { open } from "node:fs/promises";
import { validateBackgroundTasks } from "../../client/core/BackgroundTaskContract.js";

const MAX_BYTES = 8 * 1024 * 1024;
const fields = new Set(["id", "type", "kind", "status", "phase", "progress", "speed", "remainingTime", "message", "title", "description", "error", "startTime", "endTime", "appId", "providerId", "files", "file", "metadata", "channel", "category", "pausable", "cancellable"]);
const unavailable = message => Object.assign(new Error(message), { code: "STATE_UNAVAILABLE" });

/** One bounded read through an owned descriptor, then whole-array validation. */
export async function readBackgroundTaskHistory(statePath) {
  let handle;
  try { handle = await open(statePath, "r"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  let bytes;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_BYTES) throw unavailable("Background history exceeds its file budget");
    const chunks = [], buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > MAX_BYTES) throw unavailable("Background history grew beyond its byte budget");
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    bytes = Buffer.concat(chunks);
  } finally { await handle.close(); }
  const records = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!Array.isArray(records) || records.length > 10000) throw unavailable("Background history must be a bounded record array");
  // Security scans that found threats were once saved as "warning", outside the job vocabulary;
  // without this every job read after a session restart failed. They finished, so read them as completed.
  for (const record of records) if (record?.status === "warning" && record.type === "security-scan") record.status = "completed";
  validateBackgroundTasks(records);
  for (const record of records) {
    if (Object.keys(record).some(key => !fields.has(key))) throw unavailable("Background history contains unsupported controller properties");
    if (record.progress !== undefined && (!Number.isFinite(record.progress) || record.progress < 0 || record.progress > 100)) throw unavailable("Background history progress is malformed");
  }
  return records;
}
