// s07 on default (2026-12-11): "Email last month's invoices to my accountant Meera with the total in the message."
// try 1 read ten invoices one call at a time, ran out of its 12 spoken steps and said only "Sorry, I couldn't get that
// done"; try 2 heard "Mira", and contact search found no Meera
import test from "node:test";
import assert from "node:assert/strict";
import { wrapUpPlan, VOICE_MAX_ITERATIONS, VOICE_WRAP_UP_NOTE, SUBAGENT_WRAP_UP_NOTE } from "../src/server/ai/tools/AgentToolLoop.js";
import UnifiedContactsService, { soundsLikeName } from "../src/server/services/UnifiedContactsService.js";

test("a spoken turn is told to hand the rest to a background agent three steps before its limit", () => {
  const plan = wrapUpPlan({ voiceMode: true, maxIterations: VOICE_MAX_ITERATIONS });
  assert.equal(plan.at, VOICE_MAX_ITERATIONS - 3);
  assert.equal(plan.note, VOICE_WRAP_UP_NOTE);
  assert.match(plan.note, /agent spawn/u);
  assert.equal(wrapUpPlan({ child: true, maxIterations: 40 }).note, SUBAGENT_WRAP_UP_NOTE);
  assert.equal(wrapUpPlan({ maxIterations: 100 }), null);
});

function service(contacts) {
  const s = Object.create(UnifiedContactsService.prototype);
  s.storage = { contacts: new Map(contacts.map(c => [c.id, c])) };
  s._enrichContactWithLists = c => c;
  return s;
}

test("contact search finds a heard name and a role", async () => {
  const s = service([
    { id: "1", displayName: "Meera Iyer", sortName: "Iyer", organizations: [{ name: "Iyer & Co", title: "Accountant" }] },
    { id: "2", displayName: "Amirah Khan", sortName: "Khan", organizations: [] },
  ]);
  assert.equal((await s.searchContacts("Mira"))[0].id, "1", "the sound-alike name ranks above a word containing the query");
  assert.deepEqual((await s.searchContacts("accountant")).map(c => c.id), ["1"]);
  assert.deepEqual((await s.searchContacts("Meera")).map(c => c.id), ["1"]);
  assert.equal(soundsLikeName("amirah khan", "mira"), false);
});

// s07 on default (2026-12-11, try 2): search found Meera Vantoor, Accountant, for "Mira", and the Assistant still asked
// "Is she your accountant?": the result did not say it matched by sound, nor that the role matched
test("contact search says how each result matched, and a name with a role matches both", async () => {
  const s = service([
    { id: "1", displayName: "Meera Vantoor", sortName: "Vantoor", organizations: [{ name: "Vantoor & Rao Chartered Accountants", title: "Accountant" }] },
    { id: "2", displayName: "Amirah Khan", sortName: "Khan", organizations: [] },
    { id: "3", displayName: "Mira Sol", sortName: "Sol", organizations: [{ name: "Sol Studio", title: "Designer" }], starred: 1 },
  ]);
  const [heard] = await s.searchContacts("Mira accountant");
  assert.equal(heard.id, "1");
  assert.deepEqual(heard.matchedBy.map((m) => m.by).sort(), ["sound", "title"]);
  assert.equal(heard.matchedBy.find((m) => m.by === "title").value, "Accountant");
  const exact = (await s.searchContacts("Mira")).find((c) => c.id === "3");
  assert.deepEqual(exact.matchedBy, [{ by: "name", field: "displayName", value: "Mira Sol" }]);
  assert.deepEqual((await s.searchContacts("Mira")).find((c) => c.id === "1").matchedBy.map((m) => m.by), ["sound"]);
  // a starred contact is not a match for every query
  assert.deepEqual((await s.searchContacts("accountant")).map((c) => c.id), ["1"]);
});

// s07 on default (2026-12-11, e3c4dfb8): "Email ... to my accountant, Mira" went to "contacts message" with to "Mira";
// its resolver took the name inside "Amirah" (no email) and refused, though Meera Vantoor sounds the same and has one
test("contacts message finds a heard name and asks with the full name and address before sending, and offers a reachable contact when the closest name can't take it", async () => {
  const { peopleNamed } = await import("../src/server/ai/commands/packs/reach.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const amirah = { id: "c-amirah", displayName: "Amirah", phones: [{ value: "+10000000000" }] };
  const meera = { id: "c-meera", displayName: "Meera Vantoor", emails: [{ value: "meera@example.org" }], organizations: [{ name: "Vantoor & Rao", title: "Accountant" }] };
  assert.deepEqual(peopleNamed("Mira", [amirah, meera]).map((c) => c.id), ["c-meera"], "a name that sounds the same before a name with it inside");
  const registry = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });
  const readRpc = (contacts) => async (method, params) => {
    switch (method) {
      case "ContactsRpc.searchContacts": return contacts;
      case "ChatRpc.getSources": return [];
      case "MailRpc.getInboxes": return { accounts: [{ accountId: "m1", email: "owner@example.org" }] };
      case "ContactsRpc.getRoutes": return contacts.find((c) => c.id === params.contactId)?.emails?.length ? [{ channel: "email", address: "meera@example.org" }] : [];
      case "ChatRpc.getConversations": return [];
      default: throw new Error(method);
    }
  };
  const sent = await registry.resolve({ cmd: "contacts message", args: { to: "Mira", text: "November's invoices.", via: "email" } }, { readRpc: readRpc([amirah, meera]) });
  assert.equal(sent.ops, undefined, "a name that only sounds the same is never sent to unasked");
  assert.equal(sent.result?.code, "CONFIRM_PERSON", JSON.stringify(sent));
  assert.deepEqual(sent.result.closest, { contactId: "c-meera", name: "Meera Vantoor", address: "meera@example.org", by: "email" });
  assert.match(sent.result.next, /Meera Vantoor, meera@example\.org/u);
  const inside = await registry.resolve({ cmd: "contacts message", args: { to: "Ira", text: "hi", via: "chat" } }, { readRpc: async (m, p) => (m === "ContactsRpc.searchContacts" ? [amirah] : m === "ContactsRpc.getRoutes" ? [{ channel: "phone", address: "+1 202 555 0147" }] : m === "ChatRpc.getSources" ? [{ id: "wa_1", providerType: "whatsapp", connectionState: "connected" }] : readRpc([amirah])(m, p)) });
  assert.deepEqual([inside.result?.code, inside.result?.closest?.address], ["CONFIRM_PERSON", "+1 202 555 0147"], "nor a name inside another word");
  // After the yes, by id; and a name that is said in full is not asked about.
  for (const to of ["c-meera", "Meera", "meera", "meera vantoor", "meera@example.org"]) {
    const yes = await registry.resolve({ cmd: "contacts message", args: { to, text: "November's invoices.", via: "email" } }, { readRpc: async (m, p) => (m === "ContactsRpc.getContact" ? (p.contactId === "c-meera" ? meera : null) : readRpc([amirah, meera])(m, p)) });
    assert.equal(yes.ops?.[0]?.args.method, "MailRpc.sendMail", `${to}: ${JSON.stringify(yes)}`);
  }
  // the closest name (a first name, exactly) has no email: the one that sounds the same and has one is offered
  const mira = { id: "c-mira", displayName: "Mira Sol", phones: [{ value: "+10000000001" }] };
  const out = await registry.resolve({ cmd: "contacts message", args: { to: "Mira", text: "hi", via: "email" } }, { readRpc: readRpc([mira, meera]) });
  assert.equal(out.result?.code, "NO_ROUTE", JSON.stringify(out));
  assert.deepEqual(out.result.canReach.map((c) => [c.contactId, c.title]), [["c-meera", "Accountant"]]);
});
