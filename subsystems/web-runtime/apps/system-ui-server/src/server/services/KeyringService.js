import { sessionOwner } from "../helpers/session-owner.js";
import { protectedStore } from "../helpers/user-data-paths.js";
import { BaseService, endsIn, hasEnded, sinceStart, writeAtomic, writeJsonAtomic, readJsonSafe, withFileLock, savedOrInPlace } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { decodeSecret, encodeSecret, openTransferSession, SecretTransferError } from "../helpers/secret-transfer.js";
import { verifyOwnPassword } from "../helpers/own-password.js";
import { SealedKeyFile } from "../helpers/sealed-key-file.js";
import { currentActor, actorFrom, humanOnlyError } from "../helpers/agent-actor.js";
import { SessionPresenceSource } from "../ai/notify/SessionPresenceSource.js";
import { addressChanged, linkOlderEntries, linkToSite, sameLogin } from "../helpers/saved-login.js";
import { compareLogins, readLoginFile } from "../helpers/login-import.js";

const BOX_KEYRING = Symbol("box-keyring");
const boxActions = new Set(["open_session", "read_alias", "search_all", "search_collection", "get_secrets",
  "get_secret", "create_item", "set_secret", "delete_item", "lock", "unlock", "sync"]);

const ITERATIONS = 100000;
const KEY_LEN = 32; // 256 bits
const DIGEST = "sha256";

// v0.1.0 shipped one fixed default.key in /etc/skel, so every account created
// on 0.1.0 shares a publicly known default-keyring key. Identified by the
// SHA-256 of its trimmed hex text, never by value. Accounts holding it are
// rotated to a fresh random key on keyring start (rotateLeakedDefaultKey).
export const LEAKED_DEFAULT_KEY_SHA256 = new Set([
  "d702764c7e2775e126a6327c904beaabb77fd9b3e995b8af3538e64bcc26577c"
]);

const refusal = (code, message = code) => Object.assign(new Error(message), { code });
const fromHome = file => String(file || "").replace(/^~(?=$|\/)/u, os.homedir());

export default class KeyringService extends BaseService {
  static SECRET_ON_SCREEN_MS = 45_000; // a reveal hides itself after 30 s; a little slack
  static IMPORT_HOLD_MS = 5 * 60_000; // how long a read import file waits for the person's yes
  static REVEAL_GRACE_MS = 120_000; // after the person types their own login password, one Wallet window may show/copy for 2 minutes

  constructor(appServer, config = {}, scope) {
    super(appServer, config);
    this.unlockedDatabases = new Map(); // path -> decrypted data JSON
    this.databaseKeys = new Map(); // path -> encryption key (Buffer)
    this.activePrompts = new Map(); // promptId -> Promise resolver
    this.promptCounter = 1;
    this.registeredKeyrings = [];

    if (scope === BOX_KEYRING) return;
    this.boxKeyrings = new Map();
    this.keyringReady = this.initKeyrings().catch(err => {
      this.log.error("Failed to initialize keyring subsystem:", err.message);
    });
  }

  async onServerStart() {
    await this.keyringReady;
    if (!this.keyringDir) await this.initKeyrings();
  }

  /**
   * Start-up, done once per session: callers (UserAccountService.getCredentials
   * on every account, Secret Service, boxes) all await the same promise. The
   * sealed default key is opened by systemd-creds, about 2 s on a TPM, so it
   * must never run per call. A start that found no user yet (failing closed)
   * may be tried again. Afterwards only the default keyring's unlock is
   * checked, which is free while it stays unlocked.
   */
  initKeyrings() {
    const lockEpoch = this.lockEpoch || 0; // a lock after this call is not undone by it
    if (!this.keyringsStarted) {
      this.keyringsStarted = this.setupKeyrings().finally(() => {
        if (!this.keyringDir) this.keyringsStarted = null;
      });
    }
    return this.keyringsStarted.then(() => ((this.lockEpoch || 0) === lockEpoch ? this.autoUnlockDefault() : undefined));
  }

  // Ensure config directory exists and initialize default.db
  async setupKeyrings() {
    try {
      this.identity = this.identity || await this.appServer?.getService?.("OSIdentityService");
      let user = null;
      if (this.identity) {
        try {
          user = this.identity.getCurrentUser({ allowFallback: false });
        } catch { // the first need for a password came from work in the background
          const owner = sessionOwner();
          try { if (owner) user = this.identity.resolveUserByUid(owner.uid); } catch { /* fails closed below */ }
        }
      }

      let configHome = process.env.XDG_CONFIG_HOME;
      if (!configHome && user?.home) {
        configHome = path.join(user.home, ".config");
      }
      if (!configHome) {
        if (!user && process.env.NODE_ENV !== "test") {
          this.log.warn("No authenticated user context for Keyring; skipping user keyring initialization (failing closed)");
          return;
        }
        configHome = path.join(os.homedir(), ".config");
      }

      this.keyringDir = protectedStore("keyring", [], { XDG_CONFIG_HOME: configHome });
      await fs.mkdir(this.keyringDir, { recursive: true, mode: 0o700 });
      if (user && this.identity?.chownToUser) {
        try { this.identity.chownToUser(this.keyringDir, user); } catch {}
      }

      this.settingsPath = path.join(this.keyringDir, "settings.json");
      let settings = await readJsonSafe(this.settingsPath, { keyrings: [] }, { quarantineCorrupt: true, logger: this.log });
      if (!settings || !Array.isArray(settings.keyrings)) {
        settings = { keyrings: [] };
      }

      const defaultDbPath = path.join(this.keyringDir, "default.db");
      const defaultKeyPath = path.join(this.keyringDir, "default.key");

      // Verify if default.db is in settings
      // (one that was taken off the list and added again is there without its mark, and nothing opened it any more)
      if (!settings.keyrings.some(k => k.isDefault)) {
        const listed = settings.keyrings.find(k => k.path === defaultDbPath);
        if (listed) listed.isDefault = true;
        else settings.keyrings.push({ name: "Default Keyring", path: defaultDbPath, isDefault: true });
        await savedOrInPlace(writeJsonAtomic(this.settingsPath, settings, { mode: 0o600 }));
      }

      this.registeredKeyrings = settings.keyrings;

      await this.initializeDefault(defaultDbPath, defaultKeyPath);
    } catch (err) {
      this.log.error("Failed to initialize keyring subsystem:", err.message);
    }
  }

  async initializeDefault(defaultDbPath, defaultKeyPath) {
    // The key is stored sealed for this user on this machine, never as
    // plain text beside the database (SealedKeyFile).
    const keyFile = this.keyFile(defaultKeyPath);
    if (!await keyFile.exists()) {
      this.log.info("Generating transparent session key for default keyring");
      await savedOrInPlace(keyFile.write(crypto.randomBytes(KEY_LEN).toString("hex"))); // a new key: nothing older depends on it
    } else {
      // Only a plaintext v0.1.0 key can be the leaked one; rotate it before sealing.
      await this.rotateLeakedDefaultKey(defaultKeyPath, defaultDbPath);
    }

    // Initialize empty default.db if not exists
    let hasDefaultDb = false;
    try {
      await fs.access(defaultDbPath);
      hasDefaultDb = true;
    } catch {}

    if (!hasDefaultDb) {
      this.log.info("Initializing empty default keyring database");
      const keyHex = await keyFile.read();
      const key = Buffer.from(keyHex, "hex");
      const initialData = { version: 1, items: [] };
      const encrypted = this.encryptData(initialData, key);
      await savedOrInPlace(writeJsonAtomic(defaultDbPath, encrypted, { mode: 0o600 }));
    }

    // Auto-unlock default database
    await this.autoUnlockDefault();
  }

  async boxDirectory(id) {
    await this.keyringReady;
    if (!this.keyringDir || typeof id !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error("Invalid Box keyring");
    return path.join(this.keyringDir, "boxes", id);
  }

  // Only the session daemon supplies the scope, outside the guest's D-Bus arguments.
  // Each instance has independent keys, maps and a fixed registry. It has no access
  // to host aliases, prompt surfaces, settings or the desktop event emitter.
  async boxSecrets(id, payload) {
    if (!boxActions.has(payload?.action)) return { success: false, error: "Unsupported Box keyring action" };
    const directory = await this.boxDirectory(id);
    return withFileLock(directory, async () => {
      let service = this.boxKeyrings.get(id);
      if (!service) {
        service = new KeyringService(null, {}, BOX_KEYRING);
        service.keyringDir = directory;
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const file = path.join(directory, "default.db");
        service.registeredKeyrings = [{ name: "Box", path: file, isDefault: true }];
        await service.initializeDefault(file, path.join(service.keyringDir, "default.key"));
        if (!service.unlockedDatabases.has(file)) throw new Error("Box keyring unavailable");
        this.boxKeyrings.set(id, service);
      }
      if (payload.action === "sync") return service.syncSecrets();
      if (payload.action === "create_item" && !service.unlockedDatabases.size)
        return { success: false, error: "Collection is locked" };
      if (payload.action === "unlock" && payload.objects?.some(p => p === "/org/freedesktop/secrets/collection/default" ||
          p.startsWith("/org/freedesktop/secrets/collection/default/item/"))) {
        await service.autoUnlockDefault();
      }
      return service.handleDbusAction({ ...payload, prompt: false });
    });
  }

  async releaseBoxSecrets(id, remove = false) {
    const directory = await this.boxDirectory(id);
    return withFileLock(directory, async () => {
      this.boxKeyrings.delete(id);
      if (remove) await fs.rm(directory, { recursive: true, force: true });
    });
  }

  scheduleDefaultUnlockRetry(delayMs = 15_000) {
    this.defaultUnlockRetries = (this.defaultUnlockRetries || 0) + 1;
    if (this.defaultUnlockRetries > 8 || this.defaultUnlockTimer) return;
    this.defaultUnlockTimer = setTimeout(() => {
      this.defaultUnlockTimer = null;
      this.autoUnlockDefault();
    }, delayMs);
    this.defaultUnlockTimer.unref?.();
  }

  keyFile(keyPath) {
    return new SealedKeyFile(keyPath, { log: this.log });
  }

  /**
   * Opens the default keyring with its sealed key, at most once while it stays
   * unlocked: returns at once when it is already open, when its key was sealed
   * elsewhere, or while a retry is scheduled; concurrent callers share one
   * systemd-creds run. A lock during the run discards its result. `force` (the
   * person pressing Unlock) tries again even after the retries gave up.
   */
  autoUnlockDefault({ force = false } = {}) {
    const defaultDb = this.registeredKeyrings?.find(k => k.isDefault);
    if (!defaultDb || this.unlockedDatabases.has(defaultDb.path) || this.defaultUnavailable) return Promise.resolve();
    if (!force && (this.defaultUnlockTimer || (this.defaultUnlockRetries || 0) > 8)) return Promise.resolve();
    if (!this.defaultUnlocking) {
      this.defaultUnlocking = this.unlockDefaultWithKey(defaultDb).finally(() => { this.defaultUnlocking = null; });
    }
    return this.defaultUnlocking;
  }

  async unlockDefaultWithKey(defaultDb) {
    const lockEpoch = this.lockEpoch || 0;
    try {
      const defaultKeyPath = path.join(this.keyringDir, "default.key");
      let canUnlock = false;
      try {
        await fs.access(defaultDb.path);
        canUnlock = true;
      } catch {}
      let keyHex = null;
      if (canUnlock) {
        try {
          keyHex = await this.keyFile(defaultKeyPath).read();
          this.defaultUnavailable = false;
          this.defaultUnlockRetries = 0;
        } catch (err) {
          if (err.code !== "SEALED_ELSEWHERE") {
            // The credential service is not answering yet (early login,
            // timeout). Not a reason to offer a new keyring: try again.
            this.log.warn("Default keyring key not opened yet; retrying", { error: err.message });
            this.scheduleDefaultUnlockRetry();
            return;
          }
          // Sealed for another computer or a previous installation (a home
          // restored from backup). Say so in Wallet instead of failing silently.
          this.defaultUnavailable = true;
          this.log.warn("Default keyring key cannot be opened on this computer", { error: err.message });
          this.emitKeyringsChanged();
          return;
        }
      }

      if (keyHex) {
        const key = Buffer.from(keyHex, "hex");
        await this.itemChanges?.get(defaultDb.path); // a change still being written: read the file after it
        const encryptedObj = await readJsonSafe(defaultDb.path, null, { logger: this.log });
        if (encryptedObj) {
          const decrypted = this.decryptData(encryptedObj, key);
          if ((this.lockEpoch || 0) !== lockEpoch) return; // locked while opening: stay locked
          decrypted.items = linkOlderEntries(decrypted.items || []);
          this.unlockedDatabases.set(defaultDb.path, decrypted);
          this.databaseKeys.set(defaultDb.path, key);
          this.log.info("Default keyring unlocked transparently");
        }
      }
    } catch (err) {
      this.log.error("Transparent auto-unlock of default keyring failed:", err.message);
    }
  }

  // Replace a known-leaked default key (see LEAKED_DEFAULT_KEY_SHA256) with a
  // fresh random key, re-encrypting default.db. Crash-safe: the new key is
  // staged as default.key.rotating, the database is rewritten, and only then
  // is the staged key renamed over default.key. A leftover staged key is
  // completed if the database already decrypts with it, otherwise discarded.
  async rotateLeakedDefaultKey(defaultKeyPath, defaultDbPath) {
    const pendingPath = `${defaultKeyPath}.rotating`;
    const readKeyText = async filePath => {
      try {
        return (await fs.readFile(filePath, "utf8")).trim();
      } catch (err) {
        if (err.code === "ENOENT") return null;
        throw err;
      }
    };
    const tryDecrypt = (encryptedObj, keyHex) => {
      try {
        return this.decryptData(encryptedObj, Buffer.from(keyHex, "hex"));
      } catch {
        return undefined;
      }
    };

    return withFileLock(defaultKeyPath, async () => {
      const encrypted = await readJsonSafe(defaultDbPath, null, { logger: this.log });
      const pendingHex = await readKeyText(pendingPath);
      if (pendingHex) {
        if (!encrypted || tryDecrypt(encrypted, pendingHex) !== undefined) {
          await fs.rename(pendingPath, defaultKeyPath);
          this.log.warn("Completed an interrupted rotation of the default keyring key");
          return true;
        }
        await fs.rm(pendingPath, { force: true });
      }

      const currentHex = await readKeyText(defaultKeyPath);
      if (!currentHex) return false;
      const digest = crypto.createHash("sha256").update(currentHex).digest("hex");
      if (!LEAKED_DEFAULT_KEY_SHA256.has(digest)) return false;

      let data;
      if (encrypted) {
        data = tryDecrypt(encrypted, currentHex);
        if (data === undefined) {
          this.log.error("Default keyring key is the leaked v0.1.0 key but default.db does not decrypt with it; left unchanged");
          return false;
        }
      }

      const newHex = crypto.randomBytes(KEY_LEN).toString("hex");
      // Both saves here must be confirmed: the next step gives up the other key. An error leaves the staged key, and the
      // next start completes or discards it.
      await writeAtomic(pendingPath, newHex, { mode: 0o600 });
      if (encrypted) {
        await writeJsonAtomic(defaultDbPath, this.encryptData(data, Buffer.from(newHex, "hex")), { mode: 0o600 });
      }
      await fs.rename(pendingPath, defaultKeyPath);
      this.log.warn("Rotated the default keyring key shipped in v0.1.0 and re-encrypted the default keyring");
      return true;
    });
  }

  // Encryption helper
  encryptData(dataJson, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    let ciphertext = cipher.update(JSON.stringify(dataJson), "utf8", "hex");
    ciphertext += cipher.final("hex");
    const tag = cipher.getAuthTag();

    return {
      version: 1,
      iv: iv.toString("hex"),
      tag: tag.toString("hex"),
      ciphertext: ciphertext
    };
  }

  // Decryption helper
  decryptData(encryptedObj, key) {
    const iv = Buffer.from(encryptedObj.iv, "hex");
    const tag = Buffer.from(encryptedObj.tag, "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    
    let decrypted = decipher.update(encryptedObj.ciphertext, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return JSON.parse(decrypted);
  }

  deriveKeyFromPassphrase(passphrase, salt) {
    return crypto.pbkdf2Sync(passphrase, salt, ITERATIONS, KEY_LEN, DIGEST);
  }

  // Core Service API
  async getDatabases() {
    // Routine read (every Keyring/Settings open): debug only, and no home paths (logging standard).
    this.log.debug?.("getDatabases", { registered: this.registeredKeyrings.length, unlocked: this.unlockedDatabases.size });
    return this.registeredKeyrings.map(k => ({
      name: k.name,
      path: k.path,
      isDefault: !!k.isDefault,
      locked: !this.unlockedDatabases.has(k.path),
      ...(k.isDefault ? { opensWithoutPassphrase: true } : {}),
      ...(k.isDefault && this.defaultUnavailable ? { unavailableHere: true } : {})
    }));
  }

  /**
   * Start a new, empty default keyring when its key cannot be opened on this
   * computer. Nothing is deleted: the old database and its sealed key are kept
   * beside it with a "not-opened" suffix, and open again if moved back to the
   * computer they were sealed on. Human-only.
   */
  async resetUnavailableDefault({ actor = null } = {}) {
    this.refuseAgent("KeyringRpc.resetUnavailableDefault", actor);
    const defaultDb = this.registeredKeyrings.find(k => k.isDefault);
    if (!defaultDb || !this.defaultUnavailable) return { success: false, code: "NOT_UNAVAILABLE" };
    const keyPath = path.join(this.keyringDir, "default.key");
    const suffix = `not-opened-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const kept = [];
    await withFileLock(keyPath, async () => {
      for (const file of [defaultDb.path, `${keyPath}.cred`, keyPath]) {
        try {
          await fs.rename(file, `${file}.${suffix}`);
          kept.push(path.basename(`${file}.${suffix}`));
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
    });
    this.unlockedDatabases.delete(defaultDb.path);
    this.databaseKeys.delete(defaultDb.path);
    this.defaultUnavailable = false;
    await this.initializeDefault(defaultDb.path, keyPath);
    this.log.info("Started a new default keyring; the unopened one was kept", { kept });
    this.emitKeyringsChanged();
    return { success: true, kept };
  }

  async createDatabase({ name, path: typedPath, passphrase }) {
    const dbPath = fromHome(typedPath);
    try {
      let exists = false;
      try {
        await fs.access(dbPath);
        exists = true;
      } catch {}

      if (exists) {
        throw refusal("FILE_EXISTS", "File already exists");
      }

      const salt = crypto.randomBytes(16);
      const key = this.deriveKeyFromPassphrase(passphrase, salt);
      
      const initialData = { version: 1, items: [] };
      const encrypted = this.encryptData(initialData, key);
      encrypted.salt = salt.toString("hex");

      await savedOrInPlace(writeJsonAtomic(dbPath, encrypted, { mode: 0o600 }));

      // Add to registered keyrings
      this.registeredKeyrings.push({ name, path: dbPath, isDefault: false });
      await savedOrInPlace(writeJsonAtomic(this.settingsPath, { keyrings: this.registeredKeyrings }, { mode: 0o600 }));

      // Auto-unlock it immediately
      this.unlockedDatabases.set(dbPath, initialData);
      this.databaseKeys.set(dbPath, key);

      this.emitKeyringsChanged();
      return { success: true };
    } catch (e) {
      this.log.error("A keyring was not created", { code: e.code });
      return { success: false, error: e.message, code: e.code };
    }
  }

  async addDatabase({ name, path: typedPath }) {
    const dbPath = fromHome(typedPath);
    try {
      try {
        await fs.access(dbPath);
      } catch {
        throw refusal("FILE_MISSING", "File does not exist");
      }
      if (this.registeredKeyrings.some(k => k.path === dbPath)) {
        throw refusal("ALREADY_OPEN", "Database already registered");
      }

      this.registeredKeyrings.push({ name, path: dbPath, isDefault: false });
      await savedOrInPlace(writeJsonAtomic(this.settingsPath, { keyrings: this.registeredKeyrings }, { mode: 0o600 }));
      
      this.emitKeyringsChanged();
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  /** Takes a keyring off the list; its file stays. The default one stays on it: programs and the Browser keep their logins there. */
  async removeDatabase({ path: dbPath }) {
    try {
      if (this.registeredKeyrings.some(k => k.path === dbPath && k.isDefault)) throw refusal("DEFAULT_KEYRING", "The default keyring can't be removed");
      await this.lockDatabase({ path: dbPath });
      this.registeredKeyrings = this.registeredKeyrings.filter(k => k.path !== dbPath);
      await savedOrInPlace(writeJsonAtomic(this.settingsPath, { keyrings: this.registeredKeyrings }, { mode: 0o600 }));
      
      this.emitKeyringsChanged();
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message, code: e.code };
    }
  }

  async unlockDatabase({ path: dbPath, passphrase = "" }) {
    const lockEpoch = this.lockEpoch || 0;
    try {
      try {
        await fs.access(dbPath);
      } catch {
        throw refusal("FILE_MISSING", "Database file not found");
      }

      // The default database opens with its own key, which is kept sealed
      // (default.key.cred), not with a passphrase.
      const defaultDb = this.registeredKeyrings.find(k => k.isDefault);
      if (defaultDb && dbPath === defaultDb.path && this.keyringDir &&
          await this.keyFile(path.join(this.keyringDir, "default.key")).exists()) {
        await this.autoUnlockDefault({ force: true });
        if (!this.unlockedDatabases.has(dbPath)) throw refusal("KEY_NOT_READY", "Default keyring key could not be opened");
        this.emitKeyringsChanged();
        return { success: true };
      }

      await this.itemChanges?.get(dbPath); // a change still being written: read the file after it
      const encryptedObj = await readJsonSafe(dbPath, null, { logger: this.log });
      if (!encryptedObj || !encryptedObj.salt) {
        throw refusal("FILE_DAMAGED", "Database file is missing salt or corrupted");
      }

      const salt = Buffer.from(encryptedObj.salt, "hex");
      const key = this.deriveKeyFromPassphrase(passphrase, salt);
      const decrypted = this.decryptData(encryptedObj, key);
      if ((this.lockEpoch || 0) !== lockEpoch) throw refusal("LOCKED", "The keyring was locked meanwhile"); // stay locked

      this.unlockedDatabases.set(dbPath, decrypted);
      this.databaseKeys.set(dbPath, key);
      
      this.emitKeyringsChanged();
      return { success: true };
    } catch (e) {
      const code = ["FILE_MISSING", "KEY_NOT_READY", "FILE_DAMAGED", "LOCKED"].includes(e.code) ? e.code : "WRONG_PASSPHRASE";
      this.log.warn("A keyring was not unlocked", { code });
      return { success: false, code, error: code === "WRONG_PASSPHRASE" ? "Incorrect passphrase" : e.message };
    }
  }

  async lockDatabase({ path: dbPath }) {
    // Wipe key and decrypted content from memory; an unlock still running is discarded.
    this.lockEpoch = (this.lockEpoch || 0) + 1;
    this.unlockedDatabases.delete(dbPath);
    this.databaseKeys.delete(dbPath);
    // Locking any keyring also ends every show/copy grace: the person asked for things to be shut.
    this.endRevealGrants("keyring-lock");

    this.emitKeyringsChanged();
    return { success: true };
  }

  /** In-process callers only (Secret Service, autofill, app secrets): entries with their values. */
  async getSecrets({ path: dbPath }) {
    if (!this.unlockedDatabases.has(dbPath)) {
      return { success: false, error: "Database is locked", code: "LOCKED" };
    }
    const db = this.unlockedDatabases.get(dbPath);
    return { success: true, items: db.items || [] };
  }

  /**
   * What the Wallet window lists (KeyringRpc.getSecrets): labels and attributes, and whether a value
   * is stored, never the value itself. A value reaches the window only through revealSecret.
   */
  async listCredentials({ path: dbPath }) {
    const result = await this.getSecrets({ path: dbPath });
    if (!result.success) return result;
    return { success: true, items: result.items.map(({ secret, ...rest }) => ({ ...rest, attributes: { ...(rest.attributes || {}) }, hasSecret: Boolean(secret) })) };
  }

  // ---- Show / copy a saved password: the person's own login password first ------------------------
  // Like a browser's password manager: even with the keyring unlocked, a stored value is shown or
  // copied only after the person types their own login password (the lock screen's check,
  // helpers/own-password.js). A success opens a grant, held by that one Wallet window, for
  // REVEAL_GRACE_MS from the check (not sliding). It ends on any keyring lock, a session lock, or
  // when the window closes (endRevealGrant). The Assistant and stored automations are refused.

  refuseAgent(id, actor) {
    if (currentActor() || actorFrom(actor)) throw humanOnlyError(id);
  }

  /**
   * Each grant is bound to the connection (RPC socket id) and the Wallet window that asked, and ends
   * when that connection disconnects. A lock (keyring or session) bumps revealEpoch; a check still
   * waiting on PAM when the epoch moves, or whose connection closed meanwhile, gives no grant.
   */
  async confirmOwnPassword({ password, windowId } = {}, { actor = null, socket = null } = {}) {
    this.refuseAgent("KeyringRpc.confirmOwnPassword", actor);
    const connectionId = this.trackRevealConnection(socket);
    if (!connectionId) return { ok: false, code: "NO_CONNECTION" };
    const window = String(windowId || "");
    if (!window) return { ok: false, code: "NO_WINDOW" };
    this.watchSessionLock();   // before PAM, so a session lock during the check is seen
    const epoch = this.revealEpoch || 0;
    const check = this.passwordCheck || ((pw) => verifyOwnPassword(this.appServer, pw));
    let passed;
    try { passed = await check(password); } catch (error) {
      if (!["TOO_MANY_ATTEMPTS", "PASSWORD_CHECK_UNAVAILABLE"].includes(error?.code)) throw error;
      return { ok: false, code: error.code };
    }
    if ((this.revealEpoch || 0) !== epoch) {
      this.log.info("Show/copy password check voided by a lock during the check");
      return { ok: false, code: "LOCKED_DURING_CHECK" };
    }
    if (!this.revealConnections?.has(connectionId)) return { ok: false, code: "CONNECTION_CLOSED" };
    if (!passed) {
      this.log.info("Show/copy password check did not pass");
      return { ok: false, code: "PASSWORD_WRONG" };
    }
    this.revealGrants ||= new Map();
    const grant = crypto.randomBytes(32).toString("base64url");
    const { expiresAt, endsAt } = endsIn(KeyringService.REVEAL_GRACE_MS);
    this.revealGrants.set(grant, { expiresAt, endsAt, connectionId, windowId: window });
    this.log.info("Show/copy grace opened", { graceMs: KeyringService.REVEAL_GRACE_MS, open: this.revealGrants.size });
    return { ok: true, grant, expiresAt, graceMs: KeyringService.REVEAL_GRACE_MS };
  }

  /** Registers the caller's connection once; its disconnect ends every grant it holds. */
  trackRevealConnection(socket) {
    const id = socket?.id ? String(socket.id) : "";
    if (!id) return "";
    this.revealConnections ||= new Map();
    if (!this.revealConnections.has(id)) {
      this.revealConnections.set(id, true);
      socket.on?.("disconnect", () => {
        this.revealConnections.delete(id);
        for (const [key, entry] of this.revealGrants || []) if (entry.connectionId === id) this.revealGrants.delete(key);
        for (const [key, held] of this.loginImports || []) if (held.connectionId === id) this.dropLoginImport(key);
      });
    }
    return id;
  }

  validRevealGrant(grant, { connectionId, windowId } = {}) {
    for (const [key, entry] of this.revealGrants || []) if (hasEnded(entry)) this.revealGrants.delete(key);
    if (typeof grant !== "string" || !grant) return false;
    const entry = this.revealGrants?.get(grant);
    return Boolean(entry) && Boolean(connectionId) && entry.connectionId === connectionId && entry.windowId === String(windowId || "");
  }

  /** The one path that hands a stored value to the Wallet window: needs a live grant held by this connection and window. */
  async revealSecret({ path: dbPath, itemId, grant, windowId } = {}, { actor = null, socket = null } = {}) {
    this.refuseAgent("KeyringRpc.revealSecret", actor);
    if (!this.validRevealGrant(grant, { connectionId: socket?.id ? String(socket.id) : "", windowId })) return { ok: false, code: "REAUTH_REQUIRED" };
    if (!this.unlockedDatabases.has(dbPath)) return { ok: false, code: "LOCKED" };
    const item = (this.unlockedDatabases.get(dbPath).items || []).find(entry => entry.id === itemId);
    if (!item) return { ok: false, code: "NOT_FOUND" };
    return { ok: true, secret: String(item.secret || "") };
  }

  /**
   * Export a keyring to a file locked with a passphrase the person chooses, the way to
   * take saved passwords to another computer or a reinstalled system. The default keyring's own
   * key is sealed for this installation, so a backup alone cannot open it elsewhere; the exported
   * file opens anywhere with Wallet > Open Keyring and the passphrase. Human-only, and like showing
   * a password it needs the person's own login password first (a live grant for this window).
   * The file is written to a new path in the person's home, never over an existing file, and is
   * not registered here.
   */
  async exportDatabase({ path: dbPath, destination, passphrase, grant, windowId } = {}, { actor = null, socket = null } = {}) {
    this.refuseAgent("KeyringRpc.exportDatabase", actor);
    if (!this.validRevealGrant(grant, { connectionId: socket?.id ? String(socket.id) : "", windowId })) return { ok: false, code: "REAUTH_REQUIRED" };
    if (!this.unlockedDatabases.has(dbPath)) return { ok: false, code: "LOCKED" };
    if (typeof passphrase !== "string" || passphrase.length < 12) return { ok: false, code: "PASSPHRASE_TOO_SHORT" };
    const home = os.homedir();
    const target = path.resolve(String(destination || "").replace(/^~(?=$|\/)/u, home));
    if (!target.startsWith(`${home}${path.sep}`)) return { ok: false, code: "OUTSIDE_HOME" };
    try {
      await fs.lstat(target);
      return { ok: false, code: "EXISTS" };
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const items = structuredClone(this.unlockedDatabases.get(dbPath).items || []);
    const salt = crypto.randomBytes(16);
    const encrypted = this.encryptData({ version: 1, items }, this.deriveKeyFromPassphrase(passphrase, salt));
    encrypted.salt = salt.toString("hex");
    await fs.mkdir(path.dirname(target), { recursive: true });
    const confirmed = await savedOrInPlace(writeJsonAtomic(target, encrypted, { mode: 0o600 }));
    this.log.info("Keyring exported to a passphrase file", { count: items.length });
    return { ok: true, path: target, count: items.length, ...(confirmed ? {} : { notConfirmed: true }) };
  }

  /** The Wallet window closed (or its grace ran out): its grant ends now. Only its own connection can end it. */
  endRevealGrant({ grant } = {}, { socket = null } = {}) {
    const entry = typeof grant === "string" ? this.revealGrants?.get(grant) : null;
    if (entry && socket?.id && entry.connectionId === String(socket.id)) this.revealGrants.delete(grant);
    return { ok: true };
  }

  /** Every grant ends (keyring lock, session lock) and in-flight checks are voided; open Wallet windows hide shown values. */
  endRevealGrants(reason = "lock") {
    this.revealEpoch = (this.revealEpoch || 0) + 1;
    const had = this.revealGrants?.size || 0;
    this.revealGrants?.clear();
    for (const key of [...(this.loginImports?.keys() || [])]) this.dropLoginImport(key);
    if (had) this.log.info("Show/copy grace ended", { reason: String(reason).slice(0, 40), ended: had });
    this.appServer?.io?.emit?.("keyring:reveal-grants-ended", { reason: String(reason).slice(0, 40) });
  }

  /** The presence sink for the session-lock watcher: a lock ends every grant. */
  sessionLockPresence() {
    return {
      setLocked: (locked) => { if (locked) this.endRevealGrants("session-lock"); },
      setIdle() {},
      state: () => ({})
    };
  }

  /**
   * Started with the first grant: follows the lock screen unit and logind's LockedHint (every lock
   * path, including remote and idle locks), D-Bus signals only. Unavailable (tests, no bus): the
   * explicit lock calls (SystemRpc.lockSession, DesktopSessionService "lock") still end grants.
   */
  watchSessionLock() {
    if (this.sessionLockWatcher || process.env.APPMAGE_TEST_ENV === "1" || process.env.NODE_ENV === "test") return;
    this.sessionLockWatcher = new SessionPresenceSource({ presence: this.sessionLockPresence(), log: this.log });
    this.sessionLockWatcher.start().catch(() => this.log.warn("Session lock watcher could not start"));
  }

  /** The encrypted write of one database (keeps a passphrase database's salt). */
  async persistDatabase(dbPath, db) {
    const encrypted = this.encryptData(db, this.databaseKeys.get(dbPath));
    const oldFile = await readJsonSafe(dbPath, null, { logger: this.log });
    if (oldFile?.salt) encrypted.salt = oldFile.salt;
    // Without its salt a keyring never opens with its passphrase again: a file that is gone
    // (a removed disk) is not written anew.
    else if (!this.registeredKeyrings?.some(k => k.path === dbPath && k.isDefault)) throw refusal("FILE_MISSING", "The keyring's file is missing");
    await savedOrInPlace(writeJsonAtomic(dbPath, encrypted, { mode: 0o600 }));
  }

  /**
   * The one way to change a keyring's items: one change after another, written first and shown
   * afterwards. When the write fails, nothing has changed, in memory or on the disk.
   */
  changeItems(dbPath, change) {
    this.itemChanges ||= new Map();
    const run = (this.itemChanges.get(dbPath) || Promise.resolve()).then(async () => {
      const db = this.unlockedDatabases.get(dbPath);
      if (!db) throw refusal("LOCKED", "Database is locked");
      const items = change(db.items || []);
      await this.persistDatabase(dbPath, { ...db, items });
      db.items = items;
      this.emitKeyringsChanged();
    });
    this.itemChanges.set(dbPath, run.catch(() => {}));
    return run;
  }

  /**
   * Saves an entry as a person left it in Wallet: linked to the site of its address, so the Browser
   * offers it. A second login with the same name at the same site is refused, because the Browser
   * could then offer neither.
   */
  async saveCredential({ path: dbPath, item, keepSecret = false }, { actor = null } = {}) {
    // The address decides where a password is filled in, so only the person may set it.
    this.refuseAgent("KeyringRpc.saveSecret", actor);
    return this.saveSecret({ path: dbPath, item, keepSecret, attributesFor: (items, existing) => {
      // Another program's item, edited for something else, keeps its attributes: the program finds it by them.
      if (existing?.contentType && !addressChanged(existing.attributes, item.attributes)) return item.attributes || {};
      const attributes = linkToSite(item.attributes);
      if (items.some(entry => entry !== existing && sameLogin(entry.attributes, attributes))) throw refusal("LOGIN_EXISTS", "This account already has a saved login");
      return attributes;
    } });
  }

  // ---- Import from another password manager or browser ------------------------------------------
  // The file is read once. What it held waits here, in memory, for the person's yes: for one
  // window, a few minutes, and never past a lock. The window gets counts, never a name or a value.

  async readLoginImport({ path: dbPath, file, windowId } = {}, { actor = null, socket = null } = {}) {
    this.refuseAgent("KeyringRpc.readLoginImport", actor);
    const connectionId = this.trackRevealConnection(socket);
    if (!connectionId || !windowId) return { ok: false, code: "NO_CONNECTION" };
    if (!this.unlockedDatabases.has(dbPath)) return { ok: false, code: "LOCKED" };
    const epoch = this.revealEpoch || 0;
    let read;
    try { read = await readLoginFile(file); } catch (error) {
      this.log.warn("An import file was not read", { code: error.code });
      return { ok: false, code: error.code };
    }
    if ((this.revealEpoch || 0) !== epoch || !this.unlockedDatabases.has(dbPath)) return { ok: false, code: "LOCKED" };
    if (!this.revealConnections?.has(connectionId)) return { ok: false, code: "NO_CONNECTION" };
    this.loginImports ||= new Map();
    for (const [key, held] of this.loginImports) if (held.connectionId === connectionId && held.windowId === windowId) this.dropLoginImport(key);
    const importId = crypto.randomBytes(24).toString("base64url");
    const timer = setTimeout(() => this.dropLoginImport(importId), KeyringService.IMPORT_HOLD_MS);
    timer.unref?.();
    this.loginImports.set(importId, { dbPath, logins: read.logins, connectionId, windowId, timer });
    const { fresh, different, same } = compareLogins(read.logins, this.unlockedDatabases.get(dbPath).items || []);
    this.log.info("An import file was read", { added: fresh.length, different: different.length, same });
    return { ok: true, importId, fresh: fresh.length, different: different.length, same, withoutPassword: read.withoutPassword, leftOut: read.leftOut };
  }

  dropLoginImport(importId) {
    const held = this.loginImports?.get(importId);
    if (!held) return;
    clearTimeout(held.timer);
    held.logins.length = 0;
    this.loginImports.delete(importId);
  }

  heldImport(importId, windowId, socket) {
    const held = typeof importId === "string" ? this.loginImports?.get(importId) : null;
    return held && socket?.id && held.connectionId === String(socket.id) && held.windowId === windowId ? held : null;
  }

  /** The person's yes: everything is saved in one write, or nothing is. */
  async finishLoginImport({ importId, windowId, replace = false } = {}, { actor = null, socket = null } = {}) {
    this.refuseAgent("KeyringRpc.finishLoginImport", actor);
    const held = this.heldImport(importId, windowId, socket);
    if (!held) return { ok: false, code: "IMPORT_GONE" };
    let result;
    try {
      await this.changeItems(held.dbPath, items => {
        // A lock, a closed window or the time limit may have ended it while other changes were written.
        if (this.loginImports.get(importId) !== held) throw refusal("IMPORT_GONE", "The import is no longer held");
        const now = Date.now();
        const { fresh, different, same } = compareLogins(held.logins, items); // as the keyring is now
        const newer = new Map(replace ? different.map(entry => [entry.id, entry.secret]) : []);
        result = { added: fresh.length, replaced: newer.size, kept: different.length - newer.size, same };
        return [...items.map(item => newer.has(item.id) ? { ...item, secret: newer.get(item.id), modified: now } : item),
          ...fresh.map(entry => ({ id: crypto.randomUUID(), ...entry, created: now, modified: now }))];
      });
    } catch (error) {
      this.log.warn("An import was not saved", { code: error.code });
      return { ok: false, code: ["LOCKED", "IMPORT_GONE"].includes(error.code) ? error.code : "IMPORT_NOT_SAVED" }; // still held: it can be tried again
    }
    this.dropLoginImport(importId);
    this.log.info("Logins imported", result);
    return { ok: true, ...result };
  }

  cancelLoginImport({ importId, windowId } = {}, { socket = null } = {}) {
    if (this.heldImport(importId, windowId, socket)) this.dropLoginImport(importId);
    return { ok: true };
  }

  /** Internal only. Keep metadata inside the encrypted item, outside editable attributes. */
  async recordAssistantUse({ path, id, threadId, outcome, origin }) {
    if (!["filled", "generated", "failed", "denied", "cancelled"].includes(outcome) ||
        typeof threadId !== "string" || !threadId || threadId.length > 256) return false;
    const db = this.unlockedDatabases.get(path);
    if (!db || !id) return false;
    const matches = db.items.filter(item => item.id === id);
    const item = matches[0];
    if (matches.length !== 1 || item.attributes?.origin !== origin ||
        !(item.attributes.kind === "browser-password" || item.attributes.type === "website login")) return false;
    try {
      const url = new URL(origin);
      if (url.origin !== origin || !["https:", "http:"].includes(url.protocol)) return false;
    } catch { return false; }
    const event = { time: Date.now(), origin, threadId, outcome };
    try {
      await this.changeItems(path, items => items.map(entry => entry.id !== id ? entry
        : { ...entry, assistantUses: [event, ...(Array.isArray(entry.assistantUses) ? entry.assistantUses.slice(0, 19) : [])] }));
      return this.unlockedDatabases.get(path) === db;
    } catch {
      this.log.warn("Could not persist Assistant activity");
      return false;
    }
  }

  async saveSecret({ path: dbPath, item, keepSecret = false, attributesFor = () => item.attributes || {} }) {
    try {
      await this.changeItems(dbPath, items => {
        const existing = item.id ? items.find(entry => entry.id === item.id) : null;
        // An edit that leaves the password field empty keeps the stored value (the Wallet never
        // receives it just to send it back).
        if (keepSecret && !existing) throw refusal("NOT_FOUND", "Nothing to keep: the credential does not exist");
        const now = Date.now();
        const saved = {
          id: item.id || crypto.randomUUID(),
          label: item.label || "Untitled Secret",
          secret: keepSecret ? existing.secret : (item.secret || ""),
          attributes: attributesFor(items, existing),
          ...(existing?.contentType ? { contentType: existing.contentType } : {}),
          ...(Array.isArray(existing?.assistantUses) ? { assistantUses: existing.assistantUses } : {}),
          created: item.created || now,
          modified: now
        };
        return existing ? items.map(entry => entry === existing ? saved : entry) : [...items, saved];
      });
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message, code: e.code };
    }
  }

  async deleteSecret({ path: dbPath, itemId }) {
    try {
      await this.changeItems(dbPath, items => items.filter(entry => entry.id !== itemId));
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message, code: e.code };
    }
  }

  /**
   * A stored secret is shown on screen (Wallet's reveal). While it is, the Assistant's
   * screen captures and text recognition refuse, so a value shown to the person never reaches the
   * model as pixels or text. Expires by itself (a closed or crashed window never blocks forever).
   */
  reportSecretOnScreen({ open, source = "wallet" } = {}) {
    this.secretsOnScreen ||= new Map();
    const key = String(source || "wallet").slice(0, 80);
    if (open) this.secretsOnScreen.set(key, sinceStart() + KeyringService.SECRET_ON_SCREEN_MS);
    else this.secretsOnScreen.delete(key);
    return { success: true, onScreen: this.secretOnScreen() };
  }

  /**
   * The Assistant asked to show the person one secret (secret_show). Wallet takes the
   * request (by keyring and name only), opens that entry and asks the person to approve the reveal.
   */
  requestReveal({ keyring, name }) {
    this.revealRequest = { keyring: String(keyring || ""), name: String(name || ""), endsAt: sinceStart() + 60_000 };
    this.appServer?.io?.emit?.("keyring:reveal-requested", {});
    return { success: true };
  }

  takeRevealRequest() {
    const request = this.revealRequest;
    this.revealRequest = null;
    if (!request || request.endsAt < sinceStart()) return { request: null };
    return { request: { keyring: request.keyring, name: request.name } };
  }

  secretOnScreen(up = sinceStart()) {
    for (const [key, until] of this.secretsOnScreen || []) if (until <= up) this.secretsOnScreen.delete(key);
    return (this.secretsOnScreen?.size || 0) > 0;
  }

  emitKeyringsChanged() {
    if (this.appServer?.io) {
      this.getDatabases().then(databases => {
        this.appServer.io.emit("keyrings-changed", { databases });
      });
    }
  }

  // Resolving D-Bus Prompt overlay
  async respondToPrompt({ promptId, action, duration, passphrase }, { actor = null } = {}) {
    if (action !== "deny") this.refuseAgent("KeyringRpc.respondToPrompt", actor);
    const resolver = this.activePrompts.get(promptId);
    if (resolver) {
      this.activePrompts.delete(promptId);
      resolver({ action, duration, passphrase });
      return { success: true };
    }
    return { success: false, error: "Prompt not found" };
  }

  // Match items based on secret-service attributes dictionary
  matchAttributes(itemAttributes, queryAttributes) {
    for (const [key, val] of Object.entries(queryAttributes)) {
      if (itemAttributes[key] !== val) {
        return false;
      }
    }
    return true;
  }

  // Keyring spec §7.4: replace=true only matches an item whose attributes are exactly equal.
  sameAttributes(a = {}, b = {}) {
    const left = Object.entries(a || {});
    const right = b || {};
    return left.length === Object.keys(right).length && left.every(([key, val]) => right[key] === val);
  }

  collectionPath(keyring) {
    return `/org/freedesktop/secrets/collection/${path.basename(keyring.path, ".db").toLowerCase()}`;
  }

  // Keyring spec §7.3: an alias names the default keyring, or a keyring by name or file name.
  resolveAlias(name) {
    const wanted = String(name || "").toLowerCase();
    if (!wanted) return null;
    if (wanted === "default") return this.registeredKeyrings.find(k => k.isDefault) || null;
    return this.registeredKeyrings.find(k => k.name.toLowerCase() === wanted)
      || this.registeredKeyrings.find(k => path.basename(k.path, ".db").toLowerCase() === wanted)
      || null;
  }

  // Keyring spec §7.2: the daemon passes the session's algorithm and key with each call.
  transferFrom(payload) {
    const transfer = payload?.transfer || {};
    return { algorithm: transfer.algorithm, key: Buffer.from(String(transfer.key_b64 || ""), "base64") };
  }

  decodeIncomingSecret(payload) {
    const secret = payload?.secret || {};
    return decodeSecret({
      ...this.transferFrom(payload),
      parameters: Buffer.from(String(secret.parameters_b64 || ""), "base64"),
      value: Buffer.from(String(secret.value_b64 || ""), "base64")
    });
  }

  encodeOutgoingSecret(payload, item) {
    const encoded = encodeSecret({ ...this.transferFrom(payload), text: item.secret });
    return {
      parameters_b64: encoded.parameters.toString("base64"),
      value_b64: encoded.value.toString("base64"),
      content_type: item.contentType || "text/plain"
    };
  }

  // Main coordinator interface mapping D-Bus daemon actions.
  // Keyring spec §7.7: never log secret values, labels or attributes here.
  async handleDbusAction(payload) {
    const { action } = payload;
    this.log.info("D-Bus Keyring Action:", action);

    try {
      switch (action) {
        case "open_session": {
          const { output, key } = openTransferSession(payload.algorithm, Buffer.from(String(payload.input_b64 || ""), "base64"));
          return { success: true, output_b64: output.toString("base64"), key_b64: key.toString("base64") };
        }

        case "read_alias": {
          const keyring = this.resolveAlias(payload.name);
          return { success: true, collection_path: keyring ? this.collectionPath(keyring) : "/" };
        }

        case "search_all": {
          const { attributes } = payload;
          const unlocked = [];
          const locked = [];

          for (const keyring of this.registeredKeyrings) {
            const aliasName = path.basename(keyring.path, ".db").toLowerCase();
            const colPath = `/org/freedesktop/secrets/collection/${aliasName}`;

            if (this.unlockedDatabases.has(keyring.path)) {
              const db = this.unlockedDatabases.get(keyring.path);
              for (const item of db.items) {
                if (this.matchAttributes(item.attributes, attributes)) {
                  const safeItemId = String(item.id).replace(/[^A-Za-z0-9_]/g, "_");
                  unlocked.push(`${colPath}/item/${safeItemId}`);
                }
              }
            } else {
              locked.push(colPath);
            }
          }
          return { success: true, unlocked, locked };
        }

        case "search_collection": {
          const { collection, attributes } = payload;
          const keyring = this.getKeyringByAlias(collection);
          if (!keyring) return { success: false, error: "Collection not found" };

          const items = [];
          if (this.unlockedDatabases.has(keyring.path)) {
            const db = this.unlockedDatabases.get(keyring.path);
            const colPath = `/org/freedesktop/secrets/collection/${collection}`;
            for (const item of db.items) {
              if (this.matchAttributes(item.attributes, attributes)) {
                const safeItemId = String(item.id).replace(/[^A-Za-z0-9_]/g, "_");
                items.push(`${colPath}/item/${safeItemId}`);
              }
            }
          }
          return { success: true, items };
        }

        case "get_secrets": {
          const { items, session } = payload;
          const secrets = {};

          for (const itemPath of items) {
            // Path is like: /org/freedesktop/secrets/collection/<col_name>/item/<id>
            const parts = itemPath.split("/");
            const colName = parts[5];
            const itemId = parts[7];

            const keyring = this.getKeyringByAlias(colName);
            if (keyring && this.unlockedDatabases.has(keyring.path)) {
              const db = this.unlockedDatabases.get(keyring.path);
              const item = db.items.find(i => i.id === itemId || String(i.id).replace(/[^A-Za-z0-9_]/g, "_") === itemId);
              if (item) {
                // If it is the default keyring, read transparently
                // If custom keyring, check if we need to authorize (for security)
                if (colName !== "default") {
                  const authorized = await this.promptAuthorization({ callerName: payload.caller_name,
                    type: "read_secret",
                    collection: keyring.name,
                    itemLabel: item.label
                  });
                  if (!authorized) continue;
                }
                secrets[itemPath] = this.encodeOutgoingSecret(payload, item);
              }
            }
          }
          return { success: true, secrets };
        }

        case "get_secret": {
          const { collection, item_id } = payload;
          const keyring = this.getKeyringByAlias(collection);
          if (!keyring || !this.unlockedDatabases.has(keyring.path)) {
            return { success: false, error: "Collection is locked or not found" };
          }

          const db = this.unlockedDatabases.get(keyring.path);
          const item = db.items.find(i => i.id === item_id || String(i.id).replace(/[^A-Za-z0-9_]/g, "_") === item_id);
          if (!item) return { success: false, error: "Item not found" };

          // Authorize access if custom keyring
          if (collection !== "default") {
            const authorized = await this.promptAuthorization({ callerName: payload.caller_name,
              type: "read_secret",
              collection: keyring.name,
              itemLabel: item.label
            });
            if (!authorized) return { success: false, error: "Access Denied" };
          }

          return { success: true, secret: this.encodeOutgoingSecret(payload, item) };
        }

        case "create_item": {
          const { collection, label, attributes, replace } = payload;
          const keyring = this.getKeyringByAlias(collection);
          if (!keyring) return { success: false, error: "Collection not found" };
          const secret = this.decodeIncomingSecret(payload);

          // If locked, trigger unlock prompt
          if (!this.unlockedDatabases.has(keyring.path)) {
            const unlocked = await this.promptUnlock(keyring);
            if (!unlocked) return { success: false, error: "Collection is locked" };
          }

          // Authorize save if custom keyring
          if (collection !== "default") {
            const authorized = await this.promptAuthorization({ callerName: payload.caller_name,
              type: "write_secret",
              collection: keyring.name,
              itemLabel: label
            });
            if (!authorized) return { success: false, error: "Access Denied" };
          }

          // Keyring spec §7.4: replace only an item with exactly equal attributes; labels never decide.
          let itemId = crypto.randomUUID();
          await this.changeItems(keyring.path, items => {
            const now = Date.now();
            const existing = replace ? items.find(entry => this.sameAttributes(entry.attributes, attributes)) : null;
            if (existing) itemId = existing.id;
            const saved = {
              id: itemId,
              label: label,
              secret: secret,
              contentType: String(payload.secret?.content_type || "text/plain").slice(0, 128),
              attributes: attributes,
              created: existing?.created ?? now,
              modified: now
            };
            return existing ? items.map(entry => entry === existing ? saved : entry) : [...items, saved];
          });
          const itemPath = `/org/freedesktop/secrets/collection/${collection}/item/${String(itemId).replace(/[^A-Za-z0-9_]/g, "_")}`;
          return { success: true, item_path: itemPath };
        }

        case "set_secret": {
          const { collection, item_id } = payload;
          const keyring = this.getKeyringByAlias(collection);
          if (!keyring || !this.unlockedDatabases.has(keyring.path)) {
            return { success: false, error: "Collection is locked or not found" };
          }
          const secret = this.decodeIncomingSecret(payload);
          const db = this.unlockedDatabases.get(keyring.path);
          const item = db.items.find(i => i.id === item_id || String(i.id).replace(/[^A-Za-z0-9_]/g, "_") === item_id);
          if (!item) return { success: false, error: "Item not found" };
          if (collection !== "default") {
            const authorized = await this.promptAuthorization({ callerName: payload.caller_name, type: "write_secret", collection: keyring.name, itemLabel: item.label });
            if (!authorized) return { success: false, error: "Access Denied" };
          }
          await this.changeItems(keyring.path, items => {
            // deleted while the person was asked
            if (!items.some(entry => entry.id === item.id)) throw refusal("NOT_FOUND", "Item not found");
            return items.map(entry => entry.id !== item.id ? entry
              : { ...entry, secret, contentType: String(payload.secret?.content_type || "text/plain").slice(0, 128), modified: Date.now() });
          });
          return { success: true };
        }

        case "delete_item": {
          const { collection, item_id } = payload;
          const keyring = this.getKeyringByAlias(collection);
          if (!keyring || !this.unlockedDatabases.has(keyring.path)) {
            return { success: false, error: "Collection is locked or not found" };
          }

          await this.changeItems(keyring.path, items => items.filter(entry => entry.id !== item_id && String(entry.id).replace(/[^A-Za-z0-9_]/g, "_") !== item_id));
          return { success: true };
        }

        case "unlock": {
          // Keyring spec §7.5: prompt=false answers at once and lists what still needs a prompt.
          const { objects } = payload;
          const allowPrompt = payload.prompt !== false;
          const unlocked = [];
          const locked = [];

          for (const objPath of objects) {
            const parts = String(objPath).split("/");
            const colName = parts[5];
            const keyring = colName ? this.getKeyringByAlias(colName) : null;
            if (keyring) {
              if (this.unlockedDatabases.has(keyring.path)) {
                unlocked.push(objPath);
              } else if (!allowPrompt) {
                locked.push(objPath);
              } else {
                const ok = await this.promptUnlock(keyring);
                if (ok) unlocked.push(objPath);
              }
            }
          }
          return { success: true, unlocked, locked };
        }

        case "lock": {
          const { objects } = payload;
          const locked = [];
          for (const objPath of objects) {
            const parts = objPath.split("/");
            const colName = parts[5];
            const keyring = this.getKeyringByAlias(colName);
            if (keyring) {
              await this.lockDatabase({ path: keyring.path });
              locked.push(objPath);
            }
          }
          return { success: true, locked };
        }

        case "create_collection": {
          const { alias, label } = payload;
          // Keyring spec §7.3: an alias that already names a collection returns it, no new keyring.
          const existing = alias ? this.resolveAlias(alias) : null;
          if (existing) return { success: true, collection_path: this.collectionPath(existing), existing: true };
          const colName = String(alias || label || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          if (!colName) return { success: false, error: "Collection needs a label" };
          const dbPath = path.join(this.keyringDir, `${colName}.db`);
          
          // Generate a custom passphrase or show prompt
          const passphrase = await this.promptPassphraseCreation(label);
          if (!passphrase) return { success: false, error: "Collection creation cancelled" };

          const res = await this.createDatabase({ name: label, path: dbPath, passphrase });
          if (res.success) {
            return { success: true, collection_path: `/org/freedesktop/secrets/collection/${colName}` };
          }
          return { success: false, error: res.error };
        }

        default:
          return { success: false, error: "Unknown action" };
      }
    } catch (err) {
      if (err instanceof SecretTransferError) return { success: false, error_code: err.code, error: err.message };
      this.log.error("D-Bus Action error:", action, err?.message);
      return { success: false, error: err.message };
    }
  }

  // Fetch keyring registry item by lowercase name alias (e.g. "default" or "work")
  getKeyringByAlias(alias) {
    if (alias === "default") {
      return this.registeredKeyrings.find(k => k.isDefault);
    }
    return this.registeredKeyrings.find(k => 
      path.basename(k.path, ".db").toLowerCase() === alias.toLowerCase()
    );
  }

  // Dynamic D-Bus state synchronizer
  async syncSecrets() {
    const collections = {};
    for (const keyring of this.registeredKeyrings) {
      const aliasName = path.basename(keyring.path, ".db").toLowerCase();
      const colPath = `/org/freedesktop/secrets/collection/${aliasName}`;
      
      const isLocked = !this.unlockedDatabases.has(keyring.path);
      const itemsData = {};
      
      if (!isLocked) {
        const db = this.unlockedDatabases.get(keyring.path);
        for (const item of db.items) {
          const safeItemId = String(item.id).replace(/[^A-Za-z0-9_]/g, "_");
          itemsData[`${colPath}/item/${safeItemId}`] = {
            id: item.id,
            label: item.label,
            attributes: item.attributes,
            locked: false,
            // Secret Service Created/Modified are seconds since the epoch; items store milliseconds.
            created: Math.floor((item.created || Date.now()) / 1000),
            modified: Math.floor((item.modified || Date.now()) / 1000)
          };
        }
      }

      // Read timestamps if file exists
      let created = Date.now();
      let modified = Date.now();
      try {
        const stats = await fs.stat(keyring.path);
        created = stats.birthtimeMs || stats.mtimeMs;
        modified = stats.mtimeMs;
      } catch (e) {}

      collections[colPath] = {
        label: keyring.name,
        locked: isLocked,
        created: Math.floor(created / 1000),
        modified: Math.floor(modified / 1000),
        items: itemsData
      };
    }
    const defaultKeyring = this.registeredKeyrings.find(k => k.isDefault);
    const aliases = defaultKeyring ? { default: this.collectionPath(defaultKeyring) } : {};
    return { success: true, collections, aliases };
  }

  // Visual Overlay interactive triggers
  async openPromptSurface(props, deadlineMs) {
    const windows = await this.appServer.getService("DesktopWindowService");
    return windows.openTransientSurface({
      component: "keyring_prompt", lane: "modal", source: { coordinateSpace: "screen" },
      anchor: {}, placement: "center", deadlineMs,
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
      props
    });
  }

  async promptAuthorization({ type, collection, itemLabel, callerName }) {
    return new Promise((resolve) => {
      const promptId = "p" + this.promptCounter++;
      this.activePrompts.set(promptId, resolve);
      
      this.openPromptSurface({ promptId, promptType: "authorize", details: { type, collection, itemLabel, callerName: String(callerName || "").slice(0, 64) || undefined } }, 30000)
        .catch(() => { this.activePrompts.delete(promptId); resolve(false); });

      // Auto deny after 30 seconds to prevent hanging
      setTimeout(() => {
        if (this.activePrompts.has(promptId)) {
          this.activePrompts.delete(promptId);
          resolve(false);
        }
      }, 30000);
    }).then(res => res && res.action === "allow");
  }

  async promptUnlock(keyring) {
    // The default keyring has no passphrase to ask for: the prompt is a yes or no.
    const opensWithoutPassphrase = this.registeredKeyrings.some(k => k.isDefault && k.path === keyring.path);
    return new Promise((resolve) => {
      const promptId = "p" + this.promptCounter++;
      this.activePrompts.set(promptId, resolve);

      this.openPromptSurface({ promptId, promptType: "unlock", details: { name: keyring.name, path: keyring.path, ...(opensWithoutPassphrase ? { opensWithoutPassphrase } : {}) } }, 60000)
        .catch(() => { this.activePrompts.delete(promptId); resolve(false); });

      setTimeout(() => {
        if (this.activePrompts.has(promptId)) {
          this.activePrompts.delete(promptId);
          resolve(false);
        }
      }, 60000);
    }).then(async res => {
      // The prompt overlay answers every non-deny button as "allow" (OsKeyringPrompt.submitResponse).
      if (res && (res.action === "unlock" || res.action === "allow") && (res.passphrase || opensWithoutPassphrase)) {
        const unlocked = await this.unlockDatabase({ path: keyring.path, passphrase: res.passphrase });
        return unlocked.success;
      }
      return false;
    });
  }

  async promptPassphraseCreation(collectionLabel) {
    return new Promise((resolve) => {
      const promptId = "p" + this.promptCounter++;
      this.activePrompts.set(promptId, resolve);

      this.openPromptSurface({ promptId, promptType: "create", details: { label: collectionLabel } }, 60000)
        .catch(() => { this.activePrompts.delete(promptId); resolve(null); });

      setTimeout(() => {
        if (this.activePrompts.has(promptId)) {
          this.activePrompts.delete(promptId);
          resolve(null);
        }
      }, 60000);
    }).then(res => {
      if (res && (res.action === "create" || res.action === "allow") && res.passphrase) {
        return res.passphrase;
      }
      return null;
    });
  }
}
