import { stat } from "node:fs/promises";
import path from "node:path";
import { WAITS_TO_OPEN, waitingToOpenText } from "../../client/components/OsWaitingToOpen.js";
import { freeSpaceAt } from "../helpers/storage-space.js";
import { roomForCopy } from "./changeOnce.js";

const REASONS = new Set(["NO_SPACE", "NOT_WRITABLE", "COPY_NOT_WHOLE"]);
const inEnglish = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, name) => values[name] ?? all);

/**
 * Why a database could not be opened, as every use of it says until it opens: one error (code WAITS_TO_OPEN) with
 * words a person can read and `details` ({ app, reason, neededBytes, freeBytes }) for the app's own language. A full
 * disk is recognised by the free space: SQLite then fails in many ways ("disk I/O error"), also before any change.
 * Any other error comes back as it is.
 */
export async function whyNotOpen({ app, dbPath, error, freeBytes = freeBytesAt }) {
  const free = error?.details?.freeBytes ?? await freeBytes(path.dirname(dbPath)).catch(() => null);
  const needed = error?.details?.neededBytes ?? roomForCopy(await sizeOf(dbPath) + await sizeOf(`${dbPath}-wal`));
  const reason = REASONS.has(error?.code) ? error.code : free !== null && free < roomForCopy(0) ? "NO_SPACE" : null;
  if (!reason) return error;
  // A limit on the person's own folder also reads as a full disk; the disk's numbers would then say that it fits.
  const sizes = reason === "NO_SPACE" && free !== null && free < needed;
  const details = { app, reason, ...(sizes ? { neededBytes: needed, freeBytes: free } : {}) };
  const { title, lines } = waitingToOpenText(details, inEnglish);
  return Object.assign(new Error(`${title}. ${lines.join(" ")}`), { code: WAITS_TO_OPEN, details, cause: error });
}

const sizeOf = async (file) => (await stat(file).catch(() => null))?.size || 0;
const freeBytesAt = async (directory) => (await freeSpaceAt(directory)).availableBytes;

/** Opens a service's data at its start and, while that can't be done, again and again until it is open. */
export class OpensByItself {
  constructor({ log = null, againMs = 10_000, copyAgainMs = 5 * 60_000 } = {}) {
    Object.assign(this, { log, againMs, copyAgainMs, timer: null, stopped: false, said: null });
  }

  /**
   * @param {() => Promise<void>} open opens the data; an error of whyNotOpen() means "not yet"
   * @param {(late: boolean) => Promise<void>} opened the rest of the start, once; `late` when people were told to wait
   * @returns {Promise<boolean>} whether it is open now
   */
  async start(open, opened) {
    this.stopped = false;
    try { await open(); } catch (error) {
      if (error?.code !== WAITS_TO_OPEN) throw error;
      this.#again(open, opened, error);
      return false;
    }
    await opened(false);
    return true;
  }

  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = null; }

  #again(open, opened, error) {
    if (this.stopped) return;
    const reason = error?.details?.reason || error?.code || "UNKNOWN";
    if (reason !== this.said) this.log?.error?.("The data can't be opened yet; it is as it was and is tried again", { reason, ...error?.details, error: error?.cause?.message || error?.message });
    this.said = reason;
    // A copy that did not come out whole is a whole copy each time, and another kind of error rarely goes away.
    this.timer = setTimeout(async () => {
      try { await open(); } catch (next) { this.#again(open, opened, next); return; }
      if (this.stopped) return;
      this.said = null;
      this.log?.info?.("The data is open now");
      try { await opened(true); } catch (failed) { this.log?.error?.("The start after a wait did not finish", { error: failed?.message }); }
    }, ["NO_SPACE", "NOT_WRITABLE"].includes(reason) ? this.againMs : this.copyAgainMs);
    this.timer.unref?.();
  }
}
