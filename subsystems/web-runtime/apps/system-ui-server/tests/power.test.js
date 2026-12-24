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

function harness({ machine = HARDWARE, remoteUnits = [], stored = {}, inhibitors = [], desktopUser = true, lid = { LidIsPresent: true, LidIsClosed: false, OnBattery: false } } = {}) {
  const commands = [];
  const performed = [];
  const emitted = [];
  let settings = { ...stored };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "power-"));
  const state = { remoteUnits };
  const systemBus = {
    getAll: async (service) => {
      if (service === "org.freedesktop.login1") return { ...LOGIND, Docked: false };
      if (service === "org.freedesktop.UPower") return lid;
      if (service === "org.freedesktop.UPower.PowerProfiles") return { ActiveProfile: "balanced", Profiles: [{ Profile: "performance" }, { Profile: "balanced" }, { Profile: "power-saver" }], PerformanceDegraded: "" };
      throw new Error("unknown");
    },
    call: async (service, _p, _i, method) => {
      if (method === "ListUnitsByPatterns") return state.remoteUnits;
      if (method === "ListInhibitors") return inhibitors;
      throw new Error(method);
    },
    onChange: async () => () => {},
  };
  const config = {
    getSettings: async () => ({ ...settings }),
    runAsSessionOwner: (fn) => fn(),
    onSettingsSaved: () => () => {},
    getCurrentUserPath: () => path.join(dir, "wayfire.ini"),
  };
  const services = {};
  const appServer = {
    io: { emit: (event, data) => emitted.push([event, data]) },
    getService: async (name) => {
      if (name === "OSConfigurationService") return config;
      if (services[name]) return services[name];
      throw Object.assign(new Error(`no ${name}`), { code: "SERVICE_NOT_FOUND" });
    },
  };
  const power = new PowerService(appServer, { deps: {
    systemBus, detectMachine: async () => machine, desktopUser, pollMs: 0, idleConfPath: path.join(dir, "idle.conf"),
    runUser: async (command) => { commands.push(command.join(" ")); return { success: true, stdout: command.at(-1).startsWith("command -v") ? "/usr/bin/swayidle\n" : "" }; },
  } });
  services.PowerService = power;
  const desktop = new DesktopSessionService(appServer);
  desktop.privilegedActions = { requestAction: async (action) => { performed.push(action); return { accepted: true, action }; }, capabilities: async () => ({ canPowerOff: true, canReboot: true, canSuspend: true }) };
  desktop.identity = { getCurrentUser: () => ({ uid: 1000 }) };
  desktop.contextManager = { get: () => null };
  services.DesktopSessionService = desktop;
  return { power, desktop, services, appServer, commands, performed, emitted, dir, state, setSettings: (s) => { settings = { ...s }; } };
}

async function withSessionEnd(h) {
  const svc = new SessionEndService({ ...h.appServer, getService: async (name) => {
    if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => h.dir, getSettings: async () => ({ language: "en" }) };
    return h.appServer.getService(name);
  } });
  await svc.initialize();
  svc.inhibitor = new ShutdownInhibitor({ spawn: null });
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
  assert.match(hold, /systemd-inhibit --what=sleep:idle --mode=block --who=AppMageOS/u);
  assert.equal(h.power.held.keepAwake, true);
  h.state.remoteUnits = [];
  await h.power._tick();
  assert.equal(h.power.held.keepAwake, false);
  assert.ok(h.commands.some((c) => c.startsWith("systemctl --user stop appmage-power-keep-awake.service")), "released");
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
  assert.ok(h.commands.at(-1).startsWith("systemctl --user stop appmage-idle.service"));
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

test("the power mode goes through power-profiles-daemon in the user's session and refuses a mode not offered", async () => {
  const h = harness();
  await h.power.initialize();
  await h.power.setPowerMode("power-saver");
  assert.ok(h.commands.includes("powerprofilesctl set power-saver"));
  await assert.rejects(h.power.setPowerMode("turbo"), /power mode is one of/u);
  const state = await h.power.getState();
  assert.deepEqual(state.powerMode.profiles.map((p) => p.profile), ["performance", "balanced", "power-saver"]);
  assert.equal(state.machine.hasLid, true);
});

test("os-cfg power and the Assistant's os power are one definition", () => {
  assert.ok(CLI_GROUPS.includes(POWER_CLI));
  assert.deepEqual(Object.keys(POWER_CLI.commands).sort(), ["mode", "set", "status", "suspend"]);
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
