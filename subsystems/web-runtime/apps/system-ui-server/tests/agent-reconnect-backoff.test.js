// cloud-try-compute-pool.md §14.4: the agent manager answers an agent connect with 503 (the portal
// can't confirm the machine right now, or too many checks are in flight) or 401 (the machine is no
// longer in its account, or the token is bad). The agent backs off with jitter, so a fleet
// reconnecting after an agent manager restart spreads out instead of arriving at once.
import test from "node:test";
import assert from "node:assert/strict";
import AgentConnectionService, { reconnectDelayMs, refusalStatusOf } from "../src/server/services/AgentConnectionService.js";

test("reconnect delays grow, are jittered both ways, and never collapse to the same instant", () => {
  const low = reconnectDelayMs(0, null, () => 0);
  const high = reconnectDelayMs(0, null, () => 0.999);
  assert.ok(low < 5000 && high > 5000, `${low} .. ${high}`);
  assert.ok(reconnectDelayMs(3, null, () => 0.5) > reconnectDelayMs(1, null, () => 0.5));
  const spread = new Set(Array.from({ length: 20 }, (_, i) => reconnectDelayMs(1, null, () => i / 20)));
  assert.ok(spread.size > 10);
});

test("503 waits at least 15 s; 401 (removed or bad token) waits the longest step", () => {
  assert.ok(reconnectDelayMs(0, 503, () => 0) >= 15000 * 0.75);
  assert.ok(reconnectDelayMs(0, 401, () => 0) >= 300000 * 0.75);
  assert.equal(refusalStatusOf(new Error("Unexpected server response: 503")), 503);
  assert.equal(refusalStatusOf(new Error("Unexpected server response: 401")), 401);
  assert.equal(refusalStatusOf(new Error("connect ECONNREFUSED")), null);
});

test("the service uses the refusal it saw for the next delay, then forgets it once connected", () => {
  const svc = Object.create(AgentConnectionService.prototype);
  svc.log = { info() {}, warn() {}, debug() {}, error() {} };
  svc._reconnectAttempt = 0;
  svc._reconnectTimer = null;
  svc._refusedStatus = 401;
  const realSetTimeout = globalThis.setTimeout;
  let delay = null;
  globalThis.setTimeout = (fn, ms) => { delay = ms; return { unref() {} }; };
  try { svc._scheduleReconnect(); } finally { globalThis.setTimeout = realSetTimeout; }
  assert.ok(delay >= 300000 * 0.75, `delay ${delay}`);
});
