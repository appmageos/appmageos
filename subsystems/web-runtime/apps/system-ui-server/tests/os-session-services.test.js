import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import OSIdentityService from "../src/server/services/OSIdentityService.js";
import OSSessionService from "../src/server/services/OSSessionService.js";
import OSProcessService from "../src/server/services/OSProcessService.js";
import OSElevationService from "../src/server/services/OSElevationService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

function createContextManager(initialStore = {}) {
  const store = { ...initialStore };
  return {
    getStore() {
      return store;
    },
    get(key) {
      return store[key];
    },
    set(key, value) {
      store[key] = value;
    }
  };
}

function createAppServer(contextManager) {
  const services = new Map();
  const appServer = {
    log: {
      info() {},
      warn() {},
      error() {},
      debug() {}
    },
    getContextManager() {
      return contextManager;
    },
    getFrameworkCodeRoot() {
      return "/home/alex/Projects/AppBuilder/framework/src";
    },
    getAppCodeRoot() {
      return "/home/alex/Projects/AppMageOS/subsystems/web-runtime/apps/core/src";
    },
    getEventManager() {
      return {
        on() {},
        emit() {},
        fireLocal() {}
      };
    },
    getCommandManager() {
      return {
        registerCommand() {},
        unregisterCommand() {}
      };
    },
    async getService(name) {
      if (services.has(name)) return services.get(name);
      if (name === "OSIdentityService") {
        const service = new OSIdentityService(appServer, {});
        services.set(name, service);
        return service;
      }
      if (name === "OSSessionService") {
        const service = new OSSessionService(appServer, {});
        services.set(name, service);
        await service.initialize();
        return service;
      }
      if (name === "OSProcessService") {
        const service = new OSProcessService(appServer, {});
        services.set(name, service);
        await service.initialize();
        return service;
      }
      if (name === "OSConfigurationService") {
        const service = new OSConfigurationService(appServer, {});
        services.set(name, service);
        await service.initialize();
        return service;
      }
      if (name === "OSElevationService") {
        const service = new OSElevationService(appServer, {});
        services.set(name, service);
        await service.initialize();
        return service;
      }
      if (name === "DesktopWindowService") {
        return {
          listCompositorWindows: async () => [],
          performWindowAction: async () => {}
        };
      }
      if (name === "DesktopAppRegistryService") {
        const service = new DesktopAppRegistryService(appServer, { watch: false });
        services.set(name, service);
        await service.initialize();
        return service;
      }
      throw new Error(`Unknown service: ${name}`);
    }
  };
  return appServer;
}

test("OSSessionService signs and verifies user identity tokens", async () => {
  process.env.APPMAGE_OS_SESSION_SECRET = "test-secret";
  const contextManager = createContextManager();
  const appServer = createAppServer(contextManager);
  const sessionService = await appServer.getService("OSSessionService");
  const current = os.userInfo();
  sessionService.identity.resolveUserByName = username => ({
    username,
    uid: current.uid,
    gid: current.gid,
    home: current.homedir,
    shell: current.shell || "/bin/sh",
    roles: ["os:user"]
  });

  const { token, session } = sessionService.createSessionForUser({
    username: current.username,
    uid: current.uid,
    gid: current.gid,
    home: current.homedir,
    shell: current.shell || "/bin/sh",
    roles: ["os:user"]
  });

  const verified = sessionService.verifyToken(token);
  assert.equal(verified.username, current.username);
  assert.equal(verified.userId, `unix:${current.uid}`);
  assert.deepEqual(verified.roles, ["os:user"]);
  assert.equal(session.userId, `unix:${current.uid}`);
});

test("OSElevationService grants scoped app-lifetime tokens", async () => {
  process.env.APPMAGE_OS_ELEVATION_SECRET = "test-elevation-secret";
  const contextManager = createContextManager({
    osUser: {
      userId: "unix:1004",
      username: "dana",
      uid: 1004,
      gid: 1004,
      home: "/home/dana",
      runtimeDir: "/run/user/1004",
      roles: ["os:user", "os:admin"]
    }
  });
  const appServer = createAppServer(contextManager);
  const elevationService = await appServer.getService("OSElevationService");

  const user = contextManager.get("osUser");
  const grant = elevationService.grantElevation({
    user,
    appId: "org.appmage.Settings",
    windowId: "settings-admin",
    scopes: ["app.launch.elevated", "settings.system"],
    reason: "Open Settings as Administrator",
    method: "test"
  });

  assert.equal(grant.granted, true);
  assert.equal(
    elevationService.verifyElevationToken(grant.elevationToken, {
      appId: "org.appmage.Settings",
      scopes: ["settings.system"]
    })?.appId,
    "org.appmage.Settings"
  );
  assert.equal(
    elevationService.verifyElevationToken(grant.elevationToken, {
      appId: "org.appmage.Files",
      scopes: ["settings.system"]
    }),
    null
  );
  assert.equal(await elevationService.hasPasswordlessSudo(user), false,
    "an existing app grant must not authenticate a new elevation request");

  const brokerRequests = [];
  elevationService.notifySessionAgent = async request => brokerRequests.push(request);
  assert.equal(await elevationService.revokeElevationToken(grant.elevationToken), true);
  assert.equal(elevationService.verifyElevationToken(grant.elevationToken), null);
  assert.deepEqual(brokerRequests.at(-1), { kind: "revoke" });
});

function elevationHarness({ answer, assistant } = {}) {
  const user = { userId: "unix:1004", username: "dana", uid: 1004, gid: 1004, home: "/home/dana", runtimeDir: "/run/user/1004", roles: ["os:user", "os:admin"] };
  const contextManager = createContextManager({ osUser: user });
  const appServer = createAppServer(contextManager);
  const requests = [];
  return appServer.getService("OSElevationService").then((service) => {
    service.notifySessionAgent = async (request) => { requests.push(request); return request.kind === "authenticate" ? answer(request) : null; };
    if (assistant) {
      const real = service.appServer.getService.bind(service.appServer);
      service.appServer.getService = async (name) => (name === "AIAgentService" ? assistant : real(name));
    }
    return { service, requests, user };
  });
}
const openFor = (ms) => (request) => ({ expiresAt: Object.fromEntries(request.scopes.map((scope) => [scope, Date.now() + ms])) });

test("root checks the password and opens the approval; the token never outlives it", async () => {
  const { service, requests } = await elevationHarness({ answer: openFor(60_000) });
  const asked = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"] });
  assert.equal(asked.requiresPassword, true);
  assert.deepEqual(requests, [], "nothing is opened without a password");
  const grant = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"], password: "pw" });
  assert.deepEqual(requests, [{ kind: "authenticate", password: "pw", scopes: ["settings.system"] }]);
  assert.equal(grant.granted, true);
  assert.ok(grant.elevation.expiresAt <= Date.now() + 60_000);
  assert.ok(service.verifyElevationToken(grant.elevationToken, { appId: "org.appmage.Settings", scopes: ["settings.system"] }));
});

test("a wrong password may be typed again; an agent that can't answer gives no token", async () => {
  for (const [code, requiresPassword] of [["BadSecret", true], ["RateLimited", true], ["TooManyAttempts", true], ["OperationFailed", false], [null, false]]) {
    const { service } = await elevationHarness({ answer: () => { throw Object.assign(new Error("x"), { code }); } });
    const result = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"], password: "pw" });
    assert.deepEqual([result.granted, result.requiresPassword, result.elevationToken], [false, requiresPassword, undefined], String(code));
    assert.equal(service.activeElevations.size, 0);
  }
});

test("a wait after wrong passwords is told apart from a wrong password, with the time left", async () => {
  const say = async (code, message) => {
    const { service } = await elevationHarness({ answer: () => { throw Object.assign(new Error(message), { code }); } });
    const { code: answer, retryAfterSeconds } = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"], password: "pw" });
    return [answer, retryAfterSeconds];
  };
  assert.deepEqual(await say("BadSecret", "Authentication failed."), ["wrong-password", undefined]);
  assert.deepEqual(await say("RateLimited", "A password is already being checked."), ["busy", undefined]);
  assert.deepEqual(await say("TooManyAttempts", "Too many attempts; try again in 65 seconds."), ["too-many-attempts", 65]);
});

test("the prompt says when the password covers more than the command it names", async () => {
  for (const [digests, series] of [[null, true], [["a".repeat(64)], undefined]]) {
    const { service } = await elevationHarness({ answer: openFor(60_000), assistant: { approvedRootJobs: async () => digests } });
    assert.equal((await service.requestElevation({ appId: "org.appmage.Agent", scopes: ["agent.run-privileged"], approvalId: "a" })).series, series);
    assert.equal((await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"] })).series, undefined);
  }
});

test("the Assistant's approval names its root commands when the password is asked every time", async () => {
  const digests = ["a".repeat(64)];
  const { service, requests } = await elevationHarness({ answer: openFor(60_000), assistant: { approvedRootJobs: async (id) => (id === "ap1" ? digests : []) } });
  const ask = (more) => service.requestElevation({ appId: "org.appmage.Agent", password: "pw", ...more });
  await ask({ scopes: ["agent.run-privileged"], approvalId: "ap1" });
  assert.deepEqual(requests.at(-1).digests, digests);
  await ask({ scopes: ["agent.run-privileged"] });
  assert.deepEqual(requests.at(-1).digests, [], "a request that is not waiting covers no command");
  await ask({ scopes: ["settings.system"], approvalId: "ap1" });
  assert.equal("digests" in requests.at(-1), false);
});

test("a recovery-key approval is spent on one action, and closing approvals names what stays", async () => {
  // disk-encryption-and-home-storage.md §5.8/§13: Root1 uses the approval up with the action.
  const { service, requests } = await elevationHarness({ answer: openFor(120_000) });
  const disk = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["disk.recovery-key"], password: "pw" });
  const need = { appId: "org.appmage.Settings", scope: "disk.recovery-key" };
  assert.equal(await service.armOneTimeGrant(disk.elevationToken, { ...need, appId: "org.appmage.Files" }), false);
  assert.equal(await service.armOneTimeGrant(disk.elevationToken, need), true);
  assert.equal(await service.armOneTimeGrant(disk.elevationToken, need), false, "the approval is spent");
  assert.deepEqual(requests.map((request) => request.kind), ["authenticate"], "this process opens nothing itself");

  const first = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"], password: "pw" });
  const second = await service.requestElevation({ appId: "org.appmage.Agent", scopes: ["disk.manage"], password: "pw" });
  assert.equal(await service.armOneTimeGrant(first.elevationToken, { ...need, scope: "settings.system" }), false);
  await service.revokeElevationToken(first.elevationToken);
  assert.deepEqual(requests.at(-1), { kind: "revoke", keep: { "disk.manage": second.elevation.expiresAt } });
  await service.revokeAllForCurrentUser();
  assert.deepEqual(requests.at(-1), { kind: "revoke" });
});

test("OSIdentityService prefers trusted async context user", async () => {
  const contextManager = createContextManager({
    osUser: {
      userId: "unix:1002",
      username: "bob",
      uid: 1002,
      gid: 1002,
      home: "/home/bob",
      runtimeDir: "/run/user/1002",
      roles: ["os:user"]
    }
  });
  const appServer = createAppServer(contextManager);
  const identity = await appServer.getService("OSIdentityService");

  const user = identity.requireCurrentUser();
  assert.equal(user.username, "bob");
  assert.equal(user.home, "/home/bob");
});

test("OSProcessService builds commands under the authenticated user boundary", async () => {
  const contextManager = createContextManager({
    osUser: {
      userId: "unix:1003",
      username: "carol",
      uid: 1003,
      gid: 1003,
      home: "/home/carol",
      runtimeDir: "/run/user/1003",
      roles: ["os:user"]
    }
  });
  const appServer = createAppServer(contextManager);
  const processService = await appServer.getService("OSProcessService");

  const { file, args, env } = processService.buildUserCommand(["/usr/bin/appmage-terminal"], { transientUnit: true });
  const command = [file, ...args].join(" ");
  assert.equal(env.HOME, "/home/carol");
  assert.equal(env.USER, "carol");
  assert.equal(env.XDG_RUNTIME_DIR, "/run/user/1003");
  assert.equal(env.APPMAGE_THEME, "dark");
  assert.equal(env.GTK_THEME, "Adwaita:dark");
  assert.equal(env.GDK_BACKEND, "wayland");
  assert.equal(env.QT_QPA_PLATFORM, "wayland");
  assert.equal(env.MOZ_ENABLE_WAYLAND, "1");
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.LANGUAGE, "en_US");
  assert.equal(env.LC_MESSAGES, "en_US.UTF-8");
  assert.equal(env.TZ, undefined, "native apps must inherit the system timezone when no user override exists");
  assert.match(command, /systemd-run --user --no-block --collect.*-- bash -c .* \/usr\/bin\/appmage-terminal$/);
  // A launched app's stdout chatter stays out of the journal; its stderr still goes there.
  assert.ok(args.includes("--expand-environment=no"), "systemd does not replace $NAME in a file's name");
  assert.match(command, /--property=StandardOutput=null --property=StandardError=journal --property=SyslogLevel=warning/);
  if (process.getuid?.() === 0) {
    assert.match(command, /^runuser -u carol --/);
  }
});

test("DesktopAppRegistryService routes ordinary component apps through the main desktop shell", async () => {
  const contextManager = createContextManager({
    osUser: {
      userId: "unix:1000",
      username: "appmage",
      uid: 1000,
      gid: 1000,
      home: "/home/appmage",
      runtimeDir: "/run/user/1000",
      roles: ["os:user"]
    }
  });

  const emittedEvents = [];
  const appServer = createAppServer(contextManager);
  appServer.io = {
    emit(event, data) {
      emittedEvents.push({ event, data });
    }
  };

  const registry = new DesktopAppRegistryService(appServer, { watch: false });
  await registry.initialize();

  // Test 1: Shared App Launch
  const resShared = await registry.launchApp("org.appmage.Terminal");
  assert.equal(resShared.success, true);
  assert.equal(resShared.mode, "component");
  // The first launchApp() call also triggers the registry's lazy initial
  // refresh (apps aren't populated until getApps() is first awaited), which
  // legitimately broadcasts its own "desktopAppsChanged" event -- so this
  // isn't the only event on a from-cold launch. Only the launch event itself
  // is asserted on below.
  const launchEvents = emittedEvents.filter(e => e.event === "desktop-launch-app");
  assert.equal(launchEvents.length, 1);
  assert.equal(launchEvents[0].data.id, "org.appmage.Terminal");

  // launchPolicy from older manifests must not fork an ordinary component into
  // a separate shell process. Only explicit elevation uses process isolation.
  const processService = await appServer.getService("OSProcessService");
  let lastCommand = "";
  processService.launchUserCommand = (cmd) => {
    lastCommand = cmd;
    return { success: true };
  };

  registry.apps.push({
    id: "org.appmage.CustomIsolated",
    launchMode: "component",
    route: "/custom",
    launchPolicy: "isolated"
  });

  const resIsolatedComponent = await registry.launchApp("org.appmage.CustomIsolated");
  assert.equal(resIsolatedComponent.success, true);
  assert.equal(resIsolatedComponent.mode, "component");
  assert.equal(lastCommand, "");
  assert.equal(emittedEvents.at(-1).data.id, "org.appmage.CustomIsolated");
});

test("DesktopAppRegistryService removes unresolved Flatpak file forwarding fields for ordinary launches", async () => {
  const contextManager = createContextManager({
    osUser: {
      userId: "unix:1000",
      username: "appmage",
      uid: 1000,
      gid: 1000,
      home: "/home/appmage",
      runtimeDir: "/run/user/1000",
      roles: ["os:user"]
    }
  });
  const appServer = createAppServer(contextManager);
  const registry = new DesktopAppRegistryService(appServer, { watch: false });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-flatpak-desktop-"));
  const desktopFile = path.join(directory, "dev.geopjr.Archives.desktop");
  fs.writeFileSync(desktopFile, [
    "[Desktop Entry]",
    "Name=Archives",
    "Exec=/usr/bin/flatpak run --branch=stable --command=dev.geopjr.Archives --file-forwarding dev.geopjr.Archives @@u %u @@",
    "Icon=dev.geopjr.Archives"
  ].join("\n"));

  try {
    const parsed = await registry.parseDesktopFile(desktopFile);
    assert.equal(
      parsed.command,
      "/usr/bin/flatpak run --branch=stable --command=dev.geopjr.Archives --file-forwarding dev.geopjr.Archives"
    );

    let launchedCommand = [];
    registry.refreshPromise = null;
    registry.apps = [parsed];
    registry.processService = {
      launchUserCommand(command) {
        launchedCommand = command;
        return Promise.resolve({ success: true });
      }
    };
    await registry.launchApp(parsed.id);
    assert.deepEqual(launchedCommand, parsed.command.split(" "));
    assert.doesNotMatch(launchedCommand.join(" "), /%u|@@u|@@/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("desktop entries with StartupWMClass expose it as a nativeAppId for dock/taskbar window matching", async () => {
  // Chrome/Chromium-based Flatpaks report a Wayland app_id that differs from
  // their own desktop-entry id -- com.google.Chrome's window reports app_id
  // "google-chrome" -- which previously left DesktopWindowService's matchApp
  // unable to correlate the running window back to the registered app, so it
  // fell back to icon: win.app_id ("google-chrome"), a name IconService can
  // never resolve to an exported icon file, showing a generic fallback icon
  // in the dock instead of Chrome's real one.
  const contextManager = createContextManager({
    current: {
      userId: "unix:1000", username: "appmage", uid: 1000, gid: 1000,
      home: "/home/appmage", runtimeDir: "/run/user/1000", roles: ["os:user"]
    }
  });
  const appServer = createAppServer(contextManager);
  const registry = new DesktopAppRegistryService(appServer, { watch: false });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-flatpak-desktop-"));
  const desktopFile = path.join(directory, "com.google.Chrome.desktop");
  fs.writeFileSync(desktopFile, [
    "[Desktop Entry]",
    "Name=Google Chrome",
    "Exec=/usr/bin/flatpak run --branch=stable com.google.Chrome",
    "Icon=com.google.Chrome",
    "StartupWMClass=google-chrome"
  ].join("\n"));

  try {
    const parsed = await registry.parseDesktopFile(desktopFile);
    assert.equal(parsed.id, "com.google.Chrome");
    assert.deepEqual(parsed.nativeAppIds, ["google-chrome"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("StartupWMClass matching the desktop-entry id does not add a redundant nativeAppId", async () => {
  const contextManager = createContextManager({
    current: {
      userId: "unix:1000", username: "appmage", uid: 1000, gid: 1000,
      home: "/home/appmage", runtimeDir: "/run/user/1000", roles: ["os:user"]
    }
  });
  const appServer = createAppServer(contextManager);
  const registry = new DesktopAppRegistryService(appServer, { watch: false });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-flatpak-desktop-"));
  const desktopFile = path.join(directory, "org.kde.konsole.desktop");
  fs.writeFileSync(desktopFile, [
    "[Desktop Entry]",
    "Name=Konsole",
    "Exec=/usr/bin/flatpak run --branch=stable org.kde.konsole",
    "Icon=org.kde.konsole",
    "StartupWMClass=org.kde.konsole"
  ].join("\n"));

  try {
    const parsed = await registry.parseDesktopFile(desktopFile);
    assert.equal(parsed.nativeAppIds, undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
