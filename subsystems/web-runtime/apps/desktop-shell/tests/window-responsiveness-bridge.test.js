// The desktop page connects the native shell's "not responding" watchdog to settings,
// the server and the Assistant.
import test from "node:test";
import assert from "node:assert/strict";
import { WindowResponsivenessBridge, policyMessage, REPORT_EVENT, RECOVER_EVENT, PROBE_EVENT } from "../src/client/components/desktop/WindowResponsivenessBridge.js";

function fakeSocket() {
  const handlers = new Map();
  return { handlers, on: (event, fn) => handlers.set(event, fn) };
}

test("settings become the shell's policy, clamped, with safe defaults", () => {
  assert.deepEqual(policyMessage({}), { action: "set_responsiveness_policy", waitSeconds: 5, autoReloadShell: true, crashReport: false });
  assert.deepEqual(
    policyMessage({ frozenAppWaitSeconds: 600, frozenShellAutoReload: false, frozenAppCrashReport: true }),
    { action: "set_responsiveness_policy", waitSeconds: 60, autoReloadShell: false, crashReport: true }
  );
  assert.equal(policyMessage({ frozenAppWaitSeconds: 0 }).waitSeconds, 2);
  assert.equal(policyMessage({ frozenAppCrashReport: "yes" }).crashReport, false, "only an explicit true turns crash reports on");
});

test("the bridge sends the policy at start and on change, forwards reports and carries recover requests", async () => {
  const posted = [];
  const calls = [];
  const socket = fakeSocket();
  const target = new EventTarget();
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "OSConfigurationRpc.getSettings") return { frozenAppWaitSeconds: 10 };
    return { ok: true };
  };
  const bridge = await new WindowResponsivenessBridge({ rpc, socket, target, post: (m) => posted.push(m) }).start();
  assert.equal(posted[0].waitSeconds, 10);

  socket.handlers.get("SETTINGS_CHANGED")({ name: "desktop-behavior", settings: { frozenAppWaitSeconds: 20 } });
  socket.handlers.get("SETTINGS_CHANGED")({ name: "panel", settings: {} });
  assert.equal(posted.length, 2, "only desktop-behavior changes are sent");
  assert.equal(posted[1].waitSeconds, 20);

  const detail = { window: "singleton-org.appmage.Agent", appId: "org.appmage.Agent", kind: "app", state: "prompted" };
  target.dispatchEvent(Object.assign(new Event(REPORT_EVENT), { detail }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls.at(-1), { method: "DesktopWindowRpc.reportWindowResponsiveness", params: detail });

  socket.handlers.get(RECOVER_EVENT)({ window: "singleton-org.appmage.Agent", how: "reload" });
  assert.deepEqual(posted.at(-1), { action: "recover_window", id: "singleton-org.appmage.Agent", how: "reload" });
  socket.handlers.get(RECOVER_EVENT)({ window: "w-2", how: "anything" });
  assert.equal(posted.at(-1).how, "reload");
  assert.equal(bridge.recover({}), false);
  socket.handlers.get(PROBE_EVENT)({ window: "panel" });
  assert.deepEqual(posted.at(-1), { action: "probe_window", id: "panel" });
  socket.handlers.get(PROBE_EVENT)({});
  assert.deepEqual(posted.at(-1), { action: "probe_window" });

  bridge.stop();
  target.dispatchEvent(Object.assign(new Event(REPORT_EVENT), { detail }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.filter((c) => c.method === "DesktopWindowRpc.reportWindowResponsiveness").length, 1);
});

test("a server that cannot be reached never breaks the desktop", async () => {
  const posted = [];
  const rpc = async () => { throw new Error("offline"); };
  const bridge = await new WindowResponsivenessBridge({ rpc, socket: fakeSocket(), target: new EventTarget(), post: (m) => posted.push(m) }).start();
  assert.equal(posted.length, 0, "no settings, no policy message: the shell keeps its defaults");
  await bridge.forward({ window: "w", state: "prompted" });
});
