import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import OSPrivilegedActionService from "../src/server/services/OSPrivilegedActionService.js";

const root = path.resolve(import.meta.dirname, "../../../../..");

function appServer(roles = ["os:user"]) {
  return {
    log: { info() {}, warn() {}, error() {}, debug() {} },
    getContextManager: () => ({ get: key => key === "roles" ? roles : null })
  };
}

test("power actions use logind capability and action methods", async () => {
  const calls = [];
  const manager = {
    CanPowerOff: async () => "yes",
    CanReboot: async () => "yes",
    CanSuspend: async () => "yes",
    PowerOff: async interactive => calls.push(["PowerOff", interactive]),
    Reboot: async interactive => calls.push(["Reboot", interactive]),
    Suspend: async interactive => calls.push(["Suspend", interactive])
  };
  const service = new OSPrivilegedActionService(appServer(), { loginManagerFactory: () => manager });
  assert.equal((await service.requestAction("os.power.poweroff")).accepted, true);
  assert.equal((await service.requestAction("os.power.reboot")).accepted, true);
  assert.equal((await service.requestAction("os.power.suspend")).accepted, true);
  assert.deepEqual(calls, [["PowerOff", false], ["Reboot", false], ["Suspend", false]]);
});

test("power service does not bypass logind with process execution", () => {
  const source = fs.readFileSync(path.join(serverRoot(), "services/OSPrivilegedActionService.js"), "utf8");
  assert.doesNotMatch(source, /systemctl|shutdown\s+-|execFile|spawn/);
  assert.match(source, /org\.freedesktop\.login1/);
});

test("product backend has no generic root-command or classic-user mutation path", () => {
  const serverRoot = path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server");
  const source = fs.readdirSync(path.join(serverRoot, "services"))
    .filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(serverRoot, "services", name), "utf8"))
    .join("\n");
  assert.doesNotMatch(source, /sudo -n -- sh -c/);
  assert.doesNotMatch(source, /\b(?:useradd|userdel|usermod|chpasswd)\b/);
  assert.doesNotMatch(source, /OSUserSyncService/);
});

test("homed user listing does not reject the default uid 961 account", () => {
  const source = fs.readFileSync(path.join(serverRoot(), "services/HomedUserService.js"), "utf8");
  assert.match(source, /home\.endsWith\("\.homedir"\)/);
  assert.doesNotMatch(source, /filter\(user => user\.uid >= 1000/);
});

test("airplane mode no longer mutates wired links or restarts networkd", () => {
  const source = fs.readFileSync(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/rpc/SystemRpc.js"), "utf8");
  const airplane = source.slice(source.indexOf('type === "airplane"'), source.indexOf('type === "powerMode"'));
  assert.doesNotMatch(airplane, /rfkill|ip link|systemd-networkd/);
  assert.match(airplane, /NetworkService/);
  assert.match(airplane, /BluetoothService/);
});

test("timezone and hostname mutations use native systemd D-Bus APIs", () => {
  const source = fs.readFileSync(path.join(serverRoot(), "services/SystemBusSettingsService.js"), "utf8");
  assert.match(source, /org\.freedesktop\.timedate1/);
  assert.match(source, /SetTimezone/);
  assert.match(source, /org\.freedesktop\.hostname1/);
  assert.match(source, /SetStaticHostname/);
  assert.match(source, /GetAll\("org\.freedesktop\.timedate1"\)/);
  assert.doesNotMatch(source, /SetNTP/, "network time is an administrator's: Root1 SetAutomaticTime");
});

test("elevation tokens are app-bound, memory-only, and explicitly revocable", () => {
  const clientRoot = path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/client");
  const client = fs.readdirSync(path.join(clientRoot, "components"))
    .filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(clientRoot, "components", name), "utf8"))
    .join("\n");
  const service = fs.readFileSync(path.join(serverRoot(), "services/OSElevationService.js"), "utf8");
  assert.doesNotMatch(client, /sessionStorage\.(?:get|set|remove)Item\(["'`]appmage\.elevationToken/);
  assert.doesNotMatch(service, /hasRecentVerifiedGrant/);
  assert.match(service, /revokeAllForCurrentUser/);
  assert.match(service, /kind: "revoke"/);
});

test("all clock surfaces consume authoritative locale time settings", () => {
  const components = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client/components");
  for (const relative of [
    "login/OsLoginShell.js", "lock/OsLockScreen.js", "desktop/OsDesktopCanvas.js",
    "panel/OsDesktopPanel.js", "overlays/OsCalendarPanel.js", "applets/ClockApplet.js"
  ]) {
    const source = fs.readFileSync(path.join(components, relative), "utf8");
    assert.match(source, /timezone|systemTimezone/, `${relative} must consume the system timezone`);
    assert.match(source, /use24h|systemUse24h/, `${relative} must consume the hour-cycle preference`);
  }
});

function serverRoot() {
  return path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server");
}
