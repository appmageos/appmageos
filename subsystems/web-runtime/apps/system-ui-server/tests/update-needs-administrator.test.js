// Downloading or cancelling a system update, and starting or stopping a subsystem, change the
// computer for everyone: each needs an administrator's approval and goes through the session agent, where
// Root1 checks it again. Looking for updates stays open to everyone.
import test from "node:test";
import assert from "node:assert/strict";
import OSUpdateService from "../src/server/services/OSUpdateService.js";
import SubsystemService from "../src/server/services/SubsystemService.js";
import UpdateRpc from "../src/server/rpc/UpdateRpc.js";
import SubsystemRpc from "../src/server/rpc/SubsystemRpc.js";

function server(calls) {
  const record = (name) => async (...args) => { calls.push([name, ...args]); return { ok: true }; };
  const services = {
    OSElevationService: { verifyElevationToken: (token, { scopes }) => token === "OPEN" && scopes.includes("settings.system") },
    OSUpdateService: Object.fromEntries(["checkNow", "getStatus", "startUpdate", "cancelUpdate", "applyNow"].map((n) => [n, record(n)])),
    SubsystemService: { controlContainer: record("controlContainer") },
  };
  return { getService: async (name) => services[name] };
}

for (const method of ["startUpdate", "cancelUpdate"]) {
  test(`UpdateRpc.${method} does nothing without an administrator's approval`, async () => {
    const calls = [];
    const rpc = Object.assign(Object.create(UpdateRpc.prototype), { appServer: server(calls) });
    for (const context of [undefined, {}, { elevationToken: "CLOSED" }]) {
      await assert.rejects(() => rpc[method]({}, context), (error) => error.code === "ADMIN_REQUIRED");
    }
    assert.deepEqual(calls, []);
    await rpc[method]({}, { elevationToken: "OPEN" });
    assert.deepEqual(calls, [[method]]);
  });
}

test("restarting into a prepared update is Root1's decision, and its refusal asks for an administrator", async () => {
  let answer = async () => ({ ok: true });
  const appServer = { getService: async (name) => { assert.equal(name, "OSUpdateService"); return { applyNow: () => answer() }; } };
  const rpc = Object.assign(Object.create(UpdateRpc.prototype), { appServer });
  assert.deepEqual(await rpc.applyNow({}, {}), { ok: true });
  for (const said of ["Administrator authentication is required.", "Only an administrator of this computer can do this."]) {
    answer = async () => { throw new Error(said); };
    await assert.rejects(() => rpc.applyNow({}, {}), (error) => error.code === "ADMIN_REQUIRED");
  }
  answer = async () => { throw new Error("No staged update is ready to apply."); };
  await assert.rejects(() => rpc.applyNow({}, {}), (error) => error.code === undefined);
});

test("looking for updates needs no approval", async () => {
  const calls = [];
  const rpc = Object.assign(Object.create(UpdateRpc.prototype), { appServer: server(calls) });
  await rpc.checkNow({}, {});
  await rpc.getStatus({}, {});
  assert.deepEqual(calls.map(([name]) => name), ["checkNow", "getStatus"]);
});

test("starting or stopping a subsystem needs an administrator's approval", async () => {
  const calls = [];
  const rpc = Object.assign(Object.create(SubsystemRpc.prototype), { appServer: server(calls), appId: "org.appmage.Settings" });
  await assert.rejects(() => rpc.controlContainer({ id: "local-ai", action: "stop" }, {}), /elevation is required/);
  assert.deepEqual(calls, []);
  await rpc.controlContainer({ id: "local-ai", action: "stop" }, { elevationToken: "OPEN" });
  assert.deepEqual(calls, [["controlContainer", "local-ai", "stop"]]);
});

test("the approved change goes through the session agent, never straight to Root1", async () => {
  const runs = [];
  let proceed = false;
  const updates = Object.create(OSUpdateService.prototype);
  const services = { Root1ClientService: { run: async (args) => { runs.push(args); return {}; } }, SessionEndService: { begin: async () => ({ proceed, code: "CLOSING" }), lastChanges: async () => { runs.push(["windows told"]); } } };
  updates.appServer = { getService: async (name) => services[name] || assert.fail(name) };
  updates._rootctl = async (args) => assert.fail(`direct: ${args}`);
  await updates.startUpdate(); await updates.cancelUpdate();
  assert.equal((await updates.applyNow()).accepted, false, "open work comes first");
  assert.equal(runs.length, 2, "not restarted before the question is answered");
  proceed = true;
  await updates.applyNow();
  assert.deepEqual(runs, [["system-update-start"], ["system-update-cancel"], ["windows told"], ["system-update-apply"]], "the windows save their last changes before the restart");
  const subsystems = Object.create(SubsystemService.prototype);
  const agent = [];
  subsystems.runViaSessionAgent = async (args) => { agent.push(args); return {}; };
  await subsystems.run(["start", "local-ai"]); await subsystems.run(["stop", "local-ai"]);
  assert.deepEqual(agent, [["start", "local-ai"], ["stop", "local-ai"]]);
});
