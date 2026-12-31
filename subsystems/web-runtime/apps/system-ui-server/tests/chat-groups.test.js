// Chat usage.md, "Groups" (G1-G4), on the session's side. WhatsApp is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { withChat, ANN, BEN, NOT_CONNECTED } from "./helpers/chat-service.js";

const GROUP = "120363000000000001@g.us";
const trip = (home, service) => service.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: GROUP, kind: "group", title: "Trip" });
const asked = (home) => home.wa.asked.filter(([m]) => m.startsWith("group"));

test("G1: the members come with the names from Contacts, the person first, then the admins", () => withChat(async (home) => {
  const service = await home.start(), { id: conversationId } = await trip(home, service);
  service.appServer.getService = ((get) => async (name) => name === "UnifiedContactsService"
    ? { listContacts: async () => ({ contacts: [{ displayName: "Ann from work", phones: [{ value: "+1 555-000-1111" }] }] }) } : get(name))(service.appServer.getService);
  home.wa.onMembers = () => ({ members: [{ id: ANN, phone: "+15550001111", name: "ann ✨", admin: false, isSelf: false }, { id: BEN, phone: "+15550002222", name: null, admin: true, isSelf: false }, { id: "9@lid", phone: null, name: null, admin: true, isSelf: true }] });
  const res = await service.getGroupMembers({ conversationId });
  assert.deepEqual([res.success, res.isAdmin, res.members.map((m) => [m.id, m.name])], [true, true, [["9@lid", null], [BEN, null], [ANN, "Ann from work"]]]);
  assert.deepEqual([asked(home), home.wa.starts], [[["groupMembers", { jid: GROUP }]], 0]);
}));

test("G2/G3: what WhatsApp refuses is said for each person; it is success only when it took everyone", () => withChat(async (home) => {
  const service = await home.start(), { id: conversationId } = await trip(home, service);
  const add = (...phones) => service.addGroupMembers({ conversationId, phones });
  home.wa.onMembers = (_m, { participants }) => participants.map((jid) => ({ jid, status: "200" }));
  assert.deepEqual((await add("+1 555 000 1111", "+15550001111")).results, [{ phone: "+1 555 000 1111", success: true }]);
  assert.deepEqual(asked(home).at(-1), ["groupParticipantsUpdate", { jid: GROUP, participants: [ANN], action: "add" }]);
  home.wa.onMembers = (_m, { participants }) => participants.map((jid) => ({ jid, status: jid === BEN ? "403" : "200" })).reverse();
  const partly = await add("+15550001111", "+15550002222");
  assert.deepEqual([partly.success, partly.results.map((r) => [r.phone, r.success])], [false, [["+15550001111", true], ["+15550002222", false]]]);
  assert.match(partly.error, /allows only their contacts/u); assert.deepEqual(partly.values, { name: "+15550002222" });
  for (const [status, words] of [["408", /short time ago/u], ["409", /already/u], ["419", /full/u], ["500", /did not add/u]]) {
    home.wa.onMembers = () => [{ jid: ANN, status }];
    assert.match((await add("+15550001111")).error, words);
  }
  home.wa.onMembers = () => ({ success: true });
  assert.equal((await add("+15550001111")).success, false, "an answer that names nobody is no success");
  home.wa.onMembers = () => { throw new Error("forbidden"); };
  assert.match((await add("+15550001111")).error, /only an admin/u);
  const people = { members: [{ id: ANN, phone: "+15550001111", name: "Ann", admin: false, isSelf: false }, { id: BEN, phone: "+15550002222", name: "Ben", admin: false, isSelf: false }, { id: "7@lid", phone: null, name: null, admin: false, isSelf: false }] };
  const members = (change) => (method, p) => (method === "groupMembers" ? people : change(method, p));
  home.wa.onMembers = members(() => { throw new Error("forbidden"); });
  assert.match((await service.removeGroupMember({ conversationId, memberId: ANN, name: "+15550001111" })).error, /only an admin/u);
  assert.equal((await service.leaveGroup({ conversationId })).code, "NOT_IN_GROUP");
  assert.equal((await add("12")).code, "BAD_NUMBER");
  home.wa.onNumber = () => ({ exists: false });
  assert.equal((await add("+15550001111")).code, "NOT_ON_WHATSAPP");
  home.wa.onMembers = members((_m, p) => [{ jid: p.participants[0], status: "200" }]);
  const changes = () => asked(home).filter(([m]) => m === "groupParticipantsUpdate").length, before = changes();
  for (const [memberId, name, code] of [[BEN, "Ann", "OTHER_NAME"], [BEN, "+15550001111", "OTHER_NAME"], ["7@lid", "Ann", "OTHER_NAME"], ["8@lid", "Ann", "NOT_A_MEMBER"], [BEN, undefined, "OTHER_NAME"]]) assert.equal((await service.removeGroupMember({ conversationId, memberId, name })).code, code);
  assert.equal(changes(), before, "nobody is removed under another person's name");
  for (const [memberId, name] of [[BEN, "+1 555 000 2222"], ["7@lid", "7@lid"]]) assert.equal((await service.removeGroupMember({ conversationId, memberId, name })).success, true);
  assert.equal((await service.removeGroupMember({ conversationId, memberId: BEN, name: "Ben" })).code, "OTHER_NAME", "a name the member gave themselves is not enough");
  assert.equal((await service.removeGroupMember({ conversationId, memberId: BEN, name: "+15550002222" })).success, true);
  assert.deepEqual(asked(home).at(-1)[1], { jid: GROUP, participants: [BEN], action: "remove" });
}));

test("G3: a name removes someone only when it is from Contacts and no other member has it", () => withChat(async (home) => {
  const service = await home.start(), { id: conversationId } = await trip(home, service);
  service.appServer.getService = ((get) => async (name) => name === "UnifiedContactsService"
    ? { listContacts: async () => ({ contacts: [{ displayName: "Ann", phones: [{ value: "+15550001111" }] }] }) } : get(name))(service.appServer.getService);
  let other = "Ann";
  home.wa.onMembers = (method, p) => method !== "groupMembers" ? [{ jid: p.participants[0], status: "200" }] : { members: [
    { id: ANN, phone: "+15550001111", name: "x", admin: false, isSelf: false }, { id: BEN, phone: "+15550002222", name: other, admin: false, isSelf: false }] };
  const remove = async (memberId, name) => { const r = await service.removeGroupMember({ conversationId, memberId, name }); return r.code || r.success; };
  assert.deepEqual([await remove(ANN, "Ann"), await remove(BEN, "Ann")], ["OTHER_NAME", "OTHER_NAME"], "two members called Ann");
  assert.equal(asked(home).filter(([m]) => m === "groupParticipantsUpdate").length, 0);
  assert.equal(await remove(BEN, "+15550002222"), true);
  other = "+1 555 000 1111";
  assert.equal(await remove(BEN, "+15550001111"), "OTHER_NAME", "a name that looks like another member's number");
  assert.equal(await remove(ANN, "ann"), true);
}));

test("G2: an answer belongs to the person it names, in whatever order and under whatever address", () => withChat(async (home) => {
  const service = await home.start(), { id: conversationId } = await trip(home, service), ann = await home.chat(service);
  const add = async (...phones) => (await service.addGroupMembers({ conversationId, phones })).results.map((r) => [r.phone, r.success, r.code]);
  home.wa.onMembers = () => [{ jid: BEN, status: "200" }, { jid: "7@lid", also: [ANN], status: "403" }];
  assert.deepEqual(await add("+15550001111", "+15550002222"), [["+15550001111", false, "403"], ["+15550002222", true, undefined]]);
  home.wa.onMembers = () => [{ jid: BEN, status: "200" }, { jid: "7@lid", also: [], status: "403" }];
  assert.deepEqual(await add("+15550001111", "+15550002222"), [["+15550001111", false, "UNKNOWN"], ["+15550002222", true, undefined]]);
  home.wa.onMembers = () => [{ jid: "7@lid", also: [], status: "403" }];
  assert.deepEqual(await add("+15550001111"), [["+15550001111", false, "403"]]);
  let now = 0, most = 0;
  home.wa.onNumber = async (phone) => { most = Math.max(most, ++now); await new Promise((r) => { setTimeout(r, 5); }); now -= 1; return { jid: `${phone.replace(/\D/gu, "")}@s.whatsapp.net`, exists: true }; };
  await add("+15550001111", "+15550002222", "+15550003333");
  assert.equal(most, 3, "the numbers are checked at the same time");
  const checks = home.wa.asked.length;
  assert.equal((await service.addGroupMembers({ conversationId: ann.id, phones: ["+15550001111"] })).code, "NO_GROUP");
  assert.equal(home.wa.asked.length, checks, "WhatsApp is asked nothing about a chat that is no group");
}));

test("G1/G4: without a connection or an answer it says so, and no bridge is started", () => withChat(async (home) => {
  const service = await home.start(), { id: conversationId } = await trip(home, service), ann = await home.chat(service);
  service.groupDeadlineMs = 20;
  const all = (id) => Promise.all([service.getGroupMembers({ conversationId: id }), service.addGroupMembers({ conversationId: id, phones: ["+15550001111"] }), service.removeGroupMember({ conversationId: id, memberId: ANN, name: "Ann" }), service.leaveGroup({ conversationId: id })]);
  const codes = async (id) => (await all(id)).map((r) => { assert.equal(r.success, false); assert.ok(r.error); return r.code; });
  home.wa.onMembers = () => new Promise(() => {});
  assert.deepEqual(new Set(await codes(conversationId)), new Set(["UNKNOWN"]));
  home.wa.onMembers = () => { throw new Error(NOT_CONNECTED); };
  assert.deepEqual(new Set(await codes(conversationId)), new Set(["OFFLINE"]));
  home.wa.manager._bridges.clear();
  assert.deepEqual(new Set(await codes(conversationId)), new Set(["OFFLINE"]));
  assert.deepEqual(new Set(await codes(ann.id)), new Set(["NO_GROUP"]));
  assert.deepEqual(new Set(await codes("nowhere")), new Set(["NO_GROUP"]));
  assert.equal(home.wa.starts, 0);
}));
