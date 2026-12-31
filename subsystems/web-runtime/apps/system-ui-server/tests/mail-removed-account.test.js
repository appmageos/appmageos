// A person removes an account while Mail still has changes its server was never told (Mail usage.md M8, sync-never-deletes-by-mistake.md,
// "When an account is removed"): they are counted in the question, and never told afterwards, also not when the account comes back.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { accountsAdapter } from "../src/server/sync/PersonalSync.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import UserAccountService from "../src/server/services/UserAccountService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const ID = "acc_1";

/** The server answers the first change only after go(); `reached` says when that change is on its way. */
async function holding(s, work) {
  const { changes } = s.sync, tell = changes.settle; let go, reached;
  const first = new Promise((resolve) => { reached = resolve; }), held = new Promise((resolve) => { go = resolve; });
  changes.settle = async (...args) => { reached(); await held; return tell.apply(changes, args); };
  const check = s.syncAccount(ID).catch(() => {});
  await first;
  try { await work(go); } finally { go(); await check; }
}

/** The real mail and account services with one IMAP account that has a mail in its inbox. */
const withAccount = (run) => withMail(async (home) => {
  const imap = await fakeImap({ folders: { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash" } });
  try {
    home.useImap(imap);
    imap.put("INBOX", rawMail({ id: "a", subject: "Kept" })); imap.put("INBOX", rawMail({ id: "b", subject: "Kept too" }));
    const s = await home.start(), list = path.join(home.dir, "online_accounts.json"), secrets = new Map();
    const account = { id: ID, providerId: "imap-test", label: "Me", username: "me@example.test", scope: "user", ownerId: "me", authMode: "credentials", services: { mail: { enabled: true } } };
    await writeFile(list, JSON.stringify({ accounts: [account], removed: [] }));
    const keyring = { keyringDir: home.dir, saveSecret: async ({ item }) => { secrets.set(item.id, item.secret); return { success: true }; }, deleteSecret: async ({ itemId }) => { secrets.delete(itemId); return { success: true }; } };
    const users = new UserAccountService({ io: { emit() {}, on() {} }, broadcast() {}, getService: async (name) => ({ UnifiedMailService: s, KeyringService: keyring })[name] ?? null });
    Object.assign(users, { log: quiet, accountsPath: list, _getAuthenticatedUser: () => ({ username: "me", uid: process.getuid() }), _getCurrentOwnerId: () => "me", _getCurrentOwnerUid: () => process.getuid(), getCredentials: async () => home.creds });
    await users._loadAccounts();
    s.userAccountService = users;
    await s.syncAccount(ID);
    const mails = await home.inbox(s), [a, b] = ["Kept", "Kept too"].map((subject) => mails.find((mail) => mail.subject === subject).id);
    const starred = () => imap.folders.get("INBOX").mails.map((mail) => mail.flags.has("\\Flagged"));
    /** The account arrives from another computer of the person, with the id it had here. */
    const comesBack = () => accountsAdapter({ accounts: users, providerOf: (id) => accountProviderRegistry.getProvider(id)?.constructor })
      .apply([{ id: ID, data: { rule: "secret", providerId: "imap-test", label: "Me", username: "me@example.test", authMode: "credentials", services: account.services, credentials: { ...home.creds } } }]);
    await run({ home, imap, s, users, a, b, starred, comesBack, waits: () => s.sync.changes.count() });
  } finally { await imap.close(); }
});

test("a star the server was never told is named before the account is removed, and not set there when the account comes back; the mails stay", () => withAccount(async ({ home, s, users, a, starred, comesBack, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true });
  assert.equal(await waits(), 1);
  await assert.rejects(users.removeAccount(ID), (error) => { assert.deepEqual([error.code, error.unsent], ["UNSENT_CHANGES", { count: 1, apps: { Mail: 1 }, unknown: [] }]); return true; });
  assert.equal(await waits(), 1, "nothing is forgotten before the yes");
  assert.equal((await users.removeAccount(ID, { loseUnsent: 1 })).finishesLater, undefined);
  assert.equal(await waits(), 0);
  assert.equal((await home.inbox(s)).length, 2, "the received mails stay");
  assert.deepEqual((await comesBack()).added, [ID]);
  s.sync.unreachable.clear();
  assert.equal((await s.syncAccount(ID)).success, true);
  assert.deepEqual(starred(), [false, false], "a change the person agreed to lose was made in the account");
  assert.equal((await home.inbox(s)).length, 2);
}));

test("a change that is on its way is waited for, and no other starts", () => withAccount(async ({ s, users, a, b, starred, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true }); await s.setFlags(b, { starred: true });
  s.sync.unreachable.clear();
  await holding(s, async (go) => {
    let done = false;
    const removal = users.removeAccount(ID, { loseUnsent: 2 }).then((answer) => { done = true; return answer; });
    while (users.accountState(ID) === "here") await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(done, false, "called done while a change is on its way");
    go();
    assert.equal((await removal).finishesLater, undefined);
  });
  assert.deepEqual([starred().filter(Boolean).length, await waits()], [1, 0]);
}));

test("a server that doesn't answer can't hold the removal up: it says that Mail isn't finished, and the next start forgets the rest", () => withAccount(async ({ s, users, a, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true });
  s.sync.unreachable.clear(); s.sync.forgetWaitMs = 50;
  await holding(s, async () => {
    assert.deepEqual((await users.removeAccount(ID, { loseUnsent: 1 })).finishesLater, ["Mail"]);
    assert.equal(await waits(), 0);
  });
  await users._finishRemovals();
  assert.equal(await waits(), 0);
}));

test("a change that waits for its turn while the account is checked is named too, each mail once, and is never told once the account is gone", () => withAccount(async ({ s, users, a, b, starred, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true });
  s.sync.unreachable.clear();
  await holding(s, async (go) => {
    const later = [s.setFlags(b, { starred: true }), s.moveMessages([b], "archive"), s.setFlags(a, { unread: false })].map((change) => change.catch((error) => error));
    await new Promise((resolve) => setTimeout(resolve, 200)); // all three wait for the check
    assert.deepEqual((await users.removalOf(ID)).unsent, { count: 2, apps: { Mail: 2 }, unknown: [] });
    await assert.rejects(users.removeAccount(ID, { loseUnsent: 1 }), (error) => error.code === "UNSENT_CHANGES" && error.unsent.count === 2);
    const removal = users.removeAccount(ID, { loseUnsent: 2 });
    while (users.accountState(ID) === "here") await new Promise((resolve) => setTimeout(resolve, 5));
    go();
    assert.equal((await removal).finishesLater, undefined);
    const [, moved] = await Promise.all(later);
    assert.deepEqual([moved.waiting, moved.failed?.map((item) => item.reason.code)], [undefined, ["ACCOUNT_BEING_REMOVED"]], "called waiting though nobody will ever send it");
  });
  assert.deepEqual([starred(), await waits()], [[true, false], 0], "only the one that was on its way arrived");
}));

test("a change that still waits for its turn when its account is forgotten isn't told either when the account is back by then", () => withAccount(async ({ s, b, starred, a, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true });
  s.sync.unreachable.clear();
  const message = await s.getMessage(b);
  await holding(s, async (go) => {
    const change = s.sync.change(ID, [message], { starred: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const forgotten = s.sync.forget(ID);
    go(); await forgotten;
    const { waiting, failed } = await change;
    assert.deepEqual([waiting, failed.map((item) => item.code)], [[], ["ACCOUNT_BEING_REMOVED"]]);
  });
  assert.deepEqual([starred(), await waits()], [[true, false], 0]);
}));

test("from the last count on, a change is refused with the reason; when the removal is refused, changes are taken again", () => withAccount(async ({ s, users, a, b, waits }) => {
  s.sync.unreachable.set(ID, Date.now() + 60_000);
  await s.setFlags(a, { starred: true });
  const provider = accountProviderRegistry.getProvider("imap-test"); let tried;
  provider.revoke = async () => { tried = await s.moveMessages([b], "archive"); };
  await assert.rejects(users.removeAccount(ID), { code: "UNSENT_CHANGES" });
  assert.equal(tried, undefined);
  assert.equal((await s.moveMessages([b], "archive")).waiting.length, 1, "the account is still here, so its changes wait as before");
  await users.removeAccount(ID, { loseUnsent: 2 });
  assert.deepEqual([tried.waiting, tried.failed.map((item) => item.reason)], [undefined, [{ code: "ACCOUNT_BEING_REMOVED", text: "This account is being removed." }]]);
  assert.equal(await waits(), 0);
}));

test("what is done to a mail at the very moment its account goes waits for nobody, and isn't called waiting", () => withAccount(async ({ s, users, a, waits }) => {
  await users.removeAccount(ID);
  const { waiting, failed } = await s.sync.change(ID, [await s.getMessage(a)], { starred: true });
  assert.deepEqual([waiting.length, failed.map((item) => item.code), await waits()], [0, ["ACCOUNT_BEING_REMOVED"], 0]);
}));
