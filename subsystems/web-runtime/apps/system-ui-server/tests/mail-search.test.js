// What can be asked in the search field (Mail usage.md R7), here and on the mail server, with the real service and storage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { fakeGmail } from "./helpers/fake-gmail.js";

const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const withImap = (run) => withMail(async (home) => {
  const imap = await fakeImap({ folders: { ...STANDARD, "Big Project": "" } });
  try { home.useImap(imap); await run(home, imap, await home.start()); } finally { await imap.close(); }
});
const withFile = (id, subject, filename, bytes = 10) => Buffer.from([`Message-ID: <${id}@example.test>`, "From: Bob <bob@example.test>", "To: me@example.test", "Cc: Cleo <cleo@example.test>", `Subject: ${subject}`,
  `Date: ${new Date(Date.now() - 60_000).toUTCString()}`, 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "see the file", "--b", `Content-Type: application/pdf; name="${filename}"`,
  `Content-Disposition: attachment; filename="${filename}"`, "", "x".repeat(bytes), "--b--", ""].join("\r\n"));
const subjects = async (s, search, rest = {}) => (await s.searchMail({ search, ...rest })).messages.map((m) => m.subject).sort();

test("R7: files, names of files, sizes, copies, places and a minus, on a server that can't search for files", () => withImap(async (home, imap, s) => {
  s.sync.keep = { mails: 1, days: 0, round: 1 };
  imap.put("INBOX", withFile("plan", "Plan", "Boiler plan.pdf", 3000));
  imap.put("INBOX", withFile("bill", "Bill", "invoice_7.pdf"));
  imap.put("Big Project", rawMail({ id: "own", subject: "In my folder" }));
  imap.put("Trash", rawMail({ id: "old", subject: "Thrown away" }));
  for (let i = 0; i < 60; i += 1) imap.put("INBOX", rawMail({ id: `n${i}`, subject: "Plain" }));
  await s.syncAccount("acc_1");
  const found = await s.searchMail({ search: "has:attachment", virtualFolder: "inbox" });
  assert.deepEqual([found.messages.map((m) => m.subject).sort(), found.complete, found.more], [["Bill", "Plan"], true, true], "a mail without a file is not shown, whatever the server said");
  assert.deepEqual(await subjects(s, 'filename:"boiler plan"'), ["Plan"]);
  assert.deepEqual(await subjects(s, "filename:invoice_7"), ["Bill"], "_ is a character, not any character");
  assert.deepEqual(await subjects(s, "filename:_ -filename:invoice"), []);
  assert.deepEqual(await subjects(s, "larger:2k -in:trash"), ["Plan"]);
  assert.deepEqual(await subjects(s, "cc:cleo -subject:plan"), ["Bill"]);
  assert.deepEqual([...new Set(await subjects(s, "-from:bob in:inbox"))], ["Plain"], "-from: is not from:");
  assert.deepEqual(await subjects(s, "in:trash", { virtualFolder: "inbox" }), ["Thrown away"]);
  assert.deepEqual(await subjects(s, 'in:"big project"', { virtualFolder: "inbox" }), ["In my folder"]);
  assert.deepEqual(await subjects(s, "label:big-project"), ["In my folder"]);
  assert.deepEqual(await subjects(s, "label:nothing-like-it"), []);
  assert.ok(!(await subjects(s, "in:all")).includes("Thrown away"));
}));

test("R7: Gmail is asked for a label by its id, and the rest in its own words", () => withMail(async (home) => {
  const gmail = fakeGmail(); home.useGmail(gmail);
  const s = await home.start(), work = gmail.addLabel("Work stuff");
  gmail.put({ id: "a", subject: "Alpha", labels: ["INBOX", work] });
  gmail.put({ id: "b", subject: "Beta" });
  await s.syncAccount("acc_1");
  gmail.requests.length = 0;
  assert.deepEqual(await subjects(s, 'label:"work stuff" alpha'), ["Alpha"]);
  const asked = gmail.requests.find((r) => r.startsWith("GET messages?"));
  assert.match(asked, new RegExp(`labelIds=${work}.*&q=alpha$`, "u"));
  gmail.requests.length = 0;
  await s.searchMail({ search: "larger:1M after:2026-1-5" });
  assert.match(decodeURIComponent(gmail.requests.find((r) => r.startsWith("GET messages?"))), /q=larger:1048576 after:2026\/1\/5$/u);
}));

test("R7: a search without words also finds mail outside the inbox", () => withMail(async (home) => {
  const s = await home.start();
  await s.storage.upsertMessage({ id: "s1", accountId: "acc_1", threadId: "s1", folderId: "sent", subject: "Mine", from: { address: "me@example.test" }, to: [{ address: "ann@example.test" }], date: new Date().toISOString(), flags: {} });
  assert.deepEqual((await s.getMessages({ search: "to:ann" })).map((m) => m.subject), ["Mine"]);
}));
