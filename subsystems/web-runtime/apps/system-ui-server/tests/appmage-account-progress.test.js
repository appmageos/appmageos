// "Leave my account, after confirmation, is static for a while." The leave path
// must announce each step, never ask the mesh/the machine agent for a full status just to learn
// whether this computer is joined (that cost one root-helper round trip each, up to 15 s), and the
// card's refresh must ask the portal its independent questions together, not one after another.
import test from "node:test";
import assert from "node:assert/strict";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";

const BASE = "http://portal.test:4035";

function harness({ portalDelayMs = 0 } = {}) {
  const events = [];
  const supernet = {
    enrolled: true, subscriptionId: "s1", machineId: "m1", statusCalls: 0, detached: 0,
    async getPortalUrl() { return BASE; },
    async getStatus() { this.statusCalls += 1; return { enrolled: this.enrolled, machineId: this.machineId, subscriptionId: this.subscriptionId }; },
    async detach() { this.detached += 1; this.enrolled = false; this.machineId = null; this.subscriptionId = null; },
    // An older portal: no leave from the computer itself, so the sign-in releases it.
    async leavePortal() { return { ok: false, reason: "unsupported" }; },
  };
  let inFlight = 0;
  const portal = { maxInFlight: 0, rpc: [] };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (u.pathname === "/public/oauth/token") return json(200, { access_token: "ACCESS-secret", expires_in: 3600, refresh_token: "REFRESH-2-secret", scope: "account store ai" });
    if (u.pathname === "/rpc") {
      const { method } = JSON.parse(init.body);
      portal.rpc.push(method);
      inFlight += 1;
      portal.maxInFlight = Math.max(portal.maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, portalDelayMs));
      inFlight -= 1;
      if (method === "MachineRpc.release") return json(200, { result: { ok: true, released: true } });
      if (method === "MachineRpc.remoteLogins") return json(200, { result: { remoteLogins: [] } });
      return json(200, { result: { name: "Free", machines: { used: 1, max: 2 } } });
    }
    if (u.pathname.includes("ai")) {
      inFlight += 1;
      portal.maxInFlight = Math.max(portal.maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, portalDelayMs));
      inFlight -= 1;
      return json(200, { ok: false });
    }
    return json(404, {});
  };
  const service = new AppMageAccountService({ io: { emit: (name, data) => events.push({ name, data }) }, getService: async (n) => (n === "OSSupernet" ? supernet : null) }, {});
  service.log = { info() {}, warn() {}, error() {}, debug() {} };
  service.fetchImpl = fetchImpl;
  service.storeOverride = memoryLogins([{ secret: "REFRESH-1-secret", attributes: { email: "owner@example.com", subscriptionId: "s1", portalUrl: BASE, scope: "account store ai" } }]);
  return { service, supernet, portal, events };
}

test("leaving the account announces each step and never asks for a full status", async () => {
  const { service, supernet, portal, events } = harness();
  const out = await service.releaseMachine({});
  assert.equal(out.released, true);
  assert.equal(supernet.detached, 1, "it leaves here too");
  assert.equal(supernet.statusCalls, 0, "joined or not is known in memory; getStatus() costs a root-helper round trip");
  assert.ok(portal.rpc.includes("MachineRpc.release"));
  const steps = events.filter((e) => e.name === "appmage-account-progress").map((e) => `${e.data.action}:${e.data.step}`);
  assert.deepEqual(steps, ["release:portal", "release:leave-here", "release:done"]);
});

test("the card's status asks the portal its independent questions together", async () => {
  const { service, supernet, portal } = harness({ portalDelayMs: 40 });
  const st = await service.status();
  assert.equal(st.signedIn, true);
  assert.equal(st.plan?.name, "Free");
  assert.equal(st.remoteAccess?.available, true);
  assert.ok(portal.rpc.includes("MachineRpc.remoteLogins") && portal.rpc.includes("SubscriptionRpc.getPlan"));
  assert.ok(portal.maxInFlight >= 2, `portal calls ran one at a time (max in flight ${portal.maxInFlight})`);
  assert.equal(supernet.statusCalls, 0, "status() reads the enrollment in memory");
});
