import { contractError } from "@appmage/app-sdk";
const SUMMARY_LIMIT = 128;
/** What a person reads for a printer's status; `state` is the print system's own English line. */
export const PRINTER_WORDS = Object.freeze({ ready: "Ready", printing: "Printing", paused: "Paused" });

/** What a person reads for a job's state, and for the trouble that stops it. */
export const JOB_WORDS = Object.freeze({ waiting: "Waiting to print", held: "On hold", printing: "Printing", stopped: "Stopped", cancelled: "Cancelled", failed: "Failed", finished: "Finished" });
export const REASON_WORDS = Object.freeze({
  "paper-empty": "The printer is out of paper", "paper-jam": "Paper is stuck in the printer", "ink-empty": "The printer is out of ink or toner",
  "cover-open": "The printer is open", unreachable: "The printer can't be reached", "driver-problem": "The printer's driver is missing or not allowed",
  "sign-in-needed": "The printer asks for a user name and password", "document-problem": "The printer can't print this kind of document"
});

/** Pauses before a print system that doesn't answer is asked again; the last one repeats. */
export const RETRY_DELAYS = Object.freeze([2000, 5000, 15000, 30000]);

/**
 * Pure domain state and operation engine for Print Queue.
 * Decoupled from direct DOM rendering and shared between human UI and agent contract.
 */
export class PrintQueueModel {
  constructor(initial = {}) {
    this.listeners = new Set();
    this.printers = [];
    this.jobs = [];
    this.queries = initial.queries || { notCompleted: { ok: true }, completed: { ok: true } };
    if (initial.printers) this.setPrinters(initial.printers);
    if (initial.jobs) this.setJobs(initial.jobs);
    this.isLoading = Boolean(initial.isLoading);
    this.lastRefreshError = null;
    this.delegate = initial.delegate || null;
    this.retryTimer = null;
    this.retries = 0;
    this.running = new Set();
  }

  /** One change at a time for a printer or a job, also while an administrator is still asked: answered twice, a job would print twice. */
  async alone(target, change) {
    if (this.running.has(target)) throw contractError("COMMAND_BUSY", "The last change of this is still going on; the window may still ask for an administrator");
    this.running.add(target);
    try { return await change(); } finally { this.running.delete(target); }
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(eventType) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener({ type: eventType, state });
      } catch {
        // Observer failure must not corrupt domain state
      }
    }
  }

  validateIdentifier(val, kind) {
    if (typeof val !== "string" || !val.trim()) {
      throw contractError("INVALID_COMMAND_INPUT", `${kind} identifier must be a non-empty string`);
    }
    const clean = val.trim();
    if (clean.startsWith("-") || /[\s/\n\r]/.test(clean)) {
      throw contractError("INVALID_COMMAND_INPUT", `Unsafe or command-option shaped ${kind} target: ${clean}`);
    }
    return clean;
  }

  setPrinters(printers = []) {
    const before = JSON.stringify(this.printers);
    this.printers = (printers || []).map(p => ({
      name: String(p.name || ""),
      state: String(p.state || ""),
      ...(PRINTER_WORDS[p.status] ? { status: p.status } : {}),
      isDefault: Boolean(p.isDefault),
      isPaused: p.status === "paused" || /disabled|paused/i.test(p.state || "")
    }));
    this.changed("printers", before, this.printers);
  }

  setJobs(jobs = []) {
    const before = JSON.stringify(this.jobs);
    this.jobs = (jobs || []).map(j => ({
      id: String(j.id || ""),
      printer: String(j.printer || (j.id ? String(j.id).replace(/-\d+$/u, "") : "")),
      owner: String(j.owner || ""),
      submitted: String(j.submitted || ""),
      queueState: String(j.queueState || "not-completed"),
      ...(j.title ? { title: String(j.title) } : {}),
      ...(JOB_WORDS[j.state] ? { state: j.state } : {}),
      ...(REASON_WORDS[j.reason] ? { reason: j.reason } : {})
    }));
    this.changed("jobs", before, this.jobs);
  }

  /** The list is asked for every few seconds; what didn't change isn't drawn again (it would take the keyboard focus). */
  changed(kind, before, now) {
    if (before === JSON.stringify(now)) return;
    this.notify(kind);
    this.delegate?.onRender?.();
  }

  /** Asks again by itself while the print system doesn't answer; any refresh replaces the waiting one. */
  scheduleRetry() {
    if (this.destroyed) return;
    const delay = RETRY_DELAYS[Math.min(this.retries, RETRY_DELAYS.length - 1)];
    this.retries += 1;
    this.retryTimer = setTimeout(() => this.refresh().catch(() => {}), delay);
    this.retryTimer?.unref?.();
  }

  async refresh() {
    clearTimeout(this.retryTimer);
    const failedBefore = this.lastRefreshError;
    this.isLoading = true;
    this.notify("loading");
    try {
      if (this.delegate?.onRefresh) {
        const data = await this.delegate.onRefresh();
        if (data?.printers) this.setPrinters(data.printers);
        if (data?.jobs) this.setJobs(data.jobs);
        if (data?.queries) this.queries = { ...data.queries };
      }
      this.lastRefreshError = null;
      this.retries = 0;
      return {
        refreshed: true,
        printerCount: this.printers.length,
        jobCount: this.jobs.length,
        queries: { ...this.queries }
      };
    } catch (error) {
      this.lastRefreshError = String(error?.code || "PRINT_QUEUE_REFRESH_FAILED").slice(0, 64);
      this.queries = { notCompleted: { ok: false, stale: true }, completed: { ok: false, stale: true } };
      this.scheduleRetry();
      throw error;
    } finally {
      this.isLoading = false;
      this.notify("refresh");
      // Asking again with the same outcome changes nothing on screen (and keeps the keyboard focus).
      if (!this.shown || failedBefore !== this.lastRefreshError) { this.shown = true; this.delegate?.onRender?.(); }
    }
  }

  /** Reads the list again after a change. Without an answer the change isn't known to have failed, and isn't reported as failed. */
  async readBack(what) {
    try { await this.refresh(); } catch (cause) {
      throw Object.assign(contractError("VERIFICATION_FAILED", `${what} was asked for, but the print system doesn't answer, so it isn't known whether it happened`), { cause });
    }
  }

  async pausePrinter(printerName) {
    const clean = this.validateIdentifier(printerName, "Printer");
    const target = this.printers.find(p => p.name === clean);
    if (!target) {
      throw contractError("INVALID_COMMAND_INPUT", `Discovered printer not found: ${clean}`);
    }
    if (!this.delegate?.onPausePrinter) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Printer mutation delegate unavailable");
    }
    await this.alone(`printer ${clean}`, () => this.delegate.onPausePrinter(clean, true));
    await this.readBack("Pausing the printer");
    const actual = this.printers.find(p => p.name === clean);
    if (!actual || !actual.isPaused) {
      throw contractError("VERIFICATION_FAILED", `Printer ${clean} failed to enter paused state`);
    }
    this.notify("printer-paused");
    this.delegate?.onRender?.();
    return { printer: clean, isPaused: true, state: actual.state };
  }

  async resumePrinter(printerName) {
    const clean = this.validateIdentifier(printerName, "Printer");
    const target = this.printers.find(p => p.name === clean);
    if (!target) {
      throw contractError("INVALID_COMMAND_INPUT", `Discovered printer not found: ${clean}`);
    }
    if (!this.delegate?.onPausePrinter) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Printer mutation delegate unavailable");
    }
    await this.alone(`printer ${clean}`, () => this.delegate.onPausePrinter(clean, false));
    await this.readBack("Resuming the printer");
    const actual = this.printers.find(p => p.name === clean);
    if (!actual || actual.isPaused) {
      throw contractError("VERIFICATION_FAILED", `Printer ${clean} failed to resume`);
    }
    this.notify("printer-resumed");
    this.delegate?.onRender?.();
    return { printer: clean, isPaused: false, state: actual.state };
  }

  async cancelJob(jobId) {
    const clean = this.validateIdentifier(jobId, "Job");
    const target = this.jobs.find(j => j.id === clean);
    if (!target) {
      throw contractError("INVALID_COMMAND_INPUT", `Observed print job not found: ${clean}`);
    }
    // As in the window: only a job that hasn't ended can be cancelled, only one that has ended printed again.
    if (target.queueState === "completed") throw contractError("CONTROL_NOT_ACTIONABLE", `Print job ${clean} has already ended (${target.state || "completed"}); there is nothing to cancel`);
    if (!this.delegate?.onCancelJob) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Job cancellation delegate unavailable");
    }
    await this.alone(`job ${clean}`, () => this.delegate.onCancelJob(clean));
    await this.readBack("Cancelling the print job");
    if (!this.queries?.notCompleted?.ok) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Cannot verify job cancellation: active jobs query failed");
    }
    const stillActive = this.jobs.some(j => j.id === clean && j.queueState === "not-completed");
    if (stillActive) {
      throw contractError("VERIFICATION_FAILED", `Print job ${clean} is still active in queue`);
    }
    if (this.jobs.find(j => j.id === clean)?.state === "finished") {
      throw contractError("VERIFICATION_FAILED", `Print job ${clean} had already gone to the printer before it could be cancelled`);
    }
    this.notify("job-cancelled");
    this.delegate?.onRender?.();
    return { id: clean, cancelled: true };
  }

  async retryJob(jobId) {
    const clean = this.validateIdentifier(jobId, "Job");
    const target = this.jobs.find(j => j.id === clean);
    if (!target) {
      throw contractError("INVALID_COMMAND_INPUT", `Observed print job not found: ${clean}`);
    }
    if (target.queueState !== "completed") throw contractError("CONTROL_NOT_ACTIONABLE", `Print job ${clean} hasn't ended yet; it can't be printed again`);
    if (!this.delegate?.onRetryJob) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Job retry delegate unavailable");
    }
    await this.alone(`job ${clean}`, () => this.delegate.onRetryJob(clean));
    await this.readBack("Printing the job again");
    if (!this.queries?.notCompleted?.ok) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Cannot verify job retry: active jobs query failed");
    }
    // The print system took the restart. A short job can have ended again by now; its state says how.
    const job = this.jobs.find(j => j.id === clean && (j.queueState !== "completed" || ["finished", "failed"].includes(j.state)));
    if (!job) {
      throw contractError("VERIFICATION_FAILED", `Retried print job ${clean} not active in queue`);
    }
    this.notify("job-retried");
    this.delegate?.onRender?.();
    return { id: clean, retried: true, ...(job.state ? { state: job.state } : {}) };
  }

  getState() {
    return {
      printerCount: this.printers.length,
      jobCount: this.jobs.length,
      isLoading: this.isLoading,
      lastRefreshError: this.lastRefreshError,
      queries: { ...this.queries },
      printers: this.printers.slice(0, SUMMARY_LIMIT).map(p => ({ ...p })),
      jobs: this.jobs.slice(0, SUMMARY_LIMIT).map(j => ({ ...j })),
      truncated: this.printers.length > SUMMARY_LIMIT || this.jobs.length > SUMMARY_LIMIT
    };
  }

  getPrinters() {
    return {
      printers: this.printers.slice(0, SUMMARY_LIMIT).map(p => ({ ...p })),
      total: this.printers.length, truncated: this.printers.length > SUMMARY_LIMIT,
      ...(this.lastRefreshError ? { error: this.lastRefreshError } : {})
    };
  }

  getJobs() {
    return {
      jobs: this.jobs.slice(0, SUMMARY_LIMIT).map(j => ({ ...j })),
      total: this.jobs.length, truncated: this.jobs.length > SUMMARY_LIMIT,
      ...(this.lastRefreshError ? { error: this.lastRefreshError } : {})
    };
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.retryTimer);
    this.listeners.clear();
  }
}
