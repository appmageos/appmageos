// subsystems/web-runtime/apps/system-ui-server/src/server/ai/permissions/AgentPermissionService.js
// Centralized permission evaluator and approval coordinator for AppMageOS AI agents.
// Consumed by AgentToolLoop and external CLI adapters (Claude Code, OpenAI Codex).

import crypto from "crypto";
import path from "path";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { PermissionPolicyStore } from "./PermissionPolicyStore.js";
import { ThreadPermissionStore } from "./ThreadPermissionStore.js";
import { PersistentApprovalStore } from "./PersistentApprovalStore.js";
import { checkShellCommand, checkFilePath, checkAgentSelfPath } from "../tools/AgentToolExclusions.js";
import { TOOL_PERMISSION_CATEGORY, NO_APPROVAL_TOOLS } from "../tools/AgentToolRegistry.js";
import { decidePermission } from "./PermissionEngine.js";
import { withCurrentBuiltInRules } from "./PermissionProfiles.js";

// Service methods the agent is strictly prohibited from calling even with human approval
const OS_CFG_RPC_BLOCKLIST = new Set([
  "AIAgentService.saveAgentSettings",
  "AIAgentService.saveProviderKey",
  "UserAccountService.upsertApiKeyAccount",
  "OSElevationService.grantElevation",
  "OSElevationService.requestElevation",
]);

export class AgentPermissionService extends BaseClass {
  constructor(appServer = null, options = {}) {
    super(appServer);
    this.policyStore = options.policyStore || new PermissionPolicyStore(options.settingsDir, appServer);
    this.approvalStore = options.approvalStore || new PersistentApprovalStore(options.approvalsPath, appServer);
    this.pendingApprovals = new Map(); // approvalId -> { id, threadId, toolName, args, description, formattedInput, callId, resumeCallback, scope, createdAt }
  }

  /**
   * Evaluates if an action/tool call is allowed, requires human approval, or is hard-refused.
   * @param {object} params
   * @param {string} params.threadId
   * @param {string} params.toolName
   * @param {string} [params.action] - Normalized action (e.g. "shell.execute", "file.write")
   * @param {string} [params.resource] - Target command or path
   * @param {object} [params.args] - Exact parameters passed to tool
   * @param {object} [params.scope] - { homeDir, extraRoots, voiceMode, threadId, userConfigDir }
   * @returns {Promise<{ decision: "auto" | "approval" | "deny", reason?: string, fatal?: boolean, requiresUserPrompt?: boolean, category?: string }>}
   */
  async evaluatePermissionRequest({ threadId, toolName, action, resource, args = {}, scope = {} }) {
    const homeDir = scope.homeDir || process.env.HOME || "/home/user";

    // 1. Hard Safety Exclusions (Disk wipes, shadow file access, block devices)
    if (toolName === "run_shell_command" || action === "shell.execute") {
      const command = Array.isArray(args.command) ? args.command.join(" ") : String(args.command || resource || "");
      const shellCheck = checkShellCommand(command);
      if (shellCheck.excluded) {
        return { decision: "deny", reason: shellCheck.reason || "Safety check failed: shell command is prohibited.", fatal: true };
      }
    }

    if (toolName === "write_file" || toolName === "delete_file" || toolName === "edit_file" || action === "file.write" || action === "file.delete") {
      const targetPath = String(args.path || resource || "");
      const selfCheck = checkAgentSelfPath(path.resolve(homeDir, targetPath.replace(/^~/, homeDir)));
      if (selfCheck.excluded) return { decision: "deny", reason: selfCheck.reason, fatal: true };
      const pathCheck = checkFilePath(targetPath);
      if (pathCheck.excluded) {
        return { decision: "deny", reason: pathCheck.reason || "Safety check failed: target path is prohibited.", fatal: true };
      }
    }

    // 2. OS RPC Self-Elevation Blocklist
    if (toolName === "os_cfg_call_rpc" || action === "os.rpc") {
      const method = String(args.method || resource || "");
      if (OS_CFG_RPC_BLOCKLIST.has(method)) {
        return { decision: "deny", reason: `Refused: Calling ${method} via agent is prohibited to prevent self-elevation.`, fatal: true };
      }
    }

    // A list where the tool takes text (an argv for a command line) is not what the rules read: the person decides.
    if (["command", "path", "method"].some((name) => args?.[name] !== undefined && args[name] !== null && typeof args[name] !== "string")) {
      return { decision: "approval", requiresUserPrompt: true, category: TOOL_PERMISSION_CATEGORY[toolName] || this._actionToCategory(action) };
    }

    // 3. Persistent Approval Store (Wildcard & Exact rules)
    // The same engine as the built-in Assistant, on the thread's profile copy.
    const call = this._asToolCall({ toolName, action, resource, args });
    const globalPolicy = await this.policyStore.read();
    let policy = { ...globalPolicy };
    if (threadId && scope.userConfigDir) {
      try {
        const threadStore = new ThreadPermissionStore(scope.userConfigDir, this.appServer);
        const [overrides, state] = await Promise.all([threadStore.getOverrides(threadId), threadStore.getProfileState(threadId)]);
        policy = { ...globalPolicy, ...overrides, ...(state.profile ? { profile: withCurrentBuiltInRules(state.profile) } : {}),
          // CLI runtimes have no reviewer hook; auto mode asks there.
          mode: state.mode === "locked" ? "locked" : "assisted" };
      } catch {}
    }
    const categoryOf = { ...TOOL_PERMISSION_CATEGORY, [call.toolName]: TOOL_PERMISSION_CATEGORY[call.toolName] || this._actionToCategory(action) };
    const result = decidePermission({
      toolName: call.toolName, args: call.args, scope: { homeDir, extraRoots: scope.extraRoots || [] }, policy,
      approvalStore: this.approvalStore, requiresApproval: (name) => !NO_APPROVAL_TOOLS.has(name), categoryOf,
    });
    this.log?.info?.("AgentPermissionService: permission decision", { threadId, toolName: call.toolName, decision: result.decision, source: result.source, rule: result.rule || null });
    if (result.decision === "allow") return { decision: "auto", reason: result.rule ? `Allowed by profile rule "${result.rule.pattern}"` : result.source === "saved-rule" ? "Allowed by persistent approval rule" : undefined, category: result.category, rule: result.rule };
    if (result.decision === "deny") return { decision: "deny", reason: result.reason || "Denied by this thread's permission profile", fatal: false, rule: result.rule };
    // Voice mode asks like any other turn; the approval router shows the request
    // on screen (thread card and notification), never by voice.
    return { decision: "approval", requiresUserPrompt: true, category: result.category || categoryOf[call.toolName] || "unknown", rule: result.rule };
  }

  /** Maps an action-style request from a CLI runtime onto the built-in tool it resembles. */
  _asToolCall({ toolName, action, resource, args = {} }) {
    if (toolName) return { toolName, args };
    if (action?.startsWith("shell")) return { toolName: "run_shell_command", args: { ...args, command: args.command ?? resource } };
    if (action?.startsWith("file.read")) return { toolName: "read_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("file.delete")) return { toolName: "delete_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("file.")) return { toolName: "write_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("os.rpc")) return { toolName: "os_rpc_call", args: { ...args, method: args.method ?? resource } };
    return { toolName: action || "unknown", args };
  }

  _actionToCategory(action) {
    if (!action) return "shell";
    if (action.startsWith("shell")) return "shell";
    if (action.startsWith("file.write") || action.startsWith("file.edit")) return "fileWrite";
    if (action.startsWith("file.delete")) return "fileDelete";
    if (action.startsWith("os.rpc")) return "osCfg";
    if (action.startsWith("phone")) return "phoneCall";
    if (action.startsWith("trigger")) return "triggers";
    return "shell";
  }

  /**
   * Registers a pending human approval and emits Socket.io notification.
   */
  createPendingApproval({ threadId, toolName, args = {}, description = "", formattedInput = "", callId = null, resumeCallback, scope = {} }) {
    const approvalId = crypto.randomUUID();
    const pending = {
      id: approvalId,
      threadId,
      toolName,
      args,
      description,
      formattedInput,
      callId,
      onceOnly: true,
      resumeCallback,
      scope,
      createdAt: Date.now()
    };
    this.pendingApprovals.set(approvalId, pending);
    // AIAgentService routes it to every approval channel.
    Promise.resolve(this.onPending?.(pending)).catch((error) => this.log?.warn?.("AgentPermissionService: routing an approval failed", { approvalId, error: error?.message }));

    if (this.appServer?.io) {
      this.appServer.io.emit("agent:tool-activity", {
        threadId,
        phase: "pending",
        callId,
        approvalId,
        toolName,
        args,
        description,
        formattedInput,
        onceOnly: true
      });
    }

    return pending;
  }

  findPendingApprovalByThread(threadId) {
    for (const pending of this.pendingApprovals.values()) {
      if (pending.threadId === threadId) return pending;
    }
    return null;
  }

  getPendingApproval(approvalId) {
    return this.pendingApprovals.get(approvalId) || null;
  }

  /**
   * Resolves an outstanding approval decision.
   * Called by AiAgentRpc.resumeToolApproval or AIAgentService.resumeToolApproval.
   */
  async resolveApprovalDecision(approvalId, approved) {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      throw new Error("This approval request is no longer pending (it may have already been resolved, or the server restarted).");
    }
    this.pendingApprovals.delete(approvalId);

    // A yes to Claude Code or Codex holds for this one time: a saved rule would cover everything the tool does.
    if (typeof pending.resumeCallback === "function") {
      return await pending.resumeCallback(Boolean(approved));
    }

    return { approved: Boolean(approved) };
  }
}
