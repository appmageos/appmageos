// Keyring spec §7.1 (project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md):
// /api/keyring/* on the session socket serves only the user's D-Bus daemon. Found live 2026-12-12:
// a page at the gateway origin could POST /api/keyring/dbus and list (and read) default-keyring items,
// because the gateway proxies every unhandled path to the session socket.
import { expect, test } from "bun:test";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { SessionServer } from "../../src/session/SessionServer.js";

function makeServer(calls) {
  const server = new SessionServer({ registry: new ServiceRegistry(), logger: { error() {}, warn() {} },
    authenticate: async () => ({ userId: "1000", appId: "user-session-server", permissions: ["*"], session: {} }) });
  server.appServer = { getService: async () => ({
    boxSecrets: async (id, payload) => { calls.push([id, payload.action]); return { success: true }; },
    handleDbusAction: async payload => { calls.push(payload.action); return { success: true, unlocked: ["/x"] }; },
    syncSecrets: async () => { calls.push("sync"); return { success: true, collections: {} }; },
  }) };
  return server;
}

const post = (server, path, headers = {}, scope = {}) => server.fetch(new Request(`http://appmage.local${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "search_all", attributes: {}, ...scope }),
}));

test("a gateway-proxied request cannot reach the keyring backend", async () => {
  const calls = [];
  const server = makeServer(calls);
  const proxied = { "x-appmage-uid": "1000", "x-appmage-app-id": "some.app", "x-appmage-gateway": "1" };
  expect((await post(server, "/api/keyring/dbus", proxied)).status).toBe(403);
  expect((await post(server, "/api/keyring/sync", proxied)).status).toBe(403);
  expect(calls).toEqual([]);
});

test("the D-Bus daemon's direct socket request still reaches it", async () => {
  const calls = [];
  const server = makeServer(calls);
  const res = await post(server, "/api/keyring/dbus");
  expect(res.status).toBe(200);
  expect((await res.json()).success).toBe(true);
  expect((await post(server, "/api/keyring/sync")).status).toBe(200);
  expect(calls).toEqual(["search_all", "sync"]);
});

test("Box scope never falls through to the host keyring, even when malformed", async () => {
  const calls = [];
  const server = makeServer(calls);
  const url = "/api/keyring/dbus";
  const scope = { boxId: "f8e9713a-ea50-4608-83d0-5eb711a51581" };
  expect((await post(server, url, { "x-appmage-gateway": "1" }, scope)).status).toBe(403);
  await post(server, url, {}, scope);
  await post(server, url, {}, { boxId: null });
  expect(calls).toEqual([[scope.boxId, "search_all"], [null, "search_all"]]);
});
