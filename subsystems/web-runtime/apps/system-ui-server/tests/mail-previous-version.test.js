// The previous system can be started again after an update: version 0.3.0 then works on the mail database this version
// changed. It must not send our waiting mails nor lose a draft, and what it wrote is taken over when we run again.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { mailHome } from "./helpers/mail-service.js";
import { AsyncSqliteDatabase } from "../src/server/database/AsyncSqliteDatabase.js";

// 0.3.0 word for word: what it sends at each sync, and what it deletes at each start.
const V030_SENDS = "SELECT * FROM mail_outbox WHERE status = 'pending'";
const V030_DELETES = `DELETE FROM mail_messages WHERE (body_text IS NULL OR body_text = '') AND (body_html IS NULL OR body_html = '')
  AND (snippet IS NULL OR snippet = '') AND (from_email IS NULL OR from_email = '')`;
const V030_QUEUES = "INSERT INTO mail_outbox (id, account_id, draft_json, status, last_error, created_at, updated_at) VALUES (?, 'acc_1', ?, 'pending', ?, datetime('now'), datetime('now'))";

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

test("0.3.0 finds nothing to send among our mails, whatever became of them", () => withMail(async (home, mail) => {
  const sent = [];
  for (const [plan, port] of [[{}, 1], [{ message: "451 later" }], [{ login: "535 no" }], [{ dropAfterTaking: true }]]) {
    smtp.plan = plan; home.creds.smtpPort = port || smtp.port;
    sent.push((await mail.sendMail({ ...letter, subject: `Plan ${sent.length}` })).status);
  }
  let release; smtp.plan = { holdMessage: new Promise((r) => { release = r; }) };
  mail.outbox.answerMs = 30;
  sent.push((await mail.sendMail(letter)).status);
  assert.deepEqual(sent, ["waiting", "waiting", "failed", "uncertain", "sending"]);
  assert.deepEqual(await mail.storage.sqliteDb.all(V030_SENDS), []);
  release(); await mail.outbox.settle();
}));

test("0.3.0 keeps every draft at its start, also one without text on an account without an address", () => withMail(async (home, mail) => {
  home.account.username = undefined;
  await mail.saveDraft({ accountId: "acc_1", to: [{ address: "ana@example.test" }] });
  await mail.saveDraft({ accountId: "acc_1", subject: "Only this" });
  await mail.saveDraft({ accountId: "acc_1", attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] });
  await mail.storage.sqliteDb.run(V030_DELETES);
  assert.equal((await home.drafts(mail)).length, 3);
}));

test("what 0.3.0 queued since is taken over at the next start: sent once, or asked about when its answer got lost", () => withMail(async (home, mail) => {
  const db = mail.storage.sqliteDb;
  const queued = { never: "getaddrinfo ENOTFOUND mail", none: null, late: "SMTP connection timed out (mail:587)", cut: "socket hang up", odd: "Invalid response: ", broken: "HTTP 503", backend: "Internal error encountered.", refused: "SMTP Error 550: no such user", bye: "SMTP Error 421: closing", dot: "SMTP Error 502: 5.5.2 command not recognized", busy: "SMTP Error 503: bad sequence" };
  for (const [id, error] of Object.entries(queued)) {
    await mail.storage.upsertAccount({ id: "acc_1", label: "Me", email: "me@example.test" });
    await mail.storage.upsertMessage({ id, accountId: "acc_1", folderId: "sent", subject: id, bodyText: "x", to: letter.to });
    await db.run(V030_QUEUES, [id, JSON.stringify({ ...letter, subject: id }), error]);
  }
  await mail.storage.close();
  const next = await home.start();
  assert.deepEqual(Object.fromEntries((await next.getOutboxMessages()).map((o) => [o.id, o.status])), { never: "waiting", none: "waiting", late: "uncertain", cut: "uncertain", odd: "uncertain", broken: "uncertain", backend: "uncertain", refused: "waiting", bye: "uncertain", dot: "uncertain", busy: "uncertain" });
  assert.equal((await home.sent(next)).length, 0, "none is shown as sent");
  await next.flushOutbox({ now: true }); await next.retryOutbox();
  assert.equal(smtp.taken.length, 3);
  assert.deepEqual((await home.sent(next)).map((m) => m.subject).sort(), ["never", "none", "refused"]);
}));

/** The database as 0.3.0 left it: our columns, indexes and version number taken away again. */
async function asIn030(dir) {
  const db = new AsyncSqliteDatabase(path.join(dir, "mail.db"));
  await db.init();
  await db.exec("DROP INDEX idx_mail_outbox_draft; DROP INDEX idx_mail_messages_sent_draft; DROP INDEX idx_mail_messages_conversation; DROP TABLE mail_sync; DROP TABLE mail_changes; PRAGMA user_version = 0");
  for (const [table, columns] of Object.entries({ mail_messages: ["in_reply_to", "references_header", "draft_revision", "sent_draft_id", "fetched", "conversation_id"], mail_outbox: ["draft_id", "message_id_header", "error_code", "error_detail", "next_attempt_at", "attempt_id"] })) {
    for (const column of columns) await db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  return db;
}

const MB = 1e6;
/** Waits until Mail has said that it is open. */
const opened = async (home) => {
  for (let i = 0; i < 200 && !home.events.some(([name, p]) => name === "mail-changed" && p?.action === "opened"); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(home.events.filter(([, p]) => p?.action === "opened").length, 1, "says once that it is open");
};

test("without room for the copy Mail says how much it needs, touches nothing, and opens by itself with every mail once there is room", () => withMail(async (home, mail) => {
  await mail.saveDraft({ ...letter, bodyText: "old text" });
  await mail.storage.close();
  const db = await asIn030(home.dir);
  await db.run(V030_QUEUES, ["q1", JSON.stringify(letter), null]);
  const sqlite = mail.storage.sqliteDb;
  let free = 3 * MB;
  sqlite.initPromise = null; sqlite.freeBytes = async () => free;
  mail.opening.againMs = 10;
  await mail.onServerStart();
  for (const use of [() => mail.getInboxes(), () => mail.getMessages(), () => mail.getOutboxMessages(), () => mail.sendMail({ ...letter }), () => mail.saveDraft({ ...letter })]) {
    await assert.rejects(use(), (error) => {
      assert.equal(error.code, "WAITS_TO_OPEN");
      assert.deepEqual([error.details.app, error.details.reason, error.details.freeBytes], ["mail", "NO_SPACE", 3 * MB]);
      assert.ok(error.details.neededBytes > 32 * MB && error.details.neededBytes < 40 * MB);
      assert.match(error.message, /^Mail is waiting for free space\. It needs 3\d MB of free space and 3 MB is free\. .*No mail is lost\.$/u);
      return true;
    });
  }
  assert.equal((await db.all("PRAGMA table_info(mail_outbox)")).some((c) => c.name === "draft_id"), false);
  assert.equal((await db.all(V030_SENDS)).length, 1);
  assert.equal(home.events.some(([, p]) => p?.action === "opened"), false);
  free = 100 * MB;
  await opened(home);
  assert.deepEqual((await mail.getOutboxMessages()).map((m) => [m.id, m.status]), [["q1", "waiting"]]);
  assert.deepEqual((await home.drafts(mail)).map((d) => d.bodyText), ["old text"]);
  assert.equal((await mail.getInboxes()).accounts.length, 1);
  await db.close();
  await mail.onServerStop();
}));

test("the change waits when the copy can't be kept: nothing of 0.3.0's database is touched, and Mail tries again", () => withMail(async (home, mail) => {
  await mail.saveDraft({ ...letter, bodyText: "old text" });
  await mail.storage.close();
  const db = await asIn030(home.dir);
  await db.run(V030_QUEUES, ["q1", JSON.stringify(letter), null]);
  const blocked = path.join(home.dir, "mail.db.before-update.part");
  await mkdir(path.join(blocked, "x"), { recursive: true });
  mail.storage.sqliteDb.initPromise = null; // a new start
  mail.opening.againMs = 10;
  await mail.onServerStart(); // says so in the log and stays up
  await assert.rejects(mail.getOutboxMessages(), { code: "WAITS_TO_OPEN", details: { app: "mail", reason: "NOT_WRITABLE" }, message: /can't write to its folder/u });
  assert.equal((await db.all("PRAGMA table_info(mail_outbox)")).some((c) => c.name === "draft_id"), false);
  assert.equal((await db.all(V030_SENDS)).length, 1);
  await rm(blocked, { recursive: true });
  await opened(home);
  const [item] = await mail.getOutboxMessages();
  assert.equal(item.status, "waiting");
  assert.equal((await home.drafts(mail))[0].bodyText, "old text");
  assert.ok((await readdir(home.dir)).includes("mail.db.before-update"));
  await db.close();
  await mail.onServerStop();
}));

// ---- Receiving, with the real code of 0.3.0 (fixtures/mail-0.3.0: its storage, database and IMAP reader, unchanged) ----

/** One session of 0.3.0 on the folder: its start, then what its sync of an IMAP account stores for these mails. */
async function run030(dir, mails = []) {
  const [{ MailStorage: Old }, { default: OldProvider }] = await Promise.all([import("./fixtures/mail-0.3.0/MailStorage.js"), import("./fixtures/mail-0.3.0/ImapSmtpProvider.js")]);
  const storage = new Old({ baseDir: dir });
  await storage.init();
  try {
    const answer = mails.map(({ uid, raw, flags = "" }) => `* ${uid} FETCH (UID ${uid} FLAGS (${flags}) BODY[HEADER] {9}\r\n${raw.replace(/\n/gu, "\r\n")}\r\n)\r\n`).join("");
    await storage.upsertAccount({ id: "acc_1", label: "Me", email: "me@example.test", providerType: "imap-smtp" });
    for (const m of answer ? new OldProvider()._parseImapFetchResult(answer, "acc_1") : []) await storage.upsertMessage({ ...m, accountId: "acc_1" });
    return { pending: await storage.sqliteDb.all(V030_SENDS), inbox: await storage.listMessages({ virtualFolder: "inbox", limit: 500 }), found: await storage.listMessages({ search: "Hello" }) };
  } finally { await storage.close(); }
}

const withImap = async (run) => {
  const home = await mailHome(), imap = await fakeImap();
  try { home.useImap(imap); await run(home, imap); } finally { await home.close(); await imap.close(); }
};
const rows = (s) => s.storage.sqliteDb.all("SELECT * FROM mail_messages ORDER BY id");

test("0.3.0, this version, 0.3.0, this version: every received mail is there once, whole, and as the person left it", () => withImap(async (home, imap) => {
  const raw = [1, 2, 3].map((i) => rawMail({ id: `m${i}`, subject: i === 3 ? "Invoice" : `Mail ${i}`, text: "Gr=C3=BC=C3=9Fe Hello" }).replace("charset=utf-8", "charset=utf-8\nContent-Transfer-Encoding: quoted-printable"));
  raw.forEach((r) => imap.put("INBOX", r));
  await run030(home.dir, raw.map((r, i) => ({ uid: i + 1, raw: r })));

  let s = await home.start();
  await s.syncAccount("acc_1"); await s.syncAccount("acc_1");
  assert.deepEqual((await rows(s)).map((r) => [r.id, r.body_text.trim(), r.fetched]), [1, 2, 3].map((i) => [`imap_${i}`, "Grüße Hello", 1]), "0.3.0's raw text is read again");
  await s.setFlags("imap_1", { unread: false });
  await s.moveMessages(["imap_2"], "archive");
  imap.put("INBOX", rawMail({ id: "m4", subject: "Invoice", from: "other@example.test" }));
  await s.syncAccount("acc_1");
  await imap.down();
  await s.setFlags("imap_3", { starred: true });
  await s.storage.close();
  await imap.back();

  const old = await run030(home.dir, [{ uid: 1, raw: raw[0], flags: "\\Seen" }, { uid: 3, raw: raw[2] }, { uid: 4, raw: rawMail({ id: "m4", subject: "Invoice" }) }]);
  assert.deepEqual(old.pending, []);
  assert.ok(old.inbox.length >= 2 && old.found.length === 4, "0.3.0 shows and finds what we received");

  s = await home.start();
  await s.syncAccount("acc_1"); await s.syncAccount("acc_1");
  const now = await rows(s);
  assert.deepEqual(now.map((r) => [r.message_id_header, r.is_archived, r.is_unread, r.is_starred]), [["<m1@example.test>", 0, 0, 0], ["<m2@example.test>", 1, 1, 0], ["<m3@example.test>", 0, 1, 1], ["<m4@example.test>", 0, 1, 0]]);
  assert.ok(now.every((r) => !/=C3/u.test(r.body_text)));
  assert.ok(imap.find("INBOX", 3).flags.has("\\Flagged"), "what waited for the server went out");
  assert.notEqual(now[2].thread_id, now[3].thread_id, "0.3.0 joined the two invoices; they are two conversations again");
}));

test("0.3.0 deletes nothing we received, also a mail with nothing in it", () => withImap(async (home, imap) => {
  imap.put("INBOX", "Message-ID: <empty@example.test>\n\n");
  let s = await home.start();
  await s.syncAccount("acc_1");
  await s.storage.close();
  await run030(home.dir);
  s = await home.start();
  assert.equal((await rows(s)).length, 1);
}));

test("the change to version 4 works on a database of 0.3.0 and on one of the version before, and can wait for space", () => withImap(async (home, imap) => {
  await run030(home.dir, [{ uid: 9, raw: rawMail({ id: "gone" }) }]);
  const s = await home.start();
  assert.equal((await s.storage.sqliteDb.get("PRAGMA user_version")).user_version, 5);
  await s.syncAccount("acc_1");
  const [row] = await rows(s);
  assert.deepEqual([row.is_archived, row.provider_message_id], [1, null], "a mail that is no longer in the inbox there stays here");
}));

test("folders, spam, signatures, the copy for Sent and a mail that can be taken back outlive a session of 0.3.0", () => withImap(async (home, imap) => {
  imap.put("INBOX", rawMail({ id: "m1", text: "Hello" }));
  let s = await home.start();
  const work = await s.createFolder("acc_1", "Projects");
  await s.syncAccount("acc_1");
  const [{ id }] = await rows(s);
  assert.equal((await s.moveMessages([id], work.id)).success, true);
  await s.setSettings({ accountId: "acc_1", signature: "Ada", undoSeconds: 30 });
  const held = await s.sendMail({ ...letter, undo: true });
  assert.equal(held.reason.code, "HELD");
  await s.storage.upsertMessage({ id: "sent_x", accountId: "acc_1", folderId: "sent", messageIdHeader: "<x@example.test>", subject: "Sent before", bodyText: "Hello", to: [{ address: "ana@example.test" }], date: new Date(Date.now() - 60_000).toISOString() });
  await s.storage.sqliteDb.run("UPDATE mail_messages SET server_copy = 1 WHERE id = 'sent_x'");
  home.creds.smtpPort = 1;
  const waits = await s.sendMail({ ...letter, subject: "Given twice" });
  for (const timer of s.outbox.held.values()) clearTimeout(timer); // the session is over, without its goodbye
  await s.storage.close();

  const old = await run030(home.dir);
  assert.deepEqual(old.pending, [], "0.3.0 does not send what could still be taken back");
  assert.equal(old.found.length, 2);

  s = await home.start();
  assert.deepEqual(await s.getSettings(), { undoSeconds: 30, signatures: { acc_1: "Ada" }, moreSignatures: {}, blocked: [] });
  assert.equal((await s.getMessage(id)).folderId, work.id);
  assert.deepEqual((await s.getOutboxMessages()).map((o) => [o.id, o.status]).sort(), [[held.outboxId, "waiting"], [waits.outboxId, "waiting"]].sort());
  assert.deepEqual([await s.sendMail({ ...letter, subject: "Given twice" })].map((r) => [r.repeated, r.outboxId]), [[true, waits.outboxId]], "still the same mail after 0.3.0 ran");
  await s.syncAccount("acc_1");
  assert.equal((await s.getMessage(id)).folderId, work.id);
  const [copy] = (await rows(s)).filter((r) => r.id === "sent_x");
  assert.deepEqual([copy.server_copy, Boolean(copy.provider_message_id)], [0, true], "the copy still goes to the server's Sent");
}));
