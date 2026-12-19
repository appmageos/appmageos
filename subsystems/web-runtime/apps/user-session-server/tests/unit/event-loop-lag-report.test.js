// A stall report says whether the session server was running (its own work blocked the
// loop) or not running at all (a loaded machine, or a sync wait in the kernel).
import test from "node:test";
import assert from "node:assert/strict";
import { lagReport } from "../../src/session/SessionServer.js";

test("a stall with the process's CPU time close to the interval is our code running", () => {
  assert.deepEqual(lagReport(600, 580_000, 200), { lagMs: 400, cpuMs: 580, busy: true });
});

test("a stall with almost no CPU time is the process not being run", () => {
  assert.deepEqual(lagReport(600, 20_000, 200), { lagMs: 400, cpuMs: 20, busy: false });
});
