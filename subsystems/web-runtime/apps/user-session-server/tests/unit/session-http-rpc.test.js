// HTTP /rpc returns the answer to its own request (found live 2026-12-06): an installed
// app's appmage.files.pick() and a first-use permission prompt keep the call open while the person
// chooses; the session's 25 s heartbeat pings every attached socket, the HTTP request's too, so the
// app got {type:"ping"} back instead of its result (appmage.files.pick() resolved to undefined).
import { expect, test } from "bun:test";
import { BaseRpc } from "../../src/runtime-kit/BaseRpc.js";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { SessionServer } from "../../src/session/SessionServer.js";
import { requestEnvelope } from "../../src/shared/protocol.js";

let server;
// What the heartbeat does every 25 s, while the call is still waiting for the person.
const heartbeat = () => { for (const state of server.transport.connections()) server.transport.send(state, { v: 1, type: "ping", id: Date.now() }); };

class SlowRpc extends BaseRpc {
  async pick() {
    heartbeat();
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { path: "/home/someone/picked.txt" };
  }
  async fail() {
    heartbeat();
    throw Object.assign(new Error("nothing picked"), { code: "EXPECTED", expose: true });
  }
}

const post = (id, method) => server.fetch(new Request("http://localhost/rpc", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(requestEnvelope(id, method, {})),
}));

test("a heartbeat during a slow HTTP RPC does not replace its result or its error", async () => {
  const registry = new ServiceRegistry();
  registry.registerRpc(SlowRpc, { pick: { permission: null }, fail: { permission: null } });
  server = new SessionServer({ registry, logger: { error() {} },
    authenticate: async () => ({ userId: "1000", appId: "user-session-server", permissions: ["*"], session: {} }) });

  const ok = await post("pick-1", "SlowRpc.pick");
  expect(await ok.json()).toMatchObject({ type: "result", id: "pick-1", result: { path: "/home/someone/picked.txt" } });

  const failed = await post("fail-1", "SlowRpc.fail");
  expect(failed.status).not.toBe(200);
  expect(await failed.json()).toMatchObject({ type: "error", id: "fail-1", error: { code: "EXPECTED" } });
});
