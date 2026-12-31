// subsystems/web-runtime/apps/system-ui-server/src/server/ai/runtimes/CliRuntimeManager.js
// Central lifecycle coordinator for managed CLI runtimes (Claude Code, OpenAI Codex).

import { accountProviderRegistry } from "../../accounts/AccountProviderRegistry.js";
import { BaseService } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { ClaudeCodeAdapter } from "./ClaudeCodeAdapter.js";
import { CodexCliAdapter } from "./CodexCliAdapter.js";

function catalogId(providerId) {
  const id = accountProviderRegistry.getProviderClass(providerId)?.catalogAppId;
  if (!id) throw new Error("Unknown CLI provider " + providerId);
  return id;
}

export class CliRuntimeManager extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.adapters = new Map(); // accountId -> adapter instance
    this.permissionService = null;
    this.appCenter = null;
    this.accountService = null;
    this.backendManager = null;
  }

  async initialize() {
    this.permissionService = this.config?.permissionService || null;
    this.backendManager = this.config?.backendManager || null;
    if (!this.backendManager) {
      try {
        const inferenceService = await this.appServer.getService("AIInferenceService");
        this.backendManager = inferenceService?.backendManager || null;
      } catch {
        try {
          this.backendManager = await this.appServer.getService("AIBackendManager");
        } catch {}
      }
    }
    this.appCenter = await this.appServer.getService("AppCenterService");
    this.accountService = await this.appServer.getService("UserAccountService");

    await this.syncActiveAccounts();
    this._subscribeEvents();
  }

  _subscribeEvents() {
    this.appServer?.getEventManager?.()?.local?.on?.("online-accounts-changed", async () => {
      await this.syncActiveAccounts();
    });
  }

  async removeProfile(providerId, accountId) {
    const adapter = this.adapters.get(accountId);
    if (adapter) {
      adapter.killAll();
      this.adapters.delete(accountId);
    }

    if (this.backendManager) {
      this.backendManager.unregisterLocalBackend(`cli:${providerId}:${accountId}`);
    }

    if (!this.appCenter) throw new Error("CLI Box provider unavailable");
    await this.appCenter.providers.get("cli").removeCliProfile(catalogId(providerId), accountId);
  }

  /**
   * Ensures the required CLI runtime package is installed via AppCenterService.
   */
  async ensureRuntimeInstalled(providerId) {
    const catalogAppId = catalogId(providerId);

    // Check if executable is already resolved
    let executable = await this.appCenter?.providers.get("cli").resolveCliInstallation?.(catalogAppId);
    if (executable) return executable;

    this.log.info(`Runtime binary for ${providerId} missing, invoking AppCenterService install...`);
    const taskResult = await this.appCenter.install("cli", catalogAppId);
    
    // If task was queued, wait for completion
    if (taskResult?.taskId) {
      const taskRunner = await this.appServer.getService("TaskRunnerService");
      await new Promise((resolve, reject) => {
        const checkInterval = setInterval(() => {
          const task = taskRunner.getTask(taskResult.taskId);
          if (task?.status === "completed") {
            clearInterval(checkInterval);
            resolve();
          } else if (!task || ["cancelled", "failed"].includes(task.status)) {
            clearInterval(checkInterval);
            reject(new Error(task?.error || `Failed to install ${catalogAppId}`));
          }
        }, 500);
      });
    }

    executable = await this.appCenter?.providers.get("cli").resolveCliInstallation?.(catalogAppId);
    if (!executable) {
      throw new Error(`Installation of ${catalogAppId} completed but executable could not be resolved.`);
    }

    return executable;
  }

  /**
   * Instantiates an adapter for a specific account.
   */
  async getOrCreateAdapter(providerId, accountId) {
    let adapter = this.adapters.get(accountId);
    if (!accountId) throw new Error("CLI account required");
    if (adapter && adapter.providerId !== providerId) throw new Error("CLI account provider mismatch");
    if (adapter) return adapter;

    const appId = catalogId(providerId);

    const adapterOptions = {
      accountId,
      providerId,
      boxArguments: cwd => {
        if (!this.appCenter) throw new Error("CLI Box provider unavailable");
        return this.appCenter.providers.get("cli").cliArguments(appId, false, accountId, undefined, cwd);
      },
      permissionService: this.permissionService
    };

    if (providerId === "claude-code") {
      adapter = new ClaudeCodeAdapter(this.appServer, adapterOptions);
    } else if (providerId === "codex-cli") {
      adapter = new CodexCliAdapter(this.appServer, adapterOptions);
    } else {
      throw new Error(`Unsupported CLI provider ${providerId}.`);
    }

    this.adapters.set(accountId, adapter);
    return adapter;
  }

  getAdapter(accountId) {
    return this.adapters.get(accountId) || null;
  }

  /**
   * Synchronizes all active Online Accounts of authMode "cli_session" with AIBackendManager.
   */
  async syncActiveAccounts() {
    if (!this.accountService) return;

    const accounts = this.accountService.listAccounts({ authMode: "cli_session" }) || [];
    const activeAccountIds = new Set(accounts.map(a => a.id));
    // Not in the list is not removed: it can be a list that was not read whole, and stopping ends running work.
    const removed = (id) => this.accountService.accountState?.(id) === "removed";

    // Unregister removed accounts
    for (const [accId, adapter] of this.adapters.entries()) {
      if (!activeAccountIds.has(accId) && removed(accId)) {
        adapter.killAll();
        this.adapters.delete(accId);
        if (this.backendManager) {
          this.backendManager.unregisterLocalBackend(`cli:${adapter.providerId}:${accId}`);
        }
      }
    }

    // Register active accounts
    for (const acc of accounts) {
      if (acc.providerId === "antigravity-cli") {
        // Antigravity managed-runtime deferred
        continue;
      }

      try {
        const adapter = await this.getOrCreateAdapter(acc.providerId, acc.id);
        const authStatus = await adapter.verifyAuth();

        if (this.backendManager) {
          const backendId = `cli:${acc.providerId}:${acc.id}`;
          if (authStatus.authenticated) {
            this.backendManager.registerLocalBackend({
              id: backendId,
              name: acc.label || `${acc.providerName} (${acc.id})`,
              providerId: acc.providerId,
              accountId: acc.id,
              capabilities: ["coding-agent"],
              models: [acc.providerId === "claude-code" ? "claude-sonnet-5-5" : "o3-mini"],
              health: "healthy",
              handler: adapter
            });
          } else {
            this.backendManager.unregisterLocalBackend(backendId);
          }
        }
      } catch (err) {
        this.log.warn(`Failed to synchronize CLI account ${acc.id}: ${err.message}`);
      }
    }
  }
}
