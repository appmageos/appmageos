// SessionEndService: one place where anything still busy is known when the person
// logs out, restarts or shuts down, and the gate every logout / restart / shutdown from our UI,
// shortcuts and the Assistant goes through.
//
// - Activities: apps and services register what is busy (see desktop/SessionEnd.js). In-process
//   services call register()/release() directly; apps use SessionEndRpc, bound to their
//   connection so a dead app's activities go with it.
// - The gate: DesktopSessionService.requestAction asks begin(). Nothing registered -> it proceeds
//   with no dialog. Otherwise a request is opened and the desktop shows one dialog (claimed by one
//   desktop surface) listing the activities by app: Cancel (nothing happens), Do it anyway, or
//   When these finish (EndScheduler, with an optional deadline).
// - Shutdowns from elsewhere (power button, systemctl, another tool): while activities exist a
//   logind delay inhibitor is held (never a block lock); on PrepareForShutdown(true) owners get
//   `session-end:preparing` and the lock is released within the delay budget.
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { BaseService, writeJsonAtomic, readJsonSafe } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ActivityRegistry, EndScheduler, ShutdownInhibitor, normalizeAction } from "../desktop/SessionEnd.js";
import { serverText } from "../desktop/serverText.js";

const REQUEST_TTL_MS = 10 * 60 * 1000;
const PREPARE_BUDGET_MS = 2500;
const INHIBIT_AFTER_MS = 1000;
const INHIBIT_LINGER_MS = 30_000;
const INDICATOR_ID = "session-end-schedule";
const ACTION_WORDS = { logout: "Log out", reboot: "Restart", poweroff: "Shut down" };

export default class SessionEndService extends BaseService {
  async initialize() {
    this.registry = new ActivityRegistry();
    this.requests = new Map(); // requestId -> { requestId, action, origin, createdAt, claimedBy }
    this.prepareHooks = new Set();
    this.inhibitor = new ShutdownInhibitor({
      // Not in unit tests: no logind there.
      spawn: process.env.APPMAGE_TEST_ENV === "1" ? null : (argv) => spawn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "ignore"] }),
      log: this.log,
    });
    this.registry.onChange((event) => this._activitiesChanged(event));
    this.scheduler = new EndScheduler({
      registry: this.registry,
      save: (schedule) => this._saveSchedule(schedule),
      onState: (schedule, event) => this._scheduleChanged(schedule, event),
      fire: (schedule) => this._perform(schedule.action, { origin: `scheduled:${schedule.origin}` }),
      ask: (schedule) => this._open(schedule.action, { origin: "scheduled", reason: "unsaved" }),
    });
    // The greeter has no schedule; a failure here never stops the service.
    try {
      const stored = await readJsonSafe(await this._schedulePath(), null);
      if (stored) await this.scheduler.restore(stored);
    } catch (error) { this.log.warn("SessionEnd: stored schedule unavailable", { error: error?.message }); }
  }

  // ---- activities --------------------------------------------------------------------------

  register(activity, options) { return this.registry.register(activity, options); }
  update(id, patch, options) { return this.registry.update(id, patch, options); }
  release(id, options) { return this.registry.release(id, options); }
  releaseOwner(owner) { return this.registry.releaseOwner(owner); }
  list() { return this.registry.list(); }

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
   * Asked before a logout / restart / shutdown. Nothing busy -> { proceed: true }. Otherwise the
   * desktop asks the person and the action happens only on their answer.
   */
  async begin(action, { origin = "desktop" } = {}) {
    const normalized = normalizeAction(action);
    if (!normalized) return { proceed: true };
    if (!this.registry.size()) return { proceed: true };
    const request = this._open(normalized, { origin });
    return {
      proceed: false,
      code: "SESSION_END_BUSY",
      requestId: request.requestId,
      action: normalized,
      groups: await this._named(this.registry.groups()),
      message: "Some work is still going on. The person was asked on screen whether to cancel, do it anyway, or do it when that work finishes; nothing happens until they answer.",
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
    if (request.claimedBy && request.claimedBy !== claimant) return { claimed: false };
    request.claimedBy = claimant || "desktop";
    return { claimed: true, request: { ...this._requestView(request), groups: await this._named(this.registry.groups()) } };
  }

  /** The person's answer: "cancel", "now" or "when-done" (with an optional deadline). */
  async decide(requestId, decision, { deadlineMs = null, deadlineAt = null } = {}) {
    const request = this._request(requestId);
    this.requests.delete(request.requestId);
    this.io()?.emit("session-end:closed", { requestId: request.requestId, decision });
    if (decision === "cancel") {
      // A question raised by the schedule (unsaved work) cancels the schedule too.
      if (request.origin === "scheduled") await this.scheduler.cancel("cancelled");
      return { ok: true, decision: "cancel", performed: false };
    }
    if (decision === "now") {
      await this.scheduler.cancel("replaced");
      const result = await this._perform(request.action, { origin: request.origin });
      return { ok: true, decision: "now", performed: true, result };
    }
    if (decision === "when-done" && request.action === "suspend") {
      throw Object.assign(new Error("Suspend is done now or cancelled."), { code: "INVALID_PARAMS" });
    }
    if (decision === "when-done") {
      const schedule = await this.scheduler.set(request.action, { deadlineMs, deadlineAt, origin: request.origin });
      return { ok: true, decision: "when-done", schedule };
    }
    throw Object.assign(new Error("The decision is cancel, now or when-done."), { code: "INVALID_PARAMS" });
  }

  /** The Assistant (or anyone allowed) schedules directly: "restart when the downloads finish". */
  async schedule(action, { deadlineMs = null, deadlineAt = null, origin = "assistant" } = {}) {
    if (!normalizeAction(action)) throw Object.assign(new Error("The action is logout, reboot or poweroff."), { code: "INVALID_PARAMS" });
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

  // ---- internals ---------------------------------------------------------------------------

  io() { return this.appServer?.io || null; }

  _open(action, { origin, reason = null }) {
    for (const [id, existing] of this.requests) if (Date.now() - existing.createdAt > REQUEST_TTL_MS) this.requests.delete(id);
    const request = { requestId: `se-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, action, origin: String(origin || "desktop").slice(0, 40), reason, createdAt: Date.now(), claimedBy: null };
    this.requests.set(request.requestId, request);
    this.io()?.emit("session-end:confirm", this._requestView(request));
    return request;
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
    return { requestId: request.requestId, action: request.action, origin: request.origin, reason: request.reason, groups: this.registry.groups() };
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
    this._prepareWatch = true;
    let bus = null;
    try {
      const { default: dbus } = await import("../helpers/dbus.js");
      bus = dbus.systemBus();
      bus.on("message", (msg) => {
        if (msg.interface !== "org.freedesktop.login1.Manager" || msg.member !== "PrepareForShutdown" || msg.body?.[0] !== true) return;
        this._prepare().catch((error) => this.log.warn("SessionEnd: preparing for shutdown failed", { error: error?.message }));
      });
      await bus.call(new dbus.Message({
        destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s",
        body: ["type='signal',sender='org.freedesktop.login1',interface='org.freedesktop.login1.Manager',member='PrepareForShutdown'"],
      }));
    } catch (error) {
      this._prepareWatch = false;
      // Tried again at the next save: a connection left open here would add up.
      const { closeBus } = await import("../helpers/system-bus.js");
      closeBus(bus);
      this.log.warn("SessionEnd: cannot watch for shutdown", { error: error?.message });
    }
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
    this.io()?.emit("session-end:schedule", schedule ? { ...schedule, remaining: this.scheduler.remaining() } : null);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    if (!notifications) return;
    if (!schedule || schedule.state === "asking") {
      if (notifications.listNotifications?.().some((n) => String(n.id) === INDICATOR_ID)) notifications.dismissNotification(INDICATOR_ID);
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
    if (notifications.listNotifications?.().some((n) => String(n.id) === INDICATOR_ID)) notifications.dismissNotification(INDICATOR_ID);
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
