import { sessionOwner } from "../helpers/session-owner.js";
import { protectedStore } from "../helpers/user-data-paths.js";
import { BaseService, Scope, normalizeScope, writeJsonAtomic, readJsonSafe, withFileLock, childEnvironment, idPath, serverSecret } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { AccountListFile } from "../accounts/AccountListFile.js";
import { currentActor, losesUnsentError } from "../helpers/agent-actor.js";
import { forgetAccountData, unsentChanges } from "../accounts/AccountData.js";
import { accountBeingRemovedError } from "../accounts/accountRemoval.js";
import { RemovedAccounts } from "../chat/RemovedAccounts.js";
import { isPrivacyError } from "../accounts/accountPrivacy.js";
import { nameDeleted } from "../sync/nameDeleted.js";
import { syncAccountNow } from "../accounts/AccountSyncNow.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import https from "https";
import http from "http";
import { CONNECTIVITY_EVENT, isOffline } from "./PlatformCapabilityService.js";
import { isExplicitRejection } from "../accounts/accountFailure.js";
import { networkProblem, sessionConnectivity } from "../helpers/network-problem.js";
import { refuseOtherHosts } from "../../../../user-session-server/src/shared/own-host.js";
import { refuseOwnAccess } from "../helpers/person-only-settings.js";

/** How long a started sign-in waits for the person; then it has expired and leaves nothing behind. */
const SIGN_IN_TTL_MS = 600_000;
/** How long the provider may take to answer one request of a sign-in. */
const SIGN_IN_REQUEST_MS = 20_000;
// The provider's answers for "access was not allowed": by the person, or because an administrator has to allow it first.
const ACCESS_REFUSED = new Set(["access_denied", "consent_required", "interaction_required"]);
/** How many ended sign-ins are remembered for a window that asks what became of its own. */
const ENDED_SIGN_INS = 50;
const NETWORK_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);

/** True when a request failed before the provider answered (no route, DNS, timeout, reset). */
export function isNetworkFailure(error) {
  if (!error) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  const codes = [error.code, error.cause?.code, error.errno].filter(Boolean);
  if (codes.some(code => NETWORK_ERROR_CODES.has(code))) return true;
  return error instanceof TypeError && /fetch failed|network/i.test(String(error.message || ""));
}

/** Providers with a connection of their own that comes and goes while the account stays as it is. */
const HOLDS_CONNECTION = new Set(["whatsapp"]);

/** What is known of a connection after a start: not there yet, and unlinked stays unlinked. */
const lastConnection = (saved) => ({ state: saved?.state === "logged_out" ? "logged_out" : "disconnected", lastConnectedAt: saved?.lastConnectedAt || null });

const REMOVALS = path.basename(protectedStore("online-accounts-removals"));

/** What callers get. A change to it would be lost, or worse, half kept, so it is refused: accounts change through the methods here. */
function readOnlyCopy(descriptor) {
  const freeze = (value) => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  return freeze(structuredClone(descriptor));
}

export default class UserAccountService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this._accounts = new Map();
    this._listWhole = false; // nothing is missing in the list (accountListWhole)
    this._missingRemoved = false; // what is missing in it was removed by an earlier version, or the person said so
    this._mainUnread = false; // the stored list itself could not be read: it is kept before it is written over
    this._takenIn = []; // kept lists whose accounts are all here, but not yet stored
    this._removing = new Map(); // account id -> its removal that is still running
    this._leaving = new Map(); // account id -> how many calls remove it just now, from the last count of its unsent changes on
    this._removedHere = new Set(); // ids of the accounts the person removed; stored with the list
    this._serviceDefaults = {}; // Scoped defaults by service: { [service]: accountId }
    this._credentialsStore = new Map(); // In-memory secret cache / Keyring shadow
    this._pendingOAuthSessions = new Map();
    this._oauthFlowResults = new Map();
    this._savingSignIns = new Set(); // sign-ins whose account is being saved
    this._pendingCliOnboardings = new Map();
    this.signInTtlMs = SIGN_IN_TTL_MS;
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
    // Later: it asks for the services of the apps, which are not there yet.
    this._removalsTimer = setTimeout(() => this._finishRemovals().catch((error) => this.log?.warn?.("Removals of accounts could not be finished", { error: error?.message })), 15_000);
    this._removalsTimer.unref?.();
  }

  async onServerStop() {
    clearTimeout(this._removalsTimer);
    for (const session of [...this._pendingOAuthSessions.values(), ...this._pendingCliOnboardings.values()]) clearTimeout(session.timer);
    this._closeLoopbackServer();
    this._unsubscribePlatformCapabilities();
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  _sessionOwner() { return sessionOwner(); }

  _getAuthenticatedUser() {
    if (!this.identity) return null;
    try {
      const user = this.identity.getCurrentUser({ allowFallback: false });
      if (user) return user;
    } catch {}

    // No request is running (the start of a service, a sync in the background): it is the owner of this session,
    // also of the live one. The login screen has none.
    const owner = this._sessionOwner();
    try { return owner && this.identity.resolveUserByUid ? this.identity.resolveUserByUid(owner.uid) : null; } catch { return null; }
  }

  _getAccountsFilePath(targetUser = null) {
    if (this.accountsPath) return this.accountsPath;
    const user = targetUser || this._getAuthenticatedUser();
    return protectedStore("online-accounts", [], childEnvironment(user?.home ? { HOME: user.home } : {}));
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

    const before = this._accounts.size;
    await this._readStoredAccounts(user);
    const loadedCount = this._accounts.size - before;

    // Restore credentials into memory cache from Keyring
    for (const [accId] of this._accounts) {
      try {
        const creds = await this.getCredentials(accId);
        if (creds) {
          this._credentialsStore.set(accId, creds);
        }
      } catch {}
    }

    if (this._takenIn.length) await this._saveAccounts(user).catch((error) => this.log?.warn?.("The completed list of accounts could not be stored", { code: error?.code, error: error?.message }));

    if (loadedCount > 0) {
      this.log?.info?.(`Restored ${loadedCount} account(s) on server boot.`);
    }
  }

  _listFile(user) {
    if (!this.configService?.getSettings) {
      const file = this._getAccountsFilePath(user);
      return new AccountListFile({ file, log: this.log, readMain: async () => {
        const text = file ? await fs.promises.readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; }) : null;
        return text === null ? null : JSON.parse(text);
      } });
    }
    const folder = this.configService.getCurrentUserConfigDir?.(user);
    return new AccountListFile({ readLoose: () => this.configService.getSettings("online_accounts", user), file: folder ? path.join(folder, path.basename(this._getAccountsFilePath(user))) : null, log: this.log, readMain: async () => {
      // getSettings answers a file it can't read with the defaults, so the strict one is asked where there is one.
      const stored = await (this.configService.getSettingsStrict ? this.configService.getSettingsStrict("online_accounts", user) : this.configService.getSettings("online_accounts", user));
      return stored && Object.keys(stored).length ? stored : null;
    } });
  }

  /** Takes in the accounts of the stored lists that are not here yet, and says how much is known (accountState). */
  async _readStoredAccounts(user) {
    const { lists, whole, mainRead, closed, files } = await this._listFile(user).read();
    let left = false;
    for (const { accounts, removed } of lists) {
      for (const id of removed) if (!this._accounts.has(id)) this._removedHere.add(id);
      for (const item of accounts) {
        if (this._accounts.has(item.id) || this._removedHere.has(item.id)) continue;
        try { this._accounts.set(item.id, this._normalizeLoadedAccount(item)); } catch (error) {
          left = true;
          this.log?.warn?.("A stored online account could not be taken in", { code: error?.code, error: error?.message });
        }
      }
    }
    Object.assign(this, { _listWhole: whole && !left, _missingRemoved: closed && !left, _mainUnread: !mainRead || left, _takenIn: whole && !left ? files : [] });
  }

  /**
   * "here", "removed", or "unknown". Only "removed" allows deleting or hiding what belongs to an account: getAccount() and
   * listAccounts() also leave out accounts that exist. Removed is what a person removed: it is written down with the list; in a list
   * of an earlier version, read whole, it is what is missing.
   */
  accountState(accountId) {
    if (this._accounts.has(accountId)) return "here";
    return this._removedHere.has(accountId) || this._missingRemoved ? "removed" : "unknown";
  }

  /** False while accounts may be missing because a stored list could not be read. */
  accountListWhole() { return this._listWhole; }

  /** The person says that no account is missing. The lists that could not be read are kept, but not asked again. */
  async confirmAccountList() {
    const user = this._getAuthenticatedUser();
    if (!user) throw new Error("Authenticated OS user context is required.");
    await this._saveAccounts(user); // it may be readable by now; else this keeps the old list
    if (!this._listWhole) {
      await this._listFile(user).settle();
      Object.assign(this, { _listWhole: true, _missingRemoved: true });
      await this._saveAccounts(user);
    }
    return { whole: true };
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
      ...(HOLDS_CONNECTION.has(item.providerId) ? { connection: lastConnection(item.connection) } : {}),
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

  /** One after another: a list that was just written must not be taken for the one that could not be read. */
  _saveAccounts(targetUser = null) {
    const saved = (this._saving || Promise.resolve()).then(() => this._writeAccounts(targetUser));
    this._saving = saved.catch(() => {});
    return saved;
  }

  async _writeAccounts(targetUser) {
    const user = targetUser || this._getAuthenticatedUser();
    if (!user && !(this.appServer?.isTestEnvironment || process.env.NODE_ENV === "test" || process.env.APPMAGE_TEST_ENV)) {
      this.log?.error?.("Session user context cannot be established; failing closed for user accounts save");
      throw new Error("Authenticated OS user context is required to persist online accounts.");
    }

    // What could not be read before may be readable now; else the stored list says that it is not all there was.
    if (user && !this._listWhole) await this._readStoredAccounts(user);
    if (user && this._mainUnread) { await this._listFile(user).keepUnread(); this._mainUnread = false; }
    const known = { removed: [...this._removedHere], ...(this._missingRemoved ? { missingRemoved: true } : {}), ...(this._listWhole ? {} : { incomplete: true }) };
    const list = Array.from(this._accounts.values()).map(acc => {
      const sanitized = this._sanitizeDescriptor(acc);
      // Omit dynamic runtime fields from disk serialization
      const { providerName, providerIcon, providerCategory, networkState, ownerUid, ...persistData } = sanitized;
      return persistData;
    });

    // Single canonical metadata store via OSConfigurationService
    if (this.configService?.saveSettings) {
      await this.configService.saveSettings("online_accounts", { accounts: list, ...known }, user);
    } else {
      const p = this._getAccountsFilePath(user);
      if (p) {
        await fs.promises.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(p, { accounts: list, ...known }, { mode: 0o600 });
      }
    }

    if (user && this._takenIn.length) { await this._listFile(user).forget(this._takenIn); this._takenIn = []; }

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

  /** Nothing for an account the person removed: a call that was still running may bring a renewed sign-in after that. */
  async storeCredentials(accountId, credentials) {
    if (!credentials || this._removedHere.has(accountId)) return;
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
    if (this._removedHere.has(accountId)) await this.removeCredentials(accountId); // removed while this was being written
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

  /** @returns {Promise<boolean>} whether the sign-in is gone; false when the keyring is locked or can't be written */
  async removeCredentials(accountId) {
    this._credentialsStore.delete(accountId);
    try {
      const keyring = this.keyringService || await this.appServer?.getService?.("KeyringService");
      if (!keyring) return true; // without one nothing was stored
      if (typeof keyring.initKeyrings === "function") await keyring.initKeyrings();
      const gone = await keyring.deleteSecret({ path: path.join(keyring.keyringDir, "default.db"), itemId: `account_${accountId}` });
      if (gone?.success === true) return true;
      this.log?.warn?.("The sign-in of an account could not be deleted", { code: gone?.code, error: gone?.error });
    } catch (err) {
      this.log?.warn?.("The sign-in of an account could not be deleted", { code: err?.code, error: err?.message });
    }
    return false;
  }

  listAccounts(filter = {}) {
    let list = Array.from(this._accounts.values())
      .filter(a => this._isVisibleToCurrentCaller(a))
      .map(a => readOnlyCopy(this._sanitizeDescriptor(a)));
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
    const provider = accountProviderRegistry.getProvider(acc.providerId);
    return Object.freeze({
      ...readOnlyCopy(this._sanitizeDescriptor(acc)),
      authSpec: provider?.getAuthSpec() || null
    });
  }

  async addAccount(payload) {
    refuseOwnAccess({ config: payload.config, credentials: payload.credentials });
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

    if (payload.id) await this._removalEnded(accountId);
    this._removedHere.delete(accountId); // first: a removed account's sign-in is not stored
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
    refuseOwnAccess(payload);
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

    // Not kept, not so here either: what this call changed goes back, and only that. Others may change the account meanwhile.
    const undo = [];
    const set = (target, key, value) => {
      const had = Object.hasOwn(target, key), before = target[key];
      target[key] = value;
      undo.unshift(() => { if (target[key] !== value) return; if (had) target[key] = before; else delete target[key]; });
    };
    if (label !== undefined) set(acc, "label", String(label).trim());
    if (scope !== undefined) {
      const normalized = normalizeScope(scope, Scope.USER);
      if (normalized === Scope.GROUP || normalized === Scope.ORGANIZATION) {
        for (const back of undo) back();
        throw new Error(`Scope '${normalized}' is not supported.`);
      }
      set(acc, "scope", normalized);
    }
    if (isDefault !== undefined) set(acc, "isDefault", Boolean(isDefault));
    if (paused !== undefined) {
      set(acc, "paused", Boolean(paused));
      set(acc, "health", acc.paused ? "paused" : "connected");
    }
    if (services) {
      for (const [key, val] of Object.entries(services)) {
        if (acc.services[key]) set(acc.services, key, { ...acc.services[key], ...val });
      }
    }
    if (agentAccess) {
      set(acc, "agentAccess", {
        enabled: agentAccess.enabled !== undefined ? Boolean(agentAccess.enabled) : (acc.agentAccess?.enabled ?? true),
        services: Array.isArray(agentAccess.services) ? agentAccess.services : (acc.agentAccess?.services || [])
      });
    }
    if (config && typeof config === "object") {
      const forbiddenKeys = new Set(["apiKey", "key", "secret", "password", "token", "accessToken", "refreshToken", "clientSecret", "secretAccessKey", "applicationKey"]);
      for (const [k, v] of Object.entries(config)) {
        if (!forbiddenKeys.has(k)) set(acc.config, k, v);
      }
    }

    set(acc, "updatedAt", new Date().toISOString());
    try {
      await this._saveAccounts();
    } catch (error) {
      for (const back of undo) back();
      throw error;
    }
    return this.getAccount(accountId);
  }

  /** Whose account the provider says this is now (a WhatsApp account may be linked with another number). `connected`: false when it was cut off again since it said so. */
  async setProviderIdentity(accountId, { username, displayName, connected = true }) {
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);
    if (username) acc.username = String(username);
    if (displayName) acc.displayName = String(displayName);
    if (connected && HOLDS_CONNECTION.has(acc.providerId)) acc.connection = { state: "connected", lastConnectedAt: new Date().toISOString() };
    acc.updatedAt = new Date().toISOString();
    await this._saveAccounts();
  }

  /**
   * The provider's connection ended: "disconnected" (it comes back by itself) or "logged_out" (the person has to link it
   * again). Kept beside `health`, which says whether the account is in use and so decides what connects at a start.
   */
  async setConnection(accountId, state) {
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);
    const before = acc.connection || {};
    // Trying again after it was unlinked ends as "disconnected" too; it stays unlinked until it connects.
    if (before.state !== "logged_out") acc.connection = { state, lastConnectedAt: before.state === "connected" ? new Date().toISOString() : before.lastConnectedAt || null };
    await this._saveAccounts();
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
      } else if (isPrivacyError(error)) {
        this.log.warn(`Connection test for ${accountId} refused: ${error.message}`, { cause: error.cause?.code || error.cause?.message });
        return { healthy: false, status: error.code, message: error.code, services: {} };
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
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);
    const signal = await sessionConnectivity(this.appServer);
    const connectivity = isOffline(signal) ? signal : { state: this._networkState };
    // What holds a connection of its own (WhatsApp) is kept up to date over it; there is nothing to ask for.
    const provider = HOLDS_CONNECTION.has(acc.providerId) ? null : accountProviderRegistry.getProvider(acc.providerId);
    const result = await syncAccountNow({ account: readOnlyCopy(acc), provider, appServer: this.appServer, connectivity, log: this.log, only: serviceType || null });
    // The time of a sync is only kept for one that was made.
    if (!result.success || result.status) return result;
    acc.lastSyncTime = new Date().toISOString();
    acc.updatedAt = acc.lastSyncTime;
    await this._saveAccounts();
    return { ...result, timestamp: acc.lastSyncTime };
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
        baseDir = idPath(path.join(this.baseRunDir, `user_${targetUid}`), jId);
      } else {
        baseDir = idPath(`/run/user/${targetUid}/appmage/storage`, jId);
      }
    } else {
      if (this.baseRunDir) {
        baseDir = idPath(path.join(this.baseRunDir, "device"), jId);
      } else {
        baseDir = idPath("/run/appmage/storage", jId);
      }
    }

    // Only ever in the private runtime folder: no other place is a substitute for a file with a password in it.
    await fs.promises.mkdir(baseDir, { recursive: true, mode: 0o700 });

    const configPath = path.join(baseDir, "rclone.conf");
    const envPath = path.join(baseDir, "credentials.env"); // protected-place: in /run, for one rclone job, gone with it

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
      throw Object.assign(new Error(`Cannot remove account ${accountId}: Active storage dependencies exist (${details}). Use --force to proceed.`), { code: "ACCOUNT_IN_USE" });
    }
    // Not even by force: files that wait for their upload would be lost with the sign-in.
    if (deps.drives.length) {
      const storage = await this.appServer.getService("StorageAccountService");
      for (const drive of deps.drives) await storage.refuseWhileUploading?.(drive.driveId);
    }

    // Not even by force either: only a person's yes to this many (AccountRpc.accountRemoval says how many) loses them.
    const agreed = options.loseUnsent;
    if (agreed !== undefined && currentActor()) throw losesUnsentError();
    // From this count on no app takes a change for the account: it would be lost without having been named.
    this._leaving.set(accountId, (this._leaving.get(accountId) || 0) + 1);
    try { return await this._removeCounted(accountId, acc, agreed, deps); } finally {
      const others = this._leaving.get(accountId) - 1;
      if (others) this._leaving.set(accountId, others); else this._leaving.delete(accountId);
    }
  }

  /** Whether the account is being removed at this moment; false again when the removal was refused. */
  isBeingRemoved(accountId) { return this._leaving.has(accountId); }

  /** For every app, where a change for an account begins (accounts/accountRemoval.js). */
  refuseWhileRemoving(accountId) { if (this.isBeingRemoved(accountId)) throw accountBeingRemovedError(accountId); }

  async _removeCounted(accountId, acc, agreed, deps) {
    const unsent = await this.unsentOf(accountId);
    if (unsent.unknown.length ? agreed !== "unknown" : unsent.count > (Number.isInteger(agreed) ? agreed : 0)) {
      const apps = Object.entries(unsent.apps).map(([app, count]) => `${app}: ${count}`).join(", ");
      const how = unsent.unknown.length ? `${unsent.unknown.join(", ")} can't say just now whether changes were never sent to the account; they would be lost` : `Changes that were never sent to the account would be lost (${apps})`;
      throw Object.assign(new Error(`${how}. Nothing was removed. The person decides: in Settings › Online Accounts, Remove asks them and can send the changes first; in their own terminal, --lose-unsent ${unsent.unknown.length ? "unknown" : unsent.count} is their yes. The Assistant can't give it.`), { code: "UNSENT_CHANGES", unsent });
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

    const left = await this._whileRemoving(accountId, async () => {
      // Noted first, so that a removal that is cut off is finished at the next start. Without room for the note the data still goes.
      await this._removals()?.add(accountId).catch((error) => this.log?.warn?.("The removal of an account could not be noted", { code: error?.code, error: error?.message }));
      this._accounts.delete(accountId);
      this._removedHere.add(accountId);
      await this._saveAccounts();
      if (acc.scope !== Scope.DEVICE) await nameDeleted(this.appServer, "accounts", [accountId], this.log);
      this.appServer?.io?.emit("online-accounts-changed", { action: "removed", accountId });
      this.appServer?.getEventManager?.()?.fireLocal?.("online-accounts-changed", { action: "removed", accountId });
      // Only now: the removal is written down, so nothing goes of an account that is still there after all.
      return this._forgetData(accountId);
    });
    return { success: true, dependenciesAffected: deps.totalCount, ...(left.length ? { finishesLater: left } : {}) };
  }

  /** What is lost when this account is removed: changes made here that it doesn't have yet (AccountData.js). */
  async removalOf(accountId) {
    const acc = this._accounts.get(accountId);
    if (!acc || !this._isVisibleToCurrentCaller(acc)) throw new Error(`Account not found: ${accountId}`);
    const signal = await sessionConnectivity(this.appServer).catch(() => null);
    const online = signal ? !isOffline(signal) : this._networkState === "available";
    const unsent = await this.unsentOf(accountId);
    const canSend = Boolean(online && !acc.paused && (unsent.count || unsent.unknown.length) && await this._answersNow(accountId));
    return { unsent, canSend };
  }

  /** Whether the account's server answers and takes the sign-in just now; what the list says of it can be hours old. */
  async _answersNow(accountId) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 10_000); });
    try { return await Promise.race([this.testConnection(accountId).then((result) => result?.healthy === true, () => false), late]); } finally { clearTimeout(timer); }
  }

  unsentOf(accountId) { return unsentChanges(async (name) => this.appServer?.getService?.(name), accountId, this.log); }

  /** The accounts whose data is not all gone yet, beside the list of accounts; null where that is no file. */
  _removals() {
    let folder = null;
    try {
      const user = this._getAuthenticatedUser();
      folder = this.configService?.getSettings ? this.configService.getCurrentUserConfigDir?.(user) : path.dirname(this._getAccountsFilePath(user));
    } catch { /* nobody is signed in */ }
    return folder ? new RemovedAccounts(path.join(folder, REMOVALS)) : null;
  }

  /** The sign-in and the data of a removed account; the note stays while something is left. @returns {Promise<string[]>} what is left */
  async _forgetData(accountId) {
    const signIn = await this.removeCredentials(accountId) === true ? [] : ["Sign-in"];
    const left = [...signIn, ...await forgetAccountData(async (name) => this.appServer?.getService?.(name), accountId, this.log)];
    if (!left.length) await this._removals()?.drop(accountId).catch((error) => this.log?.warn?.("The note about a removed account could not be taken out", { error: error?.message }));
    return left;
  }

  _whileRemoving(accountId, work) {
    const run = work().finally(() => { if (this._removing.get(accountId) === run) this._removing.delete(accountId); });
    this._removing.set(accountId, run);
    return run;
  }

  /**
   * Before an account comes back with the id it had (from the person's other computers): its removal here ends first, else that
   * would take the new sign-in and calendars, or a change the person agreed to lose would be sent after all.
   */
  async _removalEnded(accountId) {
    await this._removing.get(accountId)?.catch(() => {});
    if (!this._removedHere.has(accountId) || !(await this._removals()?.list() || []).includes(accountId)) return;
    const left = (await this._whileRemoving(accountId, () => this._forgetData(accountId))).filter((what) => what !== "Sign-in"); // the new one takes its place
    if (left.length) throw Object.assign(new Error(`This account was removed here and its data is not all gone yet (${left.join(", ")}). Try again later.`), { code: "REMOVAL_NOT_FINISHED" });
    await this._removals()?.drop(accountId);
  }

  /** Goes on with removals that were cut off. Only what a person removed: an account that is merely missing keeps everything. */
  async _finishRemovals() {
    for (const accountId of await this._removals()?.list() || []) {
      if (this._accounts.has(accountId)) await this._removals().drop(accountId); // it was not removed in the end, or was added again
      else if (this._removedHere.has(accountId) && !this._removing.has(accountId)) await this._whileRemoving(accountId, () => this._forgetData(accountId));
    }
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
    this._limitCliOnboarding(accountId);

    return {
      onboardingId: accountId,
      providerId,
      status: "authenticating",
      authSession
    };
  }

  /** A sign-in nobody finishes ends by itself, and its half-made profile with it. */
  _limitCliOnboarding(onboardingId) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      this.cancelCliOnboarding(onboardingId).catch((error) => this.log?.warn?.("An expired CLI sign-in was not cleaned up", { error: error?.message }));
    }, this.signInTtlMs);
    session.timer.unref?.();
  }

  /** "authenticating", "ready", or "expired": the time limit is over, it was cancelled, or this server started anew. */
  async checkCliOnboarding(onboardingId) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) return { onboardingId, status: "expired" };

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

    if (this._pendingCliOnboardings.get(onboardingId) !== session) throw Object.assign(new Error("The sign-in was ended."), { code: "SIGN_IN_EXPIRED" });
    clearTimeout(session.timer); // from here on its profile belongs to the account, and a cancel comes too late
    session.saving = true;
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
    }).catch((error) => { session.saving = false; this._limitCliOnboarding(onboardingId); throw error; });
    this._pendingCliOnboardings.delete(onboardingId);
    return account;
  }

  async cancelCliOnboarding(onboardingId) {
    const session = this._pendingCliOnboardings.get(onboardingId);
    if (!session) return { cancelled: !this._accounts.has(onboardingId) };
    if (session.saving) return { cancelled: false, onboardingId };

    clearTimeout(session.timer);
    this._pendingCliOnboardings.delete(onboardingId);
    const cliRuntime = await this.appServer?.getService?.("CliRuntimeManager");
    await cliRuntime?.removeProfile?.(session.providerId, onboardingId);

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

    // A sign-in that can't work is not started: the provider would refuse an app it doesn't know, in words nobody understands.
    const unavailable = payload.clientId ? null : provider.unavailableReason?.();
    if (unavailable) throw Object.assign(new Error(unavailable.text), { code: unavailable.code });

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
    const envClientSecret = serverSecret(`APPMAGE_${providerId.toUpperCase()}_CLIENT_SECRET`);
    const clientId = payload.clientId || envClientId || provider.clientId || authSpec.clientId || "appmage-os-desktop";
    const clientSecret = payload.clientSecret || envClientSecret || provider.clientSecret || authSpec.clientSecret || "";
    if (authSpec.requiresClientSecret && !clientSecret && !this.appServer?.isTestEnvironment) {
      throw new Error(`${provider.name} sign-in is not configured on this device. An administrator must provision APPMAGE_${providerId.toUpperCase()}_CLIENT_SECRET in /etc/appmage/online-accounts.env and restart the user session service.`);
    }

    // Do not bind a callback port until provider application credentials
    // have passed preflight. A failed preflight must leave no stale listener.
    const loopbackPort = await this._startLoopbackServer(7071);
    const effectiveRedirectUri = redirectUri || `http://${authSpec.redirectHost || "127.0.0.1"}:${loopbackPort}/auth/callback/oauth`;

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: effectiveRedirectUri,
      response_type: "code",
      scope: allScopes.join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      access_type: "offline",
      prompt: authSpec.prompt || "consent"
    });

    const fullAuthUrl = `${authSpec.authUrl}?${params.toString()}`;

    const sessionData = {
      state,
      providerId,
      codeVerifier,
      redirectUri: effectiveRedirectUri,
      clientId,
      ownClientId: Boolean(payload.clientId),
      clientSecret,
      ownerUid: this._getCurrentOwnerUid(),
      ownerId: this._getCurrentOwnerId(),
      createdAt: Date.now()
    };
    this._pendingOAuthSessions.set(state, sessionData);
    this._oauthFlowResults.set(state, { status: "waiting", providerId, updatedAt: Date.now() });
    sessionData.timer = setTimeout(() => this._endOAuthFlow(state, "expired"), this.signInTtlMs);
    sessionData.timer.unref?.();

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
        if (refuseOtherHosts(req, res)) return;
        const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
        if (req.method === "GET" && parsedUrl.pathname === "/auth/callback/oauth") {
          const code = parsedUrl.searchParams.get("code");
          const state = parsedUrl.searchParams.get("state");
          const error = parsedUrl.searchParams.get("error");
          // Only a sign-in this process started, and not yet used: anything else changes nothing here.
          if (!this._pendingOAuthSessions.has(state)) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(this._oauthCallbackPage(false));
            return;
          }
          try {
            await this.completeOAuthFlow({ code, state, error });
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(this._oauthCallbackPage(true));
            this.log?.info?.("Online account sign-in completed");
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(this._oauthCallbackPage(false));
            this.log?.warn?.("Online account sign-in was not finished", { code: err?.code });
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

  _closeLoopbackServer() {
    this._loopbackServer?.close();
    this._loopbackServer = null;
    this._loopbackPort = null;
  }

  _oauthCallbackPage(success) {
    const title = success ? "Authentication Successful" : "Authentication Failed";
    const message = success
      ? "Your account was connected. You can close this tab and return to AppMageOS."
      : "AppMageOS could not finish connecting your account. Return to Settings for details.";
    return `<!DOCTYPE html><html><head><title>${title}</title></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0f172a;color:#f8fafc"><h2>${title}</h2><p>${message}</p></body></html>`;
  }

  /** A waiting sign-in ends without an account: "expired", "cancelled" or "failed" (with why, as a code). True if it was still going on. */
  _endOAuthFlow(state, status, code = null) {
    clearTimeout(this._pendingOAuthSessions.get(state)?.timer);
    this._pendingOAuthSessions.delete(state);
    if (!this._pendingOAuthSessions.size) this._closeLoopbackServer();
    if (this._oauthFlowResults.get(state)?.status !== "waiting") return false;
    this._noteOAuthResult(state, { status, ...(code ? { code } : {}) });
    // Whoever cancelled it knows; otherwise the window that waits is told.
    if (status !== "cancelled") this.appServer?.io?.emit?.("account:oauth-failed", { state, status, code: code || status });
    return true;
  }

  _noteOAuthResult(state, result) {
    this._oauthFlowResults.set(state, { ...result, updatedAt: Date.now() });
    for (const [old, { status }] of this._oauthFlowResults) {
      if (this._oauthFlowResults.size <= ENDED_SIGN_INS) break;
      if (status !== "waiting") this._oauthFlowResults.delete(old);
    }
  }

  /** The person doesn't want to go on: the listener closes, and an answer that still comes adds no account. Too late (false) once the account is being saved. */
  cancelOAuthFlow(state) {
    if (this._savingSignIns.has(state)) return { cancelled: false };
    return { cancelled: this._endOAuthFlow(state, "cancelled") };
  }

  checkOAuthFlow(state) {
    const result = this._oauthFlowResults.get(state);
    if (result) return { ...result };
    if (this._pendingOAuthSessions.has(state)) return { status: "waiting" };
    return { status: "expired" };
  }

  /** The provider's answer to a sign-in. Fails with a code ("denied", "expired", a network problem, "failed"); the provider's own words go to the log only. */
  async completeOAuthFlow(payload = {}) {
    const { state } = payload;
    // Sign-ins live in this process only, and each one is used once.
    const session = this._pendingOAuthSessions.get(state);
    clearTimeout(session?.timer);
    this._pendingOAuthSessions.delete(state);
    if (!this._pendingOAuthSessions.size) this._closeLoopbackServer();
    const failure = (code) => Object.assign(new Error("The sign-in didn't finish."), { code });
    if (!session) throw failure("expired");
    let account;
    try {
      account = await this._finishOAuthFlow(session, payload);
    } catch (error) {
      const code = ACCESS_REFUSED.has(payload.error || error.oauthError) ? "denied" : isNetworkFailure(error) ? networkProblem(await sessionConnectivity(this.appServer)) : "failed";
      this.log?.warn?.("Online account sign-in failed", { providerId: session.providerId, code, error: error?.message });
      this._endOAuthFlow(state, "failed", code);
      throw failure(code);
    }
    this._noteOAuthResult(state, { status: "completed" });
    this.appServer?.io?.emit?.("account:oauth-completed", { account, providerId: session.providerId, state });
    return account;
  }

  async _finishOAuthFlow(session, { code, state, error }) {
    if (error) throw new Error(`OAuth error: ${String(error).slice(0, 200)}`);

    const provider = accountProviderRegistry.getProvider(session.providerId);
    if (!provider) throw new Error(`Provider not found: ${session.providerId}`);

    let userInfo = { email: "", name: "", picture: "" };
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
      body: tokenParams.toString(),
      signal: AbortSignal.timeout(SIGN_IN_REQUEST_MS)
    });

    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      let oauthError = null;
      try { oauthError = JSON.parse(text).error; } catch { /* not the provider's answer */ }
      throw Object.assign(new Error(`Token exchange failed (${tokenRes.status}): ${text}`), { oauthError });
    }

    const tokens = await tokenRes.json();

    if (authSpec.userInfoUrl && tokens.access_token) {
      try {
        const userRes = await fetch(authSpec.userInfoUrl, {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
          signal: AbortSignal.timeout(SIGN_IN_REQUEST_MS)
        });
        if (userRes.ok) {
          userInfo = await userRes.json();
        }
      } catch (err) {
        this.log?.warn?.(`UserInfo fetch error: ${err.message}`);
      }
    }

    const email = userInfo.email || userInfo.mail || userInfo.userPrincipalName || "";
    // Without its address the account could neither be told from another one nor send a mail.
    if (!email) throw new Error("The account's address could not be read. Try again.");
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
        scope: tokens.scope,
        // A renewal must name the app registration of the sign-in: one of the person's own, or ours without a secret, whose id can
        // change with an update. Then only new sign-ins use the new one.
        ...(session.ownClientId || !session.clientSecret ? { clientId: session.clientId } : {})
      }
    };

    if (this._oauthFlowResults.get(state)?.status === "cancelled") throw new Error("Cancelled while the provider answered");
    // addAccount announces it ("online-accounts-changed", added) in the owner's session.
    this._savingSignIns.add(state);
    try { return await this.addAccount({ ...accountPayload, ownerUid: session.ownerUid, ownerId: session.ownerId }); }
    finally { this._savingSignIns.delete(state); }
  }
}
