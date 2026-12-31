// An account that is missing is not an account that was removed: the stored list may not have been read whole. Only
// "removed" lets anything of an account be deleted, here and on the person's other computers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mailHome } from "./helpers/mail-service.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { accountsAdapter } from "../src/server/sync/PersonalSync.js";
import VoipService from "../src/server/services/VoipService.js";
import { CliRuntimeManager } from "../src/server/ai/runtimes/CliRuntimeManager.js";

const entry = (id, more = {}) => ({ id, providerId: "imap-smtp", label: id, username: `${id}@example.test`, services: { mail: { enabled: true } }, ...more });
/** The real account service on a settings store of the test: `store.read` is what reading the list gives or throws. */
async function started(store) {
  const config = { getSettings: async () => store.read(), saveSettings: async (_name, settings) => { store.saved = structuredClone(settings); store.read = () => structuredClone(settings); } };
  const service = new UserAccountService({ io: { emit() {} }, getService: async (name) => (name === "OSConfigurationService" ? config : null) });
  service.configService = config; service._getAuthenticatedUser = () => ({ username: "testuser", uid: process.getuid() });
  await service._loadAccounts();
  return service;
}
const SIGN_IN = { email: "two@example.test", password: "pass", imapHost: "localhost", smtpHost: "localhost" };
const broken = () => { throw new Error("EIO"); };
const states = (service, ...ids) => ids.map((id) => service.accountState(id));
/** The mails left after Empty Trash; each of acc_1 and acc_gone has one in Trash that no server has. */
async function trashAfterEmptying(accounts) {
  const home = await mailHome();
  try {
    const mail = await home.start(); mail.userAccountService = accounts; mail._hasMailbox = async () => false;
    for (const accountId of ["acc_1", "acc_gone"]) await mail.storage.upsertMessage({ id: `in_${accountId}`, accountId, folderId: "inbox", subject: "x", bodyText: "x", from: { address: "a@example.test" }, flags: { trashed: true } });
    const asked = (await mail.getInboxes()).emptiable.trash, result = await mail.emptyFolder({ folder: "trash" });
    return { asked, deleted: result.deleted, kept: result.problems.map((p) => p.code), left: (await mail.storage.sqliteDb.all("SELECT id FROM mail_messages ORDER BY id")).map((m) => m.id) };
  } finally { await home.close(); }
}
const nothing = { asked: { total: 0, onlyHere: 0 }, deleted: 0, kept: ["ACCOUNTS_UNREAD"], left: ["in_acc_1", "in_acc_gone"] };

test("the list could not be read: no account counts as removed and no mail is deleted", async () => {
  const service = await started({ read: broken });
  assert.deepEqual(states(service, "acc_1"), ["unknown"]);
  assert.deepEqual(await trashAfterEmptying(service), nothing);
});

test("the list could not be read, then another account was connected: the others are still not removed, also after the next start", async () => {
  const store = { read: broken }, service = await started(store);
  await service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN });
  assert.deepEqual(states(service, "acc_2", "acc_1"), ["here", "unknown"]);
  assert.deepEqual(await trashAfterEmptying(service), nothing);
  assert.deepEqual([store.saved.accounts.map((a) => a.id), store.saved.incomplete], [["acc_2"], true]);
  assert.deepEqual(states(await started(store), "acc_2", "acc_1"), ["here", "unknown"]);
});

test("a list that can be read again before it is saved loses no account, and a removed one doesn't come back", async () => {
  const store = { read: broken }, service = await started(store);
  store.read = () => ({ accounts: [entry("acc_1"), entry("acc_3")] });
  await service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN });
  assert.deepEqual(store.saved.accounts.map((a) => a.id).sort(), ["acc_1", "acc_2", "acc_3"]);
  assert.equal(store.saved.incomplete, undefined);
  await service.removeAccount("acc_3");
  assert.deepEqual(states(service, "acc_1", "acc_3"), ["here", "removed"]);
});

test("a damaged entry hides no account after it, and none counts as removed", async () => {
  const service = await started({ read: () => ({ accounts: [entry("acc_2"), null, entry("acc_1")] }) });
  assert.deepEqual(states(service, "acc_2", "acc_1", "acc_gone"), ["here", "here", "unknown"]);
  assert.ok((await trashAfterEmptying(service)).left.includes("in_acc_gone"));
});

test("a file with damaged contents is a list that was not read", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "accounts-")), before = process.env.XDG_CONFIG_HOME;
  t.after(async () => { await rm(dir, { recursive: true, force: true }); if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; });
  const service = new UserAccountService({ io: { emit() {} }, getService: async () => null }), file = path.join(dir, "sub/online_accounts.json");
  service._getAuthenticatedUser = () => ({ username: "testuser", uid: process.getuid() }); service._getAccountsFilePath = () => file;
  await service._loadAccounts();
  assert.deepEqual(states(service, "acc_1"), ["unknown"], "no file: nobody removed anything");
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, '[{"id":"acc_1"');
  await service._loadAccounts();
  assert.deepEqual(states(service, "acc_1"), ["unknown"]);
  await service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN });
  assert.equal(JSON.parse(await readFile(file, "utf8")).incomplete, true);
});

test("an account whose owner can't be told at the moment is here", async () => {
  const service = await started({ read: () => ({ accounts: [entry("acc_1")] }) });
  service._getCurrentOwnerId = () => { throw new Error("no caller"); };
  assert.deepEqual([service.getAccount("acc_1"), service.accountState("acc_1")], [null, "here"]);
});

/** The service on a real file, in a folder of the test. */
async function onDisk(t, text) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "accounts-")), file = path.join(dir, "online_accounts.json"), folder = path.join(dir, "online_accounts_unread");
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (text !== null) await writeFile(file, text);
  const start = async () => {
    const service = new UserAccountService({ io: { emit() {} }, getService: async () => null });
    service._getAuthenticatedUser = () => ({ username: "testuser", uid: process.getuid() }); service._getAccountsFilePath = () => file;
    await service._loadAccounts();
    return service;
  };
  return { file, folder, start, kept: () => readdir(folder).catch(() => []), stored: async () => JSON.parse(await readFile(file, "utf8")) };
}
const listOf = (...ids) => JSON.stringify({ accounts: ids.map((id) => entry(id)) });

test("a list that can't be read is kept before it is written over, and its accounts are back once it can be read", async (t) => {
  const { file, folder, start, kept, stored } = await onDisk(t, '{"accounts": [');
  const service = await start();
  await service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN });
  await service.addAccount({ ...entry("acc_3"), credentials: SIGN_IN });
  const names = await kept();
  assert.equal(names.length, 1, "kept once, and the new list is not taken for it");
  assert.equal(await readFile(path.join(folder, names[0]), "utf8"), '{"accounts": [');
  await rm(file); // a stop between keeping the old list and writing the new one
  assert.equal((await start()).accountListWhole(), false);
  await writeFile(file, JSON.stringify({ accounts: [entry("acc_2")], removed: ["acc_9"], incomplete: true }));
  await writeFile(path.join(folder, names[0]), listOf("acc_1", "acc_9"));
  const again = await start();
  assert.deepEqual(states(again, "acc_1", "acc_2", "acc_9"), ["here", "here", "removed"]);
  assert.deepEqual([again.accountListWhole(), await kept()], [true, []]);
  assert.deepEqual([(await stored()).accounts.map((a) => a.id).sort(), (await stored()).incomplete], [["acc_1", "acc_2"], undefined]);
});

test("nothing is written over a list that can't be kept", async (t) => {
  const { file, folder, start } = await onDisk(t, "{");
  const service = await start();
  await writeFile(folder, "no folder");
  await assert.rejects(service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN }));
  assert.equal(await readFile(file, "utf8"), "{");
});

test("a removal is written down: it holds after a restart, whole list or not, until the account is added again", async (t) => {
  for (const text of [listOf("acc_1", "acc_2"), JSON.stringify({ accounts: [entry("acc_1"), entry("acc_2")], incomplete: true })]) {
    const { start } = await onDisk(t, text);
    await (await start()).removeAccount("acc_1");
    const service = await start();
    assert.equal(service.accountState("acc_1"), "removed");
    await service.addAccount({ ...entry("acc_1"), credentials: SIGN_IN });
    assert.equal((await start()).accountState("acc_1"), "here");
  }
});

test("the person says that no account is missing: the rest counts as removed, also after a restart, and the old list is still there", async (t) => {
  const { start, kept } = await onDisk(t, "{");
  const service = await start();
  await service.addAccount({ ...entry("acc_2"), credentials: SIGN_IN });
  assert.deepEqual([service.accountListWhole(), states(service, "acc_1")], [false, ["unknown"]]);
  await service.confirmAccountList();
  for (const now of [service, await start()]) assert.deepEqual([now.accountListWhole(), states(now, "acc_1", "acc_2")], [true, ["removed", "here"]]);
  assert.equal((await kept()).length, 1);
});

test("the only account was removed: its Trash is emptied, and the question says that nobody else has these mails", async () => {
  const service = await started({ read: () => ({ accounts: [entry("acc_1")] }) });
  await service.removeAccount("acc_1");
  assert.deepEqual(await trashAfterEmptying(service), { asked: { total: 2, onlyHere: 2 }, deleted: 2, kept: [], left: [] });
});

test("only an account that is removed here is named for the person's other computers", async () => {
  const unread = accountsAdapter({ accounts: await started({ read: broken }) }), read = accountsAdapter({ accounts: await started({ read: () => ({ accounts: [] }) }) });
  assert.deepEqual([unread.whole(), read.whole()], [false, true]);
  const service = await started({ read: () => ({ accounts: [entry("acc_1"), entry("acc_2")] }) }), named = [];
  const other = service.appServer;
  service.appServer = { ...other, getService: async (name) => (name === "AccountSyncService" ? { noteDeleted: async (...args) => named.push(args) } : other?.getService?.(name)) };
  await service.removeAccount("acc_1");
  assert.deepEqual(named, [["accounts", ["acc_1"]]]);
});

test("a signed-in AI program goes on running until its account is removed", async () => {
  const ended = [], runs = async (state) => {
    const manager = Object.assign(Object.create(CliRuntimeManager.prototype), { accountService: { listAccounts: () => [], accountState: () => state }, adapters: new Map([["cli_1", { providerId: "claude-code", killAll: () => ended.push(state) }]]) });
    await manager.syncActiveAccounts();
    return manager.adapters.size;
  };
  assert.deepEqual([await runs("unknown"), await runs(undefined), await runs("here"), await runs("removed"), ended], [1, 1, 1, 0, ["removed"]]);
});

test("a phone account stays until it is removed", async () => {
  const left = async (state) => {
    const phone = Object.assign(Object.create(VoipService.prototype), { log: {}, userAccounts: { listAccounts: () => [], accountState: () => state }, accounts: new Map([["sip_1", {}]]), voicemail: new Map(), accountIdentities: new Map(), _enabledAccounts() { throw new Error("far enough"); } });
    await assert.rejects(phone.reconcileAccounts(), /far enough/u);
    return phone.accounts.size;
  };
  assert.deepEqual([await left("unknown"), await left(undefined), await left("here"), await left("removed")], [1, 1, 1, 0]);
});
