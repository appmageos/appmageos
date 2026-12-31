// Contacts, the everyday jobs as a person does them: add, change, find, star, delete, merge, a .vcf file, and
// an online account that is kept the same on both sides. Each job is also done the Assistant's way, has a
// failure case and is checked at the contacts service, in the account or on the disk, not in the window.
// Every contact carries the word of this run and only those are changed. The account is a server of our own
// in a container on this machine (dav-server.mjs); other accounts are never synchronized.
// Run: just test-apps-live --instance <n> --app org.appmage.Contacts
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { leftOver, startDavServer } from "./dav-server.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Contacts", name: "Contacts" });
const word = `Live${Date.now().toString(36)}`;
const named = (first) => `${first} ${word}`;
const EDITOR = "#contact-editor-form";
const card = (id) => `.contact-item-card[data-contact-id=${JSON.stringify(id)}]`;

const all = async () => (await app.rpc("ContactsRpc.listContacts", { search: word, limit: 200 })).contacts;
const total = async () => (await app.rpc("ContactsRpc.listContacts", { countOnly: true })).total;
/** The one contact of that name in the service, or null; two of them are a fault of their own. */
const stored = async (name) => {
  const found = (await all()).filter((item) => item.displayName === name);
  assert.ok(found.length < 2, `${name} is there ${found.length} times`);
  return found[0] ? app.rpc("ContactsRpc.getContact", { contactId: found[0].id }) : null;
};
const values = (list) => (list || []).map((item) => item.value ?? item.address);
const digits = (text) => String(text).replace(/\D/gu, "");
const eventually = (probe, what, ms) => app.until(probe, what, ms);

app.cleanup(async () => {
  const left = (await all()).map((item) => item.id);
  if (left.length) await app.rpc("ContactsRpc.batchDeleteContacts", { contactIds: left });
  assert.equal((await all()).length, 0, "contacts of this run are left");
});

/** Types in the search field of the title bar, opened with Ctrl+F. */
const search = (text, shows) => app.person([
  { action: "key", selector: "body", key: "f", ctrl: true },
  { action: "type", selector: ".oas-tb-search-input", value: text },
  ...(shows ? [{ action: "wait", selector: card(shows), state: "visible" }] : [{ action: "sleep", ms: 1000 }]),
]);
/** Finds a contact by its name and opens it. */
const open = async (contact) => {
  await search(contact.displayName, contact.id);
  await app.person([
    { action: "click", selector: card(contact.id) },
    { action: "eval", code: `const end = Date.now() + 10000; while (Date.now() < end) { if (document.querySelector("#btn-detail-edit") && [...document.querySelectorAll("h2")].some((item) => item.textContent.trim() === ${JSON.stringify(contact.displayName)})) return true; await new Promise((done) => setTimeout(done, 50)); } throw new Error("The contact did not open");` },
  ]);
};
const type = (selector, value) => ({ action: "type", selector, value });
const click = (selector) => ({ action: "click", selector });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state });
const newContact = (steps) => app.person([{ action: "key", selector: "body", key: "n", ctrl: true }, wait(EDITOR), ...steps, click("#btn-submit-contact")]);
const change = async (contact, steps) => { await open(contact); await app.person([click("#btn-detail-edit"), wait(EDITOR), ...steps, click("#btn-submit-contact")]); };
const saved = () => app.person([{ ...wait(EDITOR, "absent"), timeout: 20_000 }]);
const remove = async (contact, answer) => { await open(contact); await app.person([click("#btn-detail-delete"), wait("#btn-action-confirm"), click(answer), wait("#btn-action-confirm", "absent")]); };
const create = async (name, more = {}) => { const { contactId } = await app.assistant("contacts.contact.create", { displayName: name, sourceId: "source_local", ...more }); return app.rpc("ContactsRpc.getContact", { contactId }); };

const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-contacts-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const file = async (name, text) => { const at = path.join(folder, name); await writeFile(at, text); await chown(at, owner.uid, owner.gid); return at; };
const vcard = (name, uid, ...more) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name.split(" ").reverse().join(";")};;;`, ...more, "END:VCARD"];

try {
  // --- Add -------------------------------------------------------------------------------------------------------------
  await app.test("New contact with a number and an address", { job: "create-contact", way: "person" }, async () => {
    await app.openFromLauncher();
    await newContact([type("#input-given-name", "Anna"), type("#input-family-name", word), type(".phone-val-input", "+1 202 555 0101"), type(".email-val-input", `anna.${word}@example.test`), { action: "select", selector: "#select-target-source", value: "source_local" }]);
    await saved();
    const anna = await eventually(() => stored(named("Anna")), "The contact is not in the service");
    assert.deepEqual(values(anna.phones).map(digits), ["12025550101"]);
    assert.deepEqual(values(anna.emails).map((item) => item.toLowerCase()), [`anna.${word}@example.test`.toLowerCase()]);
  });
  await app.test("New contact by the Assistant is the same", { job: "create-contact", way: "assistant" }, async () => {
    await create(named("Bert"), { phones: [{ value: "+1 202 555 0102" }], emails: [{ value: `bert.${word}@example.test` }] });
    const [anna, bert] = [await stored(named("Anna")), await stored(named("Bert"))];
    assert.deepEqual(values(bert.phones).map(digits), ["12025550102"]);
    assert.deepEqual((bert.sources || []).map((item) => item.sourceId), (anna.sources || []).map((item) => item.sourceId), "both are saved in the same place");
  });
  await app.test("A birthday that doesn't exist is refused and what was typed stays", { job: "create-contact", way: "failure" }, async () => {
    await newContact([type("#input-given-name", "Nobody"), type("#input-family-name", word), type("#input-birthday-day", "31"), { action: "select", selector: "#input-birthday-month", value: "2" }]);
    const [, name] = await app.person([wait("#contact-save-error"), { action: "eval", code: 'return document.querySelector("#input-display-name").value;' }]);
    assert.equal(name, named("Nobody"));
    await app.person([click("#btn-cancel-editor"), wait(EDITOR, "absent")]);
    assert.equal(await stored(named("Nobody")), null, "nothing was saved");
  });

  // --- Change ----------------------------------------------------------------------------------------------------------
  await app.test("Change the number and add an address", { job: "update-contact", way: "person" }, async () => {
    const before = await stored(named("Anna"));
    await change(before, [type(".phone-val-input", "+1 202 555 0199"), click("#btn-add-address-row"), type(".address-val-input", "Ringstrasse 1, Berlin")]);
    await saved();
    const anna = await eventually(async () => { const now = await stored(named("Anna")); return digits(values(now.phones)[0]) === "12025550199" && now; }, "The new number is not in the service");
    assert.equal(anna.id, before.id, "it is still the same contact");
    assert.deepEqual(values(anna.addresses), ["Ringstrasse 1, Berlin"]);
    assert.equal(values(anna.emails).length, 1, "the email address is still there");
  });
  await app.test("Change by the Assistant gives the same", { job: "update-contact", way: "assistant" }, async () => {
    const bert = await stored(named("Bert"));
    await app.assistant("contacts.contact.update", { contactId: bert.id, phones: [{ value: "+1 202 555 0198" }], addresses: [{ value: "Ringstrasse 2, Berlin" }] });
    const now = await stored(named("Bert"));
    assert.deepEqual(values(now.phones).map(digits), ["12025550198"]);
    assert.deepEqual(values(now.addresses), ["Ringstrasse 2, Berlin"]);
    assert.equal(values(now.emails).length, 1);
  });
  await app.test("A number of two digits is refused and the contact stays as it was", { job: "update-contact", way: "failure" }, async () => {
    const before = await stored(named("Anna"));
    await change(before, [type(".phone-val-input", "12")]);
    await app.person([wait("#contact-save-error"), wait(EDITOR), click("#btn-cancel-editor"), wait(EDITOR, "absent")]);
    assert.deepEqual(values((await stored(named("Anna"))).phones), values(before.phones));
  });

  // --- Find ------------------------------------------------------------------------------------------------------------
  const shown = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".contact-item-card")].map((item) => item.dataset.contactId).sort();' }]))[0];
  const listed = async (text) => (await app.rpc("ContactsRpc.listContacts", { search: text, limit: 60 })).contacts.map((item) => item.id).sort();
  await app.test("Find somebody by name, and by number", { job: "find-contact", way: "person" }, async () => {
    const anna = await stored(named("Anna"));
    await search(named("Anna"), anna.id);
    assert.deepEqual(await shown(), [anna.id], "only the one that was meant is shown");
    await search("5550199", anna.id);
    assert.ok((await shown()).includes(anna.id));
    assert.deepEqual(await shown(), await listed("5550199"));
  });
  await app.test("The Assistant's search finds the same", { job: "find-contact", way: "assistant" }, async () => {
    const answer = await app.assistant("contacts.search.set", { query: word });
    assert.equal(answer.total, 2);
    assert.deepEqual(await listed(word), (await all()).map((item) => item.id).sort());
    assert.deepEqual(await shown(), await listed(word));
  });
  await app.test("A name nobody has shows nobody, and an empty search everybody", { job: "find-contact", way: "failure" }, async () => {
    await search(`${word}nobody`);
    assert.deepEqual(await shown(), []);
    await search("");
    assert.equal((await shown()).length, Math.min(60, await total()), "the list is whole again");
  });

  // --- Star ------------------------------------------------------------------------------------------------------------
  const starred = async (name) => Boolean((await stored(name)).starred);
  await app.test("The star makes a favorite", { job: "favorite-contact", way: "person" }, async () => {
    const anna = await stored(named("Anna"));
    await open(anna);
    await app.person([click("#btn-detail-star")]);
    await eventually(() => starred(named("Anna")), "Anna is no favorite in the service");
    await app.person([click('[data-nav="starred"]'), wait(card(anna.id)), click('[data-nav="all"]')]);
  });
  await app.test("The Assistant stars somebody too", { job: "favorite-contact", way: "assistant" }, async () => {
    await app.assistant("contacts.favorite.set", { contactId: (await stored(named("Bert"))).id, starred: true });
    assert.equal(await starred(named("Bert")), true);
  });
  await app.test("Somebody who isn't there can't be a favorite", { job: "favorite-contact", way: "failure" }, async () => {
    await assert.rejects(app.assistant("contacts.favorite.set", { contactId: `contact_${word}`, starred: true }));
    assert.deepEqual((await all()).filter((item) => item.starred).map((item) => item.displayName).sort(), [named("Anna"), named("Bert")]);
  });

  // --- Delete ----------------------------------------------------------------------------------------------------------
  await app.test("Delete asks, and Cancel keeps the contact", { job: "delete-contact", way: "failure" }, async () => {
    const clara = await create(named("Clara"));
    await remove(clara, "#btn-cancel-confirm");
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.equal((await stored(named("Clara")))?.id, clara.id);
  });
  await app.test("Delete takes the contact away", { job: "delete-contact", way: "person" }, async () => {
    const before = await total();
    await remove(await stored(named("Clara")), "#btn-action-confirm");
    await eventually(async () => !(await stored(named("Clara"))), "The contact is still in the service");
    assert.equal(await total(), before - 1, "nobody else went");
  });
  await app.test("Delete by the Assistant gives the same", { job: "delete-contact", way: "assistant" }, async () => {
    const before = await total(), doris = await create(named("Doris"));
    await app.assistant("contacts.contact.delete", { contactIds: [doris.id] });
    assert.equal(await stored(named("Doris")), null);
    assert.equal(await total(), before);
  });

  // --- Merge -----------------------------------------------------------------------------------------------------------
  const select = async (contacts) => {
    await search(word, contacts[0].id);
    await app.person([click("#btn-toggle-multiselect"), ...contacts.map((item) => ({ action: "check", selector: `.contact-item-checkbox[data-id=${JSON.stringify(item.id)}]` })), wait("#btn-batch-merge", "enabled"), click("#btn-batch-merge"), wait("#btn-confirm-merge")]);
  };
  const bothNumbers = async (name) => values((await stored(name)).phones).map(digits).sort();
  await app.test("Merge, then Cancel, keeps both", { job: "merge-contacts", way: "failure" }, async () => {
    const pair = [await create(named("Emil"), { phones: [{ value: "+1 202 555 0110" }] }), await create(named("Emilio"), { phones: [{ value: "+1 202 555 0111" }] })];
    await select(pair);
    await app.person([click("#btn-cancel-merge"), wait("#btn-confirm-merge", "absent"), click("#btn-toggle-multiselect")]);
    assert.deepEqual([await bothNumbers(named("Emil")), await bothNumbers(named("Emilio"))], [["12025550110"], ["12025550111"]]);
  });
  await app.test("Merge two entries of one person", { job: "merge-contacts", way: "person" }, async () => {
    const pair = [await stored(named("Emil")), await stored(named("Emilio"))];
    await select(pair);
    await app.person([click(`input[name="primary-contact-target"][value=${JSON.stringify(pair[0].id)}]`), click("#btn-confirm-merge"), { ...wait("#btn-confirm-merge", "absent"), timeout: 20_000 }]);
    await eventually(async () => !(await stored(named("Emilio"))), "Both are still in the service");
    assert.deepEqual(await bothNumbers(named("Emil")), ["12025550110", "12025550111"], "both numbers are kept");
  });
  await app.test("Merge by the Assistant gives the same", { job: "merge-contacts", way: "assistant" }, async () => {
    const frida = await create(named("Frida"), { phones: [{ value: "+1 202 555 0120" }] }), other = await create(named("Friederike"), { phones: [{ value: "+1 202 555 0121" }] });
    await app.assistant("contacts.contact.merge", { targetContactId: frida.id, sourceContactIds: [other.id] });
    assert.equal(await stored(named("Friederike")), null);
    assert.deepEqual(await bothNumbers(named("Frida")), ["12025550120", "12025550121"]);
  });

  // --- A file ----------------------------------------------------------------------------------------------------------
  /** As a double-click in Files does. */
  const openFile = (filePath) => app.rpc("DesktopAppRegistryRpc.launchApp", { id: app.appId, filePath });
  await app.test("A .vcf file is looked into first and added with Import", { job: "import-contacts", way: "person" }, async () => {
    const cards = await file("people.vcf", [...vcard(named("Gerd"), `gerd-${word}`, "TEL;TYPE=CELL:+12025550130"), ...vcard(named("Hanna"), `hanna-${word}`, `EMAIL:hanna.${word}@example.test`), ""].join("\r\n"));
    await openFile(cards);
    await app.person([{ ...wait("[data-import]"), timeout: 20_000 }]);
    assert.equal(await stored(named("Gerd")), null, "nothing is added before Import is pressed");
    await app.person([{ action: "select", selector: "[data-place]", value: "source_local" }, click("[data-import]"), { ...wait("[data-import]", "absent"), timeout: 20_000 }]);
    assert.deepEqual(values((await eventually(() => stored(named("Gerd")), "The contact of the file is not in the service")).phones).map(digits), ["12025550130"]);
    assert.ok(await stored(named("Hanna")));
    await app.person([click("[data-close]")]);
  });
  await app.test("The Assistant imports a file, and the same file adds nobody twice", { job: "import-contacts", way: "assistant" }, async () => {
    const cards = await file("one.vcf", [...vcard(named("Ida"), `ida-${word}`, "TEL:+12025550140"), ""].join("\r\n"));
    assert.equal((await app.assistant("contacts.file.import", { file: cards, sourceId: "source_local" })).added, 1);
    assert.deepEqual(values((await stored(named("Ida"))).phones).map(digits), ["12025550140"]);
    const before = await total();
    assert.equal((await app.assistant("contacts.file.import", { file: cards, sourceId: "source_local" })).added, 0);
    assert.equal(await total(), before);
    await app.person([click("[data-close]")]);
  });
  await app.test("A file that holds no contacts adds nothing", { job: "import-contacts", way: "failure" }, async () => {
    const before = await total(), broken = await file("broken.vcf", "This is no address book.\n");
    await openFile(broken);
    await app.person([{ ...wait("[data-close]"), timeout: 20_000 }, wait("[data-import]", "absent"), click("[data-close]")]);
    await assert.rejects(app.assistant("contacts.file.import", { file: path.join(folder, "gone.vcf"), sourceId: "source_local" }));
    assert.equal(await total(), before);
    await app.person([{ action: "eval", code: 'document.querySelector("[data-close]")?.click(); return true;' }]);
  });

  // --- An online account -------------------------------------------------------------------------------------------------
  const accountJobs = [["sync-contacts", "A contact goes to the account and comes from it"], ["decide-contact-change", "Deleted in the account, changed here"], ["decide-account", "Many people gone from the account at once"]];
  // Only the script's own accounts: what never reached the test server is lost with them, and says so. An older system has no such question.
  const removeAccount = async (accountId) => {
    const { unsent } = await app.rpc("AccountRpc.accountRemoval", { accountId }).catch(() => ({ unsent: { count: 0, unknown: [] } }));
    return app.rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
  };
  for (const { id } of (await app.rpc("AccountRpc.listAccounts")).filter(leftOver)) await removeAccount(id);
  const others = (await app.rpc("AccountRpc.listAccounts")).filter((item) => item.services?.contacts?.enabled);
  let dav = null, account = null, noAccount = others.length ? "Other online accounts are connected here, and Sync would reach them too" : null;
  if (!noAccount && app.target) {
    try {
      dav = await startDavServer({ users: ["anna"] });
      app.cleanup(() => dav.close());
      const { cards } = dav.users.anna;
      // Three people who stay: with nobody left in the account Contacts would ask about the whole account instead.
      for (const first of ["Kai", "Lena", "Max"]) await cards.put(`${first}-${word}`, vcard(named(first), `${first}-${word}`));
      account = await app.rpc("AccountRpc.addAccount", dav.users.anna.account);
      app.cleanup(() => removeAccount(account.id));
    } catch (error) { noAccount = `The test server or its account could not be made: ${error.message}`.slice(0, 600); }
  }
  if (noAccount || !account) {
    for (const [job, what] of accountJobs) for (const way of ["person", "assistant", "failure", "reopen"]) app.notRun(`${what} (${way})`, { job, way }, noAccount || "Contacts is not open");
  } else {
    const { cards } = dav.users.anna, sourceId = `source_${account.id}`;
    const sync = () => app.person([{ action: "key", selector: "body", key: "F5" }]);
    const inAccount = (name, what = `${name} is not in the account`) => eventually(() => cards.find(`FN:${name}`), what, 60_000);

    await app.test("Sync shows the account's people, and a new contact reaches the account", { job: "sync-contacts", way: "person" }, async () => {
      await sync();
      for (const first of ["Kai", "Lena", "Max"]) await eventually(() => stored(named(first)), `${first} did not come from the account`, 60_000);
      await eventually(async () => (await app.person([{ action: "count", selector: `[data-source-id=${JSON.stringify(sourceId)}]` }]))[0], "The window does not show the account");
      await newContact([type("#input-given-name", "Nora"), type("#input-family-name", word), type(".phone-val-input", "+1 202 555 0150"), { action: "select", selector: "#select-target-source", value: sourceId }]);
      await saved();
      assert.match(digits((await inAccount(named("Nora"))).text), /12025550150/u);
      const kai = await cards.find(`FN:${named("Kai")}`);
      await cards.edit(kai.href, "END:VCARD", "TEL;TYPE=WORK:+12025550151\r\nEND:VCARD");
      await sync();
      await eventually(async () => values((await stored(named("Kai"))).phones).map(digits).includes("12025550151"), "The number that was added in the account did not arrive", 60_000);
    });
    await app.test("The Assistant's change reaches the account, and what it doesn't know stays there", { job: "sync-contacts", way: "assistant" }, async () => {
      const lena = await cards.find(`FN:${named("Lena")}`);
      await cards.edit(lena.href, "END:VCARD", "X-SHOE-SIZE:39\r\nEND:VCARD");
      await app.assistant("contacts.sync.now");
      await app.assistant("contacts.contact.update", { contactId: (await stored(named("Lena"))).id, phones: [{ value: "+1 202 555 0152" }] });
      const text = await eventually(async () => { const now = (await cards.read(lena.href)).text; return digits(now).includes("12025550152") && now; }, "The number is not in the account", 60_000);
      assert.match(text, /X-SHOE-SIZE:39/u);
      await app.assistant("contacts.contact.create", { displayName: named("Otto"), sourceId });
      await inAccount(named("Otto"));
    });
    await app.test("Without the server a new contact waits here and is sent once when it is back", { job: "sync-contacts", way: "failure" }, async () => {
      await dav.stop();
      try {
        await newContact([type("#input-given-name", "Paula"), type("#input-family-name", word), { action: "select", selector: "#select-target-source", value: sourceId }]);
        await saved();
        const paula = await eventually(() => stored(named("Paula")), "The contact is not kept here");
        assert.equal(paula.change?.status, "waiting", "Contacts says that the account doesn't have it yet");
        await assert.rejects(app.assistant("contacts.sync.now"), "Sync must not claim success without the server");
        assert.ok(await stored(named("Kai")), "the other people are still here");
      } finally { await dav.start(); }
      await sync();
      await inAccount(named("Paula"));
      await eventually(async () => !(await stored(named("Paula"))).change, "Contacts still says that it waits", 60_000);
      await sync();
      await inAccount(named("Paula")); // an error when it is there twice
    });

    // Asked for by a person or the Assistant, a sync is done now, also right after another one, and says so when it can't be.
    const SOON = 15_000;
    const comes = async (first, ask) => {
      await app.person([{ action: "sleep", ms: 1000 }]); // the sync before this one has ended
      await cards.put(`${first}-${word}`, vcard(named(first), `${first}-${word}`));
      const answer = await ask();
      await eventually(() => stored(named(first)), `Sync was asked for, and ${first} did not come`, SOON);
      return answer;
    };
    await app.test("Sync right after a sync brings what is new", { job: "sync-contacts", way: "person" }, async () => {
      await comes("Rita", sync);
      await comes("Rosa", sync);
    });
    await app.test("The Assistant's sync is done too, not skipped", { job: "sync-contacts", way: "assistant" }, async () => {
      const { syncResults } = await comes("Sven", () => app.assistant("contacts.sync.now"));
      assert.deepEqual(syncResults.filter((item) => item.sourceId === sourceId).map(({ success, throttled }) => [success, throttled]), [[true, false]]);
    });
    await app.test("Sync says when the server can't be reached, and sends at once what waited", { job: "sync-contacts", way: "failure" }, async () => {
      await dav.stop();
      try {
        await sync();
        await app.person([{ ...wait(".contacts-notice"), timeout: SOON }]);
        await assert.rejects(app.assistant("contacts.sync.now"), "Sync must not claim success without the server");
        await app.assistant("contacts.contact.create", { displayName: named("Tina"), sourceId });
        // By itself the next try is half a minute after the first one failed.
        await eventually(async () => (await stored(named("Tina"))).change?.code === "OFFLINE", "Contacts does not say that the account can't be reached");
      } finally { await dav.start(); }
      await sync();
      await eventually(() => cards.find(`FN:${named("Tina")}`), "Sync was asked for, and Tina was not sent", 10_000);
    });

    /** Deleted in the account by somebody else, changed here before the two could meet. */
    const bothWays = async (first, phone) => {
      const contact = await stored(named(first));
      await cards.remove((await cards.find(`FN:${named(first)}`)).href);
      await change(contact, [type(".phone-val-input", phone)]);
      await saved();
      await sync();
      return eventually(async () => { const now = await stored(named(first)); return now?.change?.choices?.includes("restore") && now; }, `Contacts does not ask about ${first}`, 60_000);
    };
    await app.test("Deleted there and changed here: nothing happens before the answer", { job: "decide-contact-change", way: "failure" }, async () => {
      const nora = await bothWays("Nora", "+1 202 555 0160");
      await sync();
      await app.person([{ action: "sleep", ms: 3000 }]);
      assert.equal(await cards.find(`FN:${named("Nora")}`), null, "it was not put back without an answer");
      assert.deepEqual(values((await stored(named("Nora"))).phones).map(digits), ["12025550160"], "what was changed here is kept");
      await assert.rejects(app.assistant("contacts.change.decide", { contactId: nora.id, choice: "retry" }), "only the choices that were offered are taken");
    });
    await app.test("Put it back into the account", { job: "decide-contact-change", way: "person" }, async () => {
      await open(await stored(named("Nora")));
      await app.person([click('.btn-change-choice[data-choice="restore"]')]);
      assert.match(digits((await inAccount(named("Nora"))).text), /12025550160/u);
      await eventually(async () => !(await stored(named("Nora"))).change, "Contacts still asks", 60_000);
    });
    await app.test("The Assistant answers the other way: delete it here too", { job: "decide-contact-change", way: "assistant" }, async () => {
      const otto = await bothWays("Otto", "+1 202 555 0161");
      await app.assistant("contacts.change.decide", { contactId: otto.id, choice: "delete" });
      await eventually(async () => !(await stored(named("Otto"))), "The contact is still here");
      assert.equal(await cards.find(`FN:${named("Otto")}`), null);
    });
    const MANY = 14, question = `.contacts-question [data-source=${JSON.stringify(sourceId)}]`;
    const here = async (first) => (await all()).filter((item) => item.displayName.startsWith(`${first}-`)).length;
    /** Many people come from the account and are then gone there at once, as after a mistake on another computer. */
    const manyGone = async (first) => {
      const hrefs = [];
      for (let index = 1; index <= MANY; index += 1) hrefs.push(await cards.put(`${first}-${index}-${word}`, vcard(`${first}-${index} ${word}`, `${first}-${index}-${word}`)));
      await sync();
      await eventually(async () => (await here(first)) === MANY, `The ${MANY} people did not come from the account`, 60_000);
      for (const href of hrefs) await cards.remove(href);
      await sync();
      await app.person([{ ...wait(`${question}[data-choice="keep-here"]`), timeout: 60_000 }]);
    };
    await app.test("Many gone at once: nobody is deleted here before the answer", { job: "decide-account", way: "failure" }, async () => {
      await manyGone("Keep");
      await sync();
      await app.person([{ action: "sleep", ms: 3000 }, wait(`${question}[data-choice="keep-here"]`)]);
      assert.equal(await here("Keep"), MANY);
      await assert.rejects(app.assistant("contacts.source.decide", { sourceId, choice: "delete-there" }), "only the choices that were offered are taken");
      assert.equal(await here("Keep"), MANY);
    });
    await app.test("Keep them on this computer", { job: "decide-account", way: "person" }, async () => {
      await app.person([click(`${question}[data-choice="keep-here"]`), { ...wait(question, "absent"), timeout: 20_000 }]);
      await sync();
      await app.person([{ action: "sleep", ms: 3000 }]);
      assert.equal(await here("Keep"), MANY, "all are still here after another sync");
      assert.equal((await cards.all()).filter((item) => item.text.includes("FN:Keep-")).length, 0, "they are not put back into the account");
    });
    await app.test("The Assistant answers the other way: delete them here too", { job: "decide-account", way: "assistant" }, async () => {
      await manyGone("Drop");
      await app.assistant("contacts.source.decide", { sourceId, choice: "delete-here" });
      assert.deepEqual([await here("Drop"), await here("Keep")], [0, MANY]);
      assert.ok(await stored(named("Kai")), "who is in the account stays");
    });
    await app.test("After closing and opening again both sides are still the same", { job: accountJobs.map(([job]) => job), way: "reopen" }, async () => {
      await app.close();
      await app.openFromLauncher();
      await sync();
      const theirs = (await cards.all()).map((item) => /^FN:(.*)$/mu.exec(item.text)[1].trim()).sort();
      assert.deepEqual(theirs, ["Kai", "Lena", "Max", "Nora", "Paula", "Rita", "Rosa", "Sven", "Tina"].map(named).sort());
      for (const name of theirs) { const contact = await stored(name); assert.ok(contact, `${name} is not here`); assert.ok(!contact.change, `${name} still waits`); }
      assert.equal(await stored(named("Otto")), null, "the deleted one did not come back");
      assert.deepEqual([await here("Drop"), await here("Keep")], [0, MANY]);
      await app.person([wait(question, "absent")]);
      await comes("Uwe", sync);
      await open(await stored(named("Nora")));
    });
  }

  await app.test("After closing and opening again everything is still so", { job: ["create-contact", "update-contact", "find-contact", "favorite-contact", "delete-contact", "merge-contacts", "import-contacts"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    const anna = await stored(named("Anna"));
    await open(anna);
    assert.deepEqual(values(anna.phones).map(digits), ["12025550199"]);
    assert.deepEqual(values(anna.addresses), ["Ringstrasse 1, Berlin"]);
    await app.person([click('[data-nav="starred"]'), wait(card(anna.id)), click('[data-nav="all"]')]);
    assert.deepEqual(await bothNumbers(named("Emil")), ["12025550110", "12025550111"]);
    for (const gone of ["Nobody", "Clara", "Doris", "Emilio", "Friederike"]) assert.equal(await stored(named(gone)), null, `${gone} is back`);
    for (const there of ["Bert", "Gerd", "Hanna", "Ida"]) await search(named(there), (await stored(named(there))).id);
    await search("");
  });
} finally {
  await app.finish();
}
