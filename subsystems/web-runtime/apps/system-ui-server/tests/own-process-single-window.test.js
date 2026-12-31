// The Installer runs as a process of its own (`shell --app-mode`): launching it again must bring its window forward,
// not start a second one beside it.
import { test, expect } from "bun:test";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const INSTALLER = "org.appmage.Installer";

async function registry() {
  const state = { started: [], calls: [], actions: [], windows: [], shown: null, focus: () => ({ focused: true, id: 7 }) };
  const user = { username: "appmage", uid: "1000", home: "/home/appmage" };
  const services = {
    OSIdentityService: { requireCurrentUser: () => user, getCurrentUser: () => user, readPasswdUsers: () => [] },
    OSProcessService: { launchUserCommand: async (command) => { state.started.push(command); return { success: state.fails !== true }; } },
    OSConfigurationService: { getSettings: async () => ({ hidden: [] }), saveSettings: async () => ({}) },
    AppMageCompositorService: { call: async (method, params) => { state.calls.push([method, params]); return state.focus(); } },
    AppCenterService: { listInstalled: async () => [] },
    DesktopWindowService: {
      listCompositorWindows: async () => state.windows,
      performWindowAction: async (request) => { state.actions.push(request); if (state.stuck) throw Object.assign(new Error("Compositor action failed: 500"), { code: "COMPOSITOR_ACTION_FAILED" }); return { ok: true }; },
      waitForApplicationWindow: () => new Promise((resolve) => { state.shown = resolve; }),
    },
  };
  const server = {
    getService: async (name) => services[name] || null,
    getEventManager: () => ({ emit() {}, on() {} }),
    io: { emit() {} },
    contextManager: { get: () => null },
  };
  const service = new DesktopAppRegistryService(server, { watch: false, manifestPath: "/nonexistent/manifest.json" });
  await service.initialize();
  // Offered only on a live system; here its own manifest entry stands in.
  service.getApps = async () => [{ id: INSTALLER, name: "Installer", launchMode: "component", launchPolicy: "singleton", route: "/install" }];
  return { service, state };
}

/** A window as DesktopWindowService lists it: the bridge's name is a text, the compositor's id a number that may be missing. */
const open = (more = {}) => ({ id: "toplevel-3", compositorId: "toplevel-3", nativeIncarnation: "inc-1", viewId: 7, appId: INSTALLER, nativeAppId: INSTALLER, minimized: true, ...more });

test("the Installer opened again comes forward instead of opening twice, also when a new window is asked for", async () => {
  for (const options of [{}, { startupIntent: "new" }]) {
    const { service, state } = await registry();
    state.windows = [open()];
    expect(await service.launchApp(INSTALLER, options)).toMatchObject({ success: true, mode: "native", reused: true });
    expect([state.started, state.actions]).toEqual([[], []]);
    expect(state.calls).toEqual([["appmage/focus-view", { id: 7 }]]);
  }
  const { service, state } = await registry();
  state.windows = [open({ viewId: undefined })];
  await service.launchApp(INSTALLER);
  expect(state.calls).toEqual([["appmage/focus-view", { appId: INSTALLER }]]);
});

for (const [how, focus] of [["finds no window", () => ({ focused: false })], ["answers with an error", () => ({ error: "id is required" })], ["fails", () => { throw new Error("socket closed"); }]]) {
  test(`when the compositor ${how}, the window list decides`, async () => {
    const still = await registry();
    Object.assign(still.state, { windows: [open()], focus });
    expect(await still.service.launchApp(INSTALLER)).toMatchObject({ reused: true });
    expect(still.state.actions).toEqual([{ id: "toplevel-3", action: "activate", expectedIncarnation: "inc-1" }]);
    expect(still.state.started).toEqual([]);

    const gone = await registry();
    Object.assign(gone.state, { windows: [open()], focus: () => { gone.state.windows = []; return focus(); } });
    expect((await gone.service.launchApp(INSTALLER)).reused).toBeUndefined();
    expect(gone.state.started).toHaveLength(1);

    const stuck = await registry();
    Object.assign(stuck.state, { windows: [open()], focus, stuck: true });
    await expect(stuck.service.launchApp(INSTALLER)).rejects.toMatchObject({ code: "WINDOW_NOT_RAISED", message: expect.stringMatching(/^(?!.*org\.appmage).* is open, but its window could not be brought forward\. Close it from the dock/) });
    expect(stuck.state.started).toEqual([]);
  });
}

test("a second launch while the first window is still starting is the same one; after it closed, it starts again", async () => {
  const { service, state } = await registry();
  await Promise.all([service.launchApp(INSTALLER, { tab: "first-run" }), service.launchApp(INSTALLER)]);
  await service.launchApp(INSTALLER);
  expect(state.started).toHaveLength(1);
  state.shown();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.launchApp(INSTALLER);
  expect(state.started).toHaveLength(2);
});

test("a start that failed doesn't stand in the way of the next one", async () => {
  const { service, state } = await registry();
  state.fails = true;
  await service.launchApp(INSTALLER);
  state.fails = false;
  await service.launchApp(INSTALLER);
  expect(state.started).toHaveLength(2);
});
