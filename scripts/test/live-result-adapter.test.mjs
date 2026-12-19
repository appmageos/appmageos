import test from "node:test";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
const target = { controllerInstanceId: "test-controller", generation: 4 };
const response = (result, after = target) => ({ ok: true, results: [{ ok: true, value: { result, after, verification: { supported: true, passed: true } } }] });

test("unwraps feature outcome separately from transport result", () => {
  const outcome = semanticResult(response({ result: { sessionId: "session-a" }, verification: { supported: true, passed: true } }), target, "terminal.new-tab");
  assert.equal(outcome.data.sessionId, "session-a");
  assert.equal(outcome.verification.passed, true);
});
test("reserved state and event queries retain their own envelopes", () => {
  assert.deepEqual(semanticResult(response({ value: { view: "power" } }), target, "app.state.read").data.value, { view: "power" });
  assert.deepEqual(semanticResult(response({ events: [] }), target, "app.events.read").data.events, []);
});
test("rejects execution/verification failure and generation replacement", () => {
  assert.throws(() => semanticResult({ ok: false, results: [] }, target, "terminal.new-tab"));
  assert.throws(() => semanticResult(response({ result: {}, verification: { supported: true, passed: false } }), target, "terminal.new-tab"));
  assert.throws(() => semanticResult(response({ result: {}, verification: { supported: true, passed: true } }, { ...target, generation: 5 }), target, "terminal.new-tab"), /STALE_TARGET/);
  assert.throws(() => semanticResult(response({ sessionId: "not-a-feature-outcome" }), target, "terminal.new-tab"));
});
test("unsupported verification never becomes a supported success", () => {
  const outcome = semanticResult(response({ result: {}, verification: { supported: false } }), target, "legacy.operation");
  assert.equal(outcome.verification.supported, false);
  assert.equal(outcome.verification.passed, undefined);
});
