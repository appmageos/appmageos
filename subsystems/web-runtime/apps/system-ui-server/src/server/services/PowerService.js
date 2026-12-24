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
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { systemInterface } from "../helpers/system-bus.js";
import { serverText } from "../desktop/serverText.js";
import {
  POWER_PROFILES, allowSuspend, blockingInhibitors, buttonTakeover, idleConfig, keepAwake, lidAction,
  lowBattery, powerButtonAction, powerIni, powerSettings, profilesOf, remoteSessionCount, sleepLockConfig, suspendDefault, takeoverWhat,
} from "../desktop/PowerPolicy.js";

const GROUP = "power";
const POLL_MS = 10_000;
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
  const virtualization = await new Promise((resolve) => {
    execFile("systemd-detect-virt", [], { timeout: 5000 }, (error, stdout) => resolve(String(stdout || (error ? "none" : "")).trim() || "none"));
  });
  let connectedOutputs = 0;
  for (const entry of await readdir(`${sysRoot}/class/drm`).catch(() => [])) {
    if (!/^card\d+-/u.test(entry)) continue;
    const status = await readFile(`${sysRoot}/class/drm/${entry}/status`, "utf8").catch(() => "");
    if (status.trim() === "connected") connectedOutputs++;
  }
  const hasBacklight = (await readdir(`${sysRoot}/class/backlight`).catch(() => [])).length > 0;
  return { virtualization, connectedOutputs, hasBacklight };
}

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
    this.machine = null;
    this.remoteSessions = 0;
    this.lid = { present: false, closed: false };
    this.onBattery = false;
    this.logind = {};
    this.held = { keepAwake: false, buttons: "" };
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
      this.desktopUser = Boolean(info && info.uid >= 1000 && info.username !== "greeter");
    }
    this.stops.push(this.config.onSettingsSaved?.((name) => { if (name === GROUP) this.reconcile("settings").catch(() => {}); }) || (() => {}));
    // Off the boot path: D-Bus reads and user-unit starts happen after the socket is up.
    this.machineReady = Promise.resolve().then(() => this.detect()).then((machine) => { this.machine = machine; })
      .catch((error) => this.log.warn("Power: machine not detected", { error: error?.message }));
    this.ready = this._start().catch((error) => this.log.warn("Power: start failed", { error: error?.message }));
  }

  async onServerStop() { this.destroy(); }

  destroy() {
    clearInterval(this._timer);
    for (const stop of this.stops.splice(0)) { try { stop?.(); } catch { /* gone */ } }
  }

  async _start() {
    await this.machineReady;
    await this._readLogind();
    await this._readUpower();
    await this._pollRemote();
    if (!this.desktopUser) return;
    await this.reconcile("start");
    await this._watch();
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
        // Feedback sound for the charger (off unless feedback sounds are on).
        Promise.resolve(this.appServer.getService("AudioEngineService"))
          .then((audio) => audio?.playEvent?.(this.onBattery ? "power-unplug" : "power-plug"))
          .catch((error) => this.log.debug?.("Power: charger sound not played", { error: error?.message }));
      }
      if (!wasClosed && this.lid.closed) this.lidClosed().catch((error) => this.log.warn("Power: lid action failed", { error: error?.message }));
    });
    await watch(PPD, () => this._emitState());
  }

  async _tick() {
    const before = this.remoteSessions;
    await this._pollRemote();
    if (before !== this.remoteSessions) await this.reconcile("remote-sessions");
    else if (this.sleepLock === undefined && this.idle.available) await this.reconcile("lock-before-sleep");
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

  async _pollRemote() {
    try {
      const units = await this.systemBus.call(...SYSTEMD, "ListUnitsByPatterns", ["active", "activating", "reloading"], ["appmage-remote-media@*.service"]);
      this.remoteSessions = remoteSessionCount(units);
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

  async _reconcile(reason) {
    if (!this.desktopUser) return null;
    const settings = await this.settings();
    const suspend = allowSuspend(settings, this.suspendDetection());
    const wantAwake = keepAwake(settings, { remoteSessions: this.remoteSessions });
    if (wantAwake !== this.held.keepAwake) {
      if (wantAwake) await this._hold(UNITS.keepAwake, "sleep:idle", "A remote session is connected: keeping this computer awake (Settings > Power)");
      else await this._release(UNITS.keepAwake);
      this.held.keepAwake = wantAwake;
      this.log.info(`Power: keep-awake ${wantAwake ? "held" : "released"}`, { reason, remoteSessions: this.remoteSessions });
    }
    const what = takeoverWhat(buttonTakeover(settings, { logind: this.logind, onBattery: this.onBattery, suspendAllowed: suspend.allowed, remoteHold: wantAwake, hasLid: this.lid.present }));
    if (what !== this.held.buttons) {
      await this._release(UNITS.buttons);
      if (what) await this._hold(UNITS.buttons, what, "AppMageOS handles the lid and power button (Settings > Power)");
      this.held.buttons = what;
      this.log.info("Power: lid and power-button handling", { takenOver: what || "none (logind)", reason });
    }
    await this._applySleepLock(settings);
    await this._applyIdle(settings, suspend.allowed);
    await this._applyIni(settings);
    this._emitState();
    return { keepAwake: this.held.keepAwake, buttons: this.held.buttons, idle: Boolean(this.idle.config) };
  }

  async _user(command) {
    if (this.runUser) return this.runUser(command);
    const processes = await this.appServer.getService("OSProcessService");
    return processes.runUserCommand(command, { timeout: 15_000 });
  }

  async _hold(unit, what, why) {
    await this._release(unit);
    const result = await this._user(["systemd-run", "--user", `--unit=${unit}`, "--collect", "--quiet", "--",
      "systemd-inhibit", `--what=${what}`, "--mode=block", "--who=AppMageOS", `--why=${why}`, "sleep", "infinity"]);
    if (result && result.success === false) this.log.warn("Power: inhibitor not taken", { unit, what, error: result.error || result.stderr });
  }

  async _release(unit) {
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
    if (config === this.sleepLock || !await this._swayidle()) return;
    if (!config) { await this._release(UNITS.sleepLock); this.sleepLock = null; return; }
    const file = await this._idleFile("sleep-lock.conf", config);
    // "active", or "activating" while it waits for the compositor.
    const active = await this._user(["systemctl", "--user", "is-active", `${UNITS.sleepLock}.service`]);
    const running = /^activ/u.test(String(active?.stdout || ""));
    const started = running ? { success: true } : await this._user(this._swayidleUnit(UNITS.sleepLock, "always", file));
    if (started?.success !== false) { this.sleepLock = config; return; }
    this.sleepLock = undefined; // the next poll tries again
    this.log.warn("Power: the lock before sleep is not running", { error: started.error || started.stderr });
  }

  async _applyIdle(settings, suspendAllowed) {
    const config = idleConfig(settings, { onBattery: this.onBattery, suspendAllowed, hasBacklight: this.machine?.hasBacklight !== false });
    if (config === this.idle.config) return;
    const available = await this._swayidle();
    this.idle.config = config;
    if (!available) return;
    // The file goes too: appmage-streamd reads from it whether the lock follows the screens (source/monitors.rs).
    if (!config) { await rm(path.join(this._idleFolder(), "idle.conf"), { force: true }); await this._release(UNITS.idle); return; }
    const file = await this._idleFile("idle.conf", config);
    await this._release(UNITS.idle);
    await this._user(this._swayidleUnit(UNITS.idle, "on-failure", file));
  }

  async _applyIni(settings) {
    const apply = async () => {
      const iniPath = this.config.getCurrentUserPath(".config", "wayfire.ini");
      try { await access(iniPath); } catch { return; }
      const content = await readFile(iniPath, "utf8");
      const next = powerIni(content, settings);
      if (next !== content) await writeFile(iniPath, next, "utf8");
    };
    try { await this.asOwner(apply); }
    catch (error) { this.log.warn("Power: wayfire.ini not updated", { error: error?.message }); }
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
      lid: { ...this.lid, action: lidAction(settings, { onBattery: this.onBattery, suspendAllowed: suspend.allowed }), handledBy: this.held.buttons.includes("handle-lid-switch") ? "session" : "logind" },
      powerButton: { action: powerButtonAction(settings, { suspendAllowed: suspend.allowed }), handledBy: this.held.buttons.includes("handle-power-key") ? "session" : "logind" },
      battery: { available: Boolean(battery.available), percentage: battery.percentage ?? null, charging: Boolean(battery.charging), onBattery: this.onBattery },
      powerMode: await this.powerModes(),
      remote: { sessions: this.remoteSessions, keepAwake: this.held.keepAwake },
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
    const result = await this._user(["powerprofilesctl", "set", profile]);
    const after = await this.powerModes();
    if (after.active !== profile) this.log.warn("Power: mode not changed", { profile, error: result?.stderr || result?.error });
    this._emitState();
    return { ok: after.active === profile, verified: after.active === profile, changed: before.active !== after.active, observed: { powerMode: after.active }, ...(after.active !== profile ? { error: String(result?.stderr || result?.error || "power-profiles-daemon refused the change").trim() } : {}) };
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

  /** The idle timer's suspend (swayidle -> shortcut idle_suspend): only when nothing holds it off. */
  async idleSuspend() {
    const policy = await this.suspendPolicy();
    if (!policy.allowed) return { suspended: false, reason: "not-allowed" };
    if (await this._pollRemote() > 0 && (await this.settings()).keepAwakeRemote) return { suspended: false, reason: "remote-session" };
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

  /** The lid was closed and this session handles it. */
  async lidClosed() {
    if (!this.held.buttons.includes("handle-lid-switch")) return { handled: false, by: "logind" };
    await this._readLogind();
    if (this.logind.Docked) return { handled: true, action: "nothing", reason: "docked" };
    const settings = await this.settings();
    const action = lidAction(settings, { onBattery: this.onBattery, suspendAllowed: (await this.suspendPolicy(settings)).allowed });
    this.log.info("Power: lid closed", { action, onBattery: this.onBattery, remoteSessions: this.remoteSessions });
    return { handled: true, action, result: await this._act(action, "lid") };
  }

  /** The power button (compositor binding -> shortcut power_button), when this session handles it. */
  async powerButton() {
    if (!this.held.buttons.includes("handle-power-key")) return { handled: false, by: "logind" };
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
    this.lowState = state;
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

  async _notifyLow(level, percentage) {
    const t = await serverText(this.appServer);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.addNotification?.({
      title: t(level === "critical" ? "Battery critically low" : "Battery low"),
      text: t("{percent}% left. Plug in the charger.", { percent: Math.round(Number(percentage) || 0) }),
      appName: t("Power"), icon: "battery", category: "power", urgency: level === "critical" ? "critical" : "normal", soundEvent: "battery-low",
    }).catch((error) => this.log.warn("Power: low battery notification failed", { error: error?.message }));
  }
}
