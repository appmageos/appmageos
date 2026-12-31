// Mail usage.md W1-W3 on the session server: one draft per mail, whole, on the disk, and never overwritten by another window.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { withMail } from "./helpers/mail-service.js";
import { MailStorage } from "../src/server/mail/MailStorage.js";

const letter = { accountId: "acc_1", to: [{ address: "ana@example.test" }], cc: [{ address: "cy@example.test" }], bcc: [{ address: "bo@example.test" }], subject: "Plan", bodyHtml: "<p>Hi</p>", bodyText: "Hi", inReplyTo: "<q@example.test>", references: "<p@example.test> <q@example.test>", threadId: "th_x" };
const file = (text) => ({ filename: "plan.txt", contentType: "text/plain", dataBase64: Buffer.from(text).toString("base64") });

test("W1: saving again keeps one draft, and everything in it comes back after a restart", () => withMail(async (home) => {
  let mail = await home.start();
  const first = await mail.saveDraft({ ...letter, attachments: [file("the plan")] });
  const second = await mail.saveDraft({ ...letter, subject: "Plan B", draftId: first.draftId, revision: first.revision, attachments: first.attachments });
  assert.equal(second.draftId, first.draftId);
  await mail.storage.close();
  mail = await home.start();
  const [draft, ...more] = await home.drafts(mail);
  assert.equal(more.length, 0);
  assert.deepEqual([draft.subject, draft.inReplyTo, draft.references, draft.threadId, draft.revision], ["Plan B", letter.inReplyTo, letter.references, "th_x", 2]);
  assert.deepEqual([draft.to, draft.cc, draft.bcc].map(l => l[0].address), ["ana@example.test", "cy@example.test", "bo@example.test"]);
  const read = await mail.readAttachment({ messageId: draft.id, index: 0 });
  assert.equal(Buffer.from(read.contentBase64, "base64").toString(), "the plan");
}));

test("W1: a draft of a person, a subject or a file alone survives a start; two with one subject stay two; an empty one is none", () => withMail(async (home) => {
  let mail = await home.start();
  assert.equal(await mail.saveDraft({ accountId: "acc_1", bodyHtml: "<p></p>" }), null);
  await mail.saveDraft({ accountId: "acc_1", bcc: [{ address: "bo@example.test" }] });
  await mail.saveDraft({ accountId: "acc_1", attachments: [file("x")] });
  await mail.saveDraft({ accountId: "acc_1", subject: "Same", bodyText: "one" });
  await mail.saveDraft({ accountId: "acc_1", subject: "Same", bodyText: "two" });
  await mail.storage.close();
  mail = await home.start();
  assert.equal((await home.drafts(mail)).length, 4);
}));

test("W3: two windows on one draft: the second text is kept as its own draft, neither is overwritten", () => withMail(async (home) => {
  const mail = await home.start();
  const opened = await mail.saveDraft({ ...letter, bodyText: "start" });
  const same = { ...letter, draftId: opened.draftId, revision: opened.revision };
  const [a, b] = await Promise.all([mail.saveDraft({ ...same, bodyText: "from A" }), mail.saveDraft({ ...same, bodyText: "from B" })]);
  assert.deepEqual([a.conflict, b.conflict], [false, true]);
  assert.deepEqual((await home.drafts(mail)).map(d => d.bodyText).sort(), ["from A", "from B"]);
}));

test("W1: a full disk and a folder without permission are said in plain words, and the draft before stays whole", () => withMail(async (home) => {
  const mail = await home.start();
  const saved = await mail.saveDraft({ ...letter, bodyText: "safe" });
  const { page_count } = await mail.storage.sqliteDb.get("PRAGMA page_count");
  await mail.storage.sqliteDb.exec(`PRAGMA max_page_count = ${page_count}`);
  const next = { ...letter, draftId: saved.draftId, revision: saved.revision, bodyText: "x".repeat(3_000_000) };
  await assert.rejects(mail.saveDraft(next), { code: "NO_SPACE", message: "There is no space left on the disk, so the draft is not saved." });
  await mail.storage.sqliteDb.exec("PRAGMA max_page_count = 1000000");
  assert.equal((await mail.storage.sqliteDb.get("SELECT body_text FROM mail_messages WHERE id = ?", [saved.draftId])).body_text, "safe");
  assert.equal((await mail.saveDraft(next)).conflict, false, "the same save works once there is room");

  const folder = mail.storage.attachments.directory;
  await chmod(folder, 0o500);
  try { await assert.rejects(mail.saveDraft({ ...letter, attachments: [file("y")] }), { code: "NOT_WRITABLE" }); }
  finally { await chmod(folder, 0o700); }
}));

test("W1: a file comes in pieces, is stored once, and is removed a day after no mail names it", () => withMail(async (home) => {
  const mail = await home.start();
  const bytes = Buffer.alloc(3_000_000, "abc");
  const upload = await mail.beginAttachment({ sizeBytes: bytes.length, filename: "big.bin" });
  for (let index = 0, at = 0; at < bytes.length; index += 1, at += 1_000_000) {
    const piece = bytes.subarray(at, at + 1_000_000);
    await mail.appendAttachment({ uploadId: upload.uploadId, index, contentBase64: piece.toString("base64"), chunkSha256: `sha256:${createHash("sha256").update(piece).digest("hex")}` });
  }
  const { id } = await mail.finishAttachment({ uploadId: upload.uploadId, sizeBytes: bytes.length });
  let draft = await mail.saveDraft({ ...letter, attachments: [{ id, filename: "big.bin" }] });
  draft = await mail.saveDraft({ ...letter, draftId: draft.draftId, revision: draft.revision, attachments: draft.attachments });
  const folder = mail.storage.attachments.directory;
  assert.deepEqual((await readdir(folder)).sort(), [id, `${id}.name`]);
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  await utimes(path.join(folder, id), old, old);
  await mail.storage.attachments.sweep(await mail.storage.usedAttachmentIds());
  assert.deepEqual((await readdir(folder)).sort(), [id, `${id}.name`], "a file of a draft stays however old");
  await mail.saveDraft({ ...letter, draftId: draft.draftId, revision: draft.revision, attachments: [] });
  await mail.storage.attachments.sweep(await mail.storage.usedAttachmentIds());
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(mail.beginAttachment({ sizeBytes: 21 * 1024 * 1024 }), { code: "ATTACHMENTS_TOO_LARGE" });
}));

test("W3: deleting a conversation for good leaves an unfinished answer in it alone", () => withMail(async (home) => {
  const mail = await home.start();
  await mail.saveDraft({ ...letter });
  await mail.storage.upsertMessage({ id: "in_1", accountId: "acc_1", threadId: "th_x", folderId: "inbox", from: { address: "ana@example.test" }, subject: "Plan", bodyText: "q", flags: { trashed: true } });
  await mail.deleteThread("th_x", true, ["in_1"]);
  assert.equal(await mail.getMessage("in_1"), null);
  assert.equal((await home.drafts(mail)).length, 1);
}));

test("W1: a mail folder of an earlier version opens, and its drafts lose the made-up subject", async () => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR || "/tmp", "mail-old-"));
  try {
    const storage = new MailStorage({ baseDir: dir });
    await storage.init();
    await storage.upsertAccount({ id: "acc_1", label: "Me", email: "me@example.test" });
    const db = storage.sqliteDb;
    await db.exec("DROP INDEX IF EXISTS idx_mail_messages_sent_draft");
    for (const column of ["in_reply_to", "references_header", "draft_revision", "sent_draft_id"]) await db.exec(`ALTER TABLE mail_messages DROP COLUMN ${column}`);
    await db.run("INSERT INTO mail_messages (id, account_id, folder_id, thread_id, from_name, from_email, subject, body_text, to_json, date, is_draft, created_at, updated_at) VALUES ('draft_1', 'acc_1', 'drafts', 't', 'Me', 'me@example.test', '(Draft)', 'old text', '[]', '2026-01-01', 1, '2026-01-01', '2026-01-01')");
    await storage.close();
    const again = new MailStorage({ baseDir: dir });
    await again.init();
    const [draft] = await again.listMessages({ virtualFolder: "drafts" });
    assert.deepEqual([draft.subject, draft.bodyText, draft.revision], ["", "old text", 0]);
    await again.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
