// A mail never goes out from another address than the chosen one (Mail usage.md M8).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MailStorage } from "../src/server/mail/MailStorage.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { BaseAccountProvider } from "../src/server/accounts/BaseAccountProvider.js";

const sent = [];
class TakingProvider extends BaseAccountProvider {
  static id = "mock-taking";
  static name = "Mock mail";
  static supportedServices = ["mail"];
  async sendMessage(_creds, draft) { sent.push(draft.from); return { id: `s${sent.length}` }; }
}
accountProviderRegistry.registerProvider(TakingProvider);
const letter = { accountId: "acc_old", to: [{ address: "ana@example.test" }], subject: "Plan", bodyText: "Hi" };

/** One connected account, and one that was removed after it was used. */
async function withGone(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-mail-sender-"));
  const account = { id: "acc_1", label: "Me", providerId: "mock-taking", user: "me@example.test", services: { mail: { enabled: true } } };
  const userAccounts = { listAccounts: () => [account], getAccount: (id) => id === account.id ? account : undefined, getCredentials: async () => ({}), storeCredentials: async () => {} };
  const notices = [];
  const services = { UserAccountService: userAccounts, OSNotificationService: { addNotification: async (n) => { notices.push(n); } } };
  const service = new UnifiedMailService({ getService: (name) => services[name] || null });
  service.userAccountService = userAccounts;
  service.storage = new MailStorage({ baseDir: dir });
  await service.storage.init();
  await service.storage.upsertAccount({ id: "acc_old", label: "Old", email: "old@example.test" });
  sent.length = 0;
  const drafts = () => service.storage.sqliteDb.prepare("SELECT * FROM mail_messages WHERE is_draft = 1").all();
  try { await run(service, { notices, drafts }); } finally { await service.storage.sqliteDb.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test("M8: when the chosen account is gone nothing is sent; the mail is in Drafts, and the missing account is named", () => withGone(async (service, { drafts }) => {
  const error = await service.sendMail(letter).then(() => null, (e) => e);
  assert.deepEqual(sent, []);
  assert.equal(error?.code, "ACCOUNT_REMOVED");
  assert.match(error.message, /old@example\.test/u);
  const rows = await drafts();
  assert.deepEqual(rows.map((r) => [r.id, r.account_id, r.subject, r.body_text]), [[error.details.draftId, "acc_old", "Plan", "Hi"]]);
  assert.deepEqual((await service.getInboxes()).gone, [{ accountId: "acc_old", email: "old@example.test" }]);
}));

test("M8: a quick answer from a notification is kept, and a notice says which account is missing", () => withGone(async (service, { notices, drafts }) => {
  await service.storage.upsertMessage({ id: "m1", accountId: "acc_old", folderId: "inbox", subject: "S", bodyText: "x", from: { address: "bob@example.test" } });
  await assert.rejects(service.quickReply("m1", "Yes"), { code: "ACCOUNT_REMOVED" });
  assert.deepEqual(sent, []);
  assert.deepEqual((await drafts()).map((r) => [r.account_id, r.body_text]), [["acc_old", "Yes"]]);
  assert.match(notices[0].text, /old@example\.test/u);
}));

test("M8: a mail that names an account goes from it, and one that names none from the first", () => withGone(async (service) => {
  for (const accountId of ["acc_1", "default", undefined]) assert.equal((await service.sendMail({ ...letter, accountId })).success, true);
  assert.deepEqual(sent, ["me@example.test", "me@example.test", "me@example.test"]);
}));
