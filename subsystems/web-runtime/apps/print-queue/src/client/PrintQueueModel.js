import { contractError } from "@appmage/app-sdk";
const SUMMARY_LIMIT = 128;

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
    this.printers = (printers || []).map(p => ({
      name: String(p.name || ""),
      state: String(p.state || ""),
      isDefault: Boolean(p.isDefault),
      isPaused: /disabled|paused/i.test(p.state || "")
    }));
    this.notify("printers");
    this.delegate?.onRender?.();
  }

  setJobs(jobs = []) {
    this.jobs = (jobs || []).map(j => ({
      id: String(j.id || ""),
      printer: String(j.printer || (j.id ? String(j.id).split("-")[0] : "")),
      owner: String(j.owner || ""),
      submitted: String(j.submitted || ""),
      queueState: String(j.queueState || "not-completed")
    }));
    this.notify("jobs");
    this.delegate?.onRender?.();
  }

  async refresh() {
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
      return {
        refreshed: true,
        printerCount: this.printers.length,
        jobCount: this.jobs.length,
        queries: { ...this.queries }
      };
    } catch (error) {
      this.lastRefreshError = String(error?.code || "PRINT_QUEUE_REFRESH_FAILED").slice(0, 64);
      this.queries = { notCompleted: { ok: false, stale: true }, completed: { ok: false, stale: true } };
      throw error;
    } finally {
      this.isLoading = false;
      this.notify("refresh");
      this.delegate?.onRender?.();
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
    await this.delegate.onPausePrinter(clean, true);
    await this.refresh();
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
    await this.delegate.onPausePrinter(clean, false);
    await this.refresh();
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
    if (!this.delegate?.onCancelJob) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Job cancellation delegate unavailable");
    }
    await this.delegate.onCancelJob(clean);
    await this.refresh();
    if (!this.queries?.notCompleted?.ok) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Cannot verify job cancellation: active jobs query failed");
    }
    const stillActive = this.jobs.some(j => j.id === clean && j.queueState === "not-completed");
    if (stillActive) {
      throw contractError("VERIFICATION_FAILED", `Print job ${clean} is still active in queue`);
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
    if (!this.delegate?.onRetryJob) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Job retry delegate unavailable");
    }
    await this.delegate.onRetryJob(clean);
    await this.refresh();
    if (!this.queries?.notCompleted?.ok) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Cannot verify job retry: active jobs query failed");
    }
    const job = this.jobs.find(j => j.id === clean && j.queueState === "not-completed");
    if (!job) {
      throw contractError("VERIFICATION_FAILED", `Retried print job ${clean} not active in queue`);
    }
    this.notify("job-retried");
    this.delegate?.onRender?.();
    return { id: clean, retried: true };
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
      total: this.printers.length, truncated: this.printers.length > SUMMARY_LIMIT
    };
  }

  getJobs() {
    return {
      jobs: this.jobs.slice(0, SUMMARY_LIMIT).map(j => ({ ...j })),
      total: this.jobs.length, truncated: this.jobs.length > SUMMARY_LIMIT
    };
  }

  destroy() {
    this.listeners.clear();
  }
}
