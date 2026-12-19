// Shared installed-test adapter; no transport, dispatch, retries or domain logic.
import assert from "node:assert/strict";

export function semanticResult(response, target, commandId) {
  assert.equal(response?.ok, true, `${commandId}: batch failed`);
  assert.equal(response.results?.length, 1, `${commandId}: one result required`);
  const step = response.results[0];
  assert.equal(step.ok, true, `${commandId}: execution failed`);
  const value = step.value;
  assert.equal(value?.after?.controllerInstanceId, target.controllerInstanceId, "STALE_TARGET: controller changed");
  assert.equal(value?.after?.generation, target.generation, "STALE_TARGET: generation changed");
  if (["app.state.read", "app.events.read"].includes(commandId)) {
    return { data: value.result, verification: value.verification };
  }
  const outcome = value.result;
  assert.ok(outcome && Object.hasOwn(outcome, "result") && typeof outcome.verification?.supported === "boolean",
    `${commandId}: expected ApplicationContract outcome, not raw dispatch data`);
  if (outcome.verification.supported) assert.equal(outcome.verification.passed, true, `${commandId}: semantic verification failed`);
  return { data: outcome.result, verification: outcome.verification, transportVerification: value.verification };
}
