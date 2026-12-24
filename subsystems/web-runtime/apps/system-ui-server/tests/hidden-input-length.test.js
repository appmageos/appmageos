// A card hides a secret-looking input but says how much is hidden: a long text under a name such
// as "token" is then not mistaken for a short password.
import test from "node:test";
import assert from "node:assert/strict";
import { plainAction, redactSecrets } from "../src/server/ai/tools/ActionDescription.js";

test("a hidden input says how many characters it has, and never the value", () => {
  const text = "x".repeat(2400);
  const card = plainAction({ op: { id: "rpc:NotesRpc.save", method: "NotesRpc.save", params: { title: "List", token: text } } });
  assert.match(card, /2400 characters/u);
  assert.equal(card.includes("xxx"), false);
  assert.deepEqual(redactSecrets({ password: "abcd", enabledSecret: true }), { password: "(hidden, 4 characters)", enabledSecret: true });
});
