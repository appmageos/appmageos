import test from "node:test";
import assert from "node:assert/strict";
import { asksToPay, paymentHandOff } from "../src/server/ai/tools/AgentToolLoop.js";

// showcase b3 (2026-12-10): "find a venue under ₹50,000" was handed to a background agent told "Do not book, pay or
// contact anyone"; the list split on its comma left "pay or contact anyone", and the read-only search was refused as
// paying. A verb inside a negated list is not asked for; what precedes the negation, or follows its sentence, still is.
test("a negated list of verbs does not ask to pay", () => {
  const user = "Do these three in the background: tidy my Downloads, summarise the launch notes, and find a venue under ₹50,000.";
  const task = "Search the web for event venues in Indiranagar under ₹50,000 for 80 guests. Do not book, pay or contact anyone; just report the options.";
  assert.equal(asksToPay(task), false);
  assert.equal(paymentHandOff("spawn_agent", { task }, user), null);
});

test("paying still counts before a negation, in another sentence, or without a negated list", () => {
  for (const said of ["Pay the deposit, don't book or call anyone", "Do not book, pay or contact anyone. Then pay the deposit.", "Don't wait, pay the bill now", "Pay my electricity bill with my saved card, don't ask me"]) {
    assert.equal(asksToPay(said), true, said);
  }
});
