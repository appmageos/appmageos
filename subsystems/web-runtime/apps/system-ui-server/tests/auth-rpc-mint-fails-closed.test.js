// Audit U2: the session runtime's AuthRpc.issueGreetdSessionToken
// used to accept any request when APPMAGE_GREETER_TOKEN_SECRET was unset
// ("development mode"). It must refuse instead; minting is the gateway's job.
import test from "node:test";
import assert from "node:assert/strict";

async function freshRpc() {
  const { default: AuthRpc } = await import("../src/server/rpc/AuthRpc.js.transpiled.mjs");
  const rpc = Object.create(AuthRpc.prototype);
  let issued = 0;
  const services = {
    OSConfigurationService: { recordLastLoginUser: async () => {} },
    OSIdentityService: { resolveUserByName: name => ({ username: name, uid: 1000 }) },
    OSSessionService: { createSessionForUser: () => { issued += 1; return { token: "t", session: { userId: "unix:1000", username: "ada", uid: 1000, gid: 1000 } }; } },
  };
  rpc.appServer = { getService: async name => services[name] };
  rpc.log = { warn() {}, info() {}, error() {} };
  return { rpc, issued: () => issued };
}

test("no secret configured: minting is refused, not accepted in development mode", async () => {
  delete process.env.APPMAGE_GREETER_TOKEN_SECRET;
  const { rpc, issued } = await freshRpc();
  await assert.rejects(rpc.issueGreetdSessionToken({ username: "ada" }), /Unauthorized/);
  await assert.rejects(rpc.issueGreetdSessionToken({ username: "ada", greeterSecret: "" }), /Unauthorized/);
  assert.equal(issued(), 0);
});

test("secret configured: only the exact secret mints", async () => {
  process.env.APPMAGE_GREETER_TOKEN_SECRET = "s".repeat(64);
  try {
    const { rpc, issued } = await freshRpc();
    await assert.rejects(rpc.issueGreetdSessionToken({ username: "ada", greeterSecret: "wrong" }), /Unauthorized/);
    const result = await rpc.issueGreetdSessionToken({ username: "ada", greeterSecret: "s".repeat(64) });
    assert.equal(result.success, true);
    assert.equal(issued(), 1);
  } finally {
    delete process.env.APPMAGE_GREETER_TOKEN_SECRET;
  }
});
