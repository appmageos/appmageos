// The device side of the AppMageOS store (OSPortal; contract in
// the portal's store API, spec §8 of app-packages-format-install-and-updates.md).
//
//   account     the person's AppMage Account session, signed in once from App Center (the
//               password goes straight to the portal; the session token stays in their keyring)
//   publisher   upload-key registration (the store account's own publisher key in the Wallet,
//               one per store publisher, signs a one-time challenge; made on its first publish),
//               publish = package (check + review) + submit, submissions, withdraw, appeal,
//               replies to reviews of their apps, "fix with the Assistant"
//   customer    catalog, install (pinned to the app's store key), diff updates from the store's
//               repository (stopping when permissions grow), ratings, reviews, reports
//   kill list   polled; a pulled store app (or version) is turned off through the kill switch
//
// The portal address is OSSupernet.getPortalUrl(); everything outward is the person's own action.
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import { sign } from "node:crypto";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { BaseService, withFileLock, savedOrInPlace, writeJsonAtomic, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { packageByteLimit, readEnvelope, verifyPackage } from "../creations/AppImage.js";
import { STORE_CATEGORIES, keepListingWords, listingCategory, listingIcon, listingWords, readNamedScreenshots, screenshotType, screenshotsNeeded } from "../creations/StoreListing.js";
import { mergeCreations, publishBlocker, reviewReport, storeStateFor } from "../creations/StoreCreationState.js";
import { complianceSummary, scoreApp } from "../creations/AppCompliance.js";
import { describePermissions } from "../permissions/AppPermissions.js";
import { viewForApp } from "../helpers/assistant-actions.js";
import { fileAt } from "../helpers/file-at.js";
import { runScreenshotProcess } from "../helpers/screenshot-capture.js";
import { APP_ID_PATTERN, installPackageFile, listPackages } from "../creations/AppPackages.js";
import { compareVersions } from "../creations/AppUpdates.js";
import { readCreation, validContentId } from "../creations/CreationChecks.js";
import { keyringStore } from "../creations/PublisherKeys.js";
import { readInstalled, extensionsRoot } from "../desktop/UserExtensions.js";
import { StorePortal } from "../creations/StorePortal.js";
import { verifyKillList } from "../creations/StoreKillList.js";
import { offlineNow } from "../helpers/network-problem.js";

const SESSION_TYPE = "appmage-store-session";
const CATALOG_TTL_MS = 5 * 60 * 1000;
const KILL_LIST_FIRST_MS = 45 * 1000;
const KILL_LIST_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_SCREENSHOT = 1024 * 1024;
const base64 = (pictures) => pictures.map(({ bytes }) => bytes.toString("base64"));
const MAX_LISTING_SHOTS = 5;
// The wide view of a listing picture: a window opened at this size (never a resized one).
const WIDE_WINDOW = Object.freeze({ width: 1280, height: 800 });
// a third size, after every scene's own and wide views: a freshly built app declares one scene, and its two views
// left a listing at 2 pictures where the store asks for 3 to 5 (s09 on a test VM, 2026-12-11: "flagged before review can
// finish ... The store wants 3 to 5 screenshots")
const COMPACT_WINDOW = Object.freeze({ width: 960, height: 640 });
/** The store's review recommends 3 to 5 listing pictures (OSPortal StoreReviewReport); publish takes this many. */
export const STORE_RECOMMENDED_SHOTS = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
/** The store refusing a key because another publisher registered it (OSPortal StoreService). */
const keyTaken = (error) => error?.code === "KEY_TAKEN" || /belongs to another publisher/iu.test(String(error?.message || ""));

const RESERVED_ID = /^(org|com)\.appmage\./iu;

/** Why the store would refuse this id ({code, message, next, fix: "change-id"}), or null. */
export function idProblem(kind, id) {
  const fix = { fix: "change-id", next: "Change the id here, then publish." };
  if (RESERVED_ID.test(String(id || ""))) return { code: "SYSTEM_ID", message: "Ids starting with org.appmage. or com.appmage. are reserved for AppMageOS.", ...fix };
  const valid = ["app", "web"].includes(kind) ? APP_ID_PATTERN.test(String(id || "")) : validContentId(kind, id);
  if (!valid) {
    return { code: "INVALID_ID", message: ["app", "web"].includes(kind) ? "An app's id has at least three parts, like local.me.WaterTracker (letters, digits and dashes)." : kind === "theme" ? "Use 2–64 lowercase letters, digits, dots or dashes." : "Use 2–48 lowercase letters, digits or dashes.", ...fix };
  }
  return null;
}

/** An id the store accepts for this creation: local.<user>.<Name> for apps, <name> for other kinds. */
export function suggestId(kind, { name, id } = {}, user = "me") {
  const words = String(name || String(id || "").split(".").at(-1) || "creation").replace(/[^A-Za-z0-9]+/gu, " ").trim().split(/\s+/u).filter(Boolean);
  if (["app", "web"].includes(kind)) {
    const tail = words.map((w) => w[0].toUpperCase() + w.slice(1)).join("") || "App";
    const owner = String(user || "me").toLowerCase().replace(/[^a-z0-9-]+/gu, "") || "me";
    return `local.${/^[a-z]/u.test(owner) ? owner : `u${owner}`}.${/^[A-Za-z0-9]/u.test(tail) ? tail : `A${tail}`}`;
  }
  const suggested = words.join("-").toLowerCase().slice(0, 48);
  return validContentId(kind, suggested) ? suggested : "creation";
}

/** "1.0.9" -> "1.0.10" (the last numeric part + 1). */
export function bumpVersion(version) {
  const parts = String(version || "1.0.0").split(".");
  const last = Number(parts.at(-1));
  if (!Number.isInteger(last)) return `${version}.1`;
  parts[parts.length - 1] = String(last + 1);
  return parts.join(".");
}

/** The upload-key challenge text the portal verifies (store-api.md §2). */
export const keyChallengeText = ({ challengeId, challenge, publisherId }, publicKey) =>
  `appmage-upload-key:v1\n${challengeId}\n${challenge}\n${publisherId}\n${publicKey}`;

/** What a person should do next about a submission, in plain words. */
export function nextSteps(submission, { project } = {}) {
  if (!submission) return "";
  const where = project ? ` (project ${project})` : "";
  switch (submission.status) {
    case "published": return `${submission.name || submission.appId} ${submission.version} is live in the AppMageOS store.`;
    case "approved": return "Approved; it is being published.";
    case "in-review": return "Waiting for a store reviewer. You'll see the decision under My creations.";
    case "submitted": case "checking": return "The store is checking it.";
    case "withdrawn": return "Withdrawn. Publish again when it's ready.";
    case "superseded": return "Replaced by a newer submission.";
    case "changes-requested":
    case "rejected": {
      const fixes = (submission.problems || []).map((p) => `${p.fix || p.message}${p.file ? ` (${p.file})` : ""}`);
      const reason = submission.reason ? ` Reviewer: ${submission.reason}` : "";
      const appeal = submission.status === "rejected" && !submission.appeal ? " If you think the decision is wrong, you can appeal once." : "";
      return `${fixes.length ? `Fix: ${fixes.join("; ")}.` : "Fix what the reviewer asked."}${reason} Then publish again${where}.${appeal}`;
    }
    default: return "";
  }
}

export default class AppStoreService extends BaseService {
  async initialize() {
    this.catalogCache = null;
    this.killTimer = setTimeout(() => this.pollKillListSafely(), KILL_LIST_FIRST_MS);
    this.killTimer.unref?.();
  }

  async destroy() {
    clearTimeout(this.killTimer);
    clearInterval(this.killInterval);
  }

  async pollKillListSafely() {
    try {
      // A timer has no request, so no signed-in user: run as the session's owner, as the
      // Assistant's wake sources do (2026-12-07: every timed check failed with "Authenticated OS
      // user context is required", so the kill switch only ever ran when asked over RPC).
      const agent = await this.appServer?.getService?.("AIAgentService").catch(() => null);
      await (typeof agent?._runAsOwner === "function" ? agent._runAsOwner(() => this.pollKillList()) : this.pollKillList());
    } catch (error) {
      this.log.info("Store kill list not checked", { code: error.code, error: error.message });
    }
    if (!this.killInterval) {
      this.killInterval = setInterval(() => this.pollKillListSafely(), KILL_LIST_EVERY_MS);
      this.killInterval.unref?.();
    }
  }

  // ── wiring ──
  async creations() {
    return this.appServer.getService("CreationService");
  }

  async packages() {
    return (await this.creations()).packages();
  }

  /** The person's keyring item holding their store session (tests hand in a memory store). */
  async sessionStore() {
    if (this.sessionStoreOverride) return this.sessionStoreOverride;
    return keyringStore(await this.appServer.getService("KeyringService"), SESSION_TYPE);
  }

  async portalUrl() {
    if (this.portalUrlOverride) return this.portalUrlOverride;
    const supernet = await this.appServer.getService("OSSupernet");
    return String(await supernet.getPortalUrl()).replace(/\/+$/u, "");
  }

  /**
   * The one seam for the AppMage Account session: { current() -> {token, email} | null (throws
   * when the keyring is unavailable), start({email, password}), end() -> removed }. Today a
   * password sign-in whose portal token lives in the keyring; the Online Accounts OAuth session
   * (one account-session service) replaces this method alone.
   */
  accountSession() {
    return (this._accountSession ||= {
      current: async () => {
        // The AppMage Account from Online Accounts (OAuth, `store` scope) comes first.
        const account = await this.appMageAccount().catch(() => null);
        if (account?.token) return account;
        const saved = await (await this.sessionStore()).load();
        return saved?.secret ? { token: saved.secret, email: saved.attributes?.email || "" } : null;
      },
      start: async ({ email, password }) => {
        const result = await this.portal().rpc("AuthRpc.login", { identifier: email, password }, { auth: false });
        if (!result?.sessionToken) throw problem("STORE_SIGN_IN_FAILED", "The AppMage Account didn't accept that email and password.");
        await (await this.sessionStore()).save({ label: "AppMageOS store sign-in", secret: result.sessionToken,
          attributes: { type: SESSION_TYPE, email: String(email).slice(0, 200), portalUrl: await this.portalUrl() } });
      },
      // A session made elsewhere (the Online Accounts OAuth session, or a local dev portal's CLI):
      // the portal must accept it before it is kept.
      use: async ({ token }) => {
        if (typeof token !== "string" || !token || token.length > 8192) throw problem("INVALID_COMMAND_INPUT", "That is not a store session.");
        const profile = await new StorePortal({ baseUrl: () => this.portalUrl(), token: async () => token, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) })
          .rpc("StoreRpc.getProfile").catch((error) => { throw problem("STORE_SIGN_IN_FAILED", `The store did not accept that session: ${error.message}`); });
        await (await this.sessionStore()).save({ label: "AppMageOS store sign-in", secret: token,
          attributes: { type: SESSION_TYPE, email: String(profile?.email || "").slice(0, 200), portalUrl: await this.portalUrl() } });
      },
      end: async () => (await this.sessionStore()).remove(),
    });
  }

  /** The Online Accounts AppMage sign-in, when there is one with the store scope. */
  async appMageAccount() {
    const service = await this.appServer.getService("AppMageAccountService");
    const session = await service?.accountSession?.().current();
    return session?.token && (!session.scope || String(session.scope).split(" ").includes("store")) ? { token: session.token, email: session.email || "", source: "appmage-account" } : null;
  }

  portal() {
    return (this._portal ||= new StorePortal({
      baseUrl: () => this.portalUrl(),
      token: async () => (await this.accountSession().current().catch(() => null))?.token || null,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    }));
  }

  async dataHome() {
    return (await this.creations()).dataHome();
  }

  async installsFile() {
    return path.join(await this.dataHome(), "appmage", "store", "installs.json");
  }

  async readInstalls() {
    try {
      return JSON.parse(await readFile(await this.installsFile(), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { apps: {}, killApplied: [] };
    }
  }

  // Tasks download independently. Serialize the complete read/change/write
  // of the private ledger, including the signed feed revision and key pins.
  async changeInstalls(change) {
    return withFileLock(await this.installsFile(), async () => {
      const state = await this.readInstalls();
      const result = await change(state);
      if (result !== false) await this.writeInstalls(state);
      return result;
    });
  }

  /**
   * Store installs that are still here, with the version actually installed (an app uninstalled
   * elsewhere, rolled back or replaced by the publisher's own build drops out or follows). A power
   * cut can come between the installation and this list: a Store app that is installed but not
   * listed is taken from its own checked record, so it can be updated and removed like any other.
   */
  async installed(state = null) {
    state ??= await this.readInstalls();
    const apps = new Map((await listPackages(await this.dataHome())).map((a) => [a.id, a]));
    const out = {};
    for (const [id, local] of Object.entries(state.apps || {})) {
      if (!["app", "web"].includes(local.kind)) { out[id] = local; continue; }
      const here = apps.get(id);
      if (!here || here.trust !== "store" || (here.publisher && here.publisher !== local.keyId)) continue;
      out[id] = { ...local, version: here.packageVersion || local.version, disabled: Boolean(here.disabled), disabledBy: here.disabled?.by || null };
    }
    for (const [id, here] of apps) {
      if (here.trust !== "store" || here.broken || !here.publisher || Object.hasOwn(state.apps || {}, id)) continue;
      out[id] = { kind: here.kind, name: here.name, version: here.packageVersion, keyId: here.publisher, disabled: Boolean(here.disabled), disabledBy: here.disabled?.by || null };
    }
    return out;
  }

  async writeInstalls(value) {
    const file = await this.installsFile();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await savedOrInPlace(writeJsonAtomic(file, value, { mode: 0o600 }));
  }

  // ── account ──
  async status() {
    const saved = await this.accountSession().current().catch((error) => ({ error }));
    const portalUrl = await this.portalUrl().catch(() => null);
    if (saved?.error) return { ok: true, signedIn: false, portalUrl, keyring: saved.error.code || "KEYRING_UNAVAILABLE", next: saved.error.message };
    if (!saved?.token) return { ok: true, signedIn: false, portalUrl, next: "Sign in to your AppMage Account in App Center › My creations to publish, rate or review." };
    // Where the sign-in comes from: the AppMage Account in Settings › Online Accounts, or App
    // Center's own email sign-in (only that one can be signed out from App Center).
    const out = { ok: true, signedIn: true, email: saved.email, portalUrl, source: saved.source === "appmage-account" ? "appmage-account" : "store" };
    try {
      const profile = await this.portal().rpc("StoreRpc.getProfile");
      out.publisher = { publisherId: profile.publisherId, displayName: profile.displayName, status: profile.status };
      // This account's key on this computer is registered (a key from before per-publisher keys counts once the store lists it here).
      const mine = await this.publisherKeys().then((keys) => keys.list()).catch(() => []);
      out.uploadKeyRegistered = mine.some((key) => key.status !== "revoked" && (profile.uploadKeys || []).some((k) => k.status === "active" && k.publicKey === key.publicKey));
    } catch (error) {
      if (error.code === "STORE_SIGN_IN_REQUIRED") return { ok: true, signedIn: false, portalUrl, expired: true, next: error.message };
      out.portalError = error.message;
    }
    return out;
  }

  /**
   * The name the store shows as the publisher of this account's apps (StoreRpc.setProfile). The
   * store takes the account's name once, or "Publisher" when it has none; this changes it.
   */
  async setPublisherName({ displayName }) {
    await assertMachineFeature("storePublish"); // The profile switch, the install drive and the network
    const name = String(displayName || "").trim();
    if (name.length < 2 || name.length > 60) throw problem("INVALID_INPUT", "Use a publisher name of 2 to 60 characters.");
    await this.portal().rpc("StoreRpc.setProfile", { displayName: name });
    return this.status();
  }

  /** From App Center's sign-in form only (never the Assistant): the password goes to the portal and nowhere else. */
  async signIn({ email, password }) {
    await this.accountSession().start({ email, password });
    return this.status();
  }

  /** Keep a session made elsewhere (never from the Assistant), checked with the portal first. */
  async useSession({ token }) {
    await this.accountSession().use({ token });
    return this.status();
  }

  async signOut() {
    const removed = await this.accountSession().end();
    return { ok: true, verified: true, signedIn: false, removed };
  }

  // ── publisher keys (one per store publisher; PublisherKeys.js) ──
  async publisherKeys() {
    return (await this.packages()).publisherKeys();
  }

  /** The signed-in store account, as a key is bound to it: { portal, publisherId, displayName }. */
  async publisherAccount(profile = null) {
    const p = profile || await this.portal().rpc("StoreRpc.getProfile");
    if (!p?.publisherId) throw problem("STORE_UNAVAILABLE", "The store did not say which publisher this account is.");
    return { portal: await this.portalUrl(), publisherId: String(p.publisherId), displayName: String(p.displayName || "") };
  }

  /**
   * Bring the local keys in line with what this account registered: a key of ours the store lists
   * under this account is bound to it (this is how the one key from before per-publisher keys
   * finds its publisher, and how a revoke made on the portal is seen here).
   */
  async reconcileKeys(keys, account, registered) {
    for (const view of await keys.list()) {
      const there = (registered || []).find((k) => k.publicKey === view.publicKey);
      if (!there) continue;
      const status = there.status === "active" ? "active" : "revoked";
      const mine = view.account && view.account.portal === account.portal && view.account.publisherId === account.publisherId;
      if (!mine || view.status !== status) await keys.update(view.keyId, { account, status });
    }
  }

  /** Register `signer` as an upload key of the signed-in account (the one-time challenge). */
  async registerUploadKey(signer, label) {
    const challenge = await this.portal().rpc("StoreRpc.createKeyChallenge");
    const signature = sign(null, Buffer.from(keyChallengeText(challenge, signer.publicRaw)), signer.privateKey).toString("base64");
    return this.portal().rpc("StoreRpc.registerUploadKey", { challengeId: challenge.challengeId, publicKey: signer.publicRaw, signature,
      label: String(label || `AppMageOS on ${os.hostname()}`).slice(0, 60) });
  }

  /**
   * The signer of the signed-in store account, registered as its upload key: { result, signer }.
   * A key made before per-publisher keys that no account has claimed is tried first, so a
   * computer with one account keeps its one key; when the store says it is another publisher's,
   * it stays bound for that publisher and this account gets its own key. `newKey`: the store
   * says this account's key is another publisher's (KEY_TAKEN), so set that key aside (kept,
   * never deleted: installs pinned to it keep working) and make a new one.
   */
  async ensurePublisherKey({ label, newKey = false } = {}) {
    const account = await this.publisherAccount();
    const keys = await this.publisherKeys();
    const registered = (await this.portal().rpc("StoreRpc.listUploadKeys")) || [];
    await this.reconcileKeys(keys, account, registered);
    if (newKey) {
      const current = await keys.signerFor(account);
      if (current) await keys.update(current.keyId, { account: null, status: "elsewhere" });
    }
    const done = (signer, { registered: now, status = "active", migrated = false }) => ({
      signer,
      result: { ok: true, verified: status === "active", registered: now, already: !now, keyId: signer.keyId, status,
        account: account.displayName || null, created: Boolean(signer.created), ...(migrated ? { migrated: true } : {}) },
    });
    let signer = await keys.signerFor(account);
    if (signer && registered.some((k) => k.publicKey === signer.publicRaw && k.status === "active")) return done(signer, { registered: false });
    if (!signer) {
      for (const view of (await keys.list()).filter((v) => !v.account && v.status === "new")) {
        const candidate = await keys.byKeyId(view.keyId);
        try {
          const key = await this.registerUploadKey(candidate, label);
          await keys.update(view.keyId, { account, status: key?.status === "active" ? "active" : "new" });
          this.log.info("Publisher key bound to its store account", { keyId: view.keyId });
          return done(await keys.signerFor(account) || candidate, { registered: true, status: key?.status, migrated: true });
        } catch (error) {
          if (!keyTaken(error)) throw error;
          await keys.update(view.keyId, { status: "elsewhere" });
          this.log.info("Publisher key belongs to another store account; this account gets its own", { keyId: view.keyId });
        }
      }
      signer = await keys.createFor(account);
    }
    let key;
    try {
      key = await this.registerUploadKey(signer, label);
    } catch (error) {
      if (!keyTaken(error)) throw error;
      throw problem("KEY_TAKEN", `The store says this computer's publisher key for ${account.displayName || "this account"} belongs to another publisher, so it can't be used for this account.`,
        { next: "Set up a new key for this account on this computer (AppStoreRpc.registerKey {\"newKey\":true}), then publish again." });
    }
    await keys.update(signer.keyId, { account, status: key?.status === "active" ? "active" : "new" });
    return done(signer, { registered: true, status: key?.status });
  }

  /** Register the signed-in account's publisher key on this computer as an upload key (made when missing). */
  async registerKey(input = {}) {
    await assertMachineFeature("storePublish");
    return (await this.ensurePublisherKey(input)).result;
  }

  /** Every publisher key on this computer: account, created, status, and how many installed apps are pinned to it. */
  async listPublisherKeys() {
    const keys = await this.publisherKeys();
    const status = await this.status().catch(() => ({ signedIn: false }));
    let account = null;
    if (status.signedIn && status.publisher?.publisherId) {
      account = await this.publisherAccount(status.publisher);
      const registered = await this.portal().rpc("StoreRpc.listUploadKeys").catch(() => null);
      if (registered) await this.reconcileKeys(keys, account, registered);
    }
    const pinned = new Map();
    for (const app of await listPackages(await this.dataHome()).catch(() => [])) if (app.publisher) pinned.set(app.publisher, (pinned.get(app.publisher) || 0) + 1);
    const views = await keys.list();
    const isDefault = views.find((v) => v.status !== "revoked")?.keyId || null;
    return { ok: true, signedInAs: account ? { displayName: account.displayName, publisherId: account.publisherId } : null,
      keys: views.map((v) => ({ keyId: v.keyId, account: v.account ? { displayName: v.account.displayName, publisherId: v.account.publisherId, portal: v.account.portal } : null,
        createdAt: v.createdAt, status: v.status, installedApps: pinned.get(v.keyId) || 0, usedForLocalBuilds: v.keyId === isDefault,
        current: Boolean(account && v.account && v.account.portal === account.portal && v.account.publisherId === account.publisherId && v.status !== "revoked") })),
      next: views.length ? "" : "A key is made for your store account the first time you publish." };
  }

  /**
   * Revoke a publisher key: at the store when it is the signed-in account's (StoreRpc.revokeUploadKey),
   * and here (it never signs a store upload again). The key stays in the Wallet so apps installed
   * here from it keep working; the next publish as that account makes a new key.
   */
  async revokePublisherKey({ keyId }) {
    const keys = await this.publisherKeys();
    const view = (await keys.list()).find((v) => v.keyId === keyId);
    if (!view) throw problem("NOT_FOUND", "There is no such publisher key on this computer.");
    if (view.status === "revoked") return { ok: true, verified: true, keyId, status: "revoked", already: true };
    const status = await this.status().catch(() => ({ signedIn: false }));
    const account = status.signedIn && status.publisher?.publisherId ? await this.publisherAccount(status.publisher) : null;
    const registered = account ? (await this.portal().rpc("StoreRpc.listUploadKeys")) || [] : [];
    const there = registered.find((k) => k.publicKey === view.publicKey);
    if (view.account && !there) {
      const name = view.account.displayName || "the account it belongs to";
      throw problem("SIGN_IN_AS_OWNER", `This key belongs to ${name}. Sign in to the store as ${name} to revoke it.`, { next: `Sign in as ${name}, then revoke it again.` });
    }
    if (there && there.status === "active") await this.portal().rpc("StoreRpc.revokeUploadKey", { keyId: there.keyId });
    const after = await keys.update(keyId, { ...(there ? { account } : {}), status: "revoked" });
    return { ok: true, verified: after.status === "revoked", keyId, status: after.status, revokedAtStore: Boolean(there),
      next: there ? "Publishing as this account from here makes a new key next time." : "It was not registered with the store; this computer just won't sign with it again." };
  }

  /** The publisher key that last published `appId` from this computer (deploys sign with it). */
  async publishedKeyFor(appId) {
    return (await this.readInstalls()).publishedKeys?.[appId] || null;
  }

  /** The version to publish: the manifest's, or the next after the store's latest. */
  async chooseVersion(creationId, folder, given) {
    if (given) return given;
    const { creation } = await readCreation(folder);
    const manifest = creation?.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation || {};
    const own = manifest.version || creation?.version || null;
    const mine = (await this.portal().rpc("StoreRpc.listMyApps").catch(() => [])).find((a) => a.appId === creationId);
    const known = [mine?.latest, ...(mine?.versions || []).map((v) => v.version)].filter(Boolean).sort(compareVersions).at(-1);
    if (known && (!own || compareVersions(own, known) <= 0)) return bumpVersion(known);
    return own || undefined;
  }

  /** The run check's screenshots (light and dark), as listing screenshots. */
  async checkScreenshots(projectRoot) { return base64(await this.checkPictures(projectRoot)); }

  /** Their places and bytes: what is sent, and what the question before it names. */
  async checkPictures(projectRoot) {
    const dir = path.join(projectRoot, "artifacts", "check");
    const names = (await readdir(dir).catch(() => [])).filter((n) => /\.(png|jpe?g)$/iu.test(n)).sort();
    const out = [];
    for (const name of names) {
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => null);
      if (!info || info.size > MAX_SCREENSHOT) continue;
      out.push({ file, bytes: await readFile(file) });
      if (out.length >= 3) break;
    }
    return out;
  }

  /**
   * A picture of the app's window for its listing (the first of captureAppWindows). Base64 or null.
   */
  async captureAppWindow(appId, options = {}) {
    if (this.captureOverride) return this.captureOverride(appId);
    return (await this.captureAppWindows(appId, { ...options, count: 1 }))[0] || null;
  }

  /**
   * Pictures of the app's window for its listing, up to `count`, each a different view: the
   * scenes the app declares (app.json screenshots, shown with ?scene=<id>), each at the window's
   * own size and then wide. Every picture is of a freshly opened window (one left open shows what
   * it loaded when it was opened: 2026-12-09 store proof, Habit Tracker at 0/0 and Subscription
   * Tracker at $0.00) captured alone, through its toplevel (so the Assistant's activity bar, the
   * avatar, a popup or another window over it are not in it). A window is opened at each size, not
   * resized: a resized window's capture source crashes grim (2026-12-09, appmage-capture). A
   * picture identical to one taken already (or in `skip`) is dropped (2026-12-09: 2 of 3 were the
   * same). A window that was open is opened again at the end; one opened for this is closed.
   */
  async captureAppWindows(appId, { projectRoot, count = 1, skip = [], scenes = [], waitMs = 15_000, settleMs = 4000, shots = 3, spacingMs = 2500 } = {}) {
    if (this.captureOverride) {
      const one = await this.captureOverride(appId);
      return one ? [one] : [];
    }
    const compositor = await this.appServer.getService("AppMageCompositorService").catch(() => null);
    if (!compositor?.listViews) return [];
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const find = async () => viewForApp(await compositor.listViews().catch(() => null), appId);
    const close = async () => {
      let view = await find();
      if (!view || !windows?.windowAction) return !view;
      await windows.windowAction({ app: appId, action: "close" }).catch(() => {});
      const gone = Date.now() + 5000;
      while (view && Date.now() < gone) { await sleep(250); view = await find(); }
      return !view;
    };
    const wasOpen = Boolean(await find());
    const named = [...new Set((Array.isArray(scenes) ? scenes : []).filter((id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(id)))].slice(0, MAX_LISTING_SHOTS);
    const views = [];
    for (const scene of named.length ? named : [null]) {
      views.push({ scene, size: null });
      views.push({ scene, size: WIDE_WINDOW });
    }
    for (const scene of named.length ? named : [null]) views.push({ scene, size: COMPACT_WINDOW });
    const out = [];
    const seen = new Set(skip);
    const dir = projectRoot ? this.listingDir(projectRoot) : await mkdtemp(path.join(os.tmpdir(), "appmage-store-"));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "window.jpg");
    let openedAny = false;
    try {
      for (const [i, variant] of views.entries()) {
        if (out.length >= count) break;
        if (!(await close())) break;
        await registry.launchApp(appId, { ...(variant.scene ? { scene: variant.scene } : {}), ...(variant.size ? { size: variant.size } : {}) }).catch(() => null);
        openedAny = true;
        let view = null;
        const deadline = Date.now() + waitMs;
        while (!view && Date.now() < deadline) { await sleep(400); view = await find(); }
        if (!view) { if (i === 0) break; continue; }
        await sleep(settleMs);
        view = (await find()) || view;
        // Global (layout) coordinates, as SystemRpc.captureScreenshot gives grim (the fallback).
        const rect = { x: Math.round(view.x ?? view.localX ?? 0), y: Math.round(view.y ?? view.localY ?? 0), width: Math.round(view.width), height: Math.round(view.height) };
        const toplevel = await this.windowIdentifier(compositor, view);
        // A page still loading (a spinner on a blank window) compresses smallest: take a few, a
        // moment apart, and keep the fullest (2026-12-07: AppMage OS was captured on its loader).
        // Only the first view may fall back to a screen rectangle (overlays could be in it).
        const shot = await this.grabFullest(file, rect, { shots: i === 0 ? shots : 1, spacingMs, toplevel, fallback: i === 0 });
        if (shot && !seen.has(shot)) { seen.add(shot); out.push(shot); }
      }
      return out;
    } finally {
      if (!projectRoot) await rm(dir, { recursive: true, force: true });
      if (openedAny) {
        await close();
        if (wasOpen) await registry.launchApp(appId).catch(() => null);
      }
    }
  }

  /** The window's ext-foreign-toplevel identifier (appmage-capture/list-windows), or null. */
  async windowIdentifier(compositor, view) {
    const listed = await compositor.call?.("appmage-capture/list-windows").catch(() => null);
    const match = (listed?.windows || []).find((w) => w?.identifier && String(w.view) === String(view.id));
    return match?.identifier || null;
  }

  /**
   * Close open menus and popups (a taskbar window preview opens over a newly launched window, as
   * the pointer rests on the panel) so a listing screenshot shows only the app (2026-12-08: every
   * backfilled app picture had the panel's preview over its title).
   */
  async clearOverlays() {
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const lanes = [...(windows?.activeTransientByLane?.keys?.() || [])];
    if (!lanes.length) return;
    for (const lane of lanes) await windows.dismissTransientSurface({ lane, reason: "screenshot" }).catch(() => {});
    await sleep(400);
  }

  /**
   * A few JPEG grabs a moment apart; the fullest, as base64. `toplevel`: that window alone (grim -T,
   * nothing drawn over it); else `rect` of the screen (or the whole screen), menus closed first.
   */
  async grabFullest(file, rect, { shots = 3, spacingMs = 2500, toplevel = null, fallback = true } = {}) {
    const env = childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-1" });
    let best = null;
    let alone = Boolean(toplevel);
    for (let i = 0; i < shots; i += 1) {
      if (i) await sleep(spacingMs);
      if (!alone) await this.clearOverlays();
      const target = alone ? ["-T", toplevel] : rect ? ["-g", `${rect.x},${rect.y} ${rect.width}x${rect.height}`] : [];
      const grim = this.runScreenshot || runScreenshotProcess; // tests replace it
      let shot = await grim("grim", ["-t", "jpeg", "-q", "85", ...target, file], { env });
      if (!shot.success && alone && !fallback) { this.log.info("Window capture failed", { error: shot.error }); break; }
      if (!shot.success && alone) {
        // No window capture here (an older grim, the capture plugin absent): the screen's rectangle.
        this.log.info("Window capture failed; capturing the screen area", { error: shot.error });
        alone = false;
        await this.clearOverlays();
        shot = await grim("grim", ["-t", "jpeg", "-q", "85", ...(rect ? ["-g", `${rect.x},${rect.y} ${rect.width}x${rect.height}`] : []), file], { env });
      }
      if (!shot.success) { this.log.info("Store screenshot not taken", { error: shot.error }); continue; }
      const bytes = await readFile(file);
      if (bytes.length <= MAX_SCREENSHOT && screenshotType(bytes) && (!best || bytes.length > best.length)) best = bytes;
    }
    return best ? best.toString("base64") : null;
  }

  /**
   * An experience has no window of its own: open its entry point (a staging copy, as the run
   * check does) full screen, grab it once it draws, close it. Null when it can't be opened.
   */
  async captureExperience(creation, folder, { projectRoot, waitMs = 15_000, settleMs = 4000 } = {}) {
    if (this.captureOverride) return this.captureOverride(creation.id);
    const runtime = await this.appServer.getService("ExperienceRuntimeService").catch(() => null);
    const source = await readFile(path.join(folder, "entrypoint.js"), "utf8").catch(() => null);
    if (!runtime?.createSession || source === null || runtime.sessions?.size > 0) return null;
    const { path: experienceRoot } = await runtime.ensureDefaultProject();
    const stagingId = `shot-${creation.id}`.slice(0, 48);
    const entry = path.join(experienceRoot, "src", "entrypoints", `${stagingId}.js`);
    await writeFile(entry, source);
    let session = null;
    try {
      session = await runtime.createSession({ project: experienceRoot, entrypoint: stagingId, surfaceMode: "fullscreen" });
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline && !["READY", "ERROR", "STOPPED"].includes(runtime.sessions.get(session.id)?.status)) await sleep(200);
      if (runtime.sessions.get(session.id)?.status !== "READY") return null;
      await sleep(settleMs);
      const dir = projectRoot ? this.listingDir(projectRoot) : await mkdtemp(path.join(os.tmpdir(), "appmage-store-"));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return await this.grabFullest(path.join(dir, "experience.jpg"), null).finally(() => projectRoot || rm(dir, { recursive: true, force: true }));
    } catch (error) {
      this.log.info("Experience screenshot not taken", { id: creation.id, error: error.message });
      return null;
    } finally {
      if (session) await runtime.destroySession(session.id).catch(() => {});
      await rm(entry, { force: true });
    }
  }

  // ── listing screenshots ("the existing apps have no screenshots") ──
  // A creation's listing pictures live in its project's artifacts/store/listing-<n>.<jpg|png>:
  // taken from its own window ("Take screenshots", create screenshots) or added by the person.
  // Publishing sends these first. The store takes PNG or JPEG, at most 1 MiB each, at most 5.
  listingDir(projectRoot) { return path.join(projectRoot, "artifacts", "store"); }

  async listingFiles(projectRoot) {
    const dir = this.listingDir(projectRoot);
    return (await readdir(dir).catch(() => [])).filter((n) => /^listing-\d+\.(png|jpe?g)$/iu.test(n))
      .sort((a, b) => Number(a.match(/\d+/u)[0]) - Number(b.match(/\d+/u)[0])).slice(0, MAX_LISTING_SHOTS).map((n) => path.join(dir, n));
  }

  async listingShots(projectRoot) { return base64(await this.listingPictures(projectRoot)); }

  async listingPictures(projectRoot) {
    const out = [];
    for (const file of await this.listingFiles(projectRoot)) {
      const bytes = await readFile(file).catch(() => null);
      if (bytes && bytes.length <= MAX_SCREENSHOT && screenshotType(bytes)) out.push({ file, bytes });
    }
    return out;
  }

  /**
   * The pictures that publish, or only a listing update, sends to the store: those named, else the ones kept in the
   * project (as listingScreenshots chooses them). `more`: how many new ones publish still takes and sends.
   */
  async filesThatGo({ project, screenshots, listingOnly = false }) {
    if (screenshots?.length) return { files: await Promise.all(screenshots.map((place) => fileAt(place))), more: 0 };
    const { projectRoot, folder } = await (await this.creations()).creationFolder(project);
    const saved = await this.listingPictures(projectRoot);
    const pictures = saved.length || listingOnly ? saved : await this.checkPictures(projectRoot);
    const files = pictures.map(({ file, bytes }) => ({ name: path.basename(file), sizeBytes: bytes.length }));
    if (listingOnly) return { files, more: 0 };
    const { creation } = await readCreation(folder);
    const manifest = creation?.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation;
    return { files, more: await this.newPictures(manifest?.kind || creation?.kind, creation?.id, files.length) };
  }

  /** How many pictures publish takes itself when the listing has `have`: of an installed app's window up to three, of an experience one. */
  async newPictures(kind, appId, have) {
    if (kind === "experience") return have ? 0 : 1;
    if (!["app", "web"].includes(kind) || have >= STORE_RECOMMENDED_SHOTS) return 0;
    const installed = (await listPackages(await this.dataHome())).some((a) => a.id === appId && !a.broken && !a.disabled);
    return installed ? STORE_RECOMMENDED_SHOTS - have : 0;
  }

  async saveListingShot(projectRoot, bytes) {
    const type = screenshotType(bytes);
    if (!type) throw problem("INVALID_SCREENSHOT", "Screenshots must be PNG or JPEG.");
    if (bytes.length > MAX_SCREENSHOT) throw problem("SCREENSHOT_TOO_LARGE", "Each screenshot must be at most 1 MiB.");
    const existing = await this.listingFiles(projectRoot);
    if (existing.length >= MAX_LISTING_SHOTS) throw problem("TOO_MANY_SCREENSHOTS", `A listing has at most ${MAX_LISTING_SHOTS} screenshots. Remove one first.`);
    const used = existing.map((f) => Number(path.basename(f).match(/\d+/u)[0]));
    const file = path.join(this.listingDir(projectRoot), `listing-${(used.length ? Math.max(...used) : 0) + 1}.${type === "image/png" ? "png" : "jpg"}`);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { mode: 0o600 });
    return file;
  }

  userName() {
    try { return os.userInfo().username; } catch { return "me"; }
  }

  /**
   * Give a creation a new id before it is published (its id is reserved, malformed or another
   * account's): creation.json and, for an app, app.json. What is installed under the old id stays
   * as it is; the next install or publish uses the new id.
   */
  async changeId({ project, id }) {
    const creations = await this.creations();
    const { projectId, folder } = await creations.creationFolder(project);
    const { creation } = await readCreation(folder);
    if (!creation) throw problem("NOT_FOUND", `Project "${projectId}" has no creation.`);
    const appFile = path.join(folder, "app.json");
    const manifest = creation.kind === "app" ? JSON.parse(await readFile(appFile, "utf8").catch(() => "{}")) : null;
    const kind = manifest?.kind || creation.kind;
    const next = String(id || "").trim();
    const bad = idProblem(kind, next);
    if (bad) throw problem(bad.code, bad.message, { next: "Pick another id." });
    if (next === creation.id) return { ok: true, verified: true, project: projectId, id: next, changed: false };
    const others = (await creations.list().catch(() => null))?.creations || [];
    if (others.some((c) => c.id === next && c.project !== projectId)) throw problem("ID_IN_USE", `Another of your creations already uses "${next}".`, { next: "Pick another id." });
    if ((await listPackages(await this.dataHome()).catch(() => [])).some((a) => a.id === next)) throw problem("ID_IN_USE", `An installed app already uses "${next}".`, { next: "Pick another id." });
    await writeJsonAtomic(path.join(folder, "creation.json"), { ...creation, id: next });
    if (manifest) await writeJsonAtomic(appFile, { ...manifest, id: next });
    const after = (await readCreation(folder)).creation;
    this.log.info("Creation id changed before publishing", { project: projectId });
    return { ok: true, verified: after?.id === next, project: projectId, id: next, previousId: creation.id, changed: true,
      next: "Publish it again; what is installed under the old id stays until you install it again." };
  }

  /**
   * Take listing screenshots of a creation from its own window (an app or web app: its window,
   * opened for this and closed again when it was not open; an experience: full screen), up to
   * `count` pictures a few seconds apart, saved for the listing. Other kinds use the run check's.
   */
  async captureScreenshots({ project, count }) {
    const creations = await this.creations();
    const { projectId, projectRoot, folder } = await creations.creationFolder(project);
    const { creation } = await readCreation(folder);
    if (!creation) throw problem("NOT_FOUND", `Project "${projectId}" has no creation.`);
    const manifest = creation.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation;
    const kind = manifest.kind || creation.kind;
    // no count: as many as bring the listing to the store's three (s09 on a test VM, 2026-12-11: one picture was taken and
    // the store flagged the listing), at least one more
    const have = (await this.listingFiles(projectRoot)).length;
    const asked = Number(count) || Math.max(1, STORE_RECOMMENDED_SHOTS - have);
    const wanted = Math.max(1, Math.min(asked, MAX_LISTING_SHOTS - have));
    if (wanted < 1 || (await this.listingFiles(projectRoot)).length >= MAX_LISTING_SHOTS) throw problem("TOO_MANY_SCREENSHOTS", `A listing has at most ${MAX_LISTING_SHOTS} screenshots. Remove one first.`);
    const saved = [];
    // The run check renders a theme, widget or applet in light and dark: take the ones not saved yet.
    const fromCheck = ["app", "web", "experience"].includes(kind) ? [] : await this.checkScreenshots(projectRoot);
    const savedBefore = new Set((await this.listingShots(projectRoot)));
    const unsavedCheck = fromCheck.filter((shot) => !savedBefore.has(shot));
    // An app's window: its different views at once (fresh, then maximized), none already saved.
    let appShots = null;
    if (["app", "web"].includes(kind)) {
      const installed = (await listPackages(await this.dataHome())).some((a) => a.id === creation.id && !a.broken && !a.disabled);
      if (!installed) {
        throw problem("NOT_INSTALLED", `${creation.name || creation.id} isn't installed on this computer, so its window can't be opened for a picture.`,
          { next: "Install it here first (it runs its check), or add your own screenshots." });
      }
      const scenes = (Array.isArray(manifest.screenshots) ? manifest.screenshots : []).map((entry) => entry?.scene);
      appShots = await this.captureAppWindows(creation.id, { projectRoot, count: wanted, skip: [...savedBefore], scenes });
    }
    for (let i = 0; i < wanted; i += 1) {
      let shot = null;
      if (appShots) {
        shot = appShots[i] || null;
      } else if (kind === "experience") {
        shot = await this.captureExperience(creation, folder, { projectRoot });
      } else {
        shot = unsavedCheck[i] || null;
      }
      if (!shot) break;
      saved.push(await this.saveListingShot(projectRoot, Buffer.from(shot, "base64")));
    }
    if (!saved.length) throw screenshotsNeeded(projectId, kind, ["app", "web"].includes(kind) ? "its window did not appear" : kind === "experience" ? "it could not be opened (close any open experience)" : "run its check first: it renders it");
    const fewer = appShots && saved.length < wanted
      ? ` Only ${saved.length} different view${saved.length === 1 ? "" : "s"} of its window (each scene in its app.json screenshots, at its size and wide); for more, declare more scenes (showScene) or add the person's own pictures (addScreenshot).` : "";
    return { ok: true, verified: true, project: projectId, saved, total: (await this.listingFiles(projectRoot)).length, next: `Publish sends these with the listing.${fewer}` };
  }

  /** Add a PNG/JPEG from the person's home to a creation's listing screenshots. */
  async addScreenshot({ project, file }) {
    const creations = await this.creations();
    const { projectId, projectRoot } = await creations.creationFolder(project);
    const [data] = await readNamedScreenshots([file], creations.home());
    const saved = await this.saveListingShot(projectRoot, Buffer.from(data, "base64"));
    return { ok: true, verified: true, project: projectId, saved, total: (await this.listingFiles(projectRoot)).length };
  }

  /** Remove one of a creation's listing screenshots (by its place in the list, from 1). */
  async removeScreenshot({ project, index }) {
    const { projectId, projectRoot } = await (await this.creations()).creationFolder(project);
    const files = await this.listingFiles(projectRoot);
    const file = files[Number(index) - 1];
    if (!file) throw problem("NOT_FOUND", "There is no such screenshot.");
    await rm(file, { force: true });
    return { ok: true, verified: true, project: projectId, total: files.length - 1 };
  }

  /**
   * Send a creation's saved listing screenshots (and, when given, a new description or category)
   * to its live store listing, without a new version (StoreRpc.updateListing; only the account
   * that published it can).
   */
  async updateListing({ project, description, category }) {
    const status = await this.status();
    if (!status.signedIn) throw problem("STORE_SIGN_IN_REQUIRED", "Sign in to the AppMageOS store first.", { next: "Sign in in App Center > My creations." });
    const creations = await this.creations();
    const { projectId, projectRoot, folder } = await creations.creationFolder(project);
    const { creation } = await readCreation(folder);
    if (!creation) throw problem("NOT_FOUND", `Project "${projectId}" has no creation.`);
    const screenshots = await this.listingShots(projectRoot);
    if (!screenshots.length && description === undefined && category === undefined) {
      throw problem("SCREENSHOTS_MISSING", "There are no listing screenshots to send.", { next: `Take them first: create screenshots ${projectId}.` });
    }
    const listing = await this.portal().rpc("StoreRpc.updateListing", { appId: creation.id, ...(screenshots.length ? { screenshots } : {}),
      ...(description !== undefined ? { description } : {}), ...(category !== undefined ? { category: listingCategory(category, creation.kind) } : {}) });
    await this.keepWords(projectRoot, await this.manifestOf(creation, folder), creation, { description, category });
    this.log.info("Store listing updated", { appId: creation.id, screenshots: screenshots.length });
    return { ok: true, verified: true, project: projectId, appId: creation.id, ...listing, next: "The store shows the new listing now." };
  }

  /** The store has taken them already: not being able to keep them here is no failure of that. */
  async keepWords(projectRoot, manifest, creation, words) {
    await keepListingWords(this.listingDir(projectRoot), manifest, creation, words)
      .catch((error) => this.log.warn("The listing's words could not be kept for the next version", { error: error.message }));
  }

  async manifestOf(creation, folder) {
    return creation.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation;
  }

  /** The listing's screenshots: named files, else the saved listing ones, else the run check's, else the app's window. */
  async listingScreenshots({ screenshots, projectRoot, projectId, kind, appId, creation, folder }) {
    if (Array.isArray(screenshots) && screenshots.length) return readNamedScreenshots(screenshots, (await this.creations()).home());
    const saved = await this.listingShots(projectRoot);
    if (saved.length && !["app", "web"].includes(kind)) return saved;
    // an app's window, in as many different views as the store asks for (3), on top of the saved listing pictures
    // (else what the check drew)
    const fromCheck = saved.length ? saved : await this.checkScreenshots(projectRoot);
    if (["app", "web"].includes(kind)) {
      if (fromCheck.length >= STORE_RECOMMENDED_SHOTS) return fromCheck;
      const count = await this.newPictures(kind, appId, fromCheck.length);
      if (!count) {
        if (fromCheck.length) return fromCheck;
        throw screenshotsNeeded(projectId, kind, "it isn't installed on this computer, so its window can't be opened");
      }
      const manifest = kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : {};
      const scenes = (Array.isArray(manifest.screenshots) ? manifest.screenshots : []).map((entry) => entry?.scene);
      const shots = this.captureOverride
        ? [await this.captureOverride(appId)].filter(Boolean)
        : await this.captureAppWindows(appId, { projectRoot, count, skip: fromCheck, scenes });
      const all = [...fromCheck, ...shots];
      if (all.length) return all;
      throw screenshotsNeeded(projectId, kind, "its window did not appear");
    }
    if (fromCheck.length) return fromCheck;
    if (kind === "experience") {
      const shot = await this.captureExperience(creation, folder, { projectRoot });
      if (shot) return [shot];
      throw screenshotsNeeded(projectId, kind, "it could not be opened to capture (close any open experience)");
    }
    throw screenshotsNeeded(projectId, kind);
  }

  /** Package (check + review) and submit a creation to the store. */
  async publish({ project, version, description, category, screenshots }) {
    await assertMachineFeature("storePublish");
    const creations = await this.creations();
    const { projectId, projectRoot, folder } = await creations.creationFolder(project);
    const { creation } = await readCreation(folder);
    if (!creation) throw problem("NOT_FOUND", `Project "${projectId}" has no creation to publish.`);
    await this.portal().rpc("StoreRpc.getProfile"); // signed in?
    // Refuse what the store would refuse anyway before anything is checked or packaged (an id
    // another account owns, a version still with the store): that takes minutes, this a second.
    const blocked = await this.blockerFor(creation.id);
    if (blocked) return { ok: false, ...blocked, error: blocked.message, project: projectId };
    // This account's own publisher key on this computer, made and registered the first time.
    const { result: key, signer } = await this.ensurePublisherKey();
    const chosen = await this.chooseVersion(creation.id, folder, version);
    const built = await (await this.packages()).package({ project: projectId, signer, ...(chosen ? { version: chosen } : {}) });
    if (!built.ok) return { ...built, next: `Fix what the check or review found, then publish again (project ${projectId}).` };
    const manifest = creation.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation;
    let shots;
    try {
      shots = await this.listingScreenshots({ screenshots, projectRoot, projectId, kind: manifest.kind || creation.kind, appId: creation.id, creation, folder });
    } catch (error) {
      if (error.code !== "SCREENSHOTS_NEEDED" && error.code !== "INVALID_COMMAND_INPUT") throw error;
      return { ok: false, code: error.code, error: error.message, project: projectId, file: built.file, version: built.version, next: error.next || "Fix the screenshots and publish again." };
    }
    const { envelope } = await readEnvelope(built.file);
    const icons = await this.appServer.getService("IconService").catch(() => null);
    const icon = await listingIcon(envelope.body, manifest, { resolveIcon: icons?.resolveIcon ? (name) => icons.resolveIcon(name) : null });
    const words = await listingWords(this.listingDir(projectRoot), manifest, creation);
    const listing = {
      description: String(description || words.description || creation.name).slice(0, 4000),
      category: listingCategory(category || words.category, manifest.kind || creation.kind),
      screenshots: shots,
      ...(icon ? { icon } : {}),
      // How much of what built-in apps support it supports (AppCompliance): shown, never a gate.
      ...(built.compliance ? { compliance: built.compliance } : {}),
    };
    const packageBytes = await readFile(built.file);
    const submission = await this.portal().rpc("StoreRpc.submit", { package: packageBytes.toString("base64"), listing }, { timeoutMs: 180_000 });
    await this.rememberSubmission(submission, projectId, signer.keyId);
    await this.keepWords(projectRoot, manifest, creation, { description: description || undefined, category: category || undefined });
    return { ok: true, verified: Boolean(submission?.submissionId), project: projectId, file: built.file, version: built.version,
      uploadKey: key.registered ? "registered now" : "already registered", publisherKey: { keyId: signer.keyId, account: key.account }, listing: { screenshots: shots.length, icon: Boolean(icon), ...(built.compliance ? { compliance: `${built.compliance.score}/${built.compliance.total} (${built.compliance.percent}%)` } : {}) },
      submission: this.summary(submission), next: nextSteps(submission, { project: projectId }) };
  }

  /** The publish blocker for an id, from the person's store records and the public catalog. */
  async blockerFor(appId) {
    const [submissions, myApps, catalog] = await Promise.all([
      this.portal().rpc("StoreRpc.listSubmissions", { appId }).catch(() => []),
      this.portal().rpc("StoreRpc.listMyApps").catch(() => null),
      this.catalog().catch(() => null),
    ]);
    // Without the person's own apps, ownership can't be told apart: leave it to the store.
    const catalogEntry = myApps ? (catalog?.apps || []).find((a) => a.id === appId) || null : null;
    return publishBlocker({ appId, submissions: submissions || [], myApps: myApps || [], catalogEntry });
  }

  /**
   * My creations: every creation with where it is in the store, from the
   * store's own records (StoreCreationState.js), and the store account. One call, so App Center
   * shows what the store holds and never a guess of its own.
   */
  async myCreations() {
    const [status, list] = await Promise.all([this.status(), this.creations().then((c) => c.list())]);
    let submissions = [], myApps = [], storeKnown = true, storeError = null;
    if (status.signedIn) {
      try {
        [submissions, myApps] = await Promise.all([this.portal().rpc("StoreRpc.listSubmissions", { limit: 200 }), this.portal().rpc("StoreRpc.listMyApps")]);
      } catch (error) {
        storeKnown = false;
        storeError = { code: error.code || "STORE_UNAVAILABLE", message: error.message };
      }
    }
    const catalog = await this.catalog().catch(() => null);
    const creations = mergeCreations(list?.creations || []).map((creation) => {
      const catalogEntry = (catalog?.apps || []).find((a) => a.id === creation.id) || null;
      const store = storeStateFor({ creation, submissions: submissions || [], myApps: myApps || [], catalogEntry, signedIn: Boolean(status.signedIn), storeKnown });
      const named = (submissions || []).find((s) => s.appId === creation.id)?.name || (myApps || []).find((a) => a.appId === creation.id)?.name || catalogEntry?.name;
      return { id: creation.id, kind: creation.kind, name: creation.name || named || null, project: creation.project || null,
        projectHere: creation.projectHere !== false && Boolean(creation.project), installed: Boolean(creation.installed),
        version: creation.version || null, changedAt: creation.changedAt || creation.deployedAt || null,
        storeOwner: store.state === "taken" ? catalogEntry?.publisher?.name || null : null, store };
    });
    return { ok: true, account: { signedIn: Boolean(status.signedIn), expired: Boolean(status.expired), email: status.email || null, source: status.source || null,
      displayName: status.publisher?.displayName || null, uploadKeyRegistered: Boolean(status.uploadKeyRegistered), portalError: status.portalError || null },
    storeError, catalogAvailable: Boolean(catalog), creations };
  }

  /**
   * What publishing a creation would send, for the person to review first (nothing is checked,
   * packaged or sent): name, version, description and category, the permissions it asks for, the
   * screenshots it has, its compliance score, and what stops it from being sent now.
   */
  async prepare({ project }) {
    const creations = await this.creations();
    const { projectId, projectRoot, folder } = await creations.creationFolder(project);
    const { creation } = await readCreation(folder);
    if (!creation) throw problem("NOT_FOUND", `Project "${projectId}" has no creation to publish.`);
    const manifest = creation.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : creation;
    const kind = manifest.kind || creation.kind;
    const status = await this.status();
    const blockers = [];
    let version = null;
    let liveVersion = null;
    if (!status.signedIn) {
      blockers.push({ code: "STORE_SIGN_IN_REQUIRED", message: "Sign in with your AppMage Account to publish.", next: "Settings › Online Accounts › AppMage Account." });
    } else {
      const blocked = await this.blockerFor(creation.id);
      if (blocked) blockers.push(["SYSTEM_ID", "ID_TAKEN"].includes(blocked.code) ? { ...blocked, fix: "change-id" } : blocked);
      const mine = (await this.portal().rpc("StoreRpc.listMyApps").catch(() => [])).find((a) => a.appId === creation.id);
      liveVersion = mine?.latest || null;
      version = await this.chooseVersion(creation.id, folder).catch(() => null);
    }
    version ||= manifest.version || creation.version || null;
    // An id the store would refuse is fixed here, before anything is checked or sent.
    const badId = idProblem(kind, creation.id);
    if (badId && !blockers.some((b) => b.code === badId.code)) blockers.unshift(badId);
    const suggestedId = blockers.some((b) => b.fix === "change-id") ? suggestId(kind, creation, this.userName()) : null;
    const installed = ["app", "web"].includes(kind) ? (await listPackages(await this.dataHome()).catch(() => [])).some((a) => a.id === creation.id && !a.broken && !a.disabled) : null;
    const listing = await this.listingShots(projectRoot);
    const words = await listingWords(this.listingDir(projectRoot), manifest, creation);
    const shots = listing.length ? listing : await this.checkScreenshots(projectRoot);
    const permissions = describePermissions(manifest.permissions);
    let compliance = null;
    if (creation.kind === "app" && kind === "app") compliance = await scoreApp(folder).then(complianceSummary).catch(() => null);
    const willCapture = !shots.length && ["app", "web", "experience"].includes(kind);
    // The review asks for at least one picture before sending (the store recommends 3 to 5).
    if (!shots.length) {
      blockers.push({ code: "SCREENSHOTS_MISSING", message: "The store listing needs at least one screenshot.",
        next: willCapture ? "Take screenshots of it, or add your own." : "Run its check (it takes the screenshots), or add your own." });
    }
    return {
      ok: true, project: projectId, id: creation.id, kind, name: creation.name || manifest.name || creation.id, version, liveVersion, suggestedId, installed,
      description: String(words.description).slice(0, 4000),
      category: listingCategory(words.category, kind), categories: STORE_CATEGORIES,
      permissions,
      screenshots: { count: shots.length, source: listing.length ? "listing" : shots.length ? "check" : "none", max: MAX_LISTING_SHOTS,
        canCapture: ["app", "web", "experience"].includes(kind), willCapture, previews: shots.slice(0, MAX_LISTING_SHOTS).map((data) => `data:${screenshotType(Buffer.from(data, "base64")) || "image/png"};base64,${data}`) },
      compliance, signedIn: Boolean(status.signedIn), account: status.publisher?.displayName || status.email || null,
      uploadKeyRegistered: Boolean(status.uploadKeyRegistered), blockers,
    };
  }

  async rememberSubmission(submission, projectId, keyId = null) {
    if (!submission?.appId) return;
    await this.changeInstalls(state => {
      state.projects = { ...(state.projects || {}), [submission.appId]: projectId };
      if (keyId) state.publishedKeys = { ...(state.publishedKeys || {}), [submission.appId]: keyId };
    });
  }

  summary(s) {
    if (!s) return null;
    return { submissionId: s.submissionId, appId: s.appId, version: s.version, kind: s.kind, name: s.name, status: s.status, reason: s.reason || "",
      problems: (s.problems || []).map((p) => ({ code: p.code, message: p.message, fix: p.fix, ...(p.file ? { file: p.file } : {}) })),
      ai: s.ai ? { ran: s.ai.ran, verdict: s.ai.verdict, findings: (s.ai.findings || []).slice(0, 10) } : undefined,
      review: reviewReport(s.review) || undefined,
      permissions: s.permissions || [], appeal: s.appeal || null, notes: (s.notes || []).slice(-5), createdAt: s.createdAt, updatedAt: s.updatedAt };
  }

  async projectOf(appId) {
    return (await this.readInstalls()).projects?.[appId] || null;
  }

  async submissions({ status, appId, limit } = {}) {
    const rows = await this.portal().rpc("StoreRpc.listSubmissions", { ...(status ? { status } : {}), ...(appId ? { appId } : {}), ...(limit ? { limit } : {}) });
    const out = [];
    for (const s of rows || []) out.push({ ...this.summary(s), next: nextSteps(s, { project: await this.projectOf(s.appId) }) });
    return { ok: true, submissions: out };
  }

  async submission({ submissionId }) {
    const s = await this.portal().rpc("StoreRpc.getSubmission", { submissionId });
    return { ok: true, submission: { ...this.summary(s), history: (s.history || []).slice(-20) }, next: nextSteps(s, { project: await this.projectOf(s.appId) }) };
  }

  async withdraw({ submissionId }) {
    const s = await this.portal().rpc("StoreRpc.withdraw", { submissionId });
    return { ok: true, verified: s?.status === "withdrawn", submission: this.summary(s) };
  }

  async appeal({ submissionId, message }) {
    const s = await this.portal().rpc("StoreRpc.appeal", { submissionId, message });
    return { ok: true, verified: Boolean(s?.appeal), submission: this.summary(s), next: "The appeal goes back to a store reviewer; you'll see the decision under My creations." };
  }

  async myApps() {
    return { ok: true, apps: await this.portal().rpc("StoreRpc.listMyApps") };
  }

  async myReviews({ appId, limit } = {}) {
    return { ok: true, reviews: await this.portal().rpc("StoreRpc.listReviewsForMyApps", { ...(appId ? { appId } : {}), ...(limit ? { limit } : {}) }) };
  }

  async reply({ reviewId, text }) {
    const review = await this.portal().rpc("StoreRpc.replyToReview", { reviewId, text: String(text || "") });
    return { ok: true, verified: text ? Boolean(review?.reply) : !review?.reply, review };
  }

  /** The request "Fix with the Assistant" sends, built from the store's own findings. */
  async fixRequest({ submissionId }) {
    const s = await this.portal().rpc("StoreRpc.getSubmission", { submissionId });
    if (!["rejected", "changes-requested"].includes(s.status)) throw problem("NOTHING_TO_FIX", `That submission is ${s.status}; there is nothing to fix.`);
    const project = await this.projectOf(s.appId);
    const lines = (s.problems || []).map((p) => `- ${p.message}${p.fix ? ` Fix: ${p.fix}` : ""}${p.file ? ` (${p.file})` : ""}`);
    if (s.reason) lines.push(`- Reviewer: ${s.reason}`);
    for (const f of (s.ai?.findings || []).slice(0, 8)) lines.push(`- AI review: ${typeof f === "string" ? f : f.message || JSON.stringify(f)}`);
    const verdict = `The AppMageOS store ${s.status === "rejected" ? "rejected" : "asked for changes to"}`;
    const then = "Fix these, run create check, then publish it again with create publish";
    return { ok: true, submissionId, appId: s.appId, project,
      request: `${verdict} ${s.name || s.appId} ${s.version}${project ? ` (project ${project})` : ""}. ${then}:\n${lines.join("\n")}`,
      // The same in two parts: what the person asks for by opening it, and what the store wrote.
      task: `${verdict} ${s.appId}${project ? ` (project ${project})` : ""}. Its findings are in the message before this one. ${then}.`,
      findings: `Findings from the store for ${s.name || s.appId} ${s.version}:\n${lines.join("\n")}` };
  }

  /** Start that request as a new Assistant conversation (the person opened it from App Center). */
  async fixWithAssistant({ submissionId }) {
    const { request, task, findings, appId, project } = await this.fixRequest({ submissionId });
    const agent = await this.appServer.getService("AIAgentService");
    const threadId = `t${Date.now()}_storefix`;
    agent.converse(threadId, task, { outsideText: { source: "store", text: findings } }).catch((error) => this.log.warn("Store fix conversation failed", { error: error.message }));
    const registry = await this.appServer.getService("DesktopAppRegistryService").catch(() => null);
    await registry?.launchApp?.("org.appmage.Agent", { threadId }).catch(() => {});
    return { ok: true, verified: true, threadId, appId, project, request };
  }

  // ── customer ──
  /**
   * The store's catalog. `savedCopy: true` (browsing only, never installing) lets the last good
   * catalog answer, marked `savedCopy`, when the store can't be reached or the connectivity signal
   * says offline (spec §2 rules 1 and 4); it is kept on disk so it survives a restart.
   */
  async catalog({ refresh = false, savedCopy = false } = {}) {
    if (!refresh && this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) return this.catalogCache.value;
    if (savedCopy && await offlineNow(this.appServer)) {
      const copy = await this.readCatalogCopy();
      if (copy) return { ...copy, savedCopy: true };
      throw problem("STORE_UNREACHABLE", "The AppMageOS store can't be reached while this computer is offline.");
    }
    try {
      const value = await this.portal().feed("catalog.json");
      if (!Array.isArray(value?.apps)) throw problem("STORE_UNAVAILABLE", "The store's catalog is not in the expected form.");
      this.catalogCache = { at: Date.now(), value };
      await this.writeCatalogCopy(value);
      return value;
    } catch (error) {
      const copy = savedCopy && ["STORE_UNREACHABLE", "STORE_UNAVAILABLE"].includes(error.code) ? await this.readCatalogCopy() : null;
      if (!copy) throw error;
      this.log.warn("Store catalog: showing the saved copy", { code: error.code, error: error.message });
      return { ...copy, savedCopy: true };
    }
  }

  async catalogCopyFile() {
    return path.join(await this.dataHome(), "appmage", "store", "catalog-copy.json");
  }

  async readCatalogCopy() {
    try {
      const copy = JSON.parse(await readFile(await this.catalogCopyFile(), "utf8"));
      return Array.isArray(copy?.apps) ? copy : null;
    } catch { return null; }
  }

  async writeCatalogCopy(value) {
    try {
      const file = await this.catalogCopyFile();
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeJsonAtomic(file, value);
    } catch (error) {
      this.log.warn("Store catalog: could not keep a saved copy", { error: error.message });
    }
  }

  async entry(appId, options) {
    const app = (await this.catalog(options)).apps.find((a) => a.id === appId);
    if (!app) throw problem("NOT_FOUND", `"${appId}" is not in the AppMageOS store.`);
    if (!app.appKey?.keyId || !app.latest?.version) throw problem("STORE_UNAVAILABLE", `The store's entry for "${appId}" is incomplete.`);
    return app;
  }

  /** Store apps with what is installed here. */
  async search({ query = "", limit = 60, refresh = false, savedCopy = false } = {}) {
    const catalog = await this.catalog({ refresh, savedCopy });
    const { apps } = catalog;
    const installs = await this.installed();
    const q = String(query).trim().toLowerCase();
    const rows = apps.filter((a) => !q || [a.id, a.name, a.description, a.category, a.publisher?.name].some((v) => String(v || "").toLowerCase().includes(q)));
    return { ok: true, apps: rows.slice(0, limit).map((a) => ({
      id: a.id, kind: a.kind, name: a.name, description: a.description, category: a.category, publisher: a.publisher?.name || "", screenshots: a.screenshots || [], icon: a.icon || null,
      version: a.latest.version, size: a.latest.size, permissions: a.latest.permissions || [], rating: a.rating || { count: 0, average: null },
      installed: Boolean(installs[a.id]), installedVersion: installs[a.id]?.version || null,
      updateAvailable: Boolean(installs[a.id] && compareVersions(a.latest.version, installs[a.id].version) > 0),
    })), total: rows.length, ...(catalog.savedCopy ? { savedCopy: true } : {}) };
  }

  async details({ appId }) {
    const app = await this.entry(appId);
    const reviews = await this.portal().feed(`apps/${encodeURIComponent(appId)}/reviews.json`).catch(() => ({ rating: app.rating, reviews: [] }));
    const installed = (await this.installed())[appId] || null;
    const updateAvailable = Boolean(installed && app.latest?.version && compareVersions(app.latest.version, installed.version) > 0);
    return { ok: true, app: { ...app, installed: Boolean(installed), installedVersion: installed?.version || null, updateAvailable }, rating: reviews.rating || app.rating, reviews: reviews.reviews || [] };
  }

  /** Install a store app: downloaded from the store, checked against its listed store key and digest. */
  async install({ appId, acceptPermissions = [], report }) {
    const app = await this.entry(appId, { refresh: true });
    let download = null;
    try {
      download = await this.portal().rpc("StoreRpc.getDownload", { appId, version: app.latest.version });
    } catch (error) {
      if (error.code !== "STORE_SIGN_IN_REQUIRED") throw error;
    }
    const packageUrl = download?.packageUrl || app.latest.packageUrl;
    const work = await mkdtemp(path.join(os.tmpdir(), "appmage-store-"));
    try {
      const file = path.join(work, "download.appmage");
      const maxBytes = packageByteLimit(Number(app.latest.size));
      await pipeline(this.portal().blocks(packageUrl, { maxBytes, report }),
        createWriteStream(file, { flags: "wx", mode: 0o600 }));
      report?.("verify");
      const verified = await verifyPackage(file);
      const { body } = verified;
      if (body.id !== appId || body.kind !== app.kind || body.version !== app.latest.version) {
        throw problem("BAD_PACKAGE", "The signed package does not match the listed ID, kind and version.");
      }
      if (!verified.signed || body.publisher?.keyId !== app.appKey.keyId || body.publisher?.key !== app.appKey.key) {
        throw problem("BAD_SIGNATURE", "The package is not signed with this app's store key; nothing was installed.");
      }
      if (body.image.verityDigest !== app.latest.verityDigest || body.image.sha256 !== app.latest.imageSha256 ||
          (download?.verityDigest && body.image.verityDigest !== download.verityDigest)) {
        throw problem("BAD_PACKAGE", "The package differs from the store's listing; nothing was installed.");
      }
      const packages = await this.packages();
      let result;
      report?.("install");
      if (["app", "web"].includes(body.kind)) {
        result = await installPackageFile({ home: packages.dataHome(), file, verified, trust: "store", publicStore: true, policy: await packages.policy({ acceptPermissions }),
          mounts: packages.mounts(), gate: packages.gate(), verity: packages.verity() });
        await packages.refreshRegistry();
      } else {
        result = await packages.installExtension({ file, verified, trust: "store", publicStore: true });
      }
      await this.changeInstalls(state => {
        state.apps = { ...(state.apps || {}), [appId]: { kind: body.kind, name: body.name, version: body.version, keyId: body.publisher.keyId, installedAt: new Date().toISOString() } };
      });
      return { ok: true, verified: true, appId, kind: body.kind, version: body.version, storeKey: body.publisher.keyId, ...result,
        next: body.kind === "web" || body.kind === "app" ? `Open it: DesktopAppRegistryRpc.launchApp {"appId":"${appId}"}.` : "Installed." };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** The store's repository over https, in the AppUpdates layout. */
  repoReader() {
    const portal = this.portal();
    return {
      json: (rel) => portal.feed(`repo/${rel.split("/").map(encodeURIComponent).join("/")}`).catch((error) => { if (error.code === "NOT_FOUND") return null; throw error; }),
      chunk: (id, hash) => portal.bytes(`/public/app-center/store/repo/${encodeURIComponent(id)}/chunks/${hash}`, { maxBytes: 256 * 1024 }).catch((error) => { if (error.code === "NOT_FOUND") return null; throw error; }),
    };
  }

  async updates() {
    const installs = await this.installed();
    const { apps } = await this.catalog({ refresh: true });
    const out = [];
    for (const [appId, local] of Object.entries(installs)) {
      const app = apps.find((a) => a.id === appId);
      if (app?.latest?.version && compareVersions(app.latest.version, local.version) > 0) {
        out.push({ appId, name: app.name, installed: local.version, latest: app.latest.version, permissions: app.latest.permissions || [] });
      }
    }
    return { ok: true, updates: out };
  }

  /** Update a store app with only the chunks it lacks; stops with PERMISSIONS_ADDED when it would ask for more. */
  async update({ appId, acceptPermissions = [], report }) {
    const local = (await this.installed())[appId];
    if (!local) throw problem("NOT_FOUND", `"${appId}" was not installed from the AppMageOS store.`);
    const app = await this.entry(appId, { refresh: true });
    if (app.appKey.keyId !== local.keyId) throw problem("KEY_CHANGED", `The store now lists another key for "${appId}"; it was not updated.`);
    if (compareVersions(app.latest.version, local.version) <= 0) return { ok: true, verified: true, appId, updated: false, installed: local.version, latest: app.latest.version };
    if (!["app", "web"].includes(local.kind)) return this.install({ appId, acceptPermissions, report });
    const result = await (await this.packages()).update({ appId, reader: this.repoReader(), expectKey: local.keyId, storeEntry: app, version: app.latest.version, acceptPermissions, report });
    if (result.updated) {
      await this.changeInstalls(state => {
        const current = state.apps?.[appId];
        if (!current || current.keyId !== local.keyId || current.installedAt !== local.installedAt) return false;
        state.apps[appId] = { ...current, version: result.to, updatedAt: new Date().toISOString() };
      });
    }
    return { ...result, appId };
  }

  async uninstall({ appId }) {
    return this.changeInstalls(async state => {
      const installed = await this.installed(state);
      if (!Object.hasOwn(state.apps || {}, appId) && !Object.hasOwn(installed, appId)) throw problem("NOT_FOUND", "No current Store installation for this account.");
      // A failed withdrawal has already hidden the app. Its receipt may
      // resume that removal, but cannot authorize deleting a replacement.
      const resume = !Object.hasOwn(installed, appId);
      const local = resume ? state.apps[appId] : installed[appId];
      if (["app", "web"].includes(local.kind)) {
        const expectedStore = { resume, kind: local.kind, keyId: local.keyId, version: local.version };
        await (await this.creations()).uninstallApp({ appId, keepData: true, expectedStore });
      } else {
        await this.removeDesktopContent(appId, local);
      }
      delete state.apps?.[appId];
    });
  }

  // Both user removal and signed withdrawals must match the installed
  // publisher and generation before touching someone's desktop content.
  async removeDesktopContent(appId, { kind, keyId, version }) {
    const creations = await this.creations();
    if (!["theme", "widget", "applet", "experience"].includes(kind)) throw new Error("Unsupported Store content");
    const state = await creations.readState(kind, appId);
    if (!keyId || state?.trust !== "store" || state.publisher?.keyId !== keyId ||
        state.packageVersion !== version || state.id !== appId || state.kind !== kind ||
        (state.deployedAt && state.deployedAt > state.updatedAt)) {
      throw new Error("Store content has changed since installation.");
    }
    const extension = kind === "widget" || kind === "applet";
    if (extension) {
      const current = (await readInstalled(creations.home(), appId, creations.packages())).extension;
      if (current.id !== appId || current.kind !== kind) throw new Error("The installed extension has changed.");
    }
    let removed = await creations.uninstallInstalled({ kind, id: appId });
    if (removed && extension) {
      const file = path.join(extensionsRoot(creations.home()), appId);
      removed = await lstat(file).then(() => false, error => error.code === "ENOENT");
    } else if (removed && kind === "theme") {
      const themes = await this.appServer.getService("ThemeService");
      removed = !(await themes.listThemes()).some(theme => theme.id === appId && !theme.readOnly);
    }
    if (removed !== true) {
      throw Object.assign(new Error("Store content removal could not be confirmed."), { code: "NOT_VERIFIED" });
    }
  }

  async review({ appId, rating, text }) {
    const review = await this.portal().rpc("StoreRpc.submitReview", { appId, rating, ...(text ? { text } : {}) });
    this.catalogCache = null; // the app's rating changed: details read it again
    return { ok: true, verified: Boolean(review?.reviewId), review };
  }

  async deleteReview({ appId }) {
    const result = await this.portal().rpc("StoreRpc.deleteMyReview", { appId });
    this.catalogCache = null;
    return { ok: true, ...result };
  }

  async report({ kind, targetId, reason }) {
    const result = await this.portal().rpc("StoreRpc.report", { kind, targetId, reason });
    return { ok: true, verified: Boolean(result?.reportId), ...result };
  }

  // ── kill list ──
  /**
   * Apply the store's signed kill list (creations/StoreKillList.js). A "pulled" entry turns a
   * store app or web app off (its data kept) and removes a pulled widget, applet, theme or
   * experience; a "restored" entry turns back on an app the store itself turned off (one the
   * person turned off stays off). Each entry applies once. Absence never restores anything, and a
   * list that is unsigned, signed by another key, malformed or older than the last one applied
   * changes nothing (security review 2026-12-07).
   */
  async pollKillList() {
    const document = await this.portal().feed("kill-list.json");
    return this.changeInstalls(state => this.applyKillList(document, state));
  }

  async applyKillList(document, state) {
    const pinned = state.killListKey || null;
    let list;
    try {
      list = verifyKillList(document, { pinned, lastRevision: state.killListSignedRevision ?? null });
    } catch (error) {
      this.log.warn("Store kill list refused; nothing changed", { code: error.code, error: error.message });
      throw error;
    }
    if (!pinned) {
      state.killListKey = list.key;
      this.log.info("Store kill list key pinned", { keyId: list.key.keyId });
    }
    const installs = await this.installed(state);
    const applied = new Set(state.killApplied || []);
    const disabled = [], removed = [], restored = [];
    const packages = await this.packages();
    const matches = (entry, local) => !entry.version || entry.version === local.version;
    for (const entry of list.entries) {
      const local = installs[entry.appId];
      if (!local || !matches(entry, local)) continue;
      const mark = `${entry.state}:${entry.appId}@${entry.version || "*"}@${entry.at || ""}`;
      if (applied.has(mark)) continue;
      try {
        if (entry.state === "restored") {
          if (!local.disabled || local.disabledBy !== "store") { applied.add(mark); continue; }
          await packages.enable({ appId: entry.appId });
          restored.push({ appId: entry.appId });
        } else if (["app", "web"].includes(local.kind)) {
          const reason = `Pulled from the AppMageOS store${entry.reason ? `: ${entry.reason}` : ""}.`;
          await packages.disable({ appId: entry.appId, reason, by: "store" });
          disabled.push({ appId: entry.appId, version: entry.version || null, reason: entry.reason || "" });
        } else {
          await this.removeDesktopContent(entry.appId, local);
          delete state.apps[entry.appId];
          removed.push({ appId: entry.appId, kind: local.kind, reason: entry.reason || "" });
        }
        applied.add(mark);
      } catch (error) {
        this.log.warn("Could not apply a store kill list entry", { appId: entry.appId, state: entry.state, error: error.message });
      }
    }
    state.killApplied = [...applied].slice(-500);
    state.killListSignedRevision = list.revision;
    state.killListCheckedAt = new Date().toISOString();
    return { ok: true, verified: true, revision: list.revision, keyId: list.key.keyId, entries: list.entries.length, disabled, removed, restored };
  }

}
