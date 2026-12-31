// The power policy, as plain functions (no I/O). PowerService reads the machine and the
// person's `power` settings and asks these what to do; tests check them directly.
// Design: project/docs/architecture/design/subsystems/power/power-management.md
//
// One owner for idle state: the compositor. Wayfire tracks input activity and idle inhibitors
// (ext-idle-notify-v1 / idle-inhibit-v1; its `idle` plugin also inhibits while a window is
// fullscreen). Two consumers act on it, both written from this one settings group:
//   - Wayfire's `idle` plugin turns the screen off (dpms_timeout), natively in the compositor;
//   - swayidle (a user unit, appmage-idle) dims, locks, sets logind's IdleHint and asks the session
//     to suspend (the session decides: Allow suspend, logind inhibitors, remote sessions).
// The lock before every sleep has a swayidle of its own (appmage-sleep-lock), which no change of these restarts.
import { setIniKeys } from "../helpers/os-config/CompositorAnimations.js";
import { withPlugin } from "../helpers/os-config/WindowSnapping.js";

export const LID_ACTIONS = Object.freeze(["suspend", "lock", "nothing"]);
export const POWER_BUTTON_ACTIONS = Object.freeze(["ask", "suspend", "poweroff", "nothing"]);
export const POWER_PROFILES = Object.freeze(["performance", "balanced", "power-saver"]);

/** Battery levels (percent) for the warnings and the automatic switch to Power saver. */
export const LOW_BATTERY = Object.freeze({ saver: 20, warning: 10, critical: 5 });

/** What src/server/defaults/power.json holds; allowSuspend is absent there (automatic). */
export const POWER_DEFAULTS = Object.freeze({
  keepAwakeRemote: true,
  dimWhenIdle: true,
  screenOffMinutes: 5,
  lockAfterScreenOff: true,
  suspendOnBatteryMinutes: 15,
  suspendOnAcMinutes: 0,
  lidOnBattery: "suspend",
  lidOnAc: "suspend",
  powerButton: "ask",
  showBatteryPercent: false,
  lowBatteryWarning: true,
  autoPowerSaver: true,
});

/** The settings with every missing or malformed key at its default. */
export function powerSettings(stored = {}) {
  const s = { ...POWER_DEFAULTS, ...(stored && typeof stored === "object" ? stored : {}) };
  const minutes = (v, d) => (Number.isInteger(v) && v >= 0 && v <= 240 ? v : d);
  return {
    ...s,
    keepAwakeRemote: s.keepAwakeRemote !== false,
    dimWhenIdle: s.dimWhenIdle !== false,
    lockAfterScreenOff: s.lockAfterScreenOff !== false,
    showBatteryPercent: s.showBatteryPercent === true,
    lowBatteryWarning: s.lowBatteryWarning !== false,
    autoPowerSaver: s.autoPowerSaver !== false,
    screenOffMinutes: minutes(s.screenOffMinutes, POWER_DEFAULTS.screenOffMinutes),
    suspendOnBatteryMinutes: minutes(s.suspendOnBatteryMinutes, POWER_DEFAULTS.suspendOnBatteryMinutes),
    suspendOnAcMinutes: minutes(s.suspendOnAcMinutes, POWER_DEFAULTS.suspendOnAcMinutes),
    lidOnBattery: LID_ACTIONS.includes(s.lidOnBattery) ? s.lidOnBattery : POWER_DEFAULTS.lidOnBattery,
    lidOnAc: LID_ACTIONS.includes(s.lidOnAc) ? s.lidOnAc : POWER_DEFAULTS.lidOnAc,
    powerButton: POWER_BUTTON_ACTIONS.includes(s.powerButton) ? s.powerButton : POWER_DEFAULTS.powerButton,
    allowSuspend: typeof stored?.allowSuspend === "boolean" ? stored.allowSuspend : null,
  };
}

/**
 * Whether suspend is allowed when the person has not chosen: on for real hardware with a display,
 * off on a virtual machine (the capability service names one) or with no connected output (headless):
 * nothing can wake those from the portal, and a VM may never come back.
 */
export function suspendDefault({ virtualization = "none", connectedOutputs = 1 } = {}) {
  const virt = String(virtualization || "none").trim();
  if (virt && virt !== "none") return { allowed: false, reason: "virtual-machine", virtualization: virt };
  if (!(connectedOutputs > 0)) return { allowed: false, reason: "no-display" };
  return { allowed: true, reason: "hardware" };
}

/** Allow suspend, as it applies now: the person's choice, otherwise the machine's default. */
export function allowSuspend(settings, detected) {
  const s = powerSettings(settings);
  if (typeof s.allowSuspend === "boolean") return { allowed: s.allowSuspend, chosen: true, reason: s.allowSuspend ? "chosen" : "turned-off", default: detected.allowed, defaultReason: detected.reason };
  return { allowed: detected.allowed, chosen: false, reason: detected.reason, default: detected.allowed, defaultReason: detected.reason };
}

/** The lid action now; Suspend becomes Lock when suspend is not allowed. */
export function lidAction(settings, { onBattery = false, suspendAllowed = true } = {}) {
  const s = powerSettings(settings);
  const chosen = onBattery ? s.lidOnBattery : s.lidOnAc;
  return chosen === "suspend" && !suspendAllowed ? "lock" : chosen;
}

/** The power-button action now; Suspend becomes Ask when suspend is not allowed. */
export function powerButtonAction(settings, { suspendAllowed = true } = {}) {
  const action = powerSettings(settings).powerButton;
  return action === "suspend" && !suspendAllowed ? "ask" : action;
}

/** logind's own Handle* value as one of ours (null: something we don't offer, e.g. hibernate). */
export function fromLogind(value) {
  return { suspend: "suspend", lock: "lock", ignore: "nothing", poweroff: "poweroff" }[String(value || "")] || null;
}

/**
 * Which logind handling this session takes over (block inhibitors on handle-lid-switch /
 * handle-power-key). logind keeps doing what it already does when that is the person's choice, so
 * nothing changes for them; the session takes over when the choice differs from logind's own (Ask
 * cannot be done by logind at all), and while a remote session keeps the computer awake (closing
 * the lid or pressing the button then warns first).
 */
export function buttonTakeover(settings, { logind = {}, onBattery = false, suspendAllowed = true, remoteHold = false, hasLid = false } = {}) {
  if (remoteHold) return { lid: hasLid, powerKey: true };
  const logindLid = fromLogind(onBattery ? logind.HandleLidSwitch : (logind.HandleLidSwitchExternalPower || logind.HandleLidSwitch));
  const lid = hasLid && lidAction(settings, { onBattery, suspendAllowed }) !== logindLid;
  const powerKey = powerButtonAction(settings, { suspendAllowed }) !== fromLogind(logind.HandlePowerKey);
  return { lid, powerKey };
}

/** The systemd-inhibit --what= list for a takeover, or "" for none. */
export function takeoverWhat({ lid, powerKey }) {
  return [lid ? "handle-lid-switch" : null, powerKey ? "handle-power-key" : null].filter(Boolean).join(":");
}

/** Keep the computer awake (logind sleep:idle block lock) while a remote session is connected. */
export function keepAwake(settings, { remoteSessions = 0 } = {}) {
  return powerSettings(settings).keepAwakeRemote && remoteSessions > 0;
}

/** The settings while something is being presented: the screen stays on, nothing locks or suspends by itself. */
export function presentingSettings(settings) {
  return { ...powerSettings(settings), screenOffMinutes: 0, suspendOnBatteryMinutes: 0, suspendOnAcMinutes: 0 };
}

/** The shortcut endpoint a compositor or idle command reaches the session through. */
export function shortcutCommand(action) {
  if (!/^[a-z_]+$/u.test(action)) throw new Error(`Invalid shortcut action ${action}`);
  return `curl -s --unix-socket /run/appmage/sessions/$(id -u)/runtime.sock -X POST http://localhost/api/shortcut -d action=${action}`;
}

export const LOCK_COMMAND = "systemctl --user start os-shell-lock.service";
// Dim to 40% of the brightness now and put it back on activity; never to 0 (a black screen).
const DIM_COMMAND = "b=$(brightnessctl g) && [ \"$b\" -gt 0 ] && brightnessctl -q -s set $((b * 40 / 100 + 1))";
const UNDIM_COMMAND = "brightnessctl -q -r";

const quoted = (cmd) => `'${cmd.replace(/'/gu, "'\\''")}'`;
const WRITTEN_BY = "# Written by AppMageOS (Settings > Power). Changes here are replaced.\n";

/**
 * The config of the swayidle that locks before sleep, or null when the person turned that off (lockAfterScreenOff:
 * false). The screen locks before every sleep, whoever asked for it (a menu, the lid, logind itself, a command) and
 * whatever the timers, the power source and Allow suspend say. Nothing else belongs in here: its holder must never
 * have to restart for a change, because a sleep in that moment would not lock.
 */
export function sleepLockConfig(settings) {
  return powerSettings(settings).lockAfterScreenOff ? `${WRITTEN_BY}before-sleep ${quoted(LOCK_COMMAND)}\n` : null;
}

/**
 * The config of the swayidle with the timers (its -C file), or null when it has nothing to do. Seconds throughout.
 * Dimming starts 30 seconds before the screen turns off; locking follows the screen turning off;
 * the idle suspend is the session's own check (shortcut idle_suspend), never a bare systemctl.
 */
export function idleConfig(settings, { onBattery = false, suspendAllowed = true, hasBacklight = true, presenting = false } = {}) {
  const s = powerSettings(presenting ? presentingSettings(settings) : settings);
  const screenOff = s.screenOffMinutes * 60;
  const suspendMinutes = suspendAllowed ? (onBattery ? s.suspendOnBatteryMinutes : s.suspendOnAcMinutes) : 0;
  const lines = [];
  const q = quoted;
  if (s.dimWhenIdle && hasBacklight && screenOff > 0) lines.push(`timeout ${Math.max(screenOff - 30, 20)} ${q(DIM_COMMAND)} resume ${q(UNDIM_COMMAND)}`);
  const locks = s.lockAfterScreenOff && screenOff > 0;
  if (locks) lines.push(`timeout ${screenOff + 5} ${q(LOCK_COMMAND)}`);
  if (suspendMinutes > 0) lines.push(`timeout ${suspendMinutes * 60} ${q(shortcutCommand("idle_suspend"))}`);
  // logind's IdleHint follows the first idle stage, so `loginctl` and agents see an idle session.
  if (lines.length) lines.push(`idlehint ${screenOff > 0 ? screenOff : suspendMinutes * 60}`);
  if (!lines.length) return null;
  return `${WRITTEN_BY}${lines.join("\n")}\n`;
}

/** wayfire.ini with the screen-off timer (idle plugin) and the power-button binding. */
export function powerIni(content, settings) {
  const s = powerSettings(settings);
  const withIdle = setIniKeys(withPlugin(content, "idle"), "idle", {
    dpms_timeout: s.screenOffMinutes > 0 ? String(s.screenOffMinutes * 60) : "-1",
    screensaver_timeout: "-1",
    disable_on_fullscreen: "true",
  });
  return setIniKeys(withIdle, "command", {
    binding_power_button: "KEY_POWER",
    command_power_button: shortcutCommand("power_button"),
  });
}

/**
 * Low battery: what to do on this reading, given what was already done since the last charge.
 * Returns { warn: null|"low"|"critical", saver: bool, restore: bool, state } (state carries over).
 */
export function lowBattery(settings, battery = {}, state = {}) {
  const s = powerSettings(settings);
  const next = { warned: state.warned || null, switched: Boolean(state.switched), previous: state.previous || null };
  const out = { warn: null, saver: false, restore: false };
  const discharging = battery?.available && !battery.charging && battery.onBattery !== false;
  const pct = Number(battery?.percentage);
  if (!battery?.available || !Number.isFinite(pct)) return { ...out, state: next };
  if (!discharging) {
    // Plugged in: put back the mode it switched from, and warn again next time.
    if (next.switched) out.restore = true;
    return { ...out, state: { warned: null, switched: false, previous: next.previous } };
  }
  if (s.lowBatteryWarning) {
    if (pct <= LOW_BATTERY.critical && next.warned !== "critical") { out.warn = "critical"; next.warned = "critical"; }
    else if (pct <= LOW_BATTERY.warning && !next.warned) { out.warn = "low"; next.warned = "low"; }
  }
  if (s.autoPowerSaver && pct <= LOW_BATTERY.saver && !next.switched) { out.saver = true; next.switched = true; }
  return { ...out, state: next };
}

/** The power-profiles-daemon Profiles property as plain data: [{ profile, driver }]. */
export function profilesOf(raw) {
  const value = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);
  return (Array.isArray(raw) ? raw : []).map((p) => ({ profile: String(value(p?.Profile) || ""), driver: String(value(p?.Driver) || value(p?.CpuDriver) || "") }))
    .filter((p) => POWER_PROFILES.includes(p.profile));
}

/** Units named appmage-remote-media@<id>.service that are active: the connected remote sessions. */
export function remoteSessionCount(units = []) {
  return units.filter((u) => /^appmage-remote-media@[^.]+\.service$/u.test(String(u?.[0] ?? u?.name ?? "")) && ["active", "activating", "reloading"].includes(String(u?.[3] ?? u?.active ?? ""))).length;
}

/** Block inhibitors on sleep or idle held by someone else: the idle suspend waits for them. */
export function blockingInhibitors(list = [], { ownWho = "AppMageOS" } = {}) {
  return list.map((i) => ({ what: String(i[0] ?? i.what ?? ""), who: String(i[1] ?? i.who ?? ""), why: String(i[2] ?? i.why ?? ""), mode: String(i[3] ?? i.mode ?? "") }))
    .filter((i) => i.mode === "block" && i.what.split(":").some((w) => w === "sleep" || w === "idle") && i.who !== ownWho);
}
