// Settings > Power. The policy (Allow suspend defaults, idle timers, lid and power-button
// takeover, low battery) and PowerService/DesktopSessionService applying it: keep-awake while a
// remote session is connected, Suspend refused where not allowed and warned during remote sessions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allowSuspend, blockingInhibitors, buttonTakeover, idleConfig, sleepLockConfig, keepAwake, lidAction, lowBattery, powerButtonAction,
  powerIni, powerSettings, profilesOf, remoteSessionCount, suspendDefault, takeoverWhat,
} from "../src/server/desktop/PowerPolicy.js";
import PowerService from "../src/server/services/PowerService.js";
import DesktopSessionService from "../src/server/services/DesktopSessionService.js";
import SessionEndService from "../src/server/services/SessionEndService.js";
import { ShutdownInhibitor } from "../src/server/desktop/SessionEnd.js";
import OSPrivilegedActionService from "../src/server/services/OSPrivilegedActionService.js";
import SystemRpc from "../src/server/rpc/SystemRpc.js.transpiled.mjs";
import { POWER_CLI, settingValue } from "../src/server/ai/commands/cli/power.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";

const HARDWARE = { virtualization: "none", connectedOutputs: 1, hasBacklight: true };
const VM = { virtualization: "kvm", connectedOutputs: 1, hasBacklight: false };
const LOGIND = { HandleLidSwitch: "suspend", HandleLidSwitchExternalPower: "", HandlePowerKey: "poweroff" };

// ---- policy ------------------------------------------------------------------------------------

test("Allow suspend: on for real hardware, off on a VM or with no display, and the person's choice wins", () => {
  assert.equal(suspendDefault(HARDWARE).allowed, true);
  assert.deepEqual(suspendDefault({ virtualization: "kvm\n", connectedOutputs: 1 }), { allowed: false, reason: "virtual-machine", virtualization: "kvm" });
  assert.deepEqual(suspendDefault({ virtualization: "none", connectedOutputs: 0 }), { allowed: false, reason: "no-display" });
  assert.equal(allowSuspend({}, suspendDefault(VM)).allowed, false);
  assert.equal(allowSuspend({ allowSuspend: true }, suspendDefault(VM)).allowed, true);
  assert.equal(allowSuspend({ allowSuspend: false }, suspendDefault(HARDWARE)).allowed, false);
  assert.equal(allowSuspend({ allowSuspend: false }, suspendDefault(HARDWARE)).reason, "turned-off");
});

test("idle config: dim before screen-off, lock after it, idle suspend through the session, separately on battery", () => {
  const settings = { screenOffMinutes: 5, suspendOnBatteryMinutes: 15, suspendOnAcMinutes: 0 };
  const battery = idleConfig(settings, { onBattery: true });
  assert.match(battery, /^timeout 270 .*brightnessctl.* resume 'brightnessctl -q -r'$/mu);
  assert.match(battery, /^timeout 305 'systemctl --user start os-shell-lock.service'$/mu);
  assert.match(battery, /^timeout 900 'curl .*action=idle_suspend'$/mu, "idle suspend asks the session, never a bare systemctl suspend");
  assert.match(battery, /^idlehint 300$/mu);
  assert.doesNotMatch(battery, /before-sleep/u, "the lock before sleep has a holder of its own");
  assert.doesNotMatch(idleConfig(settings, { onBattery: false }), /idle_suspend/u, "plugged in: suspend off");
  assert.doesNotMatch(idleConfig(settings, { onBattery: true, suspendAllowed: false }), /idle_suspend/u, "never when suspend is not allowed");
  assert.doesNotMatch(idleConfig(settings, { hasBacklight: false }), /brightnessctl/u);
  assert.equal(idleConfig({ screenOffMinutes: 0, suspendOnBatteryMinutes: 0, suspendOnAcMinutes: 0, lockAfterScreenOff: false }), null, "nothing to do: no idle daemon");
});

test("every sleep locks first, whatever the timers and Allow suspend say; only the person's own setting turns it off", () => {
  const sleepLocks = (config) => /^before-sleep 'systemctl --user start os-shell-lock.service'$/mu.test(config || "");
  for (const screenOffMinutes of [0, 5]) for (const minutes of [0, 15]) for (const onBattery of [true, false])
    for (const suspendAllowed of [true, false]) for (const lid of ["suspend", "lock", "nothing"]) {
      const settings = { screenOffMinutes, suspendOnBatteryMinutes: minutes, suspendOnAcMinutes: minutes, lidOnBattery: lid, lidOnAc: lid };
      const where = JSON.stringify({ ...settings, onBattery, suspendAllowed });
      assert.equal(sleepLocks(sleepLockConfig(settings)), true, where);
      assert.equal(sleepLocks(sleepLockConfig({ ...settings, lockAfterScreenOff: "no" })), true, `a malformed setting is not a choice: ${where}`);
      assert.equal(sleepLocks(sleepLockConfig({ ...settings, lockAfterScreenOff: false })), false, where);
    }
  assert.equal(sleepLockConfig({ dimWhenIdle: false, screenOffMinutes: 0 }), sleepLockConfig({ screenOffMinutes: 9, suspendOnAcMinutes: 5, lidOnAc: "nothing" }), "the same text whatever else is set");
});

test("wayfire.ini gets the idle plugin, the screen-off timer and the power-button binding", () => {
  const ini = "[core]\nplugins = \\\n  animate \\\n  grid\nvwidth = 2\n\n[command]\nbinding_terminal = <super> KEY_ENTER\n";
  const out = powerIni(ini, { screenOffMinutes: 10 });
  assert.match(out, /^\s+idle \\$/mu);
  assert.match(out, /\[idle\]\ndpms_timeout = 600\nscreensaver_timeout = -1\ndisable_on_fullscreen = true/u);
  assert.match(out, /binding_power_button = KEY_POWER\ncommand_power_button = curl .*action=power_button/u);
  assert.match(powerIni(out, { screenOffMinutes: 0 }), /dpms_timeout = -1/u);
  assert.equal(powerIni(out, { screenOffMinutes: 10 }), out, "applying twice changes nothing");
});

test("lid and power button: logind keeps what it already does; the session takes over only for a different choice or a remote session", () => {
  const same = { lidOnBattery: "suspend", lidOnAc: "suspend", powerButton: "poweroff" };
  assert.equal(takeoverWhat(buttonTakeover(same, { logind: LOGIND, hasLid: true })), "", "matches logind: nothing changes");
  assert.equal(takeoverWhat(buttonTakeover({ ...same, powerButton: "ask" }, { logind: LOGIND, hasLid: true })), "handle-power-key");
  assert.equal(takeoverWhat(buttonTakeover({ ...same, lidOnAc: "nothing" }, { logind: LOGIND, hasLid: true, onBattery: false })), "handle-lid-switch");
  assert.equal(takeoverWhat(buttonTakeover({ ...same, lidOnAc: "nothing" }, { logind: LOGIND, hasLid: false })), "", "no lid: never");
  assert.equal(takeoverWhat(buttonTakeover(same, { logind: LOGIND, hasLid: true, remoteHold: true })), "handle-lid-switch:handle-power-key");
  assert.equal(lidAction({ lidOnBattery: "suspend" }, { onBattery: true, suspendAllowed: false }), "lock");
  assert.equal(powerButtonAction({ powerButton: "suspend" }, { suspendAllowed: false }), "ask");
});

test("keep awake only while a remote session is connected and the setting is on", () => {
  assert.equal(keepAwake({}, { remoteSessions: 1 }), true);
  assert.equal(keepAwake({}, { remoteSessions: 0 }), false);
  assert.equal(keepAwake({ keepAwakeRemote: false }, { remoteSessions: 2 }), false);
  assert.equal(remoteSessionCount([["appmage-remote-media@abc.service", "", "loaded", "active"], ["appmage-remote-input@abc.service", "", "loaded", "active"], ["appmage-remote-media@old.service", "", "loaded", "failed"]]), 1);
});

test("low battery: warn at 10% then 5%, Power saver at 20% once, back when plugged in", () => {
  let state = {};
  const step = (pct, charging = false) => { const r = lowBattery({}, { available: true, percentage: pct, charging }, state); state = r.state; return r; };
  assert.deepEqual([step(50).warn, step(50).saver], [null, false]);
  assert.equal(step(20).saver, true);
  assert.equal(step(19).saver, false, "switched once");
  assert.equal(step(10).warn, "low");
  assert.equal(step(9).warn, null);
  assert.equal(step(5).warn, "critical");
  assert.equal(step(6, true).restore, true);
  assert.equal(lowBattery({ lowBatteryWarning: false, autoPowerSaver: false }, { available: true, percentage: 3 }, {}).warn, null);
});

test("other inhibitors hold off the idle suspend; delay locks and our own do not count", () => {
  const list = [["sleep", "Realtime Kit", "Demote", "delay", 0, 1], ["sleep:idle", "AppMageOS", "remote", "block", 1000, 2], ["idle", "Backup", "Copying", "block", 1000, 3]];
  assert.deepEqual(blockingInhibitors(list).map((i) => i.who), ["Backup"]);
  assert.deepEqual(profilesOf([{ Profile: { signature: "s", value: "balanced" }, Driver: "x" }, { Profile: "turbo" }]), [{ profile: "balanced", driver: "x" }]);
  assert.equal(powerSettings({ screenOffMinutes: -3, lidOnAc: "explode" }).screenOffMinutes, 5);
  assert.equal(powerSettings({ lidOnAc: "explode" }).lidOnAc, "suspend");
});

// ---- the service -------------------------------------------------------------------------------

function harness({ machine = HARDWARE, remoteUnits = [], stored = {}, inhibitors = [], desktopUser = true, lid = { LidIsPresent: true, LidIsClosed: false, OnBattery: false }, refuseLocks = false, now = Date.now } = {}) {
  const commands = [];
  const performed = [];
  const emitted = [];
  let settings = { ...stored };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "power-"));
  const state = { remoteUnits, refuseLocks, mode: "balanced", modeRefused: null, modeAsked: [], displays: [{ name: "eDP-1", enabled: true }], signals: [] };
  const lids = [];
  const systemBus = {
    getAll: async (service) => {
      if (service === "org.freedesktop.login1") return { ...LOGIND, Docked: false };
      if (service === "org.freedesktop.UPower") return lid;
      if (service === "org.freedesktop.UPower.PowerProfiles") return { ActiveProfile: state.mode, Profiles: [{ Profile: "performance" }, { Profile: "balanced" }, { Profile: "power-saver" }], PerformanceDegraded: "" };
      throw new Error("unknown");
    },
    call: async (service, _p, _i, method) => {
      if (method === "ListUnitsByPatterns") return state.remoteUnits;
      if (method === "ListInhibitors") return inhibitors;
      throw new Error(method);
    },
    onChange: async (service, _p, _i, fn) => { state.signals.push([service, fn]); return () => {}; },
  };
  const config = {
    getSettings: async () => ({ ...settings }),
    runAsSessionOwner: (fn) => fn(),
    appliesSettings: () => () => {},
    getCurrentUserPath: () => path.join(dir, "wayfire.ini"),
    lidChanged: async (closed) => { lids.push(closed); },
    getDisplays: async () => state.displays,
  };
  const services = { Root1ClientService: { run: async (args) => {
    state.modeAsked.push(args);
    if (state.modeRefused) throw Object.assign(new Error("raw"), { type: `org.appmage.Root1.Error.${state.modeRefused}` });
    state.mode = args[1];
    return { ok: true };
  } } };
  const appServer = {
    io: { emit: (event, data) => emitted.push([event, data]) },
    getService: async (name) => {
      if (name === "OSConfigurationService") return config;
      if (services[name]) return services[name];
      throw Object.assign(new Error(`no ${name}`), { code: "SERVICE_NOT_FOUND" });
    },
  };
  const power = new PowerService(appServer, { deps: {
    systemBus, detectMachine: async () => machine, desktopUser, now, pollMs: 0, idleConfPath: path.join(dir, "idle.conf"),
    runUser: async (command) => { commands.push(command.join(" ")); if (command.includes("systemd-inhibit")) state.whileAsking?.();
      if (state.refuseLocks && command.includes("systemd-inhibit")) return { success: false, stdout: "", stderr: "Failed to inhibit: Access denied" }; return { success: true, stdout: command.at(-1).startsWith("command -v") ? "/usr/bin/swayidle\n" : "" }; },
  } });
  services.PowerService = power;
  const desktop = new DesktopSessionService(appServer);
  desktop.privilegedActions = { requestAction: async (action) => { performed.push(action); return { accepted: true, action }; }, capabilities: async () => ({ canPowerOff: true, canReboot: true, canSuspend: true }) };
  desktop.identity = { getCurrentUser: () => ({ uid: 1000 }) };
  desktop.contextManager = { get: () => null };
  services.DesktopSessionService = desktop;
  return { power, desktop, services, appServer, commands, performed, emitted, dir, state, lids, change: (values) => state.signals.filter(([service]) => service === "org.freedesktop.UPower").forEach(([, fn]) => fn(values)), setSettings: (s) => { settings = { ...s }; } };
}

async function withSessionEnd(h) {
  const svc = new SessionEndService({ ...h.appServer, getService: async (name) => {
    if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => h.dir, getSettings: async () => ({ language: "en" }) };
    return h.appServer.getService(name);
  } });
  await svc.initialize();
  svc.inhibitor = new ShutdownInhibitor({ spawn: null });
  svc.login = { ListInhibitors: async () => [] };
  h.services.SessionEndService = svc;
  return svc;
}

const MEDIA = ["appmage-remote-media@s1.service", "AppMageOS remote media worker", "loaded", "active", "running"];

test("a remote session takes a real logind sleep:idle block inhibitor; it is released when the last one ends", async () => {
  const h = harness({ remoteUnits: [MEDIA] });
  await h.power.initialize();
  await h.power.ready;
  const hold = h.commands.find((c) => c.includes("--unit=appmage-power-keep-awake"));
  assert.ok(hold, "the inhibitor unit was started");
  assert.match(hold, /systemd-inhibit --no-ask-password --what=sleep:idle --mode=block --who=AppMageOS/u);
  assert.equal(h.power.held.keepAwake, true);
  h.state.remoteUnits = [];
  await h.power._tick();
  assert.equal(h.power.held.keepAwake, false);
  assert.ok(h.commands.some((c) => c.startsWith("systemctl --user stop appmage-power-keep-awake.service")), "released");
});

test("a lock never brings up a password question: a remote desktop without a seat has nobody who asked for one", async () => {
  // logind's policy: inhibit-block-sleep is auth_admin_keep for a session without a seat.
  const h = harness({ remoteUnits: [MEDIA] });
  await h.power.initialize();
  await h.power.ready;
  const locks = h.commands.filter((c) => c.includes("systemd-inhibit"));
  assert.equal(locks.length, 2, "keep awake, and the lid and power button");
  for (const command of locks) {
    assert.match(command, /systemd-inhibit --no-ask-password /u);
    assert.match(command, /--property=Type=notify .* env NOTIFY_SOCKET=\$\{NOTIFY_SOCKET\} systemd-notify --ready --exec ; sleep infinity$/u, "a refused lock fails the start instead of passing as held");
  }
  const spawned = [];
  new ShutdownInhibitor({ spawn: (argv) => { spawned.push(argv); return null; } }).take();
  assert.ok(spawned[0].includes("--no-ask-password"));
});

test("a refused lock is said, not claimed: the session goes on and logind keeps the lid and the button", async () => {
  let clock = 0;
  const h = harness({ remoteUnits: [MEDIA], refuseLocks: true, now: () => clock });
  const warned = [];
  h.power.log = { info() {}, debug() {}, error() {}, warn: (text, data) => warned.push([text, data?.unit]) };
  await h.power.initialize();
  await h.power.ready;
  assert.deepEqual(warned.map(([, unit]) => unit).filter(Boolean), ["appmage-power-keep-awake", "appmage-power-buttons"]);
  const said = await h.power.getState();
  assert.equal(said.remote.keepAwake, false);
  assert.deepEqual([said.lid.handledBy, said.powerButton.handledBy], ["logind", "logind"]);
  assert.equal((await h.power.lidClosed()).handled, false);
  assert.equal((await h.power.powerButton()).handled, false);
  await h.power._tick();
  assert.equal(h.commands.filter((c) => c.includes("systemd-inhibit")).length, 2, "not asked again at every poll");
  clock = 3 * 60_000;
  h.state.whileAsking = () => assert.equal(h.power._keepsAwake() || Boolean(h.power._buttons()), false, "not claimed while asking again");
  await h.power._tick();
  assert.equal(h.commands.filter((c) => c.includes("systemd-inhibit")).length, 4, "asked again after a while");
  assert.equal(warned.filter(([, unit]) => unit).length, 2, "still refused: said once");
  // The person signs in at the computer: the locks are taken without anything else changing.
  h.state.refuseLocks = false;
  h.state.whileAsking = null;
  clock *= 2;
  await h.power._tick();
  const now = await h.power.getState();
  assert.deepEqual([now.remote.keepAwake, now.lid.handledBy, now.powerButton.handledBy], [true, "session", "session"]);
});

test("keep-awake off: no inhibitor even with a remote session", async () => {
  const h = harness({ remoteUnits: [MEDIA], stored: { keepAwakeRemote: false, powerButton: "poweroff" } });
  await h.power.initialize();
  await h.power.ready;
  assert.equal(h.commands.some((c) => c.includes("--unit=appmage-power-keep-awake")), false);
});

test("settings that match logind leave the lid and power button to logind", async () => {
  const h = harness({ stored: { powerButton: "poweroff", lidOnAc: "suspend", lidOnBattery: "suspend" } });
  await h.power.initialize();
  await h.power.ready;
  assert.equal(h.power.held.buttons, "");
  assert.equal(h.commands.some((c) => c.includes("--unit=appmage-power-buttons")), false);
  assert.deepEqual(await h.power.powerButton(), { handled: false, by: "logind" }, "the compositor binding does nothing while logind handles it");
});

test("the idle daemon runs with the written config, and stops when nothing is set", async () => {
  const h = harness({ stored: { powerButton: "poweroff" } });
  await h.power.initialize();
  await h.power.ready;
  assert.ok(h.commands.some((c) => /--unit=appmage-idle .* swayidle -w -C /u.test(c)));
  // It starts before the compositor answers: systemd must keep trying, or the screen never locks by itself.
  const idle = h.commands.find((c) => c.includes("--unit=appmage-idle "));
  assert.match(idle, /--property=Restart=on-failure /u);
  assert.match(idle, /--property=RestartSec=2s /u);
  assert.match(idle, /--property=StartLimitIntervalSec=0 /u);
  assert.match(fs.readFileSync(path.join(h.dir, "idle.conf"), "utf8"), /^timeout 305 /mu);
  h.setSettings({ powerButton: "poweroff", screenOffMinutes: 0, suspendOnBatteryMinutes: 0, suspendOnAcMinutes: 0 });
  await h.power.reconcile("settings");
  assert.ok(h.commands.filter((c) => !c.includes(" is-active ")).at(-1).startsWith("systemctl --user stop appmage-idle.service"));
  assert.ok(!fs.existsSync(path.join(h.dir, "idle.conf")), "a remote viewer reads from the file whether to lock");
  assert.match(fs.readFileSync(path.join(h.dir, "sleep-lock.conf"), "utf8"), /^before-sleep /mu, "never turning the screen off still locks before sleep");
  assert.match(h.commands.find((c) => c.includes("--unit=appmage-sleep-lock ")), /--property=Restart=always .*--property=StartLimitIntervalSec=0 /u);
  assert.equal(h.commands.some((c) => c.includes("stop appmage-sleep-lock")), false);
  h.setSettings({ powerButton: "poweroff", screenOffMinutes: 0, suspendOnBatteryMinutes: 0, suspendOnAcMinutes: 0, lockAfterScreenOff: false });
  await h.power.reconcile("settings");
  assert.ok(h.commands.at(-1).startsWith("systemctl --user stop appmage-sleep-lock.service"));
});

/** The person's units as the commands leave them, one at a time: after which would a sleep not lock? */
function unitsOf(h) {
  const running = new Map(), missed = [];
  let watching = false;
  const run = h.power.runUser;
  h.power.runUser = async (command) => {
    const result = await run(command);
    const step = command.join(" ");
    const unit = step.match(/(?:--unit=| )(appmage-[\w-]+)/u)?.[1];
    if (step.includes("is-active")) return { success: running.has(unit), stdout: running.has(unit) ? "active\n" : "inactive\n" };
    if (step.includes("systemctl --user stop")) running.delete(unit);
    else if (step.includes("systemd-run")) running.set(unit, step.includes("swayidle") ? fs.readFileSync(command[command.indexOf("-C") + 1], "utf8") : "");
    if (watching && ![...running.values()].some((config) => /^before-sleep /mu.test(config))) missed.push(step);
    return result;
  };
  return { missed, watch: () => { watching = true; } };
}

test("a sleep locks also in the moment the power source, the timers or this server change", async () => {
  const h = harness({ stored: { suspendOnBatteryMinutes: 15, suspendOnAcMinutes: 0 } });
  let source;
  h.power.systemBus.onChange = async (service, _path, _iface, fn) => { if (service === "org.freedesktop.UPower") source = fn; return () => {}; };
  const units = unitsOf(h);
  await h.power.initialize();
  await h.power.ready;
  units.watch();
  const before = h.commands.length;
  source({ OnBattery: true, LidIsClosed: true }); // unplugged, and the lid closed at once
  await h.power.reconcile("wait");
  assert.ok(h.commands.length > before, "the timers for battery power were applied");
  h.setSettings({ suspendOnBatteryMinutes: 30, screenOffMinutes: 1 });
  await h.power.reconcile("settings");
  // A new start of the session server finds the holder running and leaves it.
  Object.assign(h.power, { sleepLock: undefined, idle: { available: null, config: undefined } });
  await h.power.reconcile("start");
  assert.deepEqual(units.missed, []);
});

test("a lock before sleep that could not be started is tried again", async () => {
  const h = harness();
  const run = h.power.runUser;
  let broken = true;
  h.power.runUser = async (command) => (broken && command.join(" ").includes("swayidle -w") ? { success: false, stderr: "not now" } : run(command));
  await h.power.initialize();
  await h.power.ready;
  broken = false;
  await h.power._tick();
  assert.ok(h.commands.some((c) => c.includes("--unit=appmage-sleep-lock ")));
});

test("logind waits long enough for the lock screen to start", () => {
  const read = (file) => fs.readFileSync(new URL(`../../../../../mkosi.extra/usr/lib/systemd/${file}`, import.meta.url), "utf8");
  const wait = Number(read("logind.conf.d/50-appmage-lock-before-sleep.conf").match(/^InhibitDelayMaxSec=(\d+)s$/mu)?.[1]);
  const start = Number(read("user/os-shell-lock.service").match(/^TimeoutStartSec=(\d+)s$/mu)?.[1]);
  assert.ok(start > 0 && wait >= start, `${wait} s for a start of up to ${start} s`);
});

test("on a virtual machine Suspend is hidden and refused, and never reaches logind", async () => {
  const h = harness({ machine: VM });
  await h.power.initialize();
  const state = await h.desktop.getSessionState();
  assert.equal(state.canSuspend, false, "hidden from power menus");
  const result = await h.desktop.requestAction("suspend", { origin: "assistant" });
  assert.equal(result.accepted, false);
  assert.equal(result.code, "SUSPEND_NOT_ALLOWED");
  assert.match(result.error, /virtual machine/u);
  assert.deepEqual(await h.desktop.performAction("suspend").then((r) => r.code), "SUSPEND_NOT_ALLOWED");
  assert.deepEqual(h.performed, []);
  assert.equal((await h.power.idleSuspend()).suspended, false);
  await h.power.ready;
  assert.doesNotMatch(fs.readFileSync(path.join(h.dir, "idle.conf"), "utf8"), /idle_suspend/u, "idle suspend never happens");
});

test("Suspend while a remote session is connected warns on screen; Suspend anyway goes ahead", async () => {
  const h = harness({ remoteUnits: [MEDIA] });
  await h.power.initialize();
  const sessionEnd = await withSessionEnd(h);
  const result = await h.desktop.requestAction("suspend", { origin: "assistant" });
  assert.equal(result.accepted, false);
  assert.equal(result.code, "REMOTE_SESSION_CONNECTED");
  assert.deepEqual(h.performed, [], "nothing happens until the person answers");
  const shown = h.emitted.find(([event]) => event === "session-end:confirm")?.[1];
  assert.equal(shown.action, "suspend");
  assert.equal(shown.reason, "remote");
  await assert.rejects(sessionEnd.decide(result.requestId, "when-done"), /now or cancelled/u);
  const again = await h.desktop.requestAction("suspend");
  await sessionEnd.decide(again.requestId, "now");
  assert.deepEqual(h.performed, ["os.power.suspend"]);
});

test("without a remote session Suspend goes straight through on hardware", async () => {
  const h = harness();
  await h.power.initialize();
  assert.equal((await h.desktop.requestAction("suspend")).accepted, true);
  assert.deepEqual(h.performed, ["os.power.suspend"]);
});

test("the idle suspend waits for a remote session and for other block inhibitors", async () => {
  const remote = harness({ remoteUnits: [MEDIA] });
  await remote.power.initialize();
  assert.deepEqual(await remote.power.idleSuspend(), { suspended: false, reason: "remote-session" });
  const inhibited = harness({ inhibitors: [["idle", "Backup", "Copying files", "block", 1000, 9]] });
  await inhibited.power.initialize();
  assert.equal((await inhibited.power.idleSuspend()).reason, "inhibited");
  assert.deepEqual(inhibited.performed, []);
  const free = harness();
  await free.power.initialize();
  assert.equal((await free.power.idleSuspend()).suspended, true);
  assert.deepEqual(free.performed, ["os.power.suspend"]);
});

test("the power mode goes through Root1, is read back, and a mode not offered is refused", async () => {
  const h = harness();
  await h.power.initialize();
  assert.equal((await h.power.setPowerMode("power-saver")).ok, true);
  assert.deepEqual(h.state.modeAsked, [["power-mode-set", "power-saver"]]);
  assert.ok(!h.commands.some((command) => command.includes("powerprofilesctl")), "polkit refuses this server");
  for (const [refused, code] of [["NotAuthorized", "NOT_AT_THIS_COMPUTER"], ["OperationFailed", "POWER_MODE_FAILED"]]) {
    h.state.modeRefused = refused;
    const answer = await h.power.setPowerMode("performance");
    assert.deepEqual([answer.ok, answer.code, answer.observed.powerMode], [false, code, "power-saver"]);
    assert.doesNotMatch(answer.error, /raw/u);
  }
  await assert.rejects(h.power.setPowerMode("turbo"), /power mode is one of/u);
  const state = await h.power.getState();
  assert.deepEqual(state.powerMode.profiles.map((p) => p.profile), ["performance", "balanced", "power-saver"]);
  assert.equal(state.machine.hasLid, true);
});

test("os-cfg power and the Assistant's os power are one definition", () => {
  assert.ok(CLI_GROUPS.includes(POWER_CLI));
  assert.deepEqual(Object.keys(POWER_CLI.commands).sort(), ["mode", "present", "set", "status", "suspend"]);
  assert.deepEqual(POWER_CLI.commands.set.to({ setting: "screenOffMinutes", value: "10" }), { rpc: "OSConfigurationRpc.setSetting", params: { group: "power", key: "screenOffMinutes", value: 10 } });
  assert.equal(settingValue("off"), false);
  assert.equal(settingValue("nothing"), "nothing");
  assert.deepEqual(POWER_CLI.commands.suspend.to(), { rpc: "PowerRpc.suspend", params: {} });
});

// ---- one answer for "can Suspend be offered" (reported 2026-12-16: Allow suspend off, Suspend still shown) ----

function privileged({ canSuspend = "yes", roles = ["os:user"] } = {}) {
  const calls = [];
  const svc = new OSPrivilegedActionService({}, { loginManagerFactory: async () => ({
    CanPowerOff: async () => "yes", CanReboot: async () => "yes", CanSuspend: async () => canSuspend,
    Suspend: async () => { calls.push("Suspend"); }, PowerOff: async () => {}, Reboot: async () => {},
  }) });
  svc.contextManager = { get: (key) => (key === "roles" ? roles : null) };
  return { svc, calls };
}

test("logind's \"inhibited\" (our own keep-awake held) still means Suspend is supported and can be requested", async () => {
  const { svc, calls } = privileged({ canSuspend: "inhibited" });
  assert.equal((await svc.capabilities()).canSuspend, true);
  assert.equal((await svc.requestAction("os.power.suspend")).accepted, true, "Suspend anyway reaches logind");
  assert.deepEqual(calls, ["Suspend"]);
  assert.equal((await privileged({ canSuspend: "na" }).svc.capabilities()).canSuspend, false);
});

test("the login screen may suspend; a caller with no role may not", async () => {
  const greeter = privileged({ roles: ["os:greeter"] });
  assert.equal((await greeter.svc.capabilities()).canSuspend, true);
  assert.equal((await greeter.svc.requestAction("os.power.suspend")).accepted, true);
  assert.deepEqual(greeter.calls, ["Suspend"]);
  assert.equal((await privileged({ roles: ["public"] }).svc.capabilities()).canSuspend, false);
});

async function loginScreen(options) {
  const h = harness({ desktopUser: false, ...options });
  await h.power.initialize();
  h.desktop.privilegedActions = privileged({ roles: ["os:greeter"], canSuspend: "inhibited" }).svc;
  return { h, state: await h.desktop.getSessionState(), availability: await h.desktop.suspendAvailability() };
}

test("before login the machine default decides: on for hardware, off on a VM, whatever a person chose", async () => {
  assert.equal((await loginScreen({ stored: { allowSuspend: false } })).state.canSuspend, true, "a person's setting does not apply before login");
  const vm = await loginScreen({ machine: VM, stored: { allowSuspend: true } });
  assert.equal(vm.state.canSuspend, false);
  assert.equal(vm.availability.reason, "not-allowed");
  assert.equal((await vm.h.desktop.requestAction("suspend")).code, "SUSPEND_NOT_ALLOWED");
});

test("the login screen never suspends over a remote session or a person's sleep block", async () => {
  const remote = await loginScreen({ remoteUnits: [MEDIA] });
  assert.deepEqual([remote.state.canSuspend, remote.availability.reason], [false, "remote-session"]);
  const refused = await remote.h.desktop.requestAction("suspend");
  assert.equal(refused.code, "REMOTE_SESSION_CONNECTED");
  assert.equal(refused.requestId, undefined, "no Suspend anyway dialog on the login screen");
  assert.deepEqual(remote.h.performed, []);
  const held = await loginScreen({ inhibitors: [["sleep:idle", "AppMageOS", "remote", "block", 1000, 5]] });
  assert.deepEqual([held.state.canSuspend, held.availability.reason], [false, "inhibited"]);
  const idleOnly = await loginScreen({ inhibitors: [["idle", "Video", "playing", "block", 1000, 6], ["sleep", "Realtime Kit", "x", "delay", 0, 7]] });
  assert.equal(idleOnly.state.canSuspend, true, "idle-only or delay locks do not stop a suspend chosen here");
});

async function surfaces({ allowSuspend, canSuspend = "yes" }) {
  const h = harness({ stored: { powerButton: "poweroff", ...(allowSuspend === undefined ? {} : { allowSuspend }) } });
  await h.power.initialize();
  h.desktop.privilegedActions = privileged({ canSuspend }).svc;
  const session = await h.desktop.getSessionState();
  const rpc = Object.create(SystemRpc.prototype);
  rpc.appServer = { getService: async (name) => {
    if (name === "OSConfigurationService") return { helpers: {} };
    return h.appServer.getService(name);
  } };
  rpc._readSystemControls = async () => ({ volume: 50 });
  const controls = await rpc.getSystemControls();
  return { session: session.canSuspend, controls: controls.canSuspend, h };
}

test("Quick Settings and the session menus read one answer: Allow suspend off hides Suspend in both", async () => {
  assert.deepEqual((({ session, controls }) => ({ session, controls }))(await surfaces({ allowSuspend: false })), { session: false, controls: false });
  assert.deepEqual((({ session, controls }) => ({ session, controls }))(await surfaces({ allowSuspend: true, canSuspend: "inhibited" })), { session: true, controls: true }, "during a remote session both still offer it");
  assert.deepEqual((({ session, controls }) => ({ session, controls }))(await surfaces({ allowSuspend: true, canSuspend: "na" })), { session: false, controls: false }, "logind cannot: neither offers it");
});

test("turning Allow suspend off tells every open surface to refresh", async () => {
  const { h } = await surfaces({ allowSuspend: true });
  h.emitted.length = 0;
  h.setSettings({ powerButton: "poweroff", allowSuspend: false });
  await h.power.reconcile("settings");
  assert.ok(h.emitted.some(([event, data]) => event === "system-controls-changed" && data?.type === "power-settings"));
  assert.equal((await h.desktop.getSessionState()).canSuspend, false);
});

test("a low-battery notice goes by itself when the charger is plugged in, and the critical one replaces the first", async () => {
  const h = harness(), list = [], gone = [];
  h.services.OSNotificationService = { listNotifications: () => list, addNotification: async (n) => { const at = list.findIndex((item) => item.id === n.id); if (at >= 0) list.splice(at, 1); list.push(n); },
    dismissNotification: (id) => { gone.push(id); list.splice(list.findIndex((item) => item.id === id), 1); } };
  const read = async (percentage, charging) => { h.power._battery = async () => ({ available: true, percentage, charging }); await h.power._checkBattery(); return list.map((n) => n.urgency); };
  assert.deepEqual(await read(9, false), ["normal"]);
  assert.deepEqual(await read(4, false), ["critical"]);
  assert.deepEqual(await read(3, false), ["critical"]);
  assert.deepEqual(await read(3, true), []);
  await read(4, true);
  assert.equal(gone.length, 1);
  assert.deepEqual(await read(4, false), ["critical"], "unplugged again: said again");
});

test("a recording of sound only, whose screen may turn off, holds off the idle suspend until it ends", async () => {
  const h = harness({ stored: { powerButton: "poweroff" } });
  let recording = true;
  h.power.holdOffIdleSuspend(() => (recording ? "recording" : null));
  assert.deepEqual(await h.power.idleSuspend(), { suspended: false, reason: "recording" });
  recording = false;
  assert.equal((await h.power.idleSuspend()).suspended, true);
});

// ---- what protects shows what works, not what is stored ---------------------------------------

/** systemd's answer for our units: those in DEAD do not run. The person is told through tellNotApplied. */
function protecting(options, dead, state = "failed") {
  const h = harness(options);
  const run = h.power.runUser, told = [];
  h.power.runUser = async (command) => {
    const answer = await run(command);
    const units = command.filter((part) => part.endsWith(".service"));
    return command.includes("is-active") ? { ...answer, stdout: units.map((unit) => (dead.has(unit.replace(".service", "")) ? state : "active")).join("\n").repeat(back.silent ? 0 : 1) } : answer;
  };
  const get = h.appServer.getService;
  h.appServer.getService = async (name) => { const service = await get(name); if (name === "OSConfigurationService") service.tellNotApplied = async (details) => { told.push(details); }; return service; };
  const back = { ...h, told, silent: false };
  h.power.settleMs = 0;
  return back;
}

test("a screen lock that does not run is said to be off, whatever is stored", async () => {
  const dead = new Set(["appmage-sleep-lock"]);
  const h = protecting({ stored: { lockAfterScreenOff: true, screenOffMinutes: 5 } }, dead);
  await h.power.initialize();
  await h.power.ready;
  assert.deepEqual((await h.power.getState()).lock, { chosen: true, inForce: false });
  assert.equal((await h.power.settingsInForce()).lockAfterScreenOff, false);
  await assert.rejects(h.power.applySettings({ lockAfterScreenOff: true, screenOffMinutes: 5 }, { lockAfterScreenOff: false, screenOffMinutes: 5 }), { code: "LOCK_NOT_IN_FORCE" });
  assert.deepEqual(h.told, []);
  await h.power.applySettings({ lockAfterScreenOff: true, screenOffMinutes: 5, powerButton: "ask" }, { lockAfterScreenOff: true, screenOffMinutes: 5, powerButton: "nothing" }); // another change stays
  assert.deepEqual(h.told, [{ group: "power", reason: "LOCK_NOT_IN_FORCE", saved: true }]);
  dead.clear();
  assert.deepEqual((await h.power.getState()).lock, { chosen: true, inForce: true });
});

test("a lock that ends later is started again, and told once when that does not help", async () => {
  let clock = 0;
  const dead = new Set();
  const h = protecting({ stored: { lockAfterScreenOff: true, screenOffMinutes: 5 }, now: () => clock }, dead);
  await h.power.initialize();
  await h.power.ready;
  const ticks = async (count) => { for (let i = 0; i < count; i += 1) { clock += 10_000; await h.power._tick(); } };
  const starts = () => h.commands.filter((c) => c.includes("--unit=appmage-sleep-lock")).length;
  await ticks(7);
  assert.deepEqual([h.told.length, starts()], [0, 0]);
  dead.add("appmage-sleep-lock").add("appmage-idle");
  await ticks(6);
  assert.equal(starts(), 1, "started again before anybody is told");
  await ticks(2);
  assert.equal(h.told.length, 1);
  h.silent = true; // systemd does not answer: what was said stays said
  await ticks(12);
  h.silent = false;
  await ticks(12);
  assert.equal(h.told.length, 1);
  dead.clear();
  await ticks(12);
  dead.add("appmage-idle");
  await ticks(14);
  assert.equal(h.told.length, 2, "it had worked in between");
});

test("a lock that only waits to be started is not known shortly after the sign-in, and then not in force", async () => {
  let clock = 0;
  const h = protecting({ stored: { lockAfterScreenOff: true, screenOffMinutes: 5 }, now: () => clock }, new Set(["appmage-sleep-lock"]), "activating");
  await h.power.initialize();
  await h.power.ready;
  assert.equal((await h.power.getState()).lock.inForce, null);
  clock = 31_000;
  assert.equal((await h.power.getState()).lock.inForce, false);
});

test("the Assistant and os-cfg get the page's answer about the lock and the lid", async () => {
  const { default: OSConfigurationService } = await import("../src/server/services/OSConfigurationService.js");
  const works = { lockAfterScreenOff: false, lidOnAc: "nothing", lidOnBattery: null };
  const stored = { lockAfterScreenOff: true, lidOnAc: "lock", lidOnBattery: "lock" };
  const service = Object.create(OSConfigurationService.prototype);
  Object.defineProperty(service, "log", { value: { warn() {} } });
  let writes = 0;
  Object.assign(service, { getSettings: async () => ({ ...stored }), appServer: { getService: async () => ({ settingsInForce: async () => works }) },
    updateSettingsStrict: async (_group, update, _user, { onSaved }) => { if (await update({ ...stored })) writes += 1; onSaved(true); } });
  const get = async (key) => { const { value, chosen, inForce } = await service.getSetting("power", key, {}); return [value, chosen, inForce]; };
  assert.deepEqual([await get("lockAfterScreenOff"), await get("lidOnAc"), await get("lidOnBattery")], [[false, true, false], ["nothing", "lock", false], ["lock", "lock", null]]);
  const answer = await service.setSetting("power", "lockAfterScreenOff", true, {});
  assert.deepEqual([answer.ok, answer.verified, answer.inForce, writes], [false, false, false, 1], "chosen again: tried again, and not called done");
  works.lockAfterScreenOff = true;
  assert.equal((await service.setSetting("power", "lockAfterScreenOff", true, {})).verified, true);
});

test("a lid that logind keeps shows what logind does, and says when that does not lock", async () => {
  const h = protecting({ stored: { lidOnAc: "lock", lidOnBattery: "lock" }, refuseLocks: true, lid: { LidIsPresent: true, LidIsClosed: false, OnBattery: false } }, new Set());
  await h.power.initialize();
  await h.power.ready;
  h.power.logind = { ...h.power.logind, HandleLidSwitch: "ignore", HandleLidSwitchExternalPower: "" };
  const { lid } = await h.power.getState();
  assert.deepEqual([lid.now, lid.locks], [{ battery: "nothing", ac: "nothing" }, false]);
  await assert.rejects(h.power.applySettings({ lidOnAc: "lock", lidOnBattery: "lock" }, { lidOnAc: "nothing", lidOnBattery: "nothing" }), { code: "LID_DOES_NOT_LOCK" });
  h.state.refuseLocks = false;
  h.power.refused.clear();
  assert.equal((await h.power.getState()).lid.locks, true);
});

test("a presentation pauses the screen's own lock without calling it broken; the lock before a sleep still counts", async () => {
  let clock = 0;
  const dead = new Set(["appmage-idle"]);
  const h = protecting({ stored: { lockAfterScreenOff: true, screenOffMinutes: 5 }, now: () => clock }, dead);
  await h.power.initialize();
  await h.power.ready;
  assert.equal((await h.power.getState()).lock.inForce, false, "outside a presentation the idle program has to run");
  await h.power.setPresentation(true);
  const state = await h.power.getState();
  assert.deepEqual([state.presentation, state.lock], [true, { chosen: true, inForce: true }], "the page says that it is paused");
  for (clock of [200_000, 400_000]) await h.power._tick();
  assert.deepEqual(h.told, [], "nobody is told that the lock is broken");
  dead.add("appmage-sleep-lock");
  assert.equal((await h.power.getState()).lock.inForce, false);
  dead.delete("appmage-sleep-lock");
  await h.power.setPresentation(false);
  assert.equal((await h.power.getState()).lock.inForce, false, "asked in full again when it ends");
});

// ---- lid beside another monitor, presentation mode ---------------------------------------------------------

test("the screens follow the lid, and with the other monitor gone a closed lid counts again", async () => {
  const lid = { LidIsPresent: true, LidIsClosed: false, OnBattery: false };
  const h = harness({ lid, stored: { lidOnAc: "lock", powerButton: "poweroff" } });
  await h.power.initialize();
  await h.power.ready;
  const acted = [];
  h.power._act = async (action, origin) => { acted.push([action, origin]); };
  assert.deepEqual(h.lids, []);
  h.change({ LidIsClosed: true });
  h.change({ OnBattery: false });
  await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual(h.lids, [true], "once for each change of the lid");
  acted.length = 0;
  await h.power.monitorsChanged(["eDP-1", "HDMI-A-1"]);
  assert.deepEqual(acted, []);
  await h.power.monitorsChanged(["eDP-1"]);
  assert.deepEqual(acted, [["lock", "lid"]]);
  h.change({ LidIsClosed: false });
  await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual(h.lids, [true, false]);

  const closed = harness({ lid: { ...lid, LidIsClosed: true } });
  await closed.power.initialize();
  await closed.power.ready;
  assert.deepEqual(closed.lids, [true], "signed in with the lid closed");
});

test("a projector plugged in after presentation mode was switched on ends it when it is unplugged", async () => {
  const h = harness({ stored: { powerButton: "poweroff" } });
  await h.power.initialize();
  await h.power.ready;
  h.power.config.getDisplays = async () => [{ name: "eDP-1", enabled: true }];
  await h.power.setPresentation(true);
  await h.power.monitorsChanged(["eDP-1"]);
  assert.equal(h.power.presenting, true, "no projector was there yet");
  await h.power.monitorsChanged(["eDP-1", "HDMI-A-1"]);
  assert.equal(h.power.presenting, true);
  await h.power.monitorsChanged(["eDP-1"]);
  assert.equal(h.power.presenting, false);
});

test("presentation mode without another display ends after its time and says so; a projector lifts the limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness({ stored: { powerButton: "poweroff" } });
  await h.power.initialize();
  await h.power.ready;
  const said = [];
  h.services.OSNotificationService = { refreshFocus: async () => {}, addNotification: async (n) => { said.push(n.title); } };
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => { setImmediate(r); }); };
  const hour = 60 * 60 * 1000;
  h.power.config.getDisplays = async () => [{ name: "eDP-1", enabled: true }];
  await h.power.setPresentation(true);
  assert.equal((await h.power.getState()).presentationMinutesLeft, 120);
  t.mock.timers.tick(hour);
  await h.power.setPresentation(true);
  t.mock.timers.tick(1.5 * hour);
  await settle();
  assert.equal(h.power.presenting, true, "switched on again: two hours from then");
  t.mock.timers.tick(hour);
  await settle();
  assert.equal(h.power.presenting, false);
  assert.equal(h.power.held.keepAwake, false);
  // The words come from a dictionary file; setTimeout is pretended here.
  for (const end = performance.now() + 5000; !said.length && performance.now() < end;) await settle();
  assert.deepEqual(said, ["Presentation mode ended"]);
  assert.equal((await h.power.getState()).presentationMinutesLeft, null);

  await h.power.setPresentation(true);
  await h.power.monitorsChanged(["eDP-1", "HDMI-A-1"]);
  assert.equal((await h.power.getState()).presentationMinutesLeft, null, "its end is the projector's now");
  t.mock.timers.tick(24 * hour);
  await settle();
  assert.equal(h.power.presenting, true);
  await h.power.setPresentation(false);
  assert.equal(said.length, 1, "ended by hand: nothing to say");
});

test("presentation mode: awake, no screen-off, no lock, until switched off or the projector is unplugged", async () => {
  const h = harness({ stored: { powerButton: "poweroff", screenOffMinutes: 5 } });
  fs.writeFileSync(path.join(h.dir, "wayfire.ini"), "[core]\nplugins = x\n\n[command]\n");
  h.state.displays = [{ name: "eDP-1", enabled: true }, { name: "HDMI-A-1", enabled: true }];
  await h.power.initialize();
  await h.power.ready;
  let followed = 0;
  h.services.OSNotificationService = { refreshFocus: async () => { followed += 1; } };
  const ini = () => fs.readFileSync(path.join(h.dir, "wayfire.ini"), "utf8");
  assert.match(ini(), /dpms_timeout = 300/u);
  assert.match(fs.readFileSync(path.join(h.dir, "idle.conf"), "utf8"), /timeout 305/u);
  assert.deepEqual(await h.power.setPresentation(true), { ok: true, verified: true, on: true });
  assert.equal(h.power.held.keepAwake, true);
  assert.match(ini(), /dpms_timeout = -1/u);
  assert.equal(fs.existsSync(path.join(h.dir, "idle.conf")), false, "nothing by itself");
  assert.match(fs.readFileSync(path.join(h.dir, "sleep-lock.conf"), "utf8"), /^before-sleep/mu, "a sleep chosen by hand still locks");
  assert.equal(h.power.held.buttons, "", "the lid and power button keep doing what they did");
  assert.equal((await h.power.getState()).presentation, true);
  assert.equal((await h.power.getState()).remote.keepAwake, false);
  await h.power.monitorsChanged(["eDP-1", "HDMI-A-1", "DP-1"]);
  assert.equal(h.power.presenting, true, "another monitor changes nothing");
  await h.power.monitorsChanged(["eDP-1"]);
  assert.equal(h.power.presenting, false);
  assert.equal(h.power.held.keepAwake, false);
  assert.match(ini(), /dpms_timeout = 300/u);
  assert.equal(followed, 2);
  // On the laptop's own screen no unplugging ends it.
  h.state.displays = [{ name: "eDP-1", enabled: true }];
  await h.power.setPresentation(true);
  await h.power.monitorsChanged(["eDP-1"]);
  assert.equal(h.power.presenting, true);
});

test("presentation mode with a refused lock is on, but not claimed as kept awake; the lid stays with logind", async (t) => {
  let clock = 0;
  const h = harness({ stored: { powerButton: "poweroff" }, refuseLocks: true, now: () => clock });
  t.after(() => h.power.destroy());
  await h.power.initialize();
  await h.power.ready;
  const said = await h.power.setPresentation(true);
  assert.deepEqual([said.ok, said.verified, said.on], [true, false, true]);
  assert.match(said.note, /could not be locked against sleep/u);
  const state = await h.power.getState();
  assert.deepEqual([state.presentation, state.remote.keepAwake, state.lid.handledBy], [true, false, "logind"]);
  assert.equal(h.commands.some((c) => c.includes("--unit=appmage-power-buttons")), false, "a presentation leaves the lid and the button alone");
  // The lock is taken later without anything else changing.
  h.state.refuseLocks = false;
  clock = 3 * 60_000;
  await h.power._tick();
  assert.equal(h.power._keepsAwake(), true);
  assert.equal((await h.power.getState()).remote.keepAwake, false, "awake for the presentation, not for a remote session");
  assert.deepEqual(await h.power.setPresentation(false), { ok: true, verified: true, on: false });
});
