import assert from "node:assert/strict";
import test from "node:test";
import { rpcErrorFromFrame, rpcErrorText } from "../src/bin/rpc-error.js";

test("direct RPC errors retain deterministic target and permission codes", () => {
  for (const code of ["TARGET_NOT_FOUND", "AMBIGUOUS_TARGET", "STALE_TARGET", "TARGET_NOT_READY", "ELEVATION_REQUIRED"]) {
    const error = rpcErrorFromFrame({ code, message: "Rejected", details: { secret: "private" }, stack: "remote private stack" });
    assert.equal(error.code, code);
    assert.equal(error.message, "Rejected");
    assert.equal(error.details, undefined);
    assert.ok(!error.stack.includes("remote private stack"));
  }
});

test("malformed errors receive bounded safe defaults", () => {
  assert.equal(rpcErrorFromFrame(null).code, "RPC_ERROR");
  assert.equal(rpcErrorFromFrame({ code: "bad\ncode" }).code, "RPC_ERROR");
  assert.equal(rpcErrorFromFrame({ message: "x".repeat(10000) }).message.length, 4096);
});

test("rpc call prints the sentence and the code", () => {
  expect(rpcErrorText(rpcErrorFromFrame({ code: "WINDOWS_NEEDS_REPAIR", message: "Start Windows." }))).toBe("Start Windows. (WINDOWS_NEEDS_REPAIR)");
  expect(rpcErrorText(rpcErrorFromFrame({ message: "Rejected" }))).toBe("Rejected");
});
