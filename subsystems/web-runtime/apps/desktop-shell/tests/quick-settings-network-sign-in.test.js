// Quick Settings (opened from the panel's network icon) offers "Sign in to this
// network" while the one connectivity signal says blocked, and the action opens the portal page
// through PlatformRpc.openNetworkSignIn (the address comes from the signal, not the client).
import test from "node:test";
import assert from "node:assert/strict";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

function quick() {
  const qs = Object.create(OsQuickSettings.prototype);
  const classes = new Set(["hidden"]);
  const banner = { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) } };
  qs.container = { querySelector: (s) => (s === "#quick-network-sign-in" ? banner : null) };
  const calls = [];
  qs.rpc = async (method, params) => { calls.push([method, params]); return { opened: true }; };
  qs._log = { warn() {}, info() {}, debug() {}, error() {} };
  return { qs, hidden: () => classes.has("hidden"), calls };
}

test("the banner follows every controls refresh: shown only while blocked", () => {
  const { qs, hidden } = quick();
  qs.applyNetworkSignIn({ connectivity: { state: "blocked", captivePortalUrl: "http://portal.test/" } });
  assert.equal(hidden(), false);
  for (const state of ["available", "degraded", "unavailable", "unknown"]) {
    qs.applyNetworkSignIn({ connectivity: { state } });
    assert.equal(hidden(), true, state);
  }
  qs.applyNetworkSignIn({});
  assert.equal(hidden(), true, "no connectivity yet");
});

test("the action opens the network's sign-in page through the server", async () => {
  const { qs, calls } = quick();
  assert.deepEqual(await qs.openNetworkSignIn(), { opened: true });
  assert.deepEqual(calls, [["PlatformRpc.openNetworkSignIn", undefined]]);
  qs.rpc = async () => { throw Object.assign(new Error("down"), { code: "X" }); };
  assert.equal(await qs.openNetworkSignIn(), null, "a failure is logged, not thrown into the click");
});

test("the banner is drawn, bound and refreshed with the live controls", () => {
  const render = OsQuickSettings.prototype.render.toString();
  assert.match(render, /id="quick-network-sign-in"/u);
  assert.match(render, /this\.needsNetworkSignIn\(controls\)/u);
  assert.match(render, /#quick-network-sign-in"\)\?\.addEventListener\("click"[\s\S]{0,80}this\.openNetworkSignIn\(\)/u);
  assert.match(OsQuickSettings.prototype.refreshLiveControls.toString(), /this\.applyNetworkSignIn\(controls\)/u);
});
