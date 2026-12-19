// s07 on the default VM 2026-12-11: the Assistant could not attach files to an email ("I didn't attach the PDFs").
// A person's files go with "contacts message" by path; Mail reads them from their home only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { readPathAttachments, ATTACH_LIMITS } from "../src/server/services/UnifiedMailService.js";

const catalogue = await new AgentCatalogue().load();
const meera = { id: "c-meera", displayName: "Meera Vantoor", emails: [{ value: "meera@example.org" }] };
const readRpc = async (method, params) => {
  switch (method) {
    case "ContactsRpc.searchContacts": return [meera];
    case "ChatRpc.getSources": return [];
    case "MailRpc.getInboxes": return { accounts: [{ accountId: "m1", email: "owner@example.org" }] };
    case "ContactsRpc.getRoutes": return [{ channel: "email", address: "meera@example.org" }];
    case "ChatRpc.getConversations": return [{ id: "conv-1", contactId: "c-meera", sourceId: "wa_1" }];
    default: throw new Error(method);
  }
};

test("contacts message sends the files it is given by email, as paths, shell escapes undone", async () => {
  const registry = createCommandRegistry({ catalogue });
  const out = await registry.resolve({ cmd: "contacts message", args: { to: "Meera", text: "November's invoices, total INR 1,39,604.", attachments: ["~/Documents/Invoices/2026-11-02\\ Tealbrook\\ Fibre.pdf"] } }, { readRpc });
  assert.equal(out.ops?.[0]?.args.method, "MailRpc.sendMail", JSON.stringify(out));
  assert.deepEqual(out.ops[0].args.params.attachments, [{ path: "~/Documents/Invoices/2026-11-02 Tealbrook Fibre.pdf" }]);
  const chat = await registry.resolve({ cmd: "contacts message", args: { to: "Meera", text: "hi", via: "chat", attachments: ["~/a.pdf"] } }, { readRpc });
  assert.equal(chat.result?.code, "ATTACHMENTS_BY_EMAIL");
  const none = await registry.resolve({ cmd: "contacts message", args: { to: "Meera", text: "hi", via: "email" } }, { readRpc });
  assert.equal(none.ops[0].args.params.attachments, undefined);
});

test("Mail reads attachments by path from the home folder only, within its limits", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-mailatt-"));
  fs.mkdirSync(path.join(home, "Documents"));
  fs.writeFileSync(path.join(home, "Documents", "inv.pdf"), "%PDF-1.4 test");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "no");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(home, "link.txt"));
  const [att] = await readPathAttachments([{ path: "~/Documents/inv.pdf" }], { home });
  assert.equal(att.filename, "inv.pdf");
  assert.equal(att.contentType, "application/pdf");
  assert.equal(Buffer.from(att.dataBase64, "base64").toString(), "%PDF-1.4 test");
  await assert.rejects(readPathAttachments([{ path: path.join(outside, "secret.txt") }], { home }), { code: "ATTACHMENT_OUTSIDE_HOME" });
  await assert.rejects(readPathAttachments([{ path: "~/link.txt" }], { home }), { code: "ATTACHMENT_OUTSIDE_HOME" });
  await assert.rejects(readPathAttachments([{ path: "~/missing.pdf" }], { home }), { code: "ATTACHMENT_NOT_FOUND" });
  await assert.rejects(readPathAttachments([{ path: "~/Documents" }], { home }), { code: "ATTACHMENT_NOT_FILE" });
  await assert.rejects(readPathAttachments(Array.from({ length: ATTACH_LIMITS.files + 1 }, () => ({ path: "~/Documents/inv.pdf" })), { home }), { code: "TOO_MANY_ATTACHMENTS" });
  const given = [{ filename: "a.txt", dataBase64: "aGk=" }];
  assert.deepEqual(await readPathAttachments(given, { home }), given);
});

// s07 on the default VM 2026-12-11: the first Gmail send with a file failed "crypto.randomBytes is not a function" (the
// global crypto is Web Crypto) and the mail went to the outbox; the reply said it didn't go.
test("a Gmail message with a file is built and sent as multipart, its file in short base64 lines", async () => {
  const { default: GoogleProvider } = await import("../src/server/accounts/providers/GoogleProvider.js");
  const provider = Object.create(GoogleProvider.prototype);
  let sent = null;
  provider._httpPost = async (_url, body) => { sent = JSON.parse(body); return { id: "m1", threadId: "t1" }; };
  const data = Buffer.alloc(300, 7).toString("base64");
  const out = await provider.sendMessage({ accessToken: "x", email: "me@example.com" }, {
    to: [{ address: "meera@example.com" }], subject: "Invoices", bodyText: "Here they are.",
    attachments: [{ filename: "INV-001.pdf", contentType: "application/pdf", dataBase64: data }],
  });
  assert.equal(out.id, "m1");
  const mime = Buffer.from(sent.raw, "base64url").toString("utf8");
  assert.match(mime, /Content-Type: multipart\/mixed; boundary="====AppMage_Boundary_[0-9a-f]{16}===="/u);
  assert.match(mime, /filename="INV-001\.pdf"/u);
  const part = mime.split('filename="INV-001.pdf"')[1];
  const lines = part.split("\r\n").filter((l) => /^[A-Za-z0-9+/=]+$/u.test(l));
  assert.ok(lines.every((l) => l.length <= 76), "MIME lines stay short");
  assert.equal(lines.join(""), data);
});

test("a queued email can be discarded from the outbox; an unknown one says so", async () => {
  const { default: UnifiedMailService } = await import("../src/server/services/UnifiedMailService.js");
  const rows = new Map([["msg_1", { id: "msg_1" }]]);
  const svc = Object.create(UnifiedMailService.prototype);
  svc.storage = { sqliteDb: { prepare: (sql) => ({ get: async ([id]) => rows.get(id), run: async ([id]) => { if (sql.startsWith("DELETE")) rows.delete(id); } }) } };
  assert.deepEqual(await svc.discardOutboxMessage("msg_1"), { success: true, discarded: "msg_1" });
  assert.equal(rows.size, 0);
  assert.equal((await svc.discardOutboxMessage("msg_1")).code, "NOT_FOUND");
});
