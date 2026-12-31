// subsystems/web-runtime/apps/system-ui-server/src/server/ai/permissions/AgentPermissionService.js
// Centralized permission evaluator and approval coordinator for AppMageOS AI agents.
// Consumed by the external CLI adapters (Claude Code, OpenAI Codex).

import crypto from "crypto";
import { realpath } from "node:fs/promises";
import path from "path";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { PersistentApprovalStore } from "./PersistentApprovalStore.js";
import { checkShellCommand, checkFilePath, checkAgentSelfPath } from "../tools/AgentToolExclusions.js";
import { TOOL_PERMISSION_CATEGORY } from "../tools/AgentToolRegistry.js";
import { decidePermission } from "./PermissionEngine.js";
import { earlierYes } from "./EarlierYes.js";
import { withFolder } from "./ReplacedFiles.js";
import { outwardAddress } from "./Destinations.js";
import { otherConversation } from "./OtherConversation.js";
import { privateRead } from "./PrivateReads.js";
import { checkCallPaths } from "./PathGate.js";
import { BUILT_IN_PROFILES } from "./PermissionProfiles.js";

// Service methods the agent is strictly prohibited from calling even with human approval
const OS_CFG_RPC_BLOCKLIST = new Set([
  "AIAgentService.saveAgentSettings",
  "AIAgentService.saveProviderKey",
  "UserAccountService.upsertApiKeyAccount",
  "OSElevationService.grantElevation",
  "OSElevationService.requestElevation",
]);

// What the command-line runtimes call their tools, as the built-in tool that does the same, so one set of rules reads both.
const pathOf = ({ file_path, notebook_path, path: given, ...rest }) => ({ ...rest, path: file_path ?? notebook_path ?? given });
const inFolder = (args) => ({ ...args, path: args.path ?? "." });
const RUNTIME_TOOLS = new Map([
  ["Bash", ["run_shell_command"]], ["Read", ["read_file", pathOf]], ["Write", ["write_file", pathOf]], ["Edit", ["edit_file", pathOf]],
  ["MultiEdit", ["edit_file", pathOf]], ["NotebookEdit", ["edit_file", pathOf]], ["LS", ["list_directory", inFolder]],
  ["Glob", ["search_files", inFolder]], ["Grep", ["search_files", inFolder]], ["WebFetch", ["web_fetch"]], ["WebSearch", ["web_search"]],
]);
/** What a call of these tools must say; without it nobody can tell what it does. */
const NAMES_ITS_TARGET = { run_shell_command: "command", read_file: "path", write_file: "path", edit_file: "path", delete_file: "path", os_rpc_call: "method" };
const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file", "delete_file", "list_directory", "search_files"]);
const UNKNOWN_CONVERSATION = "The permissions of this conversation could not be determined, so nothing is allowed in it.";

export class AgentPermissionService extends BaseClass {
  constructor(appServer = null, options = {}) {
    super(appServer);
    this.approvalStore = options.approvalStore || new PersistentApprovalStore(options.approvalsPath, appServer);
    this.policyOf = options.policyOf; // a conversation's policy, the one the built-in Assistant goes by (AIAgentService.resolvePermissionPolicy)
    this.homeOf = options.homeOf; // the person's home folder: protected places are always looked for from there
    this.declarationOf = options.declarationOf; // what an RPC declares about its inputs (AgentToolRegistry.declarationOf)
    this.trailOf = options.trailOf; // the conversation's record of web addresses (AgentToolLoop.openTrail)
    this.readsOf = options.readsOf || options.trailOf; // the same for private reads; a workflow's run has its approval instead (AgentToolLoop.readsOf)
    this.changeOf = options.changeOf; // what a file tool would change that is already there (AgentToolLoop._fileChange)
    this.foldersOf = options.foldersOf; // where a yes to changing files is kept for the task (PlanApprovals, the same as the built-in Assistant's)
    this.riskOf = options.riskOf; // the class of the operation a call really runs (AgentToolLoop._riskClass)
    this.titleOf = options.titleOf; // a conversation's title, for a question that names it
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
   * @param {boolean} [params.replaces] - judge a file change as one of a file that is already there
   * @param {string|null} [params.cwd] - the folder the caller works in: relative names are read from it, "~" and protected places never
   * @returns {Promise<{ decision: "auto" | "approval" | "deny", reason?: string, fatal?: boolean, requiresUserPrompt?: boolean, category?: string }>}
   */
  async evaluatePermissionRequest({ threadId, toolName, action, resource, args = {}, cwd = null, replaces = false }) {
    let homeDir;
    let policy;
    let folder;
    let realHome;
    try {
      homeDir = await this.homeOf?.();
      policy = threadId && homeDir ? await this.policyOf?.(threadId) : null;
      realHome = await realpath(homeDir).catch(() => homeDir);
      folder = cwd ? await realpath(cwd) : realHome;
    } catch (error) {
      this.log?.warn?.("AgentPermissionService: a conversation's permissions could not be read", { threadId, error: error?.message });
      policy = null;
    }
    if (!policy?.profile) return { decision: "deny", reason: UNKNOWN_CONVERSATION, fatal: true };
    const result = await this._evaluate({ threadId, action, replaces, call: this._asToolCall({ toolName, action, resource, args }), homeDir,
      // The folder the person chose for the conversation is theirs to work in, unless the home itself is in it.
      folder, extraRoots: path.relative(folder, realHome).startsWith("..") ? [folder] : [],
      // CLI runtimes have no reviewer hook; auto mode asks there.
      policy: { ...policy, mode: policy.mode === "locked" ? "locked" : "assisted" } });
    // Nobody is asked in Locked, wherever the question comes from.
    if (policy.mode === "locked" && result.decision === "approval") return { decision: "deny", reason: "This conversation is locked, and this would need your yes.", fatal: false, category: result.category };
    return result;
  }

  /**
   * Whether a program that changes files, also those already there, and runs commands without asking us may work in this folder for this conversation:
   * both are free there, and the profile has no ask or deny rule of the person's own, which such a program would not hold to.
   */
  async mayWorkAlone({ threadId, cwd }) {
    const free = async (toolName, args, replaces = false) => (await this.evaluatePermissionRequest({ threadId, toolName, args, cwd, replaces })).decision === "auto";
    if (!(await free("write_file", { path: "new-file" }, true)) || !(await free("run_shell_command", { command: "any-program" }))) return false;
    const { profile, mode } = await this.policyOf(threadId);
    if (mode === "locked") return false;
    const known = new Set(BUILT_IN_PROFILES.flatMap((own) => own.rules || []).map((rule) => `${rule.kind} ${rule.action} ${rule.pattern}`));
    return (profile.rules || []).every((rule) => rule.action === "allow" || known.has(`${rule.kind} ${rule.action} ${rule.pattern}`));
  }

  async _evaluate({ threadId, action, replaces, call, homeDir, folder, extraRoots, policy }) {
    const { toolName } = call;
    // Names are read from the working folder; "~" stays the person's home.
    const args = { ...call.args };
    if (FILE_TOOLS.has(toolName) && typeof args.path === "string") args.path = path.resolve(folder, args.path.replace(/^~(?=\/|$)/u, homeDir));
    if (toolName === "run_shell_command") args.cwd = folder;

    // 1. Hard Safety Exclusions (Disk wipes, shadow file access, block devices)
    if (toolName === "run_shell_command") {
      const command = Array.isArray(args.command) ? args.command.join(" ") : String(args.command || "");
      const shellCheck = checkShellCommand(command);
      if (shellCheck.excluded) {
        return { decision: "deny", reason: shellCheck.reason || "Safety check failed: shell command is prohibited.", fatal: true };
      }
    }

    if (["write_file", "delete_file", "edit_file"].includes(toolName)) {
      const targetPath = String(args.path || "");
      const selfCheck = checkAgentSelfPath(targetPath, homeDir);
      if (selfCheck.excluded) return { decision: "deny", reason: selfCheck.reason, fatal: true };
      const pathCheck = checkFilePath(targetPath);
      if (pathCheck.excluded) {
        return { decision: "deny", reason: pathCheck.reason || "Safety check failed: target path is prohibited.", fatal: true };
      }
    }

    // 2. OS RPC Self-Elevation Blocklist
    if (toolName === "os_rpc_call") {
      const method = String(args.method || "");
      if (OS_CFG_RPC_BLOCKLIST.has(method)) {
        return { decision: "deny", reason: `Refused: Calling ${method} via agent is prohibited to prevent self-elevation.`, fatal: true };
      }
    }

    const category = TOOL_PERMISSION_CATEGORY[toolName] || this._actionToCategory(action);
    // A list where the tool takes text (an argv for a command line) is not what the rules read: the person decides.
    if (["command", "path", "method"].some((name) => args?.[name] !== undefined && args[name] !== null && typeof args[name] !== "string")
      || (NAMES_ITS_TARGET[toolName] && !args[NAMES_ITS_TARGET[toolName]])) {
      return { decision: "approval", requiresUserPrompt: true, category: category || "unknown" };
    }

    // 3. Persistent Approval Store (Wildcard & Exact rules)
    // The same engine as the built-in Assistant, on the conversation's own policy. A tool we don't know has no category: it asks.
    const categoryOf = { ...TOOL_PERMISSION_CATEGORY, ...(category ? { [toolName]: category } : {}) };
    // The same path gate as the built-in Assistant (PathGate.js). A CLI runtime's own file tools open the file themselves.
    const operationRisk = await checkCallPaths(toolName, args, { homeDir, extraRoots, declarationOf: this.declarationOf });
    const address = await outwardAddress(toolName, args, { trail: this.trailOf?.(threadId) || null, declarationOf: this.declarationOf });
    const personal = await privateRead(toolName, args, { threadId, trail: this.readsOf?.(threadId) || null, declarationOf: this.declarationOf });
    const conversation = await otherConversation(toolName, args, { threadId, titleOf: this.titleOf });
    if (operationRisk?.refused) return { decision: "deny", reason: operationRisk.refused, fatal: true };
    // A stricter class than a change on this computer counts here too; a read or a local change stays with the category.
    const own = await this.riskOf?.(toolName, args, { homeDir, threadId });
    const strict = own && (own.runsCode || own.usesCamera || own.sensitive || ["outward", "destructive", "privileged"].includes(own.risk)) ? own : null;
    // Changing a file that is already there asks here as in the built-in Assistant (ReplacedFiles.js); one yes covers the task and the folder.
    const change = replaces ? { risk: "destructive", replaces } : operationRisk?.files && await this.changeOf?.(toolName, args, { homeDir, threadId }, operationRisk);
    const result = decidePermission({
      operationRisk: (operationRisk || change?.replaces || address || strict || personal || conversation) && { risk: null, ...strict, ...operationRisk, ...(change?.replaces ? change : {}), ...(strict?.sensitive ? { sensitive: true } : {}), ...(address ? { risk: ["destructive", "privileged"].includes(strict?.risk) ? strict.risk : "outward", address } : {}), ...(personal ? { privateRead: personal } : {}), ...(conversation ? { conversation } : {}) }, toolName, args, scope: { homeDir, extraRoots }, policy,
      approvalStore: this.approvalStore, categoryOf,
    });
    this.log?.info?.("AgentPermissionService: permission decision", { threadId, toolName, decision: result.decision, source: result.source, rule: result.rule || null });
    if (result.decision === "allow") return { decision: "auto", reason: result.rule ? `Allowed by profile rule "${result.rule.pattern}"` : result.source === "saved-rule" ? "Allowed by persistent approval rule" : undefined, category: result.category, rule: result.rule };
    if (result.decision === "deny") return { decision: "deny", reason: result.reason || "Denied by this thread's permission profile", fatal: false, rule: result.rule };
    const agreed = () => Boolean(change?.change) && Boolean(this.foldersOf?.()?.coversFolder(threadId, change.change.file, change.change.yes));
    if (earlierYes({ toolName, args, permission: result, folder: agreed, homeDir })) return { decision: "auto", reason: "Allowed by your yes for this folder in this task", category: result.category };
    // Voice mode asks like any other turn; the approval router shows the request
    // on screen (thread card and notification), never by voice.
    return { decision: "approval", requiresUserPrompt: true, category: result.category || categoryOf[toolName] || "unknown", rule: result.rule,
      ...(["risk", "category"].includes(result.source) && change?.change?.yes ? { covers: change.change.yes } : {}), ...(result.reason ? { reason: result.reason } : {}) };
  }

  /** Maps an action-style request from a CLI runtime onto the built-in tool it resembles. */
  _asToolCall({ toolName, action, resource, args = {} }) {
    if (toolName) {
      const [own, read = (given) => given] = RUNTIME_TOOLS.get(toolName) || [toolName];
      return { toolName: own, args: read(args && typeof args === "object" ? args : {}) };
    }
    if (action?.startsWith("shell")) return { toolName: "run_shell_command", args: { ...args, command: args.command ?? resource } };
    if (action?.startsWith("file.read")) return { toolName: "read_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("file.delete")) return { toolName: "delete_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("file.")) return { toolName: "write_file", args: { ...args, path: args.path ?? resource } };
    if (action?.startsWith("os.rpc")) return { toolName: "os_rpc_call", args: { ...args, method: args.method ?? resource } };
    return { toolName: action || "unknown", args };
  }

  _actionToCategory(action) {
    if (!action) return null;
    if (action.startsWith("shell")) return "shell";
    if (action.startsWith("file.write") || action.startsWith("file.edit")) return "fileWrite";
    if (action.startsWith("file.delete")) return "fileDelete";
    if (action.startsWith("os.rpc")) return "osCfg";
    if (action.startsWith("phone")) return "phoneCall";
    if (action.startsWith("trigger")) return "triggers";
    return null;
  }

  /**
   * Registers a pending human approval and emits Socket.io notification.
   */
  createPendingApproval({ threadId, toolName, args = {}, description = "", formattedInput = "", callId = null, resumeCallback, scope = {}, covers = null, outside = null }) {
    description = withFolder(description, covers); // the card says what the yes covers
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
      covers,
      // A question no conversation waits for (askOnce): { risk, sensitive, expiresAt }.
      ...(outside ? { outside } : {}),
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
        onceOnly: true,
        ...(covers ? { folderYes: true } : {})
      });
    }

    return pending;
  }

  /**
   * Asks a person about one call of a run that no conversation shows, on every channel, and waits: "yes", "no", or
   * "unanswered" when the time is over or the run was stopped.
   */
  askOnce({ threadId, toolName, args, description, formattedInput, risk = null, permission = null, expiresAt, signal = null }) {
    if (signal?.aborted) return Promise.resolve("unanswered");
    return new Promise((resolve) => {
      let stop = null;
      const pending = this.createPendingApproval({ threadId, toolName, args, description, formattedInput, outside: { risk, permission, expiresAt },
        resumeCallback: (approved, { expired = false } = {}) => { signal?.removeEventListener("abort", stop); resolve(approved ? "yes" : expired || signal?.aborted ? "unanswered" : "no"); return { approved }; } });
      stop = () => this.withdrawApprovals(threadId, pending.id);
      signal?.addEventListener("abort", stop, { once: true });
    });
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
   * The turn that asked is over: its open questions (or the one named) are answered no and their cards go. A yes that
   * comes later finds nothing, so it can't cover the next task.
   */
  withdrawApprovals(threadId, approvalId = null) {
    for (const pending of [...this.pendingApprovals.values()]) {
      if (pending.threadId !== threadId || (approvalId && pending.id !== approvalId)) continue;
      this.pendingApprovals.delete(pending.id);
      pending.resumeCallback?.(false);
      Promise.resolve(this.onWithdrawn?.(pending)).catch((error) => this.log?.warn?.("AgentPermissionService: withdrawing an approval failed", { approvalId: pending.id, error: error?.message }));
    }
  }

  /**
   * Resolves an outstanding approval decision.
   * Called by AiAgentRpc.resumeToolApproval or AIAgentService.resumeToolApproval.
   */
  async resolveApprovalDecision(approvalId, approved, { expired = false } = {}) {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      throw new Error("This approval request is no longer pending (it may have already been resolved, or the server restarted).");
    }
    this.pendingApprovals.delete(approvalId);

    // A yes to Claude Code or Codex holds for this one time, or for the folder its card named until the task is done:
    // a saved rule would cover everything the tool does.
    if (approved && pending.covers) this.foldersOf?.()?.grantFolder(pending.threadId, pending.covers);
    if (typeof pending.resumeCallback === "function") {
      return await pending.resumeCallback(Boolean(approved), { expired });
    }

    return { approved: Boolean(approved) };
  }
}
