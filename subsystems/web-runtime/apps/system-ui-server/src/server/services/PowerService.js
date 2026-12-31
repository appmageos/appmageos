// Power for the person's session: power mode (power-profiles-daemon), the idle timers,
// automatic suspend, the lid and the power button, keep-awake during remote sessions, Allow suspend
// and low battery. The rules are plain functions in desktop/PowerPolicy.js; this applies them.
// Design: project/docs/architecture/design/subsystems/power/power-management.md
//
// Where it acts, and why there:
// - logind inhibitors and power-profiles-daemon changes need an active-session polkit subject. This
//   server is a system unit with no logind session (polkit refuses it: "Access denied", test laptop
//   2026-12-16), so they run in the person's systemd user manager: transient user units
//   (appmage-power-keep-awake, appmage-power-buttons, appmage-idle, appmage-sleep-lock) and
//   `powerprofilesctl`.
// - Reading (UPower, logind, systemd, power-profiles-daemon) is plain D-Bus from here.
// - Nothing here needs root: logind's own handling is never rewritten. The session takes the lid and
//   the power button over (handle-* block inhibitors) only when the person's choice differs from
//   what logind already does, or while a remote session keeps the computer awake.
import os from "node:os";
import path from "node:path";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { systemInterface } from "../helpers/system-bus.js";
import { machineEnvironment } from "../helpers/availability.js";
import { changeWayfireIni } from "../desktop/WayfireIni.js";
import { serverText } from "../desktop/serverText.js";
import { anyChanged, notInForce } from "../helpers/settings-apply.js";
import { rootReason } from "../helpers/root-refusal.js";
import {
  POWER_PROFILES, allowSuspend, blockingInhibitors, buttonTakeover, fromLogind, idleConfig, keepAwake, lidAction,
  lowBattery, powerButtonAction, presentingSettings, powerIni, powerSettings, profilesOf, remoteSessionCount, sleepLockConfig, suspendDefault, takeoverWhat,
} from "../desktop/PowerPolicy.js";
import { isOwnScreen } from "../../client/core/DisplayArrangement.js";

const GROUP = "power";
const POLL_MS = 10_000;
// How long the programs that lock may wait for the compositor after the sign-in, and how often they are looked at.
const LOCK_START_MS = 30_000;
const LOCK_CHECK_MS = 60_000;
const LOCK_KEYS = ["lockAfterScreenOff", "screenOffMinutes"];
/** How long presentation mode lasts when no other display is connected whose unplugging would end it. */
const PRESENT_ALONE_MS = 2 * 60 * 60 * 1000;
const UNITS = Object.freeze({ keepAwake: "appmage-power-keep-awake", buttons: "appmage-power-buttons", idle: "appmage-idle", sleepLock: "appmage-sleep-lock" });
const LOGIN1 = ["org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager"];
const UPOWER = ["org.freedesktop.UPower", "/org/freedesktop/UPower", "org.freedesktop.UPower"];
const PPD = ["org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles", "org.freedesktop.UPower.PowerProfiles"];
const SYSTEMD = ["org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager"];

const plain = (value) => (value && typeof value === "object" && "value" in value && "signature" in value ? plain(value.value) : value);

/** System-bus access in one place, so tests replace it whole. */
class SystemBus {
  iface(service, objectPath, name) { return systemInterface(service, objectPath, name); }
  async getAll(service, objectPath, name) {
    const props = await this.iface(service, objectPath, "org.freedesktop.DBus.Properties");
    const all = await props.GetAll(name);
    return Object.fromEntries(Object.entries(all || {}).map(([k, v]) => [k, plain(v)]));
  }
  async call(service, objectPath, name, method, ...args) {
    return (await this.iface(service, objectPath, name))[method](...args);
  }
  async onChange(service, objectPath, name, fn) {
    const props = await this.iface(service, objectPath, "org.freedesktop.DBus.Properties");
    const handler = (iface, changed) => { if (iface === name) fn(Object.fromEntries(Object.entries(changed || {}).map(([k, v]) => [k, plain(v)]))); };
    props.on("PropertiesChanged", handler);
    return () => props.off?.("PropertiesChanged", handler);
  }
}

/** The machine facts the policy needs: virtualization, displays, backlight. */
async function detectMachine({ sysRoot = "/sys" } = {}) {
  let environment = await machineEnvironment();
  // The facts of this boot may not be written yet; without them a virtual machine would count as a real computer.
  for (let tries = 0; environment.kind === "unknown" && tries < 5; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    environment = await machineEnvironment();
  }
  const virtualization = ["vm", "container"].includes(environment.kind) ? environment.technology : "none";
  let connectedOutputs = 0;
  for (const entry of await readdir(`${sysRoot}/class/drm`).catch(() => [])) {
    if (!/^card\d+-/u.test(entry)) continue;
    const status = await readFile(`${sysRoot}/class/drm/${entry}/status`, "utf8").catch(() => "");
    if (status.trim() === "connected") connectedOutputs++;
  }
  const hasBacklight = (await readdir(`${sysRoot}/class/backlight`).catch(() => [])).length > 0;
  return { kind: environment.kind, virtualization, connectedOutputs, hasBacklight };
}

const RETRY_LOCK_MS = 3 * 60_000;
const LOW_BATTERY_NOTICE = "battery-low";

export default class PowerService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    const deps = config.deps || {};
    this.systemBus = deps.systemBus || new SystemBus();
    this.detect = deps.detectMachine || detectMachine;
    this.runUser = deps.runUser || null; // (program and arguments) -> { success, stdout, stderr }
    this.desktopUser = deps.desktopUser ?? null;
    this.idleConfPath = deps.idleConfPath || null;
    this.pollMs = deps.pollMs ?? POLL_MS;
    this.now = deps.now || Date.now;
    this.settleMs = deps.settleMs ?? 700; // how long a program that can't run may take to end
    this.startedAt = this.lockCheckedAt = this.now();
    this.lockTried = this.lockSaid = false;
    this.machine = null;
    this.remoteSessions = 0;
    this.lid = { present: false, closed: false };
    this.onBattery = false;
    this.logind = {};
    this.presenting = false;
    this.presentingEndsAt = null; // on the clock of this process, which nobody can set
    this.presentMs = deps.presentMs ?? PRESENT_ALONE_MS;
    this.held = { keepAwake: false, buttons: "" }; // what this session asked for
    this.refused = new Map(); // unit -> when it was tried last: no lock, so logind goes on deciding there
    this.idleHolds = new Set();
    this.idle = { available: null, config: undefined };
    this.sleepLock = undefined; // the config its holder runs with; null: the person turned it off
    this.lowState = {};
    this.stops = [];
    this._queue = Promise.resolve();
  }

  async initialize() {
    this.config = await this.appServer.getService("OSConfigurationService");
    if (this.desktopUser === null) {
      let info = null;
      try { info = os.userInfo(); } catch { /* unknown: not a desktop user */ }
      // uid range: the live session keeps its own rule: an install that runs must not be put to sleep
      this.desktopUser = Boolean(info && info.uid >= 1000 && info.username !== "greeter");
    }
    this.stops.push(this.config.appliesSettings(GROUP, (settings, { previous }) => this.applySettings(settings, previous)));
    // Off the boot path: D-Bus reads and user-unit starts happen after the socket is up.
    this.machineReady = Promise.resolve().then(() => this.detect()).then((machine) => {
      this.machine = machine;
      if (machine?.kind === "unknown") this.log.warn("Power: this boot's machine facts are missing; treated as a real computer");
    })
      .catch((error) => this.log.warn("Power: machine not detected", { error: error?.message }));
    this.ready = this._start().catch((error) => this.log.warn("Power: start failed", { error: error?.message }));
  }

  async onServerStop() { this.destroy(); }

  destroy() {
    clearTimeout(this._presentTimer);
    clearInterval(this._timer);
    for (const stop of this.stops.splice(0)) { try { stop?.(); } catch { /* gone */ } }
  }

  async _start() {
    this.startedAt = this.now();
    await this.machineReady;
    await this._readLogind();
    await this._readUpower();
    await this._pollRemote();
    if (!this.desktopUser) return;
    // One left by a server that stopped: a presentation does not outlive it.
    await this._release(UNITS.keepAwake);
    await this.reconcile("start");
    await this._watch();
    if (this.lid.closed) this._showLid();
    if (this.pollMs > 0) {
      this._timer = setInterval(() => this._tick().catch((error) => this.log.debug?.("Power: poll failed", { error: error?.message })), this.pollMs);
      this._timer.unref?.();
    }
  }

  async _watch() {
    const watch = async (target, fn) => {
      try { this.stops.push(await this.systemBus.onChange(...target, fn)); } catch (error) { this.log.debug?.("Power: no change signal", { service: target[0], error: error?.message }); }
    };
    await watch(UPOWER, (changed) => {
      const wasClosed = this.lid.closed;
      if ("LidIsClosed" in changed) this.lid.closed = Boolean(changed.LidIsClosed);
      if ("LidIsPresent" in changed) this.lid.present = Boolean(changed.LidIsPresent);
      const sourceChanged = "OnBattery" in changed && Boolean(changed.OnBattery) !== this.onBattery;
      if ("OnBattery" in changed) this.onBattery = Boolean(changed.OnBattery);
      if (sourceChanged) {
        this.reconcile("power-source").catch(() => {});
        this._checkBattery().catch((error) => this.log.debug?.("Power: battery not read", { error: error?.message }));
        // Feedback sound for the charger (off unless feedback sounds are on).
        Promise.resolve(this.appServer.getService("AudioEngineService"))
          .then((audio) => audio?.playEvent?.(this.onBattery ? "power-unplug" : "power-plug"))
          .catch((error) => this.log.debug?.("Power: charger sound not played", { error: error?.message }));
      }
      if (wasClosed !== this.lid.closed) this._showLid();
      if (!wasClosed && this.lid.closed) this.lidClosed().catch((error) => this.log.warn("Power: lid action failed", { error: error?.message }));
    });
    await watch(PPD, () => this._emitState());
  }

  async _tick() {
    const before = this.remoteSessions;
    await this._pollRemote();
    if (before !== this.remoteSessions) await this.reconcile("remote-sessions");
    // The person may have signed in at the computer since, or logind did not answer in time.
    else if ([...this.refused.values()].some((at) => this.now() - at >= RETRY_LOCK_MS)) await this.reconcile("lock-retry");
    else if (this.sleepLock === undefined && this.idle.available) await this.reconcile("lock-before-sleep");
    await this._checkLock();
    await this._checkBattery();
  }

  // ---- reading the machine -------------------------------------------------------------------

  async _readLogind() {
    try {
      const all = await this.systemBus.getAll(...LOGIN1);
      this.logind = { HandleLidSwitch: all.HandleLidSwitch, HandleLidSwitchExternalPower: all.HandleLidSwitchExternalPower, HandlePowerKey: all.HandlePowerKey, Docked: Boolean(all.Docked) };
    } catch (error) { this.log.debug?.("Power: logind unreadable", { error: error?.message }); }
  }

  async _readUpower() {
    try {
      const all = await this.systemBus.getAll(...UPOWER);
      this.lid = { present: Boolean(all.LidIsPresent), closed: Boolean(all.LidIsClosed) };
      this.onBattery = Boolean(all.OnBattery);
    } catch (error) { this.log.debug?.("Power: UPower unreadable", { error: error?.message }); }
  }

  /** Remote sessions connected now; an error when systemd doesn't say. */
  async countRemoteSessions() {
    return remoteSessionCount(await this.systemBus.call(...SYSTEMD, "ListUnitsByPatterns", ["active", "activating", "reloading"], ["appmage-remote-media@*.service"]));
  }

  async _pollRemote() {
    try {
      this.remoteSessions = await this.countRemoteSessions();
    } catch (error) { this.log.debug?.("Power: remote sessions unreadable", { error: error?.message }); }
    return this.remoteSessions;
  }

  async _battery() {
    const metrics = await this.appServer.getService("SystemMetricsService").catch(() => null);
    const state = metrics?.getPowerState?.() || {};
    return { ...(state.battery || {}), onBattery: this.onBattery || (state.externalPower?.available ? !state.externalPower.online : false) };
  }

  /** Runs fn as the session's own user: a key press or an idle timer arrives outside any request. */
  asOwner(fn) {
    return this.config?.runAsSessionOwner ? this.config.runAsSessionOwner(fn) : fn();
  }

  async settings() {
    const stored = await Promise.resolve().then(() => this.asOwner(() => this.config.getSettings(GROUP))).catch(() => ({}));
    return powerSettings(stored);
  }

  suspendDetection() {
    return suspendDefault(this.machine || { virtualization: "none", connectedOutputs: 1 });
  }

  async suspendPolicy(settings = null) {
    if (this.machineReady) await this.machineReady;
    // Before login (the login screen's runtime) no person's Allow suspend applies: the machine's
    // default decides (off on a virtual machine or with no display).
    if (this.desktopUser === false) return allowSuspend({}, this.suspendDetection());
    return allowSuspend(settings || await this.settings(), this.suspendDetection());
  }

  /**
   * Before login only: what keeps the login screen from suspending. A connected remote session, or a
   * person's session holding a sleep block inhibitor (keep-awake, a copy...), wins over the login
   * screen; its runtime may run as root, which logind would let through, so this is the guard.
   */
  async loginScreenHold() {
    if (this.desktopUser !== false) return null;
    if (await this._pollRemote() > 0) return "remote-session";
    let list = [];
    try { list = await this.systemBus.call(...LOGIN1, "ListInhibitors"); } catch { return null; }
    // uid range: what a person's programs hold
    const held = (list || []).some(([what, , , mode, uid]) => mode === "block" && String(what).split(":").includes("sleep") && Number(uid) >= 1000);
    return held ? "inhibited" : null;
  }

  // ---- applying ------------------------------------------------------------------------------

  /** One change at a time: settings, the power source and remote sessions all land here. */
  reconcile(reason = "change") {
    const run = this._queue.then(() => this._reconcile(reason));
    this._queue = run.catch(() => {});
    return run;
  }

  /** The person changed a setting: brought into force, or an error that names the part that was not. */
  async applySettings(settings, previous) {
    const again = await this._lockInForce(settings) === false;
    if (again) this._startLockAgain(); // one that ended
    const done = await this.reconcile("settings");
    if (!done) return;
    const locks = powerSettings(settings).lockAfterScreenOff && anyChanged(settings, previous, LOCK_KEYS);
    if (again || locks) {
      // A program that can't run ends at once: looked at after a moment, not in the one in which it started.
      await new Promise((resolve) => setTimeout(resolve, this.settleMs));
      if (await this._lockInForce(settings) === false) done.problem = "LOCK_NOT_IN_FORCE";
    }
    if (this.refused.has(UNITS.buttons) && anyChanged(settings, previous, ["lidOnBattery", "lidOnAc"]) && this._lid(settings).locks === false) throw notInForce("LID_DOES_NOT_LOCK", "logind refused the lid lock");
    // A change of something else is in force although the lock is not: that is told by itself.
    if (done.problem === "LOCK_NOT_IN_FORCE" && !anyChanged(settings, previous, LOCK_KEYS)) await this._sayLock();
    else if (done.problem) throw notInForce(done.problem, "Power: a part of the change was not taken over");
    // Without a seat the lid and the buttons stay with logind; that is told only when their setting was changed.
    if (this.refused.has(UNITS.buttons) && anyChanged(settings, previous, ["lidOnBattery", "lidOnAc", "powerButton"])) throw notInForce("POWER_BUTTONS_NOT_CHANGED", "logind refused the lid and power button");
  }

  async _reconcile(reason) {
    if (!this.desktopUser) return null;
    const settings = await this.settings();
    const suspend = allowSuspend(settings, this.suspendDetection());
    const remoteHold = keepAwake(settings, { remoteSessions: this.remoteSessions });
    const wantAwake = remoteHold || this.presenting;
    if (wantAwake !== this.held.keepAwake || this.refused.has(UNITS.keepAwake)) {
      if (wantAwake) await this._hold(UNITS.keepAwake, "sleep:idle", this.presenting ? "Presentation mode is on" : "A remote session is connected: keeping this computer awake (Settings > Power)");
      else await this._release(UNITS.keepAwake);
      this.held.keepAwake = wantAwake;
      if (!this.refused.has(UNITS.keepAwake)) this.log.info(`Power: keep-awake ${wantAwake ? "held" : "released"}`, { reason, remoteSessions: this.remoteSessions });
    }
    const what = takeoverWhat(buttonTakeover(settings, { logind: this.logind, onBattery: this.onBattery, suspendAllowed: suspend.allowed, remoteHold, hasLid: this.lid.present }));
    if (what !== this.held.buttons || this.refused.has(UNITS.buttons)) {
      if (what) await this._hold(UNITS.buttons, what, "AppMageOS handles the lid and power button (Settings > Power)");
      else await this._release(UNITS.buttons);
      this.held.buttons = what;
      if (!this.refused.has(UNITS.buttons)) this.log.info("Power: lid and power-button handling", { takenOver: what || "none (logind)", reason });
    }
    const locks = await this._applySleepLock(settings);
    const idles = await this._applyIdle(settings, suspend.allowed);
    const ini = await this._applyIni(this.presenting ? presentingSettings(settings) : settings);
    const notStarted = locks === false || idles === false;
    const unprotected = notStarted && powerSettings(settings).lockAfterScreenOff;
    const problem = unprotected ? "LOCK_NOT_IN_FORCE" : notStarted ? "IDLE_NOT_CHANGED" : ini ? null : "DESKTOP_NOT_CHANGED";
    if (unprotected && reason !== "settings") await this._sayLock();
    this._emitState();
    return { keepAwake: this._keepsAwake(), buttons: this._buttons(), idle: Boolean(this.idle.config), ...(problem ? { problem } : {}) };
  }

  /**
   * Whether the screen really locks by itself, asked of systemd: true, false, or null when the person chose no lock, systemd
   * did not say, or the programs still wait for the compositor shortly after the sign-in. Only "active" counts: a program that
   * can't run stays "activating" (waiting to be started again) for ever.
   */
  async _lockInForce(settings) {
    // A presentation keeps the screen on because the person asked for it: then only the lock before a sleep has to run.
    const chosen = powerSettings(this.presenting ? presentingSettings(settings) : settings);
    if (!this.desktopUser || !chosen.lockAfterScreenOff) return null;
    const units = [UNITS.sleepLock, ...(chosen.screenOffMinutes > 0 ? [UNITS.idle] : [])];
    const answer = await this._user(["systemctl", "--user", "is-active", ...units.map((unit) => `${unit}.service`)]);
    const states = String(answer?.stdout || "").trim().split(/\s+/u).filter(Boolean);
    if (!states.length) return null;
    if (states.length === units.length && states.every((state) => state === "active")) return true;
    return states.includes("activating") && this.now() - this.startedAt < LOCK_START_MS ? null : false;
  }

  /** The person is told once that the screen does not lock by itself, and again only after it did. */
  async _sayLock() {
    if (this.lockSaid) return;
    this.lockSaid = true;
    this.log.error("Power: the screen does not lock by itself");
    await this.config.tellNotApplied?.({ group: GROUP, reason: "LOCK_NOT_IN_FORCE", saved: true });
  }

  /** Once a minute: a lock that ended is started again; when it still does not run at the next poll, the person is told. */
  async _checkLock() {
    if (!this.desktopUser || (!this.lockTried && this.now() - this.lockCheckedAt < LOCK_CHECK_MS)) return;
    this.lockCheckedAt = this.now();
    const settings = await this.settings();
    const locked = await this._lockInForce(settings);
    if (locked === true || !powerSettings(settings).lockAfterScreenOff) { this.lockSaid = false; this.lockTried = false; return; }
    if (locked === null) return; // not known: nothing is said, and what was said stays said
    if (this.lockTried) await this._sayLock();
    this.lockTried = !this.lockTried; // told: from now on it is tried once a minute
    if (this.lockTried) { this._startLockAgain(); await this.reconcile("lock-ended"); }
  }

  _startLockAgain() { this.idle.config = undefined; this.sleepLock = undefined; }

  /** The settings that protect, with the value that works now: null when that is not known. */
  async settingsInForce() {
    const settings = await this.settings();
    const lid = this.refused.has(UNITS.buttons) && this.lid.present ? this._lid(settings).now : null;
    return { lockAfterScreenOff: powerSettings(settings).lockAfterScreenOff ? await this._lockInForce(settings) : false,
      ...(lid ? { lidOnBattery: lid.battery, lidOnAc: lid.ac } : {}) };
  }

  /** What closing the lid really does on each power source, and whether it locks where the person chose that (null: not chosen, or no lid). */
  _lid(settings, suspendAllowed = allowSuspend(settings, this.suspendDetection()).allowed) {
    const own = { battery: fromLogind(this.logind?.HandleLidSwitch), ac: fromLogind(this.logind?.HandleLidSwitchExternalPower || this.logind?.HandleLidSwitch) };
    const chosen = { battery: lidAction(settings, { onBattery: true, suspendAllowed }), ac: lidAction(settings, { onBattery: false, suspendAllowed }) };
    const now = this.refused.has(UNITS.buttons) ? own : chosen;
    const sleepLocks = powerSettings(settings).lockAfterScreenOff;
    const locksWith = (action) => action === "lock" || (action === "suspend" && sleepLocks);
    const wanted = Object.keys(chosen).filter((source) => locksWith(chosen[source]));
    return { now, locks: !this.lid.present || !wanted.length ? null : wanted.every((source) => locksWith(now[source])) };
  }

  _keepsAwake() { return this.held.keepAwake && !this.refused.has(UNITS.keepAwake); }

  _buttons() { return this.refused.has(UNITS.buttons) ? "" : this.held.buttons; }

  async _user(command) {
    if (this.runUser) return this.runUser(command);
    const processes = await this.appServer.getService("OSProcessService");
    return processes.runUserCommand(command, { timeout: 15_000 });
  }

  /**
   * A block lock of logind, held by a user unit. Without a seat (a remote desktop of its own, a
   * container) logind's policy wants an administrator's password for it; nobody at that desktop
   * asked for anything, so it is never asked: --no-ask-password. The unit counts as started only
   * once the lock is held (the command inside says so), so a refused one is seen here. The session
   * goes on without it. systemd-inhibit keeps the address for that from its command, so systemd
   * writes it into the arguments.
   */
  async _hold(unit, what, why) {
    const again = this.refused.has(unit); // said once
    await this._stopUnit(unit); // a refused lock stays refused until logind has given it
    const result = await this._user(["systemd-run", "--user", `--unit=${unit}`, "--collect", "--quiet",
      "--property=Type=notify", "--property=NotifyAccess=all", "--property=TimeoutStartSec=10s", "--",
      "systemd-inhibit", "--no-ask-password", `--what=${what}`, "--mode=block", "--who=AppMageOS", `--why=${why}`,
      "env", "NOTIFY_SOCKET=${NOTIFY_SOCKET}", "systemd-notify", "--ready", "--exec", ";", "sleep", "infinity"]);
    if (result?.success !== false) return void this.refused.delete(unit);
    this.refused.set(unit, this.now());
    if (!again) this.log.warn("Power: lock not taken; the session goes on without it", { unit, what, error: result.error || result.stderr });
  }

  async _release(unit) {
    this.refused.delete(unit);
    await this._stopUnit(unit);
  }

  async _stopUnit(unit) {
    await this._user(["systemctl", "--user", "stop", `${unit}.service`]); // Not running is fine.
  }

  async _swayidle() {
    if (this.idle.available === null) {
      const found = await this._user(["sh", "-c", "command -v swayidle"]);
      this.idle.available = Boolean(found?.success && String(found.stdout || "").trim());
      if (!this.idle.available) this.log.warn("Power: swayidle is not installed; dimming, locking and suspending on idle are unavailable (the screen still turns off)");
    }
    return this.idle.available;
  }

  _idleFolder() {
    return this.idleConfPath ? path.dirname(this.idleConfPath) : path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, "appmage");
  }

  async _idleFile(name, config) {
    const folder = this._idleFolder();
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, name), config, { mode: 0o600 });
    return path.join(folder, name);
  }

  // At login this runs before the compositor answers, and swayidle ends at once then. Without the last
  // two, systemd gives up after five tries in half a second and the screen never locks by itself.
  _swayidleUnit(unit, restart, file) {
    return ["systemd-run", "--user", `--unit=${unit}`, "--collect", "--quiet", `--property=Restart=${restart}`, "--property=RestartSec=2s",
      "--property=StartLimitIntervalSec=0", "--", "swayidle", "-w", "-C", file];
  }

  /**
   * What locks the screen before a sleep. It holds logind's sleep delay from login on. A running one is never stopped
   * or started again, whatever else changes and also when this server starts again; however it ends, systemd starts it
   * again as long as the user manager runs. Only the person's own choice not to lock stops it.
   */
  async _applySleepLock(settings) {
    const config = sleepLockConfig(settings);
    if (config === this.sleepLock) return;
    if (!await this._swayidle()) return config ? false : undefined;
    if (!config) { await this._release(UNITS.sleepLock); this.sleepLock = null; return; }
    const file = await this._idleFile("sleep-lock.conf", config);
    // "active", or "activating" while it waits for the compositor.
    const active = await this._user(["systemctl", "--user", "is-active", `${UNITS.sleepLock}.service`]);
    const running = /^activ/u.test(String(active?.stdout || ""));
    const started = running ? { success: true } : await this._user(this._swayidleUnit(UNITS.sleepLock, "always", file));
    if (started?.success !== false) { this.sleepLock = config; return; }
    this.sleepLock = undefined; // the next poll tries again
    this.log.warn("Power: the lock before sleep is not running", { error: started.error || started.stderr });
    return false;
  }

  async _applyIdle(settings, suspendAllowed) {
    const config = idleConfig(settings, { onBattery: this.onBattery, suspendAllowed, hasBacklight: this.machine?.hasBacklight !== false, presenting: this.presenting });
    if (config === this.idle.config) return;
    const available = await this._swayidle();
    this.idle.config = config;
    if (!available) return config ? false : undefined;
    // The file goes too: appmage-streamd reads from it whether the lock follows the screens (source/monitors.rs).
    if (!config) { await rm(path.join(this._idleFolder(), "idle.conf"), { force: true }); await this._release(UNITS.idle); return; }
    const file = await this._idleFile("idle.conf", config);
    await this._release(UNITS.idle);
    const started = await this._user(this._swayidleUnit(UNITS.idle, "on-failure", file));
    if (started?.success !== false) return;
    this.idle.config = undefined; // the next change tries again
    this.log.warn("Power: dimming and locking on idle is not running", { error: started.error || started.stderr });
    return false;
  }

  async _applyIni(settings) {
    try { return (await this.asOwner(() => changeWayfireIni(this.config, null, (content) => powerIni(content, settings)))) !== null; }
    catch (error) { this.log.warn("Power: wayfire.ini not updated", { error: error?.message }); return false; }
  }

  // ---- state ---------------------------------------------------------------------------------

  async powerModes() {
    try {
      const all = await this.systemBus.getAll(...PPD);
      return { available: true, active: all.ActiveProfile || null, profiles: profilesOf(all.Profiles), degraded: all.PerformanceDegraded || "" };
    } catch (error) {
      return { available: false, active: null, profiles: [], degraded: "", error: error?.message || "power-profiles-daemon is not running" };
    }
  }

  /** Everything the Power panel, os-cfg and the Assistant read. */
  async getState() {
    if (this.ready) await this.ready;
    const settings = await this.settings();
    const suspend = allowSuspend(settings, this.suspendDetection());
    const battery = await this._battery();
    return {
      settings,
      allowSuspend: { allowed: suspend.allowed, chosen: suspend.chosen, reason: suspend.reason, default: suspend.default, defaultReason: suspend.defaultReason },
      machine: { virtualization: this.machine?.virtualization || "none", connectedOutputs: this.machine?.connectedOutputs ?? null, hasBacklight: Boolean(this.machine?.hasBacklight), hasLid: this.lid.present, hasBattery: Boolean(battery.available) },
      lid: { ...this.lid, action: lidAction(settings, { onBattery: this.onBattery, suspendAllowed: suspend.allowed }), handledBy: this._buttons().includes("handle-lid-switch") ? "session" : "logind", ...this._lid(settings, suspend.allowed) },
      powerButton: { action: powerButtonAction(settings, { suspendAllowed: suspend.allowed }), handledBy: this._buttons().includes("handle-power-key") ? "session" : "logind" },
      battery: { available: Boolean(battery.available), percentage: battery.percentage ?? null, charging: Boolean(battery.charging), onBattery: this.onBattery },
      powerMode: await this.powerModes(),
      remote: { sessions: this.remoteSessions, keepAwake: this._keepsAwake() && this.remoteSessions > 0 },
      presentation: this.presenting,
      presentationMinutesLeft: this.presentationMinutesLeft(),
      lock: { chosen: powerSettings(settings).lockAfterScreenOff, inForce: await this._lockInForce(settings) },
      idle: { available: this.idle.available, running: Boolean(this.idle.available && this.idle.config) },
    };
  }

  _emitState() {
    this.appServer?.io?.emit?.("power:state-changed", { at: Date.now() });
    this.appServer?.io?.emit?.("system-controls-changed", { type: "power-settings" });
  }

  // ---- power mode ----------------------------------------------------------------------------

  async setPowerMode(profile) {
    if (!POWER_PROFILES.includes(profile)) throw Object.assign(new Error(`The power mode is one of ${POWER_PROFILES.join(", ")}.`), { code: "INVALID_PARAMS" });
    const before = await this.powerModes();
    if (!before.available) return { ok: false, code: "UNAVAILABLE", error: "power-profiles-daemon is not running." };
    if (!before.profiles.some((p) => p.profile === profile)) return { ok: false, code: "UNSUPPORTED", error: `This computer does not offer ${profile}.`, available: before.profiles.map((p) => p.profile) };
    // Through Root1: power-profiles-daemon lets whoever sits at the computer do it, and this server belongs to no login session.
    let reason = "";
    try { await (await this.appServer.getService("Root1ClientService")).run(["power-mode-set", profile], { timeout: 30_000, domain: "Power mode" }); }
    catch (error) { reason = rootReason(error) || "OperationFailed"; this.log.warn("Power: the mode was not changed", { profile, error: error?.message }); }
    const after = await this.powerModes();
    this._emitState();
    const done = after.active === profile;
    const refused = reason === "NotAuthorized" ? { code: "NOT_AT_THIS_COMPUTER", error: "Only someone using this computer's own screen can change the power mode." }
      : { code: "POWER_MODE_FAILED", error: "The power mode could not be changed." };
    return { ok: done, verified: done, changed: before.active !== after.active, observed: { powerMode: after.active }, ...(done ? {} : refused) };
  }

  // ---- suspend -------------------------------------------------------------------------------

  /**
   * The check every Suspend goes through (menus, power button, lid, Assistant, os-cfg): refused when
   * not allowed; while a remote session is connected the person is warned on screen first (they can
   * go ahead). { proceed: true } or a refusal / pending question.
   */
  async suspendGate({ origin = "desktop", confirmed = false } = {}) {
    const policy = await this.suspendPolicy();
    if (!policy.allowed) {
      return { proceed: false, code: "SUSPEND_NOT_ALLOWED", reason: policy.reason, error: policy.reason === "turned-off"
        ? "Suspend is turned off on this computer (Settings > Power > Allow suspend)."
        : `Suspend is off on this computer by default (${policy.reason === "virtual-machine" ? "a virtual machine" : "no display"}): nothing could wake it. Settings > Power > Allow suspend turns it on.` };
    }
    const hold = await this.loginScreenHold();
    if (hold) {
      return { proceed: false, code: hold === "remote-session" ? "REMOTE_SESSION_CONNECTED" : "SUSPEND_INHIBITED", reason: hold,
        error: hold === "remote-session" ? "A remote session is connected: the login screen does not suspend this computer." : "A signed-in session is keeping this computer awake." };
    }
    if (!confirmed && await this._pollRemote() > 0) {
      const sessionEnd = await this.appServer.getService("SessionEndService").catch(() => null);
      const request = sessionEnd?.confirmSuspend?.({ origin });
      return { proceed: false, code: "REMOTE_SESSION_CONNECTED", ...(request ? { requestId: request.requestId } : {}),
        message: "A remote session is connected: suspending stops remote access until someone wakes this computer at the machine. The person was asked on screen (Cancel / Suspend anyway); nothing happens until they answer." };
    }
    return { proceed: true };
  }

  /** Work of this session that an idle suspend would cut off. HOLD answers its name while it runs, else nothing. */
  holdOffIdleSuspend(hold) { this.idleHolds.add(hold); }

  /** The idle timer's suspend (swayidle -> shortcut idle_suspend): only when nothing holds it off. */
  async idleSuspend() {
    const policy = await this.suspendPolicy();
    if (!policy.allowed) return { suspended: false, reason: "not-allowed" };
    if (await this._pollRemote() > 0 && (await this.settings()).keepAwakeRemote) return { suspended: false, reason: "remote-session" };
    const own = [...this.idleHolds].map((hold) => hold()).find(Boolean);
    if (own) return { suspended: false, reason: own };
    let blockers = [];
    try { blockers = blockingInhibitors(await this.systemBus.call(...LOGIN1, "ListInhibitors")); } catch { /* none known */ }
    if (blockers.length) {
      this.log.info("Power: idle suspend held off by an inhibitor", { by: blockers.map((b) => `${b.who}: ${b.why}`) });
      return { suspended: false, reason: "inhibited", by: blockers };
    }
    const session = await this.appServer.getService("DesktopSessionService");
    const result = await this.asOwner(() => session.performAction("suspend"));
    return { suspended: result?.accepted !== false, result };
  }

  /** Beside another monitor, the laptop's own screen is off while the lid is closed (helpers/os-config/Display.js). */
  _showLid() {
    this.asOwner(async () => this.config.lidChanged?.(this.lid.closed)).catch((error) => this.log.warn("Power: the screens did not follow the lid", { error: error?.message }));
  }

  /** Monitors were plugged in or removed: a projector that is gone ends the presentation, and a closed lid counts again. */
  async monitorsChanged(names) {
    const external = names.some((name) => !isOwnScreen({ name }));
    // The projector may also come after the presentation was switched on.
    if (this.presenting && external && !this.presentingOutside) {
      this.presentingOutside = true;
      this._limitPresentation();
      this._emitState();
    }
    if (this.presenting && this.presentingOutside && !external) await this.setPresentation(false);
    if (this.lid.closed && !external) await this.lidClosed();
  }

  /**
   * Presentation mode: the screen stays on, nothing locks, suspends or pops up, until it is switched off, the
   * projector or external monitor is unplugged, or the person signs out. Without a projector nothing is ever unplugged,
   * so then it ends after two hours; switching it on again starts them anew.
   */
  async setPresentation(on) {
    this.presenting = Boolean(on);
    this.presentingOutside = this.presenting && (await this.config.getDisplays().catch(() => [])).some((d) => d.enabled !== false && !isOwnScreen(d));
    this._limitPresentation();
    await this.reconcile("presentation");
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.refreshFocus?.().catch((error) => this.log.warn("Power: notifications did not follow the presentation", { error: error?.message }));
    this.log.info("Power: presentation mode", { on: this.presenting });
    // Without a seat logind refuses the lock (_hold): our own timers are off, but another program may still suspend.
    if (this.presenting && !this._keepsAwake()) {
      return { ok: true, verified: false, on: true, note: "The screen stays on and notifications wait, but this computer could not be locked against sleep." };
    }
    return { ok: true, verified: true, on: this.presenting };
  }

  /** Starts, renews or removes the time limit of a presentation without a projector. */
  _limitPresentation() {
    clearTimeout(this._presentTimer);
    const limited = this.presenting && !this.presentingOutside;
    this.presentingEndsAt = limited ? performance.now() + this.presentMs : null;
    if (!limited) return;
    this._presentTimer = setTimeout(() => this.asOwner(() => this._endPresentation())
      .catch((error) => this.log.warn("Power: presentation mode did not end by itself", { error: error?.message })), this.presentMs);
    this._presentTimer.unref?.();
  }

  /** Whole minutes until it ends by itself, or null when it has no time limit. */
  presentationMinutesLeft() {
    return this.presentingEndsAt === null ? null : Math.max(1, Math.ceil((this.presentingEndsAt - performance.now()) / 60_000));
  }

  async _endPresentation() {
    if (!this.presenting || this.presentingOutside) return;
    await this.setPresentation(false);
    const t = await serverText(this.appServer);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.addNotification?.({ title: t("Presentation mode ended"), appName: t("Displays"), icon: "video-display", category: "device",
      text: t("Without another display it ends after 2 hours. You can switch it on again.") });
  }

  /** The lid was closed and this session handles it. */
  async lidClosed() {
    if (!this._buttons().includes("handle-lid-switch")) return { handled: false, by: "logind" };
    await this._readLogind();
    if (this.logind.Docked) return { handled: true, action: "nothing", reason: "docked" };
    const settings = await this.settings();
    const action = lidAction(settings, { onBattery: this.onBattery, suspendAllowed: (await this.suspendPolicy(settings)).allowed });
    this.log.info("Power: lid closed", { action, onBattery: this.onBattery, remoteSessions: this.remoteSessions });
    return { handled: true, action, result: await this._act(action, "lid") };
  }

  /** The power button (compositor binding -> shortcut power_button), when this session handles it. */
  async powerButton() {
    if (!this._buttons().includes("handle-power-key")) return { handled: false, by: "logind" };
    const settings = await this.settings();
    const action = powerButtonAction(settings, { suspendAllowed: (await this.suspendPolicy(settings)).allowed });
    this.log.info("Power: power button", { action });
    return { handled: true, action, result: await this._act(action, "power-button") };
  }

  _act(action, origin) {
    return this.asOwner(() => this._perform(action, origin));
  }

  async _perform(action, origin) {
    const session = await this.appServer.getService("DesktopSessionService");
    if (action === "suspend") return session.requestAction("suspend", { origin });
    if (action === "lock") return session.performAction("lock");
    if (action === "poweroff") return session.requestAction("poweroff", { origin });
    if (action === "ask") {
      const shortcuts = await this.appServer.getService("DesktopShortcutService");
      return shortcuts.execute("quick_settings", { open: true, view: "power" });
    }
    return { accepted: true, action: "nothing" };
  }

  // ---- low battery ---------------------------------------------------------------------------

  async _checkBattery() {
    const battery = await this._battery();
    const settings = await this.settings();
    const { warn, saver, restore, state } = lowBattery(settings, battery, this.lowState);
    const over = this.lowState.warned && !state.warned; // charging again
    this.lowState = state;
    if (over) await this._withdrawLow();
    if (saver) {
      const now = await this.powerModes();
      if (now.active && now.active !== "power-saver" && now.profiles.some((p) => p.profile === "power-saver")) {
        this.lowState.previous = now.active;
        await this.setPowerMode("power-saver").catch(() => null);
        this.log.info("Power: low battery, switched to Power saver", { percentage: battery.percentage, previous: now.active });
      } else this.lowState.previous = null;
    }
    if (restore && this.lowState.previous) {
      const previous = this.lowState.previous;
      this.lowState.previous = null;
      if ((await this.powerModes()).active === "power-saver") await this.setPowerMode(previous).catch(() => null);
    }
    if (warn) await this._notifyLow(warn, battery.percentage);
  }

  async _withdrawLow() {
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    if (notifications?.listNotifications?.().some((item) => item.id === LOW_BATTERY_NOTICE)) notifications.dismissNotification(LOW_BATTERY_NOTICE);
  }

  async _notifyLow(level, percentage) {
    const t = await serverText(this.appServer);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.addNotification?.({
      id: LOW_BATTERY_NOTICE, // the critical one takes the place of the first
      title: t(level === "critical" ? "Battery critically low" : "Battery low"),
      text: t("{percent}% left. Plug in the charger.", { percent: Math.round(Number(percentage) || 0) }),
      appName: t("Power"), icon: "battery", category: "power", urgency: level === "critical" ? "critical" : "normal", soundEvent: "battery-low",
    }).catch((error) => this.log.warn("Power: low battery notification failed", { error: error?.message }));
  }
}
