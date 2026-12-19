// P1-AC14: MeshRpc.status answers the §7.6 status object that Settings, Quick Settings
// and `os-cfg mesh status` all read; a stopped meshd stays MESH_OFF.
import test from "node:test";
import assert from "node:assert/strict";
import { meshStatusObject, MESH_STATE_LABELS } from "../src/server/mesh/mesh-status-object.js";
import { MeshInspector } from "../src/server/mesh/MeshInspector.js";

const raw = { ok: true, state: "connected", enrolled: true, nodeKey: "K", nodeId: "n1", addresses: ["100.83.12.7/32", "fd9d:f7b6:ba59::5c1:9e02/128"],
  seq: 9, policyVersion: 12, peerCount: 3, onLastKnownGood: false, name: "studio-pc", dnsName: "studio-pc.alex.mesh.appmage.online" };
const peers = { ok: true, peers: [{ path: "direct" }, { path: "direct" }, { path: "relayed" }, { path: "none" }] };

test("§7.6: enabled, state, label, name, addresses, peers online by path, policy, lkg, error", () => {
  const s = meshStatusObject(raw, peers);
  assert.deepEqual({ ...s, raw: undefined }, {
    ok: true, enabled: true, state: "connected", label: "Connected",
    name: "studio-pc", dnsName: "studio-pc.alex.mesh.appmage.online",
    addresses: ["100.83.12.7", "fd9d:f7b6:ba59::5c1:9e02"],
    peersOnline: 3, peerCount: 3, paths: { direct: 2, relayed: 1, peerRelay: 0 },
    policy: { version: 12, applied: true }, lkg: false, error: null, raw: undefined
  });
  assert.equal(s.raw.nodeId, "n1", "meshd's own fields stay for os-cfg");
});

test("off, enrolling, degraded and errors keep their meaning", () => {
  const off = meshStatusObject({ ok: true, state: "disabled", enrolled: true }, null);
  assert.equal(off.enabled, false);
  assert.equal(off.label, "Off");
  assert.equal(off.peersOnline, 0);
  const enrolling = meshStatusObject({ ok: true, state: "enrolling", enrolled: false }, null);
  assert.deepEqual([enrolling.enabled, enrolling.label, enrolling.policy], [true, "Connecting", { version: 0, applied: false }]);
  const lkg = meshStatusObject({ ...raw, state: "degraded", onLastKnownGood: true }, peers);
  assert.deepEqual([lkg.label, lkg.lkg], ["Degraded", true]);
  const err = meshStatusObject({ ...raw, state: "error", error: "apply failed" }, peers);
  assert.deepEqual([err.label, err.error], ["Error", "apply failed"]);
  const unknown = meshStatusObject({ ok: true, state: "weird" }, null);
  assert.equal(unknown.label, "Error", "an unknown state is never shown as fine");
  for (const code of ["MESH_OFF", "MESH_UNAVAILABLE"]) {
    assert.deepEqual(meshStatusObject({ ok: false, code, error: "x" }, null), { ok: false, code, error: "x" });
  }
  assert.deepEqual(Object.keys(MESH_STATE_LABELS).sort(), ["connected", "degraded", "disabled", "enrolling", "error", "revoked"]);
});

test("the inspector asks peers only when enrolled", async () => {
  const asked = [];
  const status = { request: async (r) => { asked.push(r.op); return r.op === "status" ? raw : peers; } };
  const s = await new MeshInspector({ status, portalRpc: async () => ({}) }).state();
  assert.equal(s.peersOnline, 3);
  assert.deepEqual(asked, ["status", "peers"]);
  asked.length = 0;
  const off = { request: async (r) => { asked.push(r.op); return { ok: true, state: "enrolling", enrolled: false }; } };
  await new MeshInspector({ status: off, portalRpc: async () => ({}) }).state();
  assert.deepEqual(asked, ["status"]);
});
