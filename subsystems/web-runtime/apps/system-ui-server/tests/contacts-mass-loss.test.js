// Contacts usage.md, "Many contacts at once": a sync never empties an address book by mistake, here or in the account.
import MicrosoftProvider from "../src/server/accounts/providers/MicrosoftProvider.js";
import { fakeMicrosoft } from "./helpers/fake-microsoft.js";
import test from "node:test";
import assert from "node:assert/strict";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { FakePeople } from "./helpers/fakePeople.js";
import { openContacts as open } from "./helpers/contactsWithGoogle.js";

const person = (at) => ({ names: [{ displayName: `P${String(at).padStart(2, "0")}` }] });
const many = (people, count) => Array.from({ length: count }, (_, at) => people.add(person(at)).resourceName);
const offline = () => Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
const asked = async (service) => ((await service.listSources()).find((source) => source.id === "source_g")?.questions || []).map(({ kind, count }) => [kind, count]);

async function withMany(t, count = 30) {
  const people = new FakePeople(), ids = many(people, count), opened = await open(t, { people });
  await opened.sync();
  assert.equal((await opened.names()).length, count);
  return { ...opened, ids };
}

test("an answer that is empty or cut off deletes nothing, and asks nothing, while the account has the contacts", async (t) => {
  for (const cut of [0, 13]) {
    const { service, people, names, sync } = await withMany(t);
    people.others = [1, 2, 3].map((at) => ({ resourceName: `otherContacts/o${at}`, names: [{ displayName: `Once ${at}` }], metadata: {} }));
    await sync();
    people.cut = cut;
    people.minVersion = Infinity;   // the sync mark expired too: the whole list is read
    await sync();
    assert.deepEqual([(await names()).length, await asked(service)], [33, []], `cut at ${cut}`);
    people.cut = null; people.minVersion = 0;
    people.add({ names: [{ displayName: "New" }] });
    await sync();
    assert.equal((await names()).length, 34, "the next good answer is taken");
  }
});

test("when the account can't be asked about what is missing, nothing is deleted and it is compared again next time", async (t) => {
  const { people, ids, names, sync } = await withMany(t);
  people.remove(ids[0]);
  people.minVersion = Infinity;
  people.fail = (_method, path) => (path === "people:batchGet" ? offline() : null);
  await sync();
  assert.equal((await names()).length, 30);
  people.fail = null; people.minVersion = 0;
  await sync();
  assert.equal((await names()).length, 29, "that one is really gone");
});

test("many gone in the account: nothing is deleted, one notice, and both answers work also after a restart", async (t) => {
  for (const choice of ["keep-here", "delete-here"]) {
    const first = await withMany(t);
    for (const id of first.ids.slice(0, 12)) first.people.remove(id);
    await first.sync(); await first.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    first.people.remove(first.ids[12]);
    await first.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([(await first.names()).length, await asked(first.service)], [30, [["gone-there", 13]]]);
    assert.equal(first.notices.length, 1, "asked once");
    assert.match(first.notices[0].text, /12 of the contacts/u);
    await first.service.onServerStop();
    const again = await open(t, { people: first.people, baseDir: first.baseDir });
    assert.deepEqual(await asked(again.service), [["gone-there", 13]]);
    await again.service.decideSource("source_g", choice);
    assert.equal((await again.names()).length, choice === "keep-here" ? 30 : 17);
    again.people.minVersion = Infinity;
    await again.sync();
    assert.deepEqual([(await again.names()).length, await asked(again.service), again.people.live().length], [choice === "keep-here" ? 30 : 17, [], 17]);
  }
});

test("an account whose whole list is gone is asked about, however few; a few deleted ones out of many are not", async (t) => {
  const few = await withMany(t, 3);
  for (const id of few.ids) few.people.remove(id);
  few.people.minVersion = Infinity;
  await few.sync();
  assert.deepEqual([(await few.names()).length, await asked(few.service)], [3, [["gone-there", 3]]]);
  const more = await withMany(t, 30);
  for (const id of more.ids.slice(0, 10)) more.people.remove(id);
  await more.sync();
  assert.deepEqual([(await more.names()).length, await asked(more.service)], [20, []]);
});

test("another account behind the same sign-in: nothing is read, written or deleted, and it is said", async (t) => {
  const { service, people, names, sync, send, notices } = await withMany(t);
  const mine = people.people;
  people.people = new Map(); people.owner = "someone-else";
  people.add({ names: [{ displayName: "Stranger" }] });
  service.guard.rule.owners.clear();   // as after signing in anew
  await service.createContact({ displayName: "Grace" });
  await send();
  assert.equal((await service.syncSource("g", { force: true })).success, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await names()).length, 31);
  assert.deepEqual(people.live().map((item) => item.names[0].displayName), ["Stranger"]);
  assert.deepEqual([await asked(service), notices.length], [[["other-account", 1]], 1]);
  people.people = mine; people.owner = "ada";
  service.guard.rule.owners.clear();
  await sync(); await send();
  assert.deepEqual([await asked(service), Boolean(people.named("Grace"))], [[], true]);
});

test("an emptied list here does not empty the account: asked once, and each answer does what it says", async (t) => {
  for (const [choice, here, there] of [["restore", 30, 30], ["keep-there", 0, 30], ["delete-there", 0, 0]]) {
    const { service, people, all, names, sync, send, notices } = await withMany(t);
    const ids = (await all()).map((contact) => contact.id);
    await service.batchDeleteContacts(ids.slice(0, 20));
    await service.batchDeleteContacts(ids.slice(20));
    await send(); await sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([(await names()).length, people.live().length, await asked(service), notices.length], [0, 30, [["deleted-here", 30]], 1]);
    await service.decideSource("source_g", choice);
    await send(); await sync();
    assert.deepEqual([(await names()).length, people.live().length, await asked(service)], [here, there, []], choice);
    await assert.rejects(service.decideSource("source_g", choice), { code: "INVALID_COMMAND_INPUT" });
  }
});

test("deleting one by one is counted together; a few deletions go through", async (t) => {
  const { service, people, all, send } = await withMany(t);
  for (const { id } of (await all()).slice(0, 15)) { await service.deleteContact(id); await send(); }
  assert.deepEqual([people.live().length, await asked(service)], [20, [["deleted-here", 5]]]);
});

test("reading everything anew keeps what is here when the account doesn't answer", async (t) => {
  const { service, people, names } = await withMany(t);
  people.fail = () => offline();
  assert.equal((await service.resyncCachedSourcesFromStart("g")).success, false);
  assert.equal((await names()).length, 30);
  people.fail = null;
  assert.equal((await service.resyncCachedSourcesFromStart("g")).success, true);
  assert.equal((await names()).length, 30);
});

test("Microsoft: a missing contact is asked for, and an answer without a list is an error", async (t) => {
  const ms = await fakeMicrosoft(), microsoft = ms.connect(new MicrosoftProvider()), credentials = ms.credentials();
  t.after(() => ms.close());
  ms.route("POST", /^\$batch$/u, ({ json }) => ({ json: { responses: json.requests.map(({ id, url }) => ({ id, status: url.includes("gone") ? 404 : url.includes("busy") ? 429 : 200 })).reverse() } }));
  ms.route("GET", /^me\/contacts$/u, () => ({ json: {} }));
  assert.deepEqual(await microsoft.contactsGone(credentials, ["here", "gone=1", "busy"]), ["gone=1"]);
  assert.equal(await microsoft.contactsOwner(credentials), "u1");
  await assert.rejects(microsoft.fetchContacts(credentials));
});

test("an account that can't be found just now keeps its contacts", async (t) => {
  const { service, names } = await withMany(t, 3);
  service.appServer.getService = async () => ({ getAccount: () => null, listAccounts: () => [] });
  await service.listSources();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await names()).length, 3);
});
