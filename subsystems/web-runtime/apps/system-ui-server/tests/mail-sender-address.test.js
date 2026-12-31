// A mail never goes out from another address than the chosen one (Mail usage.md W16), with the real service, storage and commands.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { mailHome } from "./helpers/mail-service.js";

let smtp;
before(async () => { smtp = await fakeSmtp(); });
after(() => smtp.close());
const letter = { accountId: "acc_old", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi", attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] };
/** Two accounts; the second one is removed after it was used. */
async function withGone(run) {
  const home = await mailHome();
  smtp.taken.length = 0; smtp.plan = {};
  home.useSmtp(smtp);
  const mail = await home.start();
  await mail.storage.upsertAccount({ id: "acc_old", label: "Old", email: "old@example.test" });
  try { await run(home, mail); } finally { await home.close(); }
}

test("W16: when the chosen account is gone nothing is sent; the mail is kept whole, and the missing account is named", () => withGone(async (home, mail) => {
  const error = await mail.sendMail(letter).then(() => null, (e) => e);
  assert.equal(error?.code, "ACCOUNT_REMOVED");
  assert.match(error.message, /old@example\.test/u);
  assert.equal(smtp.taken.length, 0);
  const [draft, ...more] = await home.drafts(mail);
  assert.equal(more.length, 0);
  assert.deepEqual([draft.id, draft.accountId, draft.to[0].address, draft.bodyText, draft.attachments[0].filename], [error.details.draftId, "acc_old", "ana@example.test", "Hi", "a.txt"]);
  assert.deepEqual((await mail.getInboxes()).gone, [{ accountId: "acc_old", email: "old@example.test" }]);
  // The person chooses.
  assert.equal((await mail.sendMail({ ...letter, accountId: "acc_1", draftId: draft.id })).success, true);
  assert.equal(smtp.taken.length, 1);
  assert.equal((await home.drafts(mail)).length, 0);
}));

test("W16: a saved draft stays under its account and there is no second one of it", () => withGone(async (home, mail) => {
  const { draftId, revision, accountId } = await mail.saveDraft(letter);
  assert.equal(accountId, "acc_old");
  await assert.rejects(mail.sendMail({ ...letter, draftId, revision }), (e) => e.code === "ACCOUNT_REMOVED" && e.details.draftId === draftId);
  const saved = await mail.saveDraft({ ...letter, draftId, revision, subject: "Plan B" });
  assert.deepEqual([saved.conflict, saved.accountId, (await home.drafts(mail)).length], [false, "acc_old", 1]);
}));

test("W16: a saved draft sent with other words, as the Assistant may do, keeps the words that were given", () => withGone(async (home, mail) => {
  const { draftId } = await mail.saveDraft(letter);
  await assert.rejects(mail.sendMail({ ...letter, draftId, bodyText: "Newer" }), { code: "ACCOUNT_REMOVED" });
  assert.deepEqual((await home.drafts(mail)).map((d) => d.bodyText), ["Newer"]);
}));

test("W16: a quick answer from a notification is kept and told", () => withGone(async (home, mail) => {
  await mail.storage.upsertMessage({ id: "m1", accountId: "acc_old", folderId: "inbox", subject: "S", bodyText: "x", from: { address: "bob@example.test" } });
  await assert.rejects(mail.quickReply("m1", "Yes"), { code: "ACCOUNT_REMOVED" });
  assert.equal(smtp.taken.length, 0);
  assert.deepEqual((await home.drafts(mail)).map((d) => [d.accountId, d.bodyText]), [["acc_old", "Yes"]]);
  assert.match(home.notices[0].text, /old@example\.test/u);
}));

test("W16: an account can be named by its address; one that never was is an error and leaves no draft", () => withGone(async (home, mail) => {
  assert.equal((await mail.sendMail({ ...letter, accountId: "Me@example.test" })).success, true);
  assert.equal(smtp.taken.length, 1);
  await assert.rejects(mail.sendMail({ ...letter, accountId: "nobody@example.test" }), { code: "UNKNOWN_ACCOUNT" });
  assert.deepEqual([smtp.taken.length, (await home.drafts(mail)).length], [1, 0]);
}));

test("W16: only a mail that names no account goes from the first one", () => withGone(async (home, mail) => {
  for (const accountId of [undefined, "default"]) assert.equal((await mail.sendMail({ ...letter, accountId })).success, true);
  assert.equal(smtp.taken.length, 2);
}));
