// The person's AppMage Account on this computer, added from Settings › Online Accounts
// (and later from the installer) with OAuth 2.1 + PKCE against OSPortal (the portal's
// account sign-in contract):
//
//   1. startSignIn() opens the portal's /public/oauth/authorize in the AppMage Browser (a real,
//      visible browser window with the address bar and the person's own portal sign-in, as
//      RFC 8252 asks; no embedded login form). The redirect is an RFC 8252 loopback address
//      (http://127.0.0.1:<port>/oauth/callback) served here for that one sign-in only.
//   2. The person signs in or signs up there (Google included) and allows it. Leaving "join this
//      computer" ticked enrols the machine in the same token exchange: no joining key.
//   3. The refresh token goes to the person's keyring; the access token stays in memory. Neither
//      is ever logged, returned by an RPC or shown to the Assistant.
//
// accountSession() is the one AppMage Account session other parts use (the store, sync and the
// AI gateway provider): { current({loginId}?) -> {token, email, scope, loginId} | null }.
//
// Logins (account model 2026-12-07; appmage-account-sign-in.md, "One AppMage account per local login"): a
// local login links one AppMage identity (applyGrant refuses a different one until
// unlinked). On a joined computer, a login from the computer's
// own account is "this computer's account"; a login from any other AppMage Account is personal
// only (allowed, personal sync and the person's own store and AI, never computer
// access): its own store, sync and AI, billed to that account when the person picks it, and it never
// joins, enrols, releases or changes this computer. The login used by default (store, sync, AI) is
// the person's pick, else their login in the computer's account, else the latest one.
import http from "node:http";
import os from "node:os";
import { join as joinPath } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { keyringLogins, asLogins, loginIdOf } from "./appmage-account-logins.js";
import { recordLinkedLogin, forgetLinkedLogin } from "../helpers/linked-login.js";
import { qrSvg } from "../helpers/qr-code.js";
import { projectAccountDevices } from "../helpers/account-devices.js";
import { describeAccountState } from "../helpers/account-state.js";
import { portalLeaveReason } from "./OSSupernet.js";
import { readFile, unlink } from "node:fs/promises";
import { provisionedSignInPath } from "./provisioning/MachineProvisioning.js";
import { isNetworkError, isOutageStatus } from "../ai/providerFailure.js";
import { serverText } from "../desktop/serverText.js";
import { AiAllowanceNotifier } from "../ai/aiAllowance.js";
import { carriedSignInPath, readCarriedSignIn, writeSignBackInHint, removeCarriedSignIn } from "../helpers/account-carry-over.js";
import { signInPage, normalOrigin, ORIGIN_WINDOW_APP, LOGO_PATH, PAGE_CSP } from "../helpers/account-sign-in-page.js";
import { environmentMedia } from "../helpers/availability.js";
import { refuseOtherHosts } from "../../../../user-session-server/src/shared/own-host.js";

export const CLIENT_ID = "appmage-os";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const ITEM_TYPE = "appmage-account";
const CALLBACK_PATH = "/oauth/callback";
// After the callback the browser is sent here, so the used code doesn't stay in the address bar.
const DONE_PATH = "/oauth/done";
const DONE_PAGE_MS = 60_000;
// The page's logo (check-boot-branding.sh: the one deployed copy of the repo's logo.png).
const LOGO_FILE = "/usr/share/appmage/logo.png";
// Bringing the window the sign-in started from back to the front waits at most this long.
const BRING_BACK_MS = 1500;
const FLOW_TTL_MS = 10 * 60_000;
const REFRESH_EARLY_S = 60;
const AI_USAGE_TTL_MS = 60_000; // AppMage Cloud usage is read at most once a minute
const AI_USAGE_RETRY_MS = 10_000; // after the portal could not be reached: asked again soon
const DEVICES_TTL_MS = 15_000;
// The installer daemon's plans expire after 10 minutes (appmage-installerd): a hand-over whose
// install never started is lifted after that, so trying AppMageOS keeps working.
const HAND_OVER_UNUSED_MS = 11 * 60_000; // Quick Settings opens often: the portal is asked at most every 15 s
const b64url = (buf) => Buffer.from(buf).toString("base64url");
export const pkcePair = () => {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
};
// The OS user signing in (this session's user). A join records that the person may remote-login to
// this computer as this user (OSPortal account/remote-login.js). On a computer already joined it
// binds the sign-in grant to this login (machine + person + login), the only source the portal
// accepts for a member's linked login here. Not sent otherwise.
export const localUser = () => { try { return os.userInfo().username; } catch { return ""; } };
const joinUserParam = (join, user = localUser(), joined = false) => ((join || joined) && user ? { local_user: user } : {});
// Remote login ids and OS users as the portal accepts them (OSPortal account/remote-login.js).
export const REMOTE_LOGIN_ID_RE = /^(joined|account-admin|member:[A-Za-z0-9_.@-]{1,64})$/u;
const REMOTE_OS_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/iu;
const NOT_REMOTE_OS_USERS = ["root", "greeter", "appmage-agent"];
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
// The installed system's first join (carried sign-in with "join the computer you install"): when
// Root1 can't take the enrolment yet (the session agent starts with the session), it is tried
// again with these waits, then the person is told (never a silent "not joined").
const CARRIED_ATTACH_WAITS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
// The portal said so in this login's token response (machine.atInstall): never inferred from scope.
const joinsAtInstall = (attributes) => attributes?.joinAtInstall === "1";
const sameText = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export default class AppMageAccountService extends BaseService {
  constructor(appServer, config) {
    super(appServer, config);
    this.flow = null;          // the one sign-in in progress
    this.deviceFlow = null;    // the one "sign in on another device" in progress (RFC 8628)
    this.later = (fn, ms) => setTimeout(fn, ms); // tests run polls at once
    this.tokens = new Map();   // loginId -> { token, exp }, in memory only
    this.refreshing = new Map(); // loginId -> the refresh in flight
    this.lastResult = null;    // what the last sign-in did (machine joined or why not)
    this.fetchImpl = null;     // tests
    this.storeOverride = null; // tests
    this.openUrlOverride = null;
    this.localUserOverride = null; // tests: the OS user signing in
    this.handedOver = null;    // live session: the login handed to the installer (handOverForInstall)
    this.signBackInHint = undefined; // installed system: the live session's account to sign back in to (undefined: not read yet)
    this.carriedPath = null;   // tests: the carried sign-in file
    this.carriedJoin = null;   // installed system: the carried join ({ state: joining|joined|not-joined, reason }), never a secret
    this.mediaOverride = null; // tests: live | portable | installed
  }

  async initialize() {
    await super.initialize();
    // A sign-in this machine's provisioning left for this user (first boot): applied once, in the
    // background, so a slow keyring or portal never holds up the session.
    this.later(() => this.applyProvisionedSignIn().catch((err) => this.log.warn(`Provisioned sign-in not applied: ${err.code || "error"}`)), 0);
    // The sign-in the person carried from the live session, or the account to offer
    // "Sign back in as ..." for: same background start.
    this.later(() => this.applyCarriedSignIn().catch((err) => this.log.warn(`Carried sign-in not applied: ${err.code || "error"}`)), 0);
  }

  // ── carried from the live session (first-run spec §1) ──
  /**
   * Live session, for the installer only (InstallerService, same process; never an RPC): a
   * fresh refresh token of the active login (rotated with carry=1: it must be used within 24 h)
   * and its account, handed to the installer daemon to write into the new person's home. Null when
   * signed out, or when the portal can't be reached for that fresh token. From here on this session never refreshes that login again (a
   * refresh would rotate the handed token out, and the portal ends a grant whose rotated-out token
   * comes back, RFC 9700), so the copy stays good; the access token it holds keeps the Assistant
   * working until it expires. finishHandOver() ends or lifts the hold. Null when signed out.
   */
  async handOverForInstall() {
    const active = await this.activeLogin();
    if (!active?.secret) return null;
    const id = loginIdOf(active.attributes);
    this.handedOver = id; // first: no new refresh starts from now on
    await this.refreshing.get(id)?.catch(() => {}); // one already running finishes and saves its token
    const current = (await this.logins()).find((x) => loginIdOf(x.attributes) === id);
    if (!current?.secret) { this.handedOver = null; return null; }
    // A new plan: the hold starts again, unconfirmed until its install starts (confirmHandOver).
    const { handOverConfirmed: _unconfirmed, ...attributes } = current.attributes || {};
    const a = current.attributes || {};
    const base = a.portalUrl || await this.portalUrl();
    // The handed token is a fresh one with a short first-use window (carry=1, the portal's
    // carryUntil: 24 h). On an unencrypted install (portable USB, no TPM, opted out) it sits in
    // plain text in the new home until the first login rotates it; unused for 24 h it is dead
    // and the person signs in again (coordinator, 2026-12-17). Not reachable now: nothing is
    // handed, and the installed system offers "Sign back in as ..." instead.
    let body;
    try {
      body = await this.tokenRequest(base, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: current.secret, carry: "1" });
    } catch (error) {
      this.handedOver = null;
      if (error.code === "ACCOUNT_SIGN_IN_ENDED") await (await this.store()).remove(id).catch(() => false);
      this.log.warn(`AppMage Account not handed to the installer (${error.code || "unreachable"}); the installed system offers to sign back in`);
      this.changed();
      return null; // the installer then carries only the account's name (signedInAccount)
    }
    await (await this.store()).save({ ...current, secret: body.refresh_token, attributes: { ...attributes, handedOverAt: new Date().toISOString() } });
    if (body.access_token) this.tokens.set(id, { token: body.access_token, exp: Date.now() + Number(body.expires_in || 0) * 1000 });
    this.log.info(`AppMage Account handed to the installer (login ${id}, first use within 24 h); this session no longer refreshes it`);
    return { refreshToken: body.refresh_token, portalUrl: base,
      email: String(a.email || ""), name: String(a.name || ""), subscriptionId: String(a.subscriptionId || ""),
      // The person allowed "join the computer you install" when signing in here: the installed
      // system joins at its first start (applyCarriedSignIn), as a new computer of the account.
      ...(joinsAtInstall(a) ? { joinAtInstall: true } : {}) };
  }

  /** The install with the handed-over sign-in started: hold it until finishHandOver(). */
  async confirmHandOver() {
    const login = await this.handedOverLogin();
    if (!login) return false;
    await (await this.store()).save({ ...login, attributes: { ...login.attributes, handOverConfirmed: "1" } });
    return true;
  }

  /** Whether this login is held for the installer; a hold whose install never started ends by itself. */
  async heldForInstall(saved) {
    const id = loginIdOf(saved.attributes);
    const at = Date.parse(saved.attributes?.handedOverAt || "");
    if (this.handedOver !== id && !Number.isFinite(at)) return false;
    if (saved.attributes?.handOverConfirmed === "1" || !Number.isFinite(at) || Date.now() - at < HAND_OVER_UNUSED_MS) return true;
    await this.finishHandOver({ installed: false });
    if (saved.attributes) { delete saved.attributes.handedOverAt; delete saved.attributes.handOverConfirmed; } // the caller saves this object again
    return false;
  }

  /** Live session: the active login's account without any secret, for "Sign back in as ...". */
  async signedInAccount() {
    const active = await this.activeLogin().catch(() => null);
    if (!active) return null;
    const a = active.attributes || {};
    return { email: String(a.email || ""), name: String(a.name || ""), subscriptionId: String(a.subscriptionId || ""), portalUrl: a.portalUrl || await this.portalUrl().catch(() => ""),
      ...(joinsAtInstall(a) ? { joinAtInstall: true } : {}) };
  }

  /** The login handed to the installer, if any (in memory, or marked in the keyring). */
  async handedOverLogin() {
    const all = await this.logins().catch(() => []);
    return all.find((x) => (this.handedOver && loginIdOf(x.attributes) === this.handedOver) || x.attributes?.handedOverAt) || null;
  }

  /**
   * The install ended. installed: the sign-in now lives in the installed system, so this live
   * session signs out here: the keyring item and the access token go. It is not revoked at the
   * portal: that would end the installed system's copy too (the same grant). The live home is in
   * memory and gone at shutdown; nothing reaches the USB stick. Not installed: the hold is lifted
   * and this session refreshes normally again.
   */
  async finishHandOver({ installed }) {
    const login = await this.handedOverLogin();
    this.handedOver = null;
    if (!login) return { ok: true, handedOver: false };
    const id = loginIdOf(login.attributes);
    if (installed) {
      await (await this.store()).remove(id).catch(() => false);
      this.tokens.delete(id);
      this.lastResult = null;
      this.log.info(`AppMage Account moved to the installed system; signed out of this live session (login ${id})`);
    } else {
      const { handedOverAt: _drop, handOverConfirmed: _confirmed, ...rest } = login.attributes || {};
      await (await this.store()).save({ ...login, attributes: rest }).catch(() => {});
      this.log.info(`AppMage Account hand-over lifted (login ${id}); this session refreshes it again`);
    }
    this.changed();
    return { ok: true, handedOver: true, signedOut: Boolean(installed) };
  }

  /**
   * Installed system, first login: the carried file in this person's home (helpers/account-carry-over.js).
   * With a token: rotated at the portal at once (a fresh refresh token for this computer, which
   * also makes the handed copy unusable), saved in the keyring like any sign-in, file deleted.
   * A rejection (ended, other portal, unreadable) turns the file into the "Sign back in as ..."
   * hint; no network keeps it and tries again when the internet is back (spec §2 rule 6: a network
   * failure is not an account failure).
   */
  async applyCarriedSignIn({ path = this.carriedPath || carriedSignInPath() } = {}) {
    let carried;
    try { carried = await readCarriedSignIn(path); } catch (error) {
      await removeCarriedSignIn(path).catch(() => {});
      this.log.warn(`Carried AppMage sign-in removed: ${error.code}`);
      return { applied: false, reason: "unreadable" };
    }
    if (!carried) return { applied: false, reason: "none" };
    const offer = async (reason) => {
      this.signBackInHint = await writeSignBackInHint(path, carried).catch(() => null);
      if (!this.signBackInHint) await removeCarriedSignIn(path).catch(() => {});
      this.changed();
      await this.notifySignBackIn();
      this.log.info(`AppMage Account: sign-back-in offered (${reason})`);
      return { applied: false, reason, signBackIn: Boolean(this.signBackInHint) };
    };
    if (!carried.refreshToken) return offer("not-carried");
    const base = await this.portalUrl();
    if (carried.portalUrl !== base) return offer("other-portal");
    // The keyring must take it before the token is rotated: a rotated token that can't be saved is lost.
    try { await (await this.store()).list(); } catch (error) {
      this.log.info(`Carried AppMage sign-in waits for the keyring (${error.code || "KEYRING_UNAVAILABLE"})`);
      return { applied: false, reason: "keyring", retry: true };
    }
    // "Join the computer you install" (the installed system comes up joined, mesh
    // on, remote access as the consent said): this first refresh asks the portal to join this
    // computer as a new one of the account, named as it is here, remote login as this person.
    const here = await this.machine().catch(() => ({ enrolled: false }));
    const wantJoin = carried.joinAtInstall === true && !here.enrolled;
    if (wantJoin) this.setCarriedJoin({ state: "joining" });
    let body;
    try {
      body = await this.tokenRequest(base, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: carried.refreshToken,
        ...(wantJoin ? { join: "1", machine_name: os.hostname().slice(0, 64), ...joinUserParam(true, this.localUserOverride ?? localUser()) } : {}) });
    } catch (error) {
      if (error.code !== "ACCOUNT_SIGN_IN_ENDED" && (isNetworkError(error) || isOutageStatus(error.status) || !error.status)) {
        this.retryCarriedWhenOnline(path);
        this.log.info("Carried AppMage sign-in waits for the portal (no internet or portal unreachable)");
        return { applied: false, reason: "offline", retry: true };
      }
      return offer("ended");
    }

    try {
      // The sign-in first; the join is applied after it, through Root1's installation approval (settleCarriedJoin).
      await this.applyGrant(base, { ...body, account: body.account || carried.account, machine: undefined });
    } catch (error) {
      // Saved nowhere: end the fresh token at the portal rather than leave it unused.
      if (body?.refresh_token) this.revokeAt(base, body.refresh_token).catch(() => {});
      this.log.warn(`Carried AppMage sign-in could not be saved: ${error.code || "error"}`);
      if (wantJoin) {
        this.setCarriedJoin(null);
        if (body?.machine?.joined && body.machine.enrollment) await this.releaseJoin(body.machine.enrollment, base);
      }
      return offer("not-saved");
    }
    await removeCarriedSignIn(path).catch(() => {});
    this.signBackInHint = null;
    this.changed();
    this.log.info("AppMage Account: the sign-in carried from the live session was applied and rotated");
    if (!wantJoin) {
      // A join nobody asked for here is given back, never applied.
      if (body?.machine?.joined && body.machine.enrollment) await this.releaseJoin(body.machine.enrollment, base);
      return { applied: true };
    }
    const joined = await this.settleCarriedJoin(base, body);
    return { applied: true, joined };
  }

  /**
   * The carried join. The portal enrolled this computer on the first refresh;
   * it is applied here through Root1's dedicated first-join verb, which takes the installer's
   * one-time approval (spent on the first attempt). Only a request that never reached the session
   * agent (not started yet) is tried again. Not applied: the portal's enrolment is given back at
   * once (no ghost computer, seat or mesh key), and the person is told why, with the way to join
   * from Settings.
   */
  async settleCarriedJoin(base, body) {
    const offered = body?.machine;
    const enrollment = offered?.joined ? offered.enrollment : null;
    let reason = offered?.reason || (offered ? "not-joined" : "portal-did-not-join");
    if (enrollment) {
      reason = "attach-failed";
      if ((await this.machine().catch(() => ({ enrolled: false }))).enrolled) reason = "already-joined-here";
      else {
        const waits = [0, ...(this.carriedAttachWaits || CARRIED_ATTACH_WAITS_MS)];
        for (const wait of waits) {
          if (wait) await new Promise((resolve) => this.later(resolve, wait));
          try {
            await (await this.supernet()).attachWithEnrollment(enrollment, base, { account: body.account || null, viaInstall: true });
            this.setCarriedJoin({ state: "joined" });
            this.log.info(`AppMage Account: this computer joined the account at its first start (machine ${enrollment.machineId})`);
            return true;
          } catch (error) {
            this.log.warn(`Joining this computer at its first start failed: ${error.message}`);
            if (!error.agentUnreachable) break;
          }
        }
      }
      await this.releaseJoin(enrollment, base);
    }
    this.setCarriedJoin({ state: "not-joined", reason });
    this.log.warn(`AppMage Account: this computer did not join the account at its first start (${reason})`);
    await this.notifyNotJoined(reason);
    return false;
  }

  /** Give back an enrolment the portal made that is not applied here (OSSupernet.releaseUnappliedEnrollment). */
  async releaseJoin(enrollment, base) {
    try {
      return await (await this.supernet()).releaseUnappliedEnrollment(enrollment, base);
    } catch (error) {
      this.log.warn(`The unapplied join could not be given back: ${error.message}`);
      return { ok: false };
    }
  }

  setCarriedJoin(value) {
    this.carriedJoin = value ? { ...value, at: Date.now() } : null;
    this.changed();
  }

  /** Not joined after all: say so, and how to join (Settings, approved by an administrator). */
  async notifyNotJoined(reason) {
    try {
      const t = await serverText(this.appServer);
      const why = reason === "seat-limit"
        ? t("Your AppMage plan has no free computer seat. Remove a computer from your account or upgrade the plan, then join this computer in Settings › Online Accounts.")
        : t("You're signed in, but this computer could not join your AppMage Account, so the private network and remote access are off. Join it in Settings › Online Accounts.");
      await (await this.appServer.getService("OSNotificationService")).addNotification({
        id: "appmage-account-not-joined", appName: t("AppMage Account"), appId: "org.appmage.Settings", category: "account", persistent: true,
        title: t("This computer isn't joined to your AppMage Account"), text: why,
        actions: [{ id: "open-settings", label: t("Open Online Accounts"), rpc: "AccountSyncRpc.openSettings", params: {} }],
      });
    } catch (error) {
      this.log.debug?.(`Not-joined notification not shown: ${error.code || error.message}`);
    }
  }

  /** Offline at first login: try once more when the connectivity signal says the internet is back. */
  retryCarriedWhenOnline(path) {
    if (this._carriedRetry) return;
    const retry = () => {
      this._carriedRetry?.(); this._carriedRetry = null;
      this.applyCarriedSignIn({ path }).catch((err) => this.log.warn(`Carried sign-in not applied: ${err.code || "error"}`));
    };
    Promise.resolve(this.appServer.getService?.("PlatformCapabilityService")).then((platform) => {
      const stop = platform?.onConnectivity?.((state) => { if (state?.state === "available") retry(); });
      this._carriedRetry = typeof stop === "function" ? stop : () => {};
    }).catch(() => { this._carriedRetry = null; });
  }

  /** The account to offer "Sign back in as ..." for on this computer, or null. Never a secret. */
  async signBackInOffer() {
    if ((await this.logins().catch(() => [])).length) return null;
    if (this.signBackInHint === undefined) {
      const carried = await readCarriedSignIn(this.carriedPath || carriedSignInPath()).catch(() => null);
      this.signBackInHint = carried && !carried.refreshToken ? carried.account : null;
    }
    return this.signBackInHint ? { email: this.signBackInHint.email, name: this.signBackInHint.name } : null;
  }

  /** One click: the ordinary sign-in in the browser, for the account used in the live session. */
  async signBackIn() {
    const offer = await this.signBackInOffer();
    return this.startSignIn({ join: false, loginHint: offer?.email || null, origin: "first-login" });
  }

  async dismissSignBackIn() {
    await removeCarriedSignIn(this.carriedPath || carriedSignInPath()).catch(() => {});
    this.signBackInHint = null;
    this.changed();
    return { ok: true, verified: true };
  }

  async notifySignBackIn() {
    if (!this.signBackInHint) return;
    try {
      const who = this.signBackInHint.email || this.signBackInHint.name;
      const t = await serverText(this.appServer);
      await (await this.appServer.getService("OSNotificationService")).addNotification({
        id: "appmage-account-sign-back-in", appName: t("AppMage Account"), appId: "org.appmage.Settings", category: "account", persistent: true,
        title: t("Sign back in to your AppMage Account"),
        text: t("You were signed in as {account} while trying AppMageOS. Sign back in to use the Assistant, the store and sync here.", { account: who }),
        actions: [{ id: "sign-back-in", label: t("Sign back in as {account}", { account: who }), rpc: "AppMageAccountRpc.signBackIn" }, { id: "dismiss", label: t("Not now"), rpc: "AppMageAccountRpc.dismissSignBackIn" }],
      });
    } catch (error) {
      this.log.debug?.(`Sign-back-in notification not shown: ${error.code || error.message}`);
    }
  }

  /**
   * The account session a provisioning plan gave this OS user (MachineProvisioning wrote it, as
   * root, into the user's own 0600 file): applied as an ordinary sign-in, then the file is removed.
   * The machine was already joined by the provisioning itself, so nothing here joins it.
   */
  async applyProvisionedSignIn({ path = provisionedSignInPath() } = {}) {
    let pending;
    try { pending = JSON.parse(await readFile(path, "utf8")); } catch (err) {
      if (err.code === "ENOENT") return { applied: false, reason: "none" };
      await unlink(path).catch(() => {});
      return { applied: false, reason: "unreadable" };
    }
    const session = pending?.session;
    // The portal is the one this machine resolves (OSSupernet.getPortalUrl); the file only names
    // the one the session came from, and a session from any other portal is not applied.
    const base = await this.portalUrl();
    const from = String(pending?.portalUrl || "").replace(/\/+$/u, "");
    if (!session?.access_token || !session?.refresh_token || from !== base) {
      await unlink(path).catch(() => {});
      return { applied: false, reason: from && from !== base ? "other-portal" : "invalid" };
    }
    const { machine: _ignored, ...grant } = session;
    await this.applyGrant(base, grant);
    await unlink(path).catch(() => {});
    this.changed();
    this.log.info("AppMage Account: the provisioned sign-in was applied");
    return { applied: true };
  }

  async supernet() { return this.appServer.getService("OSSupernet"); }

  async portalUrl() {
    if (this.portalUrlOverride) return this.portalUrlOverride;
    return String(await (await this.supernet()).getPortalUrl()).replace(/\/+$/u, "");
  }

  /** The person's AppMage logins on this computer (keyring items, one per login). */
  async item() {
    if (this.storeOverride) return asLogins(this.storeOverride);
    return keyringLogins(await this.appServer.getService("KeyringService"), ITEM_TYPE);
  }

  /** The logins store, whichever shape item() gives (tests may give a one-item store). */
  async store() { return asLogins(await this.item()); }

  /** What the computer says about its own account: joined or not, and to which account. */
  async machine() {
    let st = {};
    try {
      const supernet = await this.supernet();
      // OSSupernet keeps its enrollment in memory (loaded at start, set by attach/detach).
      // getStatus() also asks the mesh and the machine agent, which this never needed: Leave the
      // account paid for it four times, the card's refresh twice more (2026-12-07).
      st = typeof supernet?.enrolled === "boolean" ? supernet : ((await supernet?.getStatus?.()) || {});
    } catch { st = {}; }
    return { enrolled: Boolean(st?.enrolled), subscriptionId: st?.subscriptionId ? String(st.subscriptionId) : null, machineId: st?.machineId || null,
      account: st?.enrolled && (st?.account?.name || st?.account?.email) ? { name: String(st.account.name || ""), email: String(st.account.email || "") } : null };
  }

  /**
   * How a login relates to this computer: "machine" (the computer's own account), "personal"
   * (another account: never touches the computer) or "unjoined" (the computer is in no account).
   */
  static relation(attributes, machine) {
    if (!machine.enrolled) return "unjoined";
    return machine.subscriptionId && String(attributes?.subscriptionId || "") === machine.subscriptionId ? "machine" : "personal";
  }

  fetch(url, init) { return (this.fetchImpl || fetch)(url, { ...init, signal: AbortSignal.timeout(20_000) }); }

  /**
   * Whether the portal says it does FEATURE (GET /public/portal/identity `features`). Asked before
   * "join the computer you install": a portal without it would join the live session itself.
   * Any failure is a no (5 s deadline).
   */
  async portalSupports(base, feature) {
    try {
      const response = await (this.fetchImpl || fetch)(`${base}/public/portal/identity`, { method: "GET", signal: AbortSignal.timeout(5_000) });
      const body = response.ok ? await response.json().catch(() => ({})) : {};
      return Array.isArray(body?.features) && body.features.includes(feature);
    } catch {
      return false;
    }
  }

  async openInBrowser(url) {
    if (this.openUrlOverride) return this.openUrlOverride(url);
    return (await this.appServer.getService("DesktopAppRegistryService")).openUrl(url, {});
  }

  changed() {
    this._aiUsage = null; // signed in or out: AppMage Cloud's models and usage are read again
    this._aiUsageGood = null;
    this._devices = null; // and the devices on the account
    this.appServer.io?.emit?.("appmage-account-changed", { at: Date.now() });
  }

  // ── sign-in ──
  /**
   * Open the AppMage Account sign-in in the browser. `join` asks to join this computer too (only
   * when it isn't joined already); the person can still untick it on the consent page.
   */
  async startSignIn({ join = true, joinApprovedUntil = null, loginHint = null, origin = null, joinAtInstall = false } = {}) {
    if (this.flow && this.flow.status === "waiting" && Date.now() < this.flow.expiresAt) {
      // Opened again from another place: the end page names the latest one.
      if (normalOrigin(origin)) this.flow.origin = normalOrigin(origin);
      await this.openInBrowser(this.flow.url);
      return { ok: true, started: true, reopened: true, next: "Finish signing in in the browser window that opened." };
    }
    const base = await this.portalUrl();
    const here = await this.machine();
    const enrolled = here.enrolled;
    const { verifier, challenge } = pkcePair();
    const state = b64url(randomBytes(24));
    // "Join the computer you install" (the installer, live session only): the consent page asks it,
    // and the installed system joins at its first start. The live session itself never joins.
    // A live session is never joined: an ordinary join is refused there whoever asks.
    const live = await this.isLiveMedia();
    const atInstall = Boolean(joinAtInstall) && live && !enrolled && !here.machineId && await this.portalSupports(base, "join-at-install");
    if (joinAtInstall && !atInstall) this.log.info("AppMage Account sign-in: join at install not asked (not a live session, or the portal does not offer it)");
    const flow = { status: "waiting", verifier, state, base, join: join && !enrolled && !live, joinAtInstall: atInstall, expiresAt: AppMageAccountService.flowExpiry(Date.now() + FLOW_TTL_MS, join && !enrolled, joinApprovedUntil), server: null, redirectUri: null, url: null,
      // Where it started (installer, settings, assistant, first-login): the end page says where to go back to.
      origin: normalOrigin(origin) };
    flow.server = await this.listen(flow);
    flow.redirectUri = `http://127.0.0.1:${flow.server.address().port}${CALLBACK_PATH}`;
    const scope = ["account", "store", "ai", "sync", ...(flow.join || atInstall ? ["machine:join"] : [])].join(" ");
    const params = new URLSearchParams({
      ...(atInstall ? { join_at_install: "1" } : {}),
      response_type: "code", client_id: CLIENT_ID, redirect_uri: flow.redirectUri, state, scope,
      code_challenge: challenge, code_challenge_method: "S256", machine_name: os.hostname().slice(0, 64),
      // A joined computer says so: the portal then never joins it to another account and tells the
      // person a login from another account is personal only here.
      ...(here.machineId ? { machine_id: here.machineId } : {}),
      // With a join: who signed in here, so they (and the account admin) may remote-login as this user;
      // on a joined computer: binds the grant to this login (see joinUserParam).
      ...joinUserParam(flow.join, this.localUserOverride ?? localUser(), Boolean(here.machineId)),
      // "Sign back in as ...": the account to prefill (OIDC login_hint); never a secret.
      ...(loginHint ? { login_hint: String(loginHint).slice(0, 200) } : {}),
    });
    flow.url = `${base}/public/oauth/authorize?${params}`;
    flow.timer = setTimeout(() => this.endFlow(flow, "expired"), Math.max(0, flow.expiresAt - Date.now()));
    flow.timer.unref?.();
    this.endFlow(this.flow, "replaced");
    this.flow = flow;
    // Readiness and Settings learn the sign-in is under way ("Connecting your AppMage Account…").
    this.changed();
    await this.openInBrowser(flow.url);
    this.log.info(`AppMage Account sign-in started (portal ${base}, join=${flow.join})`);
    return { ok: true, started: true, joinRequested: flow.join, ...(atInstall ? { joinAtInstall: true } : joinAtInstall ? { joinAtInstall: false, joinAtInstallUnavailable: true } : {}), next: "Sign in and allow AppMageOS in the browser window that opened. This page updates when you're done." };
  }

  endFlow(flow, status, { keepDonePage = false } = {}) {
    if (!flow || flow.status !== "waiting") return;
    flow.status = status;
    clearTimeout(flow.timer);
    if (keepDonePage) this.closeAfterDonePage(flow);
    else flow.server?.close();
    flow.verifier = null;
    if (status !== "replaced") this.changed();
  }

  listen(flow) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (refuseOtherHosts(req, res)) return;
        this.onCallback(flow, req, res).catch((error) => {
          this.log.warn(`AppMage Account callback failed: ${error.message}`);
          if (!res.headersSent) this.sendPage(res, 500, "failed", flow).catch(() => res.end());
        });
      });
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  }

  /** The sign-in's end page, in the session's language (helpers/account-sign-in-page.js). */
  async sendPage(res, status, kind, flow, { machine = null } = {}) {
    let t;
    try { t = await serverText(this.appServer); } catch { t = undefined; }
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
      "content-security-policy": PAGE_CSP, "x-content-type-options": "nosniff" })
      .end(signInPage(kind, { t, origin: flow?.origin || null, machine, closeTab: kind === "signed-in" }));
  }

  async sendLogo(res) {
    try {
      this._logo ??= await readFile(this.logoFile || LOGO_FILE);
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=600", "x-content-type-options": "nosniff" }).end(this._logo);
    } catch {
      res.writeHead(404, { "cache-control": "no-store" }).end();
    }
  }

  /**
   * After a sign-in, the window it started from comes back to the front (the installer or
   * Settings), so the person is back where they were; the browser tab stays behind it. Best
   * effort, at most BRING_BACK_MS: the end page still says where to go back to.
   */
  async bringBack(origin) {
    const app = ORIGIN_WINDOW_APP[origin];
    if (!app) return false;
    try {
      const windows = await this.appServer.getService("DesktopWindowService");
      if (!windows?.windowAction) return false;
      const deadline = new Promise((resolve) => { const timer = setTimeout(() => resolve({ ok: false, code: "TIMEOUT" }), BRING_BACK_MS); timer.unref?.(); });
      const result = await Promise.race([windows.windowAction({ app, action: "focus" }), deadline]);
      if (!result?.ok) this.log.debug?.(`AppMage Account: ${origin} not brought back (${result?.code || "not confirmed"})`);
      return Boolean(result?.ok);
    } catch (error) {
      this.log.debug?.(`AppMage Account: ${origin} not brought back (${error?.code || "error"})`);
      return false;
    }
  }

  async onCallback(flow, req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, kind, extra) => this.sendPage(res, status, kind, flow, extra);
    if (req.method === "GET" && url.pathname === LOGO_PATH) return this.sendLogo(res);
    if (req.method === "GET" && url.pathname === DONE_PATH && flow.done) return send(200, flow.done.kind, { machine: flow.done.machine });
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) return send(404, "not-found");
    if (flow.status !== "waiting") return send(410, ["expired", "replaced"].includes(flow.status) ? "expired" : "finished");
    if (!sameText(url.searchParams.get("state") || "", flow.state)) return send(400, "failed");
    // Every answer from here moves the browser to a plain address (RFC 9700 §4.2.4: the code
    // must not linger in the address bar, history or a Referer) and says what happened there.
    // The page never repeats anything from the address: what it says is fixed text.
    const finish = (kind, machine = null) => {
      flow.done = { kind, machine };
      res.writeHead(303, { location: DONE_PATH, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
    };
    if (url.searchParams.get("error")) {
      this.lastResult = { at: Date.now(), signedIn: false, reason: url.searchParams.get("error") };
      const denied = url.searchParams.get("error") === "access_denied";
      // The portal says why when it refused (for example a trial computer): kept for the place the
      // person started from to show (lastResult), not put on the page.
      const why = String(url.searchParams.get("error_description") || "").slice(0, 300);
      if (why) this.lastResult.message = why;
      this.endFlow(flow, denied ? "denied" : "failed", { keepDonePage: true });
      return finish(denied ? (why ? "refused" : "denied") : "failed");
    }
    const code = url.searchParams.get("code");
    if (!code) return send(400, "failed");
    flow.status = "exchanging";
    try {
      const result = await this.exchange(flow, code);
      flow.status = "done";
      this.changed(); // the installer or Settings shows the sign-in before it comes to the front
      // The window the person started from comes to the front first; the page loads behind it.
      await this.bringBack(flow.origin);
      finish("signed-in", result.machine.joined ? "joined" : result.machine.requested ? "not-joined" : null);
    } catch (error) {
      flow.status = "failed";
      this.lastResult = { at: Date.now(), signedIn: false, reason: error.code || "failed", message: error.message };
      // The full reason stays with lastResult for the installer or Settings; the page says it plainly.
      finish({ ACCOUNT_ONE_PER_LOGIN: "other-account", ACCOUNT_SIGN_IN_ENDED: "expired" }[error.code] || "failed");
    } finally {
      clearTimeout(flow.timer);
      flow.verifier = null;
      this.closeAfterDonePage(flow);
      this.changed();
    }
  }

  /** Keep the loopback server only long enough to show the result page, then close it. */
  /**
   * A sign-in that joins this computer ends when the administrator's approval does: joining is
   * applied here when the person finishes, through Root1, which needs that approval still open.
   */
  static flowExpiry(expiresAt, join, joinApprovedUntil) {
    return join && Number.isFinite(Number(joinApprovedUntil)) && joinApprovedUntil ? Math.min(expiresAt, Number(joinApprovedUntil)) : expiresAt;
  }

  closeAfterDonePage(flow) {
    flow.server?.unref?.();
    const timer = setTimeout(() => flow.server?.close(), DONE_PAGE_MS);
    timer.unref?.();
  }

  // ── RFC 8628: sign in on another device (a phone or another computer) ──
  /**
   * Starts a device sign-in: the portal gives a short code and an address (also as a QR); the person
   * approves on the same consent page there, and this computer polls until they answer. Used by
   * Settings' "Sign in on another device" and, later, by the installer.
   */
  async startDeviceSignIn({ join = true, joinApprovedUntil = null } = {}) {
    const live = this.deviceFlow;
    if (live && live.status === "waiting" && Date.now() < live.expiresAt) return this.deviceView(live, { reused: true });
    const base = await this.portalUrl();
    const here = await this.machine();
    const wantJoin = join && !here.enrolled && !(await this.isLiveMedia()); // a live session is never joined
    const scope = ["account", "store", "ai", "sync", ...(wantJoin ? ["machine:join"] : [])].join(" ");
    const response = await this.fetch(`${base}/public/oauth/device_authorization`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope, machine_name: os.hostname().slice(0, 64), ...(here.machineId ? { machine_id: here.machineId } : {}), ...joinUserParam(wantJoin, this.localUserOverride ?? localUser(), Boolean(here.machineId)) }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.device_code || !body.user_code) throw problem("ACCOUNT_SIGN_IN_FAILED", body.error_description || `The portal answered ${response.status}.`);
    this.endDeviceFlow(live, "replaced");
    const flow = {
      status: "waiting", base, join: wantJoin, deviceCode: body.device_code, userCode: String(body.user_code),
      verificationUri: String(body.verification_uri || `${base}/device`), verificationUriComplete: String(body.verification_uri_complete || ""),
      interval: Math.max(5, Number(body.interval) || 5), expiresAt: AppMageAccountService.flowExpiry(Date.now() + Math.min(Number(body.expires_in) || 600, 1800) * 1000, wantJoin, joinApprovedUntil), timer: null,
    };
    this.deviceFlow = flow;
    this.scheduleDevicePoll(flow);
    this.log.info(`AppMage Account device sign-in started (portal ${base}, join=${wantJoin})`);
    this.changed();
    return this.deviceView(flow);
  }

  /** What Settings shows (never the device code itself). */
  deviceView(flow, extra = {}) {
    return { ok: true, started: true, ...extra, ...this.deviceShown(flow), joinRequested: flow.join,
      next: `On your phone or another computer, open ${flow.verificationUri} and enter ${flow.userCode}. This computer finishes by itself.` };
  }

  deviceShown(flow) {
    flow.qr ||= qrSvg(flow.verificationUriComplete || flow.verificationUri, { label: `Sign-in code ${flow.userCode}` });
    return { userCode: flow.userCode, verificationUri: flow.verificationUri, verificationUriComplete: flow.verificationUriComplete,
      expiresAt: new Date(flow.expiresAt).toISOString(), qrSvg: flow.qr };
  }

  cancelDeviceSignIn() {
    const had = Boolean(this.deviceFlow && this.deviceFlow.status === "waiting");
    this.endDeviceFlow(this.deviceFlow, "cancelled");
    return { ok: true, cancelled: had };
  }

  endDeviceFlow(flow, status) {
    if (!flow || flow.status !== "waiting") return;
    flow.status = status;
    clearTimeout(flow.timer);
    flow.deviceCode = null;
    if (status !== "replaced") this.changed();
  }

  scheduleDevicePoll(flow) {
    if (flow.status !== "waiting") return;
    if (Date.now() >= flow.expiresAt) {
      this.lastResult = { at: Date.now(), signedIn: false, reason: "expired_token" };
      return this.endDeviceFlow(flow, "expired");
    }
    flow.timer = this.later(() => this.pollDevice(flow).catch((error) => {
      this.log.warn(`AppMage Account device sign-in poll failed: ${error.message}`);
      this.scheduleDevicePoll(flow);
    }), flow.interval * 1000);
    flow.timer?.unref?.();
  }

  async pollDevice(flow) {
    if (flow.status !== "waiting") return;
    const response = await this.fetch(`${flow.base}/public/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: DEVICE_GRANT, client_id: CLIENT_ID, device_code: flow.deviceCode }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (flow.status !== "waiting") return;
    if (response.ok && body.access_token) {
      flow.status = "exchanging";
      try {
        await this.applyGrant(flow.base, body);
        flow.status = "done";
      } catch (error) {
        flow.status = "failed";
        this.lastResult = { at: Date.now(), signedIn: false, reason: error.code || "failed", message: error.message };
      }
      flow.deviceCode = null;
      this.changed();
      return;
    }
    if (body.error === "authorization_pending") return this.scheduleDevicePoll(flow);
    if (body.error === "slow_down") { flow.interval += 5; return this.scheduleDevicePoll(flow); }
    this.lastResult = { at: Date.now(), signedIn: false, reason: body.error || `http-${response.status}`, message: body.error_description || null };
    this.endDeviceFlow(flow, body.error === "access_denied" ? "denied" : body.error === "expired_token" ? "expired" : "failed");
  }

  async tokenRequest(base, form) {
    const response = await this.fetch(`${base}/public/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw problem(body.error === "invalid_grant" ? "ACCOUNT_SIGN_IN_ENDED" : "ACCOUNT_SIGN_IN_FAILED", body.error_description || `The portal answered ${response.status}.`, { status: response.status });
    return body;
  }

  async exchange(flow, code) {
    const body = await this.tokenRequest(flow.base, {
      grant_type: "authorization_code", client_id: CLIENT_ID, code, code_verifier: flow.verifier, redirect_uri: flow.redirectUri,
    });
    if (flow.joinAtInstall || (await this.isLiveMedia())) {
      // A live session is never joined. A join the portal made anyway (it should not) is given
      // back at once, never applied; "join the computer you install" is kept only when the portal
      // said so (machine.atInstall).
      if (body.machine?.joined && body.machine.enrollment) {
        this.log.warn("AppMage Account: the portal joined the live session; releasing it");
        await (await this.supernet()).releaseUnappliedEnrollment?.(body.machine.enrollment, flow.base).catch(() => null);
      }
      const atInstall = Boolean(flow.joinAtInstall && body.machine?.atInstall === true && !body.machine?.joined);
      return this.applyGrant(flow.base, { ...body, machine: { joined: false, requested: Boolean(flow.joinAtInstall), ...(atInstall ? { atInstall: true } : {}) } });
    }
    return this.applyGrant(flow.base, body);
  }

  /** Whether this session runs from the install drive (the availability resolver's media). */
  async isLiveMedia() {
    return (this.mediaOverride ?? await environmentMedia().catch(() => null)) === "live";
  }


  /**
   * A token response from either flow: join when the portal enrolled us (and only then), keep the
   * login's refresh token. Signing in to a login that is already here replaces its sign-in.
   */
  async applyGrant(base, body) {
    // One AppMage account per local login. The same account signing in
    // again replaces its sign-in; a different one is refused until this login unlinks the first.
    const incoming = loginIdOf({ subscriptionId: body.account?.subscriptionId, email: body.account?.email });
    const linked = (await (await this.store()).list().catch(() => [])).filter((x) => loginIdOf(x.attributes) !== incoming);
    if (linked.length) {
      if (body.refresh_token) this.revokeAt(base, body.refresh_token).catch(() => {});
      const other = String(linked[0].attributes?.email || linked[0].attributes?.name || "another AppMage Account").slice(0, 120);
      this.log.warn("AppMage Account sign-in refused: this login already links another AppMage Account");
      throw problem("ACCOUNT_ONE_PER_LOGIN", `This login is already linked to ${other}. Unlink it first in Settings › Online Accounts to link a different AppMage Account.`);
    }
    const machine = { joined: false, requested: Boolean(body.machine?.requested), reason: body.machine?.reason || null, message: body.machine?.message || null,
      ...(body.machine?.atInstall === true && !body.machine?.joined ? { atInstall: true } : {}) };
    if (body.machine?.joined && body.machine.enrollment) {
      const here = await this.machine();
      if (here.enrolled) {
        // A computer belongs to one account: nothing a sign-in returns may move it.
        machine.reason = "already-joined-here";
        machine.message = "This computer is already joined to an account, so it was not joined again.";
        this.log.warn("AppMage Account sign-in returned a join for an already joined computer; not applied");
      } else {
        try {
          await (await this.supernet()).attachWithEnrollment(body.machine.enrollment, base, { account: body.account || null });
          machine.joined = true;
          machine.machineId = body.machine.enrollment.machineId;
        } catch (error) {
          machine.reason = "attach-failed";
          machine.message = `The portal added this computer, but joining here failed: ${error.message}`;
          this.log.warn(`AppMage Account join could not be applied: ${error.message}`);
        }
      }
    }
    // A computer joined before its account's name was kept learns it from its own account's sign-in,
    // so "joined to <account>" can name it after the person signs out.
    if (!machine.joined && body.account?.subscriptionId) {
      const here = await this.machine();
      if (here.enrolled && !here.account && String(body.account.subscriptionId) === here.subscriptionId) {
        await (await this.supernet()).rememberAccount?.(body.account);
      }
    }
    const loginId = loginIdOf({ subscriptionId: body.account?.subscriptionId, email: body.account?.email });
    const store = await this.store();
    const previous = (await store.list().catch(() => [])).find((x) => loginIdOf(x.attributes) === loginId);
    await this.save({ refresh: body.refresh_token, base, account: body.account, scope: body.scope, machine, keep: previous?.attributes });
    // Signing in again to the same login (e.g. to join) replaces its earlier sign-in: end that at the portal too.
    if (previous?.secret && previous.secret !== body.refresh_token) this.revokeAt(previous.attributes?.portalUrl || base, previous.secret).catch(() => {});
    this.tokens.set(loginId, { token: body.access_token, exp: Date.now() + Number(body.expires_in || 0) * 1000 });
    // For the machine heartbeat (MageLink access profiles): this login's AppMage identity, id only.
    if (body.account?.userId) {
      await recordLinkedLogin(body.account.userId, this.linkedLoginsDir ? { dir: this.linkedLoginsDir } : {})
        .catch((error) => this.log.debug?.(`Linked login not recorded: ${error.code || error.message}`));
    }
    this.lastResult = { at: Date.now(), signedIn: true, loginId, machine };
    this._aiUsage = null;
    // Signed in again: the "Sign back in as ..." offer from the live session is done.
    if (this.signBackInHint) { this.signBackInHint = null; await removeCarriedSignIn(this.carriedPath || carriedSignInPath()).catch(() => {}); }
    this.log.info(`AppMage Account signed in (login ${loginId}, scope=${body.scope}, joined=${machine.joined})`);
    return { machine, loginId };
  }

  async save({ refresh, base, account = {}, scope, machine, keep = {} }) {
    await (await this.store()).save({
      label: "AppMage Account",
      secret: refresh,
      attributes: { type: ITEM_TYPE, email: String(account.email || "").slice(0, 200), name: String(account.name || "").slice(0, 120),
        subscriptionId: String(account.subscriptionId || ""), portalUrl: base, scope: String(scope || ""), machine: JSON.stringify(machine || {}),
        signedInAt: new Date().toISOString(), ...(keep?.preferred ? { preferred: keep.preferred } : {}),
        // "Join the computer you install": the portal's own word (machine.atInstall), kept with the login.
        ...(machine?.atInstall ? { joinAtInstall: "1" } : {}) },
    });
  }

  // ── which login ──
  async logins() {
    return (await (await this.store()).list()) || [];
  }

  /**
   * The login used when none is named (store, sync, AI): the one the person picked, else their
   * login in this computer's account, else the latest one. Null when signed out.
   */
  async activeLogin({ loginId = null } = {}) {
    const all = await this.logins();
    if (loginId) return all.find((x) => loginIdOf(x.attributes) === loginId) || null;
    if (!all.length) return null;
    const picked = all.find((x) => x.attributes?.preferred === "1");
    if (picked) return picked;
    const here = await this.machine();
    const own = all.find((x) => AppMageAccountService.relation(x.attributes, here) === "machine");
    if (own) return own;
    return [...all].sort((a, b) => String(b.attributes?.signedInAt || "").localeCompare(String(a.attributes?.signedInAt || "")))[0];
  }

  /** Use this login for store, sync and AI on this computer (billed to its account). Null: back to the default. */
  async useLogin({ loginId = null } = {}) {
    const store = await this.store();
    const all = await store.list();
    if (loginId && !all.some((x) => loginIdOf(x.attributes) === loginId)) throw problem("ACCOUNT_LOGIN_UNKNOWN", "That AppMage login isn't on this computer.");
    for (const x of all) {
      const want = loginId && loginIdOf(x.attributes) === loginId ? "1" : "";
      if ((x.attributes?.preferred || "") === want) continue;
      const { preferred: _drop, ...rest } = x.attributes || {};
      await store.save({ ...x, attributes: want ? { ...rest, preferred: want } : rest });
    }
    this.changed();
    return { ok: true, verified: true, loginId: loginId || null };
  }

  // ── the session other parts use ──
  /** A current access token for a login (the active one by default), refreshed and rotated when it is about to expire. */
  async accessToken({ loginId = null } = {}) {
    const saved = await this.activeLogin({ loginId });
    if (!saved?.secret) return null;
    const id = loginIdOf(saved.attributes);
    const held = this.tokens.get(id);
    if (held && held.exp - REFRESH_EARLY_S * 1000 > Date.now()) return held.token;
    // Handed to the installer (handOverForInstall): never refreshed here again, so its copy stays good.
    if (await this.heldForInstall(saved)) return held && held.exp > Date.now() ? held.token : null;
    if (!this.refreshing.has(id)) {
      this.refreshing.set(id, (async () => {
        const base = saved.attributes?.portalUrl || await this.portalUrl();
        try {
          const body = await this.tokenRequest(base, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: saved.secret });
          await (await this.store()).save({ ...saved, secret: body.refresh_token });
          this.tokens.set(id, { token: body.access_token, exp: Date.now() + Number(body.expires_in || 0) * 1000 });
          return body.access_token;
        } catch (error) {
          // An ended sign-in (revoked in the portal, or a replayed token) removes the saved one.
          if (error.code === "ACCOUNT_SIGN_IN_ENDED") {
            await (await this.store()).remove(id).catch(() => {});
            this.tokens.delete(id);
            this.changed();
          }
          throw error;
        } finally {
          this.refreshing.delete(id);
        }
      })());
    }
    return this.refreshing.get(id);
  }

  /** A new access token now (the gateway said the current one is no longer good). */
  async refreshAccessToken({ loginId = null } = {}) {
    const saved = await this.activeLogin({ loginId });
    if (saved) this.tokens.delete(loginIdOf(saved.attributes));
    return this.accessToken({ loginId });
  }

  /**
   * AppMage Cloud: the plan, the AI models it allows here and the pool's usage, from the
   * portal's AI gateway, for the active login (the one AI is billed to). Cached for a minute (the
   * backend list asks often); null when signed out or the sign-in has no `ai` scope.
   * `usage`: this period's AI usage per person (SubscriptionRpc.getAiUsage, `account` scope): the
   * person's own, and everyone's when they are the account admin; null when the portal can't say.
   */
  async aiUsage({ fresh = false } = {}) {
    return (await this.aiUsageStatus({ fresh })).value;
  }

  /**
   * AiUsage() with whether the answer is real. `{ value, signedIn, reachable }`:
   * signedIn = an active login with the `ai` scope; reachable = false when the portal could not be
   * reached (no answer, a timeout, a 5xx or an HTML page). Then `value` is the last good snapshot
   * (or null) and the failure is kept for 10 s only, never as a minute-long "no AppMage Cloud".
   * One read at a time: callers during a read share it (a stalling network never piles up).
   */
  async aiUsageStatus({ fresh = false } = {}) {
    const cached = this._aiUsage;
    if (!fresh && cached?.status && Date.now() - cached.at < (cached.status.reachable ? AI_USAGE_TTL_MS : AI_USAGE_RETRY_MS)) return cached.status;
    if (this._aiUsageRead) return this._aiUsageRead;
    this._aiUsageRead = this._readAiUsage().finally(() => { this._aiUsageRead = null; });
    return this._aiUsageRead;
  }

  async _readAiUsage() {
    const saved = await this.activeLogin().catch(() => null);
    const scopes = String(saved?.attributes?.scope || "").split(/\s+/u);
    const signedIn = Boolean(saved?.secret && scopes.includes("ai"));
    let value = null;
    let failure = null;
    if (signedIn) {
      const token = await this.accessToken().catch((error) => { failure = error; return null; });
      if (token) {
        const [response, perPerson] = await Promise.all([
          this.fetch(`${saved.attributes?.portalUrl || await this.portalUrl()}/public/ai/v1/usage`, { headers: { authorization: `Bearer ${token}` } }).catch((error) => { failure = error; return null; }),
          this.portalRpc("SubscriptionRpc.getAiUsage", {}, { loginId: loginIdOf(saved.attributes) }).catch((error) => { this.log.debug("AI usage per person unavailable", { code: error.code }); return null; }),
        ]);
        if (response && !response.ok && isOutageStatus(response.status)) failure = { status: response.status };
        // A 200 that is not JSON is a proxy's or captive portal's page: not an answer.
        const body = response?.ok && !failure ? await response.json().catch(() => { failure = { status: response.status, html: true }; return null; }) : null;
        if (body?.ok) {
          // The login AI is billed to, so pickers can say whose AppMage Cloud it is.
          const relation = AppMageAccountService.relation(saved.attributes, await this.machine().catch(() => ({ enrolled: false })));
          value = { plan: body.plan || null, models: Array.isArray(body.models) ? body.models : [], pool: AppMageAccountService.poolWithShare(body.pool), voice: body.voice || null, balance: body.balance ?? null, currency: body.currency || null,
            account: { email: saved.attributes?.email || "", relation }, usage: AppMageAccountService.personUsage(perPerson),
            // The plan's rolling windows (5 hours, a week): used, max and when each resets (aiAllowance.js).
            limits: Array.isArray(body.limits) ? body.limits : [] };
        }
      }
    }
    const unreachable = signedIn && !value && failure && (isNetworkError(failure) || isOutageStatus(failure.status) || failure.html);
    let status;
    if (unreachable) {
      this.log.warn("AppMage Cloud usage: the portal could not be reached", { status: failure.status || null, code: failure.code || failure.cause?.code || null });
      status = { value: this._aiUsageGood?.value || null, signedIn: true, reachable: false };
    } else {
      status = { value, signedIn, reachable: true };
      this._aiUsageGood = value ? { at: Date.now(), value } : null;
      // About 80% of a window used: told once per window period (never holds up the read).
      if (value) this.allowanceNotifier().check(value).catch(() => {});
    }
    this._aiUsage = { at: Date.now(), status };
    return status;
  }

  /**
   * The pool with how much of it is used as a percentage, so "am I close to my AI limit?"
   * is answered with a number, not "very little" (2026-12-07 run 160108, g.amacct.usage3).
   */
  static poolWithShare(pool) {
    if (!pool || typeof pool !== "object") return pool || null;
    const used = Number(pool.used); const free = Number(pool.free);
    if (!Number.isFinite(used) || !Number.isFinite(free) || free <= 0) return pool;
    return { ...pool, percentUsed: Math.round((used / free) * 1000) / 10, left: Math.max(0, free - used) };
  }

  /**
   * The portal's usage-per-person answer, reduced to what Settings and the Assistant show: `me`
   * (the person's own), `people` (everyone, for the admin only), `mostUsed` (admin only).
   */
  static personUsage(report) {
    if (!report?.ok || !Array.isArray(report.people)) return null;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const person = (p) => ({
      name: String(p?.name || p?.email || ""), me: Boolean(p?.me),
      units: num(p?.ai?.units), share: num(p?.ai?.share), ofPool: p?.ai?.ofPool == null ? null : num(p.ai.ofPool),
      models: (Array.isArray(p?.ai?.models) ? p.ai.models : []).map((m) => ({ model: String(m?.model || ""), units: num(m?.units) })),
      listeningMinutes: num(p?.voice?.listeningMinutes), speechCharacters: num(p?.voice?.speechCharacters),
    });
    const people = report.people.map(person);
    const admin = report.scope === "account";
    return {
      scope: admin ? "account" : "me",
      since: report.period?.start || null,
      me: people.find((p) => p.me) || null,
      ...(admin ? { people, mostUsed: report.mostUsed ? { name: String(report.mostUsed.name || ""), units: num(report.mostUsed.units) } : null } : {}),
    };
  }

  accountSession() {
    return (this._session ||= {
      current: async ({ loginId = null } = {}) => {
        const saved = await this.activeLogin({ loginId });
        if (!saved?.secret) return null;
        const id = loginIdOf(saved.attributes);
        const token = await this.accessToken({ loginId: id }).catch(() => null);
        return token ? { token, email: saved.attributes?.email || "", scope: saved.attributes?.scope || "", loginId: id } : null;
      },
    });
  }

  // ── what Settings and the Assistant see (never a token) ──
  /** One login as Settings shows it: who, which account, and what it may do on this computer. */
  describeLogin(item, here, activeId) {
    const a = item.attributes || {};
    const loginId = loginIdOf(a);
    const relation = AppMageAccountService.relation(a, here);
    let lastSignIn = {};
    try { lastSignIn = JSON.parse(a.machine || "{}"); } catch { /* old item */ }
    return {
      loginId, email: a.email || "", name: a.name || "", scope: a.scope || "", signedInAt: a.signedInAt || null, lastSignIn,
      ...(joinsAtInstall(a) ? { joinAtInstall: true } : {}),
      relation, active: loginId === activeId, picked: a.preferred === "1",
      // What this login may do to the computer: only the computer's own account (or any login
      // while the computer is in no account) may join it; only its own account may release it.
      canJoin: relation === "unjoined", canRelease: relation === "machine",
      note: relation === "machine" ? "This computer's account."
        : relation === "personal" ? "Personal only: your store, sync and AI with this login, billed to its account. It never joins or changes this computer."
          : "This computer isn't in an account yet.",
    };
  }

  /**
   * Whether this computer is joined, to which account, and whether the person is signed in, without
   * asking the portal (fast: Settings' AppMage Account page, Quick Settings and the Assistant).
   */
  async accountState() {
    const here = await this.machine();
    const listed = await this.logins().catch(() => []);
    const machineAccountSignedIn = listed.some((x) => AppMageAccountService.relation(x.attributes, here) === "machine");
    const supernet = await this.supernet().catch(() => null);
    const portalLeavePending = !here.enrolled && Boolean(await supernet?._hasPendingPortalLeave?.().catch(() => false));
    return { ok: true, ...describeAccountState({ joined: here.enrolled, signedIn: listed.length > 0, machineAccountSignedIn, account: here.account }),
      machineId: here.machineId, portalUrl: await this.portalUrl().catch(() => null),
      // The portal address can change only while the computer is in no account.
      portalLocked: here.enrolled, portalLeavePending,
      // The installed system's first join (carried from the live session): joining, joined or why not.
      ...(this.carriedJoin ? { carriedJoin: { state: this.carriedJoin.state, ...(this.carriedJoin.reason ? { reason: this.carriedJoin.reason } : {}) } } : {}),
      next: here.enrolled ? "To leave, an administrator approves Leave the account in Settings › AppMage Account (signed in or not)." : null };
  }

  /**
   * Is a sign-in under way (the browser page or the device code is open, or its answer is being
   * exchanged)? Sync and local: AssistantReadiness reads it on every appmage-account-changed.
   */
  signInPending(now = Date.now()) {
    const open = (flow) => Boolean(flow && ["waiting", "exchanging"].includes(flow.status) && now < flow.expiresAt);
    return open(this.flow) || open(this.deviceFlow);
  }

  async status() {
    const listed = await this.logins().catch((error) => ({ error }));
    const here = await this.machine();
    const pending = this.flow && ["waiting", "exchanging"].includes(this.flow.status) && Date.now() < this.flow.expiresAt;
    const out = { ok: true, portalUrl: await this.portalUrl().catch(() => null), pending: Boolean(pending), joined: here.enrolled, machineId: here.machineId, machineAccount: here.account, logins: [],
      ...(this.carriedJoin ? { carriedJoin: { state: this.carriedJoin.state, ...(this.carriedJoin.reason ? { reason: this.carriedJoin.reason } : {}) } } : {}) };
    // One wording of "joined to <account>; you're signed in/out" for Settings, Quick Settings and the Assistant.
    const withState = (o) => ({ ...o, accountState: describeAccountState({ joined: o.joined, signedIn: o.signedIn, machineAccountSignedIn: o.machineAccountSignedIn, account: here.account }) });
    const device = this.deviceFlow;
    if (device && device.status === "waiting" && Date.now() < device.expiresAt) {
      out.pending = true;
      out.device = this.deviceShown(device);
    }
    if (listed?.error) return withState({ ...out, signedIn: false, keyring: listed.error.code || "KEYRING_UNAVAILABLE", next: listed.error.message });
    if (!listed.length) return withState({ ...out, signedIn: false, last: this.lastResult, signBackIn: await this.signBackInOffer().catch(() => null), next: here.enrolled
      ? "This computer stays joined while you're signed out. Sign in again to use the store, sync and AI, or leave the account (Settings › Online Accounts › Leave the account, approved by an administrator of this computer)."
      : "Add your AppMage Account in Settings › Online Accounts." });
    const active = await this.activeLogin();
    const activeId = active ? loginIdOf(active.attributes) : null;
    out.logins = listed.map((x) => this.describeLogin(x, here, activeId));
    out.machineAccountSignedIn = out.logins.some((l) => l.relation === "machine");
    // The active login's details at the top level (what callers read before there were several).
    const top = out.logins.find((l) => l.active) || out.logins[0];
    Object.assign(out, { signedIn: true, loginId: top.loginId, email: top.email, name: top.name, scope: top.scope, signedInAt: top.signedInAt, lastSignIn: top.lastSignIn, relation: top.relation,
      ...(top.joinAtInstall ? { joinAtInstall: true } : {}) });
    // Remote access: who may remote-login to this computer and why (for its owner or the admin).
    // The three portal questions are independent: asked together, not one after another
    // (each may take up to the 20 s fetch timeout; one access-token refresh is shared).
    const [remote, ai, plan] = await Promise.all([
      here.enrolled && out.machineAccountSignedIn ? this.remoteLogins().catch((error) => ({ error })) : null,
      this.aiUsage().catch(() => null),
      this.portalRpc("SubscriptionRpc.getPlan", {}).then((value) => ({ value }), (error) => ({ error })),
    ]);
    // Remote access: who may remote-login to this computer and why (for its owner or the admin).
    if (remote) {
      out.remoteAccess = remote.error ? { available: false, reason: remote.error.message } : { available: true, logins: remote.remoteLogins || [] };
      // A pending entry (no OS user yet) can be given one here: offer this computer's own users.
      if (out.remoteAccess.logins?.some((e) => e?.pending && e?.canPickUser)) out.remoteAccess.osUsers = await this.localOsUsers();
    }
    if (ai) out.ai = ai; // AppMage Cloud: plan models and pool usage (never a token)
    if (plan.error) {
      if (plan.error.code === "ACCOUNT_SIGN_IN_ENDED") return withState({ ...out, signedIn: out.logins.length > 1, ended: true, next: "Your AppMage Account sign-in ended. Add the account again." });
      out.portalError = plan.error.message;
    } else {
      const p = plan.value;
      out.plan = p ? { name: p.name || p.plan?.name || null, machines: p.machines || p.limits?.machines || null } : null;
    }
    return withState(out);
  }

  async portalRpc(method, params, { loginId = null } = {}) {
    const token = await this.accessToken({ loginId });
    if (!token) throw problem("ACCOUNT_SIGN_IN_REQUIRED", "Add your AppMage Account first.");
    const response = await this.fetch(`${await this.portalUrl()}/rpc`, {
      method: "POST", headers: { "content-type": "application/json", "x-session-token": token },
      body: JSON.stringify({ id: `a${Date.now().toString(36)}`, method, params }),
    });
    const body = await response.json().catch(() => null);
    if (body?.error) throw problem(response.status === 401 ? "ACCOUNT_SIGN_IN_ENDED" : "ACCOUNT_PORTAL_REFUSED", String(body.error.message || body.error));
    return body?.result;
  }

  async revokeAt(base, token) {
    const response = await this.fetch(`${base}/public/oauth/revoke`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, client_id: CLIENT_ID }).toString(),
    });
    return response.ok;
  }

  /** The login to act on, and how it relates to this computer. */
  async target(loginId) {
    const saved = await this.activeLogin({ loginId });
    if (!saved) throw problem("ACCOUNT_SIGN_IN_REQUIRED", loginId ? "That AppMage login isn't on this computer." : "Add your AppMage Account first.");
    const here = await this.machine();
    return { saved, here, id: loginIdOf(saved.attributes), relation: AppMageAccountService.relation(saved.attributes, here) };
  }

  /**
   * Sign one login out of this computer (revoked at the portal). The computer stays joined unless
   * removeMachine, which only the computer's own account may ask for.
   */
  async signOut({ loginId = null, removeMachine = false } = {}) {
    const { saved, id, relation } = await this.target(loginId).catch((error) => {
      // Only this means that nothing is saved; a locked keyring doesn't, the sign-in is still there.
      if (error.code === "ACCOUNT_SIGN_IN_REQUIRED") return { saved: null };
      throw error;
    });
    if (removeMachine && saved && relation !== "machine") {
      throw problem("ACCOUNT_NOT_THIS_COMPUTERS", "This login is from another AppMage Account. It can't make this computer leave its account.");
    }
    let revoked = false;
    if (saved?.secret) {
      try {
        revoked = await this.revokeAt(saved.attributes?.portalUrl || await this.portalUrl(), saved.secret);
      } catch (error) {
        this.log.warn(`AppMage Account revoke failed (removed here anyway): ${error.message}`);
      }
    }
    const removed = saved ? await (await this.store()).remove(id).catch(() => false) : false;
    if (saved) this.tokens.delete(id);
    // One AppMage account per local login: signing it out unlinks this login for the heartbeat.
    if (saved) await forgetLinkedLogin(this.linkedLoginsDir ? { dir: this.linkedLoginsDir } : {}).catch(() => {});
    let machineRemoved = false;
    if (removeMachine && saved) {
      const supernet = await this.supernet();
      if ((await supernet.getStatus().catch(() => ({}))).enrolled) {
        await supernet.detach();
        machineRemoved = true;
      }
    }
    this.lastResult = null;
    const here = await this.machine();
    this.log.info(`AppMage Account signed out (login ${id || "none"}, revoked=${revoked}, machineRemoved=${machineRemoved}, computer still joined=${here.enrolled})`);
    this.changed();
    const kept = Boolean(saved) && !removed; // the keyring refused: the sign-in is still saved here
    return { ok: !kept, verified: !kept, ...(kept ? { code: "KEYRING_FAILED", error: "The sign-in is still saved on this computer: your keyring did not delete it. Unlock it in Wallet, then sign out again." } : {}),
      signedIn: (await this.logins().catch(() => [])).length > 0, removed, revoked, machineRemoved, joined: here.enrolled,
      ...(removeMachine ? { next: "This computer left the account here; use Leave the account to also free its seat in the portal." } : {}) };
  }

  /**
   * This computer leaves its account: the portal frees its seat and
   * forgets it, then it leaves here. Joining is the computer's, not the person's: leaving needs an
   * administrator of this computer (checked by the RPC and Root1), never a sign-in. The portal is
   * told by the computer itself (its agent token), else with a login from this computer's own
   * account; a login from another account never may. When the portal can't be told now, it leaves
   * here anyway and tells the portal later, and the result says so. Every step is logged.
   */
  async releaseMachine({ loginId = null } = {}) {
    const here = await this.machine();
    if (!here.enrolled || !here.machineId) throw problem("ACCOUNT_NOT_JOINED", "This computer isn't joined to an account.");
    const all = await this.logins().catch((error) => { this.log.warn(`Leaving the account: the logins could not be read (${error.message})`); return []; });
    let login = null;
    if (loginId) {
      login = all.find((x) => loginIdOf(x.attributes) === loginId) || null;
      if (!login) throw problem("ACCOUNT_LOGIN_UNKNOWN", "That AppMage login isn't on this computer.");
      if (AppMageAccountService.relation(login.attributes, here) !== "machine") {
        throw problem("ACCOUNT_NOT_THIS_COMPUTERS", "This login is from another AppMage Account. Only this computer's own account can release it.");
      }
    } else {
      login = all.find((x) => AppMageAccountService.relation(x.attributes, here) === "machine") || null;
    }
    this.log.info(`Leaving the account: machine ${here.machineId}, ${login ? "signed in with this computer's account" : "nobody signed in to this computer's account"}`);
    // Each step is announced (Settings shows it while the person waits) and timed in the log.
    const started = Date.now();
    const timings = {};
    const step = async (name, work) => {
      this.progress("release", name);
      const t0 = Date.now();
      try { return await work(); } finally { timings[name] = Date.now() - t0; }
    };
    const supernet = await this.supernet();
    const portal = await step("portal", async () => {
      const self = await supernet.leavePortal();
      if (self.ok) return { ok: true, via: "machine", alreadyReleased: self.alreadyReleased };
      this.log.warn(`Leaving the account: the portal did not take this computer's own leave (${portalLeaveReason(self)})`);
      if (login && self.reason !== "unreachable") {
        try {
          await this.portalRpc("MachineRpc.release", { machineId: here.machineId }, { loginId: loginIdOf(login.attributes) });
          return { ok: true, via: "account" };
        } catch (error) {
          this.log.warn(`Leaving the account: the portal refused the release with the sign-in too (${error.code || "error"}: ${error.message})`);
          return { ...self, ok: false, accountError: error.message };
        }
      }
      return self;
    });
    // Unreachable (or an older portal): leave here and keep what is needed to tell the portal later.
    const later = !portal.ok && ["unreachable", "unsupported"].includes(portal.reason);
    const local = await step("leave-here", () => supernet.detach(later ? { pendingPortalLeave: { portalUrl: portal.portalUrl || null, reason: portal.reason } } : {}));
    const problems = Array.isArray(local?.problems) ? local.problems : [];
    this.progress("release", "done");
    this.changed();
    const ms = Date.now() - started;
    if (portal.ok) {
      this.log.info(`This computer left its account (machine ${here.machineId}, portal told by the ${portal.via}) in ${ms} ms ${JSON.stringify(timings)}${problems.length ? `; problems here: ${problems.join("; ")}` : ""}`);
      return { ok: true, verified: true, released: true, portalNotified: true, problems,
        next: problems.length
          ? `This computer left the account and its seat is free, but here ${problems.join("; ")}.`
          : "This computer left the account and its seat is free. Another account can now join it." };
    }
    const why = portalLeaveReason(portal);
    this.log.warn(`This computer left its account here only (machine ${here.machineId}): ${why}; ${later ? "the portal is told later" : "remove it in the portal"} (${ms} ms ${JSON.stringify(timings)})`);
    return { ok: true, verified: true, released: true, portalNotified: false, portalPending: later, reason: portal.reason, problems,
      next: later
        ? `This computer left the account here, but ${why}. Its seat stays counted in the portal until this computer can tell it, which it does by itself.`
        : `This computer left the account here, but ${why}. Its seat stays counted in the portal: remove this computer on the portal's Machines page.` };
  }

  /** One step of a long account action, for the Settings card that is waiting on it. */
  progress(action, step) {
    this.appServer.io?.emit?.("appmage-account-progress", { action, step, at: Date.now() });
  }

  // ── remote access ──
  /** The login from this computer's own account (the only one that may see or change its remote logins). */
  async machineLogin() {
    const here = await this.machine();
    if (!here.enrolled || !here.machineId) throw problem("ACCOUNT_NOT_JOINED", "This computer isn't joined to an account.");
    const login = (await this.logins()).find((x) => AppMageAccountService.relation(x.attributes, here) === "machine");
    if (!login) throw problem("ACCOUNT_SIGN_IN_REQUIRED", "Sign in with a login from this computer's account first.");
    return { here, loginId: loginIdOf(login.attributes) };
  }

  /**
   * Who may remote-login to this computer, as which OS user and why ("joined by you", "account
   * admin"), each on or off. Recorded by the portal when the person's sign-in joined the computer;
   * only the computer's owner or the account admin sees them.
   */
  async remoteLogins() {
    const { here, loginId } = await this.machineLogin();
    const out = await this.portalRpc("MachineRpc.remoteLogins", { machineId: here.machineId }, { loginId });
    return { ok: true, machineId: here.machineId, remoteLogins: Array.isArray(out?.remoteLogins) ? out.remoteLogins : [] };
  }

  /**
   * This computer's own users a remote login may be set to (regular login users; never root, the
   * greeter or the agent account, as the portal also refuses them).
   */
  async localOsUsers() {
    try {
      const users = await (await this.appServer.getService("OSConfigurationService"))?.getLoginUsers?.();
      return [...new Set((Array.isArray(users) ? users : []).map(String).filter((u) => REMOTE_OS_USER_RE.test(u) && !NOT_REMOTE_OS_USERS.includes(u)))];
    } catch (error) {
      this.log.warn(`Listing this computer's users failed: ${error.message}`);
      return [];
    }
  }

  /**
   * Turn one remote login off (or on again): "joined" (the person's own), "account-admin", or
   * "member:<id>" (a member the account admin gave access).
   */
  async setRemoteLogin({ id, enabled } = {}) {
    if (!REMOTE_LOGIN_ID_RE.test(String(id || ""))) throw problem("ACCOUNT_BAD_INPUT", "Unknown remote login.");
    const { here, loginId } = await this.machineLogin();
    const out = await this.portalRpc("MachineRpc.setRemoteLogin", { machineId: here.machineId, id, enabled: Boolean(enabled) }, { loginId });
    this.log.info(`Remote login '${id}' on this computer turned ${enabled ? "on" : "off"}`);
    this.changed();
    return { ok: true, verified: true, remoteLogins: Array.isArray(out?.remoteLogins) ? out.remoteLogins : [] };
  }

  /**
   * Choose the OS user of one remote login (a pending one, or a change) from this computer's own
   * users. The portal allows it for the computer's owner or the account admin.
   */
  async setRemoteLoginUser({ id, osUser } = {}) {
    if (!REMOTE_LOGIN_ID_RE.test(String(id || ""))) throw problem("ACCOUNT_BAD_INPUT", "Unknown remote login.");
    const user = String(osUser || "");
    if (!(await this.localOsUsers()).includes(user)) throw problem("ACCOUNT_BAD_INPUT", "Choose one of this computer's users.");
    const { here, loginId } = await this.machineLogin();
    const out = await this.portalRpc("MachineRpc.setRemoteLoginUser", { machineId: here.machineId, id, osUser: user }, { loginId });
    this.log.info(`Remote login '${id}' on this computer set to OS user ${user}`);
    this.changed();
    return { ok: true, verified: true, remoteLogins: Array.isArray(out?.remoteLogins) ? out.remoteLogins : [] };
  }

  // ── your devices ──
  /**
   * Every computer and MageLink device on the account, online or not, and how each is reached
   * (helpers/account-devices.js). Read only. The portal's computer list needs a sign-in it allows
   * MachineRpc.list for; when it refuses, only this computer is listed and sources.computers says so.
   */
  async devices({ fresh = false } = {}) {
    if (!fresh && this._devices && Date.now() - this._devices.at < DEVICES_TTL_MS) return this._devices.value;
    const here = await this.machine();
    const listed = await this.logins().catch(() => []);
    const own = listed.find((x) => AppMageAccountService.relation(x.attributes, here) === "machine");
    const loginId = own ? loginIdOf(own.attributes) : null;
    const settle = (work) => work.then((value) => value, (error) => { this.log.debug("Account devices source unavailable", { code: error?.code || null }); return null; });
    const [status, machines, phones, trusted, portalUrl] = await Promise.all([
      // One meshd status and one peers call: the peers come with the status (review L6).
      settle((async () => (await this.supernet())?.getStatus?.({ withMeshPeers: true }))()),
      listed.length && here.enrolled ? settle(this.portalRpc("MachineRpc.list", {}, { loginId })) : null,
      listed.length ? settle(this.portalRpc("DeviceRpc.list", {}, { loginId })) : null,
      settle((async () => (await this.appServer.getService("DeviceTrustService"))?.list?.())()),
      settle(this.portalUrl()),
    ]);
    const meshPeers = status?.meshPeers ?? null;
    const value = projectAccountDevices({
      signedIn: listed.length > 0, here, hostname: os.hostname(),
      link: { up: status?.agentConnected === true },
      machines: Array.isArray(machines) ? machines : null,
      phones: Array.isArray(phones) ? phones : null,
      trusted: Array.isArray(trusted?.devices) ? trusted.devices : null,
      mesh: meshPeers?.ok === false ? null : meshPeers || null, portalUrl,
    });
    value.accountState = describeAccountState({ joined: here.enrolled, signedIn: listed.length > 0, machineAccountSignedIn: Boolean(own), account: here.account });
    this._devices = { at: Date.now(), value };
    return value;
  }

  /** Open the portal's sign-in methods page (link Google to this login) in the browser. */
  /** The ~80% AI allowance notice (aiAllowance.js), its marks kept in the person's config. */
  allowanceNotifier() {
    this._allowanceNotifier ||= new AiAllowanceNotifier({
      file: this.allowanceNoticesPath || joinPath(os.homedir(), ".config/appmage/ai-allowance-notices.json"),
      notify: async (notification) => {
        const notifications = await Promise.resolve(this.appServer?.getService?.("OSNotificationService")).catch(() => null);
        // Not shown, not marked: the next read tries again.
        if (typeof notifications?.addNotification !== "function") throw new Error("No notification service");
        return notifications.addNotification(notification);
      },
      text: () => serverText(this.appServer),
      log: this.log,
    });
    return this._allowanceNotifier;
  }

  /** "View usage": Settings › Assistant, where each AI window and its reset time are shown. */
  async openAiUsage() {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const result = await registry.launchApp("org.appmage.Settings", { tab: "ai-agent" });
    return { ok: result?.success !== false, opened: result?.success !== false };
  }

  /** "Upgrade": the account's plan page on the portal, in the browser. */
  async openPlan() {
    await this.openInBrowser(`${await this.portalUrl()}/app/account/plan`);
    return { ok: true, opened: true };
  }

  async openSignInMethods() {
    const url = `${await this.portalUrl()}/account/sign-in`;
    await this.openInBrowser(url);
    return { ok: true, opened: true, next: "Link Google in the browser window that opened. If it asks, sign in with this AppMage login first." };
  }
}
