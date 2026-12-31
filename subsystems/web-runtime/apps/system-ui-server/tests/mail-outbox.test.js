// Mail usage.md W5-W7: a mail is in Sent only when the mail server took it, waits in the Outbox with a plain reason
// otherwise, and is never sent twice. Against a mail server of this test on this computer.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { mailHome } from "./helpers/mail-service.js";
import { sendFailure } from "../src/server/mail/MailOutbox.js";

let smtp;
before(async () => { smtp = await fakeSmtp(); });
after(() => smtp.close());

const letter = { accountId: "acc_1", to: ["Ana <ana@example.test>"], cc: ["cy@example.test"], bcc: ["bo@example.test"], subject: "Plan", bodyText: "Hi\n.\nbye" };
async function withMail(run) {
  const home = await mailHome();
  smtp.taken.length = 0; smtp.connections = 0; smtp.plan = {};
  home.useSmtp(smtp);
  try { await run(home, await home.start()); } finally { await home.close(); }
}
const decoded = (raw) => Buffer.from(raw.split("\r\n\r\n").slice(1).join("").replace(/\s/gu, ""), "base64").toString();

test("W5: a taken mail goes to everybody, hides Bcc, is in Sent once, and its draft is gone", () => withMail(async (home, mail) => {
  const draft = await mail.saveDraft({ ...letter, inReplyTo: "<q@example.test>", attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] });
  const res = await mail.sendMail({ ...letter, inReplyTo: "<q@example.test>", attachments: draft.attachments, draftId: draft.draftId, revision: draft.revision });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.deepEqual(smtp.taken.map(m => m.to), [["ana@example.test", "cy@example.test", "bo@example.test"]]);
  const { raw } = smtp.taken[0];
  assert.doesNotMatch(raw, /bo@example\.test/u);
  assert.match(raw, /^Cc: cy@example\.test$/mu);
  assert.match(raw, /^In-Reply-To: <q@example\.test>$/mu);
  assert.match(raw, /filename="a\.txt"[\s\S]*aGk=/u);
  assert.equal((await home.drafts(mail)).length, 0);
  const [copy, ...more] = await home.sent(mail);
  assert.equal(more.length, 0);
  assert.equal(copy.bcc[0].address, "bo@example.test", "one's own copy still says who was in Bcc");
  assert.equal(copy.attachments[0].id, draft.attachments[0].id, "and keeps the files, so forwarding it has them");
  assert.deepEqual(await mail.getOutboxMessages(), []);
}));

test("W4: a draft sent by its id takes the mail it answers along; without its subject, its text or a word about its files it is not sent", () => withMail(async (home, mail) => {
  const { draftId } = await mail.saveDraft({ ...letter, inReplyTo: "<q@example.test>", attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] });
  const people = { accountId: letter.accountId, to: letter.to, draftId };
  await assert.rejects(mail.sendMail({ ...people, subject: "Plan" }), { code: "DRAFT_INCOMPLETE" });
  await assert.rejects(mail.sendMail({ ...people, bodyText: "Hi" }), { code: "DRAFT_INCOMPLETE" });
  assert.equal(smtp.taken.length, 0);
  await assert.rejects(mail.sendMail({ ...people, subject: "Plan", bodyText: "Hi" }), (error) => error.code === "DRAFT_INCOMPLETE" && error.message.includes("a.txt"));
  const [draft, ...more] = await home.drafts(mail);
  assert.equal(more.length, 0, "the draft stays");
  assert.equal((await mail.sendMail({ ...people, subject: "Plan", bodyText: "Hi", attachments: draft.attachments })).success, true);
  const [{ raw, to }] = smtp.taken;
  assert.deepEqual(to, ["ana@example.test"], "people are only those that were named");
  assert.match(raw, /^In-Reply-To: <q@example\.test>$/mu);
  assert.match(raw, /filename="a\.txt"[\s\S]*aGk=/u);
}));

test("W4: files taken off on purpose stay off", () => withMail(async (home, mail) => {
  const { draftId } = await mail.saveDraft({ ...letter, attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] });
  assert.equal((await mail.sendMail({ ...letter, draftId, attachments: [] })).success, true);
  assert.doesNotMatch(smtp.taken[0].raw, /a\.txt/u);
}));

test("W5: text with a dot on its own line arrives whole, and a server that never answers QUIT has still taken the mail", () => withMail(async (home, mail) => {
  smtp.plan.silentQuit = true;
  assert.equal((await mail.sendMail(letter)).success, true);
  assert.equal(decoded(smtp.taken[0].raw), letter.bodyText);
}));

test("W6: without a connection the mail waits, is not in Sent, and goes out once when the connection is back", () => withMail(async (home, mail) => {
  const { smtpPort } = home.creds;
  home.creds.smtpPort = 1;
  const res = await mail.sendMail(letter);
  assert.deepEqual([res.success, res.queued, res.reason.code], [false, true, "OFFLINE"]);
  assert.equal((await home.sent(mail)).length, 0);
  const [item] = await mail.getOutboxMessages();
  assert.deepEqual([item.status, item.draft.subject], ["waiting", "Plan"]);
  assert.ok(Date.parse(item.createdAt) > 0 && item.reason.text);
  home.creds.smtpPort = smtpPort;
  await mail.flushOutbox();
  assert.equal(smtp.taken.length, 0, "not before its next try is due");
  await Promise.all([mail.flushOutbox({ now: true }), mail.flushOutbox({ now: true }), mail.retryOutbox({ id: item.id }), mail.retryOutbox()]);
  assert.equal(smtp.taken.length, 1);
  assert.equal((await home.sent(mail)).length, 1);
  assert.deepEqual(await mail.getOutboxMessages(), []);
}));

test("W7: Send pressed twice, also from two windows and after it was sent, sends one mail", () => withMail(async (home, mail) => {
  let release; smtp.plan.holdMessage = new Promise(r => { release = r; });
  const { draftId, revision } = await mail.saveDraft(letter);
  const both = [mail.sendMail({ ...letter, draftId, revision }), mail.sendMail({ ...letter, draftId, revision })];
  setTimeout(release, 50);
  assert.deepEqual((await Promise.all(both)).map(r => r.success), [true, true]);
  assert.equal((await mail.sendMail({ ...letter, draftId, revision })).alreadySent, true);
  assert.equal(smtp.taken.length, 1);
  const late = await mail.saveDraft({ ...letter, draftId, revision, bodyText: "written after Send" });
  assert.notEqual(late.draftId, draftId, "what is written later is a new mail, not a part of the sent one");
}));

test("W7: when the connection breaks after the mail was handed over it is asked about, never sent again by itself", () => withMail(async (home, mail) => {
  smtp.plan.dropAfterTaking = true;
  const res = await mail.sendMail(letter);
  assert.deepEqual([res.success, res.status, res.reason.code], [false, "uncertain", "UNKNOWN"]);
  smtp.plan = {};
  await mail.flushOutbox({ now: true });
  await mail.retryOutbox();
  const refused = await mail.retryOutbox({ id: res.outboxId });
  assert.equal(refused.code, "MAY_HAVE_ARRIVED");
  assert.equal(smtp.taken.length, 1);
  assert.equal((await mail.markOutboxSent(res.outboxId)).success, true);
  assert.equal((await home.sent(mail)).length, 1);
  assert.deepEqual(await mail.getOutboxMessages(), []);
}));

test("W7: taking a doubtful mail out fails half way, or the session ends there: it is still doubtful and not sent by Send all again", () => withMail(async (home, mail) => {
  smtp.plan.dropAfterTaking = true;
  const { outboxId } = await mail.sendMail(letter);
  smtp.plan = {};
  const { saveDraft, upsertMessage } = mail.storage;
  mail.storage.saveDraft = async () => { throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }); };
  await assert.rejects(mail.editOutboxMessage(outboxId));
  mail.storage.saveDraft = saveDraft;
  mail.storage.upsertMessage = async () => { throw new Error("database or disk is full"); };
  assert.equal((await mail.markOutboxSent(outboxId)).success, false);
  mail.storage.upsertMessage = upsertMessage;
  await mail.storage.sqliteDb.run("UPDATE mail_outbox SET status = 'editing'");
  const next = await home.start();
  assert.equal((await next.getOutboxMessages())[0].status, "uncertain");
  await next.retryOutbox();
  assert.equal(smtp.taken.length, 1);
}));

test("W7: a session that ends while sending finds the mail again and does not send it by itself", () => withMail(async (home, mail) => {
  let release; smtp.plan.holdMessage = new Promise(r => { release = r; });
  mail.outbox.answerMs = 30;
  const res = await mail.sendMail(letter);
  assert.equal(res.sending, true, "the page is told it is still going on");
  assert.equal((await mail.editOutboxMessage(res.outboxId)).code, "BEING_SENT");
  const next = await home.start();
  const [item] = await next.getOutboxMessages();
  assert.equal(item.status, "uncertain");
  await next.flushOutbox({ now: true });
  assert.equal(smtp.connections, 1);
  release();
  await mail.outbox.settle();
  assert.equal(smtp.taken.length, 1);
  await (await home.start()).getOutboxMessages();
}));

test("W6: a mail that was taken but could not be written down is not sent again", () => withMail(async (home, mail) => {
  const upsert = mail.storage.upsertMessage;
  mail.storage.upsertMessage = async () => { throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }); };
  assert.equal((await mail.sendMail({ ...letter, threadId: "th_1" })).success, true);
  mail.storage.upsertMessage = upsert;
  await mail.flushOutbox({ now: true });
  await mail.retryOutbox();
  assert.equal(smtp.taken.length, 1);
}));

test("W6: a refused address, a refused sign-in and a server that is busy each have their own reason", () => withMail(async (home, mail) => {
  const reasons = [];
  for (const plan of [{ refuse: "cy@example.test" }, { login: "535 no" }, { message: "451 later" }, { message: "552 too big" }, { sender: "550 no" }]) {
    smtp.plan = plan;
    const res = await mail.sendMail({ ...letter, subject: `Plan ${reasons.length}` });
    reasons.push([res.status, res.reason.code]);
    if (plan.refuse) assert.equal(res.reason.values.address, "cy@example.test");
  }
  assert.deepEqual(reasons, [["failed", "ADDRESS_REFUSED"], ["failed", "SIGN_IN"], ["waiting", "TEMPORARY"], ["failed", "TOO_LARGE"], ["failed", "REFUSED"]]);
  assert.equal(smtp.taken.length, 0, "with one address refused nobody gets it, so nobody is missed unnoticed");
  home.account = null;
  const [item] = await mail.getOutboxMessages();
  await mail.retryOutbox({ id: item.id });
  assert.ok((await mail.getOutboxMessages()).some(o => o.reason.code === "ACCOUNT_REMOVED"));
}));

test("W6: Edit makes it a draft again with everything in it; Delete puts it in Trash; neither is sent", () => withMail(async (home, mail) => {
  home.creds.smtpPort = 1;
  const attachments = [{ filename: "a.txt", contentType: "text/plain", dataBase64: "aGk=" }];
  const one = await mail.sendMail({ ...letter, attachments });
  const { draftId } = await mail.editOutboxMessage(one.outboxId);
  const draft = await mail.getMessage(draftId);
  assert.deepEqual([draft.flags.draft, draft.subject, draft.bcc[0].address, draft.attachments[0].filename, draft.attachments[0].missing], [true, "Plan", "bo@example.test", "a.txt", undefined]);
  const two = await mail.sendMail(letter);
  assert.deepEqual(await mail.discardOutboxMessage(two.outboxId), { success: true, discarded: two.outboxId });
  assert.equal((await mail.storage.listMessages({ virtualFolder: "trash" })).length, 1);
  home.creds.smtpPort = smtp.port;
  await mail.flushOutbox({ now: true });
  assert.equal(smtp.taken.length, 0);
  assert.equal((await mail.discardOutboxMessage("nope")).code, "NOT_FOUND");
}));

test("W5: with no room on the disk the mail is not sent and says so; its draft stays", () => withMail(async (home, mail) => {
  const draft = await mail.saveDraft(letter);
  const { page_count } = await mail.storage.sqliteDb.get("PRAGMA page_count");
  await mail.storage.sqliteDb.exec(`PRAGMA max_page_count = ${page_count}`);
  await assert.rejects(mail.sendMail({ ...letter, bodyText: "x".repeat(3_000_000), draftId: draft.draftId, revision: draft.revision }), { code: "NO_SPACE" });
  assert.equal(smtp.connections, 0);
  await mail.storage.sqliteDb.exec("PRAGMA max_page_count = 1000000");
  assert.equal((await home.drafts(mail)).length, 1);
}));

test("W4: a file that is not here stops the mail instead of being left out; a wrong address is refused before anything is sent", () => withMail(async (home, mail) => {
  const res = await mail.sendMail({ ...letter, attachments: [{ filename: "gone.pdf", sizeBytes: 5 }] });
  assert.deepEqual([res.reason.code, res.reason.values.file], ["ATTACHMENT_MISSING", "gone.pdf"]);
  await assert.rejects(mail.sendMail({ ...letter, to: ["Ana"] }), { code: "INVALID_ADDRESS" });
  await assert.rejects(mail.sendMail({ ...letter, to: [], cc: [], bcc: [] }), { code: "NO_RECIPIENT" });
  assert.equal(smtp.connections, 0);
}));

test("W7: text another window saved in the draft meanwhile stays a draft", () => withMail(async (home, mail) => {
  const mine = await mail.saveDraft(letter);
  await mail.saveDraft({ ...letter, draftId: mine.draftId, revision: mine.revision, bodyText: "theirs" });
  assert.equal((await mail.sendMail({ ...letter, draftId: mine.draftId, revision: mine.revision })).success, true);
  assert.deepEqual((await home.drafts(mail)).map(d => d.bodyText), ["theirs"]);
}));

test("W6: a mail that fails in the background is told once in the notifications", () => withMail(async (home, mail) => {
  home.creds.smtpPort = 1;
  await mail.sendMail(letter);
  assert.equal(home.notices.length, 0, "the page itself says it");
  home.creds.smtpPort = smtp.port; smtp.plan.login = "535 no";
  await mail.flushOutbox({ now: true });
  await mail.flushOutbox({ now: true });
  assert.equal(home.notices.length, 1);
  assert.match(home.notices[0].title, /Plan/u);
}));

test("W6: a queued mail of an earlier version leaves Sent, where it was wrongly shown, and is still sent", () => withMail(async (home, mail) => {
  await mail.sendMail(letter);
  await mail.storage.upsertMessage({ id: "msg_old", accountId: "acc_1", folderId: "sent", subject: "Old", bodyText: "x", to: [{ address: "ana@example.test" }] });
  await mail.storage.sqliteDb.run("INSERT INTO mail_outbox (id, account_id, draft_json, status, last_error, created_at, updated_at) VALUES ('msg_old', 'acc_1', ?, 'pending', 'connect ECONNREFUSED mail:587', '2026-12-01 10:00:00', '2026-12-01 10:00:00')", [JSON.stringify({ ...letter, subject: "Old" })]);
  await mail.storage.close();
  const next = await home.start();
  assert.deepEqual((await home.sent(next)).map(m => m.subject), ["Plan"]);
  assert.equal((await next.getOutboxMessages())[0].createdAt, "2026-12-01T10:00:00Z");
  await next.flushOutbox({ now: true });
  assert.equal(smtp.taken.length, 2);
}));

test("what a failure means for the mail: only one that can't have gone out is tried again by itself", () => {
  const status = (error) => sendFailure(Object.assign(new Error("x"), error)).status;
  assert.equal(status({ code: "ENOTFOUND" }), "waiting");
  assert.equal(status({ code: "ECONNRESET", deliveryUnknown: false }), "waiting");
  assert.equal(status({ code: "ECONNRESET" }), "uncertain", "a web service may have sent it");
  assert.equal(status({ code: "ETIMEDOUT", deliveryUnknown: true }), "uncertain");
  assert.equal(status({ status: 429 }), "waiting");
  assert.equal(status({ status: 502 }), "uncertain");
  assert.equal(status({ status: 400 }), "failed");
  assert.equal(status({ status: 401 }), "failed");
  assert.equal(status({ code: "certificate-not-trusted" }), "failed");
  assert.equal(status({}), "failed");
});
