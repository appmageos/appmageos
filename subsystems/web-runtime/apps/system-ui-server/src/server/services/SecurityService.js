import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { environmentMedia } from "../helpers/availability.js";
import { readSignatureDatabases, signaturesOutdated } from "../helpers/clamav-signatures.js";
import { readScan, scanLine, scanResult, SCAN_LIMITS } from "../helpers/scan-result.js";
import { readUserDirectories } from "../helpers/user-dirs.js";

const run = promisify(execFile);
const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";

export default class SecurityService extends BaseService {
  // No destroy() previously -- an in-progress scan's spawned child (see
  // cancelScan(), already tracked via this.activeScanChild) was never
  // explicitly killed on service shutdown, same class of bug as
  // PtySessionService/WhatsAppBridgeManager/rootctl watchers.
  async destroy() {
    await this.cancelScan().catch(() => {});
  }

  async read(args) {
    const { stdout } = await run(ROOTCTL, args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  // Where the scanners are; a test puts its own here.
  clamdSocket = "/run/clamav/clamd.ctl";
  clamDir = "/var/lib/clamav";
  scanners = { daemon: "/usr/bin/clamdscan", direct: "/usr/bin/clamscan" };

  list() { return this.read(["security-event-list"]); }
  get(id) { return this.read(["security-event-get", id]); }

  async deleteEvent(id) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["security-event-delete", id], { timeout: 30_000, domain: "Security" });
  }

  async releaseEvent(id) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["security-event-release", id], { timeout: 30_000, domain: "Security" });
  }

  async scanRestore(id) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["security-scan-restore", id], { timeout: 30_000, domain: "Security" });
  }

  /** The stored configuration. A failed read is an error, never "everything is on": saving merges onto it. */
  async getIngressConfig() {
    const config = await this.read(["security-config-get"]);
    if (!config || typeof config !== "object") throw new Error("The protection settings could not be read");
    return config;
  }

  async setIngressConfig(config) {
    const existing = await this.getIngressConfig();
    const updated = { ...existing, ...config };
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["security-config-set", JSON.stringify(updated)], { timeout: 30_000, domain: "Security" });
  }

  async scanTarget({ targetPath, scanType = "custom" }) {
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    const identity = await this.appServer.getService("OSIdentityService").catch(() => null);
    const currentUser = identity?.getCurrentUser?.();
    const homedir = currentUser?.home || process.env.HOME || "/root";
    const startTime = Date.now();
    let resolvedPath = targetPath;

    if (scanType === "quick" || targetPath === "quick") {
      resolvedPath = (await readUserDirectories(homedir)).downloads;
    } else if (scanType === "home" || targetPath === "home") {
      resolvedPath = homedir;
    } else if (scanType === "system" || targetPath === "system") {
      resolvedPath = "/var";
    } else if (resolvedPath?.startsWith("~/")) {
      resolvedPath = path.join(homedir, resolvedPath.slice(2));
    }

    const pathStat = await fs.promises.stat(resolvedPath).catch(() => null);
    if (!pathStat) {
      if (scanType === "quick") {
        try {
          await fs.promises.mkdir(resolvedPath, { recursive: true });
        } catch {
          resolvedPath = homedir;
        }
      } else {
        throw Object.assign(new Error(`Scan path does not exist: ${resolvedPath}`), { code: "SCAN_PATH_MISSING" });
      }
    }

    // The quick scan is of Downloads and the Desktop.
    const paths = [resolvedPath];
    if (scanType === "quick" || targetPath === "quick") {
      const { desktop } = await readUserDirectories(homedir);
      if (desktop && desktop !== resolvedPath && await fs.promises.stat(desktop).then((s) => s.isDirectory(), () => false)) paths.push(desktop);
    }

    const task = taskRunner ? taskRunner.createTask("security-scan", `Scanning ${path.basename(resolvedPath) || resolvedPath}...`) : null;
    if (task && taskRunner) {
      task.title = `Malware Scan (${scanType})`;
      task.status = "running";
      task.phase = "inspecting";
      task.progress = 5;
      task.message = "Initializing virus database...";
      taskRunner.updateTask(task, { status: "running", phase: "inspecting", progress: 5, message: task.message });
    }

    let child = null;
    let findProc = null;
    let isCancelled = false;
    let resolveScan = null;

    if (task && taskRunner) {
      task.onCancel = () => {
        isCancelled = true;
        if (findProc) {
          try { findProc.kill("SIGKILL"); } catch {}
          findProc = null;
        }
        if (child) {
          try {
            if (child.pid) {
              process.kill(-child.pid, "SIGKILL");
            }
          } catch {}
          try { child.kill("SIGKILL"); } catch {}
          child = null;
        }
        this.activeScanChild = null;
        this.activeScanTask = null;
        task.status = "cancelled";
        task.phase = "cancelled";
        task.message = "Scan cancelled by user";
        task.endTime = Date.now();
        taskRunner.updateTask(task, { status: "cancelled", message: "Scan cancelled", endTime: task.endTime });
        if (resolveScan) {
          resolveScan();
          resolveScan = null;
        }
      };
    }

    this.activeScanTask = task;

    // Fast asynchronous pre-count of files in target directory for accurate progress calculation
    let estimatedTotal = 1;
    let foundFiles = pathStat && !pathStat.isDirectory() ? 1 : null; // null: not known (not counted to the end)
    let unreadable = 0; // folders the count itself could not enter
    try {
      const isDir = pathStat ? pathStat.isDirectory() : await fs.promises.stat(resolvedPath).then(s => s.isDirectory()).catch(() => false);
      if (isDir && !isCancelled) {
        estimatedTotal = await new Promise((resolve) => {
          findProc = spawn("find", [...paths, "-type", "f"], {
            env: childEnvironment({ LC_ALL: "C" }),
            stdio: ["ignore", "pipe", "pipe"]
          });
          let count = 0;
          let buf = "";
          findProc.stdout.on("data", (chunk) => {
            buf += chunk.toString();
            const idx = buf.lastIndexOf("\n");
            if (idx !== -1) {
              const lines = buf.slice(0, idx).split("\n");
              count += lines.length;
              buf = buf.slice(idx + 1);
            }
          });
          findProc.stderr.on("data", (chunk) => { unreadable += chunk.toString().split("Permission denied").length - 1; });
          findProc.on("close", (code) => {
            findProc = null;
            if (buf.trim()) count++;
            if (code !== null) foundFiles = count;
            resolve(Math.max(count, 1));
          });
          findProc.on("error", () => {
            findProc = null;
            resolve(1);
          });
          setTimeout(() => {
            if (findProc) {
              try { findProc.kill("SIGKILL"); } catch {}
              findProc = null;
            }
            resolve(Math.max(count, 1));
          }, 3000);
        });
      }
    } catch {}

    let scannedFiles = 0;
    let exitCode = null;
    let stdout = "";
    let stderr = "";

    /** The answer for the page, the task's notice and the Assistant, in the same words (helpers/scan-result.js). */
    const answer = (scan) => {
      const result = {
        targetPath: paths.join(", "), scanType, ...scanResult({ ...scan, cancelled: isCancelled }),
        durationMs: Date.now() - startTime, taskId: task?.id || null,
      };
      if (task && taskRunner && !isCancelled) {
        // A scan that found threats or left files out still finished (the job vocabulary, BackgroundTaskContract, has no
        // "warning" status); one that could check nothing at all failed.
        const [headline] = result.words;
        const message = headline.text.replace("{count}", headline.values?.count ?? "");
        const nothingDone = result.outcome === "incomplete" && !result.checkedFiles && result.notChecked.some(({ count }) => count === null);
        const change = nothingDone ? { status: "failed", message, error: message } : { status: "completed", phase: "completed", progress: 100, message };
        Object.assign(task, change, { endTime: Date.now() });
        taskRunner.updateTask(task, { ...change, endTime: task.endTime });
      }
      return result;
    };
    const stopped = (reason) => answer({ checkedFiles: 0, notChecked: [{ reason, count: null }] });

    try {
      if (isCancelled) return answer({ checkedFiles: 0 });
      if (!(await readSignatureDatabases(this.clamDir)).databases.length) return stopped("no-signatures");
      const socketActive = await fs.promises.stat(this.clamdSocket).then(() => true).catch(() => false);
      const scanBinary = socketActive ? this.scanners.daemon : this.scanners.direct;
      const scanArgs = socketActive
        ? ["--multiscan", "--fdpass", ...paths]
        : ["-r", "--bell=no", ...SCAN_LIMITS, ...paths];

      const started = await new Promise((resolve) => {
        if (isCancelled) return resolve(true);
        resolveScan = () => resolve(true);
        child = spawn(scanBinary, scanArgs, { env: childEnvironment({ LC_ALL: "C" }), detached: true }); // its output is read
        this.activeScanChild = child;
        let lineBuffer = "";
        let lastProgressUpdate = 0;
        let lastProgressVal = -1;

        child.stdout.on("data", (data) => {
          const chunk = data.toString();
          stdout += chunk;
          lineBuffer += chunk;

          const lastNl = lineBuffer.lastIndexOf("\n");
          if (lastNl === -1) return;
          for (const line of lineBuffer.slice(0, lastNl).split("\n")) if (scanLine(line.trimEnd())) scannedFiles++;
          lineBuffer = lineBuffer.slice(lastNl + 1);

          const currentTotal = Math.max(estimatedTotal, scannedFiles);
          const calcProgress = Math.min(95, Math.max(5, Math.round(5 + (scannedFiles / currentTotal) * 90)));
          const now = Date.now();
          if (now - lastProgressUpdate >= 200 || calcProgress !== lastProgressVal) {
            lastProgressUpdate = now;
            lastProgressVal = calcProgress;
            if (task && taskRunner) {
              task.progress = calcProgress;
              task.message = `Inspected ${scannedFiles} of ${currentTotal} file(s)... (${calcProgress}%)`;
              taskRunner.updateTask(task, { message: task.message, progress: task.progress });
            }
          }
        });
        child.stderr.on("data", (data) => { stderr += data.toString(); });
        child.on("close", (code) => { exitCode = code; resolve(true); });
        child.on("error", (error) => {
          this.log?.warn?.("The malware scanner did not start", { error: error.message });
          resolve(false);
        });
      });
      this.activeScanChild = null;
      this.activeScanTask = null;
      if (!started) return stopped("scanner-unavailable");

      const scan = readScan({ stdout, stderr, code: isCancelled ? 0 : exitCode, daemon: socketActive, foundFiles, unreadable });
      if (scan.notChecked.length) this.log?.warn?.("A malware scan left files out", { exitCode, notChecked: scan.notChecked });
      return answer(scan);
    } catch (err) {
      this.activeScanChild = null;
      this.activeScanTask = null;
      if (task && taskRunner) {
        task.status = "failed";
        task.error = err.message;
        task.endTime = Date.now();
        taskRunner.updateTask(task, { status: "failed", error: err.message, endTime: task.endTime });
      }
      throw err;
    }
  }

  async cancelScan(taskId) {
    if (this.activeScanChild) {
      try {
        if (this.activeScanChild.pid) {
          process.kill(-this.activeScanChild.pid, "SIGKILL");
        }
      } catch {}
      try { this.activeScanChild.kill("SIGKILL"); } catch {}
      this.activeScanChild = null;
    }
    const currentTask = this.activeScanTask;
    if (currentTask) {
      this.activeScanTask = null;
      if (currentTask.onCancel) currentTask.onCancel();
    }
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    const targetTaskId = taskId || currentTask?.id;
    if (taskRunner && targetTaskId) {
      taskRunner.cancelTask(targetTaskId);
    }
    return { success: true, cancelled: true };
  }

  async getStatus() {
    // Counted from the databases' own headers (was a fixed 8,650,000 whatever was installed).
    const { signatureCount, lastUpdated, dbVersion } = await readSignatureDatabases(this.clamDir);
    const socketActive = await fs.promises.stat(this.clamdSocket).then(() => true).catch(() => false);
    const arrivalScanning = await this.arrivalScannerRunning();
    // The stored switch is about arriving files only: a scan a person starts runs whatever it says.
    const ingressConfig = !arrivalScanning ? null : await this.getIngressConfig().catch((error) => { this.log.warn("Protection settings not read", { error: error?.message }); return null; });
    return {
      // On, and able to find something: without signatures every scan would leave everything out.
      active: socketActive && signatureCount > 0 && (!arrivalScanning || (ingressConfig !== null && ingressConfig.enabled !== false)),
      dbVersion,
      signatureCount,
      lastUpdated,
      signaturesOutdated: signaturesOutdated(lastUpdated),
      // A live session without a personal area updates only when somebody asks (appmage-security-signatures.timer).
      automaticSignatureUpdates: (this.media ?? await environmentMedia()) !== "live",
      // Files scanned as they arrive (downloads, drives, sync): nothing does that yet, so false until an
      // arrival scanner exists and reports here. Settings shows ingress as configured, not active, while it is false
      // ("Automatic Ingress Protection Active" was shown with no scanner behind it).
      arrivalScanning,
      realtimeActive: false,
      clamdActive: socketActive
    };
  }

  /** Whether a scanner inspects files as they arrive. None is built yet; it answers here when one is. */
  async arrivalScannerRunning() { return false; }

  async updateSignatures() {
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    const task = taskRunner ? taskRunner.createTask("security-signatures", "Updating malware definitions (freshclam)...") : null;
    if (task && taskRunner) {
      task.title = "Update Antivirus Signatures";
      task.status = "running";
      task.progress = 30;
      taskRunner.updateTask(task, { status: "running", progress: 30 });
    }

    try {
      const root = await this.appServer.getService("Root1ClientService");
      await root.run(["security-signatures-refresh"], { timeout: 120_000, domain: "Security" });
      if (task && taskRunner) {
        const msg = "Malware definitions updated successfully.";
        task.status = "completed";
        task.progress = 100;
        task.message = msg;
        task.endTime = Date.now();
        taskRunner.updateTask(task, { status: "completed", progress: 100, message: msg, endTime: task.endTime });
      }
    } catch (err) {
      if (task && taskRunner) {
        task.status = "failed";
        task.error = err.message;
        task.endTime = Date.now();
        taskRunner.updateTask(task, { status: "failed", error: err.message, endTime: task.endTime });
      }
      this.log?.warn?.("The signature update failed", { error: err.message });
      throw err; // answered as done, the page said "Signatures updated successfully!"
    }
    return this.getStatus();
  }
}
