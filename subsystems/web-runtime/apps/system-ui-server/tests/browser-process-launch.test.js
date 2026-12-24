// Browser windows open in the Browser's own process (appmage-browser.service,
// shell/src/browser_process.rs), behind desktop-behavior browserProcess ("own" | "shell").
import { test, expect } from "bun:test";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

async function registry({ behavior = { browserProcess: "own" }, commandOk = true } = {}) {
  const commands = [];
  const emitted = [];
  const services = {
    OSIdentityService: {
      requireCurrentUser: () => ({ username: "appmage", uid: "1000", home: "/home/appmage" }),
      getCurrentUser: () => ({ username: "appmage", uid: "1000", home: "/home/appmage" }),
      readPasswdUsers: () => [],
    },
    OSProcessService: {
      launchUserCommand: async () => ({ success: true }),
      runUserCommand: async (command) => { commands.push(command); return commandOk ? { success: true, stdout: "" } : { success: false, error: "no bus name" }; },
    },
    OSConfigurationService: { getSettings: async (name) => (name === "desktop-behavior" ? behavior : { hidden: [] }), saveSettings: async () => ({}) },
    AppMageCompositorService: { call: async () => ({}) },
    AppCenterService: { listInstalled: async () => [] },
    DesktopWindowService: {},
  };
  const server = {
    getService: async (name) => services[name] || null,
    getEventManager: () => ({ emit() {}, on() {} }),
    io: { emit: (event, data) => emitted.push({ event, data }) },
    contextManager: { get: () => null },
  };
  const service = new DesktopAppRegistryService(server, { watch: false, manifestPath: "/nonexistent/manifest.json" });
  await service.initialize();
  return { service, commands, emitted };
}

test("a Browser launch starts the Browser's own process and opens its window there, not in the desktop shell", async () => {
  const { service, commands, emitted } = await registry();
  const result = await service.launchApp("org.appmage.Browser", { url: "https://www.bbc.com/" });
  expect(result.success).toBe(true);
  // Dock and launcher re-dispatch desktop-launch-app for "component": a second window.
  expect(result.mode).toBe("process");
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual(["systemctl", "--user", "start", "appmage-browser.service"]);
  const [program, mode, ...rest] = commands[1];
  expect([program, mode]).toEqual(["/usr/bin/shell", "--browser-mode"]);
  const option = (name) => rest[rest.indexOf(name) + 1];
  expect(option("--window-instance")).toBe("shared-org.appmage.Browser");
  expect(option("--app-url")).toMatch(/^http:\/\/localhost:7070\/browser\?windowInstanceId=shared-org\.appmage\.Browser&.*initialUrl=https%3A%2F%2Fwww\.bbc\.com%2F/);
  expect([option("--width"), option("--height")]).toEqual(["1200", "800"]);
  expect(emitted.filter((e) => e.event === "desktop-launch-app")).toEqual([]);
  // The open window still gets the URL as a tab.
  expect(emitted.find((e) => e.event === "app:open-tab")?.data).toMatchObject({ appId: "org.appmage.Browser", url: "https://www.bbc.com/", windowInstanceId: "shared-org.appmage.Browser" });
});

test("browserProcess: shell, or no setting, keeps the Browser in the desktop shell", async () => {
  for (const behavior of [{ browserProcess: "shell" }, {}]) {
    const { service, commands, emitted } = await registry({ behavior });
    const result = await service.launchApp("org.appmage.Browser", {});
    expect(result.mode).toBe("component");
    expect(commands).toEqual([]);
    expect(emitted.filter((e) => e.event === "desktop-launch-app").map((e) => e.data.id)).toEqual(["org.appmage.Browser"]);
  }
});

test("when the Browser process cannot be reached, the window opens in the desktop shell", async () => {
  const { service, commands, emitted } = await registry({ commandOk: false });
  const result = await service.launchApp("org.appmage.Browser", {});
  expect(commands).toHaveLength(1);
  expect(result.mode).toBe("component");
  expect(emitted.filter((e) => e.event === "desktop-launch-app")).toHaveLength(1);
});

test("other apps never go to the Browser process", async () => {
  const { service, commands } = await registry();
  const result = await service.launchApp("org.appmage.Settings", { tab: "display" });
  expect(result.mode).toBe("component");
  expect(commands).toEqual([]);
});

test("a window title cannot break out of the launcher's arguments", async () => {
  const { service, commands } = await registry();
  await service.openInBrowserProcess({ windowInstanceId: "w1", url: "http://localhost:7070/browser?windowInstanceId=w1", title: "x'; echo no; '", width: 900, height: 600 });
  const command = commands[1];
  expect(command[command.indexOf("--title") + 1]).toBe("x'; echo no; '");
});
