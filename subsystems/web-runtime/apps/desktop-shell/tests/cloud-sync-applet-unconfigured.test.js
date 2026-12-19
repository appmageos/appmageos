// The panel's cloud icon showed a green tick, "All cloud files synchronized", on a computer with no sync set up
// (test laptop, 2026-12-09: StorageRpc.listSyncPolicies returned []). With no policy it now says sync is not set up.
import test from "node:test";
import assert from "node:assert/strict";
import { CloudSyncApplet } from "../src/client/components/applets/CloudSyncApplet.js";

function applet(policies) {
  const a = Object.create(CloudSyncApplet.prototype);
  a.t = s => s;
  a.syncState = { status: "up-to-date", activeCount: 0 };
  a.activeSyncTasks = new Set();
  a.terminalSyncTasks = new Set();
  const btn = { innerHTML: "", title: "", classList: { add() {}, remove() {} } };
  a.element = { querySelector: () => btn };
  a.rpc = async method => (method === "StorageRpc.listSyncPolicies" ? policies : []);
  return { a, btn };
}

test("no sync policy: no green tick and no 'synchronized' claim", async () => {
  const { a, btn } = applet([]);
  await a.reconcileAuthoritativeState();
  assert.doesNotMatch(btn.innerHTML, /cloud-check/);
  assert.equal(btn.title, "Cloud sync is not set up");
});

test("a healthy sync policy still shows the tick", async () => {
  const { a, btn } = applet([{ policyId: "p1", enabled: true, state: "idle" }]);
  await a.reconcileAuthoritativeState();
  assert.match(btn.innerHTML, /cloud-check/);
  assert.equal(btn.title, "All cloud files synchronized");
});
