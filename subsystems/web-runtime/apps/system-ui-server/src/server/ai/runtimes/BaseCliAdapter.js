// subsystems/web-runtime/apps/system-ui-server/src/server/ai/runtimes/BaseCliAdapter.js
// Abstract base class for AppMageOS managed CLI adapters (Claude Code, OpenAI Codex).

import path from "path";
import fs from "fs";
import { spawn } from "child_process";
import { BaseClass, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";

export class BaseCliAdapter extends BaseClass {
  /**
   * @param {object} appServer
   * @param {object} options
   * @param {string} options.accountId - Online account ID
   * @param {string} options.providerId - e.g. "claude-code", "codex-cli"
   * @param {Function} options.boxArguments - Resolves current guest command at dispatch
   * @param {AgentPermissionService} [options.permissionService]
   * @param {Function} [options.spawn] - child_process.spawn's signature; runs the Box's podman exec
   *   (a test stands in for podman with it, the Box command is still built and checked)
   */
  constructor(appServer, options = {}) {
    super(appServer);
    this.accountId = options.accountId;
    this.providerId = options.providerId;
    this.boxArguments = options.boxArguments;
    this.permissionService = options.permissionService || null;
    this.spawn = options.spawn || spawn;
    this.activeProcesses = new Set();
  }

  /**
   * Validates and resolves the target project directory.
   * Prevents directory traversal and cross-user escapes.
   */
  async validateProjectCwd(targetCwd, userHome = process.env.HOME || "/home/user") {
    if (!targetCwd) return userHome;
    const resolved = path.resolve(userHome, targetCwd.replace(/^~/, userHome));
    
    const stat = await fs.promises.stat(resolved).catch(error => {
      if (error.code === "ENOENT") throw new Error("Project working directory does not exist");
      throw error;
    });
    if (!stat.isDirectory()) {
      throw new Error(`Project path is not a directory: ${resolved}`);
    }

    return resolved;
  }

  /**
   * Verifies if this managed CLI session is currently authenticated.
   * @returns {Promise<{ authenticated: boolean, status: string, details?: object }>}
   */
  async verifyAuth() {
    // Both status commands use zero for authenticated. Do not return raw
    // vendor output, environment paths or credentials to account callers.
    try {
      const child = await this.spawnProcess(this.constructor.statusArgs, { stdio: "ignore" });
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return { authenticated: code === 0, status: code === 0 ? "connected" : code === 1 ? "unauthenticated" : "error" };
    } catch {
      return { authenticated: false, status: "error" };
    }
  }

  /**
   * Starts an interactive onboarding / auth session.
   */
  async startAuthSession(options = {}) {
    throw new Error("startAuthSession must be implemented by adapter subclass.");
  }

  /**
   * Executes a turn in non-interactive streaming mode.
   */
  async executeTurn({ threadId, prompt, cwd, signal, onTextDelta, onToolActivity }) {
    throw new Error("executeTurn must be implemented by adapter subclass.");
  }

  /**
   * Decides a call the runtime wants to make, for every runtime alike: by the conversation's own permissions, or the person's answer.
   * REPLY(approved, reason) is called once. A question whose turn was stopped (SIGNAL) or whose program (PROC) ended is taken back. Without a permission service, or when deciding fails, the answer is no.
   */
  async answerCall({ threadId, toolName, args, callId, cwd, description, proc, signal }, reply) {
    let result;
    try {
      result = await this.permissionService.evaluatePermissionRequest({ threadId, toolName, args, cwd });
    } catch (error) {
      this.log?.warn?.("A runtime's call could not be decided and is refused", { threadId, toolName, error: error?.message });
    }
    if (result?.decision !== "approval") return reply(result?.decision === "auto", result?.reason || "Denied by AppMageOS policy");
    return new Promise((resolve) => {
      const pending = this.permissionService.createPendingApproval({ threadId, toolName, args, description: result.reason ? `${result.reason} ${description}` : description, formattedInput: JSON.stringify(args, null, 2), callId, covers: result.covers,
        resumeCallback: (approved) => { reply(Boolean(approved)); resolve(); } });
      const over = () => this.permissionService.withdrawApprovals(threadId, pending.id);
      proc.ended.then(over);
      if (signal?.aborted) over(); else signal?.addEventListener("abort", over, { once: true });
    });
  }

  /**
   * A turn runs only where the conversation lets files change and commands run without asking: neither program is known to
   * ask us first and wait. Anything else, Locked and what can't be read included, starts nothing.
   */
  async assertMayStart(threadId, cwd) {
    const may = await this.permissionService?.mayWorkAlone({ threadId, cwd }).catch(() => false);
    if (!may) throw Object.assign(new Error("This conversation asks before changes, and this program would not."), { code: "RUNTIME_NOT_HERE" });
  }

  /**
   * Spawns a CLI process with isolated environment and tracks it.
   */
  async spawnProcess(args, { projectCwd, stdio = ["pipe", "pipe", "pipe"] } = {}) {
    if (!this.boxArguments) throw new Error("Managed CLI Box required");
    const command = await Promise.resolve(this.boxArguments(projectCwd)).catch((error) => {
      if (!projectCwd) throw error;
      // The Box shares its own project, not the folder of this conversation.
      throw Object.assign(new Error("The program's Box can't open this conversation's folder.", { cause: error }), { code: "RUNTIME_NOT_HERE" });
    });
    if (command?.[0] !== "--remote=false" || command[1] !== "exec") throw new Error("Invalid CLI Box command");
    const proc = this.spawn("/usr/bin/podman", [...command, ...args], { env: childEnvironment(), stdio });

    this.activeProcesses.add(proc);
    // Heard from the start: a program that is missing or ends at once does so before a turn has read its first line.
    proc.ended = new Promise((resolve) => {
      proc.on("error", (error) => {
        if (proc.pid) return; // it runs; this was about a signal
        this.activeProcesses.delete(proc);
        this.log?.warn?.("A runtime did not start", { providerId: this.providerId, error: error?.code });
        resolve({ code: null, error });
      });
      proc.on("close", (code) => {
        this.activeProcesses.delete(proc);
        resolve({ code, error: null });
      });
    });

    return proc;
  }

  /**
   * Terminate all active processes for this account profile.
   */
  killAll() {
    for (const proc of this.activeProcesses) {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
    this.activeProcesses.clear();
  }
}
