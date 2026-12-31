import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import { promisify } from "util";
import net from "net";
import { agentAnswer, rootReason } from "../helpers/root-refusal.js";
import { requireOwnApproval } from "../helpers/root-approvals.js";
import { serverText } from "../desktop/serverText.js";
import { resolveBuildDefaultPortalUrl } from "./portalUrlDefaults.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";

const execFileAsync = promisify(execFile);
const VALID_ID = /^[a-z0-9][a-z0-9-]*$/;
const retiredBoxIds = new Set(["android", "windows"]);
const supportedId = id => typeof id === "string" && VALID_ID.test(id) && !retiredBoxIds.has(id);
const PRIVILEGED_COMMANDS = new Set(["install", "update", "uninstall", "enable", "disable", "start", "stop", "reset", "kill-process", "kill-process-verified", "agent-terminal", "agent-terminal-signal"]);

/** Why an extension was not removed, in the person's language. The error's own text is English and only for the log. */
function removalFailure(t, error) {
  if (error?.code === "SYSTEM_PART_IN_USE") return t("This part of the system is still used by: {programs}. Close them and try again.", { programs: error.details?.programs || "?" });
  if (error?.code === "SYSTEM_PART_USE_UNKNOWN") return t("This computer could not check whether something still uses this part of the system. Restart the computer and try again.");
  return t("This part of the system could not be removed.");
}

export default class SubsystemService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.updateUrl = config.updateUrl || null;
  }

  /** `strict`: an unread list is an error, not "nothing is installed". */
  async list({ strict = false } = {}) {
    const local = await this.run(["list"]).catch((error) => { if (strict) throw error; return []; });
    const localById = new Map((Array.isArray(local) ? local : []).filter(item => supportedId(item?.id)).map(item => [item.id, item]));
    const remote = await this.discoverAvailableSubsystems().catch(() => []);
    for (const item of remote) {
      const existing = localById.get(item.id) || {};
      localById.set(item.id, {
        ...existing,
        id: item.id,
        name: item.name || existing.name || item.id,
        available: true,
        payloadUrl: item.payloadUrl || null,
        artifacts: item.artifacts || {},
        installed: existing.installed ?? false,
        enabled: existing.enabled ?? false,
        pendingReboot: existing.pendingReboot ?? false,
        runtimeReady: existing.runtimeReady ?? false,
        runtimeReason: existing.runtimeReason || "not-installed"
      });
    }
    return [...localById.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async status(id) {
    await this.validate(id);
    return this.run(["status", id]);
  }

  async setEnabled(id, enabled) {
    if (enabled) await assertMachineFeature("subsystems");
    await this.validate(id);
    const result = await this.run([enabled ? "enable" : "disable", id]);
    try {
      const registry = await this.appServer.getService("DesktopAppRegistryService");
      await registry.refresh();
      if (this.appServer?.io) {
        this.appServer.io.emit("subsystem-state-changed", { id, enabled, list: await this.list() });
      }
    } catch (e) {
      this.log.error("Failed to emit subsystem-state-changed event:", e);
    }
    return result;
  }

  async controlContainer(id, action) {
    await this.validate(id);
    return this.run([action, id]);
  }

  async resetUserData(id) {
    await this.validate(id);
    return this.run(["reset", id]);
  }

  async install(id) {
    await assertMachineFeature("subsystems");
    await this.validate(id);
    const taskRunner = await this.appServer.getService("TaskRunnerService");

    const task = taskRunner.createTask("subsystem-install", `Installing ${id} subsystem...`);
    task.appId = `subsystem:${id}`;
    task.providerId = "subsystem"; // matches app.provider on subsystem catalog entries — a raw id here silently broke card/modal task-matching client-side
    task.status = "running";
    taskRunner.broadcastTasks();

    // Without this, TaskRunnerService.cancelTask() only flips task.status —
    // The readiness loop handles cancellation after the root call returns.
    let cancelled = false;
    task.onCancel = () => { cancelled = true; };

    // Rootd owns download, validation, activation, and runtime initialization.
    (async () => {
      try {
        taskRunner.updateTask(task, { message: `Downloading, verifying, and activating ${id} subsystem...`, progress: 10 });
        taskRunner.broadcastTasks();
        await this.run(["install", id], 31 * 60 * 1000);

        const initial = await this.status(id);
        this.log.info(`[subsystem:${id}] post-install status: ready=${initial.runtimeReady} reason=${initial.runtimeReason}`);
        if (!initial.runtimeReady && initial.runtimeReason !== "runtime-not-installed") {
          for (let attempt = 0; attempt < 900; attempt += 1) {
            if (cancelled) {
              this.log.info(`[subsystem:${id}] install cancelled by user — stopping bootstrap and cleaning up`);
              await this.run(["uninstall", id], 2 * 60 * 1000).catch(err =>
                this.log.warn(`[subsystem:${id}] cleanup after cancel failed: ${err.message}`));
              task.message = `Installation of ${id} subsystem cancelled.`;
              task.endTime = Date.now();
              taskRunner.updateTask(task, {});
              taskRunner.broadcastTasks();
              return;
            }
            const current = await this.status(id);
            if (current.runtimeReady) break;
            if (current.runtimeReason === "initialization-failed") {
              throw new Error(`${id} initialization failed (${current.runtimeReason}).`);
            }
            if (current.runtimeReason !== "initializing") {
              taskRunner.updateTask(task, {
                progress: Math.min(95, Math.max(task.progress || 0, 15 + Math.floor(attempt / 11))),
                message: `Preparing ${id} runtime (${current.runtimeReason})...`
              });
            }
            if (attempt % 15 === 0) this.log.info(`[subsystem:${id}] readiness poll attempt ${attempt}: reason=${current.runtimeReason}`);
            await new Promise(resolve => setTimeout(resolve, 2000));
            if (attempt === 899) throw new Error(`${id} initialization did not complete within 30 minutes.`);
          }
        }

        if (cancelled) return;
        task.status = "completed";
        task.progress = 100;
        task.speed = "0 KB/s";
        task.remainingTime = "Done";
        task.message = `${id} subsystem installed and enabled successfully.`;
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();

        try {
          const registry = await this.appServer.getService("DesktopAppRegistryService");
          await registry.refresh();
          if (this.appServer?.io) {
            this.appServer.io.emit("subsystem-state-changed", { id, enabled: true, list: await this.list() });
          }
        } catch (e) {
          this.log.error("Failed to emit subsystem-state-changed event after install:", e);
        }
      } catch (err) {
        // A FAILED FRESH INSTALL, not an update, has no previously-working
        // state worth preserving — a disable-only rollback still leaves the
        // staged package archive on disk, and appmage-subsystemctl's
        // installed() check treats a disabled-but-present package as
        // "installed" too. That combination is exactly why App Center could
        // show "Installed" for a subsystem whose install had just failed:
        // download_and_stage() succeeds (small sysext payload), the actual
        // runtime bootstrap fails afterward, and only a full uninstall
        // actually clears the archive rather than just disabling it.
        await this.run(["uninstall", id], 2 * 60 * 1000).catch(cleanupErr =>
          this.log.warn(`[subsystem:${id}] cleanup after install failure failed: ${cleanupErr.message}`));
        try {
          const registry = await this.appServer.getService("DesktopAppRegistryService");
          await registry.refresh();
        } catch {}
        // A cancel racing with an error thrown elsewhere in the try block
        // (e.g. the readiness check itself throwing) must not overwrite the
        // "cancelled" status TaskRunnerService.cancelTask() already set.
        if (cancelled) { task.endTime = Date.now(); taskRunner.updateTask(task, {}); taskRunner.broadcastTasks(); return; }
        task.status = "failed";
        task.error = err.message;
        task.message = `Installation of ${id} subsystem failed: ${err.message}`;
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();
        if (this.appServer?.io) {
          this.appServer.io.emit("subsystem-state-changed", { id, enabled: false, list: await this.list().catch(() => []) });
        }
      }
    })();

    return { success: true, taskId: task.id };
  }

  async update(id) {
    await this.validate(id);
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    
    const task = taskRunner.createTask("subsystem-update", `Updating ${id} subsystem...`);
    task.appId = `subsystem:${id}`;
    task.providerId = "subsystem"; // matches app.provider on subsystem catalog entries — a raw id here silently broke card/modal task-matching client-side
    task.status = "running";
    taskRunner.broadcastTasks();

    let cancelled = false;
    task.onCancel = () => { cancelled = true; };

    (async () => {
      try {
        taskRunner.updateTask(task, { message: `Downloading, verifying, and updating ${id} subsystem...`, progress: 10 });
        taskRunner.broadcastTasks();
        await this.run(["update", id], 31 * 60 * 1000);

        // See install()'s matching comment: generic across every subsystem
        // that ships a runtime helper, skipped entirely for one that doesn't.
        const initial = await this.status(id);
        this.log.info(`[subsystem:${id}] post-update status: ready=${initial.runtimeReady} reason=${initial.runtimeReason}`);
        if (!initial.runtimeReady && initial.runtimeReason !== "runtime-not-installed") {
          for (let attempt = 0; attempt < 900; attempt += 1) {
            if (cancelled) {
              this.log.info(`[subsystem:${id}] update cancelled by user`);
              task.message = `Update of ${id} subsystem cancelled.`;
              task.endTime = Date.now();
              taskRunner.updateTask(task, {});
              taskRunner.broadcastTasks();
              return;
            }
            const current = await this.status(id);
            if (current.runtimeReady) break;
            if (current.runtimeReason === "initialization-failed") {
              throw new Error(`${id} initialization failed (${current.runtimeReason}).`);
            }
            // Climbs continuously rather than only on reason changes, so the
            // UI shows visible movement through a long readiness wait
            // instead of sitting flat at one number for minutes at a time.
            taskRunner.updateTask(task, {
              progress: Math.min(95, 15 + Math.floor(attempt / 11)),
              message: current.runtimeReason === "initializing" ? `Downloading and initializing ${id} images...` : `Preparing ${id} runtime (${current.runtimeReason})...`
            });
            if (attempt % 15 === 0) this.log.info(`[subsystem:${id}] readiness poll attempt ${attempt}: reason=${current.runtimeReason}`);
            await new Promise(resolve => setTimeout(resolve, 2000));
            if (attempt === 899) throw new Error(`${id} initialization did not complete within 30 minutes.`);
          }
        }

        if (cancelled) return;
        task.status = "completed";
        task.progress = 100;
        task.speed = "0 KB/s";
        task.remainingTime = "Done";
        task.message = `${id} subsystem updated and enabled successfully.`;
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();

        try {
          const registry = await this.appServer.getService("DesktopAppRegistryService");
          await registry.refresh();
          if (this.appServer?.io) {
            this.appServer.io.emit("subsystem-state-changed", { id, enabled: true, list: await this.list() });
          }
        } catch (e) {
          this.log.error("Failed to emit subsystem-state-changed event after update:", e);
        }
      } catch (err) {
        // Rootd stages and verifies update artifacts before activation. An
        // update failure must preserve the currently enabled subsystem rather
        // than applying the install rollback (which explicitly disables it).
        this.log.error(`Update of ${id} subsystem failed without changing its activation state:`, err);
        if (cancelled) { task.endTime = Date.now(); taskRunner.updateTask(task, {}); taskRunner.broadcastTasks(); return; }
        task.status = "failed";
        task.error = err.message;
        task.message = `Update of ${id} subsystem failed: ${err.message}`;
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();
        if (this.appServer?.io) {
          this.appServer.io.emit("subsystem-state-changed", { id, enabled: false, list: await this.list().catch(() => []) });
        }
      }
    })();

    return { success: true, taskId: task.id };
  }

  async uninstall(id) {
    await this.validate(id);
    const taskRunner = await this.appServer.getService("TaskRunnerService");

    const task = taskRunner.createTask("subsystem-uninstall", `Removing ${id} subsystem...`);
    task.appId = `subsystem:${id}`;
    task.providerId = "subsystem"; // matches app.provider on subsystem catalog entries — a raw id here silently broke card/modal task-matching client-side
    task.status = "running";
    task.progress = 10;
    taskRunner.broadcastTasks();

    (async () => {
      try {
        await this.run(["uninstall", id], 2 * 60 * 1000);
        task.status = "completed";
        task.progress = 100;
        task.message = `${id} subsystem removed.`;
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();

        const registry = await this.appServer.getService("DesktopAppRegistryService");
        await registry.refresh();
        if (this.appServer?.io) {
          this.appServer.io.emit("subsystem-state-changed", { id, enabled: false, list: await this.list().catch(() => []) });
        }
      } catch (err) {
        this.log.warn("A system extension was not removed", { id, code: err.code, error: err.message });
        task.status = "failed";
        task.error = task.message = removalFailure(await serverText(this.appServer), err);
        task.endTime = Date.now();
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();
      }
    })();

    return { success: true, taskId: task.id };
  }

  // For showing what exists only: Root1 takes the address from its own configuration and installs
  // nothing but a signed extension.
  async discoverAvailableSubsystems() {
    const updateUrl = await this.resolveUpdateUrl();
    const manifestUrl = `${updateUrl.replace(/\/$/, "")}/manifest.json`;
    // Bare fetch() has no timeout of its own -- it hangs until the
    // underlying OS network stack eventually gives up, which can take a
    // minute or more against a wrong hostname or an unresponsive-but-
    // reachable endpoint (confirmed live: a portal misconfiguration here
    // surfaced as "AppCenterRpc.getState timed out at 60000ms" and froze
    // the whole desktop session, not just App Center -- this is the one
    // network call inside getState()'s dependency chain with no bound on
    // it at all). The caller already treats a rejected/failed discovery as
    // "no remote subsystems available, fall back to local state only" via
    // .catch(() => []) in list() -- this timeout is what actually lets
    // that catch fire quickly instead of never being reached in time.
    const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`Failed to fetch subsystem manifest: HTTP ${response.status}`);
    const manifest = await response.json();
    if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.subsystems)) {
      throw new Error("Subsystem manifest has an unsupported shape.");
    }
    return manifest.subsystems
      .filter(item => supportedId(item?.id))
      .map(item => ({
        id: String(item.id),
        name: item.name || item.id,
        payloadUrl: item.payloadUrl || null,
        artifacts: item.artifacts || {}
      }));
  }

  async resolveUpdateUrl() {
    // this.updateUrl is a constructor-injection point for tests only (see
    // tests/subsystem-service.test.js) — never set from real app config.
    // Every other case goes through OSSupernet.getPortalUrl(), the one
    // place the OSPortal URL is resolved, so this can't independently drift
    // from what the rest of the OS is using.
    if (this.updateUrl) return this.updateUrl;
    let portalUrl;
    try {
      const supernet = await this.appServer.getService("OSSupernet");
      portalUrl = await supernet.getPortalUrl();
    } catch {
      portalUrl = resolveBuildDefaultPortalUrl();
    }
    return `${String(portalUrl).replace(/\/$/, "")}/artifacts/subsystems`;
  }


  async validate(id) {
    if (retiredBoxIds.has(id)) throw new Error("Manage Boxes in Machines");
    if (!supportedId(id)) throw new Error(`Unsupported subsystem: ${id}`);
    const listed = await this.list().catch(() => []);
    if (listed.length > 0 && !listed.some(item => item.id === id)) {
      throw new Error(`Unsupported subsystem: ${id}`);
    }
  }

  // Read-only/self-service operations use the unprivileged D-Bus client.
  // Mutating operations cross the per-session Rust agent, which holds the
  // in-memory password grant and is independently identified by rootd.
  async run(args, timeout = 30_000) {
    if (PRIVILEGED_COMMANDS.has(args[0])) return this.runViaSessionAgent(args, timeout);
    const helper = "/usr/lib/appmage/appmage-rootctl";
    try {
      const { stdout } = await execFileAsync(helper, args, { timeout });
      return JSON.parse(stdout.trim());
    } catch (error) {
      const detail = error.stderr?.trim() || error.message;
      throw new Error(`Subsystem operation failed: ${detail}`);
    }
  }

  async runViaSessionAgent(args, timeout) {
    await requireOwnApproval(this.appServer, args);
    const socketPath = process.env.APPMAGE_SESSION_AGENT_SOCKET
      || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`}/appmage/session-agent.sock`;
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let response = "";
      const timer = setTimeout(() => socket.destroy(new Error("session privilege agent timed out")), timeout);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify({ kind: "run", args })}\n`));
      socket.on("data", chunk => { response += chunk; });
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(agentAnswer(response, "Subsystem"));
        } catch (error) {
          // The page says it in the person's language; the names of the programs are root's.
          if (rootReason(error) === "InUse") Object.assign(error, { code: "SYSTEM_PART_IN_USE", details: { programs: /still used by: (.+?)\. Close/u.exec(error.message)?.[1] || "" } });
          if (rootReason(error) === "UseUnknown") error.code = "SYSTEM_PART_USE_UNKNOWN";
          reject(error);
        }
      });
      socket.on("error", error => {
        clearTimeout(timer);
        reject(new Error(`Subsystem operation failed: ${error.message}`));
      });
    });
  }
}
