// Before a remote desktop opens or is resumed, the session of the person whose desktop it is says whether it may
// (ai/remote/DeviceDesktops.js; rules: specs/device-permissions.md). Runs in the machine agent.
//
// The portal asks first (ask-remote-session), then opens or resumes. An open and a resume go by this computer's own
// yes only, never by the portal's word that there was one: it counts once, for a minute, for that remote session, its
// kind and its person. Without it they are refused, unless this computer's own setting for devices it can't recognise
// is Allow; no question is shown for them.
//
// Two kinds ask for the computer's password themselves, so nobody is asked before it is typed: a private desktop
// at its login screen, and the shared login screen. On the shared one the question comes when somebody signs in,
// because it may be a person at the computer. A private desktop may be resumed by the device at which its password
// was typed, without a question: its own screen, where the question would be, is seen by nobody else.
//
// A virtual machine is its owner's: their session decides about its screen, and about starting, stopping or changing
// it from outside (job). When its owner isn't signed in here, only the administrator's setting can allow it, or, on a
// host for trials, that it is a guest this agent made for a trial (machines/trial-guests.js).
import net from "node:net";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import { BaseClass, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { FrameDecoder, encodeFrame } from "../../ai/remote/LocalFrames.js";
import { unrecognisedDefault } from "../../devices/trust/unrecognised-default.js";
import { withDeadline } from "../../helpers/online-gate.js";
import { SOCKET_NAME } from "../../ai/remote/DeviceChannelRouter.js";

const TIMES = Object.freeze({
  ackMs: 5000, // a session that runs answers at once that it heard the question; the person has a minute
  answerMs: 63_000, // the agent manager waits 70 s for both
  yesMs: 60_000,
  listMs: 5000, // one person's list of virtual machines
  signInMs: 2000, // how often the shared login screen is looked at for somebody who signed in
  againMs: [500, 1000, 2000, 5000, 10_000, 30_000], // a lost session server is asked again as long as the desktop is open
});
const MAX_UNANSWERED = 5;
const DEVICE_RE = /^dev_[A-Za-z0-9_-]{22}$/u;
const LOGIN_ACCOUNTS = new Set(["greeter", "appmage-agent"]);

const run = promisify(execFile);
const refusal = (code, message) => Object.assign(new Error(message), { code });
const notAnswering = () => refusal("SESSION_NOT_ANSWERING", "The desktop on this computer did not answer.");
const deviceOf = (payload) => { const id = String(payload?.requestedBy?.deviceId || ""); return DEVICE_RE.test(id) ? id : null; };
/** A request that names no kind gets a private desktop (RemoteSessionService, sessionMode). */
const kindOf = (request) => request?.mode ?? "virtual";
/** As RemoteSessionService reads it. */
const nameOf = (request) => (isMachine(kindOf(request)) ? request.vmName || request.targetUsername || "appmage-gui-vm" : request.username || request.targetUsername || null);
const SHARED = new Set(["shadow", "input"]);
const isMachine = (mode) => ["vm", "spice"].includes(mode);

/** Who is who on this computer, now. Not knowing throws; it is never "nobody" (as remote_state.py). */
export const people = {
  async command(...args) { return (await run(args[0], args.slice(1), { timeout: 5000, encoding: "utf8", env: childEnvironment() })).stdout; },
  async uidOf(username) {
    const uid = Number(await this.command("id", "-u", "--", String(username)));
    // uid range: a device reaches a person's session only
    if (!Number.isInteger(uid) || uid < 1000) throw new Error("no such person");
    return uid;
  },
  async sessions() {
    return JSON.parse(await this.command("loginctl", "list-sessions", "--json=short") || "[]")
      .filter((s) => !LOGIN_ACCOUNTS.has(s.user) && String(s.class || "user").startsWith("user"));
  },
  async atScreen(username) { return (await this.sessions()).some((s) => s.seat === "seat0" && s.user === username); },
  /** Has this person a desktop open, at the screen or a private one? Not over SSH. */
  async hasDesktop(uid) { return (await this.sessions()).some((s) => Number(s.uid) === uid && (s.seat === "seat0" || String(s.tty || "").startsWith("appmage-remote/"))); },
};

export class DeviceDesktopGate extends BaseClass {
  /**
   * @param {object} options
   * @param {(sessionId: string) => Promise<unknown>} options.endSession
   * @param {(sessionId: string) => Promise<{mode, username, allowLoginScreen, desktop}|null>} options.about  this computer's own record of a remote session
   * @param {() => Promise<{username: string, uid: number}[]>} options.accounts  everyone with an account here; throws when not known
   * @param {(uid: number) => Promise<string[]>} options.machinesOf  the engine's names of that person's machines; throws when not known
   * @param {(question: {name, step, creates, named}) => Promise<string|null>} [options.trialGuest]  the trial account when this machine is a trial's guest (TrialGuests.admits); throws when not known
   * @param {(sessionId: string) => Promise<unknown>} [options.showDesktop]  a session that began at the login screen may go on to the desktop
   * @param {(sessionId: string, desktop: object) => Promise<unknown>} [options.remember]  keeps `desktop` with that record, across a restart of the agent
   */
  constructor({ endSession, about, accounts = async () => [], machinesOf = async () => [], trialGuest = async () => null, showDesktop = async () => {}, administrator = unrecognisedDefault, remember = async () => {}, who = people, sessionRoot = "/run/appmage/sessions", times = {} }, appServer = null) {
    super(appServer);
    Object.assign(this, { endSession, about, accounts, machinesOf, trialGuest, showDesktop, administrator, remember, who, sessionRoot, times: { ...TIMES, ...times } });
    this.open = new Map(); // remote session id -> { conn?, timer?, deviceId, signedIn }, as long as the desktop is open
    this.yes = new Map(); // id -> an admission that waits for its open or resume
    this.asking = new Map(); // id -> takes the question back
  }

  // ── the commands ──

  /** ask-remote-session: resolves for a yes, throws with the reason otherwise. */
  async ask(payload) { return this._logged("ask", payload, () => this._ask(payload)); }

  async _ask(payload) {
    const id = String(payload.sessionId);
    this.cancel(id); // the newest question counts
    let calledOff;
    const off = new Promise((_, reject) => { calledOff = reject; });
    off.catch(() => {});
    this.asking.set(id, calledOff);
    try {
      const known = await Promise.race([off, this.about(id)]);
      const admission = this._free(payload, known) || await this._admit(id, payload, known, { off });
      if (this.asking.get(id) !== calledOff) { this._drop(admission); await off; }
      this.yes.set(id, admission);
      admission.timer = setTimeout(() => { if (this.yes.get(id) === admission) { this.yes.delete(id); this._drop(admission); } }, this.times.yesMs);
      admission.timer.unref?.();
      return { ok: true };
    } finally { if (this.asking.get(id) === calledOff) this.asking.delete(id); }
  }

  /** cancel-ask-remote-session: takes the question, or a yes nobody used, back. Never closes a session. */
  cancel(sessionId) {
    const id = String(sessionId);
    this._drop(this.yes.get(id));
    this.yes.delete(id);
    const callOff = this.asking.get(id);
    this.asking.delete(id);
    callOff?.(refusal("SESSION_CLOSED", "The remote desktop is not wanted any more."));
    return { ok: true };
  }

  /** Before create-remote-session. Give the result to opened() once the session is there, or to drop(). */
  async create(payload) {
    const id = String(payload.sessionId);
    // Creating one that is there already answers with that one: the same rule as resuming it.
    return this._logged("create", payload, async () => this._use(id, payload, await this.about(id)));
  }

  /** Before reconnect-remote-session; the same. */
  async reconnect(payload) {
    const id = String(payload.sessionId);
    return this._logged("reconnect", payload, async () => {
      const known = await this.about(id);
      if (!known) throw refusal("SESSION_CLOSED", "Remote session not found");
      return this._use(id, payload, known);
    });
  }

  /**
   * Before a job starts, stops or changes a virtual machine: asked, if it is due, while the job waits. `creates`: in
   * whose account a new one is made. `step`: what the job does. Resolves with `owner`, the person it was decided for, in
   * whose account the job has to run (null when it is nobody's, or its owner isn't here, and the administrator allows
   * it), and `trialGuest`: allowed as a trial's guest, so the job may do only what one needs.
   */
  async job({ name, ownerUser = null, requestedBy = null }, { step = "change", creates = null } = {}) {
    const id = `job-${randomUUID()}`;
    return this._logged("job", { sessionId: id, mode: "vm", requestedBy }, async () => {
      const owner = await this._ownerOf(String(name), creates || ownerUser) || creates;
      const admission = await this._admitMachine(id, String(name), { requestedBy }, { owner, step, creates, named: ownerUser });
      this._drop(admission);
      return admission.trialUser ? { owner: admission.trialUser, trialGuest: true } : { owner, trialGuest: false };
    });
  }

  /** A refusal goes to the log with its code, so a wrong one can be found. No person, device or ticket. */
  async _logged(step, payload, decide) {
    try { return await decide(); } catch (error) {
      this.log.warn("DeviceDesktopGate: a remote desktop was refused", { step, code: error?.code || "UNKNOWN", mode: kindOf(payload), sessionId: String(payload.sessionId), asked: Boolean(payload.requestedBy?.ticket) });
      throw error;
    }
  }

  /** This computer's own yes for exactly this one, used up by it; or no question is due. */
  async _use(id, payload, known) {
    const yes = this._take(id);
    const is = known || payload;
    if (yes && yes.resumes === Boolean(known) && yes.mode === kindOf(is) && yes.username === nameOf(is)) return yes;
    this._drop(yes);
    return this._free(payload, known) || this._admit(id, payload, known, { unasked: true });
  }

  async opened(sessionId, admission) {
    const id = String(sessionId);
    // Open, and nothing here that could end it: then it doesn't stay open.
    try { await this._opened(id, admission); } catch (error) { this._end(id); throw error; }
  }

  async _opened(id, admission) {
    const before = this.open.get(id);
    this.open.delete(id);
    this._drop(before);
    if (admission.conn?.destroyed) admission.conn = null;
    if (isMachine(admission.mode)) {
      await this.remember(id, { deviceId: admission.deviceId, owner: admission.owner });
      if (!admission.socketPath) return; // allowed for an owner who isn't here
      this.open.set(id, admission);
      if (!admission.conn) this._again(id, admission);
      return;
    }
    this.open.set(id, admission);
    // At the shared login screen nobody has checked yet which device this is.
    await this.remember(id, { deviceId: admission.watch ? null : admission.deviceId, signedInBy: admission.signedInBy || null, ...(admission.watch ? { watch: true } : {}) });
    if (!admission.watch && admission.loginScreen && !admission.resumes) await this.showDesktop(id); // a resume brought it along
    if (admission.watch) this._watchSignIn(id, admission);
    else if (!admission.conn && admission.socketPath) this._again(id, admission);
  }

  drop(admission) { this._drop(admission); }

  /** The remote session is closed, or its opening is not wanted any more. */
  release(sessionId) {
    const id = String(sessionId);
    this.cancel(id);
    const link = this.open.get(id);
    this.open.delete(id);
    this._drop(link);
  }

  /**
   * The remote sessions there are now ({sessionId, mode, username}, every heartbeat). A private desktop at which
   * somebody signed in, and the desktops of before a restart of this agent, get their connection, so that Off and
   * forgetting the device reach them too.
   */
  async notice(sessions) {
    for (const { sessionId } of sessions) {
      const now = this.open.get(sessionId);
      if (now?.conn || now?.timer || now?.busy || this.asking.has(sessionId)) continue;
      const known = await this.about(sessionId).catch(() => null);
      if (!known || (isMachine(known.mode) && !known.desktop?.owner)) continue;
      const link = this.open.get(sessionId) || { mode: known.mode, username: known.username, deviceId: known.desktop?.deviceId || null, watch: known.desktop?.watch === true };
      if (known.mode === "virtual") {
        if (!known.username) { link.signedInBy = null; this.open.set(sessionId, link); continue; }
        link.signedInBy = this._signedInBy(known, link.deviceId);
        await this.remember(sessionId, { deviceId: link.deviceId, signedInBy: link.signedInBy });
      }
      const uid = await this.who.uidOf(isMachine(known.mode) ? known.desktop.owner : known.username).catch(() => null);
      if (uid === null) continue;
      Object.assign(link, { username: known.username, signedIn: known.mode === "virtual", socketPath: this._socket(uid) });
      this.open.set(sessionId, link);
      if (link.watch) this._watchSignIn(sessionId, link); // nobody has said yes to it yet
      else this._again(sessionId, link);
    }
  }

  // ── how it is decided ──

  _socket(uid) { return path.join(this.sessionRoot, String(uid), SOCKET_NAME); }

  /** Whose password opened this private desktop: {deviceId, username}. A sign-in that was not noticed yet is the last viewer's. */
  _signedInBy(known, viewer) {
    const by = known.desktop?.signedInBy;
    return by?.username === known.username ? by : { deviceId: viewer || null, username: known.username };
  }

  _admission(payload, known) {
    const is = known || payload;
    return { mode: kindOf(is), username: nameOf(is), resumes: Boolean(known), deviceId: deviceOf(payload), loginScreen: kindOf(is) === "shadow" && is.allowLoginScreen === true, conn: null };
  }

  /** The admission of one that needs no question: a private desktop at its login screen. */
  _free(payload, known) {
    const admission = this._admission(payload, known);
    return !SHARED.has(admission.mode) && !isMachine(admission.mode) && !(known && admission.username) ? admission : null;
  }

  /**
   * @returns {Promise<object>} the admission; throws with the reason when the desktop may not open. `unasked`: only the
   * setting for devices that can't be recognised can allow it now.
   */
  async _admit(id, payload, known, { off = null, unasked = false }) {
    const admission = this._admission(payload, known);
    const { mode, username } = admission;
    const shared = SHARED.has(mode);
    if (isMachine(mode)) {
      const owner = await this._ownerOf(username, known?.desktop?.owner || payload.ownerUser || null);
      return Object.assign(admission, await this._admitMachine(id, username, payload, { owner, off, unasked, openFor: known?.desktop?.deviceId || null, named: payload.ownerUser || null }));
    }
    if (!username) throw refusal("SCREEN_USER_REQUIRED", "A shared screen needs the name of the user whose desktop it may show.");
    if (shared && !(await this.who.atScreen(username).catch(() => { throw refusal("SCREEN_UNKNOWN", "Who is signed in at the screen could not be read."); }))) {
      if (mode !== "shadow" || (known || payload).allowLoginScreen !== true) throw refusal("NOT_AT_SCREEN", "This user is not signed in at this computer's screen.");
      if (unasked) throw refusal("DESKTOP_NOT_ALLOWED", "This computer got no request to allow this device. Try again. If it stays, the AppMage service needs an update.");
      // Root1 shows the login screen, or refuses because somebody else is there.
      return Object.assign(admission, { watch: true, ticket: payload.requestedBy?.ticket || null, at: Date.now() });
    }
    admission.socketPath = this._socket(await this.who.uidOf(username).catch(() => { throw notAnswering(); }));
    // Somebody just signed in at the shared login screen, and nobody has answered for this session yet.
    const starting = shared && Boolean(known) && (this.open.get(id)?.watch === true || known.desktop?.watch === true);
    if (!shared) Object.assign(admission, { signedIn: true, signedInBy: this._signedInBy(known, known.desktop?.deviceId) });
    return Object.assign(admission, await this._talk(id, admission.socketPath, unasked ? { unasked } : {
      ticket: payload.requestedBy?.ticket || null, signedInBy: admission.signedInBy?.deviceId || null,
      openFor: known && shared ? known.desktop?.deviceId || null : null, ...(starting ? { starting } : {}),
    }, off));
  }

  /**
   * Whose virtual machine this is, by the lists of everyone who is signed in here; null when nobody of them has it. A
   * request that names somebody else is refused, and a list that can't be read is not "nobody".
   */
  async _ownerOf(name, named = null) {
    let lists;
    try {
      lists = await Promise.all((await this.accounts()).map(async ({ username, uid }) => (
        { username, names: await this._isHere(uid) ? await withDeadline(this.machinesOf(uid), this.times.listMs, "virtual machine list").catch((error) => this._unread(uid, error)) : [] })));
    } catch { throw notAnswering(); }
    const owner = lists.find(({ names }) => names?.includes(name))?.username || null;
    if (owner && named && named !== owner) throw refusal("DESKTOP_NOT_ALLOWED", "This virtual machine belongs to somebody else on this computer.");
    if (!owner && lists.some(({ names }) => !names)) throw refusal("SESSION_NOT_ANSWERING", "Whose virtual machine this is could not be read.");
    return owner;
  }

  /** Until this list can be read again, no machine without a known owner is touched: the log says whose it is. */
  _unread(uid, error) {
    this.log.warn("DeviceDesktopGate: the list of virtual machines of an account could not be read", { uid, error: error?.message });
    return null;
  }

  /** Is this person's session there to be asked? Throws when it should be and isn't: its server is starting again. */
  async _isHere(uid) {
    const there = await stat(this._socket(uid)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
    if (!there && await this.who.hasDesktop(uid)) {
      this.log.warn("DeviceDesktopGate: somebody is signed in, but the server of their session is not there", { uid });
      throw notAnswering();
    }
    return there;
  }

  async _admitMachine(id, machine, { requestedBy }, { owner, off = null, unasked = false, openFor = null, step = "show", creates = null, named = null }) {
    const uid = owner ? await this.who.uidOf(owner).catch(() => { throw notAnswering(); }) : null;
    if (uid === null || !(await this._isHere(uid).catch(() => { throw notAnswering(); }))) {
      const trialUser = await this.trialGuest({ name: machine, step, creates, named }).catch((error) => {
        this.log.error("DeviceDesktopGate: whether this is a trial's guest could not be read", { error: error?.message });
        throw notAnswering();
      });
      if (trialUser) return { owner: null, deviceId: null, conn: null, trialUser };
      if (await this.administrator() === "allow") return { owner: null, deviceId: null, conn: null };
      throw refusal("SESSION_NOT_ANSWERING", "The person this virtual machine belongs to is not signed in on this computer.");
    }
    const socketPath = this._socket(uid);
    return { owner, socketPath, ...await this._talk(id, socketPath, unasked ? { unasked } : { ticket: requestedBy?.ticket || null, openFor, machine }, off) };
  }

  /** One question to a session. Resolves with {conn, deviceId} for a yes; the connection stays open. `off` rejects to take it back. */
  _talk(id, socketPath, question, off = null) {
    return new Promise((resolve, reject) => {
      const conn = net.createConnection(socketPath);
      let timer, answered = false;
      const fail = (error) => { clearTimeout(timer); reject(error); conn.destroy(); };
      const wait = (ms) => { clearTimeout(timer); timer = setTimeout(() => fail(notAnswering()), ms); };
      off?.catch((error) => { if (!answered) fail(error); });
      const decoder = new FrameDecoder((frame) => {
        if (frame?.id !== id) return;
        if (frame.type === "device-desktop-end") return this._endedBy(id, conn);
        if (frame.type !== "device-desktop-state" || answered) return;
        if (frame.state === "asking") return wait(this.times.answerMs);
        if (frame.state !== "allowed") return fail(refusal(/^[A-Z][A-Z_]{2,40}$/u.test(frame.code) ? frame.code : "DESKTOP_NOT_ALLOWED", String(frame.error || "This computer did not allow it.").slice(0, 300)));
        answered = true;
        clearTimeout(timer);
        resolve({ conn, deviceId: DEVICE_RE.test(String(frame.deviceId || "")) ? frame.deviceId : null });
      });
      conn.on("data", (chunk) => { try { decoder.push(chunk); } catch { conn.destroy(); } });
      conn.on("error", () => { if (!answered) fail(notAnswering()); });
      conn.on("close", () => {
        if (!answered) return fail(notAnswering());
        const link = this.open.get(id);
        if (link?.conn === conn) { link.conn = null; this._again(id, link); }
      });
      conn.once("connect", () => conn.write(encodeFrame({ type: "device-desktop", id, ...question })));
      wait(this.times.ackMs);
    });
  }

  /** The session's server went away under an open desktop: Off and forgetting the device must reach it again. */
  _again(id, link, step = 0) {
    this._later(link, this.times.againMs[Math.min(step, this.times.againMs.length - 1)], async () => {
      if (!(await this._isOpen(id, link))) return;
      if (link.mode === "virtual") {
        const known = await this.about(id).catch(() => link);
        if (this.open.get(id) !== link) return;
        if (known?.username !== link.username) { // signed out there: its login screen asks for the password again
          Object.assign(link, { username: null, signedIn: false, signedInBy: null, socketPath: null });
          return this.remember(id, { deviceId: link.deviceId, signedInBy: null });
        }
      }
      try {
        await this._connect(id, link, { stay: { deviceId: link.deviceId, signedIn: link.signedIn === true } });
      } catch (error) {
        if (this.open.get(id) !== link) return; // closed meanwhile
        if (error.code !== "SESSION_NOT_ANSWERING") this._end(id);
        else this._again(id, link, step + 1);
      }
    });
  }

  /** The shared login screen: when its person signs in, their session decides about this viewer. */
  _watchSignIn(id, link, unanswered = 0) {
    this._later(link, this.times.signInMs, async () => {
      if (!(await this._isOpen(id, link))) return;
      let missed = unanswered;
      try {
        if (await this.who.atScreen(link.username)) {
          missed += 1;
          link.socketPath = this._socket(await this.who.uidOf(link.username));
          await this._connect(id, link, { ticket: link.ticket, at: link.at || Date.now(), starting: true });
          link.watch = false;
          if (this.open.get(id) !== link) return;
          await this.remember(id, { deviceId: link.deviceId, signedInBy: null });
          if (this.open.get(id) !== link) return; // another viewer has it now: this yes isn't theirs
          await this.showDesktop(id).catch((error) => { this.log.error("DeviceDesktopGate: the allowed desktop could not be shown", { sessionId: id, error: error?.message }); this._end(id); });
          return;
        }
      } catch (error) {
        if (this.open.get(id) !== link) return;
        if ((error.code && error.code !== "SESSION_NOT_ANSWERING") || missed > MAX_UNANSWERED) return this._end(id, error);
      }
      if (this.open.get(id) === link) this._watchSignIn(id, link, missed);
    });
  }

  async _connect(id, link, question) {
    const off = new Promise((_, reject) => { link.callOff = () => reject(refusal("SESSION_CLOSED", "The remote desktop is not wanted any more.")); });
    const { conn, deviceId } = await this._talk(id, link.socketPath, question, off);
    if (this.open.get(id) !== link) return conn.end(); // closed meanwhile
    Object.assign(link, { conn, deviceId });
    if (conn.destroyed) { link.conn = null; this._again(id, link); }
  }

  /** `busy` while it runs: a question takes up to a minute, and the link is not lost meanwhile (notice). */
  _later(link, ms, fn) {
    clearTimeout(link.timer);
    link.timer = setTimeout(async () => {
      link.timer = null;
      link.busy = true;
      try { await fn(); } catch (error) { this.log.error("DeviceDesktopGate: following a remote desktop failed", { error: error?.message }); }
      link.busy = false;
    }, ms);
    link.timer.unref?.();
  }

  async _isOpen(id, link) {
    if (this.open.get(id) !== link) return false;
    const there = await this.about(id).then(Boolean, () => true); // not known is not "ended"
    if (this.open.get(id) !== link) return false;
    if (!there) this.open.delete(id); // it ended by itself
    return there;
  }

  _take(id) {
    const admission = this.yes.get(id);
    this.yes.delete(id);
    if (!admission) return null;
    clearTimeout(admission.timer);
    admission.timer = null;
    // Its session's server went away meanwhile, or its device was turned off: that yes counts no more.
    if (admission.conn?.destroyed) return null;
    return admission;
  }

  _drop(link) {
    if (!link) return;
    clearTimeout(link.timer);
    link.callOff?.(); // a question still open about it leaves the screen
    const { conn } = link;
    link.conn = null;
    conn?.end();
  }

  /** The setting is off now, or the device was forgotten. */
  _endedBy(id, conn) {
    const waiting = this.yes.get(id);
    if (waiting?.conn === conn) { this.yes.delete(id); this._drop(waiting); }
    if (this.open.get(id)?.conn === conn) this._end(id);
    else conn.destroy(); // a yes that is just being used: see _take and opened
  }

  /** `why`: the refusal, for a viewer that waits for the same answer. */
  _end(id, why = null) {
    this.log.info("DeviceDesktopGate: this device may not have this remote desktop any more; ending it", { sessionId: id });
    if (why?.code) this.asking.get(id)?.(why);
    this.release(id);
    Promise.resolve(this.endSession(id)).catch((error) => this.log.error("DeviceDesktopGate: ending the remote desktop failed", { sessionId: id, error: error?.message }));
  }

  /** The agent stops: open desktops go on, and the next one finds them (notice). */
  stop() {
    for (const link of [...this.open.values(), ...this.yes.values()]) this._drop(link);
    this.open.clear();
    this.yes.clear();
  }
}
