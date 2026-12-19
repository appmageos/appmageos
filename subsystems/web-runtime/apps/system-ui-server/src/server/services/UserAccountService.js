import { BaseService, Scope, normalizeScope, writeJsonAtomic, readJsonSafe, withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import https from "https";
import http from "http";
import { CONNECTIVITY_EVENT, isOffline } from "./PlatformCapabilityService.js";
import { isExplicitRejection } from "../accounts/accountFailure.js";
import { networkProblem, sessionConnectivity } from "../helpers/network-problem.js";

const NETWORK_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);

/** True when a request failed before the provider answered (no route, DNS, timeout, reset). */
export function isNetworkFailure(error) {
  if (!error) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  const codes = [error.code, error.cause?.code, error.errno].filter(Boolean);
  if (codes.some(code => NETWORK_ERROR_CODES.has(code))) return true;
  return error instanceof TypeError && /fetch failed|network/i.test(String(error.message || ""));
}

export default class UserAccountService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this._accounts = new Map();
    this._serviceDefaults = {}; // Scoped defaults by service: { [service]: accountId }
    this._credentialsStore = new Map(); // In-memory secret cache / Keyring shadow
    this._pendingOAuthSessions = new Map();
    this._oauthFlowResults = new Map();
    this._pendingCliOnboardings = new Map();
    this._networkState = "available"; // "available" | "degraded" | "blocked" | "unavailable"
    this._refreshTimer = null;
    this.identity = null;
    this.configService = null;
    this.keyringService = null;
  }

  async initialize() {
    await this.onServerStart();
  }

  async destroy() {
    await this.onServerStop();
  }

  async onServerStart() {
    this.identity = await this.appServer?.getService?.("OSIdentityService");
    this.configService = await this.appServer?.getService?.("OSConfigurationService");
    this.keyringService = await this.appServer?.getService?.("KeyringService");
    await this._ensureConfigDir();
    await this._loadAccounts();
    this._subscribePlatformCapabilities();
    this._startAutoRefreshLoop();
  }

  async onServerStop() {
    this._unsubscribePlatformCapabilities();
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  _getAuthenticatedUser() {
    if (!this.identity) return null;
    try {
      const user = this.identity.getCurrentUser({ allowFallback: false });
      if (user) return user;
    } catch {}

    // When running inside a dedicated per-user session worker (UID >= 1000)
    // where contextManager may not have an active RPC in flight (e.g. on service boot or background sync),
    // resolve the session worker's own Unix identity directly:
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (uid >= 1000 && this.identity.resolveUserByUid) {
        try {
          return this.identity.resolveUserByUid(uid);
        } catch {}
      }
    }
    return null;
  }

  _getAccountsFilePath(targetUser = null) {
    if (this.accountsPath) return this.accountsPath;
    const user = targetUser || this._getAuthenticatedUser();
    let baseDir = process.env.XDG_CONFIG_HOME;
    if (!baseDir && user?.home) {
      baseDir = path.join(user.home, ".config");
    }
    if (!baseDir) {
      baseDir = path.join(os.homedir(), ".config");
    }
    return path.join(baseDir, "desktop-config", "online_accounts.json");
  }

  async _ensureConfigDir() {
    try {
      const user = this._getAuthenticatedUser();
      const p = this._getAccountsFilePath(user);
      if (!p) return;
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        if (user && this.identity?.chownToUser) {
          try { this.identity.chownToUser(dir, user); } catch {}
        }
      }
    } catch (err) {
      this.log?.warn?.(`_ensureConfigDir notice: ${err.message}`);
    }
  }

  async _getIdentity() {
    if (this.identity) return this.identity;
    return await this.appServer?.getService?.("OSIdentityService");
  }

  _getCurrentOwnerId() {
    const user = this._getAuthenticatedUser();
    if (user?.ownerId) return user.ownerId;
    if (user?.username) return `user:${user.username}`;
    if (this.appServer?.isTestEnvironment || process.env.NODE_ENV === "test" || process.env.APPMAGE_TEST_ENV) {
      return "user:testuser";
    }
    throw new Error("Authenticated OS user context is required.");
  }

  _isVisibleToCurrentCaller(acc) {
    if (!acc) return false;
    let currentOwnerId = null;
    let currentUid = null;
    try {
      currentOwnerId = this._getCurrentOwnerId();
      currentUid = this._getCurrentOwnerUid();
    } catch {
      return false;
    }

    if (acc.scope === Scope.USER) {
      if (acc.ownerId && currentOwnerId && acc.ownerId === currentOwnerId) return true;
      if (acc.assignedUid !== undefined && currentUid !== undefined && acc.assignedUid === currentUid) return true;
      return false;
    }

    if (acc.scope === Scope.DEVICE) {
      if (acc.assignmentMode === "all-users" || !acc.assignmentMode) return true;
      if (acc.assignmentMode === "selected" && Array.isArray(acc.assignedUids)) {
        return currentUid !== undefined && acc.assignedUids.includes(currentUid);
      }
      return true;
    }

    return true;
  }

  _getCurrentOwnerUid() {
    const user = this._getAuthenticatedUser();
    if (typeof user?.uid === "number") return user.uid;
    if (this.appServer?.isTestEnvironment || process.env.NODE_ENV === "test" || process.env.APPMAGE_TEST_ENV) {
      return typeof process.getuid === "function" ? process.getuid() : 1000;
    }
    if (typeof process.getuid === "function") return process.getuid();
    throw new Error("Authenticated OS user context is required.");
  }

  async _loadAccounts() {
    const user = this._getAuthenticatedUser();
    if (!user) {
      if (process.env.NODE_ENV !== "test") {
        this.log?.warn?.("Session user context cannot be established; failing closed for user accounts load");
      }
      return;
    }

    let loadedCount = 0;

    // Single canonical metadata store via OSConfigurationService
    if (this.configService?.getSettings) {
      try {
        const settings = await this.configService.getSettings("online_accounts", user);
        const list = Array.isArray(settings) ? settings : (Array.isArray(settings?.accounts) ? settings.accounts : []);
        if (list.length > 0) {
          for (const item of list) {
            if (!this._accounts.has(item.id)) {
              this._accounts.set(item.id, this._normalizeLoadedAccount(item));
              loadedCount++;
            }
          }
        }
      } catch (err) {
        this.log?.warn?.(`OSConfigurationService load notice: ${err.message}`);
      }
    } else {
      const accountsFile = this._getAccountsFilePath(user);
      if (accountsFile && fs.existsSync(accountsFile)) {
        try {
          const content = await fs.promises.readFile(accountsFile, "utf8");
          const list = JSON.parse(content);
          if (Array.isArray(list)) {
            for (const item of list) {
              if (!this._accounts.has(item.id)) {
                this._accounts.set(item.id, this._normalizeLoadedAccount(item));
                loadedCount++;
              }
            }
          }
        } catch (err) {
          this.log?.warn?.(`File load notice: ${err.message}`);
        }
      }
    }

    // Restore credentials into memory cache from Keyring
    for (const [accId] of this._accounts) {
      try {
        const creds = await this.getCredentials(accId);
        if (creds) {
          this._credentialsStore.set(accId, creds);
        }
      } catch {}
    }

    if (loadedCount > 0) {
      this.log?.info?.(`Restored ${loadedCount} account(s) on server boot.`);
    }
  }

  _normalizeLoadedAccount(item) {
    const provider = accountProviderRegistry.getProvider(item.providerId);
    const scope = normalizeScope(item.scope, Scope.USER);
    const ownerId = item.ownerId || this._getCurrentOwnerId();

    return {
      id: item.id,
      schemaVersion: 2,
      providerId: item.providerId,
      scope,
      ownerId,
      authMode: item.authMode || provider?.authMode || provider?.authType || "credentials",
      label: item.label || item.displayName || item.username || provider?.name || item.providerId,
      username: item.username || "",
      displayName: item.displayName || item.username || "User",
      avatarUrl: item.avatarUrl || null,
      health: item.health || (this._networkState === "available" ? "connected" : "offline"),
      statusMessage: item.statusMessage || null,
      lastSyncTime: item.lastSyncTime || new Date().toISOString(),
      services: item.services || {},
      agentAccess: item.agentAccess || {
        enabled: true,
        services: provider ? provider.supportedServices : []
      },
      capabilities: provider ? provider.capabilities : (item.capabilities || []),
      config: item.config || {},
      isDefault: Boolean(item.isDefault),
      createdAt: item.createdAt || new Date().toISOString(),
      updatedAt: item.updatedAt || new Date().toISOString(),
      keyringRef: item.keyringRef || `keyring_secret_${item.id}`
    };
  }

  _sanitizeDescriptor(acc) {
    const provider = accountProviderRegistry.getProvider(acc.providerId);
    // Explicitly strip any secret material or internal keyring payloads
    const { credentials, secret, apiKey, token, password, clientSecret, ...safeData } = acc;

    // Filter config to guarantee only non-secret metadata
    const safeConfig = {};
    if (acc.config && typeof acc.config === "object") {
      const forbiddenKeys = new Set(["apiKey", "key", "secret", "password", "token", "accessToken", "refreshToken", "clientSecret", "secretAccessKey", "applicationKey"]);
      for (const [k, v] of Object.entries(acc.config)) {
        if (!forbiddenKeys.has(k)) {
          safeConfig[k] = v;
        }
      }
    }

    const accId = safeData.accountId || safeData.id;
    return {
      ...safeData,
      id: accId,
      accountId: accId,
      schemaVersion: 2,
      scope: normalizeScope(safeData.scope, Scope.USER),
      ownerId: safeData.ownerId || this._getCurrentOwnerId(),
      ownerUid: this._getCurrentOwnerUid(), // runtime-derived execution UID
      authMode: safeData.authMode || provider?.authMode || "credentials",
      capabilities: provider ? provider.capabilities : (safeData.capabilities || []),
      providerName: provider?.name || acc.providerId,
      providerIcon: provider?.icon || "bi bi-person-badge",
      providerCategory: provider?.category || "standard_protocols",
      config: safeConfig,
      networkState: this._networkState
    };
  }

  async _saveAccounts(targetUser = null) {
    const user = targetUser || this._getAuthenticatedUser();
    if (!user && !(this.appServer?.isTestEnvironment || process.env.NODE_ENV === "test" || process.env.APPMAGE_TEST_ENV)) {
      this.log?.error?.("Session user context cannot be established; failing closed for user accounts save");
      throw new Error("Authenticated OS user context is required to persist online accounts.");
    }

    const list = Array.from(this._accounts.values()).map(acc => {
      const sanitized = this._sanitizeDescriptor(acc);
      // Omit dynamic runtime fields from disk serialization
      const { providerName, providerIcon, providerCategory, networkState, ownerUid, ...persistData } = sanitized;
      return persistData;
    });

    // Single canonical metadata store via OSConfigurationService
    if (this.configService?.saveSettings) {
      await this.configService.saveSettings("online_accounts", { accounts: list }, user);
    } else {
      const p = this._getAccountsFilePath(user);
      if (p) {
        await fs.promises.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(p, list, { mode: 0o600 });
      }
    }

    this.appServer?.io?.emit?.("user-accounts-changed", this.listAccounts());
    this.appServer?.getEventManager?.()?.fireLocal?.("online-accounts-changed", { action: "updated" });
  }

  // The one connectivity signal. The old subscription read getState() without awaiting
  // it, looked for a `state.online` field the platform state never had, and waited for an "on"
  // method the service does not have, so accounts never saw the network change.
  _subscribePlatformCapabilities() {
    const local = this.appServer?.getEventManager?.()?.local;
    if (local?.on && !this._onConnectivity) {
      this._onConnectivity = connectivity => { this._handleConnectivity(connectivity).catch(() => {}); };
      local.on(CONNECTIVITY_EVENT, this._onConnectivity);
    }
    Promise.resolve(this.appServer?.getService?.("PlatformCapabilityService"))
      .then(platform => platform?.getConnectivity?.())
      .then(connectivity => connectivity && this._handleConnectivity(connectivity))
      .catch(() => {});
  }

  _unsubscribePlatformCapabilities() {
    if (!this._onConnectivity) return;
    this.appServer?.getEventManager?.()?.local?.off?.(CONNECTIVITY_EVENT, this._onConnectivity);
    this._onConnectivity = null;
  }

  async _handleConnectivity(connectivity) {
    if (!connectivity) return;
    // "unknown" and "degraded" are not offline; only no internet or a network sign-in page are.
    const isOnline = !isOffline(connectivity);
    const prevOnline = this._networkState === "available";
    this._networkState = isOnline ? "available" : connectivity.state;

    let changed = false;
    for (const acc of this._accounts.values()) {
      if (acc.paused) continue;
      if (!isOnline && acc.health !== "offline" && acc.health !== "action_required") {
        acc.health = "offline";
        acc.statusMessage = "Network offline";
        changed = true;
      } else if (isOnline && acc.health === "offline") {
        acc.health = "connected";
        acc.statusMessage = null;
        changed = true;
      }
    }

    if (changed) {
      await this._saveAccounts();
      this.appServer?.io?.emit("online-accounts-changed", { action: isOnline ? "network_online" : "network_offline" });
    }
    if (isOnline && !prevOnline) this.reconcileTokenExpiries().catch(() => {});
  }

  _startAutoRefreshLoop() {
    this._refreshTimer = setInterval(() => {
      if (this._networkState === "available") {
        this.reconcileTokenExpiries().catch(() => {});
      }
    }, 10 * 60 * 1000);
    this._refreshTimer?.unref?.();
  }

  async reconcileTokenExpiries() {
    for (const account of this._accounts.values()) {
      const provider = accountProviderRegistry.getProvider(account.providerId);
      if (provider && (provider.authMode === "oauth2" || provider.authType === "oauth2")) {
        const creds = await this.getCredentials(account.id);
        if (creds?.expiresAt && creds.expiresAt - Date.now() < 300_000) {
          try {
            const renewed = await provider.refreshToken(account, creds);
            await this.storeCredentials(account.id, renewed);
            // The provider accepted the account again: a sign-in problem it had is over.
            if (account.health === "action_required") await this._markAccountHealthy(account);
          } catch (err) {
            // A network failure is not an account failure (spec §2 rule 6): only the provider
            // explicitly rejecting the credentials (invalid_grant, 401/403) marks the account as
            // needing sign-in again. No answer, a server error or a sign-in page keep it as it is.
            if (!isExplicitRejection(err)) {
              this.log.warn(`Token refresh for ${account.id} got no answer from the provider; kept as is: ${err?.message || err}`);
              continue;
            }
            account.health = "action_required";
            account.statusMessage = "OAuth token refresh required";
            await this._saveAccounts();
            this.appServer?.io?.emit("online-accounts-changed", { action: "updated", accountId: account.id });
          }
        }
      }
    }
  }

  async storeCredentials(accountId, credentials) {
    if (!credentials) return;
    const acc = this._accounts.get(accountId);
    if (acc?.authMode === "cli_session") {
      return;
    }

    this._credentialsStore.set(accountId, credentials);
    try {
      const keyring = this.keyringService || await this.appServer?.getService?.("KeyringService");
      if (keyring) {
        if (typeof keyring.initKeyrings === "function") await keyring.initKeyrings();
        const defaultDb = path.join(keyring.keyringDir, "default.db");
        await keyring.saveSecret({
          path: defaultDb,
          item: {
            id: `account_${accountId}`,
            label: `Account ${accountId} Credentials`,
            secret: JSON.stringify(credentials),
            attributes: { accountId, type: "online_account" }
          }
        });
      }
    } catch (err) {
      this.log?.warn?.(`KeyringService saveSecret notice: ${err.message}`);
    }
  }

  async getCredentials(accountId) {
    const acc = this._accounts.get(accountId);
    if (acc?.authMode === "cli_session") {
      return null;
    }

    if (this._credentialsStore.has(accountId)) {
      return this._credentialsStore.get(accountId);
    }

    // KeyringService query
    try {
      const keyring = this.keyringService || await this.appServer?.getService?.("KeyringService");
      if (keyring) {
        if (typeof keyring.initKeyrings === "function") await keyring.initKeyrings();
        const defaultDb = path.join(keyring.keyringDir, "default.db");
        const res = await keyring.getSecrets({ path: defaultDb });
        if (res?.success && Array.isArray(res.items)) {
          const item = res.items.find(i => i.id === `account_${accountId}`);
          if (item?.secret) {
            const creds = JSON.parse(item.secret);
            this._credentialsStore.set(accountId, creds);
            return creds;
          }
        }
      }
    } catch (err) {
      this.log?.warn?.(`KeyringService getSecrets notice: ${err.message}`);
    }

    return null;
  }

  /**
   * Internal Credential Broker Resolution.
   * STRICTLY INTERNAL - NOT EXPOSED OVER RPC.
   * Verifies access policy, agentAccess permissions, and returns raw credentials to trusted internal services.
   */
  async resolveCredentials(accountId, callerContext = {}) {
    const acc = this._accounts.get(accountId);
    if (!acc) {
      throw new Error(`Account not found: ${accountId}`);
    }

    if (callerContext.isAgentInvocation) {
      if (!acc.agentAccess || acc.agentAccess.enabled === false) {
        throw new Error(`Agent access is disabled for account ${accountId}`);
      }
      if (callerContext.service && Array.isArray(acc.agentAccess.services) && !acc.agentAccess.services.includes(callerContext.service)) {
        throw new Error(`Agent access to service '${callerContext.service}' is not authorized for account ${accountId}`);
      }
    }

    if (acc.authMode === "cli_session") {
      const provider = accountProviderRegistry.getProvider(acc.providerId);
      const ready = provider?.constructor.catalogAppId
        ? (await provider.verifyConnection(acc, null, this.appServer)).healthy : false;
      return { sessionType: "cli_managed", ready };
    }

    const creds = await this.getCredentials(accountId);
    if (!creds) {
      throw new Error(`No credentials available for account ${accountId}`);
    }
    return creds;
  }

  async removeCredentials(accountId) {
    this._credentialsStore.delete(accountId);
    try {
      const keyring = this.keyringService || await this.appServer?.getService?.("KeyringService");
      if (keyring) {
        const defaultDb = path.join(keyring.keyringDir, "default.db");
        await keyring.deleteSecret({ path: defaultDb, itemId: `account_${accountId}` });
      }
    } catch (err) {
      this.log?.warn?.(`KeyringService deleteSecret notice: ${err.message}`);
    }
  }

  listAccounts(filter = {}) {
    let list = Array.from(this._accounts.values())
      .filter(a => this._isVisibleToCurrentCaller(a))
      .map(a => this._sanitizeDescriptor(a));
    if (filter.providerId) {
      list = list.filter(a => a.providerId === filter.providerId);
    }
    if (filter.authMode) {
      list = list.filter(a => a.authMode === filter.authMode);
    }
    if (filter.scope) {
      list = list.filter(a => a.scope === filter.scope);
    }
    if (filter.service) {
      list = list.filter(a => a.services?.[filter.service]?.enabled);
    }
    if (filter.capability) {
      list = list.filter(a => a.capabilities?.includes(filter.capability));
    }
    if (filter.agentOnly) {
      list = list.filter(a => a.agentAccess?.enabled);
    }
    return list;
  }

  listDefaults() {
    return { ...(this._serviceDefaults || {}) };
  }

  async setDefault(service, accountId) {
    if (!service) throw new Error("Service name is required to set default");
    if (!accountId) throw new Error("Account ID is required to set default");
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);
    if (acc.services && acc.services[service] && acc.services[service].enabled === false) {
      throw new Error(`Service '${service}' is disabled on account ${accountId}`);
    }
    if (!this._serviceDefaults) this._serviceDefaults = {};
    this._serviceDefaults[service] = accountId;
    await this._saveAccounts();
    return { success: true, service, accountId };
  }

  async clearDefault(service) {
    if (!service) throw new Error("Service name is required to clear default");
    if (this._serviceDefaults && this._serviceDefaults[service]) {
      delete this._serviceDefaults[service];
      await this._saveAccounts();
    }
    return { success: true, service };
  }

  getAccount(accountId) {
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) return null;
    const sanitized = this._sanitizeDescriptor(acc);
    const provider = accountProviderRegistry.getProvider(acc.providerId);
    return {
      ...sanitized,
      authSpec: provider?.getAuthSpec() || null
    };
  }

  async addAccount(payload) {
    const providerId = payload.providerId || payload.provider;
    const { label, username, displayName, avatarUrl, credentials, services, config, agentAccess, isDefault } = payload;
    const provider = accountProviderRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Unsupported account provider: ${providerId}`);

    const scope = normalizeScope(payload.scope, Scope.USER);
    if (provider.constructor.catalogAppId && (scope !== Scope.USER ||
        (payload.ownerUid !== undefined && payload.ownerUid !== this._getCurrentOwnerUid()) ||
        (payload.ownerId !== undefined && payload.ownerId !== this._getCurrentOwnerId()))) {
      throw new Error("A Box account belongs to the current user");
    }
    if (scope === Scope.GROUP || scope === Scope.ORGANIZATION) {
      throw new Error(`Scope '${scope}' is currently not supported for direct local attachment.`);
    }

    if (scope === Scope.DEVICE) {
      const identity = await this._getIdentity();
      if (identity) {
        let isElevated = false;
        if (typeof payload.isElevated === "boolean") {
          isElevated = payload.isElevated;
        } else if (typeof identity.isElevated === "function") {
          isElevated = identity.isElevated();
        } else if (identity.getCurrentUser || identity.requireCurrentUser) {
          const u = identity.getCurrentUser ? identity.getCurrentUser({ allowFallback: true }) : identity.requireCurrentUser();
          isElevated = Boolean(u?.isElevated);
        }
        if (!isElevated) {
          const err = new Error("ELEVATION_REQUIRED: Creating device-scoped accounts requires elevation.");
          err.code = "ELEVATION_REQUIRED";
          throw err;
        }
      }
    }

    const accountId = payload.id || `acc_${providerId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    const authMode = provider.authMode || provider.authType || "credentials";
    if (authMode !== "cli_session") {
      await provider.validateCredentials(credentials);
    } else {
      // For managed CLI sessions, verify that the adapter is authenticated before committing the account
      const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
      if (!cliRuntime?.getOrCreateAdapter && provider.constructor.catalogAppId) throw new Error("CLI runtime unavailable");
      if (cliRuntime?.getOrCreateAdapter) {
        const adapter = await cliRuntime.getOrCreateAdapter(providerId, accountId);
        const authStatus = await adapter.verifyAuth();
        if (!authStatus.authenticated) {
          throw new Error(`Cannot add '${providerId}' account: CLI authentication is not completed. Please complete authentication through onboarding.`);
        }
      }
    }

    // Initialize default service flags based on provider support
    const initialServices = {};
    for (const s of (provider.supportedServices || [])) {
      initialServices[s] = {
        enabled: services?.[s]?.enabled ?? true,
        syncIntervalMinutes: services?.[s]?.syncIntervalMinutes ?? 15
      };
    }

    // Clean non-secret config
    const safeConfig = {};
    if (config && typeof config === "object") {
      const forbiddenKeys = new Set(["apiKey", "key", "secret", "password", "token", "accessToken", "refreshToken", "clientSecret", "secretAccessKey", "applicationKey"]);
      for (const [k, v] of Object.entries(config)) {
        if (!forbiddenKeys.has(k)) {
          safeConfig[k] = v;
        }
      }
    }

    let targetUser = null;
    if (payload.ownerUid !== undefined && this.identity?.resolveUserByUid) {
      try {
        targetUser = this.identity.resolveUserByUid(payload.ownerUid);
      } catch {}
    }
    let resolvedOwnerId = payload.ownerId || (targetUser ? targetUser.userId : this._getCurrentOwnerId());
    let resolvedOwnerUid = payload.ownerUid !== undefined ? payload.ownerUid : (targetUser ? targetUser.uid : this._getCurrentOwnerUid());
    // Fallback defaults for test environments where user context may be absent
    if (!resolvedOwnerId) resolvedOwnerId = 0;
    if (!resolvedOwnerUid) resolvedOwnerUid = 0;

    const newAccount = {
      id: accountId,
      accountId,
      schemaVersion: 2,
      providerId,
      scope,
      ownerId: resolvedOwnerId,
      assignedUid: payload.assignedUid !== undefined ? payload.assignedUid : resolvedOwnerUid,
      assignmentMode: payload.assignmentMode || (scope === Scope.DEVICE ? "all-users" : "self"),
      assignedUids: Array.isArray(payload.assignedUids) ? payload.assignedUids : (scope === Scope.DEVICE ? [] : [resolvedOwnerUid]),
      authMode,
      label: label?.trim() || displayName || username || provider.name,
      username: username || "",
      displayName: displayName || username || "User",
      avatarUrl: avatarUrl || null,
      health: this._networkState === "available" ? "connected" : "offline",
      statusMessage: null,
      lastSyncTime: new Date().toISOString(),
      services: initialServices,
      agentAccess: {
        enabled: agentAccess?.enabled ?? true,
        services: Array.isArray(agentAccess?.services) ? agentAccess.services : [...(provider.supportedServices || [])]
      },
      capabilities: [...(provider.capabilities || [])],
      config: safeConfig,
      isDefault: Boolean(isDefault),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      keyringRef: `keyring_secret_${accountId}`
    };

    if (credentials && authMode !== "cli_session") {
      await this.storeCredentials(accountId, credentials);
    }

    this._accounts.set(accountId, newAccount);
    await this._saveAccounts(targetUser);
    this.log?.info?.(`Added online account ${accountId} (provider=${providerId}, label="${newAccount.label}", scope=${newAccount.scope}, authMode=${authMode})`);

    const sanitizedResult = this.getAccount(accountId);
    this.appServer?.io?.emit("online-accounts-changed", { action: "added", account: sanitizedResult });
    this.appServer?.getEventManager?.()?.fireLocal?.("online-accounts-changed", { action: "added", account: sanitizedResult });

    return sanitizedResult;
  }

  /**
   * Create or refresh the caller's API-key account for a provider and make sure it is
   * active (unpaused, AI service enabled). Idempotent: running it again with the same
   * or a rotated key updates the one existing account instead of adding another.
   * Used by provisioning (`os-cfg accounts provision`) and by Settings → AI's key save,
   * so a key entered anywhere always shows up as a working Online Account.
   */
  async upsertApiKeyAccount({ providerId, apiKey, label, isDefault } = {}) {
    const provider = accountProviderRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Unsupported account provider: ${providerId}`);
    const authMode = provider.authMode || provider.authType || "credentials";
    if (authMode !== "api_key") throw new Error(`Provider '${providerId}' does not use an API key (authMode ${authMode}).`);
    const credentials = { apiKey: String(apiKey ?? "").trim() };
    await provider.validateCredentials(credentials);

    const ownerUid = this._getCurrentOwnerUid();
    const mine = [...this._accounts.values()].filter(acc => acc.providerId === providerId && acc.scope === Scope.USER
      && this._isVisibleToCurrentCaller(acc) && (acc.assignedUid === ownerUid || acc.ownerId === this._getCurrentOwnerId()));
    const existing = mine.find(acc => acc.config?.managedBy === "api-key") || mine[0];

    if (!existing) {
      const account = await this.addAccount({
        providerId, label, credentials, isDefault,
        config: { managedBy: "api-key" },
        services: { ai: { enabled: true } },
        agentAccess: { enabled: true },
      });
      return { action: "created", account };
    }

    await this.storeCredentials(existing.id, credentials);
    existing.paused = false;
    existing.health = this._networkState === "available" ? "connected" : "offline";
    existing.statusMessage = null;
    if (existing.services?.ai) existing.services.ai.enabled = true;
    else existing.services = { ...(existing.services || {}), ai: { enabled: true, syncIntervalMinutes: 15 } };
    if (label) existing.label = String(label).trim();
    if (isDefault !== undefined) existing.isDefault = Boolean(isDefault);
    existing.config = { ...(existing.config || {}), managedBy: "api-key" };
    existing.updatedAt = new Date().toISOString();
    await this._saveAccounts();
    const account = this.getAccount(existing.id);
    this.appServer?.io?.emit("online-accounts-changed", { action: "updated", account });
    this.appServer?.getEventManager?.()?.fireLocal?.("online-accounts-changed", { action: "updated", account });
    return { action: "updated", account };
  }

  async updateAccount(payload) {
    const { accountId, label, services, config, paused, scope, agentAccess, isDefault } = payload;
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);

    if (acc.scope === Scope.USER) {
      const currentOwnerId = this._getCurrentOwnerId();
      const currentUid = this._getCurrentOwnerUid();
      const isOwner = (acc.ownerId && acc.ownerId === currentOwnerId) || (acc.assignedUid !== undefined && acc.assignedUid === currentUid);
      if (!isOwner) {
        throw new Error(`Access denied: Account ${accountId} belongs to another user.`);
      }
    } else if (acc.scope === Scope.DEVICE) {
      const identity = await this._getIdentity();
      const isElevated = (typeof payload.isElevated === "boolean") ? payload.isElevated : (typeof identity?.isElevated === "function" ? identity.isElevated() : Boolean(identity?.requireCurrentUser?.({ allowFallback: true })?.isElevated));
      if (!isElevated) {
        const err = new Error("ELEVATION_REQUIRED: Modifying device-scoped accounts requires elevation.");
        err.code = "ELEVATION_REQUIRED";
        throw err;
      }
    }

    if (label !== undefined) acc.label = String(label).trim();
    if (scope !== undefined) {
      const normalized = normalizeScope(scope, Scope.USER);
      if (normalized === Scope.GROUP || normalized === Scope.ORGANIZATION) {
        throw new Error(`Scope '${normalized}' is not supported.`);
      }
      acc.scope = normalized;
    }
    if (isDefault !== undefined) acc.isDefault = Boolean(isDefault);
    if (paused !== undefined) {
      acc.paused = Boolean(paused);
      acc.health = acc.paused ? "paused" : "connected";
    }
    if (services) {
      for (const [key, val] of Object.entries(services)) {
        if (acc.services[key]) {
          acc.services[key] = { ...acc.services[key], ...val };
        }
      }
    }
    if (agentAccess) {
      acc.agentAccess = {
        enabled: agentAccess.enabled !== undefined ? Boolean(agentAccess.enabled) : (acc.agentAccess?.enabled ?? true),
        services: Array.isArray(agentAccess.services) ? agentAccess.services : (acc.agentAccess?.services || [])
      };
    }
    if (config && typeof config === "object") {
      const forbiddenKeys = new Set(["apiKey", "key", "secret", "password", "token", "accessToken", "refreshToken", "clientSecret", "secretAccessKey", "applicationKey"]);
      for (const [k, v] of Object.entries(config)) {
        if (!forbiddenKeys.has(k)) {
          acc.config[k] = v;
        }
      }
    }

    acc.updatedAt = new Date().toISOString();
    await this._saveAccounts();
    return this.getAccount(accountId);
  }

  async setAgentAccess(accountId, agentAccess) {
    return this.updateAccount({ accountId, agentAccess });
  }

  async pauseAccount(accountId) {
    return this.updateAccount({ accountId, paused: true });
  }

  async resumeAccount(accountId) {
    return this.updateAccount({ accountId, paused: false });
  }

  /**
   * Test the account now. status says which problem it is (spec §4): connected, action_required
   * (the provider rejected it), or offline / network-sign-in / portal-unreachable (the provider was
   * not reached; the account is left as it is, spec §2 rule 6).
   */
  async testConnection(accountId) {
    const acc = this._accounts.get(accountId);
    if (!acc) throw new Error(`Account not found: ${accountId}`);
    const connectivity = await sessionConnectivity(this.appServer);
    if (isOffline(connectivity) || this._networkState === "unavailable" || this._networkState === "blocked") {
      const status = connectivity?.state === "blocked" || this._networkState === "blocked" ? "network-sign-in" : "offline";
      return { healthy: false, status, message: status, services: {} };
    }

    const provider = accountProviderRegistry.getProvider(acc.providerId);
    if (!provider) throw new Error(`Provider not found: ${acc.providerId}`);

    const creds = await this.getCredentials(accountId);
    let result;
    try {
      result = await provider.verifyConnection(acc, creds, this.appServer);
    } catch (error) {
      if (isExplicitRejection(error)) {
        result = { healthy: false, status: "action_required", services: {} };
      } else {
        const status = networkProblem(await sessionConnectivity(this.appServer));
        this.log.warn(`Connection test for ${accountId} got no answer from the provider (${status}): ${error?.message || error}`);
        return { healthy: false, status, message: status, services: {} };
      }
    }

    // An unhealthy answer that is not a rejection (a provider without credentials checks says so
    // with status action_required) marks the account; a healthy one clears an earlier problem.
    acc.health = result.healthy ? "connected" : "action_required";
    if (result.healthy) acc.statusMessage = null;
    acc.lastSyncTime = new Date().toISOString();
    acc.updatedAt = new Date().toISOString();
    await this._saveAccounts();
    this.appServer?.io?.emit("online-accounts-changed", { action: "updated", accountId });

    return result;
  }

  async _markAccountHealthy(account) {
    account.health = account.paused ? "paused" : "connected";
    account.statusMessage = null;
    account.updatedAt = new Date().toISOString();
    await this._saveAccounts();
    this.appServer?.io?.emit("online-accounts-changed", { action: "updated", accountId: account.id });
  }

  async syncNow(accountId, serviceType) {
    const acc = this._accounts.get(accountId);
    if (!acc) throw new Error(`Account not found: ${accountId}`);
    if (this._networkState === "unavailable" || this._networkState === "blocked") {
      return { success: false, reason: "offline" };
    }

    acc.lastSyncTime = new Date().toISOString();
    acc.updatedAt = new Date().toISOString();
    await this._saveAccounts();
    return { success: true, timestamp: acc.lastSyncTime };
  }

  /**
   * Brokered transient credential materialization for storage and external runners.
   * Conceptually: materializeForService(accountRef, service, jobId, subject) -> runtimeRef
   */
  async materializeForService(accountRef, serviceType, jobId = null, subject = null) {
    const acc = this._accounts.get(accountRef);
    if (!acc) throw new Error(`Account not found: ${accountRef}`);
    if (acc.paused) throw new Error(`Account is currently paused: ${accountRef}`);
    if (acc.services && acc.services[serviceType] && acc.services[serviceType].enabled === false) {
      throw new Error(`Service '${serviceType}' is disabled for account ${accountRef}`);
    }

    const provider = accountProviderRegistry.getProvider(acc.providerId);
    if (!provider) throw new Error(`Provider not found: ${acc.providerId}`);

    const creds = await this.getCredentials(accountRef);
    const jId = jobId || `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const isUserScope = acc.scope === "user";

    let baseDir;
    let targetUid = 0;
    if (isUserScope) {
      const user = this.identity?.getCurrentUser?.({ allowFallback: true });
      targetUid = user?.uid || (process.getuid?.() || 1000);
      if (this.baseRunDir) {
        baseDir = path.join(this.baseRunDir, `user_${targetUid}`, jId);
      } else {
        baseDir = path.join(`/run/user/${targetUid}/appmage/storage/${jId}`);
      }
    } else {
      if (this.baseRunDir) {
        baseDir = path.join(this.baseRunDir, "device", jId);
      } else {
        baseDir = path.join(`/run/appmage/storage/${jId}`);
      }
    }

    try {
      await fs.promises.mkdir(baseDir, { recursive: true, mode: 0o700 });
    } catch {
      // Fallback to tmpdir if /run is unavailable or non-writable in test/restricted env
      baseDir = path.join(os.tmpdir(), "appmage-storage-run", isUserScope ? `user_${targetUid}` : "device", jId);
      await fs.promises.mkdir(baseDir, { recursive: true, mode: 0o700 });
    }

    const configPath = path.join(baseDir, "rclone.conf");
    const envPath = path.join(baseDir, "credentials.env");

    let rcloneConfig = `[${accountRef}]\ntype = ${provider.id === "s3-storage" ? "s3" : (provider.id === "google" ? "drive" : "generic")}\n`;
    let envContent = "";

    if (creds?.accessKeyId) {
      rcloneConfig += `provider = AWS\nenv_auth = false\naccess_key_id = ${creds.accessKeyId}\nsecret_access_key = ${creds.secretAccessKey}\n`;
      envContent += `AWS_ACCESS_KEY_ID=${creds.accessKeyId}\nAWS_SECRET_ACCESS_KEY=${creds.secretAccessKey}\n`;
    }
    if (creds?.accessToken) {
      rcloneConfig += `token = ${JSON.stringify(creds)}\n`;
      envContent += `ACCESS_TOKEN=${creds.accessToken}\n`;
    }
    if (acc.config?.region) rcloneConfig += `region = ${acc.config.region}\n`;
    if (acc.config?.endpoint) rcloneConfig += `endpoint = ${acc.config.endpoint}\n`;

    try {
      await fs.promises.writeFile(configPath, rcloneConfig, { mode: 0o600, encoding: "utf8" });
      await fs.promises.writeFile(envPath, envContent, { mode: 0o600, encoding: "utf8" });
    } catch {}

    if (isUserScope && this.identity?.chownToUser) {
      try {
        const user = this.identity.getCurrentUser({ allowFallback: true });
        this.identity.chownToUser(baseDir, user);
        this.identity.chownToUser(configPath, user);
        this.identity.chownToUser(envPath, user);
      } catch {}
    }

    const runtimeRef = {
      runtimeRefId: `mat_${jId}`,
      accountId: accountRef,
      service: serviceType,
      scope: acc.scope,
      ownerUid: isUserScope ? targetUid : 0,
      baseDir,
      configPath,
      envPath,
      remoteName: accountRef,
      createdAt: new Date().toISOString()
    };

    if (!this._activeMaterializations) this._activeMaterializations = new Map();
    this._activeMaterializations.set(runtimeRef.runtimeRefId, runtimeRef);

    return runtimeRef;
  }

  /**
   * Release and unlink transient materialization.
   */
  async releaseMaterialization(runtimeRefOrId) {
    const refId = typeof runtimeRefOrId === "string" ? runtimeRefOrId : runtimeRefOrId?.runtimeRefId;
    const ref = this._activeMaterializations?.get(refId) || (typeof runtimeRefOrId === "object" ? runtimeRefOrId : null);
    if (!ref) return { success: true };

    try {
      if (ref.configPath && fs.existsSync(ref.configPath)) {
        await fs.promises.unlink(ref.configPath).catch(() => {});
      }
      if (ref.envPath && fs.existsSync(ref.envPath)) {
        await fs.promises.unlink(ref.envPath).catch(() => {});
      }
      if (ref.baseDir && fs.existsSync(ref.baseDir)) {
        await fs.promises.rm(ref.baseDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      this.log?.warn?.(`Error releasing materialization ${refId}: ${err.message}`);
    }

    this._activeMaterializations?.delete(refId);
    return { success: true, runtimeRefId: refId };
  }

  async getDependentResources(accountId) {
    const dependencies = {
      drives: [],
      syncPolicies: [],
      homeSync: [],
      backups: []
    };

    try {
      const storage = await this.appServer?.getService?.("StorageAccountService");
      if (storage) {
        const drives = await storage.listDrives().catch(() => []);
        dependencies.drives = Array.isArray(drives) ? drives.filter(d => d.accountId === accountId || d.accountRef === accountId) : [];

        const syncs = await storage.listSyncPolicies().catch(() => []);
        dependencies.syncPolicies = Array.isArray(syncs) ? syncs.filter(s => s.accountId === accountId || s.accountRef === accountId) : [];

        const homeSyncs = await storage.listHomeSync().catch(() => []);
        dependencies.homeSync = Array.isArray(homeSyncs) ? homeSyncs.filter(h => h.accountId === accountId || h.accountRef === accountId) : [];

        const backups = await storage.listBackups().catch(() => []);
        dependencies.backups = Array.isArray(backups) ? backups.filter(b => b.accountId === accountId || b.accountRef === accountId) : [];
      }
    } catch {}

    const totalCount = dependencies.drives.length + dependencies.syncPolicies.length + dependencies.homeSync.length + dependencies.backups.length;
    return { ...dependencies, totalCount, hasDependencies: totalCount > 0 };
  }

  async removeAccount(accountId, options = {}) {
    const acc = this._accounts.get(accountId);
    if (!acc) return { success: true };

    if (acc.scope === Scope.USER) {
      const currentOwnerId = this._getCurrentOwnerId();
      const currentUid = this._getCurrentOwnerUid();
      const isOwner = (acc.ownerId && acc.ownerId === currentOwnerId) || (acc.assignedUid !== undefined && acc.assignedUid === currentUid);
      if (!isOwner) {
        throw new Error(`Access denied: Account ${accountId} belongs to another user.`);
      }
    } else if (acc.scope === Scope.DEVICE) {
      const identity = await this._getIdentity();
      const isElevated = (typeof options.isElevated === "boolean") ? options.isElevated : (typeof identity?.isElevated === "function" ? identity.isElevated() : Boolean(identity?.requireCurrentUser?.({ allowFallback: true })?.isElevated));
      if (!isElevated) {
        const err = new Error("ELEVATION_REQUIRED: Deleting device-scoped accounts requires elevation.");
        err.code = "ELEVATION_REQUIRED";
        throw err;
      }
    }

    const force = Boolean(options.force || options === true);
    const deps = await this.getDependentResources(accountId);

    if (deps.hasDependencies && !force) {
      const driveLabels = deps.drives.map(d => d.label || d.driveId).join(", ");
      const syncLabels = deps.syncPolicies.map(s => s.label || s.policyId).join(", ");
      const backupLabels = deps.backups.map(b => b.label || b.backupId).join(", ");
      const details = [
        deps.drives.length ? `Drives: ${driveLabels}` : null,
        deps.syncPolicies.length ? `Sync: ${syncLabels}` : null,
        deps.backups.length ? `Backups: ${backupLabels}` : null
      ].filter(Boolean).join("; ");
      throw new Error(`Cannot remove account ${accountId}: Active storage dependencies exist (${details}). Use --force to proceed.`);
    }

    const provider = accountProviderRegistry.getProvider(acc.providerId);
    // Preserve the account for retry if the Box cannot remove its private data.
    if (provider?.constructor.catalogAppId) {
      const runtime = await this.appServer.getService("CliRuntimeManager");
      if (!runtime?.removeProfile) throw new Error("CLI runtime unavailable");
      await runtime.removeProfile(acc.providerId, accountId);
    }
    const creds = await this.getCredentials(accountId);
    if (provider?.revoke) {
      try { await provider.revoke(acc, creds, this.appServer); } catch (err) {
        this.log?.warn?.(`Revoke error for ${accountId}: ${err.message}`);
      }
    }

    // Clean up contacts source
    try {
      const unifiedContactsService = await this.appServer?.getService?.("UnifiedContactsService");
      if (unifiedContactsService) {
        await unifiedContactsService.removeSource?.(`source_${accountId}`);
      }
    } catch {}

    // Notify StorageAccountService of removal so it can mark dependent resources as account_unavailable
    try {
      const storage = await this.appServer?.getService?.("StorageAccountService");
      if (storage) {
        await storage.notifyAccountRemoved?.(accountId, { force });
      }
    } catch {}

    await this.removeCredentials(accountId);
    this._accounts.delete(accountId);
    await this._saveAccounts();
    this.appServer?.io?.emit("online-accounts-changed", { action: "removed", accountId });
    this.appServer?.getEventManager?.()?.fireLocal?.("online-accounts-changed", { action: "removed", accountId });
    return { success: true, dependenciesAffected: deps.totalCount };
  }

  /**
   * Resumable/asynchronous transactional onboarding for CLI sessions (Claude Code, OpenAI Codex).
   */
  async startCliOnboarding(payload = {}) {
    const { providerId, label, options = {} } = payload;
    if (providerId !== "claude-code" && providerId !== "codex-cli") {
      throw new Error(`CLI onboarding is only supported for 'claude-code' and 'codex-cli'. (Received: '${providerId}')`);
    }

    const accountId = `acc_${providerId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
    if (!cliRuntime) throw new Error("CliRuntimeManager service is not available.");

    await cliRuntime.ensureRuntimeInstalled(providerId);
    const adapter = await cliRuntime.getOrCreateAdapter(providerId, accountId);
    const authSession = await adapter.startAuthSession(options);

    this._pendingCliOnboardings.set(accountId, {
      providerId,
      accountId,
      label: label || (providerId === "claude-code" ? "Claude Code" : "OpenAI Codex"),
      startedAt: Date.now(),
      status: "authenticating",
      authSession
    });

    return {
      onboardingId: accountId,
      providerId,
      status: "authenticating",
      authSession
    };
  }

  async checkCliOnboarding(onboardingId) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) {
      throw new Error(`No active CLI onboarding found with ID: ${onboardingId}`);
    }

    const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
    const adapter = cliRuntime?.getAdapter(onboardingId);
    if (!adapter) {
      return { onboardingId, status: "authenticating" };
    }

    const authCheck = await adapter.verifyAuth();
    if (authCheck.authenticated) {
      session.status = "ready";
      return { onboardingId, status: "ready", details: authCheck.details };
    }

    return { onboardingId, status: "authenticating", details: authCheck.details };
  }

  async completeCliOnboarding(onboardingId, payload = {}) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) {
      throw new Error(`No active CLI onboarding found with ID: ${onboardingId}`);
    }

    const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
    const adapter = cliRuntime?.getAdapter(onboardingId);
    if (!adapter) {
      throw new Error(`CLI adapter for onboarding ${onboardingId} not found.`);
    }

    const authCheck = await adapter.verifyAuth();
    if (!authCheck.authenticated) {
      throw new Error("CLI authentication has not been completed on the provider.");
    }

    const account = await this.addAccount({
      id: onboardingId,
      providerId: session.providerId,
      label: payload.label || session.label,
      displayName: payload.displayName || session.label,
      authMode: "cli_session",
      scope: payload.scope || Scope.USER,
      capabilities: ["coding-agent"],
      config: {
        runtimeType: "cli",
        boxManaged: true
      }
    });
    this._pendingCliOnboardings.delete(onboardingId);
    return account;
  }

  async cancelCliOnboarding(onboardingId) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) return { cancelled: true };

    const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
    await cliRuntime?.removeProfile?.(session.providerId, onboardingId);
    this._pendingCliOnboardings.delete(onboardingId);

    return { cancelled: true, onboardingId };
  }

  async checkCliAppStatus(providerId) {
    const catalogAppId = accountProviderRegistry.getProviderClass(providerId)?.catalogAppId;
    if (!catalogAppId) return { providerId, installed: false, boxId: null };
    const appCenter = await this.appServer?.getService?.("AppCenterService");
    const installation = await appCenter?.providers.get("cli").resolveCliInstallation(catalogAppId);
    return { providerId, catalogAppId, installed: Boolean(installation?.boxId), boxId: installation?.boxId || null };
  }

  async startOAuthFlow(payload = {}) {
    const { providerId, redirectUri } = payload;
    const provider = accountProviderRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Provider ${providerId} not found`);

    const authSpec = provider.getAuthSpec();
    if (authSpec.type !== "oauth2" && authSpec.mode !== "oauth2") {
      throw new Error(`Provider ${providerId} does not support OAuth2 flow`);
    }

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const state = `st_${providerId}_${crypto.randomBytes(16).toString("hex")}`;

    let allScopes = [];
    if (authSpec.scopes) {
      for (const list of Object.values(authSpec.scopes)) {
        allScopes.push(...list);
      }
    }
    allScopes = Array.from(new Set(allScopes));

    const envClientId = process.env[`APPMAGE_${providerId.toUpperCase()}_CLIENT_ID`];
    const envClientSecret = process.env[`APPMAGE_${providerId.toUpperCase()}_CLIENT_SECRET`];
    const clientId = payload.clientId || envClientId || provider.clientId || authSpec.clientId || "appmage-os-desktop";
    const clientSecret = payload.clientSecret || envClientSecret || provider.clientSecret || authSpec.clientSecret || "";
    if (authSpec.requiresClientSecret && !clientSecret && !this.appServer?.isTestEnvironment) {
      throw new Error(`${provider.name} sign-in is not configured on this device. An administrator must provision APPMAGE_${providerId.toUpperCase()}_CLIENT_SECRET in /etc/appmage/online-accounts.env and restart the user session service.`);
    }

    // Do not bind a callback port until provider application credentials
    // have passed preflight. A failed preflight must leave no stale listener.
    const loopbackPort = await this._startLoopbackServer(7071);
    const effectiveRedirectUri = redirectUri || `http://127.0.0.1:${loopbackPort}/auth/callback/oauth`;

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: effectiveRedirectUri,
      response_type: "code",
      scope: allScopes.join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      access_type: "offline",
      prompt: "consent"
    });

    const fullAuthUrl = `${authSpec.authUrl}?${params.toString()}`;

    const sessionData = {
      state,
      providerId,
      codeVerifier,
      redirectUri: effectiveRedirectUri,
      clientId,
      clientSecret,
      ownerUid: this._getCurrentOwnerUid(),
      ownerId: this._getCurrentOwnerId(),
      createdAt: Date.now()
    };
    this._pendingOAuthSessions.set(state, sessionData);
    this._oauthFlowResults.set(state, { status: "waiting", providerId, updatedAt: Date.now() });

    try {
      const oauthDir = "/run/appmage/oauth";
      await fs.promises.mkdir(oauthDir, { recursive: true, mode: 0o700 });
      await fs.promises.chmod(oauthDir, 0o700).catch(() => {});
      await fs.promises.writeFile(path.join(oauthDir, `${state}.json`), JSON.stringify(sessionData), { mode: 0o600 });
    } catch {}

    return {
      authUrl: fullAuthUrl,
      state,
      redirectUri: effectiveRedirectUri
    };
  }

  async _startLoopbackServer(requestedPort = 7071) {
    // Reuse existing server if already running
    if (this._loopbackServer) return this._loopbackPort || requestedPort;

    // Helper to attempt listening on a specific port
    const attemptListen = (port) => new Promise((resolve) => {
      const server = http.createServer(async (req, res) => {
        const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
        if (parsedUrl.pathname === "/auth/callback/oauth") {
          const code = parsedUrl.searchParams.get("code");
          const state = parsedUrl.searchParams.get("state");
          const error = parsedUrl.searchParams.get("error");
          this.emit?.("oauth-callback", { code, state, error });
          try {
            await this.completeOAuthFlow({ code, state, error });
            this._oauthFlowResults.set(state, { status: "completed", updatedAt: Date.now() });
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(this._oauthCallbackPage(true));
            this.log?.info?.(`OAuth completed successfully for state=${state}`);
          } catch (err) {
            const message = err?.message || "OAuth completion failed";
            this._oauthFlowResults.set(state, { status: "failed", message, updatedAt: Date.now() });
            this.appServer?.io?.emit?.("account:oauth-failed", { state, message });
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(this._oauthCallbackPage(false));
            this.log?.warn?.(`OAuth completion error: ${message}`);
          } finally {
            server.close();
            this._loopbackServer = null;
            this._loopbackPort = null;
          }
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      // Error handling – on address in use, fallback to a random free port (0)
      server.on("error", (err) => {
        if (err.code === "EADDRINUSE" && port === requestedPort) {
          this.log?.warn?.(`OAuth loopback port ${port} already in use; trying a random free port`);
          // Retry with OS-chosen free port
          attemptListen(0).then(resolve);
        } else {
          this.log?.warn?.(`OAuth loopback server error: ${err.message}`);
          resolve(port);
        }
      });

      server.listen(port, "127.0.0.1", () => {
        server.unref?.();
        this._loopbackServer = server;
        this._loopbackPort = server.address().port;
        this.log?.info?.(`OAuth loopback server listening on 127.0.0.1:${this._loopbackPort}`);
        resolve(this._loopbackPort);
      });
    });

    // Start listening on the requested port (or fallback inside attemptListen)
    const finalPort = await attemptListen(requestedPort);
    return finalPort;
  }

  _oauthCallbackPage(success) {
    const title = success ? "Authentication Successful" : "Authentication Failed";
    const message = success
      ? "Your account was connected. You can close this tab and return to AppMageOS."
      : "AppMageOS could not finish connecting your account. Return to Settings for details.";
    return `<!DOCTYPE html><html><head><title>${title}</title></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0f172a;color:#f8fafc"><h2>${title}</h2><p>${message}</p></body></html>`;
  }

  checkOAuthFlow(state) {
    const result = this._oauthFlowResults.get(state);
    if (result) return { ...result };
    if (this._pendingOAuthSessions.has(state)) return { status: "waiting" };
    return { status: "expired" };
  }
    

  async completeOAuthFlow(payload = {}) {
    const { providerId, code, state, error, redirectUri } = payload;
    if (error) throw new Error(`OAuth error: ${error}`);

    let session = (state && this._pendingOAuthSessions.get(state));
    if (!session && state) {
      try {
        const filePath = path.join("/run/appmage/oauth", `${state}.json`);
        const content = await fs.promises.readFile(filePath, "utf8");
        session = JSON.parse(content);
      } catch {}
    }

    // One-time consumption: immediately unlink temporary state file
    if (state) {
      this._pendingOAuthSessions.delete(state);
      try {
        await fs.promises.unlink(path.join("/run/appmage/oauth", `${state}.json`));
      } catch {}
    }

    if (!session) {
      if (this.appServer?.isTestEnvironment) {
        const parts = (state || "").split("_");
        const derivedProvider = parts[1] || providerId || "google";
        const regProvider = accountProviderRegistry.getProvider(derivedProvider);
        session = {
          providerId: derivedProvider,
          codeVerifier: payload.codeVerifier || "test_verifier",
          redirectUri: redirectUri || "http://127.0.0.1:7071/auth/callback/oauth",
          clientId: payload.clientId || regProvider?.clientId || regProvider?.getAuthSpec?.()?.clientId || "test_client",
          clientSecret: payload.clientSecret || regProvider?.clientSecret || ""
        };
      } else {
        throw new Error(`Invalid or expired OAuth state parameter: ${state}`);
      }
    }

    // Expiry check: 10 minute validity
    if (session.createdAt && (Date.now() - session.createdAt > 600_000)) {
      throw new Error("OAuth session state has expired (exceeded 10 minute limit)");
    }

    const provider = accountProviderRegistry.getProvider(session.providerId);
    if (!provider) throw new Error(`Provider not found: ${session.providerId}`);

    let tokens = null;
    let userInfo = { email: "", name: "", picture: "" };

    if (this.appServer?.isTestEnvironment || (code && code.startsWith("test_"))) {
      tokens = {
        access_token: `mock_tok_${code}`,
        refresh_token: `mock_ref_${code}`,
        expires_in: 3600,
        token_type: "Bearer"
      };
      userInfo = { email: `test_${session.providerId}@example.com`, name: "Test User" };
    } else {
      const authSpec = provider.getAuthSpec();
      const tokenUrl = authSpec.tokenUrl;

      const tokenParams = new URLSearchParams({
        client_id: session.clientId,
        code,
        code_verifier: session.codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: session.redirectUri
      });
      if (session.clientSecret) {
        tokenParams.set("client_secret", session.clientSecret);
      }

      const tokenRes = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenParams.toString()
      });

      if (!tokenRes.ok) {
        const text = await tokenRes.text();
        throw new Error(`Token exchange failed (${tokenRes.status}): ${text}`);
      }

      tokens = await tokenRes.json();

      if (authSpec.userInfoUrl && tokens.access_token) {
        try {
          const userRes = await fetch(authSpec.userInfoUrl, {
            headers: { Authorization: `Bearer ${tokens.access_token}` }
          });
          if (userRes.ok) {
            userInfo = await userRes.json();
          }
        } catch (err) {
          this.log?.warn?.(`UserInfo fetch error: ${err.message}`);
        }
      }
    }

    const email = userInfo.email || userInfo.userPrincipalName || `user@${session.providerId}`;
    const displayName = userInfo.name || userInfo.displayName || email;

    const accountPayload = {
      providerId: session.providerId,
      label: displayName,
      username: email,
      displayName,
      avatarUrl: userInfo.picture || null,
      credentials: {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.expires_in ? Date.now() + (tokens.expires_in * 1000) : null,
        tokenType: tokens.token_type || "Bearer",
        scope: tokens.scope
      }
    };

    const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
    let newAccount = null;

    const fullAccountPayload = {
      ...accountPayload,
      ownerUid: session.ownerUid,
      ownerId: session.ownerId
    };

    if (currentUid !== null && session.ownerUid !== undefined && currentUid !== session.ownerUid) {
      // Receiving process is NOT the owner user; dispatch to the owner's session worker
      // so credentials and account metadata are committed by that user's own credential authority!
      this.log?.info?.(`Dispatching OAuth completion to owner user session UID ${session.ownerUid}`);
      newAccount = await this._dispatchToUserSession(
        session.ownerUid,
        "AccountRpc.addAccount",
        fullAccountPayload,
        session.ownerId?.replace(/^user:/, "") || "user"
      );
    } else {
      // Current process is the owner's session worker; commit directly
      newAccount = await this.addAccount(fullAccountPayload);
    }

    try {
      this.appServer?.io?.emit?.("account:oauth-completed", { account: newAccount, providerId: session.providerId, state });
      // addAccount already announced it ("online-accounts-changed", added) in the owner's session.
    } catch {}

    return newAccount;
  }

  async _dispatchToUserSession(uid, method, params, username = "user") {
    const socketPath = path.join("/run/appmage/sessions", String(uid), "transport.sock");
    if (!fs.existsSync(socketPath)) {
      throw new Error(`Target user session transport socket not found: ${socketPath}`);
    }

    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      let resolved = false;
      let bunSocket = null;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          bunSocket?.end?.();
          reject(new Error(`Timed out dispatching ${method} to session UID ${uid}`));
        }
      }, 15000);

      const encodeFrame = (value) => {
        const payload = Buffer.from(JSON.stringify(value));
        const frame = Buffer.allocUnsafe(payload.length + 4);
        frame.writeUInt32BE(payload.length, 0);
        payload.copy(frame, 4);
        return frame;
      };

      const decodeFrames = (buf, chunk) => {
        let pending = buf?.length ? Buffer.concat([buf, Buffer.from(chunk)]) : Buffer.from(chunk);
        const frames = [];
        while (pending.length >= 4) {
          const length = pending.readUInt32BE(0);
          if (pending.length < length + 4) break;
          frames.push(pending.subarray(4, length + 4).toString("utf8"));
          pending = pending.subarray(length + 4);
        }
        return { frames, remainder: pending };
      };

      Bun.connect({
        unix: socketPath,
        socket: {
          open(sock) {
            bunSocket = sock;
            // Send gateway:open preface
            sock.write(encodeFrame({
              v: 1,
              type: "gateway:open",
              identity: {
                uid: String(uid),
                user: username,
                userId: `unix:${uid}`,
                appId: "org.appmage.Settings"
              }
            }));
            // Send RPC request
            sock.write(encodeFrame({
              v: 1,
              type: "request",
              id: 1,
              method,
              params
            }));
          },
          data(_sock, chunk) {
            const decoded = decodeFrames(buffer, chunk);
            buffer = decoded.remainder;
            for (const raw of decoded.frames) {
              const msg = typeof raw === "string" ? JSON.parse(raw) : raw;
              if (msg.id === 1 && (msg.type === "result" || msg.type === "error")) {
                if (!resolved) {
                  resolved = true;
                  clearTimeout(timer);
                  bunSocket?.end?.();
                  if (msg.type === "error") {
                    reject(new Error(msg.error?.message || "RPC error"));
                  } else {
                    resolve(msg.result);
                  }
                }
              }
            }
          },
          error(_, err) {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              reject(err);
            }
          },
          close() {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              reject(new Error("Session socket closed before receiving RPC response"));
            }
          }
        }
      }).catch(err => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }
}
