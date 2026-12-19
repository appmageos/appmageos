// MachinesNetworkRpc (cloud-try-compute-pool.md §9.4): `os-cfg machines network isolate|status` and the
// Assistant's `os machines network ...`. Status reads Incus; isolate is administrator-only and goes
// through the session agent to Root1 (org.appmage.machines.network), never this session's Incus client.
import { test, expect } from "bun:test";
import MachinesNetworkRpc from "../src/server/rpc/MachinesNetworkRpc.js";

function server({ grant = true } = {}) {
  const calls = { root: [], verify: [], incus: [] };
  const incusProvider = new Proxy({}, { get: (_t, k) => async (...a) => { calls.incus.push([k, ...a]); if (k === "getNetwork") throw Object.assign(new Error("nf"), { notFound: true }); return null; } });
  const services = {
    MachinesService: { incusProvider },
    OSElevationService: { verifyElevationToken: (token, opts) => { calls.verify.push([token, opts]); return grant && token === "tok"; } },
    Root1ClientService: { run: async (args, opts) => { calls.root.push([args, opts]); return { ok: true, network: "appmage-trial", revision: "ab" }; } },
  };
  return { calls, appServer: { getService: async (n) => services[n] || null } };
}

test("isolate needs the Machines administrator scope, then asks Root1 with the typed request", async () => {
  const { calls, appServer } = server();
  const rpc = new MachinesNetworkRpc({}, appServer);
  const request = { network: "appmage-trial", site: { notApplicable: true }, turnPorts: ["3478"] };
  await expect(rpc.isolate(request, {})).rejects.toMatchObject({ code: "ADMIN_REQUIRED" });
  expect(calls.root).toEqual([]);
  expect(await rpc.isolate(request, { elevationToken: "tok" })).toEqual({ ok: true, network: "appmage-trial", revision: "ab" });
  expect(calls.verify.at(-1)).toEqual(["tok", { appId: "org.appmage.Machines", scopes: ["machines.network"] }]);
  expect(calls.root[0][0]).toEqual(["machines-network-isolate", JSON.stringify(request)]);
  expect(calls.incus.filter(([k]) => k !== "getNetwork")).toEqual([], "the session's Incus client never writes");
});

test("status reads the network from Incus and reports why it is not isolated", async () => {
  const { appServer } = server();
  expect(await new MachinesNetworkRpc({}, appServer).status({ network: "appmage-trial" }))
    .toEqual({ network: "appmage-trial", isolated: false, revision: null, problem: "the network does not exist" });
});
