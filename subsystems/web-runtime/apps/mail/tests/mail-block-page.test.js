// The Block button (docs/usage.md M14).
import test from "node:test";
import assert from "node:assert/strict";
import { changeBlock } from "../src/client/blockSender.js";

const storeWith = (blockedSenders, fail = null) => {
  const calls = [], notices = [];
  return { calls, notices, getState: () => ({ blockedSenders }), notice: (text) => notices.push(text), refreshInboxes: async () => {}, refreshMessages: async () => {}, rpc: async (...call) => { calls.push(call); if (fail) throw fail; } };
};

test("nothing is blocked before the person agrees, and the question names the address", async () => {
  const store = storeWith([]), asked = [];
  assert.equal(await changeBlock({ store, address: "Pest@example.test", confirm: async (text) => { asked.push(text); return false; } }), false);
  assert.deepEqual(store.calls, []);
  assert.match(asked[0], /Pest@example\.test/u);
  await changeBlock({ store, address: "Pest@example.test", confirm: async () => true });
  assert.deepEqual(store.calls, [["MailRpc.blockSender", { address: "Pest@example.test", alsoHere: true }]]);
});

test("a blocked one is let in without a question; an unknown error is not shown raw", async () => {
  const store = storeWith(["pest@example.test"]);
  await changeBlock({ store, address: "PEST@example.test", confirm: async () => assert.fail("asked") });
  assert.deepEqual(store.calls, [["MailRpc.unblockSender", { address: "PEST@example.test" }]]);
  const broken = storeWith(["pest@example.test"], new Error("SQLITE_IOERR"));
  assert.equal(await changeBlock({ store: broken, address: "pest@example.test" }), false);
  assert.deepEqual(broken.notices, ["That did not work. Try again."]);
});
