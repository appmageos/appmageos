// The text of a mail as it is sent: readable in every alphabet, no smuggled header lines, no hidden person shown.
import test from "node:test";
import assert from "node:assert/strict";
import { buildMimeMessage, mailbox } from "../src/server/mail/mimeMessage.js";
import { fakeMicrosoft } from "./helpers/fake-microsoft.js";
import MicrosoftProvider from "../src/server/accounts/providers/MicrosoftProvider.js";

const words = (text) => text.replace(/\r\n\s/gu, " ").replace(/\?=\s+=\?/gu, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/gu, (_, b) => Buffer.from(b, "base64").toString());
const draft = { from: "me@example.test", to: [{ name: "Ána", address: "ana@example.test" }], bcc: ["bo@example.test"], subject: "மின்னஞ்சல் ".repeat(8).trim(), bodyText: "x".repeat(5000) };

test("names, subjects and file names in any language are encoded; lines stay short", () => {
  const { raw } = buildMimeMessage({ ...draft, attachments: [{ filename: "résumé \"1\".pdf", contentType: "application/pdf", dataBase64: "aGk=" }] });
  assert.ok(raw.split("\r\n").every(l => l.length <= 200 && /^[\x20-\x7e]*$/u.test(l)));
  assert.match(words(raw), new RegExp(`^Subject: ${draft.subject}$`, "mu"));
  assert.match(words(raw), /^To: Ána <ana@example\.test>$/mu);
  assert.match(raw, /filename\*=UTF-8''r%C3%A9sum%C3%A9%20%221%22\.pdf/u);
});

test("Bcc is written only for the services that remove it", () => {
  assert.doesNotMatch(buildMimeMessage(draft).raw, /bo@example/u);
  assert.match(buildMimeMessage(draft, { includeBcc: true }).raw, /^Bcc: bo@example\.test$/mu);
});

test("a line break in a subject or a name can't add a header; ids of our own database are not sent as Message-IDs", () => {
  assert.throws(() => buildMimeMessage({ ...draft, subject: "a\r\nBcc: x@example.test" }), /line break/u);
  assert.throws(() => buildMimeMessage({ ...draft, to: [{ name: "a\nb", address: "a@example.test" }] }), /line break/u);
  const { raw } = buildMimeMessage({ ...draft, inReplyTo: "gmsg_1", references: "gmsg_1 a@b <c@d>" });
  assert.doesNotMatch(raw, /gmsg_1|In-Reply-To/u);
  assert.match(raw, /^References: <a@b>\r\n <c@d>$/mu);
});

test("a person is understood in each form", () => {
  assert.deepEqual(mailbox("Ana B <a@b>"), { name: "Ana B", address: "a@b" });
  assert.deepEqual(mailbox({ email: "a@b", name: "a@b" }), { name: "", address: "a@b" });
});

test("Outlook: the mail goes with the sign-in, files and Cc, and an empty answer counts as sent", async () => {
  const ms = await fakeMicrosoft();
  try {
    ms.route("POST", /^me\/messages$/u, () => ({ status: 201, json: { id: "d/1", bccRecipients: [{ emailAddress: { address: "bo@example.test" } }] } }));
    ms.route("POST", /^me\/messages\/d\/1\/attachments$/u, () => ({ status: 201, json: {} }));
    ms.route("POST", /^me\/messages\/d\/1\/send$/u, () => ({ status: 202 }));
    await ms.connect(new MicrosoftProvider()).sendMessage(ms.credentials(), { ...draft, cc: ["cy@example.test"], attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] });
    const [sent, file, last] = ms.requests;
    assert.equal(sent.headers["content-type"], "text/plain");
    assert.match(Buffer.from(sent.text, "base64").toString(), /^Cc: cy@example\.test$/mu);
    assert.deepEqual([file.json.name, file.json.contentBytes, last.place], ["a.txt", "aGk=", "me/messages/d/1/send"]);
  } finally { await ms.close(); }
});
