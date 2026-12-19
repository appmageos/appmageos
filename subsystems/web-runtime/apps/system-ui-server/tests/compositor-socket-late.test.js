// The session server can start before Wayfire creates its IPC socket. The
// compositor service must keep trying instead of giving up for the session
// (that left listWindows empty: Home showed VERIFICATION_FAILED and
// minimise/raise did nothing).
import test from "node:test";
import assert from "node:assert/strict";
import AppMageCompositorService from "../src/server/services/AppMageCompositorService.js";

test("initialize without a Wayfire socket still arms the subscription retry", async () => {
  const service = Object.create(AppMageCompositorService.prototype);
  Object.assign(service, { socketPath: null, subscription: null, reconnectTimer: null, destroyed: false, state: null,
    log: { info() {}, warn() {}, debug() {} } });
  service.resolveSocketPath = async () => null;
  let subscribed = 0;
  const original = service.subscribe;
  service.subscribe = async function () { subscribed += 1; return original.call(this); };
  const parentInit = Object.getPrototypeOf(AppMageCompositorService.prototype).initialize;
  Object.getPrototypeOf(AppMageCompositorService.prototype).initialize = async () => {};
  try {
    await service.initialize();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(subscribed, 1, "subscribe() must run even when the socket is missing at start");
    assert.ok(service.reconnectTimer, "a retry must be scheduled");
  } finally {
    Object.getPrototypeOf(AppMageCompositorService.prototype).initialize = parentInit;
    service.destroyed = true;
    clearTimeout(service.reconnectTimer);
  }
});
