import { BaseService, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { assertBackgroundTaskIdentity, backgroundTaskIdentity, terminalTask } from "../../client/core/BackgroundTaskContract.js";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import readline from "readline";
import fs from "fs";
import path from "path";

const execFileAsync = promisify(execFile);
const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUS = { queued: "pending", blocked: "paused", running: "running", pausing: "running", paused: "paused", cancelling: "running", cancelled: "cancelled", succeeded: "completed", failed: "failed", "needs-attention": "paused" };

export default class RootJobService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.dismissedJobIds = new Set();
    this.notifiedFailureIds = new Set();
    const home = process.env.HOME && process.env.HOME !== "/" ? process.env.HOME
      : process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`; // no home (the login screen): its own folder, never a shared one
    this.statePath = config.statePath || path.join(process.env.XDG_STATE_HOME || path.join(home, ".local/state"), "appmage/dismissed-jobs.json");
    this.dismissedReady = this.loadDismissed();
  }

  async initialize() {
    await this.dismissedReady;
    this.stopping = false;
    this.startWatcher();
  }

  startWatcher() {
    if (this.stopping || this.watcher) return;
    try {
      this.watcher = spawn(ROOTCTL, ["job-watch"], { stdio: ["ignore", "pipe", "ignore"] });
      this.watcher.on("error", () => { this.watcher = null; this.lines = null; });
      if (this.watcher.stdout) {
        this.lines = readline.createInterface({ input: this.watcher.stdout });
        this.lines.on("line", line => {
          try {
            const job = JSON.parse(line);
            if (!this.dismissedJobIds.has(job.jobId)) {
              const task = this.normalize(job);
              this.appServer?.io?.emit("task-progress", task);
              if (task.channel === "sync" && task.status === "failed" && !this.notifiedFailureIds.has(task.id)) {
                this.notifiedFailureIds.add(task.id);
                this.appServer.getService("OSNotificationService")
                  .then(service => service.addNotification({
                    title: "Cloud Sync needs attention",
                    text: "A synchronization policy was suspended to protect your files. Open Storage Settings to review and recover it.",
                    appName: "Cloud Sync",
                    appId: "org.appmage.Settings"
                  }))
                  .catch(() => {});
              }
            }
          } catch {}
        });
      }
      this.watcher.once("exit", () => {
        this.watcher = null;
        this.lines = null;
        if (!this.stopping) this.restartTimer = setTimeout(() => this.startWatcher(), 1_000);
      });
    } catch {
      this.watcher = null;
      this.lines = null;
    }
  }

  async destroy() {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    try { this.lines?.close(); } catch {}
    // SIGTERM alone was fire-and-forget -- didn't confirm the python3
    // watcher actually exited, or escalate if it didn't. Confirmed live
    // 2026-09-02 as a real contributor to orphaned rootctl watchers
    // outliving this process's own exit, keeping user-session-server@1000's
    // cgroup non-empty and stalling every logout ~15s until systemd's own
    // stop-sigterm timeout force-killed the whole cgroup.
    if (this.watcher && this.watcher.exitCode === null && !this.watcher.killed) {
      const proc = this.watcher;
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; resolve(); };
        proc.once("exit", finish);
        try { proc.kill("SIGTERM"); } catch { finish(); return; }
        setTimeout(() => { if (!settled) { try { proc.kill("SIGKILL"); } catch {} finish(); } }, 1500);
      });
    }
    this.watcher = null;
  }

  async loadDismissed() {
    try {
      const data = JSON.parse(await fs.promises.readFile(this.statePath, "utf8"));
      if (!Array.isArray(data) || !data.every(id => typeof id === "string" && UUID.test(id))) throw new Error("Malformed dismissed-job history");
      this.dismissedJobIds = new Set(data);
      this.dismissedLoadError = null;
    } catch (error) {
      this.dismissedLoadError = error.code === "ENOENT" ? null : error;
    }
  }

  async addDismissed(ids) {
    await this.dismissedReady;
    return withFileLock(this.statePath, async () => {
      await this.loadDismissed();
      if (this.dismissedLoadError) throw Object.assign(new Error("Dismissed-job history is unavailable"), { code: "STATE_UNAVAILABLE" });
      const candidate = new Set([...this.dismissedJobIds, ...ids]);
      await writeJsonAtomic(this.statePath, [...candidate].sort(), { mode: 0o600 });
      this.dismissedJobIds = candidate;
    });
  }

  async invoke(args) {
    const { stdout } = await execFileAsync(ROOTCTL, args, { timeout: 30_000, maxBuffer: (args[0] === "job-list" && args.length === 1 ? 16 : 2) * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  normalize(job, { strict = false } = {}) {
    if (strict && (!job || !Object.hasOwn(STATUS, job.state) || typeof job.jobId !== "string" || !UUID.test(job.jobId) || ["pausable", "cancellable"].some(key => job[key] !== undefined && typeof job[key] !== "boolean")))
      throw Object.assign(new Error("System-job state is malformed"), { code: "STATE_UNAVAILABLE" });
    return {
      id: job.jobId,
      type: job.kind,
      status: STATUS[job.state] || "failed",
      phase: job.phase,
      progress: job.progress,
      speed: "",
      remainingTime: "",
      message: job.message,
      title: job.title,
      error: job.reason,
      startTime: job.startedAt || job.createdAt,
      endTime: job.endedAt,
      cancellable: Boolean(job.cancellable),
      pausable: Boolean(job.pausable),
      systemJob: true,
      channel: String(job.kind || "").startsWith("storage.sync.") ? "sync" : "tasks",
      generation: job.generation,
      metadata: job.metadata || {}
    };
  }

  async listTasks({ strict = false, restoresOnly = false } = {}) {
    await this.dismissedReady;
    try {
      if (strict) {
        await withFileLock(this.statePath, () => this.loadDismissed());
        if (this.dismissedLoadError) throw Object.assign(new Error("Dismissed-job history is unavailable"), { code: "STATE_UNAVAILABLE" });
      }
      const jobs = await this.invoke(restoresOnly ? ["job-list", "--restores"] : ["job-list"]);
      if (strict && !Array.isArray(jobs)) throw Object.assign(new Error("System-job inventory is malformed"), { code: "STATE_UNAVAILABLE" });
      return (Array.isArray(jobs) ? jobs : [])
        .filter(j => !this.dismissedJobIds.has(j.jobId))
        .map(job => this.normalize(job, { strict }));
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  }

  async getTask(id, { strict = false } = {}) {
    await this.dismissedReady;
    if (strict) {
      await withFileLock(this.statePath, () => this.loadDismissed());
      if (this.dismissedLoadError) throw Object.assign(new Error("Dismissed-job history is unavailable"), { code: "STATE_UNAVAILABLE" });
    }
    if (!UUID.test(id) || this.dismissedJobIds.has(id)) return null;
    try { return this.normalize(await this.invoke(["job-get", id]), { strict }); }
    catch (error) { if (strict) throw error; return null; }
  }

  async cancelTask(id) {
    if (!UUID.test(id)) return { success: false, error: "Invalid job identifier" };
    const root = await this.appServer.getService("Root1ClientService");
    return this.normalize(await root.run(["job-cancel", id], { timeout: 30_000, domain: "Background job" }), { strict: true });
  }

  async clearHistory(targets) {
    const jobs = await this.listTasks({ strict: true });
    const selected = targets ?? jobs.filter(terminalTask).map(backgroundTaskIdentity);
    const ids = [];
    for (const expected of selected) {
      const matches = jobs.filter(job => job.id === expected.id);
      if (matches.length > 1) throw Object.assign(new Error("System-job identity is duplicated"), { code: "AMBIGUOUS_TARGET" });
      assertBackgroundTaskIdentity(matches[0], expected);
      if (!terminalTask(matches[0])) throw Object.assign(new Error("Cannot remove an active system job"), { code: "CONTROL_NOT_ACTIONABLE" });
      if (ids.includes(expected.id)) throw Object.assign(new Error("Duplicate history targets"), { code: "AMBIGUOUS_TARGET" });
      ids.push(expected.id);
    }
    if (ids.length) await this.addDismissed(ids);
    return { success: true, removedIds: ids };
  }

  async removeTask(id, expected) {
    if (UUID.test(id)) {
      const task = await this.getTask(id, { strict: true });
      if (!task) throw Object.assign(new Error("System job no longer exists"), { code: "TARGET_NOT_FOUND" });
      return this.clearHistory([expected || backgroundTaskIdentity(task)]);
    }
    return { success: false, error: "Invalid job identifier" };
  }
}
