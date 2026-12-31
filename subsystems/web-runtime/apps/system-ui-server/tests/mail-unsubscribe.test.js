// Leaving a mailing list (Mail usage.md M13): only to the address in the mail's own header, and only after it was shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { askTheList, readUnsubscribe, unsubscribeWay } from "../src/server/mail/listUnsubscribe.js";
import { vettedFetch } from "../src/server/helpers/vetted-fetch.js";

const headers = (list, post = "") => (name) => ({ "List-Unsubscribe": list, "List-Unsubscribe-Post": post })[name] || "";
const way = (...given) => unsubscribeWay(readUnsubscribe(headers(...given)));
const ONE_CLICK = "List-Unsubscribe=One-Click";
const PAGE = "https://list.example.com/u?id=1";

test("what a mail offers: one click first, then a mail, then a page", () => {
  assert.deepEqual(way(`<mailto:leave@example.com>, <${PAGE}>`, ONE_CLICK), { way: "web", address: PAGE });
  assert.deepEqual(way(`<${PAGE}>,\r\n <mailto:leave@example.com?subject=x>`), { way: "mail", address: "leave@example.com" });
  assert.deepEqual(way(`<${PAGE}>`), { way: "page", address: PAGE });
  assert.deepEqual(way("<https://list.example.com/u?\r\n id=1>", ONE_CLICK), { way: "web", address: PAGE }, "a folded header");
});

test("what is never used: http, other schemes, names and passwords, several people, no brackets", () => {
  for (const list of ["", "nothing", "<http://list.example.com/u>", "<javascript:alert(1)>", "<file:///etc/passwd>", "<https://me:pw@list.example.com/>", "<mailto:a@example.com,b@example.com>",
    "<mailto:a@example.com%2Cb@example.com>", "<mailto:a@example.com%0ABcc:b@example.com>", "<mailto:>", PAGE, `<https://list.example.com/${"x".repeat(3000)}>`]) assert.equal(way(list, ONE_CLICK), null, list.slice(0, 60));
});

test("a mail to the list takes subject and text from the address, never more people", () => {
  const { mail } = readUnsubscribe(headers("<mailto:leave@example.com?subject=stop%0D%0ABcc%3A%20x@example.com&cc=y@example.com&body=bye%0D%0Anow>"));
  assert.deepEqual(mail, { address: "leave@example.com", subject: "stop Bcc: x@example.com", body: "bye\nnow" });
});

test("the request: one POST, never into this computer or its network, no redirect followed, a refusal is an error", async () => {
  const asked = [], answer = (status, extra = {}) => async (url, init, pin) => { asked.push([url, init.method, init.body, pin.address]); return new Response(null, { status, headers: extra }); };
  const lookup = (address) => async () => [{ address }], through = (fetchImpl, at) => ({ fetchIt: (a, init, options) => vettedFetch(a, init, { ...options, fetchImpl, lookup: lookup(at) }) });
  await askTheList(PAGE, through(answer(200), "93.184.216.34"));
  assert.deepEqual(asked, [[PAGE, "POST", ONE_CLICK, "93.184.216.34"]]);
  for (const inside of ["127.0.0.1", "192.168.1.1", "10.0.0.5", "169.254.169.254", "::1"]) await assert.rejects(askTheList(PAGE, through(answer(200), inside)), { code: "ADDRESS_NOT_ALLOWED" });
  assert.equal(asked.length, 1);
  await assert.rejects(askTheList(PAGE, through(answer(302, { location: "https://other.example.com/" }), "93.184.216.34")));
  assert.equal(asked.length, 2, "nobody was shown where a redirect leads");
  await assert.rejects(askTheList(PAGE, through(answer(500), "93.184.216.34")), { status: 500 });
});

const withList = (run, mailHeaders, place = "INBOX") => withMail(async (home) => {
  const imap = await fakeImap({ folders: { INBOX: "", Sent: "\\Sent", Trash: "\\Trash", Junk: "\\Junk" } });
  try {
    home.useImap(imap);
    imap.put(place, rawMail({ id: "news", from: "News <news@example.com>", headers: mailHeaders }));
    const s = await home.start(), asked = [];
    s.askTheList = async (address) => { asked.push(address); };
    s.vetAddress = async () => ({});
    await s.syncAccount("acc_1");
    const [{ id }] = await s.storage.sqliteDb.all("SELECT id FROM mail_messages");
    await run({ home, s, id, asked, mail: () => s.getMessage(id) });
  } finally { await imap.close(); }
});

test("M13: the list is asked at the address that was shown, once agreed; the mail then says so, also after a restart", () => withList(async ({ home, s, id, asked, mail }) => {
  assert.deepEqual((await mail()).unsubscribe, { way: "web", address: PAGE, done: false });
  assert.deepEqual(asked, [], "receiving and opening ask nothing");
  await assert.rejects(s.unsubscribe({ messageId: id, address: "https://other.example.com/" }), { code: "MAIL_UNSUBSCRIBE_ADDRESS" });
  assert.deepEqual(asked, []);
  assert.equal((await s.unsubscribe({ messageId: id, address: PAGE })).success, true);
  assert.deepEqual(asked, [PAGE]);
  assert.equal((await mail()).unsubscribe.done, true);
  await s.syncAccount("acc_1", { all: true });
  await s.storage.close();
  assert.equal((await (await home.start()).getMessage(id)).unsubscribe.done, true);
}, `List-Unsubscribe: <mailto:leave@example.com>, <${PAGE}>\nList-Unsubscribe-Post: ${ONE_CLICK}`));

test("M13: a refusal is worded for people and can be tried again", () => withList(async ({ s, id, mail }) => {
  s.askTheList = async () => { throw Object.assign(new Error("ECONNRESET 10.0.0.1"), { code: "ECONNRESET" }); };
  await assert.rejects(s.unsubscribe({ messageId: id, address: PAGE }), (e) => e.code === "MAIL_UNSUBSCRIBE_REFUSED" && !/ECONN|10\.0/u.test(e.message));
  assert.equal((await mail()).unsubscribe.done, false);
}, `List-Unsubscribe: <${PAGE}>\nList-Unsubscribe-Post: ${ONE_CLICK}`));

test("M13: a list left by mail gets one from the account, and nobody else does", () => withList(async ({ s, id, asked }) => {
  const sent = [];
  s.sendMail = async (draft) => { sent.push(draft); return { success: true }; };
  await s.unsubscribe({ messageId: id, address: "leave@example.com" });
  assert.deepEqual([sent, asked], [[{ accountId: "acc_1", to: ["leave@example.com"], subject: "unsubscribe", bodyText: "unsubscribe" }], []]);
}, "List-Unsubscribe: <mailto:leave@example.com?cc=x@example.com>"));

test("M13: a page is only handed on, never asked by Mail, and not one in the own network", () => withList(async ({ s, id, asked, mail }) => {
  assert.equal((await s.unsubscribe({ messageId: id, address: PAGE })).open, PAGE);
  assert.deepEqual([asked, (await mail()).unsubscribe.done], [[], false]);
  s.vetAddress = async () => { throw Object.assign(new Error("local"), { code: "ADDRESS_NOT_ALLOWED" }); };
  await assert.rejects(s.unsubscribe({ messageId: id, address: PAGE }), { code: "MAIL_UNSUBSCRIBE_REFUSED" });
}, `List-Unsubscribe: <${PAGE}>`));

test("M13: a mail in Spam offers nothing", () => withList(async ({ s, id, mail }) => {
  assert.equal((await mail()).unsubscribe, undefined);
  await assert.rejects(s.unsubscribe({ messageId: id, address: PAGE }), { code: "MAIL_NO_UNSUBSCRIBE" });
}, `List-Unsubscribe: <${PAGE}>`, "Junk"));
