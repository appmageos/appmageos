// Design §20.11: compact at min(maxTokens, window - reserve), configurable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compactionBudget, normalizeCompaction } from "../src/server/ai/UserAiSettingsStore.js";

test("compaction happens at 200k or the window minus 25%, whichever is lower", () => {
  assert.equal(compactionBudget(1_000_000), 200_000);
  assert.equal(compactionBudget(400_000), 200_000);
  assert.equal(compactionBudget(200_000), 150_000);
  assert.equal(compactionBudget(128_000), 96_000);
  assert.equal(compactionBudget(null), 24_000, "unknown window keeps the conservative floor");
});

test("both numbers are configurable and kept within bounds", () => {
  assert.equal(compactionBudget(1_000_000, { maxTokens: 500_000 }), 500_000);
  assert.equal(compactionBudget(1_000_000, { maxTokens: 900_000, reservePercent: 20 }), 800_000);
  assert.deepEqual(normalizeCompaction({ maxTokens: 10, reservePercent: 99 }), { maxTokens: 8000, reservePercent: 60 });
  assert.deepEqual(normalizeCompaction({ maxTokens: "abc" }), { maxTokens: 200000, reservePercent: 25 });
});
