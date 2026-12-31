// Edit of a mail in the Outbox (docs/usage.md W7).
import test from "node:test";
import assert from "node:assert/strict";
import { MailStateStore } from "../src/client/MailStateStore.js";

test("W7: Edit tells the person when the mail may have arrived, and only then", async () => {
  for (const mayHaveArrived of [true, undefined]) {
    const store = new MailStateStore({ rpc: async (method) => method === "MailRpc.editOutbox" ? { success: true, draftId: "d1", mayHaveArrived } : method === "MailRpc.getMessage" ? { id: "d1", flags: { draft: true }, to: [] } : null });
    await store.editOutbox("out_1");
    assert.equal(/may have arrived/u.test(store.getState().actionReport?.notice || ""), Boolean(mayHaveArrived));
    store.destroy();
  }
});
