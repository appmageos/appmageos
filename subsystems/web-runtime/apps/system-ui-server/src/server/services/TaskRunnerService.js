import { setTimeout as delay } from "node:timers/promises";
import { BaseService, withFileLock, writeJsonAtomic, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { assertBackgroundTaskIdentity, backgroundTaskIdentity, terminalTask } from "../../client/core/BackgroundTaskContract.js";
import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import crypto from "crypto";
import { readBackgroundTaskHistory } from "../helpers/background-task-state.js";
import { TransferStages } from "../helpers/transfer-stages.js";
import { serverText } from "../desktop/serverText.js";
import { fileOutcome, fileOutcomeText, fileProgressText, fileReason } from "../../client/core/FileOperationText.js";

const MAX_SOURCES = 5000;
const FILE_TASKS = new Set(["copy", "move", "delete", "compress", "extract"]);
/** A copy that took longer than this says when it is finished (its window may be long closed). */
const LONG_TRANSFER_MS = 20_000;
const OWNER_NAMES = { "org.appmage.Machines": "Machines", "org.appmage.AppCenter": "App Center", "org.appmage.Files": "Files", "org.appmage.Settings": "Settings" };

const downloadHeaders = {
  "Accept-Encoding": "identity",
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
};

function transferLength(response) {
  const length = Number(response.headers.get("content-length"));
  return !response.headers.has("content-encoding") && Number.isSafeInteger(length) && length > 0 ? length : null;
}

export async function probeDownloadBytes(url, redirect = "follow") {
  try {
    const signal = AbortSignal.timeout(3500);
    const head = range => fetch(url, {
      method: "HEAD", redirect, headers: range ? { ...downloadHeaders, Range: "bytes=0-0" } : downloadHeaders, signal
    });
    const response = await head(false);
    if (response.status !== 200 || response.headers.has("content-encoding")) return null;
    const length = transferLength(response);
    if (length || response.headers.get("accept-ranges") !== "bytes") return length;
    // Some registries omit Content-Length but report the full size on a ranged HEAD.
    const partial = await head(true);
    if (partial.status !== 206 || partial.headers.has("content-encoding")) return null;
    const total = Number(/^bytes 0-0\/(\d+)$/.exec(partial.headers.get("content-range"))?.[1]);
    return Number.isSafeInteger(total) && total > 0 ? total : null;
  } catch { return null; }
}

// HTTP transfers and native distribution fetches share the TaskRunner contract.
// A completed fetch still needs verification before the task can reach 100%.
export function setDownloadProgress(task, downloadedBytes, totalBytes, message) {
  const metadata = task.metadata ||= {};
  Object.assign(metadata, { downloadedBytes, totalBytes: totalBytes || null, indeterminate: !totalBytes });
  task.progress = totalBytes ? Math.min(99, Math.floor(downloadedBytes * 100 / totalBytes)) : 0;
  if (message) task.message = message;
  if (task.status !== "paused") task.phase = "download";
}

class Task {
  constructor({ id, type, message, title }) {
    this.id = id || crypto.randomUUID();
    this.type = type;
    this.status = "pending";
    this.phase = "queued";
    this.progress = 0;
    this.speed = "0 KB/s";
    this.remainingTime = "Calculating...";
    this.message = message || "Initializing operation...";
    this.title = title || message || "Task";
    this.error = null;
    this.startTime = Date.now();
    this.endTime = null;
    
    // Internal controllers
    this.pid = null;
    // Owned child incarnation ({ child, pid, key }); set only by TaskRunnerService.bindTaskProcess.
    Object.defineProperty(this, "processBinding", { value: null, writable: true, enumerable: false });
    this.onPause = null;
    this.onResume = null;
    this.onCancel = null;
  }

  toJSON() {
    return {
      id: this.id,
      type: this.type,
      kind: this.kind,
      status: this.status,
      phase: this.phase,
      progress: this.progress,
      speed: this.speed,
      remainingTime: this.remainingTime,
      message: this.message,
      title: this.title,
      description: this.description,
      error: this.error,
      startTime: this.startTime,
      endTime: this.endTime,
      appId: this.appId,
      providerId: this.providerId,
      files: this.files,
      file: this.file,
      // Local records can wait on system jobs while the live task advances.
      metadata: this.metadata && { ...this.metadata },
      channel: this.channel,
      category: this.category,
      // cooperative hooks or an owned, kernel-bound child incarnation; a bare PID is never advertised
      pausable: !this.controlBusy && Boolean((this.onPause && this.onResume) || this.processBinding),
      cancellable: !this.controlBusy && Boolean(this.onCancel || this.processBinding)
    };
  }
}

export default class TaskRunnerService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.tasks = new Map();
    const home = process.env.HOME && process.env.HOME !== "/" ? process.env.HOME
      : process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`; // no home (the login screen): its own folder, never a shared one
    const defaultStatePath = process.env.NODE_TEST_CONTEXT
      ? path.join("/tmp", `appmage-jobs-test-${process.pid}.json`)
      : path.join(process.env.XDG_STATE_HOME || path.join(home, ".local/state"), "appmage/jobs.json");
    this.statePath = config.statePath || defaultStatePath;
    this.persistTimer = null;
    this.historyError = null;
    this.transferFolders = new Map(); // task id -> the paths a running copy, move or deletion uses
    this.transferStages = new TransferStages(path.join(path.dirname(this.statePath), "file-transfers.json"), { log: this.log });
    this.processIdentityHelper = config.processIdentityHelper || "/usr/lib/appmage/appmage_process_identity.py";
  }

  async initialize() {
    this.processService = await this.appServer.getService("OSProcessService");
    try {
      await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
      const records = await readBackgroundTaskHistory(this.statePath);
      const restored = new Map();
      for (const record of records) {
        const task = new Task(record);
        Object.assign(task, record);
        if (["pending", "running", "paused"].includes(task.status)) {
          task.status = "failed";
          task.error = "The session service restarted before this operation completed.";
          task.message = "Interrupted; retry the operation.";
          // A code, so the app that asked for it can say so in its own words. In the metadata: see AppProvider.task.
          task.metadata = { ...task.metadata, problemCode: "INTERRUPTED" };
          task.endTime = Date.now();
        }
        if (task.metadata?.outcome?.uploading) task.metadata.outcome.uploading = 0; // nobody follows that upload any more
        restored.set(task.id, task);
      }
      this.tasks = restored;
      await this.persistTasks();
    } catch (error) {
      this.historyError = Object.assign(new Error("Background history is unavailable; repair its state file and restart the session service"), { code: "STATE_UNAVAILABLE", cause: error });
      this.log.warn("Unable to restore background jobs; history preserved", { code: error.code || "INVALID_HISTORY" });
    }
    this.cleanInterruptedTransfers();
  }

  /** At the start, and when a disk is plugged in: removes the unfinished files of copies that were cut off. Never waited for. */
  cleanInterruptedTransfers() {
    return this.transferStages.clean().catch(error => { this.log.warn("Interrupted copies could not be checked", { code: error?.code }); return 0; });
  }

  /** Copies, moves and deletions that are still going on. */
  activeFileTasks() {
    return [...this.tasks.values()].filter(task => FILE_TASKS.has(task.type) && ["pending", "running", "paused"].includes(task.status));
  }

  listTasks() {
    this.assertHistoryAvailable();
    return Array.from(this.tasks.values())
      .filter(t => !t.hidden)
      .map(t => t.toJSON());
  }

  getTask(id) {
    this.assertHistoryAvailable();
    return this.tasks.get(id);
  }

  async clearHistory(targets) {
    this.assertHistoryAvailable();
    return withFileLock(this.statePath, async () => {
      const selected = targets ?? [...this.tasks.values()].filter(terminalTask).map(backgroundTaskIdentity);
      const removed = new Map();
      for (const expected of selected) {
        const task = this.getTask(expected.id);
        assertBackgroundTaskIdentity(task, expected);
        if (!terminalTask(task)) throw Object.assign(new Error("Cannot remove an active task"), { code: "CONTROL_NOT_ACTIONABLE" });
        if (removed.has(task.id)) throw Object.assign(new Error("Duplicate history targets"), { code: "AMBIGUOUS_TARGET" });
        removed.set(task.id, task);
      }
      if (!removed.size) return { success: true, removedIds: [] };
      await this.writeTaskSnapshot(this.listTasks().filter(task => !removed.has(task.id)));
      // New jobs/replacements that arrived while I/O was pending are never erased.
      if ([...removed].some(([id, task]) => this.tasks.get(id) !== task || !terminalTask(task))) {
        await this.writeTaskSnapshot(this.listTasks());
        throw Object.assign(new Error("Task history changed during persistence"), { code: "STALE_TARGET" });
      }
      for (const id of removed.keys()) this.tasks.delete(id);
      this.broadcastTasks();
      return { success: true, removedIds: [...removed.keys()] };
    });
  }

  async removeTask(id, expected) {
    const task = this.getTask(id);
    if (!task) return { success: false, error: "Task not found" };
    if (["completed", "failed", "cancelled", "done", "error"].includes(task.status)) {
      return this.clearHistory([expected || backgroundTaskIdentity(task)]);
    }
    return { success: false, error: "Cannot remove active tasks" };
  }

  createTask(type, message, optionsOrHidden = false) {
    this.assertHistoryAvailable();
    const hidden = typeof optionsOrHidden === "boolean" ? optionsOrHidden : Boolean(optionsOrHidden?.hidden);
    const metadata = (typeof optionsOrHidden === "object" && optionsOrHidden !== null) ? optionsOrHidden : {};
    const task = new Task({ type, message, ...metadata });
    task.hidden = hidden;
    task.metadata = metadata;
    Object.assign(task, metadata);
    this.tasks.set(task.id, task);
    if (!hidden) {
      this.broadcastTasks();
      this.schedulePersist();
      this._sessionEnd(task, true);
    }
    return task;
  }

  /** A visible background task is busy work a logout/restart/shutdown would cut off. */
  _sessionEnd(task, running, outcome = "done") {
    const owner = TaskRunnerService.ownerOf(task) || "org.appmage.TaskManager";
    this.appServer?.getService?.("SessionEndService").then((service) => {
      if (!service?.register) return;
      if (running) service.register({ id: `task:${task.id}`, app: owner, label: String(task.title || task.message || "A background task").slice(0, 160), kind: "interrupts", policy: "lost" });
      else service.release(`task:${task.id}`, { outcome });
    }).catch(() => {});
  }

  _releaseFinished(task) {
    if (task.hidden || task._sessionEndReleased || !["completed", "failed", "cancelled"].includes(task.status)) return;
    task._sessionEndReleased = true;
    this._sessionEnd(task, false, task.status === "failed" ? "failed" : "done");
  }

  /** The app a task belongs to, or null. */
  static ownerOf(task) {
    return TaskRunnerService.SESSION_END_OWNERS.find(([prefix]) => String(task.type || "").startsWith(prefix))?.[1] || null;
  }

  static SESSION_END_OWNERS = [
    ["box-", "org.appmage.Machines"],
    ["app-", "org.appmage.AppCenter"], ["subsystem-", "org.appmage.AppCenter"],
    ["copy", "org.appmage.Files"], ["move", "org.appmage.Files"], ["delete", "org.appmage.Files"],
    ["compress", "org.appmage.Files"], ["extract", "org.appmage.Files"], ["download", "org.appmage.Files"],
    ["security-", "org.appmage.Settings"], ["scan-", "org.appmage.Scanner"],
  ];

  updateTask(taskOrId, updates = {}) {
    const task = typeof taskOrId === "string" ? this.getTask(taskOrId) : taskOrId;
    if (!task) return;
    Object.assign(task, updates);
    const terminalPhases = { completed: "completed", failed: "failed", cancelled: "cancelled" };
    if (terminalPhases[task.status]) task.phase = terminalPhases[task.status];
    else if (task.status === "running" && task.phase === "queued") task.phase = "running";
    else if (task.status === "paused") task.phase = "paused";
    this.broadcastTaskProgress(task);
    this.schedulePersist();
    this._releaseFinished(task);
    // A failed task's error only ever showed up if the App Center detail modal
    // happened to still be open for that exact app — closing it, or the failure
    // landing while browsing elsewhere, meant the card just quietly reverted to
    // "Install" with no indication anything went wrong. Every failure now also
    // raises a real, persistent system notification, regardless of window state.
    // Callers set task.status="failed" directly on the object before calling
    // this (often with an empty `updates`), so check the object's current
    // status rather than `updates`, guarded so a re-broadcast of an
    // already-failed task doesn't notify twice.
    if (task.status === "failed" && task.message && !task._failureNotified) {
      task._failureNotified = true;
      // getService() is async (lazy service loader) -- updateTask() itself
      // stays synchronous, so fire-and-forget the notification instead of
      // making every caller of updateTask() await it.
      const owner = TaskRunnerService.ownerOf(task);
      this.appServer.getService("OSNotificationService")
        .then(service => service.addNotification({
          title: task.title || "Task failed",
          text: task.error || task.message,
          appName: task.appName || OWNER_NAMES[owner] || "AppMageOS",
          appId: owner,
          data: { taskId: String(task.id) } // the pop-up takes the place of the task's card
        }))
        .catch(error => this.log.warn(`Unable to raise failure notification: ${error.message}`));
    }
  }

  broadcastTasks() {
    // Some paths set a terminal status and only broadcast: release those activities too.
    for (const task of this.tasks.values()) this._releaseFinished(task);
    if (this.appServer?.io) {
      this.appServer.io.emit("task-list-updated", this.listTasks());
    }
  }

  schedulePersist() {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistTasks().catch(error => this.log.error(`Unable to persist background jobs: ${error.message}`)), 100);
  }

  async persistTasks() {
    this.assertHistoryAvailable();
    return withFileLock(this.statePath, () => this.writeTaskSnapshot(this.listTasks()));
  }

  async writeTaskSnapshot(records) {
    this.assertHistoryAvailable();
    const retained = records.filter(task => !task.endTime || Date.now() - task.endTime < 30 * 24 * 60 * 60 * 1000);
    await writeJsonAtomic(this.statePath, retained, { mode: 0o600 });
  }

  assertHistoryAvailable() {
    if (this.historyError) throw this.historyError;
  }

  broadcastTaskProgress(task) {
    if (task.hidden) return;
    if (this.appServer?.io) {
      this.appServer.io.emit("task-progress", task.toJSON());
    }
  }

  /**
   * Bind a task to a child process this service's caller spawned and still owns
   *. The binding records the kernel incarnation key (pid:starttime) and
   * is dropped as soon as the child exits, so a later control can never reach a
   * reaped or recycled PID. Fails closed (no binding) if the identity cannot be read.
   */
  async bindTaskProcess(task, child) {
    const pid = child?.pid;
    if (!task || !Number.isInteger(pid) || pid < 2 || typeof child.once !== "function") return null;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    let binding = null;
    child.once("exit", () => {
      if (binding && task.processBinding === binding) {
        task.processBinding = null;
        this.broadcastTasks();
      }
    });
    task.pid = pid;
    let key = null;
    try {
      const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      if (close > 0 && fields.length >= 20 && /^[0-9]+$/u.test(fields[19])) key = `${pid}:${fields[19]}`;
    } catch { /* the child already went away: fail closed */ }
    if (!key || exited()) return null;
    binding = Object.freeze({ child, pid, key });
    task.processBinding = binding;
    this.broadcastTasks();
    return binding;
  }

  /** Producer-side settlement of a user cancellation observed through the child's exit. */
  markCancelled(task) {
    task.status = "cancelled";
    task.message = "Operation cancelled by user";
    task.endTime = task.endTime || Date.now();
  }

  async signalTaskProcess(task, signal) {
    const binding = task.processBinding;
    if (!binding) throw Object.assign(new Error("No owned process identity is bound to this task"), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    if (binding.child.exitCode !== null || binding.child.signalCode !== null) {
      task.processBinding = null;
      throw Object.assign(new Error("The task's process has already exited"), { code: "STALE_TARGET" });
    }
    const result = await new Promise((resolve, reject) => {
      execFile("/usr/bin/python3", ["-I", this.processIdentityHelper, String(binding.pid), String(signal), binding.key],
        { env: childEnvironment(), timeout: 5000, maxBuffer: 8192 }, (error, stdout) => {
          try { resolve(JSON.parse(String(stdout || "").trim())); } catch { reject(Object.assign(new Error(error?.message || "Invalid process helper response"), { code: "PROCESS_SIGNAL_FAILED" })); }
        });
    });
    if (!result?.success) throw Object.assign(new Error(result?.error || "Process signal failed"), { code: result?.code || "PROCESS_SIGNAL_FAILED" });
    return result;
  }

  async pauseTask(id) {
    const task = this.getTask(id);
    if (!task || task.status !== "running") return { success: false, error: "Task not running" };
    if (task.controlBusy) throw Object.assign(new Error("This item is being committed; it cannot be paused"), { code: "CONTROL_NOT_ACTIONABLE" });
    
    if (task.onPause && task.onResume) {
      const result = task.onPause(); if (result?.then) await result;
    } else if (task.processBinding) {
      await this.signalTaskProcess(task, 19);
    } else if (task.pid) {
      throw Object.assign(new Error("Pausing by process id is unavailable: no owned process identity"), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    } else return { success: false, error: "This task has no pause mechanism" };
    if (this.tasks.get(id) !== task || task.status !== "running") throw Object.assign(new Error("Task changed during pause"), { code: "STALE_TARGET" });
    task.status = "paused";
    task.message = "Operation paused by user";
    
    this.broadcastTaskProgress(task);
    this.broadcastTasks();
    this.schedulePersist();
    return { success: true };
  }

  async resumeTask(id) {
    const task = this.getTask(id);
    if (!task || task.status !== "paused") return { success: false, error: "Task not paused" };
    if (task.controlBusy) throw Object.assign(new Error("This item is being committed; it cannot be resumed"), { code: "CONTROL_NOT_ACTIONABLE" });

    if (task.onPause && task.onResume) {
      const result = task.onResume(); if (result?.then) await result;
    } else if (task.processBinding) {
      await this.signalTaskProcess(task, 18);
    } else if (task.pid) {
      throw Object.assign(new Error("Resuming by process id is unavailable: no owned process identity"), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    } else return { success: false, error: "This task has no resume mechanism" };
    if (this.tasks.get(id) !== task || task.status !== "paused") throw Object.assign(new Error("Task changed during resume"), { code: "STALE_TARGET" });
    task.status = "running";
    task.message = "Resuming operation...";

    this.broadcastTaskProgress(task);
    this.broadcastTasks();
    this.schedulePersist();
    return { success: true };
  }

  async cancelTask(id) {
    const task = this.getTask(id);
    if (!task) return { success: false, error: "Task not found" };
    if (task.controlBusy) throw Object.assign(new Error("This item is being committed; it cannot be cancelled"), { code: "CONTROL_NOT_ACTIONABLE" });

    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      return { success: true };
    }

    const before = task.status;
    const incarnation = backgroundTaskIdentity(task);
    if (task.onCancel) {
      const result = task.onCancel(); if (result?.then) await result;
    } else if (task.processBinding) {
      // The producer observes the child's exit and settles the task as cancelled itself,
      // whichever of the exit and this signal's acknowledgement arrives first.
      task.cancelRequested = true;
      const { child } = task.processBinding;
      const exited = new Promise(resolve => { child.once?.("exit", resolve); setTimeout(resolve, 5000).unref(); });
      try { await this.signalTaskProcess(task, 15); } catch (error) { task.cancelRequested = false; throw error; }
      // A stopped process keeps SIGTERM pending until it is continued.
      if (before === "paused" && task.processBinding) await this.signalTaskProcess(task, 18).catch(() => {});
      await exited;
      // It had already done its work when the signal arrived: that is not cancelled, and is never reported so.
      if (child.exitCode === 0 && task.status !== "cancelled") {
        task.cancelRequested = false;
        throw Object.assign(new Error("It had already finished"), { code: "CONTROL_NOT_ACTIONABLE" });
      }
    } else if (task.pid) {
      throw Object.assign(new Error("Cancelling by process id is unavailable: no owned process identity"), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    } else return { success: false, error: "This task has no cancellation mechanism" };
    if (this.tasks.get(id) !== task || task.id !== incarnation.id || task.startTime !== incarnation.startTime || (task.systemJob === true) !== incarnation.systemJob) throw Object.assign(new Error("Task incarnation changed during cancellation"), { code: "STALE_TARGET" });
    if (task.status === "cancelled") {
      // The owning producer settled its own confirmed stop while awaited.
      // Preserve its terminal details rather than publishing a second outcome.
      this.broadcastTasks();
      this.schedulePersist();
      return { success: true };
    }
    if (task.status !== before) throw Object.assign(new Error("Task changed during cancellation"), { code: "STALE_TARGET" });
    task.status = "cancelled";
    task.message = "Operation cancelled by user";
    task.endTime = Date.now();

    this.broadcastTaskProgress(task);
    this.broadcastTasks();
    this.schedulePersist();
    return { success: true };
  }

  // --- Background Download Execution ---

  // An external runtime can transfer several archives during setup. Keep
  // installer totals intact and never advertise controls the worker lacks.
  reportRuntimeTransfer(task, transfer) {
    if (!transfer) {
      if (!task.beforeRuntimeTransfer) return;
      if (task.status === "cancelled") task.metadata = task.beforeRuntimeTransfer.metadata;
      else Object.assign(task, task.beforeRuntimeTransfer);
      delete task.beforeRuntimeTransfer;
    } else {
      const { downloadedBytes, totalBytes } = transfer;
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || !Number.isSafeInteger(downloadedBytes) ||
          downloadedBytes < 0 || downloadedBytes > totalBytes) return;
      if (!task.beforeRuntimeTransfer) {
        const { metadata, message, phase, progress, speed, remainingTime } = task;
        task.beforeRuntimeTransfer = { metadata, message, phase, progress, speed, remainingTime };
        task.metadata = { ...metadata, runtimeTransfer: true };
        task.speed = task.remainingTime = "";
      } else if (task.metadata.downloadedBytes === downloadedBytes && task.metadata.totalBytes === totalBytes) return;
      setDownloadProgress(task, downloadedBytes, totalBytes, "Downloading runtime");
    }
    this.updateTask(task, {});
  }

  // Internal provider API. The artifact comes from an OS pin, never a
  // catalog record. Keep download controls on the original owning task.
  async withRuntimeArchive(operationId, { name, size, sha256 }, scratch, consume) {
    const task = this.getTask(operationId);
    if (!task || task.status !== "running") throw new Error("Runtime setup needs an active installation task");
    if (!/^[a-z0-9-]+$/.test(name) || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid runtime archive pin");
    const portal = await (await this.appServer.getService("OSSupernet")).getPortalUrl();
    const url = portal.replace(/\/$/, "") + "/artifacts/subsystems/boxes/" + name + "/" + sha256 + ".tar";
    const dir = await fs.promises.mkdtemp(path.join(scratch, "runtime-"));
    const file = path.join(dir, "runtime.tar");
    try {
      this.reportRuntimeTransfer(task, { downloadedBytes: 0, totalBytes: size });
      try {
        const hash = await this.download(task, url, file, {
          expectedBytes: size, maxBytes: size, message: "Downloading runtime"
        });
        if (hash !== sha256) throw new Error("Runtime checksum mismatch");
      } finally {
        this.reportRuntimeTransfer(task, null);
      }
      if (task.status !== "running") throw new Error("Runtime setup cancelled");
      const { phase, message, progress, metadata } = task;
      this.updateTask(task, { phase: "setup", message: "Importing runtime", progress: 0,
        metadata: { ...metadata, indeterminate: true } });
      try {
        return await consume(file);
      } finally {
        if (task.status === "running") this.updateTask(task, { phase, message, progress, metadata });
      }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }

  // A transfer is a phase of the owning task. Keep controls and telemetry
  // on that identity until the file has flushed and the stream has closed.
  async download(task, url, destPath, { message, expectedBytes, maxBytes } = {}) {
    const controller = new AbortController();
    const { signal } = controller;
    let resume;
    let paused;
    task.onPause = () => { paused = new Promise(resolve => { resume = resolve; }); };
    task.onResume = () => { resume?.(); paused = null; task.phase = "download"; };
    task.onCancel = () => { controller.abort(); resume?.(); };
    setDownloadProgress(task, 0, expectedBytes, message);
    const metadata = task.metadata;
    try {
      this.updateTask(task, {});
      let total = expectedBytes || null;
      let hash = crypto.createHash("sha256");
      let bytes = 0, lastBytes = 0, last = Date.now();
      let validator;
      const report = () => {
        const now = Date.now();
        const speed = (bytes - lastBytes) * 1000 / Math.max(1, now - last);
        setDownloadProgress(task, bytes, total);
        task.speed = this.formatSpeed(speed);
        task.remainingTime = total && speed ? this.formatRemainingTime((total - bytes) / speed) : "";
        this.updateTask(task, {});
        last = now;
        lastBytes = bytes;
      };
      const file = await fs.promises.open(destPath, "wx", 0o600);
      try {
        for (let attempt = 0; ; attempt++) {
          if (attempt) {
            metadata.retries = attempt;
            report();
            await delay(250 * attempt, undefined, { signal });
          }
          if (attempt && paused) await paused;
          signal.throwIfAborted();
          const headers = { ...downloadHeaders };
          if (bytes && validator) {
            headers.Range = "bytes=" + bytes + "-";
            headers["If-Range"] = validator;
          }
          let retryable = true;
          const request = new AbortController();
          let timer;
          const arm = () => { timer = setTimeout(() => request.abort(), 60_000); };
          try {
            arm();
            const response = await fetch(url, { headers, signal: AbortSignal.any([signal, request.signal]) });
            clearTimeout(timer);
            retryable = [408, 502, 503, 504].includes(response.status);
            if (!response.ok || !response.body) throw new Error("Download failed (HTTP " + response.status + ")");
            const length = transferLength(response);
            const etag = response.headers.get("etag");
            if (response.status === 206) {
              const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") || "");
              if (!headers.Range || !range || etag !== validator || response.headers.has("content-encoding") ||
                  Number(range[1]) !== bytes || !Number.isSafeInteger(Number(range[3])) ||
                  Number(range[2]) !== Number(range[3]) - 1 || Number(range[3]) <= bytes ||
                  (total && Number(range[3]) !== total) || (length && length !== Number(range[3]) - bytes)) {
                throw new Error("Invalid download range");
              }
              total = Number(range[3]);
            } else {
              if (response.status !== 200) throw new Error("Unexpected download response");
              if (expectedBytes && length && length !== expectedBytes) throw new Error("Unexpected download size");
              // An origin may ignore Range or return a changed representation.
              if (bytes) {
                await file.truncate(0);
                hash = crypto.createHash("sha256");
                bytes = lastBytes = 0;
                last = Date.now();
              }
              total = expectedBytes || length;
              validator = !response.headers.has("content-encoding") && /^"[^"]*"$/.test(etag) ? etag : null;
            }
            if (maxBytes && total > maxBytes) throw new Error("Download exceeds reserved space");
            report();
            const reader = response.body.getReader();
            while (true) {
              if (paused) await paused;
              signal.throwIfAborted();
              retryable = true;
              arm();
              const { done, value } = await reader.read();
              clearTimeout(timer);
              retryable = false;
              if (done) break;
              if (paused) await paused;
              signal.throwIfAborted();
              if (maxBytes && bytes + value.byteLength > maxBytes) throw new Error("Download exceeds reserved space");
              if (total && bytes + value.byteLength > total) throw new Error("Download exceeded expected size");
              for (let offset = 0; offset < value.byteLength;) {
                const { bytesWritten } = await file.write(value, offset, value.byteLength - offset, bytes + offset);
                if (!bytesWritten) throw new Error("Installer write stalled");
                offset += bytesWritten;
              }
              bytes += value.byteLength;
              hash.update(value);
              if (Date.now() - last >= 500) report();
            }
            break;
          } catch (error) {
            if (!retryable || attempt >= 2 || signal.aborted) throw error;
          } finally {
            clearTimeout(timer);
            request.abort();
          }
        }
      } finally {
        await file.close();
      }
      if (paused) await paused;
      signal.throwIfAborted();
      if (!bytes || (total && bytes !== total)) throw new Error("Incomplete download");
      report();
      return hash.digest("hex");
    } finally {
      controller.abort();
      task.onCancel = task.onPause = task.onResume = null;
      task.speed = task.remainingTime = "";
    }
  }

  // --- Background Copy / Move Execution ---
  /**
   * Copy or move entries into one folder as a background task. The conflict policy (`refuse` by default or an
   * explicit `replace`) reaches the atomic publication primitive; each source gets its own terminal result, and no
   * destination ever exposes a partially written tree. `names`, `ownDestination`: see transferEntries; `onResults` runs
   * before the task is said to have ended. Invalid input is refused before a task exists.
   */
  async runCopyOrMoveTask(sources, destDir, isMove = false, { onConflict = "refuse", replacePaths = [], publish, verify, names = null, ownDestination = false, onResults = null } = {}) {
    if (!["refuse", "replace"].includes(onConflict)) throw Object.assign(new Error("onConflict must be refuse or replace"), { code: "INVALID_CONFLICT_POLICY" });
    if (!Array.isArray(sources) || sources.length < 1 || sources.length > MAX_SOURCES || sources.some(value => typeof value !== "string" || !path.isAbsolute(value))) {
      throw Object.assign(new Error("Between 1 and 5000 absolute source paths are required"), { code: "INVALID_ARGUMENT" });
    }
    if (!Array.isArray(replacePaths) || replacePaths.some(value => !sources.includes(value))) throw Object.assign(new Error("Only paths that are copied can replace something"), { code: "INVALID_ARGUMENT" });
    const destination = await fs.promises.stat(destDir).catch(() => null);
    if (!destination?.isDirectory()) throw Object.assign(new Error("The destination folder does not exist"), { code: "DESTINATION_MISSING" });
    const publishEntryFn = publish || (await import("../helpers/file-entry-publication.js")).publishEntry;
    const t = await serverText(this.appServer);

    const type = isMove ? "move" : "copy";
    const about = { count: sources.length, name: path.basename(sources[0]) };
    const task = this.createTask(type, fileProgressText(t, type, about), { onConflict, ...about, destination: path.basename(destDir) || "/" });
    // which folders a task uses is for this service only (ejecting a disk asks); it is not part of the task record
    this.transferFolders.set(task.id, [destDir, ...sources]);
    task.status = "running";
    this.broadcastTasks();

    let paused = false;
    let cancelled = false;
    task.onPause = () => { paused = true; };
    task.onResume = () => { paused = false; };
    task.onCancel = () => { cancelled = true; };

    const tag = crypto.randomUUID();
    let lastReportTime = Date.now();
    let lastWork = 0;
    let lastPhase = "copying";
    const completion = (async () => {
      let leftBehind = false, finished = [], uploading = null;
      const askUploads = async (driveId, paths) => (await this.appServer.getService("StorageAccountService")).driveUploads(driveId, paths);
      try {
        const { transferEntries, transferControls } = await import("../helpers/background-file-transfer.js");
        await this.transferStages.begin(destDir, tag, { own: ownDestination, notes: ownDestination && names ? [...names.values()] : [] });
        const outcome = await transferEntries({
          sources, destinationDirectory: destDir, ownDestination, names, move: isMove, onConflict, replacePaths, publish: publishEntryFn, ...(verify ? { verify } : {}), tag,
          uploads: askUploads,
          controls: transferControls({ isCancelled: () => cancelled, isPaused: () => paused,
            onCommit: busy => { task.controlBusy = busy; this.broadcastTasks(); } }),
          onProgress: ({ processed, total, checked, checkTotal, phase }) => {
            const now = Date.now();
            const elapsed = (now - lastReportTime) / 1000;
            if (elapsed < 0.5 && phase === lastPhase) return;
            const work = processed + checked;
            const all = total + checkTotal;
            const bps = elapsed > 0 ? (work - lastWork) / elapsed : 0;
            task.progress = all > 0 ? Math.min(Math.round((work / all) * 100), 99) : 0;
            task.speed = this.formatSpeed(bps);
            task.remainingTime = this.formatRemainingTime(bps > 0 ? (all - work) / bps : 0);
            task.metadata = { ...task.metadata, doneBytes: processed, totalBytes: total, phase };
            if (task.status === "running") task.message = fileProgressText(t, type, { ...about, phase });
            this.updateTask(task, {});
            lastReportTime = now;
            lastWork = work;
            lastPhase = phase;
          }
        });
        leftBehind = Boolean(outcome.lookAgain) || outcome.results.some(item => item.cleanup && item.cleanup.ok === false);
        task.results = finished = outcome.results;
        uploading = outcome.uploading;
        this.settleFileTask(task, type, outcome.results.map(item => ({ ...item, source: path.basename(item.source), target: item.target ? path.basename(item.target) : null })), t);
      } catch (error) {
        leftBehind = true;
        if (task.status !== "cancelled") {
          task.status = "failed";
          task.error = fileReason(t, error.code);
          task.title = t(isMove ? "The move did not finish" : "The copy did not finish");
          task.message = task.error;
        }
        this.log.warn("A copy or move ended with an error", { code: error.code, error: error.message });
      }
      // Once, with what really happened: an error after the copy does not undo the items that are in place.
      try { await onResults?.(finished); }
      catch (error) { leftBehind = true; this.log.warn("The step after a copy or move ended with an error", { code: error?.code, error: error?.message }); }
      await this.transferStages.end(tag, !leftBehind).catch(error => this.log.warn("The record of a finished copy could not be removed", { code: error?.code }));
      this.transferFolders.delete(task.id);
      task.endTime = Date.now();
      this.updateTask(task, {});
      this.broadcastTasks();
      if (task.status === "completed" && task.endTime - task.startTime >= LONG_TRANSFER_MS) {
        this.appServer.getService("OSNotificationService")
          .then(service => service.addNotification({ title: t(isMove ? "Move finished" : "Copy finished"), text: task.message, appName: t("Files"), appId: "org.appmage.Files" }))
          .catch(error => this.log.warn("Unable to say that a copy finished", { error: error.message }));
      }
      if (uploading) this.followUploads(task, uploading, t, { ask: paths => askUploads(uploading.drive.driveId, paths) }).catch(error => this.log.warn("The upload of a copy could not be followed", { code: error?.code, error: error?.message }));
      return task;
    })();
    this.transferCompletions = this.transferCompletions || new Map();
    this.transferCompletions.set(task.id, completion);
    completion.finally(() => this.transferCompletions.delete(task.id)).catch(() => {});

    return { success: true, taskId: task.id, onConflict };
  }

  /** The end of a copy, move or deletion from its per-item results: finished, cancelled part-way, or some items failed. */
  settleFileTask(task, kind, results, t) {
    const outcome = fileOutcome(results);
    // the counts are of every item; the list on the record is bounded, with what went wrong first
    const worked = item => ["copied", "moved", "deleted", "absent"].includes(item.state) && item.cleanup?.ok !== false;
    task.metadata = { ...(task.metadata || {}), outcome, results: results.length <= 256 ? results : [...results.filter(item => !worked(item)), ...results.filter(worked)].slice(0, 256) };
    task.message = fileOutcomeText(t, kind, outcome);
    task.speed = "";
    task.remainingTime = "";
    if (outcome.failed) {
      task.status = "failed";
      task.title = ["UPLOAD_PENDING", "UPLOAD_FAILED"].includes(outcome.first?.code) ? t("Not everything was uploaded") : outcome.notConfirmed === outcome.failed ? t("The disk did not confirm every item") : kind === "move" ? t("Some items were not moved") : kind === "delete" ? t("Some items were not deleted") : t("Some items were not copied");
      task.error = task.message;
      if (results.some(item => item.cleanup && item.cleanup.ok === false)) task.error += ` ${t("An unfinished temporary file could not be removed yet.")}`;
    } else if (outcome.cancelled) {
      task.status = "cancelled";
    } else {
      task.status = "completed";
      task.progress = 100;
    }
  }

  /**
   * A copy to a cloud drive has ended, but its upload goes on: the task says so until the service has every item. It never
   * holds up the task. What the service does not have in the end (names it takes for the same, a file changed since) is told.
   */
  async followUploads(task, { drive, items }, t, { ask, ...pace }) {
    const { waitForUploads } = await import("../helpers/cloud-drive.js");
    const unsure = [];
    let left = items.length;
    const show = (uploading) => {
      task.metadata = { ...task.metadata, outcome: { ...task.metadata.outcome, uploading } };
      // without an answer, or after a day without a network, it goes on saying "still uploading"
      if (uploading || !left) task.message = unsure[0] || fileOutcomeText(t, "copy", task.metadata.outcome);
      this.updateTask(task, {});
      this.broadcastTasks();
    };
    show(left);
    await waitForUploads(items.map(item => ({ ...item, uploaded: async () => { left -= 1; },
      lost: () => { left -= 1; unsure.push(t("Files could not confirm that all of \"{name}\" is on the cloud drive. Check it there before you delete the original.", { name: item.name })); } })),
    { sleep: (ms) => new Promise(done => { setTimeout(done, ms).unref?.(); }), ...pace, ask, folder: drive.folder, controls: { checkpoint: async () => {} } });
    show(0);
    if (unsure.length) await (await this.appServer.getService("OSNotificationService")).addNotification({ title: t("Check the copy on the cloud drive"), text: unsure[0], appName: t("Files"), appId: "org.appmage.Files" });
  }

  /** Resolves when a copy/move task's worker has settled (used by host tests and verification), or null if it is not running. */
  transferCompletion(taskId) {
    return this.transferCompletions?.get(taskId) || null;
  }

  formatSpeed(bytesPerSec) {
    if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(1)} B/s`;
    const kb = bytesPerSec / 1024;
    if (kb < 1024) return `${kb.toFixed(1)} KB/s`;
    const mb = kb / 1024;
    return `${mb.toFixed(1)} MB/s`;
  }

  formatRemainingTime(secs) {
    if (secs <= 0 || !isFinite(secs)) return "unknown";
    if (secs < 60) return `${Math.round(secs)}s`;
    const mins = Math.floor(secs / 60);
    const s = Math.round(secs % 60);
    return `${mins}m ${s}s`;
  }
}
