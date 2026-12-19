// Spec: project/docs/architecture/design/ui/desktop-shell-integration-architecture.md
// "Daemon-only session endpoints": every daemon-only path on the session socket answers 403 to a
// request the gateway proxied (it always carries x-appmage-uid), before any handler runs; direct
// socket callers (Wayfire's curl, appmage-dbus-daemon.py) still reach the handlers.
import { expect, test } from "bun:test";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { DAEMON_ONLY_PATHS, SessionServer, isDaemonOnlyPath } from "../../src/session/SessionServer.js";

function makeServer(calls) {
  const registry = new ServiceRegistry();
  registry.getService = async (name) => {
    if (name === "DesktopShortcutService") return { execute: async (action) => { calls.push(`shortcut:${action}`); return {}; } };
    if (name === "OSNotificationService") return {
      addDbusNotification: async () => { calls.push("notify"); return { id: 1 }; },
      closeDbusNotification: () => { calls.push("close"); return { success: true }; },
    };
    throw Object.assign(new Error("missing"), { code: "SERVICE_NOT_FOUND" });
  };
  const server = new SessionServer({ registry, logger: { error() {}, warn() {}, info() {}, debug() {} },
    authenticate: async () => ({ userId: "1000", appId: "user-session-server", permissions: ["*"], session: {} }) });
  server.io = { emit: (event) => calls.push(`emit:${event}`) };
  return server;
}

const BODIES = {
  "/api/shortcut": JSON.stringify({ action: "launcher" }),
  "/api/notification": JSON.stringify({ app_name: "x", summary: "s" }),
  "/api/notification/close": JSON.stringify({ id: 1 }),
  "/api/tray": JSON.stringify({ items: [] }),
};
const post = (server, path, headers = {}) => server.fetch(new Request(`http://appmage.local${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: BODIES[path] || "{}",
}));
const proxied = { "x-appmage-uid": "1000", "x-appmage-app-id": "some.app", "x-appmage-user-id": "1000" };

test("every daemon-only endpoint refuses a gateway-proxied request before its handler runs", async () => {
  const calls = [];
  const server = makeServer(calls);
  for (const path of DAEMON_ONLY_PATHS) {
    expect({ path, status: (await post(server, path, proxied)).status }).toEqual({ path, status: 403 });
  }
  // trailing slash and keyring prefix are covered by the same list
  expect((await post(server, "/api/keyring/dbus", proxied)).status).toBe(403);
  expect(calls).toEqual([]);
});

test("direct socket callers still reach the daemon-only handlers", async () => {
  const calls = [];
  const server = makeServer(calls);
  for (const path of DAEMON_ONLY_PATHS) {
    expect({ path, status: (await post(server, path)).status }).toEqual({ path, status: 200 });
  }
  expect(calls).toEqual(["shortcut:launcher", "notify", "close", "emit:tray-items-changed"]);
});

test("the daemon-only list matches exact paths and the keyring prefix only", () => {
  expect(isDaemonOnlyPath("/api/shortcut")).toBe(true);
  expect(isDaemonOnlyPath("/api/shortcut/")).toBe(true);
  expect(isDaemonOnlyPath("/api/keyring")).toBe(true);
  expect(isDaemonOnlyPath("/api/keyring/sync")).toBe(true);
  expect(isDaemonOnlyPath("/api/shortcuts")).toBe(false);
  expect(isDaemonOnlyPath("/api/notifications")).toBe(false);
  expect(isDaemonOnlyPath("/rpc")).toBe(false);
});
