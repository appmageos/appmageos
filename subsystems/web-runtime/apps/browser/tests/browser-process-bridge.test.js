// In its own process the Browser's page carries location and the
// not-responding reports for its windows (no desktop page there).
import { test, expect } from "bun:test";
import { BrowserProcessBridge, inBrowserProcess, responsivenessPolicy } from "../src/client/BrowserProcessBridge.js";

function harness(rpcResults = {}) {
  const posted = [];
  const calls = [];
  const target = new EventTarget();
  const handlers = {};
  const socket = { on: (event, fn) => { handlers[event] = fn; }, off: (event) => { delete handlers[event]; } };
  const rpc = async (method, params) => {
    calls.push([method, params]);
    const result = rpcResults[method];
    if (result instanceof Error) throw result;
    return result;
  };
  const bridge = new BrowserProcessBridge({ rpc, socket, target, post: (m) => posted.push(m) });
  return { bridge, posted, calls, target, handlers };
}

test("only a window of the Browser process carries the bridge", () => {
  expect(inBrowserProcess({})).toBe(false);
  expect(inBrowserProcess({ __appmageBrowserProcess: true, webkit: { messageHandlers: {} } })).toBe(false);
  expect(inBrowserProcess({ __appmageBrowserProcess: true, webkit: { messageHandlers: { browserProcess: {} } } })).toBe(true);
});

test("the settings reach the Browser process at start and on every change", async () => {
  const { bridge, posted, handlers } = harness({ "OSConfigurationRpc.getSettings": { frozenAppWaitSeconds: 9, frozenAppCrashReport: true } });
  await bridge.start();
  expect(posted).toEqual([{ action: "set_responsiveness_policy", waitSeconds: 9, autoReloadShell: true, crashReport: true }]);
  handlers.SETTINGS_CHANGED({ name: "appearance", settings: {} });
  handlers.SETTINGS_CHANGED({ name: "desktop-behavior", settings: { frozenShellAutoReload: false } });
  expect(posted[1]).toEqual({ action: "set_responsiveness_policy", autoReloadShell: false, crashReport: false });
  expect(responsivenessPolicy({})).toEqual({ action: "set_responsiveness_policy", autoReloadShell: true, crashReport: false });
});

test("a tab's location request gets the place, or a refusal when there is none", async () => {
  const ok = harness({ "SitePermissionsRpc.location": { ok: true, latitude: 13.08, longitude: 80.27, accuracy: 0 } });
  expect(await ok.bridge.locate({ requestId: "location-1" })).toEqual({ action: "location_response", requestId: "location-1", latitude: 13.08, longitude: 80.27, accuracy: 500000 });
  const none = harness({ "SitePermissionsRpc.location": new Error("offline") });
  expect(await none.bridge.locate({ requestId: "location-2" })).toEqual({ action: "location_response", requestId: "location-2", error: "Location is not available" });
});

test("not-responding reports go to the server; the Assistant's checks and recoveries come back", async () => {
  const { bridge, posted, calls, target, handlers } = harness({ "OSConfigurationRpc.getSettings": {} });
  await bridge.start();
  target.dispatchEvent(new CustomEvent("appmage-window-responsiveness", { detail: { window: "shared-org.appmage.Browser", appId: "org.appmage.Browser", state: "unresponsive" } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls.at(-1)).toEqual(["DesktopWindowRpc.reportWindowResponsiveness", { window: "shared-org.appmage.Browser", appId: "org.appmage.Browser", state: "unresponsive" }]);
  handlers["desktop-window-probe"]({ window: "w1" });
  handlers["desktop-window-recover"]({ window: "w1", how: "wait" });
  expect(posted.slice(1)).toEqual([{ action: "probe_window", id: "w1" }, { action: "recover_window", id: "w1", how: "wait" }]);
  bridge.stop();
  expect(handlers["desktop-window-probe"]).toBeUndefined();
});
