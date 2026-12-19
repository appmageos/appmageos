import assert from "node:assert/strict";
import test from "node:test";

import AutomationActionRegistry from "../src/server/automation/AutomationActionRegistry.js";

const descriptor = overrides => ({
  namespace: "system",
  id: "org.appmage.test.read",
  version: "1.0.0",
  adapter: "service",
  target: "TestService.read",
  capabilities: ["test.read"],
  revision: "test-read-v1",
  run: async () => ({ ok: true }),
  ...overrides
});

test("action registry rejects duplicates and unregisters only its own exact entry", () => {
  const registry = new AutomationActionRegistry();
  const unregister = registry.register(descriptor());
  assert.throws(() => registry.register(descriptor()), error => error.code === "DUPLICATE_ACTION_HANDLER");
  assert.equal(registry.resolve({ namespace: "system", id: "org.appmage.test.read", version: "1.0.0" }).target, "TestService.read");
  assert.equal(unregister(), true);
  assert.equal(unregister(), false);
  assert.equal(registry.size, 0);
});

test("handler fingerprints bind target, version, revision, and normalized capabilities", () => {
  const first = new AutomationActionRegistry([descriptor({ capabilities: ["test.write", "test.read"] })]);
  const reordered = new AutomationActionRegistry([descriptor({ capabilities: ["test.read", "test.write", "test.read"] })]);
  const changed = new AutomationActionRegistry([descriptor({ capabilities: ["test.read", "test.write"], revision: "test-read-v2" })]);
  assert.equal(first.list()[0].fingerprint, reordered.list()[0].fingerprint);
  assert.notEqual(first.list()[0].fingerprint, changed.list()[0].fingerprint);
  assert.deepEqual(first.capabilities(), ["test.read", "test.write"]);
});

test("runtime registrations cannot claim mutable catalog namespaces", () => {
  const registry = new AutomationActionRegistry();
  assert.throws(() => registry.register(descriptor({ namespace: "user" })), error => error.code === "INVALID_ACTION_HANDLER");
});
