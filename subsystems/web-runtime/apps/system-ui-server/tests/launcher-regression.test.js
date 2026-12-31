import { describe, test, expect, beforeEach } from "bun:test";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";
import { screenLock } from "./helpers/screen-lock.js";

function createMockAppServer() {
  const events = new Map();
  const services = new Map();

  const mockServer = {
    getService: async (name) => {
      if (services.has(name)) return services.get(name);
      if (name === "OSIdentityService") {
        return {
          requireCurrentUser: () => ({ name: "appmage", username: "appmage", uid: "1000", home: "/home/appmage" }),
          getCurrentUser: () => ({ name: "appmage", username: "appmage", uid: "1000", home: "/home/appmage" }),
          readPasswdUsers: () => [{ name: "appmage", username: "appmage", uid: "1000", home: "/home/appmage" }]
        };
      }
      if (name === "OSProcessService") {
        return {
          launchUserCommand: async (cmd) => ({ success: true, pid: 1234, command: cmd }),
          buildUserCommand: ([file, ...args]) => ({ file, args, env: {} })
        };
      }
      if (name === "OSElevationService") {
        return {
          verifyElevationToken: (token) => token === "valid-token" ? { authorized: true } : null
        };
      }
      if (name === "OSConfigurationService") {
        return {
          getSettings: async () => ({ hidden: [] }),
          saveSettings: async () => ({ success: true })
        };
      }
      if (name === "AppMageCompositorService") {
        return {
          call: async () => ({ success: true })
        };
      }
      if (name === "AppCenterService") {
        return {
          listInstalled: async () => []
        };
      }
      if (name === "org.appmage.Installer::InstallerService") {
        return {
          isInstalled: () => true,
          isOffered: () => false
        };
      }
      if (name === "DesktopWindowService") {
        return {
          openTransientSurface: async () => ({ success: true, mode: "overlay" }),
          dismissTransientSurface: async () => ({ success: true })
        };
      }
      return null;
    },
    getEventManager: () => ({
      emit: (evt, data) => {
        if (!events.has(evt)) events.set(evt, []);
        events.get(evt).push(data);
      },
      on: () => {}
    }),
    io: {
      emit: () => {}
    },
    contextManager: {
      get: () => null
    }
  };

  return { mockServer, services, events };
}

describe("Launcher & App Registry Baseline Regressions", () => {
  let appRegistry;
  let mock;

  beforeEach(async () => {
    mock = createMockAppServer();
    appRegistry = new DesktopAppRegistryService(mock.mockServer, { watch: false, manifestPath: "/nonexistent/manifest.json" });
    await appRegistry.initialize();
  });

  test("BUILTIN_APPS are loaded with required metadata and category tagging", async () => {
    const apps = await appRegistry.getApps();
    expect(apps.length).toBeGreaterThan(10);

    const settings = apps.find(a => a.id === "org.appmage.Settings");
    expect(settings).toBeDefined();
    expect(settings.name).toBe("Settings");
    expect(settings.category).toBe("System");
    expect(settings.launchMode).toBe("component");
    expect(settings.launchPolicy).toBe("singleton");
    expect(settings.contextKey).toBe("tab");

    const files = apps.find(a => a.id === "org.appmage.Files");
    expect(files).toBeDefined();
    expect(files.contextKey).toBe("filePath");

    const terminal = apps.find(a => a.id === "org.appmage.Terminal");
    expect(terminal).toBeDefined();
    expect(terminal.contextKey).toBe("tab");
  });

  test("autocompletePath handles path queries asynchronously without blocking", async () => {
    const results = await appRegistry.autocompletePath("/v");
    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBeGreaterThan(0);
    const varDir = results.find(r => r.path === "/var" || r.label?.startsWith("/var"));
    expect(varDir).toBeDefined();
    expect(varDir.isDir).toBe(true);
  });

  test("autocompletePath handles empty and binary queries", async () => {
    const empty = await appRegistry.autocompletePath("");
    expect(empty).toEqual([]);

    appRegistry.cachedPathBinaries = ["htop", "head", "hostname", "history"];
    const htop = await appRegistry.autocompletePath("hto");
    expect(htop.length).toBe(1);
    expect(htop[0].type).toBe("binary");
    expect(htop[0].label).toBe("htop");
  });

  test("launchApp dispatches component launch event with context", async () => {
    let emittedLaunch = null;
    let emittedOpenTab = null;

    mock.mockServer.io = {
      emit: (evt, data) => {
        if (evt === "desktop-launch-app") emittedLaunch = data;
        if (evt === "app:open-tab") emittedOpenTab = data;
      }
    };

    const res = await appRegistry.launchApp("org.appmage.Settings", { tab: "bluetooth" });
    expect(res.success).toBe(true);
    expect(res.mode).toBe("component");

    expect(emittedLaunch).toBeDefined();
    expect(emittedLaunch.id).toBe("org.appmage.Settings");

    expect(emittedOpenTab).toBeDefined();
    expect(emittedOpenTab.appId).toBe("org.appmage.Settings");
    expect(emittedOpenTab.tab).toBe("bluetooth");
  });

  // The RPC passes windowInstanceId: null when the caller names no window; spread after
  // the computed id it overwrote it, and the open Browser (which matches on its window) ignored
  // "open this URL". The caller's identity must not be broadcast to every page either.
  test("open-tab names the reused window and carries none of the caller's identity", async () => {
    let emittedOpenTab = null;
    mock.mockServer.io = { emit: (evt, data) => { if (evt === "app:open-tab") emittedOpenTab = data; } };
    const res = await appRegistry.launchApp("org.appmage.Browser", { url: "https://example.com/", windowInstanceId: null,
      elevationToken: "secret-token", context: { identity: { userId: "unix:1000" } } });
    expect(res.success).toBe(true);
    expect(emittedOpenTab.url).toBe("https://example.com/");
    expect(emittedOpenTab.windowInstanceId).toBe("shared-org.appmage.Browser");
    expect(emittedOpenTab.context).toBeUndefined();
    expect(emittedOpenTab.elevationToken).toBeUndefined();
  });

  // The Assistant has no mini window: a voice launch (the wake word, the avatar, the launcher's
  // voice entry) opens its voice overlay in the running desktop overlay, and no window is launched.
  test("a voice launch of the Assistant opens its voice overlay, not a window", async () => {
    const launched = [], overlay = [], asked = [];
    mock.services.set("DesktopWindowService", {
      ...screenLock(),
      transientTarget: (role) => (role === "system_overlay" ? { emit: (evt, data) => overlay.push([evt, data]) } : null),
      windowModes: () => ({ forLaunch: async (id, opts) => { asked.push([id, opts]); return { mode: "normal" }; } }),
      prepareLaunchPlacement: async () => null,
    });
    mock.mockServer.io = { emit: (evt, data) => { if (evt === "desktop-launch-app") launched.push(data); } };
    const res = await appRegistry.launchApp("org.appmage.Agent", { intent: { type: "voice", source: "wake-word", activationId: "a1" } });
    expect(res).toMatchObject({ success: true, surface: "overlay", view: "panel", source: "wake-word", activationId: "a1" });
    expect(launched).toEqual([]);
    expect(asked).toEqual([]);
    expect(overlay.map(([e, d]) => [e, d.action, d.view, d.source])).toEqual([["assistant:voice-overlay", "open", "panel", "wake-word"]]);
    // An ordinary launch is the full chat window, at its normal size. The Assistant declares no
    // mini mode, so there is no mini window to bring back to normal (forLaunch is for apps with one).
    await appRegistry.launchApp("org.appmage.Agent", {});
    expect(launched.map((d) => [d.width, d.height, d.startMode])).toEqual([[720, 680, undefined]]);
    expect(asked).toEqual([]);
  });

  // The launcher has a voice entry: the Assistant's search result offers "Talk to the Assistant",
  // which opens the voice overlay (no window), so voice is reachable without the wake word,
  // the avatar or the shortcut (2026-12-08).
  test("the launcher's Assistant result has a voice action that opens the voice overlay", async () => {
    const launched = [], overlay = [];
    mock.services.set("DesktopWindowService", {
      ...screenLock(),
      transientTarget: (role) => (role === "system_overlay" ? { emit: (evt, data) => overlay.push([evt, data]) } : null),
      prepareLaunchPlacement: async () => null,
    });
    mock.services.set("DesktopAppRegistryService", appRegistry);
    mock.mockServer.io = { emit: (evt, data) => { if (evt === "desktop-launch-app") launched.push(data); } };
    const provider = new AppsSearchProvider(mock.mockServer);
    const results = await provider.search("assistant");
    const assistant = results.find((r) => (r.payload?.appId || r.rawId) === "org.appmage.Agent");
    expect(assistant.actions.map((a) => a.id)).toContain("voice");
    const res = await provider.execute(assistant, "voice", {});
    expect(res).toMatchObject({ success: true, surface: "overlay", view: "panel", source: "launcher" });
    expect(launched).toEqual([]);
    expect(overlay.map(([e, d]) => [e, d.action, d.view, d.source])).toEqual([["assistant:voice-overlay", "open", "panel", "launcher"]]);
  });

  test("with no desktop overlay running, a voice launch says so instead of opening a window", async () => {
    const launched = [];
    mock.services.set("DesktopWindowService", { ...screenLock(), transientTarget: () => null, awaitTransientTarget: async () => null, prepareLaunchPlacement: async () => null });
    mock.mockServer.io = { emit: (evt, data) => { if (evt === "desktop-launch-app") launched.push(data); } };
    await expect(appRegistry.launchApp("org.appmage.Agent", { intent: { type: "voice", source: "avatar" } })).rejects.toMatchObject({ code: "VOICE_SURFACE_UNAVAILABLE" });
    expect(launched).toEqual([]);
  });

  test("launchApp handles elevated component launch verification", async () => {
    expect(
      appRegistry.launchApp("org.appmage.Settings", { elevated: true, elevationToken: "invalid" })
    ).rejects.toThrow();

    const result = await appRegistry.launchApp("org.appmage.Settings", { elevated: true, elevationToken: "valid-token" });
    expect(result.success).toBe(true);
    expect(result.elevated).toBe(true);
  });

  // The installer keeps its own process (it must outlive the desktop shell) but
  // draws the same app title bar as every other first-party app, so it gets no GTK header bar.
  test("every own-process app window, the installer included, is client-decorated", async () => {
    const commands = [];
    // A live session, where the installer is offered.
    mock.services.set("org.appmage.Installer::InstallerService", { isInstalled: () => false, isOffered: () => true });
    appRegistry = new DesktopAppRegistryService(mock.mockServer, { watch: false, manifestPath: "/nonexistent/manifest.json" });
    await appRegistry.initialize();
    appRegistry.processService = { launchUserCommand: async (command) => { commands.push(command); return { success: true }; } };
    const installer = await appRegistry.launchApp("org.appmage.Installer", {});
    expect(installer).toMatchObject({ success: true, mode: "native" });
    const elevated = await appRegistry.launchApp("org.appmage.Settings", { elevated: true, elevationToken: "valid-token" });
    expect(elevated).toMatchObject({ success: true, mode: "native" });
    expect(commands).toHaveLength(2);
    for (const command of commands) expect(command.slice(0, 4)).toEqual(["/usr/bin/shell", "--app-mode", "--client-decorated", "--app-id"]);
    expect(commands[0][4]).toBe("org.appmage.Installer");
  });
});
