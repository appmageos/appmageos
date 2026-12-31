import test from "node:test";
import assert from "node:assert/strict";
import FirewallService from "../src/server/services/FirewallService.js";

const STORED = {
  schemaVersion: 2, generation: 7, enabled: true, inForce: true, updatedAt: "2026-01-01T00:00:00Z",
  workloads: [{ zone: "container", interfaces: ["podman0"], hostAccess: false, lanAccess: false, internetAccess: true }],
  supernet: { shareLan: false, exitGateway: false, ingressInterface: null, egressInterface: null, peerSubnets: [], lanSubnets: [] },
  customRules: [{ id: "a", name: "Web", type: "port", direction: "inbound", protocol: "tcp", port: 8080, action: "accept", enabled: true }],
};

function firewall(stored) {
  const sent = [];
  const service = Object.create(FirewallService.prototype);
  service.appServer = { getService: async () => ({ run: async ([command, json]) => { sent.push([command, JSON.parse(json)]); return {}; } }) };
  service.getPolicy = async () => stored;
  return { service, sent };
}

test("a change of one part of the firewall keeps the rules and the access of Boxes", async () => {
  const { service, sent } = firewall(STORED);
  await service.configure({ enabled: false });
  assert.deepEqual(sent, [["firewall-configure", { enabled: false, workloads: STORED.workloads, supernet: STORED.supernet, customRules: STORED.customRules }]]);
});

test("a part that is sent replaces the stored one", async () => {
  const { service, sent } = firewall(STORED);
  await service.configure({ customRules: [], supernet: { shareLan: true } });
  assert.deepEqual(sent[0][1].customRules, []);
  assert.deepEqual(sent[0][1].supernet, { ...STORED.supernet, shareLan: true });
  assert.deepEqual(sent[0][1].workloads, STORED.workloads);
});

test("nothing is written when the stored policy can't be read", async () => {
  const { service, sent } = firewall(null);
  await assert.rejects(service.configure({ enabled: true }), /could not be read/);
  assert.deepEqual(sent, []);
});
