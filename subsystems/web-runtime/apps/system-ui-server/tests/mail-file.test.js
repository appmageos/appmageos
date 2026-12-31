// Mails as files (Mail usage.md R15): saved whole, and read without trusting them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { ownPictures, readMailFile } from "../src/server/mail/mailFile.js";

const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const eml = (lines, end = "\r\n") => Buffer.from(lines.join(end), "latin1");
const WHOLE = eml(["From: =?utf-8?B?w4Rubg==?= <ann@example.test>", "To: me@example.test", "Subject: Plan", "Date: Tue, 02 Jan 2024 10:00:00 +0000", 'Content-Type: multipart/mixed; boundary="out"', "", "preamble", "--out",
  'Content-Type: multipart/alternative; boundary="out2"', "", "--out2", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "Gr=FC=DFe", "--out2", "Content-Type: text/html", "", '<p>Hi</p><img src="cid:p1">', "--out2--",
  "--out", "Content-Type: image/png", "Content-ID: <p1>", "Content-Transfer-Encoding: base64", "", "UE5H", "--out", 'Content-Type: application/pdf; name="x"', "Content-Disposition: attachment; filename=\"../../a.pdf\"", "Content-Transfer-Encoding: base64", "", "UERG", "--out",
  "Content-Type: message/rfc822", "", "Subject: inner", "", "--not a boundary of ours", "--out--", "epilogue"]);

test("a mail file is read: people, text in its alphabet, files, and the pictures of its text", () => {
  for (const bytes of [WHOLE, Buffer.from(WHOLE.toString("latin1").replace(/\r\n/gu, "\n"), "latin1"), Buffer.concat([Buffer.from("From ann Tue Jan 2\n"), WHOLE])]) {
    const { mail, files } = readMailFile(bytes);
    assert.deepEqual([mail.from, mail.subject, mail.date, mail.bodyText], [{ name: "Änn", address: "ann@example.test" }, "Plan", "2024-01-02T10:00:00.000Z", "Grüße"]);
    assert.match(mail.bodyHtml, /cid:p1/u);
    assert.deepEqual(files.map((f) => [f.filename, f.contentType, f.bytes.toString().slice(0, 14)]), [["attachment.png", "image/png", "PNG"], ["../../a.pdf", "application/pdf", "PDF"], ["message.eml", "message/rfc822", "Subject: inner"]]);
    assert.deepEqual(ownPictures(files), { p1: "data:image/png;base64,UE5H" });
  }
});

test("nonsense never throws and never runs away", () => {
  assert.equal(readMailFile(Buffer.from("just some text\n\nmore")), null);
  assert.equal(readMailFile(Buffer.alloc(0)), null);
  assert.equal(readMailFile(eml(["Subject: x", "Content-Type: multipart/mixed; boundary=b", "", "--b", "", "cut off"])).mail.bodyText, "cut off");
  assert.equal(readMailFile(eml(["Subject: no date", "", "t"])).mail.date, null);
  let deep = "Subject: in\r\n\r\nend";
  for (let i = 0; i < 200; i += 1) deep = `Subject: s\r\nContent-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${deep}\r\n--b${i}--`;
  assert.ok(readMailFile(Buffer.from(deep)));
  const many = `Subject: s\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${"--b\r\nContent-Type: a/b\r\n\r\nx\r\n".repeat(20_000)}--b--`, from = Date.now();
  assert.ok(readMailFile(Buffer.from(many)).files.length <= 500);
  assert.ok(Date.now() - from < 5000);
});

test("R15: a received mail is saved exactly as the server has it, a second time beside the first; it opens again", () => withMail(async (home) => {
  const imap = await fakeImap({ folders: STANDARD });
  try {
    home.useImap(imap);
    const s = await home.start(); s.homeDir = path.join(home.dir, "home"); await mkdir(s.homeDir);
    imap.put("INBOX", WHOLE);
    await s.syncAccount("acc_1");
    const [{ id }] = await home.inbox(s);
    const first = await s.saveMail({ messageId: id }), second = await s.saveMail({ messageId: id });
    assert.deepEqual([first.name, second.name], ["Plan.eml", "Plan (1).eml"]);
    assert.deepEqual(await readFile(first.path), WHOLE);
    const opened = await s.readMailFile({ path: first.path });
    assert.deepEqual([opened.subject, opened.name, opened.attachments.map((a) => Object.hasOwn(a, "bytes")), (await home.inbox(s)).length], ["Plan", "Plan.eml", [false, false, false], 1]);
    const file = await s.saveMailFileAttachment({ path: first.path, index: 1 });
    assert.deepEqual([file.name, path.dirname(file.path), (await readFile(file.path)).toString()], ["a.pdf", path.dirname(first.path), "PDF"], "its name says no folder");
  } finally { await imap.close(); }
}));

test("R15: a mail that is only here is written out; what is no mail or gone is said in plain words", () => withMail(async (home) => {
  const s = await home.start(); s.homeDir = home.dir;
  const { draftId } = await s.saveDraft({ accountId: "acc_1", to: ["bob@example.test"], subject: "a/b: Draft", bodyText: "Text", attachments: [{ filename: "n.txt", contentType: "text/plain", dataBase64: Buffer.from("note").toString("base64") }] });
  const saved = await s.saveMail({ messageId: draftId });
  assert.equal(path.dirname(path.dirname(saved.path)), home.dir);
  const again = await s.readMailFile({ path: saved.path });
  assert.deepEqual([again.subject, again.bodyText.trim(), again.attachments.map((a) => a.filename)], ["a/b: Draft", "Text", ["n.txt"]]);
  await writeFile(path.join(home.dir, "no.eml"), "hello");
  await assert.rejects(s.readMailFile({ path: path.join(home.dir, "no.eml") }), { code: "MAIL_FILE_NOT_MAIL" });
  await assert.rejects(s.readMailFile({ path: path.join(home.dir, "gone.eml") }), { code: "MAIL_FILE_NOT_FOUND" });
  await assert.rejects(s.readMailFile({ path: home.dir }), { code: "MAIL_FILE_UNREADABLE" });
  await assert.rejects(s.saveMail({ messageId: "none" }), { code: "MAIL_GONE" });
}));
