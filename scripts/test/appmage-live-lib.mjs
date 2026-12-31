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
  if (/^app\.tabs?\./u.test(commandId)) return sharedTabResult(response, target, commandId);
  // The menu too comes from the window itself, not from the app: its result stands alone.
  if (commandId.startsWith("app.menu.")) {
    if (value.verification?.supported !== false) assert.equal(value.verification?.passed, true, `${commandId}: semantic verification failed`);
    return { data: value.result, verification: value.verification };
  }
  const outcome = value.result;
  assert.ok(outcome && Object.hasOwn(outcome, "result") && typeof outcome.verification?.supported === "boolean",
    `${commandId}: expected ApplicationContract outcome, not raw dispatch data`);
  if (outcome.verification.supported) assert.equal(outcome.verification.passed, true, `${commandId}: semantic verification failed`);
  return { data: outcome.result, verification: outcome.verification, transportVerification: value.verification };
}

/** The window's own tab commands (app.tab.*, app.tabs.*) answer without the app contract around the result; the proof is the window's. */
export function sharedTabResult(response, target, commandId) {
  assert.equal(response?.ok, true, `${commandId}: batch failed`);
  assert.equal(response.results?.length, 1, `${commandId}: one result required`);
  assert.equal(response.results[0].ok, true, `${commandId}: execution failed`);
  const value = response.results[0].value;
  assert.equal(value?.after?.controllerInstanceId, target.controllerInstanceId, "STALE_TARGET: controller changed");
  assert.equal(value?.after?.generation, target.generation, "STALE_TARGET: generation changed");
  assert.equal(value.verification?.supported, true, `${commandId}: the window did not check its tabs`);
  assert.equal(value.verification.passed, true, `${commandId}: the tabs of the window did not change as asked`);
  return { data: value.result, verification: value.verification };
}
