// Phone asks for contacts by what is typed on its dial pad and in its search (Phone usage.md, "Finding a person").
import test from "node:test";
import assert from "node:assert/strict";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import { keypadDigits, typedDigits } from "../src/server/contacts/keypadSearch.js";

const contact = (id, displayName, value, organization = "") => ({ id, displayName, isNamed: true, starred: 0, sortKey: displayName, emails: [], notes: [],
  organizations: organization ? [{ name: organization }] : [], phones: value ? [{ value, valueNormalized: value.replace(/[^+\d]/gu, "") }] : [] });

function service() {
  const it = Object.create(UnifiedContactsService.prototype);
  const contacts = [contact("a", "Anna Berg", "+1 (202) 555-0147"), contact("z", "Zoë", "+12025550198", "2662 Works"), contact("n", "Anna Without")];
  it.storage = { contacts: new Map(contacts.map(c => [c.id, c])), listMembers: new Map(), lists: new Map() };
  it._enrichContactWithLists = c => c;
  return async options => (await it.listContacts({ hasPhone: true, ...options })).contacts.map(c => c.id);
}

test("a number is found however it is written", async () => {
  const find = service();
  for (const search of ["2025550147", "202 555 0147", "(202) 555-01 47", "+1202555", "555-0147"]) assert.ok((await find({ search })).includes("a"), search);
  assert.deepEqual(await find({ search: "2025550199" }), []);
});

test("a name is found by the letters on the keys, with keypad only, and then not by an employer", async () => {
  const find = service();
  assert.deepEqual(await find({ search: "2662", keypad: true }), ["a"]);
  assert.deepEqual(await find({ search: "963", keypad: true }), ["z"]);
  assert.deepEqual(await find({ search: "ann", keypad: true }), ["a"]);
  assert.deepEqual(await find({ search: "2662" }), ["z"], "without keypad: the employer's name");
});

test("keys and digits", () => {
  assert.equal(keypadDigits("Zoë B"), "963 2");
  assert.equal(typedDigits("+1 (202) 555"), "1202555");
  assert.equal(typedDigits("Anna 2"), "");
});
