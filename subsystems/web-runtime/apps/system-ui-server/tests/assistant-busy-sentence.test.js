// 2026-12-18 owner's VM: a per-minute 429 reached the person as "AppMage Cloud API error: 429".
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerHttpError, reachSentence, SENTENCES } from "../src/server/ai/providerFailure.js";

test("a per-minute limit says the service is busy, never the raw error", () => {
  const err = providerHttpError("AppMage Cloud", 429, JSON.stringify({ ok: false, code: "RATE_LIMITED" }));
  assert.deepEqual(reachSentence(err), { key: SENTENCES.busy });
  assert.deepEqual(reachSentence(Object.assign(new Error("wrapped"), { cause: err })), { key: SENTENCES.busy });
});

test("a used-up allowance is not called busy", () => {
  const err = providerHttpError("AppMage Cloud", 429, JSON.stringify({ ok: false, code: "USAGE_LIMIT", window: "5h" }));
  assert.equal(reachSentence(err), null);
});
