import test from "node:test";
import assert from "node:assert/strict";
import { deleteContacts, deleteQuestion } from "../src/client/contactDeletion.js";

const t = (key, params = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => params[name]);

test("the question says a synced contact stays in its account, and only then", () => {
  const google = { displayName: "Ada", sources: [{ sourceId: "source_local", providerType: "local", sourceName: "Local" }, { sourceId: "source_g", providerType: "google", sourceName: "ada@example.org" }] };
  const here = { displayName: "Bob", sources: [{ sourceId: "source_local", providerType: "local", sourceName: "Local" }] };
  assert.match(deleteQuestion([google], t).message, /^Delete "Ada"\? .*this computer only.*ada@example\.org/u);
  assert.equal(deleteQuestion([here], t).message, "Delete \"Bob\"? This can't be undone.");
  assert.match(deleteQuestion([google, here], t).message, /^Delete 2 contacts\? .*stay in ada@example\.org/u);
});

test("all selected contacts are deleted, not only the first 50", async () => {
  const asked = [];
  await deleteContacts({ execute: async (id, input) => { asked.push(input.contactIds.length); } }, Array.from({ length: 120 }, (_, i) => `c${i}`));
  assert.deepEqual(asked, [50, 50, 20]);
});
