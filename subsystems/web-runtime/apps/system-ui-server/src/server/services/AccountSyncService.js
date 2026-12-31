// What follows the person across their computers signed in to the same AppMage Account.
// Kinds: browser bookmarks, open tabs ("tabs from my other computers"), browsing history (when the
// person turns it on), portable settings (by category) and, when turned on, copied text.
//
// - The account session (AppMageAccountService) must carry the `sync` scope; a sign-in made
//   before sync existed is asked to sign in again (nothing is synced without it).
// - Records are encrypted here with the account sync key from the keyring (SyncCrypto); the
//   portal (OSPortal /public/sync/v1, docs/account-sync.md) stores only ciphertext.
// - A new computer gets the key from one that has it: the person allows it there after comparing
//   a check code (SyncHandover), or types the sync code.
// - The Browser keeps its own data and hands it to reconcile() while a window is open; the session
//   server keeps what it last handed over (the mirror) and syncs in the background every few
//   minutes, so changes made elsewhere arrive and changes made here go out with the Browser
//   closed. With no Browser window open, this computer's open-tabs record is emptied.
// - Settings: what the schema declares portable (helpers/os-config/settings-schema.json, sync),
//   one collection per category; saved here as the person, recorded in the settings history
//   as "sync".
// - Copied text: opt-in, text only, never a password manager's or Wallet's secret copy (they carry
//   the password-manager hint), kept a few minutes. A copy from another computer says so.
// Passwords are not synced; see docs/architecture/specs/account-sync.md.
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access as fileExists, mkdir, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { BaseService, readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { keyringStore } from "../creations/PublisherKeys.js";
import { dataHomeOf } from "../creations/AppPackages.js";
import { SyncEngine, emptyMirror } from "../sync/SyncEngine.js";
import { newSyncKey, keyIdOf, syncCodeOf, keyFromSyncCode, encryptRecord, decryptRecord } from "../sync/SyncCrypto.js";
import { REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION, REQUEST_TTL_MS, newKeyRequest, revealRequest, encodeRequest, decodeRequest,
  newKeyResponse, encodeResponse, decodeResponse, handoverSession, isFresh, sealKey, openKey } from "../sync/SyncHandover.js";
import { loginIdOf } from "./appmage-account-logins.js";
import { verifyOwnPassword } from "../helpers/own-password.js";
/** Hand-over collections: X25519 + check code protected, written on the account's current generation. */
const KEY_REQUEST_RENOTIFY_MS = 24 * 60 * 60_000;
const HANDOVER_COLLECTIONS = new Set([REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION]);
import { DEVICES_COLLECTION, ROTATE_COLLECTION, newDeviceKeyPair, encodeDevice, decodeDevice, sealToDevice, openRotation } from "../sync/SyncDevices.js";
import { appsAdapter, accountsAdapter, wifiAdapter } from "../sync/PersonalSync.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { loadSettingsSchema, portableSettings } from "../helpers/os-config/SettingsSchema.js";
import { historyNote } from "../helpers/settings-history.js";
import { portableSnapshot, applyCarriedSettings, carriedSettingsPath } from "../helpers/portable-settings-carry-over.js";
import { serverText } from "../desktop/serverText.js";
import { SYNC_OFF_FOR_ACCOUNT, syncOffForAccountNotice } from "../desktop/SyncOffForAccountNotice.js";
import { syncGaveBackNotice } from "../desktop/SyncGaveBackNotice.js";
import { currentActor, humanOnlyError, refuseAgentWithoutYes } from "../helpers/agent-actor.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { OnlineGate, isNetworkError } from "../helpers/online-gate.js";
import { keptAnyway } from "../helpers/settings-apply.js";

export const KEY_ITEM_TYPE = "appmage-sync-key";
export const KINDS = Object.freeze({
  bookmarks: { collection: "bookmarks", scope: "shared", byDefault: true },
  tabs: { collection: "tabs", scope: "device", byDefault: true },
  history: { collection: "history", scope: "shared", byDefault: false },
  settings: { collection: null, scope: "shared", byDefault: true, server: true },
  clipboard: { collection: "clipboard", scope: "device", byDefault: false, server: true },
  // sync-p1: what follows the person (PersonalSync adapters). Store app ids, online accounts
  // (OAuth ones without tokens) and saved Wi-Fi; all encrypted with the person's sync key.
  apps: { collection: "apps", scope: "shared", byDefault: true, server: true, personal: true },
  accounts: { collection: "accounts", scope: "shared", byDefault: true, server: true, personal: true },
  wifi: { collection: "wifi", scope: "shared", byDefault: true, server: true, personal: true },
});
export const PERSONAL_KINDS = Object.freeze(Object.keys(KINDS).filter((kind) => KINDS[kind].personal));
export const WIFI_ITEM_TYPE = "appmage-wifi-secrets";
const WIFI_KEPT_TYPE = "appmage-wifi-secrets-unreadable";
const BROWSER_KINDS = ["bookmarks", "tabs", "history"];
const META = "meta";
const DEVICE_ITEM_TYPE = "appmage-sync-device";
const PENDING_KEY_TYPE = "appmage-sync-key-pending";
const ROTATION_MARK = "rotation";
const DEVICE_SEEN_MS = 12 * 60 * 60_000;
const KEYCHECK = "keycheck";
export const CLIPBOARD_TTL_MS = 3 * 60_000;
const CLIPBOARD_TEXT_LIMIT = 20_000;
const BACKGROUND_MS = 5 * 60_000;
const FAST_MS = 20_000;
const SETTINGS_DELAY_MS = 2_000;
// History retention (account-sync.md "Storage per person"): 90 days, on top of the Browser's newest
// 1000 pages. The sync takes older ones off the account; the computers keep theirs.
export const HISTORY_KEEP_MS = 90 * 24 * 60 * 60_000;
/** As many pages of the history stay on the account: the ones visited last. */
export const HISTORY_KEEP = 1000;
/** Records are given back at most once a day (SyncEngine); the person hears of it as often. */
const TELL_AGAIN_MS = 20 * 60 * 60_000;
/** Deletions waiting for the account, per kind. The oldest go first; what they named would come back. */
const MOST_DELETIONS = 2000;
/** This computer's record that it names what was deleted, for the computers that still have to guess (account-sync.md "Older computers"). */
const namesId = (device) => `names-${device}`;
const visitedAt = (data) => Number(data?.lastVisitTime) || 0;
/** Pages of the history that are too old, or too many, to stay on the account. */
export function expiredVisits(records, now = Date.now()) {
  const live = Object.entries(records).filter(([, record]) => !record.deleted).map(([id, record]) => [id, visitedAt(record.data)]).sort((x, y) => y[1] - x[1]);
  return live.filter(([, at], i) => i >= HISTORY_KEEP || (at > 0 && now - at > HISTORY_KEEP_MS)).map(([id]) => id);
}
// Another computer's setting change is pulled at most this long after it was sent (a quick tick), not
// at the 5-minute background sync: s10b (2026-12-11) waited 90 s for a test laptop's light theme on the VM,
// which only pulled settings every 5 minutes, and it never arrived in the take.
export const SETTINGS_PULL_MS = 30_000;
const BROWSER_APP = "org.appmage.Browser";
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
// A request that never reached the sync service. The words are what Settings shows
// (it translates by code); the library message ("fetch failed") only goes to the log.
export const OFFLINE_CODE = "SYNC_OFFLINE";
export const UNREACHABLE_CODE = "SYNC_UNREACHABLE";
const NETWORK_CODES = new Set([OFFLINE_CODE, UNREACHABLE_CODE]);
const offlineProblem = () => problem(OFFLINE_CODE, "Offline, will sync when connected.");
const unreachableProblem = () => problem(UNREACHABLE_CODE, "Couldn't reach the sync service. Sync tries again shortly.");
const textHash = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 32);
export const settingsCollection = (category) => `settings-${category}`;

const accountChangedProblem = () => problem("SYNC_ACCOUNT_CHANGED", SYNC_OFF_FOR_ACCOUNT);
const sameSync = (a, b) => a?.login === b.login && a.portal === b.portal;

export default class AccountSyncService extends BaseService {
  constructor(appServer, config) {
    super(appServer, config);
    this.queue = Promise.resolve();
    this.state = null;
    this.key = null;
    this.timers = {};
    this.clipboardWatch = null;
    this.fetchImpl = null; // tests
    this.keyStoreOverride = null; // tests
    this.homeOverride = null; // tests
    this.settingsOverride = null; // tests: { get(group), apply(group, changes) }
    this.clipboardOverride = null; // tests: { read(), write(text) }
    this.notifyOverride = null; // tests
    this.personalOverride = null; // tests: { apps, accounts, wifi } adapters
    // Key requests notified by this run: a restart loses the notification itself, so a request
    // still waiting is notified again once after it (a known gap).
    this.notifiedThisRun = new Set();
  }

  async initialize() {
    // Installed system, first login: the portable settings carried from the live session (the
    // installer's "What comes with you"), applied like a sync and then removed.
    setTimeout(() => this.applyCarriedSettings().catch((error) => this.log.warn("Carried settings not applied", { code: error?.code })), 0).unref?.();
    // Background sync: with the Browser closed, changes still go out and come in.
    if (this.config?.background === false) return;
    // No tick while offline, never two at once, and one full sync as soon as it is back.
    this.online = new OnlineGate(this.appServer, { onOnline: () => this.runTick("background"), log: this.log }).start();
    this.timers.background = setInterval(() => this.runTick("background"), BACKGROUND_MS);
    this.timers.fast = setInterval(() => this.runTick("fast"), FAST_MS);
    this.timers.background.unref?.();
    this.timers.fast.unref?.();
    const settings = await this.appServer.getService("OSConfigurationService").catch(() => null);
    this.stopSettingsListener = settings?.onSettingsSaved?.((name, value, { by, undone, removed, settled } = {}) => this.settingsSaved(name, by, { undone: undone && { keys: undone, value }, removed, settled }));
    this.refreshClipboardWatch().catch(() => {});
  }

  async destroy() {
    for (const timer of Object.values(this.timers)) { clearInterval(timer); clearTimeout(timer); }
    this.online?.stop();
    this.stopSettingsListener?.();
    this.stopClipboardWatch();
  }

  /**
   * One background tick ("fast" or "background"): skipped while offline and while another tick is
   * still running (a 30 s request must never pile up behind a 20 s timer). Resolves to whether it ran.
   */
  async runTick(kind) {
    if (this.online?.offline) return false;
    if (this._tickInFlight) return false;
    this._tickInFlight = kind;
    try {
      await (kind === "fast" ? this.fastTick() : this.backgroundTick());
    } catch (error) {
      this.log.debug?.(kind === "fast" ? "Quick sync skipped" : "Background sync skipped", { code: error.code || error.message });
    } finally {
      this._tickInFlight = null;
    }
    return true;
  }

  // ── plumbing ──
  async account() { return this.appServer.getService("AppMageAccountService"); }

  dir() { return path.join(dataHomeOf(this.homeOverride || os.homedir()), "appmage", "sync"); }

  /** This device's long-term X25519 key pair for key rotation (SyncDevices), in the keyring. */
  async deviceKeys() {
    const store = this.deviceKeyStoreOverride || keyringStore(await this.appServer.getService("KeyringService"), DEVICE_ITEM_TYPE);
    const saved = await store.load();
    if (saved?.secret) return JSON.parse(Buffer.from(saved.secret, "base64").toString("utf8"));
    const pair = await newDeviceKeyPair();
    await store.save({ label: "AppMage sync device key", secret: Buffer.from(JSON.stringify(pair)).toString("base64"), attributes: { type: DEVICE_ITEM_TYPE } });
    return pair;
  }

  async keyStore() {
    if (this.keyStoreOverride) return this.keyStoreOverride;
    return keyringStore(await this.appServer.getService("KeyringService"), KEY_ITEM_TYPE);
  }

  /** One sync at a time, so two windows reconciling never interleave their mirrors. */
  serial(fn, { turnsOn = false } = {}) {
    const job = async () => {
      if (await this.positionsOfThisAccount() && !turnsOn) throw accountChangedProblem();
      return fn();
    };
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => {});
    return run;
  }

  async loadState() {
    if (this.state) return this.state;
    const saved = await readJsonSafe(path.join(this.dir(), "state.json"), null);
    this.state = saved && typeof saved === "object" ? saved : {};
    this.state.kinds ||= {};
    this.state.categories ||= {};
    this.state.lastSync ||= {};
    this.state.notified ||= {};
    this.state.auto ||= {};
    this.state.deleted ||= {};
    delete this.state.held; // up to 0.3: what this login once held; a deletion is named now
    this.state.offered ||= {};
    if (!this.state.device?.id) this.state.device = { id: `${os.hostname().replace(/[^A-Za-z0-9-]/gu, "").slice(0, 24) || "pc"}-${randomBytes(4).toString("hex")}`, name: os.hostname().slice(0, 64) };
    return this.state;
  }

  async saveState() {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(this.dir(), "state.json"), this.state, { mode: 0o600 });
  }

  /** Whose sync is meant: the login in use and the portal it is signed in to. Null when that can't be told now. */
  async whoseSync() {
    try {
      const account = await this.account(), login = await account.activeLogin?.();
      return login ? { login: loginIdOf(login.attributes), portal: String(await account.portalUrl()).replace(/\/+$/u, "") } : null;
    } catch (error) {
      this.log.debug("Whose sync it is can't be told now", { code: error?.code });
      return null;
    }
  }

  /** After the job that runs now: a job turns sync off before it does anything else. */
  turnOffForAccount() { this.serial(async () => {}).catch((error) => { if (error?.code !== "SYNC_ACCOUNT_CHANGED") this.log.warn("Sync could not turn itself off", { code: error?.code }); }); }

  /** Whether the login in use belongs to another account or portal than what is stored here. */
  async anotherAccount() {
    const { account } = await this.loadState();
    if (!account) return null;
    const now = await this.whoseSync();
    return now && !sameSync(account, now) ? now : null;
  }

  /**
   * What is stored about the sync (how far this computer has read, what it last agreed on, what waits to be
   * deleted, a half done change of the key) belongs to one account at one portal; every account counts its
   * changes by itself. With another one it is dropped, and sync turns itself off: what is on this computer
   * goes there only when the person turns it on, which is a first link. Asked before each job.
   * Signed out, or not to be told: everything stays. Stored before this was kept: it is the present account's.
   * True when it turned sync off now.
   */
  async positionsOfThisAccount() {
    const state = await this.loadState();
    if (!state.account) {
      const now = state.on ? await this.whoseSync() : null;
      if (now) { state.account = now; await this.saveState(); }
      return false;
    }
    const now = await this.anotherAccount();
    if (!now) return false;
    await this.resetMirrors(); // the account is noted last: interrupted here, the next job does all of it again
    await rm(this.handoverFile(), { force: true });
    await rm(this.rotationFile(), { force: true });
    await (await this.pendingKeyStore()).remove?.();
    const wasOn = Boolean(state.on);
    for (const known of ["generation", "namesSince", "lastError", "keyRequestError", "handoverCleanup", "clipboardFrom", "tellAgain", "toldGaveBack"]) delete state[known];
    Object.assign(state, { account: now, on: false, chosen: false, deleted: {}, lastSync: {}, offered: {}, keyStale: false }, wasOn ? { offReason: "account" } : {});
    await this.saveState();
    if (!wasOn) return false;
    this.log.info("Another account or portal is in use: sync turned itself off");
    await this.refreshClipboardWatch().catch((error) => this.log.debug("Clipboard watch not refreshed", { code: error?.code }));
    this.changed();
    await this.notify(syncOffForAccountNotice(await serverText(this.appServer)));
    return true;
  }

  async loadMirror(collection) {
    return (await readJsonSafe(path.join(this.dir(), `${collection}.json`), null)) || emptyMirror();
  }

  async saveMirror(collection, mirror) {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(this.dir(), `${collection}.json`), mirror, { mode: 0o600 });
  }

  /** The portal's sync API as this person, with a token that carries the `sync` scope. */
  /**
   * The sync store, with every write carrying this computer's key generation: after a rotation the
   * store refuses a writer still on the old key (SYNC_STALE_GENERATION) instead of letting it mix
   * old-key records in.
   */
  async portal() {
    // Everything that asks or tells the account comes through here, also what is no job of its own.
    if (await this.anotherAccount()) {
      this.turnOffForAccount();
      throw accountChangedProblem();
    }
    const raw = this.portalOverride ? await this.portalOverride() : await this.portalClient();
    const generation = () => Number(this.state?.generation) || 0;
    // The hand-over messages are protected by X25519 and the check code, not the sync key: they go
    // out on the account's current generation, so a new, stale or removed computer can ask after any
    // rotation (live test bug 2). Data collections keep this computer's own generation (the fence).
    const current = async () => Number((await raw.info())?.generation) || 0;
    return { ...raw, raw, write: async (collection, records, device, opts = {}) => raw.write(collection, records, device,
      { generation: opts.generation ?? (HANDOVER_COLLECTIONS.has(collection) ? await current() : generation()) }) };
  }

  async portalClient() {
    const account = await this.account();
    const session = await account.accountSession().current();
    if (!session?.token) throw problem("SYNC_SIGN_IN", "Add your AppMage Account first (Settings › Online Accounts).");
    if (!String(session.scope || "").split(/\s+/u).includes("sync")) {
      throw problem("SYNC_SIGN_IN_AGAIN", "Your AppMage Account sign-in was made before sync existed. Sign in again to allow sync.");
    }
    const base = `${await account.portalUrl()}/public/sync/v1`;
    const call = async (method, url, body) => {
      if (this.online?.offline) throw offlineProblem();
      let response;
      try {
        response = await (this.fetchImpl || fetch)(`${base}${url}`, {
          method, signal: AbortSignal.timeout(30_000),
          headers: { authorization: `Bearer ${session.token}`, ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      } catch (error) {
        if (!isNetworkError(error)) throw error;
        this.log.debug?.("Sync request did not reach the portal", { error: error.message });
        throw this.online?.offline ? offlineProblem() : unreachableProblem();
      }
      // A network sign-in page (or any proxy) answers with HTML, often 200: that is not the sync
      // service refusing anything, it never reached it.
      const type = String(response.headers?.get?.("content-type") || "");
      if (/html/iu.test(type)) {
        this.log.debug?.("Sync answer was not the sync service", { status: response.status, type: type.slice(0, 60) });
        throw unreachableProblem();
      }
      const json = await response.json().catch(() => null);
      if (!json && response.ok) throw unreachableProblem();
      if (!response.ok || !json?.ok) {
        const code = json?.code === "INSUFFICIENT_SCOPE" ? "SYNC_SIGN_IN_AGAIN" : json?.code === "SYNC_QUOTA" ? "SYNC_QUOTA"
          : json?.code === "STALE_GENERATION" ? "SYNC_STALE_GENERATION" : response.status === 401 ? "SYNC_SIGN_IN" : "SYNC_PORTAL_REFUSED";
        throw problem(code, json?.message || `The portal refused sync (${response.status}).`);
      }
      return json;
    };
    return {
      info: () => call("GET", "/info"),
      read: (collection, since) => call("GET", `/collections/${collection}?since=${Number(since) || 0}`),
      write: (collection, records, device, { generation = 0 } = {}) => call("POST", `/collections/${collection}`, { device, records, generation }),
      collections: () => call("GET", "/collections"),
      rotate: ({ from, to, rotation }) => call("POST", "/rotate", { from, to, rotation }),
      wipe: () => call("DELETE", ""),
    };
  }

  // ── the sync key ──
  async localKey() {
    if (this.key) return this.key;
    const saved = await (await this.keyStore()).load();
    if (!saved?.secret) return null;
    this.key = Buffer.from(saved.secret, "base64");
    return this.key;
  }

  async saveKey(key) {
    await (await this.keyStore()).save({ label: "AppMage sync key", secret: key.toString("base64"), attributes: { type: KEY_ITEM_TYPE, keyId: keyIdOf(key) } });
    this.key = key;
  }

  /**
   * Make sure this computer holds the account's sync key: the first computer makes one; another
   * computer asks one that has it (the person allows it there), or takes the sync code.
   */
  async ensureKey(portal) {
    const rotating = await this.loadRotation();
    if (rotating && !["completed", "resend"].includes(rotating.step)) {
      throw problem("SYNC_ROTATING", "This computer is switching your computers to a new sync key. Sync continues when it finishes.");
    }
    const key = await this.localKey();
    const { records: meta } = await portal.read(META, 0);
    this.metaRows = meta;
    const remote = meta.find((r) => r.id === KEYCHECK && !r.deleted);
    if (!remote) {
      const fresh = key || newSyncKey();
      if (!key) await this.saveKey(fresh);
      await portal.write(META, [{ id: KEYCHECK, payload: encryptRecord(fresh, META, KEYCHECK, { keyId: keyIdOf(fresh) }) }], (await this.loadState()).device.id);
      return fresh;
    }
    if (!key) {
      const asked = await this.requestKeyWith(portal).catch((error) => { this.log.warn(`Key request not sent: ${error.code || error.message}`); return null; });
      throw problem("SYNC_NEEDS_CODE", asked
        ? `Your other computer already syncs. On it, allow this computer when it asks, after checking that both show the same code, or enter its sync code here.`
        : "Your other computer already syncs. Enter its sync code here (on that computer: Settings › Online Accounts › AppMage Account › Show sync code), or start over.", asked ? { checkCode: asked.checkCode } : {});
    }
    let check = null;
    try { check = decryptRecord(key, META, KEYCHECK, remote.payload); } catch {
      const rotated = await this.takeRotatedKey(portal, remote).catch((error) => {
        if (error.code === "SYNC_ROTATING") throw error;
        this.log.warn(`Rotated key not taken: ${error.code || error.message}`);
        return null;
      });
      if (rotated) return rotated;
      // Stale: the account's key changed (Start over elsewhere, a rotation, removed and added back).
      // Kept until a key that opens the account's key check replaces it (hand-over or recovery code).
      const stale = await this.loadState();
      if (!stale.keyStale) { stale.keyStale = true; await this.saveState(); }
      throw problem("SYNC_KEY_MISMATCH", "This computer's sync key is out of date. Approve this computer on another device, or use your recovery code.");
    }
    // The account's key generation (after a rotation, or for a computer that joined with the code).
    const state = await this.loadState();
    if (state.keyStale) { state.keyStale = false; await this.saveState(); }
    if (Number(check?.gen) > (Number(state.generation) || 0)) { state.generation = Number(check.gen); await this.saveState(); }
    return key;
  }

  // ── the person's devices and key rotation (SyncDevices) ──

  /** Publish (or refresh) this device's record: name, kind, last seen, public key, MAC. */
  async registerDevice(portal, key) {
    const state = await this.loadState();
    const { publicKey } = await this.deviceKeys();
    const row = (await portal.read(DEVICES_COLLECTION, 0)).records.find((r) => r.id === state.device.id && !r.deleted);
    const mine = row && decodeDevice(row.payload, row.id, key);
    if (mine?.verified && mine.publicKey === publicKey && mine.name === state.device.name && Date.now() - mine.at < DEVICE_SEEN_MS) return;
    await portal.write(DEVICES_COLLECTION, [{ id: state.device.id, payload: encodeDevice(key, state.device.id, { name: state.device.name, kind: "computer", publicKey, at: Date.now() }) }], state.device.id);
  }

/** Every record of a collection, page by page to the last one (a failed page throws). */
  async readAll(portal, collection) {
    const records = [];
    let since = 0;
    for (let page = 0; page < 10_000; page++) {
      const r = await portal.read(collection, since);
      records.push(...(r.records || []));
      if (!r.more) return records;
      if (!(r.cursor > since)) throw problem("SYNC_PAGING", `Reading ${collection} did not advance.`);
      since = r.cursor;
    }
    throw problem("SYNC_PAGING", `Too many pages in ${collection}.`);
  }

  async verifiedDevices(portal, key) {
    return (await this.readAll(portal, DEVICES_COLLECTION)).filter((r) => !r.deleted)
      .map((r) => decodeDevice(r.payload, r.id, key)).filter((d) => d?.verified);
  }

  /** "Computers I sync to": every device that holds the key (MAC-checked), this one marked. */
  async computers() {
    const key = await this.localKey();
    if (!key) return { ok: true, computers: [] };
    const state = await this.loadState();
    const portal = await this.portal();
    await this.registerDevice(portal, key).catch(() => {});
    // lastSeen is informational: the MAC covers name, kind and key, not the time.
    const list = (await this.verifiedDevices(portal, key)).map((d) => ({ id: d.id, name: d.name, kind: d.kind, lastSeen: d.at, here: d.id === state.device.id }));
    return { ok: true, computers: list.sort((x, y) => Number(y.here) - Number(x.here) || y.lastSeen - x.lastSeen) };
  }

  // ── durable key rotation (Remove / Report lost) ──
  //
  // A journal (rotation.json, 0600) and the pending key (keyring, `appmage-sync-key-pending`) make
  // the rotation resumable after a crash at any step:
  //   prepare  (nothing changes): every device page read and MAC-checked, an envelope sealed to each
  //            remaining device, the new device records, and every collection on the account read to
  //            its last page and opened with the current key (a failure aborts here, cleanly)
  //   bump     the account's key generation, compare-and-set with this rotation's id: from now on the
  //            store refuses writers still on the old key (SYNC_STALE_GENERATION)
  //   publish  the new key check, the envelopes, every collection re-encrypted from the account
  //            (what this computer doesn't sync is kept too), the device records; idempotent
  //   complete a marker (meta/rotation, under the new key): only now do other devices take the key,
  //            so they never see half of it; this computer promotes the key
  //   resend   a sync under the new key; if it fails, Settings shows it and the next sync retries
  rotationFile() { return path.join(this.dir(), "rotation.json"); }
  async loadRotation() { return readJsonSafe(this.rotationFile(), null); }
  async saveRotation(r) {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.rotationFile(), r, { mode: 0o600 });
  }

  pendingKeyStore() {
    return this.pendingKeyStoreOverride || this.appServer.getService("KeyringService").then((k) => keyringStore(k, PENDING_KEY_TYPE));
  }

  async checkpoint(rotation, step) {
    rotation.step = step;
    await this.saveRotation(rotation);
    await this.rotationFault?.(step);
  }

  /**
   * Remove a device (or report it lost): a new sync key for every remaining device; the removed one
   * gets nothing and can't read what syncs from then on. The person's decision only. Report lost
   * (branch secure-p1) adds its own steps through `onComputerLost`.
   */
  async removeComputer({ computerId, reason = "removed" } = {}) {
    refuseAgentWithoutYes("AccountSyncRpc.removeComputer");
    await this.resumeRotation();
    const oldKey = await this.localKey();
    if (!oldKey) throw problem("SYNC_NO_KEY", "This computer has no sync key.");
    const rotation = await this.serial(async () => {
      const state = await this.loadState();
      if (computerId === state.device.id) throw problem("SYNC_REMOVE_SELF", "To stop syncing this computer, turn sync off here.");
      const portal = await this.portal();
      // ── prepare: nothing on the account changes until all of this has worked ──
      const devices = await this.verifiedDevices(portal, oldKey);
      const removed = devices.find((d) => d.id === computerId);
      if (!removed) throw problem("SYNC_NO_SUCH_COMPUTER", "That computer isn't syncing.");
      const remaining = devices.filter((d) => d.id !== computerId);
      if (!remaining.some((d) => d.id === state.device.id)) {
        remaining.push({ id: state.device.id, name: state.device.name, kind: "computer", publicKey: (await this.deviceKeys()).publicKey, at: Date.now() });
      }
      for (const collection of await this.rotatableCollections(portal)) {
        // A record no key here opens would be lost by a rotation: refuse before anything changes.
        for (const r of await this.readAll(portal, collection)) {
          if (!r.deleted && this.reopen([oldKey], collection, r) === null) {
            throw problem("SYNC_UNREADABLE", "Some synced data can't be read with this computer's key, so the key can't be changed. Sync from a computer that has the current key first.");
          }
        }
      }
      const key = newSyncKey();
      const keyId = keyIdOf(key);
      const from = Number(state.generation) || 0;
      const envelopes = [];
      for (const d of remaining) if (d.id !== state.device.id) envelopes.push({ id: d.id, payload: await sealToDevice(key, keyId, d.id, d.publicKey) });
      const deviceRecords = remaining.map((d) => ({ id: d.id, payload: encodeDevice(key, d.id, { ...d, at: d.id === state.device.id ? Date.now() : d.at }) }));
      await (await this.pendingKeyStore()).save({ label: "AppMage sync key (rotating)", secret: key.toString("base64"), attributes: { type: PENDING_KEY_TYPE, keyId } });
      const r = { id: randomBytes(9).toString("base64url"), from, to: from + 1, keyId, reason, removed: { id: removed.id, name: removed.name },
        envelopes, deviceRecords, at: Date.now() };
      await this.checkpoint(r, "prepared");
      return r;
    });
    const out = await this.continueRotation(rotation);
    return { ok: true, removed: rotation.removed.name, reason, ...(out.resendPending ? { resendPending: true } : {}) };
  }

  /** Collections a rotation re-encrypts: everything on the account but key exchange and devices. */
  async rotatableCollections(portal) {
    const listed = await portal.collections?.().then((r) => r?.collections || []);
    if (!Array.isArray(listed)) throw problem("SYNC_PORTAL_REFUSED", "The account's collections could not be listed.");
    const skip = new Set([META, DEVICES_COLLECTION, ROTATE_COLLECTION, REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION]);
    return listed.filter((c) => !skip.has(c));
  }

  /** A record opened with the first key that fits; null if none does. */
  reopen(keys, collection, record) {
    for (const k of keys) { try { return decryptRecord(k, collection, record.id, record.payload); } catch { /* next key */ } }
    return null;
  }

  async resumeRotation() {
    const rotation = await this.loadRotation();
    if (!rotation) return null;
    return this.continueRotation(rotation);
  }

  async continueRotation(rotation) {
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      const pending = await (await this.pendingKeyStore()).load();
      const local = await this.localKey();
      // The new key is the pending one, or the local one once promoted (a crash can fall between
      // promoting it and the "completed" checkpoint).
      const candidates = [pending?.secret ? Buffer.from(pending.secret, "base64") : null, local].filter(Boolean);
      const key = candidates.find((k) => keyIdOf(k) === rotation.keyId) || null;
      if (!key) {
        await rm(this.rotationFile(), { force: true });
        throw problem("SYNC_ROTATION_LOST", "The new sync key was lost before the switch finished. Remove the computer again.");
      }
      const oldKey = local && keyIdOf(local) !== rotation.keyId ? local : null;
      const write = (collection, records) => this.writeBatches(portal, collection, records, state.device.id, rotation.to);
      if (rotation.step === "prepared") {
        try { await portal.rotate({ from: rotation.from, to: rotation.to, rotation: rotation.id }); } catch (error) {
          if (error.code === "SYNC_STALE_GENERATION") {
            // Someone else rotated first: nothing of ours was published.
            await rm(this.rotationFile(), { force: true });
            await (await this.pendingKeyStore()).remove?.();
          }
          throw error;
        }
        await this.checkpoint(rotation, "bumped");
      }
      if (rotation.step === "bumped" || rotation.step === "publishing") {
        await this.checkpoint(rotation, "publishing");
        await write(META, [{ id: KEYCHECK, payload: encryptRecord(key, META, KEYCHECK, { keyId: rotation.keyId, gen: rotation.to }) }]);
        // Who names what was deleted stays known, and since when (namedDeletions): the row's own change number is new now.
        const names = [];
        for (const r of await this.readAll(portal, META)) {
          if (r.deleted || !r.id.startsWith(namesId(""))) continue;
          try { decryptRecord(key, META, r.id, r.payload); continue; } catch { /* still on the old key */ }
          const value = this.reopen([oldKey].filter(Boolean), META, r);
          names.push(value ? { id: r.id, payload: encryptRecord(key, META, r.id, { since: Number(value.since) || Number(r.modified) || 0 }) } : { id: r.id, deleted: true });
        }
        if (names.length) await write(META, names);
        if (rotation.envelopes.length) await write(ROTATE_COLLECTION, rotation.envelopes);
        // Re-read now that no old-key writer can land: what this computer doesn't sync is kept too.
        for (const collection of await this.rotatableCollections(portal)) {
          const out = [];
          for (const r of await this.readAll(portal, collection)) {
            if (r.deleted) continue;
            try { decryptRecord(key, collection, r.id, r.payload); continue; } catch { /* still on the old key */ }
            const value = this.reopen([oldKey].filter(Boolean), collection, r);
            // Unreadable here (e.g. written after prepare): kept exactly as it is, never tombstoned.
            if (value !== null) out.push({ id: r.id, payload: encryptRecord(key, collection, r.id, value) });
          }
          if (out.length) await write(collection, out);
        }
        await write(DEVICES_COLLECTION, [...rotation.deviceRecords, { id: rotation.removed.id, deleted: true }]);
        await this.checkpoint(rotation, "published");
      }
      if (rotation.step === "published") {
        await write(META, [{ id: ROTATION_MARK, payload: encryptRecord(key, META, ROTATION_MARK, { gen: rotation.to, keyId: rotation.keyId, complete: true }) }]);
        await this.saveKey(key);
        state.generation = rotation.to;
        await this.saveState();
        await (await this.pendingKeyStore()).remove?.();
        await this.rotationFault?.("promoted");
        this.log.info("Sync key rotated after removing a computer", { reason: rotation.reason, remaining: rotation.deviceRecords.length });
        if (rotation.reason === "lost" && !rotation.hooked) {
          await this.onComputerLost?.({ computerId: rotation.removed.id, name: rotation.removed.name }).catch((error) => this.log.warn(`Report-lost hook failed: ${error.message}`));
          rotation.hooked = true;
        }
        await this.checkpoint(rotation, "completed");
      }
      return null;
    }).then(async () => {
      // resend (outside the queue: syncNow takes it itself)
      const r = await this.loadRotation();
      if (!r) return { resendPending: false };
      if (r.step === "completed") { r.step = "resend"; await this.saveRotation(r); }
      try {
        await this.rotationFault?.("resend");
        if ((await this.loadState()).on) await this.syncNowInner();
        await rm(this.rotationFile(), { force: true });
        this.changed();
        return { resendPending: false };
      } catch (error) {
        r.error = error.code || "SYNC_FAILED";
        await this.saveRotation(r);
        this.changed();
        return { resendPending: true };
      }
    });
  }

  async writeBatches(portal, collection, records, device, generation) {
    for (let i = 0; i < records.length; i += 200) await portal.write(collection, records.slice(i, i + 200), device, { generation });
  }

  async resetMirrors() {
    const schema = await loadSettingsSchema().catch(() => null);
    const collections = [...Object.values(KINDS).map((k) => k.collection).filter(Boolean),
      ...new Set(portableSettings(schema).map((g) => settingsCollection(g.category)))];
    for (const collection of collections) await this.saveMirror(collection, emptyMirror());
  }

  /**
   * On a remaining device: the new key sealed to it after another device was removed, taken only
   * once the rotation's completion marker is on the account (never half a switch).
   */
  async takeRotatedKey(portal, keycheck) {
    const state = await this.loadState();
    const row = (await this.readAll(portal, ROTATE_COLLECTION)).find((r) => r.id === state.device.id && !r.deleted);
    if (!row) return null;
    const key = await openRotation(row.payload, state.device.id, (await this.deviceKeys()).privateKey);
    const check = decryptRecord(key, META, KEYCHECK, keycheck.payload); // a sealed key that isn't the account's is refused
    const markRow = (await portal.read(META, 0)).records.find((r) => r.id === ROTATION_MARK && !r.deleted);
    const mark = markRow ? this.reopen([key], META, markRow) : null;
    if (!mark?.complete || Number(mark.gen) !== Number(check.gen)) {
      throw problem("SYNC_ROTATING", "Your computers are switching to a new sync key. Sync continues in a moment.");
    }
    await this.saveKey(key);
    await this.resetMirrors();
    state.generation = Number(check.gen) || 0;
    await this.saveState();
    await portal.write(ROTATE_COLLECTION, [{ id: state.device.id, deleted: true }], state.device.id).catch(() => {});
    this.log.info("Took the new sync key after a computer was removed");
    return key;
  }

  // ── key hand-over (SyncHandover: a check code with a hash commitment) ──
  handoverFile() { return path.join(this.dir(), "handover.json"); }
  answersFile() { return path.join(this.dir(), "handover-answers.json"); }

  async loadHandover() {
    const saved = await readJsonSafe(this.handoverFile(), null);
    return saved?.request?.commitment && saved?.privateKey && saved?.publicKey && isFresh(saved.request) ? saved : null;
  }

  async saveHandover(waiting) {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.handoverFile(), waiting, { mode: 0o600 });
  }

  /** On the new computer: the code to show, once the other computer has answered (null before). */
  async waitingCode(waiting) {
    if (!waiting?.peerPublic) return null;
    const session = await this.newSideSession(waiting);
    return session.checkCode;
  }

  newSideSession(waiting) {
    return handoverSession({ privateKey: waiting.privateKey, peerPublic: waiting.peerPublic,
      transcript: { requestId: waiting.request.requestId, commitment: waiting.request.commitment, newPublic: waiting.publicKey, existingPublic: waiting.peerPublic } });
  }

  /** Ask the person's other computers for the key (a fresh request, or the one still waiting). */
  async requestKeyWith(portal) {
    const state = await this.loadState();
    const waiting = await this.loadHandover();
    if (waiting) return { checkCode: await this.waitingCode(waiting), expiresAt: waiting.request.at + REQUEST_TTL_MS };
    const { request, publicKey, privateKey } = await newKeyRequest({ computer: state.device.name });
    await this.saveHandover({ request, publicKey, privateKey });
    // Only the commitment goes out now; the key itself after the other computer has answered. A
    // request that didn't go out is dropped and reported, never shown as waiting.
    try {
      await portal.write(REQUEST_COLLECTION, [{ id: state.device.id, payload: encodeRequest(request) }], state.device.id);
    } catch (error) {
      await rm(this.handoverFile(), { force: true });
      state.keyRequestError = { code: error.code || "SYNC_FAILED", at: Date.now() };
      await this.saveState();
      this.changed();
      throw error;
    }
    if (state.keyRequestError) { state.keyRequestError = null; await this.saveState(); }
    this.changed();
    return { checkCode: null, expiresAt: request.at + REQUEST_TTL_MS };
  }

  /** This computer's key no longer opens the account's key check (null when there is no check). */
  async keyIsStale(portal) {
    const key = await this.localKey();
    if (!key) return false;
    const remote = (await portal.read(META, 0)).records.find((r) => r.id === KEYCHECK && !r.deleted);
    if (!remote) return false;
    try { decryptRecord(key, META, KEYCHECK, remote.payload); return false; } catch { return true; }
  }

  async requestKey() {
    // Allowed without a key, or with a stale one (it stays until a verified key replaces it). Checked
    // and recorded in the queue, so status shows the request and checkKeyGrant keeps polling even
    // before the next local sync notices the change.
    return this.serial(async () => {
      const portal = await this.portal();
      if (await this.localKey()) {
        if (!(await this.keyIsStale(portal))) throw problem("SYNC_HAS_KEY", "This computer already holds the sync key.");
        const state = await this.loadState();
        if (!state.keyStale) { state.keyStale = true; await this.saveState(); }
      }
      return { ok: true, ...(await this.requestKeyWith(portal)) };
    });
  }

  /**
   * Before a received key replaces one this computer already holds: the account's key check must be
   * there and open with the new key (a missing check proves nothing, so the old key is kept).
   */
  async verifyReplacement(portal, key, remote = undefined) {
    const check = remote === undefined ? (await portal.read(META, 0)).records.find((r) => r.id === KEYCHECK && !r.deleted) : remote;
    if (!check) {
      if (await this.localKey()) throw problem("SYNC_NO_KEY_CHECK", "Your account has no sync key check right now, so this computer keeps its key. Try again in a moment.");
      return false;
    }
    decryptRecord(key, META, KEYCHECK, check.payload); // a key that doesn't match the account is refused
    return true;
  }

  /**
   * The new computer's hand-over records leave the portal once it has the key: the request first
   * (so an approver can't answer it again meanwhile), then the answer and the grant. Best effort; a
   * failure keeps `handoverCleanup` set and the next sync tries again (live item 5).
   */
  async cleanupHandover(portal, state) {
    let failed = false;
    for (const collection of [REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION]) {
      await portal.write(collection, [{ id: state.device.id, deleted: true }], state.device.id).catch(() => { failed = true; });
    }
    state.handoverCleanup = failed;
    await this.saveState();
  }

  /** On the new computer: reveal its key once answered, then take the key once allowed. */
  async checkKeyGrant() {
    const waiting = await this.loadHandover();
    if (!waiting || (await this.localKey() && !(await this.loadState()).keyStale)) return { ok: true, received: false };
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      if (!waiting.peerPublic) {
        const row = (await portal.read(RESPONSE_COLLECTION, 0)).records.find((r) => r.id === state.device.id && !r.deleted);
        const response = row && decodeResponse(row.payload);
        if (!response || response.requestId !== waiting.request.requestId) return { ok: true, received: false, checkCode: null };
        // The first answer is kept for good: a later one (a portal swapping keys after seeing
        // ours) is never used for the code or the grant.
        waiting.peerPublic = response.publicKey;
        waiting.approver = response.kind;
        await this.saveHandover(waiting);
        await portal.write(REQUEST_COLLECTION, [{ id: state.device.id, payload: encodeRequest(revealRequest(waiting.request, waiting.publicKey)) }], state.device.id);
        this.changed();
        return { ok: true, received: false, checkCode: await this.waitingCode(waiting) };
      }
      const session = await this.newSideSession(waiting);
      const grant = (await portal.read(GRANT_COLLECTION, 0)).records.find((r) => r.id === state.device.id && !r.deleted);
      if (!grant) return { ok: true, received: false, checkCode: session.checkCode };
      const key = openKey(grant.payload, session);
      // Rechecked now: the grant must open the account's key check; with a key held here, a check
      // must exist (otherwise the old key stays).
      await this.verifyReplacement(portal, key);
      await this.saveKey(key);
      state.handoverCleanup = true;
      await this.cleanupHandover(portal, state);
      await rm(this.handoverFile(), { force: true });
      state.lastError = null;
      state.keyStale = false;
      await this.saveState();
      this.changed();
      this.log.info("Sync key received from another computer");
      return { ok: true, received: true };
    });
  }

  async loadAnswers() { return (await readJsonSafe(this.answersFile(), null)) || {}; }
  async saveAnswers(answers) {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.answersFile(), answers, { mode: 0o600 });
  }

  /** This computer's side of a request it answered, once the other computer revealed its key. */
  async existingSideSession(request, answer) {
    return handoverSession({ privateKey: answer.privateKey, peerPublic: request.publicKey,
      // The commitment this computer saw before answering, not whatever the record says now.
      transcript: { requestId: answer.requestId, commitment: answer.commitment, newPublic: request.publicKey, existingPublic: answer.publicKey } });
  }

  /**
   * On a computer that holds the key: the other computers asking for it. A new request is
   * answered (this computer's own key pair, made after seeing the commitment); a request is
   * listed with its check code once the other computer has revealed its key.
   */
  async keyRequests() {
    if (!await this.localKey()) return { ok: true, requests: [] };
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      const granted = new Set((await portal.read(GRANT_COLLECTION, 0)).records.filter((r) => !r.deleted).map((r) => r.id));
      const responses = new Map((await portal.read(RESPONSE_COLLECTION, 0)).records.filter((r) => !r.deleted).map((r) => [r.id, decodeResponse(r.payload)]));
      const answers = await this.loadAnswers();
      let answersChanged = false;
      const out = [];
      for (const row of (await portal.read(REQUEST_COLLECTION, 0)).records) {
        if (row.deleted || row.id === state.device.id || granted.has(row.id)) continue;
        const request = decodeRequest(row.payload);
        if (!isFresh(request)) continue;
        const response = responses.get(row.id);
        let answer = answers[row.id]?.requestId === request.requestId ? answers[row.id] : null;
        if (!answer && !(response && response.requestId === request.requestId)) {
          const made = await newKeyResponse(request, { responderId: state.device.id });
          answer = { requestId: request.requestId, commitment: made.commitment, publicKey: made.publicKey, privateKey: made.privateKey, at: Date.now() };
          answers[row.id] = answer;
          answersChanged = true;
          await portal.write(RESPONSE_COLLECTION, [{ id: row.id, payload: encodeResponse(made.response) }], state.device.id);
          continue;
        }
        // Another of the person's computers answered it, or the answer on the portal isn't ours.
        if (!answer || !response || response.publicKey !== answer.publicKey || !request.publicKey) continue;
        try {
          const session = await this.existingSideSession(request, answer);
          out.push({ computerId: row.id, requestId: request.requestId, computer: request.computer || row.id, kind: request.kind, checkCode: session.checkCode, at: request.at });
        } catch (error) {
          this.log.warn(`Key request ignored: ${error.code || error.message}`, { computer: request.computer });
        }
      }
      for (const [id, a] of Object.entries(answers)) if (Date.now() - (a.at || 0) > REQUEST_TTL_MS) { delete answers[id]; answersChanged = true; }
      if (answersChanged) await this.saveAnswers(answers);
      return { ok: true, requests: out };
    });
  }

  /** The person allowed another of their computers (after comparing the check code): seal the key to it. */
  async approveKeyRequest({ computerId, requestId }) {
    // The person's own decision, also when the Assistant asks them for it.
    refuseAgentWithoutYes("AccountSyncRpc.approveKeyRequest");
    const key = await this.localKey();
    if (!key) throw problem("SYNC_NO_KEY", "This computer has no sync key to share.");
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      const row = (await portal.read(REQUEST_COLLECTION, 0)).records.find((r) => r.id === computerId && !r.deleted);
      const request = row && decodeRequest(row.payload);
      const answers = await this.loadAnswers();
      const answer = answers[computerId];
      if (!request || request.requestId !== requestId || !isFresh(request) || !request.publicKey || answer?.requestId !== requestId) {
        throw problem("SYNC_REQUEST_GONE", "That computer's request has ended. Ask it to try again.");
      }
      const session = await this.existingSideSession(request, answer);
      await portal.write(GRANT_COLLECTION, [{ id: computerId, payload: sealKey(key, session) }], state.device.id);
      delete answers[computerId];
      await this.saveAnswers(answers);
      this.log.info("Sync key shared with another computer", { computer: request.computer });
      this.changed();
      return { ok: true, allowed: request.computer || computerId };
    });
  }

  async declineKeyRequest({ computerId }) {
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      for (const collection of [REQUEST_COLLECTION, RESPONSE_COLLECTION]) {
        await portal.write(collection, [{ id: String(computerId), deleted: true }], state.device.id);
      }
      const answers = await this.loadAnswers();
      if (answers[computerId]) { delete answers[computerId]; await this.saveAnswers(answers); }
      this.changed();
      return { ok: true };
    });
  }

  /** What Settings may show for a failure: our own words, never a library's ("fetch failed"). */
  publicMessage(error) {
    if (NETWORK_CODES.has(error?.code)) return error.message;
    if (isNetworkError(error)) return this.online?.offline ? offlineProblem().message : unreachableProblem().message;
    return error.message;
  }

  // ── what Settings, the Browser and the Assistant use ──
  async status() {
    const state = await this.loadState();
    const account = await (await this.account()).status().catch(() => ({ signedIn: false }));
    const waiting = await this.loadHandover().catch(() => null);
    const moved = Boolean(await this.anotherAccount()); // shown at once, also while a sync still runs
    if (moved) this.turnOffForAccount();
    const on = Boolean(state.on) && !moved, offReason = moved && state.on ? "account" : state.offReason;
    const out = {
      ok: true, on, ...(!on && offReason ? { offReason } : {}), signedIn: Boolean(account.signedIn),
      allowed: String(account.scope || "").split(/\s+/u).includes("sync"),
      kinds: Object.fromEntries(Object.entries(KINDS).map(([kind, k]) => [kind, state.kinds[kind] ?? k.byDefault])),
      categories: await this.categoryStatus(state),
      hasKey: Boolean(await this.localKey().catch(() => null)),
      // Holds a key the account no longer uses: Settings offers both ways in (hand-over, recovery code).
      keyStale: Boolean(state.keyStale),
      // The last key request didn't go out: Settings shows an error and Try again.
      keyRequestError: state.keyRequestError || null,
      computer: state.device.name, lastSync: state.lastSync, lastError: state.lastError || null,
      // The one connectivity signal; Settings says "Offline, will sync when connected".
      offline: Boolean(this.online?.offline),
      chosen: !moved && Boolean(state.chosen || state.on), auto: { apps: Boolean(state.auto.apps), wifi: Boolean(state.auto.wifi) },
      offered: { apps: state.offered.apps?.offered || [], wifi: state.offered.wifi?.offered || [],
        accounts: { signIn: state.offered.accounts?.signIn || [], failed: state.offered.accounts?.failed || [] } },
      ...(waiting && (!this.key || state.keyStale) ? { waitingForKey: { checkCode: await this.waitingCode(waiting).catch(() => null), expiresAt: waiting.request.at + REQUEST_TTL_MS, ...(waiting.approver ? { approver: waiting.approver } : {}) } } : {}),
      ...(state.clipboardFrom && Date.now() - state.clipboardFrom.at < CLIPBOARD_TTL_MS ? { clipboardFrom: state.clipboardFrom } : {}),
    };
    // One-way per key generation: acknowledged for this key only (a new key asks again).
    const keyNow = await this.localKey().catch(() => null);
    out.recoverySaved = Boolean(keyNow && !state.keyStale && state.recoverySavedFor === keyIdOf(keyNow));
    // An unfinished rotation: Settings says so (it finishes on the next sync).
    const rotation = await this.loadRotation().catch(() => null);
    out.rotation = rotation ? { pending: true, step: rotation.step, removed: rotation.removed?.name || null, error: rotation.error || null } : null;
    // The user guide "How sync keeps your data safe", on this computer's portal (never a hardcoded URL).
    out.guideUrl = await (await this.account()).portalUrl?.().then((base) => (base ? `${String(base).replace(/\/$/u, "")}/docs/user/apps/settings/panels/sync-safety` : null)).catch(() => null) || null;
    if (out.on && out.hasKey) out.usage = await this.usage().catch(() => null);
    if (!out.signedIn) out.next = "Add your AppMage Account in Settings › Online Accounts to sync.";
    else if (!out.allowed) out.next = "Sign in to your AppMage Account again and allow sync.";
    else if (out.offReason === "account") out.next = SYNC_OFF_FOR_ACCOUNT;
    return out;
  }

  /** What the person's synced data uses of the plan's cloud storage (the portal counts ciphertext). */
  async usage() {
    const info = await (await this.portal()).info();
    return { bytes: Number(info?.bytes) || 0, quotaBytes: info?.quotaBytes == null ? null : Number(info.quotaBytes) };
  }

  async categoryStatus(state) {
    const schema = await loadSettingsSchema().catch(() => null);
    const categories = [...new Set(portableSettings(schema).map((g) => g.category))];
    return Object.fromEntries(categories.map((c) => [c, state.categories[c] !== false]));
  }

  enabled(state, kind) { return Boolean(state.on) && (state.kinds[kind] ?? KINDS[kind].byDefault); }

  async setSync({ on, kinds = {}, categories = {}, auto = {}, chosen, recoverySaved } = {}) {
    // The general settings (the Assistant may change them) never carry the person's own consents.
    if (recoverySaved !== undefined || (auto && "wifi" in auto)) {
      throw problem("SYNC_PERSON_ONLY", "Saving the recovery code and joining Wi-Fi automatically are set by the person in Settings.");
    }
    if (on === true) await assertMachineFeature("sync");
    let removed = [];
    return this.serial(async () => {
      const state = await this.loadState();
      const before = { tabs: this.enabled(state, "tabs"), clipboard: this.enabled(state, "clipboard") };
      const wasOn = Boolean(state.on);
      if (on !== undefined) state.on = Boolean(on);
      if (on !== undefined || chosen !== undefined) delete state.offReason;
      // Linking (sync turned on) makes this login like the saved setup:
      // every settings category adopts the account's values once; a category turned back on too.
      state.adopt ||= {};
      if (state.on && !wasOn) { state.adopt.all = true; state.adopt.personal = Object.fromEntries(PERSONAL_KINDS.map((k) => [k, true])); }
      for (const [category, value] of Object.entries(categories || {})) if (value && state.categories[category] === false) state.adopt[category] = true;
      for (const [kind, value] of Object.entries(kinds || {})) if (KINDS[kind]) state.kinds[kind] = Boolean(value);
      for (const [category, value] of Object.entries(categories || {})) if (/^[a-z][a-z0-9-]{0,20}$/u.test(category)) state.categories[category] = Boolean(value);
      for (const [kind, value] of Object.entries(auto || {})) if (kind === "apps") state.auto[kind] = Boolean(value);
      if (chosen !== undefined) state.chosen = Boolean(chosen);
      await this.saveState();
      // What this computer showed the others stops being shown when its kind (or sync) goes off.
      removed = ["tabs", "clipboard"].filter((kind) => before[kind] && !this.enabled(state, kind));
      this.changed();
      return null;
    }, { turnsOn: on === true }).then(async () => {
      if (removed.length) await this.removeOwnRecords(removed).catch((error) => this.log.warn(`Own records not removed: ${error.code || error.message}`));
      await this.refreshClipboardWatch().catch(() => {});
      const status = await this.status();
      if (status.on) await this.syncNow().catch((error) => this.log.warn(`First sync after turning on failed: ${error.code || error.message}`));
      return this.status();
    });
  }

  /** This computer's own per-computer records (open tabs, copied text) leave the account. */
  async removeOwnRecords(kinds) {
    return this.serial(async () => {
      const state = await this.loadState();
      const portal = await this.portal();
      for (const kind of kinds) {
        const { collection } = KINDS[kind];
        await portal.write(collection, [{ id: state.device.id, deleted: true }], state.device.id);
        const mirror = await this.loadMirror(collection);
        if (mirror.records[state.device.id]) mirror.records[state.device.id] = { data: null, hash: null, modified: Date.now(), deleted: true, dirty: false, device: state.device.id, appHash: null };
        await this.saveMirror(collection, mirror);
      }
      return { ok: true, removed: kinds };
    });
  }

  /**
   * Which deletions on the account were named ones: those of computers that say so (this one says it here,
   * before it sends any), from the change of the account on where they first said it.
   */
  async namedDeletions(portal, key, state) {
    const since = new Map();
    for (const row of this.metaRows || []) {
      if (row.deleted || !row.id.startsWith(namesId(""))) continue;
      try { since.set(row.id, Number(decryptRecord(key, META, row.id, row.payload).since) || Number(row.modified) || 0); } catch { /* from before the key changed: its computer writes it again */ }
    }
    const own = namesId(state.device.id);
    if (!since.has(own)) {
      // The same account after its key changed: what this computer deleted since it first said so stays named.
      const first = (this.metaRows || []).some((row) => row.id === own && !row.deleted) ? Number(state.namesSince) || 0 : 0;
      const { records = [] } = await portal.write(META, [{ id: own, payload: encryptRecord(key, META, own, first ? { since: first } : {}) }], state.device.id);
      since.set(own, first || Number(records[0]?.modified) || 0);
    }
    state.namesSince = since.get(own);
    return (remote) => since.has(namesId(remote.device)) && Number(remote.modified) > since.get(namesId(remote.device));
  }

  /** Deleted here by the person, or by the Assistant with a yes. Only this makes the sync delete it on the account. */
  async noteDeleted(kind, ids, at = Date.now()) {
    const state = await this.loadState();
    if (!state.on || !ids.length) return;
    const again = new Set(ids);
    state.deleted[kind] = [...(state.deleted[kind] || []).filter(({ id }) => !again.has(id)), ...ids.map((id) => ({ id, at }))].slice(-MOST_DELETIONS);
    await this.saveState();
  }

  /** The account has heard of these; what was deleted meanwhile stays. */
  async settleDeletions(kind, done) {
    if (!done.length) return;
    const state = await this.loadState(), known = new Set(done);
    state.deleted[kind] = (state.deleted[kind] || []).filter((mark) => !known.has(mark));
    await this.saveState();
  }

  /** One collection through the engine, with the key; saves the mirror and when it last synced. */
  async syncCollection(kind, collection, scope, local, rules = {}) {
    const state = await this.loadState();
    if (!state.on) throw problem("SYNC_OFF", "Sync is off. Turn it on in Settings › Online Accounts › AppMage Account."); // it turned itself off after this was asked for
    try {
      const portal = await this.portal();
      if (await this.anotherAccount()) { this.turnOffForAccount(); throw accountChangedProblem(); } // chosen while the way to the account was made
      const key = await this.ensureKey(portal);
      const engine = new SyncEngine({ portal, key, device: state.device.id });
      const mirror = await this.loadMirror(collection);
      if (!mirror.named) {
        // Deletions that an earlier version found by "missing" and has not sent: the account is asked again.
        const guessed = Object.entries(mirror.records).filter(([, record]) => record.deleted && record.dirty);
        for (const [id] of guessed) delete mirror.records[id];
        if (guessed.length) mirror.cursor = 0;
        mirror.named = true;
      }
      const deviceNamed = await this.namedDeletions(portal, key, state);
      // The history is private: when it is cleared on a computer of an earlier version, it stays cleared.
      const named = kind === "history" ? null : deviceNamed;
      const result = await engine.sync(collection, mirror, typeof local === "function" ? local(mirror) : local, { scope, named, ...rules });
      await this.saveMirror(collection, result.mirror);
      state.lastSync[kind] = new Date().toISOString();
      state.lastError = null;
      await this.saveState();
      await this.tellGaveBack(kind, result.gaveBack, portal, key).catch((error) => this.log.warn("Notice of the records given back failed", { kind, code: error?.code || error?.message }));
      return result;
    } catch (error) {
      state.lastError = { code: error.code || "SYNC_FAILED", message: this.publicMessage(error), at: new Date().toISOString() };
      await this.saveState().catch(() => {});
      throw error;
    }
  }

  /** Once a day for each kind and computer: settings come in several collections. What could not be shown is tried once more at the next sync. */
  async tellGaveBack(kind, devices, portal, key) {
    const state = await this.loadState(), now = Date.now(), again = state.tellAgain || [];
    if (!devices.length && !again.length) return;
    delete state.tellAgain;
    const told = state.toldGaveBack = Object.fromEntries(Object.entries(state.toldGaveBack || {}).filter(([, at]) => at <= now && now - at < TELL_AGAIN_MS));
    const fresh = [...again, ...devices.map((device) => ({ kind, device }))]
      .filter((one, i, all) => !Object.hasOwn(told, `${one.kind}/${one.device}`) && all.findIndex((other) => other.kind === one.kind && other.device === one.device) === i);
    const computers = await this.verifiedDevices(portal, key).catch(() => []), t = await serverText(this.appServer);
    for (const one of fresh) {
      const notice = syncGaveBackNotice({ ...one, name: computers.find(({ id }) => id === one.device)?.name }, t);
      if (!notice || await this.notify(notice)) told[`${one.kind}/${one.device}`] = now;
      else if (!again.includes(one)) (state.tellAgain ||= []).push(one);
    }
    await this.saveState();
  }

  /**
   * The Browser hands what it holds now for one kind; it gets back what it should hold. For tabs it
   * hands this computer's open tabs and gets back every computer's.
   * A bookmark or page is only deleted when it is named: `deleted` [{id, at}] what the person deleted,
   * `cleared` [{from, at}] the history of a time. One that is only missing in `items` comes back.
   */
  async reconcile(kind, items, { deleted = [], cleared = [] } = {}) {
    if (!KINDS[kind] || !BROWSER_KINDS.includes(kind)) throw problem("SYNC_UNKNOWN_KIND", `Unknown sync kind: ${kind}.`);
    return this.serial(async () => {
      const state = await this.loadState();
      if (!this.enabled(state, kind)) return { ok: true, off: true };
      const { collection, scope } = KINDS[kind];
      const local = items == null ? null : scope === "device"
        ? [{ id: state.device.id, data: { name: state.device.name, tabs: items, updatedAt: Date.now() } }]
        : kind === "history" ? items.filter((i) => !(Number(i?.data?.lastVisitTime) > 0) || Date.now() - Number(i.data.lastVisitTime) <= HISTORY_KEEP_MS) : items;
      const named = (mirror) => [...deleted, ...cleared.flatMap(({ from, at }) => Object.entries(mirror.records)
        .filter(([, record]) => !record.deleted && visitedAt(record.data) >= (from || 0) && visitedAt(record.data) <= at).map(([id]) => ({ id, at })))];
      const rules = scope === "device" ? {} : { deletions: named, ...(kind === "history" ? { expired: expiredVisits, stamp: visitedAt } : {}) };
      const result = await this.syncCollection(kind, collection, scope, local, rules);
      if (result.pulled) this.changed(kind);
      return { ok: true, kind, pulled: result.pulled, pushed: result.pushed, items: result.items, deleted: result.deleted, device: state.device.id };
    });
  }

  // ── settings ──
  async settingsAccess() {
    if (this.settingsOverride) return this.settingsOverride;
    const config = await this.appServer.getService("OSConfigurationService");
    const owner = (fn) => config.runAsSessionOwner(fn);
    return {
      get: (group) => owner(() => config.getSettings(group)),
      stored: (group) => owner(() => config.storedState(group)),
      unsettled: (group) => config.unsettledSettings?.(group),
      apply: (group, changes) => owner(() => historyNote.run({ by: "sync" }, () => this.applySettingChanges(config, group, changes))),
    };
  }

  /** The portable settings now (the installer carries them into the installed system). */
  async portableSettingsSnapshot() {
    return portableSnapshot(await loadSettingsSchema(), await this.settingsAccess());
  }

  async applyCarriedSettings({ file = carriedSettingsPath(this.homeOverride || undefined) } = {}) {
    if (!await fileExists(file).then(() => true, () => false)) return null;
    return applyCarriedSettings({ file, schema: await loadSettingsSchema(), access: await this.settingsAccess(), log: this.log });
  }

  /** Save what changed on another computer, the way Settings does (light/dark and the desktop style through their own steps). */
  async applySettingChanges(config, group, changes) {
    const skipped = [];
    // Kept here although a part missed it: applied. Taken back: skipped, and the other groups still get their turn.
    const wentBack = (error) => !keptAnyway(error);
    if (group === "appearance" && "themeId" in changes) {
      const r = await config.setDesktopStyle(changes.themeId).catch((error) => ({ ok: !wentBack(error) }));
      if (!r?.ok) skipped.push("themeId");
      delete changes.themeId;
    }
    if (group === "appearance" && (changes.theme === "light" || changes.theme === "dark")) {
      await config.setAppearanceTheme(changes.theme).catch((error) => { if (wentBack(error)) skipped.push("theme"); });
      delete changes.theme;
    }
    if (Object.keys(changes).length) {
      const current = await config.getSettings(group) || {};
      const next = { ...current };
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        await config.saveSettings(group, next).catch((error) => {
          if (error?.code !== "SETTINGS_NOT_APPLIED") throw error;
          if (wentBack(error)) skipped.push(...Object.keys(changes));
        });
      }
    }
    return { skipped };
  }

  /**
   * The groups whose file is lost here: it can't be read, or it was there and is gone. What they read as
   * then are the shipped defaults, which nobody chose: they are not sent, and the account's values come back.
   */
  async lostSettings(groups, access) {
    const state = await this.loadState(), lost = new Set();
    state.settingsFiles ||= {};
    for (const { group } of groups) {
      const stored = await access.stored?.(group) || "none";
      if (stored === "unreadable" || (stored === "none" && state.settingsFiles[group])) lost.add(group);
      else if (stored === "kept" && !access.unsettled?.(group)?.keys.size) state.settingsFiles[group] = true; // a value that goes back takes a new file with it
    }
    return lost;
  }

  /** True while a value of these groups can still go back: the account hears nothing of it, so a failed try neither replaces nor deletes what is there. The sync runs once it is settled. */
  waitsForSettings(groups, access) {
    const open = groups.map(({ group }) => access.unsettled?.(group)).filter((tries) => tries?.keys.size);
    if (open.length) Promise.all(open.map(({ settled }) => settled)).then(() => this.settingsSoon());
    return open.length > 0;
  }

  /** The portable settings in one category as records ({group}.{key} -> value). */
  async localSettings(groups, access, lost = new Set()) {
    const items = [];
    for (const { group, keys } of groups) {
      if (lost.has(group)) continue;
      const values = (await access.get(group)) || {};
      const open = access.unsettled?.(group)?.keys || new Set();
      for (const key of open) items.push({ id: `${group}.${key}`, unsettled: true });
      for (const key of keys || Object.keys(values)) {
        if (open.has(key)) continue;
        if (values[key] === undefined || key === "version") continue;
        items.push({ id: `${group}.${key}`, data: { value: values[key] } });
      }
    }
    return items;
  }

  /**
   * Settings, per category: on a computer's first sync for a category that the account already
   * has, the account's settings are taken (a new computer adopts them rather than sending its
   * defaults); afterwards changes go both ways, newest edit winning per setting.
   */
  async syncSettings() {
    const state = await this.loadState();
    if (!this.enabled(state, "settings")) return { ok: true, off: true };
    const schema = await loadSettingsSchema();
    const byCategory = new Map();
    for (const g of portableSettings(schema)) {
      if (state.categories[g.category] === false) continue;
      if (!byCategory.has(g.category)) byCategory.set(g.category, []);
      byCategory.get(g.category).push(g);
    }
    const access = await this.settingsAccess();
    // A relink of everything becomes one flag per category, saved at once, and each flag is
    // cleared (and saved) when its category completes: an interrupted relink resumes with the
    // categories left and never adopts a finished one again over an edit made since.
    if (state.adopt?.all) {
      for (const category of byCategory.keys()) state.adopt[category] = true;
      delete state.adopt.all;
      await this.saveState();
    }
    const done = {};
    for (const [category, groups] of byCategory) {
      done[category] = await this.serial(async () => {
        if (this.waitsForSettings(groups, access)) return { waits: true };
        const collection = settingsCollection(category);
        // First link (or sync turned back on): the account's saved values win. Not "cursor 0": the
        // portal's change number is shared by every collection, so a first push rarely moved the
        // cursor and the first computer kept "adopting" its own old values over newer local ones
        // (filming s10b: a test laptop's accent went back to the account's #005fb8).
        const before = await this.loadMirror(collection);
        const relink = Boolean(state.adopt?.[category]);
        const fresh = relink || !(before.linked ?? before.cursor > 0);
        if (relink) await this.saveMirror(collection, emptyMirror());
        const lost = await this.lostSettings(groups, access);
        const here = await this.localSettings(groups, access, lost);
        if (this.waitsForSettings(groups, access)) return { waits: true }; // tried while this was read
        const local = await this.heldBack(collection, here);
        const ours = new Set(groups.map(({ group }) => group));
        const deletions = (state.deleted.settings || []).filter(({ id }) => ours.has(id.slice(0, id.indexOf("."))));
        const rules = { deletions, whole: !lost.size };
        let result = await this.syncCollection("settings", collection, "shared", fresh ? null : local, rules);
        if (fresh && !result.items.length) result = await this.syncCollection("settings", collection, "shared", local, rules);
        const applied = await this.applySettings(groups, result.items, local, access, { adopt: fresh });
        // What the app now holds is what was applied: mark it, so the next local list isn't a change.
        for (const group of lost) delete state.settingsFiles[group]; // the account's values are here again
        if (applied || fresh) {
          const still = await this.lostSettings(groups, access);
          await this.syncCollection("settings", collection, "shared", await this.heldBack(collection, await this.localSettings(groups, access, still)), { deletions: [], whole: !still.size });
        }
        await this.settleDeletions("settings", deletions);
        if (fresh) {
          const mirror = await this.loadMirror(collection);
          mirror.linked = true;
          await this.saveMirror(collection, mirror);
          if (state.adopt?.[category]) { delete state.adopt[category]; await this.saveState(); }
        }
        return { pulled: result.pulled, pushed: result.pushed, applied, adopted: fresh };
      });
    }
    return { ok: true, categories: done };
  }

  /**
   * A synced value this computer couldn't take (a desktop style not installed here) stays as it is
   * here without being sent back as a change: while the setting still holds what it held then, the
   * account's value is reported in its place. Changing it here ends that.
   */
  async heldBack(collection, local) {
    const state = await this.loadState();
    const held = state.settingsHeld || {};
    if (!Object.keys(held).length && !local.some((item) => item.unsettled)) return local;
    const mirror = await this.loadMirror(collection);
    let changed = false;
    const out = local.flatMap((item) => {
      if (item.unsettled) { const record = mirror.records[item.id]; return record && !record.deleted ? [{ id: item.id, data: record.data }] : []; }
      if (!(item.id in held)) return item;
      const record = mirror.records[item.id];
      if (JSON.stringify(item.data?.value) !== held[item.id] || !record || record.deleted) { delete held[item.id]; changed = true; return item; }
      return { id: item.id, data: record.data };
    });
    // Refused here and never set here: without this the account would give it again at every sync, and it would be refused again.
    const here = new Set(local.map(({ id }) => id));
    for (const [id, value] of Object.entries(held)) {
      const record = mirror.records[id];
      if (value === null && !here.has(id) && record && !record.deleted) out.push({ id, data: record.data });
    }
    if (changed) await this.saveState();
    return out;
  }

  async applySettings(groups, items, local, access, { adopt = false } = {}) {
    const want = new Map(items.map((i) => [i.id, i.data?.value]));
    const have = new Map(local.map((i) => [i.id, i.data?.value]));
    let applied = 0;
    for (const { group, keys } of groups) {
      const changes = {};
      const ids = new Set([...want.keys(), ...have.keys()].filter((id) => id.startsWith(`${group}.`)));
      for (const id of ids) {
        const key = id.slice(group.length + 1);
        if (keys && !keys.includes(key)) continue;
        const there = want.get(id);
        if (!want.has(id)) { if (!adopt) changes[key] = undefined; continue; } // removed elsewhere
        if (JSON.stringify(there) !== JSON.stringify(have.get(id))) changes[key] = there;
      }
      if (!Object.keys(changes).length) continue;
      applied += Object.keys(changes).length;
      const { skipped = [] } = (await access.apply(group, changes)) || {};
      if (skipped.length) {
        // For a value held already, HAVE is the account's: what is here was noted the first time.
        const { settingsHeld: held = {} } = await this.loadState();
        await this.holdSettings(group, skipped, (key) => { const id = `${group}.${key}`; return id in held ? JSON.parse(held[id]) ?? undefined : have.get(id); });
      }
    }
    return applied;
  }

  /** These synced values did not work here: see heldBack(). VALUEOF gives what each key holds here instead. */
  async holdSettings(group, keys, valueOf) {
    this.log.info("Some synced settings were not applied here", { group, skipped: keys });
    const state = await this.loadState();
    state.settingsHeld ||= {};
    for (const key of keys) state.settingsHeld[`${group}.${key}`] = JSON.stringify(valueOf(key)) ?? null; // null: not set here
    await this.saveState();
  }

  settingsSaved(group, by, { undone = null, removed = [], settled = true } = {}) {
    if (by === "sync") {
      // A synced value turned out not to work here after its save had answered, and went back.
      if (undone) this.serial(() => this.holdSettings(group, undone.keys, (key) => undone.value?.[key])).catch((error) => this.log.warn("A synced setting that went back was not marked", { group, error: error?.message }));
      return;
    }
    const at = Date.now();
    loadSettingsSchema().then(async (schema) => {
      const portable = portableSettings(schema).find((g) => g.group === group);
      if (!portable) return;
      // A removal that was refused and went back deleted nothing.
      if (removed.length && await settled === false) return;
      await this.noteDeleted("settings", removed.filter((key) => !portable.keys || portable.keys.includes(key)).map((key) => `${group}.${key}`), at);
      this.settingsSoon();
    }).catch(() => {});
  }

  settingsSoon() {
    clearTimeout(this.timers.settings);
    this.timers.settings = setTimeout(() => this.syncSettings().catch((error) => this.log.debug?.("Settings sync skipped", { code: error.code || error.message })), SETTINGS_DELAY_MS);
    this.timers.settings.unref?.();
  }

  // ── apps, online accounts, Wi-Fi (PersonalSync) ──
  async keptWifiStore() { return this.personalOverride?.keptWifi || keyringStore(await this.appServer.getService("KeyringService"), WIFI_KEPT_TYPE); }

  async wifiSecrets() {
    const store = this.personalOverride?.wifiSecrets || keyringStore(await this.appServer.getService("KeyringService"), WIFI_ITEM_TYPE);
    return {
      load: async () => { const item = await store.load(); try { return item?.secret ? JSON.parse(item.secret) : {}; } catch { return {}; } },
      save: async (map) => {
        // An entry that can't be read is kept beside the new one, never overwritten.
        const { secret } = (await store.load()) || {};
        let readable = true;
        try { if (secret) JSON.parse(secret); } catch { readable = false; }
        if (!readable) await (await this.keptWifiStore()).save({ label: "Wi-Fi passwords that could not be read", secret, attributes: { type: WIFI_KEPT_TYPE } });
        return store.save({ label: "Wi-Fi passwords for sync", secret: JSON.stringify(map), attributes: { type: WIFI_ITEM_TYPE } });
      },
    };
  }

  async adapter(kind) {
    if (this.personalOverride?.[kind]) return this.personalOverride[kind];
    if (kind === "apps") return appsAdapter({ store: await this.appServer.getService("AppStoreService") });
    if (kind === "accounts") return accountsAdapter({ accounts: await this.appServer.getService("UserAccountService"), providerOf: (id) => accountProviderRegistry.getProvider?.(id) || null });
    if (kind === "wifi") return wifiAdapter({ network: await this.appServer.getService("NetworkService"), secrets: await this.wifiSecrets() });
    throw problem("SYNC_UNKNOWN_KIND", `Unknown sync kind: ${kind}.`);
  }

  /**
   * One personal kind: what this login holds and what was deleted here (noteDeleted) go through the
   * engine; then the adapter takes in what came. First link: the account's version of a record wins
   * over this login's.
   */
  async syncPersonal(kind) {
    const state = await this.loadState();
    if (!this.enabled(state, kind)) return { ok: true, off: true };
    const adapter = await this.adapter(kind);
    const { collection } = KINDS[kind];
    return this.serial(async () => {
      const here = await adapter.local();
      const deletions = [...(state.deleted[kind] || [])];
      const before = await this.loadMirror(collection);
      const fresh = !before.linked || Boolean(state.adopt?.personal?.[kind]);
      if (fresh) await this.syncCollection(kind, collection, "shared", null);
      const mirror = await this.loadMirror(collection);
      const live = (id) => mirror.records[id] && !mirror.records[id].deleted ? mirror.records[id] : null;
      const local = here.map((i) => (fresh && live(i.id) ? { id: i.id, data: live(i.id).data } : i));
      const result = await this.syncCollection(kind, collection, "shared", local, { deletions, whole: adapter.whole?.() ?? true });
      await this.settleDeletions(kind, deletions);
      const saved = await this.loadMirror(collection);
      if (!saved.linked) { saved.linked = true; await this.saveMirror(collection, saved); }
      const meanwhile = new Set((state.deleted[kind] || []).map(({ id }) => id)); // deleted here while the account answered
      const applied = await adapter.apply(result.items.filter(({ id }) => !meanwhile.has(id)), { here, auto: Boolean(state.auto[kind]) });
      state.offered[kind] = applied;
      if (state.adopt?.personal?.[kind]) delete state.adopt.personal[kind];
      await this.saveState();
      this.changed(kind);
      return { ok: true, pulled: result.pulled, pushed: result.pushed, ...applied };
    });
  }

  /** The person installs apps from their other computers (all offered ones when appIds is empty). */
  async installSyncedApps({ appIds = [] } = {}) {
    const state = await this.loadState();
    const offered = state.offered.apps?.offered || [];
    const want = appIds.length ? offered.filter((o) => appIds.includes(o.appId)) : offered;
    const store = await this.appServer.getService("AppStoreService");
    const installed = [];
    const failed = [];
    for (const app of want) {
      try { await store.install({ appId: app.appId, acceptPermissions: [] }); installed.push(app.appId); }
      catch (error) { failed.push({ appId: app.appId, code: error.code || "INSTALL_FAILED", error: error.message }); }
    }
    if (state.offered.apps) state.offered.apps.offered = offered.filter((o) => !installed.includes(o.appId));
    await this.saveState();
    this.changed("apps");
    return { ok: failed.length === 0, installed, failed };
  }

  /** The person joins one network from their other computers (its synced secret is used). */
  /** The person says they saved the recovery code for the current key. One-way for that key. */
  async acknowledgeRecovery() {
    if (currentActor()) throw humanOnlyError("AccountSyncRpc.acknowledgeRecoveryCode");
    const key = await this.localKey();
    if (!key) throw problem("SYNC_NO_KEY", "This computer has no sync key yet.");
    const state = await this.loadState();
    state.recoverySavedFor = keyIdOf(key);
    delete state.recoverySaved;
    await this.saveState();
    this.changed();
    return { ok: true, recoverySaved: true };
  }

  /** Join the person's synced Wi-Fi networks automatically here: the person's own consent. */
  async setWifiAutoJoin({ on } = {}) {
    refuseAgentWithoutYes("AccountSyncRpc.setWifiAutoJoin");
    const state = await this.loadState();
    state.auto.wifi = Boolean(on);
    await this.saveState();
    this.changed("wifi");
    return { ok: true, auto: { wifi: state.auto.wifi } };
  }

  async joinSyncedWifi({ ssid }) {
    refuseAgentWithoutYes("AccountSyncRpc.joinSyncedWifi");
    const adapter = await this.adapter("wifi");
    await adapter.join(String(ssid || ""));
    const state = await this.loadState();
    if (state.offered.wifi?.offered) state.offered.wifi.offered = state.offered.wifi.offered.filter((o) => o.ssid !== ssid);
    await this.saveState();
    this.changed("wifi");
    return { ok: true, joined: ssid };
  }

  /** NetworkService: a WPA-Personal network was joined here with a typed passphrase; keep it for sync. */
  async rememberWifi({ ssid, password, hidden = false }) {
    if (!ssid || !password) return { ok: true, kept: false };
    const secrets = await this.wifiSecrets();
    const map = await secrets.load();
    if (map[ssid]?.secret === password && Boolean(map[ssid]?.hidden) === Boolean(hidden)) return { ok: true, kept: true };
    map[ssid] = { type: "psk", secret: String(password), hidden: Boolean(hidden) };
    await secrets.save(map);
    return { ok: true, kept: true };
  }

  // ── copied text ──
  clipboardAccess() {
    if (this.clipboardOverride) return this.clipboardOverride;
    return {
      read: async () => (await this.appServer.getService("ClipboardService")).read(),
      write: async (text) => (await this.appServer.getService("ClipboardService")).write({ text }),
      env: async () => (await this.appServer.getService("ClipboardService")).env(),
    };
  }

  async refreshClipboardWatch() {
    const state = await this.loadState();
    if (this.enabled(state, "clipboard")) await this.startClipboardWatch();
    else this.stopClipboardWatch();
  }

  /** wl-paste --watch prints a line on every copy; each one is read (secrets are not) and sent. */
  async startClipboardWatch() {
    if (this.clipboardWatch || this.clipboardOverride) return;
    const env = await this.clipboardAccess().env();
    const child = spawn("wl-paste", ["--watch", "echo", "copied"], { env, stdio: ["ignore", "pipe", "ignore"] });
    this.clipboardWatch = child;
    child.stdout.on("data", () => {
      clearTimeout(this.timers.copied);
      this.timers.copied = setTimeout(() => this.clipboardCopied().catch((error) => this.log.debug?.("Copy not synced", { code: error.code || error.message })), 400);
    });
    child.on("exit", () => { if (this.clipboardWatch === child) this.clipboardWatch = null; });
    child.on("error", () => { if (this.clipboardWatch === child) this.clipboardWatch = null; });
  }

  stopClipboardWatch() {
    if (!this.clipboardWatch) return;
    const child = this.clipboardWatch;
    this.clipboardWatch = null;
    child.kill();
  }

  /** Something was copied here: send it if it's text and not a secret (and not what just came in). */
  async clipboardCopied() {
    const state = await this.loadState();
    if (!this.enabled(state, "clipboard")) return { ok: true, off: true };
    const now = await this.clipboardAccess().read();
    if (!now?.ok || now.kind !== "text" || !now.text || now.truncated || now.text.length > CLIPBOARD_TEXT_LIMIT) return { ok: true, sent: false };
    const hash = textHash(now.text);
    if (hash === state.clipboardApplied || hash === state.clipboardSent) return { ok: true, sent: false };
    return this.serial(async () => {
      await this.syncCollection("clipboard", KINDS.clipboard.collection, "device",
        [{ id: state.device.id, data: { name: state.device.name, text: now.text, at: Date.now() } }]);
      state.clipboardSent = hash;
      await this.saveState();
      return { ok: true, sent: true };
    });
  }

  /** Copied text from another computer, newest first, if it's recent: put it on this clipboard and say where it came from. */
  async pullClipboard() {
    const state = await this.loadState();
    if (!this.enabled(state, "clipboard")) return { ok: true, off: true };
    return this.serial(async () => {
      const own = await this.loadMirror(KINDS.clipboard.collection);
      const mine = own.records[state.device.id];
      // This computer's copy leaves the account once it's old.
      const local = mine && !mine.deleted && Date.now() - (mine.data?.at || 0) > CLIPBOARD_TTL_MS ? [] : null;
      const { items } = await this.syncCollection("clipboard", KINDS.clipboard.collection, "device", local);
      const latest = items
        .filter((i) => i.id !== state.device.id && typeof i.data?.text === "string" && Date.now() - (Number(i.data.at) || 0) < CLIPBOARD_TTL_MS)
        .sort((a, b) => (b.data.at || 0) - (a.data.at || 0))[0];
      if (!latest || (Number(latest.data.at) || 0) <= (state.clipboardSeenAt || 0)) return { ok: true, received: false };
      state.clipboardSeenAt = Number(latest.data.at) || Date.now();
      const hash = textHash(latest.data.text);
      if (hash === state.clipboardSent) { await this.saveState(); return { ok: true, received: false }; }
      state.clipboardApplied = hash;
      const written = await this.clipboardAccess().write(latest.data.text);
      const computer = String(latest.data.name || latest.id);
      state.clipboardFrom = { computer, at: Date.now() };
      await this.saveState();
      if (written?.ok !== false) await this.notify({ title: `Copied on ${computer}`, text: "Text copied on your other computer is ready to paste here.", appName: "Clipboard", icon: "clipboard-check" });
      this.changed("clipboard");
      return { ok: true, received: true, from: computer };
    });
  }

  /** Settings › AppMage Account, where the person allows another computer (from the notification). */
  async openSettings() {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const result = await registry.launchApp("org.appmage.Settings", { tab: "appmage-account" });
    if (result?.success !== true) throw problem("LAUNCH_NOT_CONFIRMED", "Settings did not open.");
    return { ok: true, windowInstanceId: result.windowInstanceId };
  }

  /** Whether it was shown. */
  async notify(notification) {
    try {
      if (this.notifyOverride) await this.notifyOverride(notification);
      else await (await this.appServer.getService("OSNotificationService")).addNotification(notification);
      return true;
    } catch (error) {
      this.log.warn("Notification not shown", { id: notification.id, code: error?.code || error?.message });
      return false;
    }
  }

  // ── background ──
  /** Pull and send what's waiting, for every kind that's on (no app data needed). */
  async syncNow() {
    await assertMachineFeature("sync");
    // An unfinished rotation (a crash, or a resend that failed) is finished first.
    if (await this.loadRotation()) {
      const out = await this.resumeRotation();
      if (out?.resendPending) {
        const r = await this.loadRotation();
        return { ok: false, code: r?.error || "SYNC_FAILED", error: "Sending your data under the new sync key didn't finish. It will try again." };
      }
      return { ok: true, rotated: true };
    }
    return this.syncNowInner();
  }

  async syncNowInner() {
    const state = await this.loadState();
    if (!state.on) return { ok: false, code: "SYNC_OFF", error: "Sync is off. Turn it on in Settings › Online Accounts › AppMage Account." };
    const done = {};
    // This device in "Computers I sync to" (and a new key after a removal, through ensureKey);
    // never stops the sync itself, whose own steps report a missing key.
    const portal = await this.portal();
    await this.ensureKey(portal).then((key) => this.registerDevice(portal, key))
      .catch((error) => this.log.debug?.(`Device record not refreshed: ${error.code || error.message}`));
    if (state.handoverCleanup && !(await this.loadHandover())) await this.cleanupHandover(portal, state);
    for (const kind of BROWSER_KINDS) {
      if (!this.enabled(state, kind)) continue;
      const r = await this.reconcile(kind, null);
      done[kind] = { pulled: r.pulled, pushed: r.pushed };
    }
    if (this.enabled(state, "settings")) done.settings = (await this.syncSettings()).categories;
    if (this.enabled(state, "clipboard")) done.clipboard = await this.pullClipboard();
    for (const kind of PERSONAL_KINDS) {
      if (!this.enabled(state, kind)) continue;
      done[kind] = await this.syncPersonal(kind).catch((error) => ({ ok: false, code: error.code || "SYNC_FAILED", error: error.message }));
    }
    return { ok: true, synced: done };
  }

  async browserOpen() {
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const list = await windows?.listWindows?.().catch(() => null);
    return Array.isArray(list) ? list.some((w) => w?.appId === BROWSER_APP) : true;
  }

  /** Every few minutes: everything that's on, and the open-tabs record emptied while no Browser is open. */
  async backgroundTick() {
    const state = await this.loadState();
    if (!state.on) return;
    if (this.enabled(state, "tabs") && !(await this.browserOpen())) {
      const tabs = await this.loadMirror(KINDS.tabs.collection);
      const mine = tabs.records[state.device.id];
      if (mine && !mine.deleted && (mine.data?.tabs || []).length) await this.reconcile("tabs", []);
    }
    await this.syncNow();
  }

  /** Every few seconds: copied text, other computers' setting changes (every SETTINGS_PULL_MS), and key requests (to ask the person) or the key this computer waits for. */
  async fastTick() {
    const state = await this.loadState();
    if (!state.on) return;
    if (!(await this.localKey())) { await this.checkKeyGrant(); return; }
    // Each step on its own: a failure in one (a portal hiccup on one collection) never holds up
    // the others. Filming s10b: a failing step ended the tick before the settings pull.
    const step = (name, fn) => fn().catch((error) => { this.log.debug?.(`Quick sync step skipped: ${name}`, { code: error.code || error.message }); return null; });
    if (this.enabled(state, "clipboard")) await step("clipboard", () => this.pullClipboard());
    const { requests = [] } = (await step("key requests", () => this.keyRequests())) || {};
    for (const request of requests) {
      if (this.notifiedThisRun.has(request.requestId)) continue;
      this.notifiedThisRun.add(request.requestId);
      state.notified[request.requestId] = Date.now();
      // A computer without the key asks again each time its request expires (every ten minutes).
      // One notification per computer: a renewed request replaces it with the new code, and pops
      // up again only after a day (2026-12-15: 49 piled up on a test laptop overnight).
      state.notifiedComputers ||= {};
      const quiet = Date.now() - (state.notifiedComputers[request.computerId] || 0) < KEY_REQUEST_RENOTIFY_MS;
      if (!quiet) state.notifiedComputers[request.computerId] = Date.now();
      await this.notify({ id: `sync-key-request-${request.computerId}`, ...(quiet ? { toast: false } : {}),
        title: `Allow ${request.computer} to sync?`, text: `It shows check code ${request.checkCode}. Allow it in Settings › Online Accounts › AppMage Account if the codes match.`, appName: "Sync", icon: "arrow-repeat",
        actions: [{ id: "open", label: "Open Settings", rpc: "AccountSyncRpc.openSettings", params: {} }] });
    }
    for (const [id, at] of Object.entries(state.notified)) if (Date.now() - at > 60 * 60_000) delete state.notified[id];
    for (const [id, at] of Object.entries(state.notifiedComputers || {})) if (Date.now() - at > KEY_REQUEST_RENOTIFY_MS) delete state.notifiedComputers[id];
    if (requests.length) await this.saveState();
    if (requests.length) this.changed("keyreq");
    if (this.enabled(state, "settings") && Date.now() - (this.settingsPulledAt || 0) >= SETTINGS_PULL_MS) {
      this.settingsPulledAt = Date.now();
      // a settings pull that fails waits for the next tick; it never holds up the rest
      await this.syncSettings().catch((error) => this.log.debug?.("Quick settings pull skipped", { code: error.code || error.message }));
    }
  }

  /** Open tabs on the person's other computers. */
  async otherTabs() {
    const state = await this.loadState();
    if (!this.enabled(state, "tabs")) return { ok: true, off: true, computers: [] };
    const { items } = await this.reconcile("tabs", null);
    const computers = items.filter((i) => i.id !== state.device.id).map((i) => ({
      computerId: i.id, computer: String(i.data?.name || i.id), updatedAt: i.data?.updatedAt || null,
      tabs: (Array.isArray(i.data?.tabs) ? i.data.tabs : []).map((t) => ({ title: String(t.title || t.url || ""), url: String(t.url || "") })).filter((t) => /^https?:/iu.test(t.url)),
    }));
    return { ok: true, computers };
  }

  /** The key as a sync code, to type on another computer. Never shown to the Assistant. */
  /**
   * The recovery (sync) code. Shown freely at first sync, until the person says they saved it;
   * after that only with their own login password.
   */
  async syncCode({ password } = {}) {
    const key = await this.localKey();
    if (!key) throw problem("SYNC_NO_KEY", "This computer has no sync key yet. Turn sync on first.");
    if (currentActor()) throw humanOnlyError("AccountSyncRpc.syncCode");
    if ((await this.loadState()).recoverySavedFor === keyIdOf(key)) {
      if (!password) throw problem("SYNC_PASSWORD_NEEDED", "Type your password to see your recovery code.");
      const check = this.passwordCheck || ((pw) => verifyOwnPassword(this.appServer, pw));
      const right = await check(password).catch((error) => {
        throw error?.code === "TOO_MANY_ATTEMPTS" ? problem("SYNC_PASSWORD_WAIT", "Too many attempts. Wait a few minutes, then try again.") : error;
      });
      if (!right) throw problem("SYNC_PASSWORD_WRONG", "That password isn't right.");
    }
    return { ok: true, code: syncCodeOf(key) };
  }

  async useSyncCode(code) {
    const key = keyFromSyncCode(code);
    return this.serial(async () => {
      const portal = await this.portal();
      const verified = await this.verifyReplacement(portal, key); // a wrong code, or no check with a key held here, throws
      await this.saveKey(key);
      await rm(this.handoverFile(), { force: true });
      const state = await this.loadState();
      if (state.keyStale) { state.keyStale = false; state.lastError = null; await this.saveState(); }
      this.changed();
      return { ok: true, verified };
    });
  }

  /** A new sync key: forgets everything synced at the portal; the other computers need the new code. */
  async startOver() {
    return this.serial(async () => {
      const portal = await this.portal();
      await portal.wipe();
      const key = newSyncKey();
      await this.saveKey(key);
      await this.resetMirrors();
      await this.saveState();
      await rm(this.handoverFile(), { force: true });
      await portal.write(META, [{ id: KEYCHECK, payload: encryptRecord(key, META, KEYCHECK, { keyId: keyIdOf(key) }) }], (await this.loadState()).device.id);
      this.changed();
      return { ok: true, verified: true };
    });
  }

  changed(kind = null) {
    this.appServer.io?.emit?.("account-sync-changed", { kind, at: Date.now() });
  }
}
