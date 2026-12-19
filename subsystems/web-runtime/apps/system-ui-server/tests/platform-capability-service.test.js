import test from "node:test";
import assert from "node:assert/strict";
import { validPlatformState } from "../src/server/services/PlatformCapabilityService.js";

test("platform state boundary accepts only versioned monotonic-capable snapshots", () => {
  assert.equal(validPlatformState({ schemaVersion: 1, generation: 2, operational: {} }), true);
  assert.equal(Boolean(validPlatformState({ schemaVersion: 2, generation: 2, operational: {} })), false);
  assert.equal(Boolean(validPlatformState({ schemaVersion: 1, generation: -1, operational: {} })), false);
  assert.equal(Boolean(validPlatformState({ schemaVersion: 1, generation: 2 })), false);
});
