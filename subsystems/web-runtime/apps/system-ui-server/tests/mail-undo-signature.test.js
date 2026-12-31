// Undo after Send and the mail settings (Mail usage.md W13, W14), with the real outbox and storage.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { mailHome } from "./helpers/mail-service.js";

let smtp;
before(async () => { smtp = await fakeSmtp(); });
after(() => smtp.close());
const letter = { accountId: "acc_1", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi", undo: true };
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function withMail(run) {
  const home = await mailHome();
  smtp.taken.length = 0; smtp.plan = {};
  home.useSmtp(smtp);
  try { await run(home, await home.start()); } finally { await home.close(); }
}
const until = async (done) => { for (let i = 0; i < 200 && !(await done()); i += 1) await settle(20); };

test("W14: a mail sent from the window waits; taken back it is a draft again and never goes", () => withMail(async (home, mail) => {
  const res = await mail.sendMail({ ...letter, bcc: ["hid@example.test"] });
  assert.deepEqual([res.success, res.queued, res.reason.code], [false, true, "HELD"]);
  assert.ok(Date.parse(res.undoUntil) > Date.now() + 5000);
  await mail.outbox.flush(); await mail.outbox.flush({ now: true });
  assert.equal(smtp.taken.length, 0, "neither a check for mail nor a new connection sends it early");
  const { draftId } = await mail.editOutboxMessage?.(res.outboxId) ?? await mail.outbox.edit(res.outboxId);
  const [draft] = await home.drafts(mail);
  assert.deepEqual([draft.id, draft.subject, draft.bcc[0].address], [draftId, "Plan", "hid@example.test"]);
  assert.equal(mail.outbox.held.size, 0);
}));

test("W14: when the time is up it goes, once; without the wait (the Assistant, or set to off) it goes at once", () => withMail(async (home, mail) => {
  mail.storage.getSettings = async () => ({ undoSeconds: 0.05, signatures: {} });
  await mail.sendMail(letter);
  await until(() => smtp.taken.length);
  await until(async () => !(await mail.outbox.list()).length);
  await settle(100);
  assert.deepEqual([smtp.taken.length, (await home.sent(mail)).length], [1, 1]);
  assert.equal((await mail.sendMail({ ...letter, undo: undefined })).success, true);
  delete mail.storage.getSettings;
  await mail.setSettings({ undoSeconds: 0 });
  assert.equal((await mail.sendMail(letter)).success, true);
  assert.equal(smtp.taken.length, 3);
}));

test("W14: pressing Send twice while it waits is one mail; Send all again sends it now", () => withMail(async (home, mail) => {
  const { draftId, revision } = await mail.saveDraft({ ...letter });
  const [a, b] = [await mail.sendMail({ ...letter, draftId, revision }), await mail.sendMail({ ...letter, draftId, revision })];
  assert.equal(a.outboxId, b.outboxId);
  await mail.outbox.retry();
  assert.equal(smtp.taken.length, 1);
  assert.equal(mail.outbox.held.size, 0);
}));

test("W14: the end of the session sends what waits; cut off before that, the next start does", () => withMail(async (home, mail) => {
  await mail.sendMail(letter);
  await mail.outbox.settle();
  assert.equal(smtp.taken.length, 1);
  await mail.sendMail({ ...letter, subject: "two" });
  clearTimeout([...mail.outbox.held.values()][0]); // the session is gone, and its timers with it
  const next = await home.start();
  next.outbox.now = () => Date.now() + 11_000;
  await next.outbox.flush();
  assert.equal(smtp.taken.length, 2);
}));

test("W13: a signature belongs to its account, survives a restart and goes with the account", () => withMail(async (home, mail) => {
  await mail.setSettings({ accountId: "acc_1", signature: "Ada\r\nEngines  \n\n", undoSeconds: 30 });
  await assert.rejects(mail.setSettings({ accountId: "nobody", signature: "x" }), { code: "NO_MAIL_ACCOUNT" });
  const next = await home.start(), inboxes = await next.getInboxes();
  assert.deepEqual([inboxes.accounts[0].signature, inboxes.undoSeconds], ["Ada\nEngines", 30]);
  await next.storage.removeAccount("acc_1");
  assert.deepEqual(await next.getSettings(), { undoSeconds: 30, signatures: {}, moreSignatures: {}, blocked: [] });
}));
