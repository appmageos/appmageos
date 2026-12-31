import test from "node:test";
import assert from "node:assert/strict";
import AppMageCompositorService, { wholeNumbers } from "../src/server/services/AppMageCompositorService.js";

test("fractions of a scaled screen reach the compositor as whole pixels, and nothing else changes", () => {
  const input = { id: 7, x: -11.8, y: 2.5, width: 423.4, height: 719.6, keep: "center" };
  assert.deepEqual(wholeNumbers(input), { id: 7, x: -12, y: 3, width: 423, height: 720, keep: "center" });
  assert.equal(input.height, 719.6);
  assert.deepEqual(wholeNumbers({ id: 1, query: true }), { id: 1, query: true });
});

test("shares of the screen stay fractions", () => {
  const place = { appId: "a", relative: true, x: 0.25, y: 0, width: 0.5, height: 1, ttlMs: 900.4 };
  assert.deepEqual(wholeNumbers(place), { ...place, ttlMs: 900 });
});

test("what is no number is refused before it is sent", () => {
  for (const height of [null, Infinity, NaN, "10", 2 ** 31]) assert.throws(() => wholeNumbers({ id: 1, height }), /height/);
  assert.throws(() => wholeNumbers({ id: 1.1 }), /id/);
});

test("every one of our methods is held to it, others get their data as it is", async () => {
  const sent = [], service = { _ask: async (method, data) => { sent.push([method, data]); return {}; }, _tellRaised() {} };
  const call = (...args) => AppMageCompositorService.prototype.call.call(service, ...args);
  await call("appmage/set-workspace", { x: 1.2, y: 0 });
  await call("appmage/place-next", { appId: "a", x: 10.6, y: 4 });
  await call("wm-actions/set-minimized", { view_id: 3, state: true });
  assert.deepEqual(sent.map(([, data]) => data), [{ x: 1, y: 0 }, { appId: "a", x: 11, y: 4 }, { view_id: 3, state: true }]);
});
