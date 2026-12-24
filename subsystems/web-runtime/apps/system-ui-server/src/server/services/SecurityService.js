import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { readSignatureDatabases } from "../helpers/clamav-signatures.js";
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

  async getIngressConfig() {
    try {
      const res = await this.read(["security-config-get"]);
      if (res && typeof res === "object") return res;
    } catch {}
    return {
      enabled: true,
      downloads: true,
      removable: true,
      cloudSync: true,
      appCenter: true,
      backupRestores: true
    };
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
        throw new Error(`Scan path does not exist: ${resolvedPath}`);
      }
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
    try {
      const isDir = pathStat ? pathStat.isDirectory() : await fs.promises.stat(resolvedPath).then(s => s.isDirectory()).catch(() => false);
      if (isDir && !isCancelled) {
        estimatedTotal = await new Promise((resolve) => {
          findProc = spawn("find", [resolvedPath, "-type", "f"], {
            env: childEnvironment(),
            stdio: ["ignore", "pipe", "ignore"]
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
          findProc.on("close", () => {
            findProc = null;
            if (buf.trim()) count++;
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

    if (isCancelled) {
      return {
        clean: true,
        threats: [],
        scannedFiles: 0,
        totalFiles: estimatedTotal,
        durationMs: Date.now() - startTime,
        taskId: task?.id || null,
        cancelled: true
      };
    }

    const threats = [];
    let scannedFiles = 0;

    try {
      const socketActive = await fs.promises.stat("/run/clamav/clamd.ctl").then(() => true).catch(() => false);
      const scanBinary = socketActive ? "/usr/bin/clamdscan" : "/usr/bin/clamscan";
      const scanArgs = socketActive
        ? ["--multiscan", "--fdpass", resolvedPath]
        : ["-r", "--bell=no", resolvedPath];

      await new Promise((resolve, reject) => {
        if (isCancelled) return resolve();
        resolveScan = resolve;
        child = spawn(scanBinary, scanArgs, { env: childEnvironment(), detached: true });
        this.activeScanChild = child;
        let stdout = "";
        let stderr = "";
        let lineBuffer = "";

        let lastProgressUpdate = 0;
        let lastProgressVal = -1;

        child.stdout.on("data", (data) => {
          const chunk = data.toString();
          stdout += chunk;
          lineBuffer += chunk;

          const lastNl = lineBuffer.lastIndexOf("\n");
          if (lastNl === -1) return;

          const lines = lineBuffer.slice(0, lastNl).split("\n");
          lineBuffer = lineBuffer.slice(lastNl + 1);

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            // Only count lines that represent scanned files:
            // e.g. "/path/to/file: OK" or "/path/to/file: Threat FOUND"
            if (trimmed.includes(": OK") || (trimmed.includes("FOUND") && !trimmed.includes("Infected files:")) || trimmed.includes(": Empty file")) {
              scannedFiles++;
            }
          }

          const currentTotal = Math.max(estimatedTotal, scannedFiles);
          const pct = currentTotal > 0 ? (scannedFiles / currentTotal) : 0;
          const calcProgress = Math.min(95, Math.max(5, Math.round(5 + pct * 90)));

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

        child.on("close", (code) => {
          this.activeScanChild = null;
          this.activeScanTask = null;
          if (isCancelled) {
            if (resolveScan) resolveScan();
            return resolve();
          }

          if (lineBuffer.trim()) {
            if (lineBuffer.includes(": OK") || (lineBuffer.includes("FOUND") && !lineBuffer.includes("Infected files:"))) {
              scannedFiles++;
            }
          }

          for (const line of stdout.split("\n")) {
            if (line.includes("FOUND") && !line.includes("Infected files:")) {
              const [filePath, threatName] = line.split(": ");
              if (filePath && threatName) {
                threats.push({
                  path: filePath.trim(),
                  threat: threatName.replace("FOUND", "").trim(),
                  timestamp: Date.now()
                });
              }
            }
          }

          const summaryMatch = stdout.match(/Scanned files:\s*(\d+)/);
          if (summaryMatch) {
            scannedFiles = parseInt(summaryMatch[1], 10);
          }

          if (resolveScan) resolveScan();
          resolve();
        });

        child.on("error", (err) => {
          this.activeScanChild = null;
          this.activeScanTask = null;
          if (resolveScan) resolveScan();
          if (isCancelled) return resolve();
          reject(err);
        });
      });

      const result = {
        targetPath: resolvedPath,
        scanType,
        scannedFiles: Math.max(scannedFiles, 1),
        infectedFiles: threats.length,
        threats,
        clean: threats.length === 0,
        durationMs: Date.now() - startTime,
        taskId: task?.id || null,
        cancelled: isCancelled
      };

      if (task && taskRunner) {
        if (!isCancelled) {
          // A scan that found threats still completed; the job vocabulary (BackgroundTaskContract) has no
          // "warning" status, and a record with one made every later read of the history fail.
          const finalStatus = "completed";
          const finalMessage = threats.length > 0
            ? `Scan finished: ${threats.length} threat(s) found!`
            : `Scan complete: ${result.scannedFiles} files clean.`;
          task.status = finalStatus;
          task.phase = "completed";
          task.progress = 100;
          task.message = finalMessage;
          task.endTime = Date.now();
          taskRunner.updateTask(task, {
            status: finalStatus,
            progress: 100,
            message: finalMessage,
            endTime: task.endTime
          });
        }
      }

      return result;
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
    const { signatureCount, lastUpdated, dbVersion } = await readSignatureDatabases(this.clamDir || "/var/lib/clamav");
    const socketActive = await fs.promises.stat("/run/clamav/clamd.ctl").then(() => true).catch(() => false);
    const ingressConfig = await this.getIngressConfig();
    return {
      active: socketActive && ingressConfig.enabled !== false,
      dbVersion,
      signatureCount,
      lastUpdated,
      // Files scanned as they arrive (downloads, drives, sync): nothing does that yet, so false until an
      // arrival scanner exists and reports here. Settings shows ingress as configured, not active, while it is false
      // ("Automatic Ingress Protection Active" was shown with no scanner behind it).
      arrivalScanning: await this.arrivalScannerRunning(),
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
      this.log?.warn?.(`SecurityService: signature refresh command note: ${err.message}`);
    }
    return this.getStatus();
  }
}
