// One Root1 DownloadManager transfer, run to an end state (First-Run spec §2).
//
// The worker (appmage-download-worker) ends a job with reason "network-unavailable" when the
// source cannot be reached (no internet, a network sign-in page); the .part file stays in the
// cache. This runner then waits -- no timers, no retry loop -- for the one connectivity signal
// (PlatformCapabilityService "connectivity-changed") to leave unavailable/blocked, and starts the
// same transfer again, which resumes the .part. A real failure (not found, refused, damaged file,
// disk full) ends with a DownloadFailedError whose `code` the UI turns into a translated sentence;
// its message never carries a URL or tool output. Every poll has a stall deadline.

const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);

export const WAITING_FOR_NETWORK = "waiting-for-network";
export const NETWORK_UNAVAILABLE = "network-unavailable";

/** The worker's reason codes plus the runner's own ("stalled", "cancelled"), each with the
 *  English sentence that is also the translation key the UI shows. */
export const DOWNLOAD_FAILURES = Object.freeze({
  "network-unavailable": "The internet connection is not available.",
  "not-found": "The file is no longer available from its download source.",
  rejected: "The download source refused the request.",
  "server-unavailable": "The download source is not responding right now. Try again later.",
  "checksum-mismatch": "The downloaded file was damaged and has been discarded. Try again.",
  "disk-full": "There is not enough free disk space.",
  "write-failed": "The file could not be saved on this machine.",
  "too-large": "The file is larger than allowed.",
  stalled: "The download stopped making progress. Try again.",
  cancelled: "The download was cancelled.",
  "transfer-failed": "The download could not be completed. Try again.",
});

export class DownloadFailedError extends Error {
  constructor(code, detail = null) {
    const known = Object.hasOwn(DOWNLOAD_FAILURES, code) ? code : "transfer-failed";
    super(DOWNLOAD_FAILURES[known]);
    this.name = "DownloadFailedError";
    this.code = known;
    this.detail = detail; // for the log only, never shown
  }
}

/** The failure code of a terminal job record (an older worker's free-text reason is generic). */
export function failureCode(record) {
  if (record?.state === "cancelled") return "cancelled";
  if (record?.phase === WAITING_FOR_NETWORK) return NETWORK_UNAVAILABLE;
  const reason = typeof record?.reason === "string" ? record.reason : "";
  return Object.hasOwn(DOWNLOAD_FAILURES, reason) ? reason : "transfer-failed";
}

const isOffline = (c) => c?.state === "unavailable" || c?.state === "blocked";

// Failures another try cannot fix by itself, whatever the network does.
const FINAL_FAILURES = new Set(["cancelled", "checksum-mismatch", "disk-full", "write-failed", "too-large"]);

/**
 * Wait-for-network plumbing over PlatformCapabilityService (getConnectivity/onConnectivity).
 * `null` (tests, a session without the service) reads as "unknown", which is never offline.
 * Every wait subscribes before it reads the state (no lost change) and always unsubscribes.
 */
/** Resolves when `signal` aborts (never without one); `off()` drops the listener. */
function abortWaiter(signal) {
  let off = () => {};
  const promise = new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) { resolve(); return; }
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    off = () => signal.removeEventListener("abort", onAbort);
  });
  return { promise, off: () => off() };
}

const cancelled = () => new DownloadFailedError("cancelled");

function connectivityOf(source, signal = null) {
  const current = async () => {
    try { return (await source?.getConnectivity?.()) || null; } catch { return null; }
  };
  const subscribe = (listener) => {
    try { return source?.onConnectivity?.(listener) || (() => {}); } catch { return () => {}; }
  };
  return {
    current,
    /** While the signal says offline: call `onWait` once and resolve true on the change that
     *  ends it. Resolves false at once when it is not offline. */
    async waitWhileOffline(onWait) {
      let off = () => {};
      let release;
      const changed = new Promise((resolve) => { release = resolve; });
      off = subscribe((next) => { if (!isOffline(next)) release(); });
      const abort = abortWaiter(signal);
      try {
        if (!isOffline(await current())) return false;
        onWait();
        await Promise.race([changed, abort.promise]);
        if (signal?.aborted) throw cancelled();
        return true;
      } finally {
        off();
        abort.off();
      }
    },
    /** Resolves on the next connectivity change that is not offline, or after `ms`. */
    changeOrTimeout(ms) {
      const abort = abortWaiter(signal);
      return new Promise((resolve, reject) => {
        let off = () => {};
        const finish = () => { clearTimeout(timer); off(); abort.off(); if (signal?.aborted) reject(cancelled()); else resolve(); };
        const timer = setTimeout(finish, ms);
        off = subscribe((next) => { if (!isOffline(next)) finish(); });
        abort.promise.then(() => { if (signal) finish(); });
      });
    },
  };
}

/**
 * Runs one transfer to success, waiting for the network as often as it is lost.
 *
 * @param {object} o
 * @param {{create:Function, get:Function, cancel?:Function}} o.root1 DownloadManager client
 * @param {object} o.spec DownloadCreate spec (same artifact each time, so a new job resumes the .part)
 * @param {object|null} o.connectivity PlatformCapabilityService (or null)
 * @param {(update:{phase:string, percent:number|null}) => void} [o.onUpdate]
 * @param {AbortSignal} [o.signal] cancels the transfer (the running job too) and any wait; ends
 *   with DownloadFailedError code "cancelled"
 * @param {number[]} [o.confirmDelaysMs] when the signal does not say offline but the worker could not
 *   reach the source: wait this long (or for a connectivity change) before each new try, then give up
 * @returns {Promise<object>} the succeeded job record
 */
export async function runDownloadJob({
  root1, spec, connectivity = null, onUpdate = () => {}, log = null, signal = null,
  pollIntervalMs = 1000, stallMs = 5 * 60_000, confirmDelaysMs = [30_000, 60_000, 120_000, 300_000],
}) {
  const net = connectivityOf(connectivity, signal);
  const waiting = (percent = null) => onUpdate({ phase: WAITING_FOR_NETWORK, percent });
  let unconfirmed = 0;
  for (;;) {
    // Rule 1: ask before starting. Offline now -> say so and wait for the change, no attempt.
    if (await net.waitWhileOffline(() => waiting())) unconfirmed = 0;
    if (signal?.aborted) throw cancelled();

    const job = await root1.create(spec).catch((error) => ({ ok: false, error: error?.message }));
    if (!job?.ok || !job?.jobId) {
      log?.warn?.("download job could not be created", { artifact: spec?.artifact, error: job?.error || "no jobId returned" });
      throw new DownloadFailedError("transfer-failed", job?.error || "no jobId returned");
    }
    const record = await pollUntilTerminal({ root1, jobId: job.jobId, pollIntervalMs, stallMs, log, signal,
      onTick: (r) => onUpdate({ phase: "downloading", percent: r?.progress ?? null }) });
    if (record.state === "succeeded") return record;
    if (signal?.aborted) throw cancelled();

    const code = failureCode(record);
    // A sign-in page can answer with its own 403/404: while the signal says offline, a source
    // failure is the network's, not the file's.
    const networkDown = code === NETWORK_UNAVAILABLE || (!FINAL_FAILURES.has(code) && isOffline(await net.current()));
    if (!networkDown) {
      log?.warn?.("download failed", { artifact: spec?.artifact, code, reason: record?.reason ?? null });
      throw new DownloadFailedError(code, record?.reason ?? null);
    }
    waiting(record?.progress ?? null);
    // Rule 2: pause while offline and wake once, immediately, on the change (top of the loop).
    if (await net.waitWhileOffline(() => {})) { unconfirmed = 0; continue; }
    // The signal says online (or does not know) yet the source was unreachable: bounded backoff,
    // cut short by a connectivity change, then a clear end state instead of waiting forever.
    if (unconfirmed >= confirmDelaysMs.length) {
      log?.warn?.("download source unreachable while the network looks up", { artifact: spec?.artifact });
      throw new DownloadFailedError(NETWORK_UNAVAILABLE, record?.reason ?? null);
    }
    await net.changeOrTimeout(confirmDelaysMs[unconfirmed++]);
  }
}

/** Polls a job to a terminal state. Every poll has a deadline: no change at all (state, phase,
 *  progress, generation) for `stallMs`, including a Root1 that stops answering, ends it. An
 *  aborted `signal` asks Root1 to cancel the job once and keeps polling to its real end state. */
export async function pollUntilTerminal({ root1, jobId, onTick = () => {}, pollIntervalMs = 1000, stallMs = 5 * 60_000, log = null, signal = null }) {
  let fingerprint = null;
  let changedAt = Date.now();
  let cancelSent = false;
  for (;;) {
    if (signal?.aborted && !cancelSent) {
      cancelSent = true;
      try { await root1.cancel?.(jobId); } catch (error) { log?.warn?.("download job cancel failed", { jobId, error: error?.message }); }
    }
    let record = null;
    try {
      const result = await root1.get(jobId);
      record = result?.job || result;
    } catch (error) {
      log?.debug?.("download job poll failed", { jobId, error: error?.message });
    }
    if (record) {
      onTick(record);
      if (TERMINAL_STATES.has(record.state)) return record;
      const next = [record.state, record.phase, record.progress, record.generation, record.updatedAt].join("|");
      if (next !== fingerprint) { fingerprint = next; changedAt = Date.now(); }
    }
    if (Date.now() - changedAt >= stallMs) {
      try { await root1.cancel?.(jobId); } catch {}
      throw new DownloadFailedError("stalled", `no job change for ${stallMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}
