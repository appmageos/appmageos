// Chat usage.md, "Behaviour > New chats" (N1, N3) in the New Conversation dialog. Found 2026-12-22: it read a field
// Contacts does not have, so no contact had a number, and "Ann 2" was sent as the phone number "2".
import test from "node:test";
import assert from "node:assert/strict";
import { NewChatModal } from "../src/client/components/NewChatModal.js";
import { withPage } from "./helpers/chat-screen.js";

const ANN = { id: "c1", displayName: "Ann", phones: [{ value: "+44 20 7946 0958" }, { value: "+44 20 7946 0959" }], emails: [{ value: "ann@example.com" }] };

async function dialog(body, answer = null, sources = [{ id: "wa_1", providerType: "whatsapp", displayName: "WhatsApp" }]) {
  const asked = [];
  const store = { state: { sources }, rpc: async () => ({ contacts: [ANN] }), openDirect: async (p) => { asked.push(p); return answer; } };
  await NewChatModal.show(store);
  const box = body.children.at(-1), get = (id) => box.querySelector(id);
  get("#select-channel").value = sources[0].id;
  return { store, asked, box, get, rows: () => get("#modal-contacts-scroll").querySelectorAll(".modal-contact-row"), async typed(text) { get("#input-recipient").value = text; await get("#btn-create-new-chat").click(); } };
}

test("N1: each number of a contact is a row, and the chosen one is used", () => withPage(async (body) => {
  const d = await dialog(body);
  assert.equal(d.rows().length, 2);
  assert.ok(d.get("#modal-contacts-scroll").innerHTML.includes("+44 20 7946 0959"));
  await d.rows()[1].click();
  assert.deepEqual([d.asked[0].contactId, d.asked[0].phone, d.asked[0].title], ["c1", "+44 20 7946 0959", "Ann"]);
  assert.equal(d.box.removed, true);
}));

test("N3: a name with a digit is not a number; a typed number is passed as written", () => withPage(async (body) => {
  const d = await dialog(body);
  await d.typed("Ann 2");
  assert.deepEqual([d.asked.length, d.get("#new-chat-problem").hidden], [0, false]);
  await d.typed("+44 20 7946 0958");
  assert.equal(d.asked[0].phone, "+44 20 7946 0958");
}));

test("N3: a refusal stays in the dialog, in words", () => withPage(async (body) => {
  const d = await dialog(body, "+44 20 7946 0958 is not on WhatsApp.");
  await d.typed("+44 20 7946 0958");
  assert.deepEqual([d.get("#new-chat-problem").textContent, Boolean(d.box.removed)], ["+44 20 7946 0958 is not on WhatsApp.", false]);
}));

test("N4: a group is made with a name and the people chosen, and only with a WhatsApp account", () => withPage(async (body) => {
  const d = await dialog(body), made = []; let answer = "Give the group a name.";
  d.store.createGroup = async (p) => { made.push(p); return answer; };
  d.get("#tab-group").click();
  await d.rows()[0].click(); await d.rows()[1].click(); await d.rows()[0].click();
  assert.equal(d.asked.length, 0, "choosing a person for a group starts no chat");
  await d.typed("+44 20 7946 0960");
  assert.deepEqual([made[0].participants, d.get("#new-chat-problem").textContent, Boolean(d.box.removed)], [["+44 20 7946 0959", "+44 20 7946 0960"], answer, false]);
  answer = null; d.get("#input-group-title").value = " Trip "; await d.typed("");
  assert.deepEqual([made[1].title, made[1].sourceId, d.box.removed], ["Trip", "wa_1", true]);
  const local = await dialog(body, null, [{ id: "source_local_default", providerType: "local", displayName: "Local" }]);
  assert.equal(local.get("#tab-group"), null);
}));
