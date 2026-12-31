// SessionEndService: one place where anything still busy is known when the person
// logs out, restarts or shuts down, and the gate every logout / restart / shutdown from our UI,
// shortcuts and the Assistant goes through.
//
// - Activities: apps and services register what is busy (see desktop/SessionEnd.js). In-process
//   services call register()/release() directly; apps use SessionEndRpc, bound to their
//   connection so a dead app's activities go with it.
// - The gate: DesktopSessionService.requestAction asks begin(). Nothing busy, unsaved or running in
//   a terminal -> it proceeds with no dialog. Otherwise a request is opened and the desktop shows
//   ONE dialog (claimed by one desktop surface) listing all of it by app: Cancel (nothing happens),
//   Save and do it, Do it anyway, or When these finish (EndScheduler, with an optional deadline).
//   It is asked again only about unsaved work or a program that was not in it.
// - Programs in terminals are looked up when the question is about to be asked: nothing registers
//   them (helpers/terminal-programs.js). They end with the session, also in a tab kept until log out.
// - Another signed-in person's unfinished work is looked up then too, for a restart or shutdown: logind has their lock.
// - Virtual machines are looked up then too, for a restart or shutdown: Incus ends them with the computer.
// - Save: every window with unsaved documents saves them (`session-end:review`, answered with
//   SessionEndRpc.reviewed) and asks nothing but a name for what never had one. A failed save, a
//   cancelled name or no answer after that cancels the whole request.
// - Shutdowns from elsewhere (power button, systemctl, another tool): while activities exist a
//   logind delay inhibitor is held (never a block lock); on PrepareForShutdown(true) owners get
//   `session-end:preparing` (windows also get it before an end that starts on the desktop) and the lock is released within the delay budget.
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { BaseService, writeJsonAtomic, readJsonSafe, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import dbus from "../helpers/dbus.js";
import { holdBus, systemBus, systemInterface } from "../helpers/system-bus.js";
import { ActivityRegistry, EndScheduler, ShutdownInhibitor, normalizeAction, othersHaveWork } from "../desktop/SessionEnd.js";
import { isPersonUid } from "../helpers/person-uid.js";
import { serverText } from "../desktop/serverText.js";
import { IncusProvider } from "./machines/providers/IncusProvider.js";
import { sessionLocked, sessionLockedError } from "../desktop/SessionLock.js";
import { shortAppText } from "../permissions/SystemName.js";

const REQUEST_TTL_MS = 10 * 60 * 1000;
/** How long a window has to say it is saving before it counts as not answering. */
const REVIEW_ACK_MS = 5000;
/** How long a window that said it closes may take to go. One that stays says so after three seconds. */
const REVIEW_LEAVING_MS = 10_000;
/** An installed app's window renews its unsaved work every minute; one that crashed is forgotten after this. */
const APP_LEASE_MS = 10 * 60 * 1000;
const MAX_APP_WINDOWS = 20;
/** How long the look at what runs in the terminals may take; after that the person is asked. */
const PROGRAMS_WAIT_MS = 3000;
/** How often "when these finish" looks whether a program has ended. */
const PROGRAMS_POLL_MS = 5000;
const TERMINAL_APP = "org.appmage.Terminal";
const UNKNOWN_PROGRAM = "A program in a terminal";
const MACHINES_APP = "org.appmage.Machines";
const UNKNOWN_MACHINE = "A virtual machine";
/** Neither who nor what: that is not for the person at the screen to know. */
const OTHER_PERSON = Object.freeze({ id: "people:others", app: "AppMageOS", label: "Another person is signed in and has unsaved work", kind: "unsaved", policy: "lost" });
/** A window whose work is still unsaved after this many saves is asked about instead. */
const MAX_SAVES = 3;
/** Before the session ends, all windows together: what a timer would have saved a moment later (keepLastChanges in app-spec.md). */
const LAST_CHANGES_MS = 500;
const PREPARE_BUDGET_MS = 2500;
const INHIBIT_AFTER_MS = 1000;
const INHIBIT_LINGER_MS = 30_000;
const INDICATOR_ID = "session-end-schedule";
const STOPPED_ID = "session-end-stopped";
/** Something that runs, as an activity. `program` is its own name, never translated; without one the label says what it is. */
const running = (kind, id, app, name, unknown) => {
  const program = String(name || "").replace(/\s+/gu, " ").trim();
  return { id: `${kind}:${id}`, app, label: program || unknown, program, kind: "interrupts", policy: "lost" };
};
const keyOf = (activity) => `${activity.id}|${activity.label}`;
const ACTION_WORDS = { logout: "Log out", reboot: "Restart", poweroff: "Shut down" };
/** Why nothing ended, when the person did not cancel it themselves. */
const STOPPED_WORDS = {
  logout: { cancelled: "The log out was stopped: {app} still has unsaved work.", gone: "The log out was stopped: {app} closed before its work was saved." },
  reboot: { cancelled: "The restart was stopped: {app} still has unsaved work.", gone: "The restart was stopped: {app} closed before its work was saved." },
  poweroff: { cancelled: "The shutdown was stopped: {app} still has unsaved work.", gone: "The shutdown was stopped: {app} closed before its work was saved." },
};

export default class SessionEndService extends BaseService {
  async initialize() {
    this.registry = new ActivityRegistry();
    this.requests = new Map(); // requestId -> { requestId, action, origin, createdAt, claimedBy }
    this.prepareHooks = new Set();
    this.inhibitor = new ShutdownInhibitor({
      // Not in unit tests: no logind there.
      spawn: process.env.APPMAGE_TEST_ENV === "1" ? null : (argv) => spawn(argv[0], argv.slice(1), { env: childEnvironment(), stdio: ["pipe", "ignore", "ignore"] }),
      log: this.log,
    });
    this.registry.onChange((event) => this._activitiesChanged(event));
    this.scheduler = new EndScheduler({
      registry: this.registry,
      save: (schedule) => this._saveSchedule(schedule),
      onState: (schedule, event) => this._scheduleChanged(schedule, event),
      fire: (schedule) => this._fireScheduled(schedule),
      ask: (schedule) => this._askScheduled(schedule),
    });
    // The greeter has no schedule; a failure here never stops the service.
    try {
      const stored = await readJsonSafe(await this._schedulePath(), null);
      if (stored) await this.scheduler.restore(stored);
    } catch (error) { this.log.warn("SessionEnd: stored schedule unavailable", { error: error?.message }); }
  }

  // ---- activities --------------------------------------------------------------------------

  register(activity, options) { return this.registry.register(activity, options); }
  /**
   * An installed app's window says what is unsaved in it (label), or that nothing is (null). It is a
   * lease the window renews, because an app's page has no connection of its own to bind it to.
   */
  appUnsaved({ appId, windowId, label = null }) {
    const id = `unsaved:${appId}:${windowId}`;
    if (!label) return { registered: false, released: this.registry.release(id) };
    if (!this.registry.has(id) && this.registry.list().filter((a) => a.openWindow && a.app === appId).length >= MAX_APP_WINDOWS) {
      throw Object.assign(new Error("This app has reported too many windows with unsaved work."), { code: "LIMIT_EXCEEDED" });
    }
    this.registry.register({ id, app: appId, label: shortAppText(label) || appId, kind: "unsaved", openWindow: true, ttlMs: APP_LEASE_MS });
    return { registered: true, renewWithinMs: APP_LEASE_MS };
  }

  update(id, patch, options) { return this.registry.update(id, patch, options); }
  release(id, options) { return this.registry.release(id, options); }
  releaseOwner(owner) {
    // Its dialog went with it: another surface, or the page after its reload, may show the question.
    for (const request of this.requests.values()) if (owner && request.claimedBy === owner) request.claimedBy = null;
    return this.registry.releaseOwner(owner);
  }
  list() { return this.registry.list(); }

  /** Everything a logout, restart or shutdown would cut off now, by app. */
  async busyGroups() { return this._together(this.registry.list(), await this._programs("poweroff")); }

  /** In-process owners save state when a shutdown from elsewhere is about to happen. */
  onPrepare(fn) { this.prepareHooks.add(fn); return () => this.prepareHooks.delete(fn); }

  /** Registers while `fn` runs and releases after (failed when it throws). */
  async track(activity, fn) {
    const registered = this.registry.register(activity);
    try {
      const result = await fn();
      this.registry.release(registered.id, { outcome: "done" });
      return result;
    } catch (error) {
      this.registry.release(registered.id, { outcome: "failed" });
      throw error;
    }
  }

  // ---- the gate ----------------------------------------------------------------------------

  /**
   * Asked before a logout / restart / shutdown. Nothing to lose -> { proceed: true }. Otherwise the
   * desktop asks the person and the action happens only on their answer. `perform` replaces the
   * plain action when they say now (an update's own restart).
   */
  async begin(action, { origin = "desktop", perform = null } = {}) {
    const normalized = normalizeAction(action);
    if (!normalized) return { proceed: true };
    await this._forgetStopped();
    const programs = await this._programs(normalized);
    if (!this.registry.size() && !programs.length) return { proceed: true };
    // Pressed again while the question is open: the same question, not a second one. Another action
    // takes over from the earlier one.
    const open = [...this.requests.values()].find((r) => r.action !== "suspend" && Date.now() - r.createdAt <= REQUEST_TTL_MS);
    let request = open;
    if (open?.action === normalized) {
      open.perform ||= perform;
      if (!open.saving) this._show(open, { programs }); // its dialog may have gone with a reloaded page
    } else {
      if (open) this._forget(open, "replaced");
      request = this._open(normalized, { origin, perform, programs });
    }
    return {
      proceed: false,
      code: "SESSION_END_BUSY",
      requestId: request.requestId,
      action: normalized,
      groups: await this._named(this._openGroups(request)),
      message: "Some work is unsaved or still going on. The person was asked on screen whether to cancel, save first, do it anyway, or do it when that work finishes; nothing happens until they answer.",
    };
  }

  /**
   * Suspend while a remote session is connected. The person is warned on screen (remote
   * access stops until someone wakes this computer at the machine) and can still go ahead:
   * Cancel / Suspend anyway. PowerService.suspendGate opens it; decide("now") suspends.
   */
  confirmSuspend({ origin = "desktop" } = {}) {
    return this._open("suspend", { origin, reason: "remote" });
  }

  /** The dialog for a request is shown by exactly one desktop surface. */
  async claim(requestId, claimant) {
    const request = this._request(requestId);
    if (request.saving || (request.claimedBy && request.claimedBy !== claimant)) return { claimed: false };
    request.claimedBy = claimant || "desktop";
    request.shown = this._keys(request);
    return { claimed: true, request: { ...this._requestView(request), groups: await this._named(this._openGroups(request)) } };
  }

  /** A window's answer about its own unsaved work: asking (it is saving), leaving (its own question ended with closing it), settled, declined (the person cancelled there) or cancelled. */
  reviewed(requestId, activityId, phase, { owner = null } = {}) {
    const request = this._request(requestId);
    const step = request.step;
    if (!step || step.activityId !== String(activityId)) throw Object.assign(new Error("That question is not open."), { code: "NOT_FOUND" });
    const activity = this.registry.items.get(step.activityId);
    if (activity?.owner && activity.owner !== owner) throw Object.assign(new Error("That activity belongs to another connection."), { code: "FORBIDDEN" });
    step.answer(phase);
    return { ok: true };
  }

  /** The person's answer: "cancel", "save" (then do it), "now" or "when-done" (with an optional deadline). */
  async decide(requestId, decision, { deadlineMs = null, deadlineAt = null } = {}) {
    const open = () => {
      const request = this._request(requestId);
      if (request.saving) throw Object.assign(new Error("The windows are still saving."), { code: "BUSY" });
      return request;
    };
    const request = open();
    if (!["cancel", "save", "now", "when-done"].includes(decision)) throw Object.assign(new Error("The decision is cancel, save, now or when-done."), { code: "INVALID_PARAMS" });
    // A question left open under the lock screen is answered after unlocking.
    if (decision !== "cancel" && request.action !== "suspend") {
      if (await sessionLocked(this.appServer) !== false) throw sessionLockedError();
      open(); // another answer may have come while the lock's state was read
    }
    if (decision === "save" && request.action !== "suspend") {
      request.saving = this._save(request)
        .catch((error) => { this.log.error("SessionEnd: saving before the end failed; nothing happens", { error: error?.message }); return this._cancelRequest(request); });
      return { ok: true, decision: "save", performed: false, saving: true };
    }
    return this._carryOut(request, decision, { deadlineMs, deadlineAt });
  }

  /** Does what was answered. After "save" this comes by itself, also at a locked screen: what is unsaved since then asks again. */
  async _carryOut(request, decision, { deadlineMs = null, deadlineAt = null } = {}) {
    if (decision === "now" && request.action !== "suspend" && await this._askedAgain(request)) return { ok: true, decision: "now", performed: false, askedAgain: true };
    this._forget(request, decision);
    if (decision === "cancel") {
      // A question raised by the schedule (unsaved work) cancels the schedule too.
      if (request.origin === "scheduled") await this.scheduler.cancel("cancelled");
      return { ok: true, decision: "cancel", performed: false };
    }
    if (decision === "now") {
      await this.scheduler.cancel("replaced");
      const result = await (request.perform ? this._performWith(request) : this._perform(request.action, { origin: request.origin }));
      return { ok: true, decision: "now", performed: true, result };
    }
    if (decision === "when-done" && request.action === "suspend") {
      throw Object.assign(new Error("Suspend is done now or cancelled."), { code: "INVALID_PARAMS" });
    }
    // Open documents do not finish by themselves: they are asked about when the time comes.
    this._follow(request.programs, request.action);
    const waitFor = this._openList(request).filter((a) => !a.review && !a.openWindow).map((a) => a.id);
    const schedule = await this.scheduler.set(request.action, { waitFor, deadlineMs, deadlineAt, origin: request.origin });
    return { ok: true, decision: "when-done", schedule };
  }

  /** The Assistant (or anyone allowed) schedules directly: "restart when the downloads finish". */
  async schedule(action, { deadlineMs = null, deadlineAt = null, origin = "assistant" } = {}) {
    const normalized = normalizeAction(action);
    if (!normalized) throw Object.assign(new Error("The action is logout, reboot or poweroff."), { code: "INVALID_PARAMS" });
    // Nobody would see its notice, and it asks only about registered work. One made before locking goes on.
    if (await sessionLocked(this.appServer) !== false) throw sessionLockedError();
    this._follow(await this._programs(normalized), normalized);
    return this.scheduler.set(action, { deadlineMs, deadlineAt, origin });
  }

  async cancelSchedule() {
    const cancelled = await this.scheduler.cancel("cancelled");
    return { ok: true, cancelled };
  }

  getSchedule() {
    const schedule = this.scheduler.current();
    return schedule ? { ...schedule, remaining: this.scheduler.remaining() } : null;
  }

  /** Tells every window that the session ends now, and gives them all together half a second. Nothing is asked. */
  async lastChanges() {
    if (!this.io()) return;
    this.io().emit("session-end:preparing", { count: this.registry.size() });
    await new Promise((resolve) => setTimeout(resolve, this.lastChangesMs ?? LAST_CHANGES_MS));
  }

  // ---- internals ---------------------------------------------------------------------------

  io() { return this.appServer?.io || null; }

  _open(action, { origin, reason = null, perform = null, programs = [] }) {
    for (const [id, existing] of this.requests) if (Date.now() - existing.createdAt > REQUEST_TTL_MS) this.requests.delete(id);
    const request = { requestId: `se-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, action, origin: String(origin || "desktop").slice(0, 40), reason, perform, claimedBy: null };
    request.unanswered = new Set(); // unsaved work whose window did not answer: it cannot save it
    this.requests.set(request.requestId, request);
    this._show(request, { programs });
    return request;
  }

  /** Puts the question on screen, with all there is to ask about now. */
  _show(request, { programs = request.programs, reason = request.reason } = {}) {
    Object.assign(request, { programs, reason, createdAt: Date.now() });
    if (!request.claimedBy) request.shown = this._keys(request); // else: what the open dialog lists
    this.io()?.emit("session-end:confirm", this._requestView(request));
  }

  _forget(request, decision) {
    this.requests.delete(request.requestId);
    this.io()?.emit("session-end:closed", { requestId: request.requestId, decision });
  }

  _toSave(request) { return this.registry.list().filter((a) => a.review && !request.unanswered.has(a.id)); }

  /** Everything still open. A window that did not answer cannot save its work. */
  _openList(request) { return this.registry.list().map((a) => (request.unanswered.has(a.id) ? { ...a, review: false } : a)); }
  _openGroups(request) {
    return this._together(this._openList(request), request.programs);
  }

  /** One that "when these finish" waits for is registered too: named once, as it was looked up, which says more. */
  _together(open, programs) {
    return this.registry.groups([...open.filter((a) => !programs.some((program) => program.id === a.id)), ...programs]);
  }

  /** What may not end without having been in the question: unsaved work and programs. */
  _keys(request) { return new Set(this._openGroups(request).flatMap((group) => group.activities).filter((a) => a.kind === "unsaved" || a.program !== undefined).map(keyOf)); }

  /** Something unsaved, or a program, turned up after the question was shown: asks once more. */
  async _askedAgain(request, reason = request.reason) {
    const programs = await this._programs(request.action);
    if (!this.requests.has(request.requestId)) return true; // answered elsewhere, or replaced
    const shown = request.shown;
    request.programs = programs;
    if (![...this._keys(request)].some((key) => !shown.has(key))) return false;
    request.claimedBy = null;
    this._show(request, { reason });
    return true;
  }

  /** Each window with unsaved work saves it in turn; then the action. */
  async _save(request) {
    const tries = new Map();
    for (let next = this._toSave(request)[0]; next; next = this._toSave(request)[0]) {
      const outcome = await this._askWindow(request, next);
      if (!this.requests.has(request.requestId)) return null;
      if (outcome === "cancelled" || outcome === "gone" || outcome === "declined") {
        await this._cancelRequest(request);
        return outcome === "declined" ? null : this._sayStopped(request.action, next.app, outcome);
      }
      // Saved work is released by its window. What is still there was changed again meanwhile: saved again.
      tries.set(next.id, (tries.get(next.id) || 0) + 1);
      if (outcome === "unanswered" || (this.registry.has(next.id) && tries.get(next.id) >= MAX_SAVES)) request.unanswered.add(next.id);
    }
    request.saving = null;
    if (!request.unanswered.size) return this._carryOut(request, "now");
    // Nobody agreed to losing the work of a window that did not answer.
    request.claimedBy = null;
    return this._show(request, { programs: await this._programs(request.action), reason: "not-saved" });
  }

  /** A new end begins: why the last one was stopped is no longer news. */
  async _forgetStopped() {
    try { this._dismiss(await this.appServer.getService("OSNotificationService"), STOPPED_ID); }
    catch (error) { this.log.warn("SessionEnd: the notice of the last one could not be removed", { error: error?.message }); }
  }

  _dismiss(notifications, id) {
    if (notifications?.listNotifications?.().some((n) => String(n.id) === id)) notifications.dismissNotification(id);
  }

  /** The person chose to end the session and may have turned away: critical, so that a focus mode does not hide it and it stays until it is read. */
  async _sayStopped(action, app, outcome) {
    try {
      const t = await this._translator();
      const [{ appName }] = await this._named([{ app }]);
      const notifications = await this.appServer.getService("OSNotificationService");
      this._dismiss(notifications, STOPPED_ID);
      await notifications.addNotification({
        id: STOPPED_ID, title: t(ACTION_WORDS[action]), text: t(STOPPED_WORDS[action][outcome], { app: appName }),
        appName: t("Session"), appId: app, category: "session-end", urgency: "critical",
      });
    } catch (error) { this.log.warn("SessionEnd: why it was stopped could not be shown", { error: error?.message }); }
  }

  // ---- programs in terminals ---------------------------------------------------------------

  /**
   * What `action` would end although nothing registered it: programs in this person's terminals, and at a restart or
   * shutdown the virtual machines, which go on after a log out, and other people's work. Not knowing counts as one of them: the person is asked.
   */
  async _programs(action) {
    const all = action !== "logout";
    const [programs, machines, people] = await Promise.all([this._terminalPrograms(), all ? this._virtualMachines() : [], all ? this._otherPeople() : []]);
    return [...programs, ...machines, ...people];
  }

  /** Other people's sessions tell each other nothing, but logind lists the shutdown lock each one holds while it is busy. */
  async _otherPeople(uid = os.userInfo().uid) {
    if (!isPersonUid(uid)) return []; // the login screen has a question of its own and can't show this one
    let locks = null;
    try {
      locks = await this._soon(async () => (this.login ? this.login : await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager")).ListInhibitors());
    } catch (error) { this.log.warn("SessionEnd: other people's work is not known; asking", { error: error?.message }); }
    return othersHaveWork(locks, uid) ? [{ ...OTHER_PERSON }] : [];
  }

  /** `read` within the time a question may take. */
  async _soon(read) {
    let timer;
    try {
      return await Promise.race([read(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("no answer")), PROGRAMS_WAIT_MS); })]);
    } finally { clearTimeout(timer); }
  }

  async _terminalPrograms() {
    const terminals = await Promise.resolve().then(() => this.appServer.getService("PtySessionService")).catch(() => null);
    if (!terminals?.runningPrograms) return []; // no terminals here (the login screen)
    const activity = (id, name = "") => running("terminal", id, TERMINAL_APP, name, UNKNOWN_PROGRAM);
    try {
      return (await this._soon(() => terminals.runningPrograms({ uid: os.userInfo().uid }))).map((item) => activity(item.sessionId, item.program));
    } catch (error) {
      this.log.warn("SessionEnd: what runs in the terminals is not known; asking", { error: error?.message });
      return [activity("unknown")];
    }
  }

  /**
   * Incus is asked itself, because it runs machines also while Machines is closed. It shuts them down with the computer and
   * cuts off those that take too long; one that is not kept is erased, disk included.
   */
  async _virtualMachines() {
    const incus = (this.incus ||= new IncusProvider());
    const activity = (id, name = "", more = {}) => ({ ...running("machine", id, MACHINES_APP, name, UNKNOWN_MACHINE), ...more });
    try {
      if (!await incus.isDaemonRunning()) return [];
      return (await this._soon(() => incus.listInstancesStrict()))
        .filter((item) => item.type === "virtual-machine" && ["Running", "Frozen"].includes(item.status))
        .map((item) => activity(item.name, item.name, item.ephemeral ? { erased: true } : {}));
    } catch (error) {
      // This account may not use virtual machines, or nothing answers there: there is none of theirs to name.
      if (["EACCES", "EPERM", "ENOENT", "ECONNREFUSED"].includes(error?.code) || error?.statusCode === 403) return [];
      this.log.warn("SessionEnd: which virtual machines run is not known; asking", { error: error?.message });
      return [activity("unknown")];
    }
  }

  /** "When these finish" waits for these programs too: registered until a look finds them gone. */
  _follow(programs, action) {
    this._followAction = action;
    this._followed ||= new Map();
    for (const { id, app, label, kind, policy } of programs) {
      if (kind === "unsaved") continue; // another person's: registered here it would hold a lock of ours over theirs
      this._followed.set(id, label);
      this.registry.register({ id, app, label, kind, policy });
    }
    if (!this._followed.size || this._followTimer) return;
    const look = async () => {
      const now = new Map((await this._programs(this._followAction)).map((program) => [program.id, program.label]));
      this._followTimer = null;
      for (const [id, label] of this._followed) {
        if (now.has(`${id.split(":")[0]}:unknown`) || now.get(id) === label) continue;
        this._followed.delete(id);
        this.registry.release(id);
      }
      if (this._followed.size) arm();
    };
    const arm = () => { this._followTimer = setTimeout(look, this.programsPollMs || PROGRAMS_POLL_MS); this._followTimer.unref?.(); };
    arm();
  }

  _unfollow() {
    clearTimeout(this._followTimer);
    this._followTimer = null;
    const ids = [...(this._followed?.keys() || [])];
    this._followed?.clear();
    for (const id of ids) this.registry.release(id);
  }

  async _askScheduled(schedule) {
    await this._forgetStopped();
    return this._open(schedule.action, { origin: "scheduled", reason: "unsaved", programs: await this._programs(schedule.action) });
  }

  /** The time has come. A program started since "when these finish" was chosen is asked about, not ended. */
  async _fireScheduled(schedule) {
    await this._forgetStopped();
    const agreed = new Set(schedule.waitFor.map(keyOf));
    const programs = await this._programs(schedule.action);
    if (programs.some((program) => !agreed.has(keyOf(program)))) return this._open(schedule.action, { origin: "scheduled", reason: "unsaved", programs });
    return this._perform(schedule.action, { origin: `scheduled:${schedule.origin}` });
  }

  _askWindow(request, activity) {
    return new Promise((resolve) => {
      let timer = null;
      const finish = (outcome) => { clearTimeout(timer); off(); request.step = null; resolve(outcome); };
      const wait = (ms, outcome) => { clearTimeout(timer); timer = setTimeout(() => finish(outcome), ms); timer.unref?.(); };
      // Its window went away or everything was saved meanwhile: nothing left to ask.
      const off = this.registry.onChange((event) => {
        if (event.type !== "released" || event.activity.id !== activity.id) return;
        // While it is saving the window answers itself, unless it is gone (a crash). One that said it closes was settled by its own question.
        if (!request.step?.asking || request.step.leaving) finish("settled");
        else if (event.outcome === "expired") finish("gone");
      });
      request.step = {
        activityId: activity.id,
        asking: false,
        leaving: false,
        answer: (phase) => {
          if (phase === "leaving") {
            Object.assign(request.step, { asking: true, leaving: true });
            if (!this.registry.has(activity.id)) return finish("settled"); // nothing unsaved in it any more
            wait(this.reviewLeavingMs || REVIEW_LEAVING_MS, "cancelled");
          } else if (phase === "asking") {
            if (request.step.leaving) return;
            request.step.asking = true;
            wait(Math.max(1000, REQUEST_TTL_MS - (Date.now() - request.createdAt)), "cancelled");
          } else finish(phase === "settled" || phase === "declined" ? phase : "cancelled");
        },
      };
      wait(this.reviewAckMs || REVIEW_ACK_MS, "unanswered");
      this.io()?.emit("session-end:review", { requestId: request.requestId, activityId: activity.id, action: request.action });
    });
  }

  async _cancelRequest(request) {
    request.saving = null;
    // Not through decide(): after ten minutes without an answer it calls the request gone.
    if (this.requests.has(request.requestId)) await this._carryOut(request, "cancel");
  }

  _request(requestId) {
    const request = this.requests.get(String(requestId));
    if (!request || Date.now() - request.createdAt > REQUEST_TTL_MS) throw Object.assign(new Error("That logout, restart or shutdown request is no longer open."), { code: "NOT_FOUND" });
    return request;
  }

  /** App ids -> their names, for the dialog and the Assistant. */
  async _named(groups) {
    let apps = [];
    try { apps = await (await this.appServer.getService("DesktopAppRegistryService")).getApps(); } catch { /* ids only */ }
    const names = new Map((Array.isArray(apps) ? apps : []).map((app) => [app.id, app.name]));
    return groups.map((group) => ({ ...group, appName: names.get(group.app) || group.app }));
  }

  _requestView(request) {
    return { requestId: request.requestId, action: request.action, origin: request.origin, reason: request.reason, groups: this._openGroups(request) };
  }

  async _performWith(request) {
    this.inhibitor.release();
    this.log.info("SessionEnd: performing", { action: request.action, origin: request.origin });
    if (request.action !== "suspend") await this.lastChanges();
    return request.perform();
  }

  async _perform(action, { origin }) {
    // Our own request has been answered: don't delay it with our own inhibitor.
    this.inhibitor.release();
    this.log.info("SessionEnd: performing", { action, origin });
    const session = await this.appServer.getService("DesktopSessionService");
    return session.performAction(action);
  }

  /**
   * The delay inhibitor follows "something is busy", off the hot path: taking it spawns
   * systemd-inhibit (~1-2 ms on the dev VM, measured 2026-12-06), so a short Assistant turn must
   * not pay that each time. It is taken once work has been busy for INHIBIT_AFTER_MS and kept for
   * INHIBIT_LINGER_MS after the last activity ends, so back-to-back turns reuse it. A shutdown
   * in the first second of a job is not delayed; that work had nothing to save yet.
   */
  _activitiesChanged() {
    const busy = this.registry.size() > 0;
    const { takeAfterMs = INHIBIT_AFTER_MS, lingerMs = INHIBIT_LINGER_MS } = this.inhibitorTiming || {};
    if (busy) {
      clearTimeout(this._inhibitRelease); this._inhibitRelease = null;
      if (!this.inhibitor.held() && !this._inhibitTake) {
        const take = () => {
          this._inhibitTake = null;
          if (this.registry.size() && this.inhibitor.take("Saving work before shutdown")) this._watchPrepare().catch(() => {});
        };
        if (takeAfterMs > 0) { this._inhibitTake = setTimeout(take, takeAfterMs); this._inhibitTake.unref?.(); } else take();
      }
    } else {
      clearTimeout(this._inhibitTake); this._inhibitTake = null;
      this.inhibitor.allowRetry();
      if (this.inhibitor.held() && !this._inhibitRelease) {
        const release = () => { this._inhibitRelease = null; if (!this.registry.size()) this.inhibitor.release(); };
        if (lingerMs > 0) { this._inhibitRelease = setTimeout(release, lingerMs); this._inhibitRelease.unref?.(); } else release();
      }
    }
    this.io()?.emit("session-end:activities", { count: this.registry.size() });
  }

  /** PrepareForShutdown(true): let owners save, then release the delay lock. */
  async _watchPrepare() {
    if (this._prepareWatch) return;
    this._prepareWatch = holdBus(systemBus, async (bus) => {
      bus.on("message", (msg) => {
        if (msg.interface !== "org.freedesktop.login1.Manager" || msg.member !== "PrepareForShutdown" || msg.body?.[0] !== true) return;
        this._prepare().catch((error) => this.log.warn("SessionEnd: preparing for shutdown failed", { error: error?.message }));
      });
      await bus.call(new dbus.Message({
        destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s",
        body: ["type='signal',sender='org.freedesktop.login1',interface='org.freedesktop.login1.Manager',member='PrepareForShutdown'"],
      }));
    }, { name: "session end" });
    await this._prepareWatch.ready;
  }

  async _prepare() {
    if (!this.inhibitor.held()) return;
    this.log.info("SessionEnd: shutdown requested from outside the desktop; saving", { activities: this.registry.size() });
    this.appServer?.getEventManager?.()?.local?.emit?.("session-end:preparing", { activities: this.registry.list() });
    this.io()?.emit("session-end:preparing", { count: this.registry.size() });
    const hooks = [...this.prepareHooks].map((fn) => Promise.resolve().then(fn).catch(() => {}));
    await Promise.race([Promise.all(hooks), new Promise((resolve) => setTimeout(resolve, PREPARE_BUDGET_MS).unref?.())]);
    this.inhibitor.release();
  }

  /** This session's own user (the runtime runs as them): resolved without a request context. */
  async _schedulePath() {
    if (this._path) return this._path;
    const osConfig = await this.appServer.getService("OSConfigurationService");
    let dir;
    try { dir = osConfig.getCurrentUserConfigDir(); } catch {
      const info = os.userInfo();
      dir = osConfig.getCurrentUserConfigDir({ uid: info.uid, gid: info.gid, username: info.username, home: info.homedir });
    }
    return (this._path = path.join(dir, "session-end-schedule.json"));
  }

  async _saveSchedule(schedule) {
    await writeJsonAtomic(await this._schedulePath(), schedule);
  }

  /** The visible indicator: one notification, replaced as the schedule moves, with Cancel. */
  async _scheduleChanged(schedule, event) {
    if (!schedule) this._unfollow();
    this.io()?.emit("session-end:schedule", schedule ? { ...schedule, remaining: this.scheduler.remaining() } : null);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    if (!notifications) return;
    if (!schedule || schedule.state === "asking") {
      this._dismiss(notifications, INDICATOR_ID);
      return;
    }
    if (event.type === "progress" && this._lastIndicator === this._indicatorKey(schedule)) return;
    this._lastIndicator = this._indicatorKey(schedule);
    const t = await this._translator();
    const word = t(ACTION_WORDS[schedule.action]);
    const remaining = this.scheduler.remaining().length;
    let title;
    let text;
    if (schedule.state === "notice") {
      title = t("{action} in 60 seconds").replace("{action}", word);
      const failed = schedule.failed.map((f) => f.label);
      text = [
        schedule.deadlineReached ? t("The time limit was reached.") : t("Everything it waited for has finished."),
        failed.length ? t("These did not finish successfully: {list}").replace("{list}", failed.join(", ")) : "",
      ].filter(Boolean).join(" ");
    } else {
      title = t("{action} scheduled after {count} tasks").replace("{action}", word).replace("{count}", String(remaining));
      text = schedule.waitFor.filter((w) => this.registry.has(w.id)).map((w) => w.label).slice(0, 5).join(", ");
      if (schedule.deadlineAt) text += `${text ? " · " : ""}${t("At the latest at {time}").replace("{time}", new Date(schedule.deadlineAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}`;
    }
    this._dismiss(notifications, INDICATOR_ID);
    await notifications.addNotification({
      id: INDICATOR_ID,
      title, text,
      appName: t("Session"),
      appId: "org.appmage.Settings",
      category: "session-end",
      urgency: schedule.state === "notice" ? "critical" : "normal",
      persistent: true,
      silent: schedule.state !== "notice",
      actions: [{ id: "cancel", label: t("Cancel"), rpc: "SessionEndRpc.cancelSchedule", params: {} }],
    });
  }

  _indicatorKey(schedule) {
    return `${schedule.id}|${schedule.state}|${this.scheduler.remaining().length}|${schedule.failed.length}`;
  }

  async _translator() { return serverText(this.appServer); }
}
