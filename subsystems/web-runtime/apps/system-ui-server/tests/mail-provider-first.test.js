// Mail docs/usage.md (subsystems/web-runtime/apps/mail/docs/usage.md), "Expected behaviour": M1-M4, M7,
// and the sent-copy rule. Archive, delete, restore and read state change the provider first, act on
// whole conversations, and report failures by message instead of claiming success.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { MailStorage } from "../src/server/mail/MailStorage.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { BaseAccountProvider } from "../src/server/accounts/BaseAccountProvider.js";

const calls = [];
class MovingProvider extends BaseAccountProvider {
  static id = "mock-moving";
  static name = "Mock moving mail";
  static supportedServices = ["mail"];
  async moveMessage(_creds, providerMessageId, target) {
    calls.push(["move", providerMessageId, target]);
    if (providerMessageId === "p_refuse") throw new Error("Provider said no");
  }
  async setFlags(_creds, providerMessageId, flags) {
    calls.push(["flags", providerMessageId, flags]);
    if (providerMessageId === "p_refuse") throw new Error("Provider said no");
  }
  async sendMessage() { return { id: "server123", threadId: "thr9" }; }
  localIdsForSent(res) { return { id: `gmsg_${res.id}`, providerMessageId: res.id, threadId: `gth_${res.threadId}` }; }
}
class LocalOnlyProvider extends BaseAccountProvider {
  static id = "mock-local";
  static name = "Mock local-only mail";
  static supportedServices = ["mail"];
  async setFlags() {}
}
accountProviderRegistry.registerProvider(MovingProvider);
accountProviderRegistry.registerProvider(LocalOnlyProvider);

async function withService(run) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-mail-first-"));
  const accounts = {
    acc_m: { id: "acc_m", label: "Moving", providerId: "mock-moving", user: "me@example.com", services: { mail: { enabled: true } } },
    acc_l: { id: "acc_l", label: "Local", providerId: "mock-local", user: "me@local.example", services: { mail: { enabled: true } } }
  };
  const userAccounts = {
    listAccounts: () => Object.values(accounts), getAccount: (id) => accounts[id],
    getCredentials: async () => ({ accessToken: "t" }), storeCredentials: async () => {}
  };
  const service = new UnifiedMailService({ getService: (name) => name === "UserAccountService" ? userAccounts : null });
  service.userAccountService = userAccounts;
  service.storage = new MailStorage({ baseDir: tmpDir });
  await service.storage.init();
  calls.length = 0;
  try { await run(service); } finally { await service.storage.sqliteDb.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

const msg = (id, extra = {}) => ({ id, accountId: "acc_m", folderId: "inbox", threadId: "th_a", providerMessageId: `p_${id}`, subject: `Subject ${id}`,
  from: { name: "A", address: "a@example.com" }, date: new Date(Date.UTC(2026, 11, 1, 0, 0, Number(id.replace(/\D/gu, "") || 0))).toISOString(), flags: { unread: true }, ...extra });
const inboxRows = (s) => s.storage.listMessages({ virtualFolder: "inbox", groupByThread: true });

test("M1/M2/M3: archiving a conversation row archives every message of it on the provider and leaves no stale row", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1"));
  await s.storage.upsertMessage(msg("m2"));
  const [row] = await inboxRows(s);
  assert.equal(row.id, "m2", "the row is the newest message of the conversation");
  const res = await s.moveMessages([row.id], "archive", { includeThread: true });
  assert.deepEqual(res.moved.sort(), ["m1", "m2"]);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(calls.filter(c => c[0] === "move").map(c => [c[1], c[2]]).sort(), [["p_m1", "archive"], ["p_m2", "archive"]]);
  assert.equal((await inboxRows(s)).length, 0, "no stale row: the older message must not bring the conversation back");
  assert.equal((await s.storage.listMessages({ virtualFolder: "archive", groupByThread: true })).length, 1);
}));

test("M7: a provider refusal leaves that message in place and names it; the others still move", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1", { threadId: "th_ok" }));
  await s.storage.upsertMessage(msg("refuse", { threadId: "th_bad" }));
  const res = await s.moveMessages(["m1", "refuse"], "archive", { includeThread: true });
  assert.equal(res.success, false);
  assert.deepEqual(res.moved, ["m1"]);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].id, "refuse");
  assert.equal(res.failed[0].subject, "Subject refuse");
  assert.equal(res.failed[0].threadId, "th_bad");
  assert.match(res.failed[0].error, /Provider said no/u);
  const left = await inboxRows(s);
  assert.deepEqual(left.map(m => m.id), ["refuse"], "the refused message is still in the inbox locally");
}));

test("M4: a provider that cannot move mail on the server changes this device only and says so", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1", { accountId: "acc_l" }));
  const res = await s.moveMessages(["m1"], "archive", { includeThread: true });
  assert.deepEqual(res.localOnly, ["m1"]);
  assert.deepEqual(res.moved, []);
  const flags = await s.batchSetFlags(["m1"], { archived: false });
  assert.deepEqual(flags.localOnly, ["m1"], "archived is a folder change: setFlags alone does not make it on the server");
}));

test("M2: read state and trash go to the provider first; a refused single change throws and keeps the local state", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1"));
  await s.storage.upsertMessage(msg("refuse", { threadId: "th_bad" }));
  const res = await s.batchSetFlags(["m1"], { unread: false }, { includeThread: true });
  assert.deepEqual(res.updated, ["m1"]);
  assert.deepEqual(calls.at(-1), ["flags", "p_m1", { unread: false }]);
  await assert.rejects(s.setFlags("refuse", { unread: false }), /Provider said no/u);
  assert.equal((await s.getMessage("refuse")).flags.unread, true, "the local copy did not claim a change the provider refused");
  const del = await s.deleteThread("th_a");
  assert.deepEqual(del.deleted, ["m1"]);
  assert.deepEqual(calls.at(-1), ["move", "p_m1", "trash"]);
  const restored = await s.restoreMessages(["m1"], { includeThread: true });
  assert.deepEqual(restored.moved, ["m1"]);
  assert.deepEqual(calls.at(-1), ["move", "p_m1", "inbox"]);
  assert.deepEqual((await inboxRows(s)).map(m => m.id).sort(), ["m1", "refuse"]);
}));

test("M3: the provider's inbox is the truth on sync; a partial listing never archives", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1", { threadId: "t1" }));
  await s.storage.upsertMessage(msg("m2", { threadId: "t2", folderId: "archive", flags: { archived: true } }));
  await s.storage.upsertMessage(msg("m3", { threadId: "t3", folderId: "sent" }));
  await s._reconcileInbox("acc_m", { ids: new Set(["p_m2", "p_m3"]), complete: false });
  assert.deepEqual((await inboxRows(s)).map(m => m.id).sort(), ["m1", "m2", "m3"], "partial listing: m1 is kept, m2 and m3 join the inbox");
  await s._reconcileInbox("acc_m", { ids: new Set(["p_m2", "p_m3"]), complete: true });
  assert.deepEqual((await inboxRows(s)).map(m => m.id).sort(), ["m2", "m3"], "complete listing: m1 was archived elsewhere");
}));

test("A sent mail is stored under the provider's ids, so sync does not add a second copy", () => withService(async (s) => {
  const res = await s.sendMail({ accountId: "acc_m", to: [{ address: "me@example.com" }], subject: "Hello", bodyText: "x" });
  assert.equal(res.success, true);
  assert.equal(res.messageId, "gmsg_server123");
  assert.equal(res.threadId, "gth_thr9");
  const all = await s.storage.listMessages({ folderId: "sent" });
  assert.deepEqual(all.map(m => m.id), ["gmsg_server123"]);
}));

test("Gmail: archive removes INBOX, trash uses the trash endpoint, and refusals are thrown, not swallowed", async () => {
  const g = new GoogleProvider();
  const posts = [];
  g._httpPost = async (url, body) => { posts.push([url.replace("https://gmail.googleapis.com/gmail/v1/users/me/messages/", ""), body]); if (url.includes("bad")) throw new Error("Requested entity was not found."); return {}; };
  await g.moveMessage({ accessToken: "t" }, "abc", "archive");
  await g.moveMessage({ accessToken: "t" }, "abc", "trash");
  await g.moveMessage({ accessToken: "t" }, "abc", "inbox");
  assert.deepEqual(posts, [
    ["abc/modify", JSON.stringify({ addLabelIds: [], removeLabelIds: ["INBOX"] })],
    ["abc/trash", ""],
    ["abc/untrash", ""],
    ["abc/modify", JSON.stringify({ addLabelIds: ["INBOX"], removeLabelIds: [] })]
  ]);
  await assert.rejects(g.setFlags({ accessToken: "t" }, "bad", { unread: false }), /not found/u);
});

test("Gmail: a message in both INBOX and SENT (sent to yourself) is filed in the inbox", async () => {
  const g = new GoogleProvider();
  g._httpGet = async (url) => url.includes("messages?")
    ? { messages: [{ id: "x1" }] }
    : { id: "x1", threadId: "t1", labelIds: ["INBOX", "SENT", "UNREAD"], payload: { headers: [{ name: "Subject", value: "Note to self" }, { name: "From", value: "Me <me@example.com>" }] }, internalDate: "1" };
  const res = await g.fetchMessages({ accessToken: "t" }, { limit: 1 });
  assert.equal(res.messages[0].folderId, "inbox");
  assert.equal(res.messages[0].flags.archived, false);
});

test("M3: after delete and restore, a conversation's flags say what the columns say, and a sent copy stays in Sent", () => withService(async (s) => {
  await s.storage.upsertMessage(msg("m1"));
  await s.storage.upsertMessage(msg("m2", { folderId: "sent", flags: { unread: false } }));
  await s.moveMessages(["m1"], "trash", { includeThread: true });
  assert.equal((await inboxRows(s)).length, 0);
  await s.restoreMessages(["m1"], { includeThread: true });
  const [row] = await inboxRows(s);
  assert.equal(row.id, "m1");
  assert.equal(row.flags.trashed, false, "a restored mail must not still report trashed");
  assert.deepEqual((await s.storage.listMessages({ virtualFolder: "sent" })).map(m => m.id), ["m2"], "the sent copy is back in Sent, not in the inbox");
}));
