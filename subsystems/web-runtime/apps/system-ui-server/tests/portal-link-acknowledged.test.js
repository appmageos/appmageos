// The VM joined the dev portal but its agent opened a socket to the production agent manager; the
// portal listed the computer offline while the quick menu said "connected" (2026-12-07), because
// an open socket was all "connected" meant. The link is now up only while the portal acknowledges
// heartbeats, and the mesh part of the status is the §7.6 mesh status object (appmage-mesh-network.md).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AgentConnectionService, { linkIsUp, LINK_ACK_FRESH_MS } from "../src/server/services/AgentConnectionService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function agent() {
  const svc = Object.create(AgentConnectionService.prototype);
  svc.log = quiet;
  svc.statusPath = null;
  svc.agentManagerUrl = "https://agent.appmage.online";
  svc._link = { state: "down", reason: null, lastAckAt: 0 };
  svc._delegated = false;
  return svc;
}

test("an open socket without an acknowledged heartbeat is not connected", async () => {
  const svc = agent();
  svc._setLink("awaiting-ack", "Waiting for the portal to acknowledge this computer");
  assert.equal(await svc.isConnected(), false);
  const link = await svc.getLinkStatus();
  assert.equal(link.up, false);
  assert.match(link.reason, /acknowledge/);
});

test("a heartbeat ack brings the link up; a nack or a stale ack takes it down with a reason", async () => {
  const svc = agent();
  svc._setLink("awaiting-ack");
  await svc._handleFrame({ type: "heartbeat-ack", machineId: "m1", at: Date.now() });
  assert.equal(await svc.isConnected(), true);
  assert.equal((await svc.getLinkStatus(Date.now() + LINK_ACK_FRESH_MS + 1)).up, false, "acks stopped");
  await svc._handleFrame({ type: "heartbeat-nack", machineId: "m1", reason: "This portal does not know this computer" });
  const link = await svc.getLinkStatus();
  assert.equal(link.up, false);
  assert.equal(link.state, "rejected");
  assert.match(link.reason, /does not know/);
});

test("the delegated reader trusts only a fresh acknowledged status file, never the old bare marker", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "link-"));
  const file = path.join(dir, "connected");
  const svc = agent();
  svc._delegated = true;
  svc.linkStatusPath = file;
  await fs.writeFile(file, "connected\n");
  assert.equal(await svc.isConnected(), false, "the old marker is not an acknowledgement");
  await fs.writeFile(file, JSON.stringify({ state: "connected", lastAckAt: Date.now() }));
  assert.equal(await svc.isConnected(), true);
  await fs.writeFile(file, JSON.stringify({ state: "connected", lastAckAt: Date.now() - LINK_ACK_FRESH_MS - 1000 }));
  const stale = await svc.getLinkStatus();
  assert.equal(stale.up, false);
  assert.match(stale.reason, /stopped acknowledging/);
  await fs.rm(dir, { recursive: true, force: true });
  assert.equal(linkIsUp({ state: "awaiting-ack", lastAckAt: Date.now() }), false);
});

function statusService(meshState) {
  return import("../src/server/services/OSSupernet.js").then(({ default: OSSupernet }) => {
    const svc = Object.create(OSSupernet.prototype);
    svc.log = quiet;
    svc.enrolled = true;
    svc.machineId = "m1";
    svc.subscriptionId = "s1";
    svc.getPortalUrl = async () => "https://osportal-dev.appmage.online";
    svc.mesh = { state: meshState };
    svc.appServer = { getService: async () => ({ getLinkStatus: async () => ({ up: false, state: "unreachable", reason: "Can't reach https://agent-dev.appmage.online: ECONNREFUSED" }) }) };
    return svc;
  });
}

test("status says joined-but-unreachable with the reason, and carries the mesh status object", async () => {
  const mesh = { ok: true, enabled: true, state: "degraded", label: "Degraded", addresses: ["100.83.12.7"], name: "studio-pc", peersOnline: 1,
    paths: { direct: 0, relayed: 1, peerRelay: 0 }, policy: { version: 3, applied: true }, lkg: true, error: null };
  const svc = await statusService(async () => mesh);
  const status = await svc.getStatus();
  assert.equal(status.agentConnected, false);
  assert.equal(status.remoteAccessEnabled, false);
  assert.equal(status.agentLink.label, "Joined, can't reach the portal");
  // The person reads plain words; the raw error is only in the log.
  assert.equal(status.agentLink.code, "unreachable");
  assert.equal(status.agentLink.reason, "The portal can't be reached right now.");
  assert.deepEqual(status.supernet, mesh, "the §7.6 object as it is");
  for (const gone of ["connected", "needsLogin", "pendingSetup", "serviceEnabled", "serviceActive", "managementUrl"]) {
    assert.ok(!(gone in status.supernet), `no baseline VPN field ${gone}`);
  }
  assert.equal(status.features.supernet, true, "degraded (last-known-good) still carries traffic");
});

test("the mesh feature is off unless the mesh is connected or degraded, and a failing read never throws", async () => {
  for (const [state, on] of [["connected", true], ["enrolling", false], ["disabled", false], ["revoked", false], ["error", false]]) {
    const svc = await statusService(async () => ({ ok: true, state }));
    assert.equal((await svc.getStatus()).features.supernet, on, state);
  }
  const off = await statusService(async () => ({ ok: false, code: "MESH_OFF" }));
  assert.equal((await off.getStatus()).features.supernet, false);
  const broken = await statusService(async () => { throw new Error("socket gone"); });
  const st = await broken.getStatus();
  assert.deepEqual([st.supernet.ok, st.supernet.code], [false, "MESH_UNAVAILABLE"]);
});

test("review L6: the status with peers asks meshd for status once and peers once, and only when asked", async () => {
  const { MeshInspector } = await import("../src/server/mesh/MeshInspector.js");
  const asked = [];
  const inspector = Object.create(MeshInspector.prototype);
  inspector.status = { request: async ({ op }) => { asked.push(op); return op === "status" ? { ok: true, state: "connected", enrolled: true, addresses: ["100.83.12.7/32"] } : { ok: true, peers: [{ nodeId: "n-1", path: "direct" }] }; } };
  inspector.readSwitch = async () => null;
  const svc = await statusService(null);
  svc.mesh = inspector;
  const plain = await svc.getStatus();
  assert.equal("meshPeers" in plain, false, "the RPC answer does not grow");
  assert.deepEqual(asked, ["status", "peers"]);
  asked.length = 0;
  const withPeers = await svc.getStatus({ withMeshPeers: true });
  assert.deepEqual(asked, ["status", "peers"]);
  assert.deepEqual(withPeers.meshPeers.peers.map((p) => p.nodeId), ["n-1"]);
  assert.equal(withPeers.supernet.paths.direct, 1);
});
