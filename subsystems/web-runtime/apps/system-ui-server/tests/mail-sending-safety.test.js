// What a second attempt may and may not do (Mail usage.md W7, M8), with the real service, storage and a server of the test's own.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { mailHome } from "./helpers/mail-service.js";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";
import { fakeGmail } from "./helpers/fake-gmail.js";

let smtp;
before(async () => { smtp = await fakeSmtp(); });
after(() => smtp.close());
const letter = { accountId: "acc_1", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi" };
async function withMail(run) {
  const home = await mailHome();
  smtp.taken.length = 0; smtp.plan = {};
  home.useSmtp(smtp);
  try { await run(home, await home.start()); } finally { await home.close(); }
}

test("W7: the same mail given twice without a draft, at once or one after the other, is one mail", () => withMail(async (home, mail) => {
  const results = await Promise.all([mail.sendMail({ ...letter }), mail.sendMail({ ...letter })]);
  results.push(await mail.sendMail({ ...letter }));
  assert.deepEqual(results.map((r) => [r.success, Boolean(r.repeated)]), [[true, false], [true, true], [true, true]]);
  assert.equal(smtp.taken.length, 1);
  await mail.sendMail({ ...letter, bodyText: "Something else" });
  assert.equal(smtp.taken.length, 2);
}));

test("W7: the same quick answer pressed twice is one mail", () => withMail(async (home, mail) => {
  await mail.storage.upsertMessage({ id: "m1", accountId: "acc_1", folderId: "inbox", subject: "S", bodyText: "x", from: { address: "bob@example.test" } });
  await Promise.all([mail.quickReply("m1", "Yes"), mail.quickReply("m1", "Yes")]);
  assert.equal(smtp.taken.length, 1);
}));

test("W7: what surely did not go, was deleted from the Outbox or is long ago can be sent again", () => withMail(async (home, mail) => {
  smtp.plan = { login: "535 no" };
  assert.equal((await mail.sendMail({ ...letter })).status, "failed");
  smtp.plan = {};
  assert.equal((await mail.sendMail({ ...letter })).success, true);
  const port = home.creds.smtpPort; home.creds.smtpPort = 1;
  const { outboxId } = await mail.sendMail({ ...letter, subject: "two" });
  await mail.discardOutboxMessage(outboxId);
  home.creds.smtpPort = port;
  assert.equal((await mail.sendMail({ ...letter, subject: "two" })).success, true);
  mail.outbox.now = () => Date.now() + 3 * 60_000;
  assert.equal((await mail.sendMail({ ...letter, subject: "two" })).success, true);
  assert.equal(smtp.taken.length, 3);
}));

test("W7: a server that takes for ever: the same mail given again after an hour is still that one mail", () => withMail(async (home, mail) => {
  let release; smtp.plan = { holdMessage: new Promise((r) => { release = r; }) };
  mail.outbox.answerMs = 30;
  assert.equal((await mail.sendMail({ ...letter })).status, "sending");
  const hour = 60 * 60_000;
  mail.outbox.now = () => Date.now() + hour;
  const again = await mail.sendMail({ ...letter });
  assert.deepEqual([again.repeated, again.success, again.sending], [true, false, true]);
  release(); await mail.outbox.settle();
  assert.equal(smtp.taken.length, 1);
  mail.outbox.now = () => Date.now() + hour + 60_000;
  assert.deepEqual(await mail.sendMail({ ...letter }), { success: true, repeated: true });
  assert.equal(smtp.taken.length, 1);
  mail.outbox.now = () => Date.now() + hour + 3 * 60_000;
  assert.equal((await mail.sendMail({ ...letter })).repeated, undefined);
  await mail.outbox.settle();
  assert.equal(smtp.taken.length, 2, "later it is a new mail");
}));

test("W7: a mail that waits for the connection, or may have arrived, is not joined by a second one", () => withMail(async (home, mail) => {
  const port = home.creds.smtpPort; home.creds.smtpPort = 1;
  assert.equal((await mail.sendMail({ ...letter })).status, "waiting");
  mail.outbox.now = () => Date.now() + 60 * 60_000;
  assert.deepEqual([await mail.sendMail({ ...letter })].map((r) => [r.repeated, r.status]), [[true, "waiting"]]);
  home.creds.smtpPort = port;
  await mail.flushOutbox({ now: true });
  assert.equal(smtp.taken.length, 1);
  smtp.plan = { dropAfterTaking: true };
  const doubt = { ...letter, subject: "two" };
  assert.equal((await mail.sendMail(doubt)).status, "uncertain");
  mail.outbox.now = () => Date.now() + 2 * 60 * 60_000;
  smtp.plan = {};
  assert.deepEqual([await mail.sendMail(doubt)].map((r) => [r.repeated, r.status]), [[true, "uncertain"]]);
  assert.equal(smtp.taken.length, 2);
}));

test("W7: a mail that left the Outbox without a word is not called sent, and is not sent again at once", () => withMail(async (home, mail) => {
  home.creds.smtpPort = 1;
  const { outboxId } = await mail.sendMail({ ...letter });
  await mail.storage.sqliteDb.run("DELETE FROM mail_outbox WHERE id = ?", [outboxId]);
  home.creds.smtpPort = smtp.port;
  for (let i = 0; i < 2; i += 1) assert.deepEqual([await mail.sendMail({ ...letter })].map((r) => [r.success, r.code, r.repeated]), [[false, "OUTCOME_UNKNOWN", true]]);
  assert.equal(smtp.taken.length, 0);
  mail.outbox.now = () => Date.now() + 3 * 60_000;
  assert.equal((await mail.sendMail({ ...letter })).success, true);
}));

test("W7: Edit of a mail that may have arrived says so", () => withMail(async (home, mail) => {
  smtp.plan = { dropAfterTaking: true };
  const { outboxId } = await mail.sendMail({ ...letter });
  assert.equal((await mail.editOutboxMessage(outboxId)).mayHaveArrived, true);
  smtp.plan = { login: "535 no" };
  const failed = await mail.sendMail({ ...letter, subject: "two" });
  assert.equal((await mail.editOutboxMessage(failed.outboxId)).mayHaveArrived, undefined);
}));

test("M8: \"Delete Permanently\" without a connection puts the mail in Trash, and the server hears of it later", () => withMail(async (home, mail) => {
  const gmail = fakeGmail(); home.useGmail(gmail);
  gmail.put({ id: "g1" });
  await mail.syncAccount("acc_1");
  const [row] = await home.inbox(mail);
  gmail.plan.fail = () => Object.assign(new Error("getaddrinfo ENOTFOUND gmail"), { code: "ENOTFOUND" });
  await mail.batchDeleteMessages([row.id], true);
  gmail.plan.fail = null;
  assert.equal((await mail.storage.listMessages({ virtualFolder: "trash" })).length, 1);
  assert.equal((await home.inbox(mail)).length, 0);
  await mail.syncAccount("acc_1");
  assert.ok(gmail.mails.get("g1").labelIds.includes("TRASH"));
}));

test("W7: Gmail is asked a second time only when it refused the sign-in, not when an error mentions 401", async () => {
  const run = async (error) => {
    const provider = new GoogleProvider(); let asked = 0;
    provider.refreshToken = async () => ({ accessToken: "new" });
    provider._httpPost = async () => { asked += 1; if (asked === 1) throw error; return { id: "s1", threadId: "t1" }; };
    const result = await provider.sendMessage({ accessToken: "old", refreshToken: "r" }, { ...letter, to: [{ address: "ana@example.test" }] }).catch(() => null);
    return [asked, Boolean(result)];
  };
  assert.deepEqual(await run(Object.assign(new Error("Backend error 401-7 after 1401 ms"), { status: 500 })), [1, false]);
  assert.deepEqual(await run(Object.assign(new Error("Request had invalid credentials"), { status: 401 })), [2, true]);
});

/** The session ends without its goodbye and starts again on the same folder. */
const again = async (home, mail) => { await mail.storage.close(); return home.start(); };

test("W7: after a restart the same mail is still that one mail: just sent, waiting, or in doubt; later it is a new one", () => withMail(async (home, mail) => {
  assert.equal((await mail.sendMail({ ...letter })).success, true);
  mail = await again(home, mail);
  assert.deepEqual(await mail.sendMail({ ...letter }), { success: true, repeated: true });
  assert.equal(smtp.taken.length, 1);
  mail.outbox.now = () => Date.now() + 3 * 60_000;
  assert.equal((await mail.sendMail({ ...letter })).repeated, undefined);
  assert.equal(smtp.taken.length, 2, "minutes later it is meant");

  const port = home.creds.smtpPort; home.creds.smtpPort = 1;
  const { outboxId } = await mail.sendMail({ ...letter, subject: "two" });
  mail = await again(home, mail);
  assert.deepEqual([await mail.sendMail({ ...letter, subject: "two" })].map((r) => [r.repeated, r.outboxId, r.status]), [[true, outboxId, "waiting"]]);
  assert.equal((await mail.getOutboxMessages()).length, 1);
  home.creds.smtpPort = port;
  await mail.flushOutbox({ now: true });
  assert.equal(smtp.taken.length, 3);

  smtp.plan = { dropAfterTaking: true };
  assert.equal((await mail.sendMail({ ...letter, subject: "three" })).status, "uncertain");
  smtp.plan = {};
  mail = await again(home, mail);
  assert.deepEqual([await mail.sendMail({ ...letter, subject: "three" })].map((r) => [r.repeated, r.status]), [[true, "uncertain"]]);
  assert.equal(smtp.taken.length, 4);
}));

test("W7: a session that ends while the mail is being sent: given again after the restart it is not sent a second time", () => withMail(async (home, mail) => {
  let release; smtp.plan = { holdMessage: new Promise((r) => { release = r; }) };
  mail.outbox.answerMs = 30;
  assert.equal((await mail.sendMail({ ...letter })).status, "sending");
  const next = await home.start(); // the crashed session's attempt never writes its end: its storage is closed first
  await mail.storage.close();
  assert.deepEqual([await next.sendMail({ ...letter })].map((r) => [r.repeated, r.status]), [[true, "uncertain"]]);
  release(); await mail.outbox.settle();
  assert.equal(smtp.taken.length, 1);
}));

test("W7: after a restart a mail the person took out of the Outbox, or that surely did not go, can be given again", () => withMail(async (home, mail) => {
  const port = home.creds.smtpPort; home.creds.smtpPort = 1;
  const { outboxId } = await mail.sendMail({ ...letter });
  await mail.discardOutboxMessage(outboxId);
  home.creds.smtpPort = port;
  smtp.plan = { login: "535 no" };
  assert.equal((await mail.sendMail({ ...letter, subject: "two" })).status, "failed");
  smtp.plan = {};
  mail = await again(home, mail);
  for (const subject of ["Plan", "two"]) assert.deepEqual([await mail.sendMail({ ...letter, subject })].map((r) => [r.success, r.repeated]), [[true, undefined]]);
  assert.equal(smtp.taken.length, 2);
}));
