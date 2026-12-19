import { expect, test } from "bun:test";
import { z } from "zod";
import { validate, invalidParams } from "../../src/runtime-kit/Validation.js";

// Run 20: the Assistant saw only "RPC parameters are invalid" and retried blind.
test("an invalid RPC call says which parameters are wrong, in the message", () => {
  const schema = z.object({ id: z.string(), mode: z.enum(["copy", "move"]), count: z.number().int().optional() }).strict();
  let error;
  try { validate(schema, { mode: "duplicate", count: 1.5, extra: true }); } catch (caught) { error = caught; }
  expect(error.code).toBe("INVALID_PARAMS");
  expect(error.message).toContain("id is required");
  expect(error.message).toContain("mode must be one of copy, move");
  expect(error.message).toContain("unknown extra");
  expect(Array.isArray(error.details)).toBe(true);
  expect(invalidParams([]).message).toBe("RPC parameters are invalid");
});
