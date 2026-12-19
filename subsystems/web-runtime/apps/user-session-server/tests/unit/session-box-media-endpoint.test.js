// A Box's desktop service reports a refused recording on the session socket.
// Only the person's own daemons reach it; a gateway-proxied page cannot.
import { expect, test } from "bun:test";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { SessionServer } from "../../src/session/SessionServer.js";

function makeServer(calls) {
  const server = new SessionServer({ registry: new ServiceRegistry(), logger: { error() {}, warn() {} },
    authenticate: async () => ({ userId: "1000", appId: "user-session-server", permissions: ["*"], session: {} }) });
  // Like the real registry: Machines' service exists only under its app id.
  server.appServer = { getService: async name => {
    if (name !== "org.appmage.Machines::MachinesService") throw new Error("Service is unavailable: " + name);
    return { boxManager: { mediaRequest: async (boxId, device) => { calls.push([boxId, device]); return { notified: true }; } } };
  } };
  return server;
}

const post = (server, headers = {}) => server.fetch(new Request("http://appmage.local/api/boxes/media-request", {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ boxId: "0123abcd-0000-4000-8000-0123456789ab", device: "microphone" }),
}));

test("a Box media request reaches Machines from the session's own services only", async () => {
  const calls = [];
  const server = makeServer(calls);
  expect((await post(server, { "x-appmage-gateway": "1" })).status).toBe(403);
  expect((await post(server, { "x-appmage-uid": "1000" })).status).toBe(403);
  expect(calls).toEqual([]);
  const response = await post(server);
  expect(await response.json()).toEqual({ notified: true });
  expect(calls).toEqual([["0123abcd-0000-4000-8000-0123456789ab", "microphone"]]);
});
