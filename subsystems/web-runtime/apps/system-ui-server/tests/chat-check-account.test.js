// Chat usage.md N5. Found 2026-12-23: checking a number used an account called "default", which could start another
// WhatsApp bridge, and "is writing" was shown only for accounts with "whatsapp" in their id.
import test from "node:test";
import assert from "node:assert/strict";
import ChatRpc from "../src/server/rpc/ChatRpc.js.transpiled.mjs";
import { withChat, ANN } from "./helpers/chat-service.js";

const rpcOf = (home, service) => Object.assign(Object.create(ChatRpc.prototype), { service: async () => service, appServer: { getService: async (name) => (name === "WhatsAppBridgeManager" ? home.wa.manager : null) } });

test("N5: a number is checked and writing is shown with the chat's own account, and no bridge is started", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), rpc = rpcOf(home, service);
  assert.deepEqual(await rpc.verifyContact({ phone: "+15550002222", conversationId: ann.id }), { success: true, exists: true, jid: "15550002222@s.whatsapp.net" });
  assert.equal((await rpc.verifyContact({ phone: "+15550002222" })).exists, true, "the only account");
  assert.deepEqual(await rpc.sendPresence({ conversationId: ann.id, presence: "composing" }), { success: true });
  assert.deepEqual(home.wa.asked.at(-1), ["sendPresence", { conversationId: ANN, presence: "composing" }]);
  home.wa.onNumber = () => null;
  assert.equal((await rpc.verifyContact({ phone: "+15550002222" })).code, "NOT_CHECKED", "an empty answer is no answer");
  assert.equal(home.wa.starts, 0);
}));

test("N5: without a running bridge, or without an account, the reason is given and nothing is started", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), rpc = rpcOf(home, service);
  const [[, bridge]] = home.wa.manager._bridges;
  const down = { none: () => home.wa.manager._bridges.clear(), lost: () => { bridge.client.connected = false; home.wa.manager._bridges.set("wa_1", bridge); } };
  for (const [name, happen] of Object.entries(down)) {
    happen();
    assert.equal((await rpc.verifyContact({ phone: "+15550002222", conversationId: ann.id })).code, "NOT_CHECKED", name);
    assert.equal((await rpc.sendPresence({ conversationId: ann.id, presence: "composing" })).code, "OFFLINE", name);
    assert.equal((await service.createDirectConversation({ phone: "+15550009999", sourceId: "wa_1" })).success, undefined, "a new chat is not stopped");
  }
  await service.storage.upsertSource({ id: "source_local_default", accountId: "local", providerType: "local", displayName: "Local" });
  const here = await service.storage.upsertConversation({ sourceId: "source_local_default", providerConversationId: "notes", kind: "direct", title: "Notes" });
  assert.equal((await rpc.verifyContact({ phone: "+15550002222", conversationId: here.id })).code, "NO_ACCOUNT");
  assert.equal((await rpc.sendPresence({ conversationId: here.id, presence: "composing" })).code, "NO_ACCOUNT");
  assert.equal((await rpc.verifyContact({ phone: "+15550002222", accountId: "default" })).code, "NO_ACCOUNT");
  await service.storage.upsertSource({ id: "wa_2", accountId: "wa_2", providerType: "whatsapp", displayName: "Second" });
  assert.equal((await rpc.verifyContact({ phone: "+15550002222" })).code, "WHICH_ACCOUNT");
  assert.equal(home.wa.starts, 0);
}));
