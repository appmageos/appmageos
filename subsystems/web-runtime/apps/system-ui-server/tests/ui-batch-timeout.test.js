// SHOWCASE-bugs (2026-12-09): os-cfg ui eval waits 15 s and batch 30 s by default; code that waits on the
// person (an approval) needs longer, so --timeout reaches up to ten minutes (the RPC used to stop at two).
import { test, expect } from "bun:test";
import UiControllerRpc from "../src/server/rpc/UiControllerRpc.js";
import UiControllerService from "../src/server/services/UiControllerService.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";

test("a UI batch may wait on the person for up to ten minutes", () => {
  try { new UiControllerRpc({}, {}); } catch { /* decorators register on construction */ }
  const schema = getRpcMethods(UiControllerRpc).get("runBatch").schema;
  expect(schema.safeParse({ surface: "app:x", steps: [{ action: "title" }], timeout: 300000 }).success).toBe(true);
  expect(schema.safeParse({ surface: "app:x", steps: [{ action: "title" }], timeout: 600001 }).success).toBe(false);
});

test("a batch that runs out says how to give it longer", async () => {
  const s = Object.create(UiControllerService.prototype);
  s.clients = new Map([["w", { surface: "app:x", instanceId: "c", updatedAt: 1, socket: { id: "w", emit() {} } }]]);
  s.pending = new Map();
  s.rawAutomationEnabled = () => true;
  s.probeUnanswered = () => null;
  await expect(s.runBatch("app:x", [{ action: "title" }], 20, { actor: null })).rejects.toThrow(/--timeout/);
});
