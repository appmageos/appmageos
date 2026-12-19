import { test, expect } from "bun:test";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";

// 2026-12-18, test image: App Center said a Box "requires cleanup" while that Box was still being created.
const manager = health => Object.assign(Object.create(BoxManager.prototype), {
  machines: { stateStore: { getComponent: () => health && { live: { health } } } } });
const box = { id: "box-1", box: { pending: { action: "create" } } };

for (const health of ["creating", "updating", "deleting"]) test(`a Box that is ${health} is busy, not broken`, () => {
  const error = manager(health).pendingError(box);
  expect(error.code).toBe("BOX_BUSY");
  expect(error.message).toContain("still being set up");
});

for (const health of [undefined, "error", "stopped"]) test(`an unfinished change nobody works on (${health}) asks for repair`, () => {
  const error = manager(health).pendingError(box);
  expect(error.code).toBe("BOX_NEEDS_CLEANUP");
  expect(error.message).toContain("Open Machines");
});
