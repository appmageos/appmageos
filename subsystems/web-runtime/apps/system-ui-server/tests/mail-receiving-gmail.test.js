// Receiving from Gmail (Mail usage.md R1-R8, M8), with the real provider, service and storage against a Gmail in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeGmail } from "./helpers/fake-gmail.js";

const withGmail = (run) => withMail(async (home) => { const gmail = fakeGmail(); home.useGmail(gmail); await run(home, gmail, await home.start()); });
const all = async (s) => (await s.storage.listMessages({ limit: 5000, search: "from:ada" })).length;
const synced = (home) => home.events.filter(([e, p]) => e === "mail-changed" && p.action === "sync");

test("R1: an open window is told of new mail, and only when there is some", () => withGmail(async (home, gmail, s) => {
  gmail.put({ subject: "first", quiet: true });
  await s.syncAccount("acc_1");
  assert.ok(synced(home).length >= 1);
  assert.equal(home.notices.length, 0, "the first check of an account notifies of nothing");
  home.events.length = 0;
  await s.syncAccount("acc_1");
  assert.equal(synced(home).length, 0);
  gmail.put({ subject: "second" });
  await s.syncAccount("acc_1");
  assert.equal(synced(home).length, 1);
  assert.deepEqual(home.notices.map((n) => n.text.split(" — ")[0]), ["second"]);
}));

test("R2: more than 50 new mails since the last check all arrive, with one notification", () => withGmail(async (home, gmail, s) => {
  gmail.put({ quiet: true });
  await s.syncAccount("acc_1");
  for (let i = 0; i < 130; i += 1) gmail.put({ subject: `mail ${i}` });
  await s.syncAccount("acc_1");
  assert.equal(await all(s), 131);
  assert.equal(home.notices.length, 1);
  assert.match(home.notices[0].title, /130/u);
}));

test("R2: after so long that Gmail's history is gone, the mails in between arrive all the same", () => withGmail(async (home, gmail, s) => {
  const now = Date.now();
  for (let i = 0; i < 60; i += 1) gmail.put({ id: `old${i}`, date: now - (100 + i) * gmail.day, quiet: true });
  await s.syncAccount("acc_1");
  for (let i = 0; i < 300; i += 1) gmail.put({ id: `new${i}`, date: now + i * 1000, quiet: true });
  gmail.label("old0", [], ["UNREAD", "INBOX"]);
  gmail.historyId = 5000; gmail.oldestHistory = 4000;
  await s.syncAccount("acc_1");
  await s.syncAccount("acc_1");
  assert.equal(await all(s), 360);
  const old = await s.getMessage("gmsg_old0");
  assert.deepEqual([old.flags.unread, old.flags.archived], [false, true], "what changed meanwhile follows too");
}));

test("R2: a check that is cut off goes on where it was; one unreadable mail holds nobody up", () => withGmail(async (home, gmail, s) => {
  gmail.put({ quiet: true });
  await s.syncAccount("acc_1");
  for (let i = 0; i < 80; i += 1) gmail.put({ id: `n${i}` });
  let left = 30;
  gmail.plan.fail = (_m, url) => (/messages\/n/u.test(url.pathname) && left-- <= 0 ? Object.assign(new Error("cut"), { code: "ECONNRESET" }) : null);
  await assert.rejects(s.syncAccount("acc_1"));
  assert.ok(await all(s) < 81);
  const here = new Set((await s.storage.sqliteDb.all("SELECT id FROM mail_messages")).map((r) => r.id));
  const odd = Array.from({ length: 80 }, (_, i) => `n${i}`).find((id) => !here.has(`gmsg_${id}`));
  gmail.plan.fail = (_m, url) => (url.pathname.endsWith(`/${odd}`) ? Object.assign(new Error("odd"), { status: 400 }) : null);
  await s.syncAccount("acc_1");
  assert.equal(await all(s), 80);
  gmail.plan.fail = null;
  await s.syncAccount("acc_1");
  assert.equal(await all(s), 81);
}));

test("R2: when the disk is full nothing is noted as read, and the mail comes once there is room", () => withGmail(async (home, gmail, s) => {
  gmail.put({ quiet: true });
  await s.syncAccount("acc_1");
  gmail.put({ id: "late" });
  const upsert = s.storage.upsertMessage;
  s.storage.upsertMessage = async () => { throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }); };
  await assert.rejects(s.syncAccount("acc_1"));
  const { accounts } = await s.getInboxes();
  assert.equal(accounts[0].problem.code, "NO_SPACE");
  s.storage.upsertMessage = upsert;
  await s.syncAccount("acc_1");
  assert.ok(await s.getMessage("gmsg_late"));
  assert.equal((await s.getInboxes()).accounts[0].problem, null);
}));

test("R3: two accounts that share a mailbox, checked at the same time, each keep their mails", () => withGmail(async (home, gmail, s) => {
  home.accounts = [home.account, { ...home.account, id: "acc_2" }];
  for (let i = 0; i < 20; i += 1) gmail.put({ quiet: true });
  for (let i = 0; i < 2; i += 1) await s.syncAllAccounts();
  const count = async (id) => (await s.storage.sqliteDb.get("SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ?", [id])).n;
  assert.deepEqual([await count("acc_1"), await count("acc_2")], [20, 20]);
}));

test("R4: read, starred, archived, moved back, trashed and deleted elsewhere follow", () => withGmail(async (home, gmail, s) => {
  for (const id of ["a", "b", "c", "d", "e"]) gmail.put({ id, quiet: true });
  await s.syncAccount("acc_1");
  gmail.label("a", ["STARRED"], ["UNREAD"]);
  gmail.label("b", [], ["INBOX"]);
  gmail.label("c", ["TRASH"], ["INBOX"]);
  gmail.remove("d");
  await s.syncAccount("acc_1");
  const flags = async (id) => (await s.getMessage(`gmsg_${id}`))?.flags;
  assert.deepEqual([(await flags("a")).unread, (await flags("a")).starred], [false, true]);
  assert.equal((await flags("b")).archived, true);
  assert.equal((await flags("c")).trashed, true);
  assert.equal(await flags("d"), undefined);
  assert.deepEqual((await home.inbox(s)).map((m) => m.id).sort(), ["gmsg_a", "gmsg_e"]);
  gmail.label("b", ["INBOX"]); gmail.label("c", ["INBOX"], ["TRASH"]);
  await s.syncAccount("acc_1");
  assert.equal((await home.inbox(s)).length, 4);
}));

test("R5: the same subject is no conversation; Gmail's own conversations are", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", subject: "Invoice", from: "shop1@example.test", quiet: true });
  gmail.put({ id: "b", subject: "Invoice", from: "shop2@example.test", quiet: true });
  gmail.put({ id: "c", subject: "Re: Plan", threadId: "tt", quiet: true });
  gmail.put({ id: "d", subject: "Something else", threadId: "tt", quiet: true });
  await s.syncAccount("acc_1");
  assert.equal((await home.inbox(s)).length, 3);
  await s.storage.close();
  const again = await home.start();
  assert.equal((await home.inbox(again)).length, 3, "also after the next start");
  await again.moveMessages(["gmsg_a"], "archive", { includeThread: true });
  assert.ok(gmail.mails.get("b").labelIds.includes("INBOX"), "archiving one invoice leaves the other shop's");
}));

test("R6: the newest come first, a month by itself, the rest on request until there is none", () => withGmail(async (home, gmail, s) => {
  const now = Date.now();
  for (let i = 0; i < 420; i += 1) gmail.put({ id: `x${i}`, date: now - i * gmail.day / 2, quiet: true });
  await s.syncAccount("acc_1");
  const first = await all(s);
  assert.ok(first >= 200 && first <= 300, `${first}`);
  let more, rounds = 0;
  do { more = await s.loadOlder({ virtualFolder: "all-inboxes" }); assert.deepEqual(more.problems, []); } while (!more.done && (rounds += 1) < 20);
  assert.equal(await all(s), 420);
  assert.equal(home.notices.length, 0);
  gmail.plan.fail = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
  const none = await s.loadOlder({ virtualFolder: "sent" });
  assert.deepEqual([none.done, none.problems[0].code], [false, "OFFLINE"]);
}));

test("R7: a search also finds what is only on the server, and says when it could not ask", () => withGmail(async (home, gmail, s) => {
  const now = Date.now();
  for (let i = 0; i < 260; i += 1) gmail.put({ id: `y${i}`, date: now - i * gmail.day, quiet: true });
  gmail.put({ id: "deep", subject: "The boiler contract", date: now - 900 * gmail.day, quiet: true });
  await s.syncAccount("acc_1");
  assert.equal(await s.getMessage("gmsg_deep"), null);
  const found = await s.searchMail({ search: "contract boiler" });
  assert.deepEqual([found.messages.map((m) => m.id), found.complete], [["gmsg_deep"], true]);
  gmail.plan.fail = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
  const here = await s.searchMail({ search: "contract boiler" });
  assert.deepEqual([here.messages.length, here.complete, here.problems[0].code], [1, false, "OFFLINE"]);
  assert.equal((await s.searchMail({ search: "boiler -contract" })).messages.length, 0);
}));

test("R8: files, Cc, Reply-To and a comma in a name", () => withGmail(async (home, gmail, s) => {
  gmail.files.set("ref-1", Buffer.from("PDF bytes"));
  gmail.put({ id: "f", to: '"Doe, Jane" <jane@example.test>, me@example.test', quiet: true, html: '<img src="cid:logo">',
    headers: [{ name: "Cc", value: "Cee <c@example.test>" }, { name: "Reply-To", value: "desk@example.test" }],
    parts: [{ partId: "2", mimeType: "application/pdf", filename: "bill.pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { attachmentId: "ref-1", size: 9 } },
      { partId: "3", mimeType: "image/png", filename: "logo.png", headers: [{ name: "Content-ID", value: "<logo>" }, { name: "Content-Disposition", value: "inline" }], body: { size: 3, data: Buffer.from("png").toString("base64url") } }] });
  await s.syncAccount("acc_1");
  const m = await s.getMessage("gmsg_f");
  assert.deepEqual(m.to, [{ name: "Doe, Jane", address: "jane@example.test" }, { name: "", address: "me@example.test" }]);
  assert.deepEqual([m.cc[0].address, m.replyTo[0].address], ["c@example.test", "desk@example.test"]);
  assert.deepEqual(m.attachments.map((a) => [a.filename, a.inline || false]), [["bill.pdf", false], ["logo.png", true]]);
  const read = async (index) => Buffer.from((await s.readAttachment({ messageId: m.id, index })).contentBase64, "base64").toString();
  assert.equal(await read(0), "PDF bytes");
  assert.equal(await read(1), "png");
  gmail.files.clear();
  assert.equal(await read(0), "PDF bytes", "kept once fetched");
}));

test("M8: without a connection a change is made here, kept over a restart, not undone by a sync, and told later", () => withGmail(async (home, gmail, s) => {
  for (const id of ["a", "b"]) gmail.put({ id, quiet: true });
  await s.syncAccount("acc_1");
  gmail.plan.fail = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
  const res = await s.moveMessages(["gmsg_a"], "archive");
  assert.deepEqual([res.success, res.waiting, res.failed], [true, ["gmsg_a"], []]);
  await s.setFlags("gmsg_a", { starred: true });
  assert.deepEqual((await home.inbox(s)).map((m) => m.id), ["gmsg_b"]);
  assert.equal((await s.getInboxes()).accounts[0].waitingChanges, 1);
  await s.storage.close();
  gmail.plan.fail = (method, url) => (method === "POST" && url.pathname.includes("/a/") ? Object.assign(new Error("busy"), { status: 503 }) : null);
  const again = await home.start();
  await assert.rejects(again.syncAccount("acc_1"));
  assert.deepEqual((await home.inbox(again)).map((m) => m.id), ["gmsg_b"]);
  gmail.plan.fail = null;
  await again.syncAccount("acc_1");
  const { labelIds } = gmail.mails.get("a");
  assert.deepEqual([labelIds.includes("INBOX"), labelIds.includes("STARRED")], [false, true]);
  assert.equal((await again.getInboxes()).accounts[0].waitingChanges, 0);
  assert.deepEqual((await home.inbox(again)).map((m) => m.id), ["gmsg_b"]);
}));

test("M8: a change that is refused later is undone here and told", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", subject: "Keep me", quiet: true });
  await s.syncAccount("acc_1");
  gmail.plan.fail = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
  await s.batchDeleteMessages(["gmsg_a"]);
  assert.equal((await home.inbox(s)).length, 0);
  s.sync.unreachable.clear();
  gmail.plan.fail = (method) => (method === "POST" ? Object.assign(new Error("no"), { status: 400 }) : null);
  await s.syncAccount("acc_1");
  assert.equal((await home.inbox(s)).length, 1);
  assert.equal(home.notices.length, 1);
  assert.match(home.notices[0].text, /Keep me/u);
}));

test("M8: a refused change is undone too when it was done at the moment the check began", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  gmail.plan.fail = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
  await s.batchDeleteMessages(["gmsg_a"]);
  s.sync.unreachable.clear();
  gmail.plan.fail = (method) => (method === "POST" ? Object.assign(new Error("no"), { status: 400 }) : null);
  const [{ at }] = await s.storage.sqliteDb.all("SELECT updated_at AS at FROM mail_messages WHERE id = 'gmsg_a'");
  s.sync.now = () => Date.parse(at);
  await s.syncAccount("acc_1");
  assert.deepEqual((await home.inbox(s)).map((m) => m.id), ["gmsg_a"]);
}));

test("R9: a refused sign-in is said, and Sync tries again although the account waits", () => withGmail(async (home, gmail, s) => {
  gmail.put({ quiet: true });
  home.creds.accessToken = "old"; gmail.plan.revoked = true;
  const res = await s.syncNow();
  assert.deepEqual([res.success, res.accounts[0].problem.code], [false, "SIGN_IN"]);
  assert.doesNotMatch(JSON.stringify(await s.getInboxes()), /revoked|invalid_grant/u);
  gmail.requests.length = 0;
  await s.syncAllAccounts();
  assert.equal(gmail.requests.length, 0, "the timer leaves it alone");
  gmail.plan.revoked = false;
  assert.equal((await s.syncNow()).success, true);
  assert.equal(await all(s), 1);
}));

test("a list answer stays small however large the mails are", () => withGmail(async (home, gmail, s) => {
  for (let i = 0; i < 5; i += 1) gmail.put({ id: `big${i}`, text: "x".repeat(1_500_000), quiet: true });
  await s.syncAccount("acc_1");
  const list = await home.inbox(s);
  assert.equal(list.length, 5);
  assert.ok(JSON.stringify(list).length < 8_000_000);
  assert.equal((await s.getMessage(list[4].id)).bodyText.length, 1_500_000);
}));
