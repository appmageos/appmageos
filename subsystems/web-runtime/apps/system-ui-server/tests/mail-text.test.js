// Reading what other mail programs write (Mail usage.md R8): headers, people, file names, text in any alphabet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeCharset, decodeTransfer, decodeWords, headerParameters, readHeaders, readMessageIds, readParameter, readPeople, textOfHtml } from "../src/server/mail/mailText.js";
import { parseImap, imapSets } from "../src/server/mail/boxes/ImapSession.js";
import { readStructure } from "../src/server/mail/boxes/ImapMailbox.js";
import { parseMailSearch } from "../src/server/mail/mailSearch.js";
import { plainFileName } from "../src/server/mail/saveToDownloads.js";

test("encoded words: both forms, neighbours joined, a character cut between two of them", () => {
  assert.equal(decodeWords("=?UTF-8?B?w4RybWVs?= =?UTF-8?Q?_und_Stra=C3=9Fe?="), "Ärmel und Straße");
  assert.equal(decodeWords("=?utf-8?Q?a=C3?=\r\n =?utf-8?Q?=A4b?= plain"), "aäb plain");
  assert.equal(decodeWords("=?iso-8859-1?Q?caf=E9?="), "café");
  assert.equal(decodeWords("=?windows-1251?B?z/Do4uXy?="), "Привет");
  assert.equal(decodeWords("=?no-such-alphabet?Q?abc?= x"), "abc x");
  assert.equal(decodeWords("not =? a word"), "not =? a word");
});

test("text: transfer encodings, wrong and missing alphabets", () => {
  assert.equal(decodeTransfer(Buffer.from("a=C3=A4 b=\r\nc  \r\nd=ZZ"), "quoted-printable").toString(), "aä bc\r\nd=ZZ");
  assert.equal(decodeTransfer(Buffer.from("aGVs\r\nbG8="), "BASE64").toString(), "hello");
  assert.equal(decodeCharset(Buffer.from([0x63, 0xe9]), "utf-8"), "c\ufffd");
  assert.equal(decodeCharset(Buffer.from([0x63, 0xe9])), "cé");
  assert.equal(decodeCharset(Buffer.from("ä"), ""), "ä");
});

test("people: a comma in a quoted name, comments, groups, nonsense", () => {
  assert.deepEqual(readPeople('"Doe, Jane" <jane@example.test>, bob@example.test, =?utf-8?Q?J=C3=B6rg?= <j@example.test>'), [
    { name: "Doe, Jane", address: "jane@example.test" }, { name: "", address: "bob@example.test" }, { name: "Jörg", address: "j@example.test" }]);
  assert.deepEqual(readPeople("Team: a@example.test, B <b@example.test>;, c@example.test (Cee)"), [{ name: "", address: "a@example.test" }, { name: "B", address: "b@example.test" }, { name: "Cee", address: "c@example.test" }]);
  assert.deepEqual(readPeople("undisclosed-recipients:;"), []);
  assert.deepEqual(readPeople('"a \\"b\\" c" <x@example.test>'), [{ name: 'a "b" c', address: "x@example.test" }]);
  // An encoded comma is part of the name, and an encoded address is no address.
  assert.deepEqual(readPeople("=?utf-8?Q?Doe=2C_Jane?= <jane@example.test>"), [{ name: "Doe, Jane", address: "jane@example.test" }]);
  for (const odd of ["<", "\"", "(((", "<a", ",,,;;", "a@b <"]) assert.ok(Array.isArray(readPeople(odd)));
});

test("headers are unfolded, the first of a name counts, and the body is no header", () => {
  const h = readHeaders(Buffer.from("Subject: one\r\n two\r\nX: 1\r\nX: 2\r\n\r\nFrom: body@example.test"));
  assert.equal(h.get("subject"), "one two");
  assert.equal(h.get("x"), "1");
  assert.equal(h.get("from"), "");
  assert.deepEqual(readMessageIds(" <a@b>\r\n <c@d>junk"), ["<a@b>", "<c@d>"]);
});

test("file names: plain, encoded, split (RFC 2231)", () => {
  assert.equal(readParameter(headerParameters('attachment; filename="a \\"b\\".pdf"'), "filename"), 'a "b".pdf');
  assert.equal(readParameter(headerParameters("attachment; filename*=UTF-8''%C3%A4%20b.pdf"), "filename"), "ä b.pdf");
  assert.equal(readParameter(headerParameters("attachment; filename*0*=utf-8''%C3%A4; filename*1=\"-long.pdf\""), "filename"), "ä-long.pdf");
  assert.equal(readParameter(headerParameters('attachment; filename="=?utf-8?Q?=C3=A4.pdf?="'), "filename"), "ä.pdf");
  assert.equal(readParameter({}, "filename"), "");
});

test("a file name from a mail is never a path (S5)", () => {
  assert.equal(plainFileName("../../.bashrc"), "bashrc");
  assert.equal(plainFileName("C:\\x\\evil\u202egnp.exe"), "evilgnp.exe");
  assert.equal(plainFileName("..\u0000/.."), "attachment");
  assert.equal(plainFileName(""), "attachment");
  assert.ok(Buffer.byteLength(plainFileName(`${"ä".repeat(500)}.pdf`)) <= 220);
  assert.ok(plainFileName(`${"😀".repeat(200)}.pdf`).endsWith(".pdf"));
});

test("the words of an HTML mail have no markup, styles or scripts", () => {
  assert.equal(textOfHtml("<style>x{}</style><p>Hi&nbsp;<b>you</b></p><script>alert(1)</script>1 &lt; 2 &#8364;"), "Hi you\n1 < 2 €");
});

test("IMAP answers: nested lists, literals, quoted words, numbers as sets", () => {
  assert.deepEqual(parseImap('(UID 5 FLAGS (\\Seen $x) BODY[HEADER.FIELDS (MESSAGE-ID)] \u0000 X NIL "a \\"b\\"")', [Buffer.from("lit")])[0], ["UID", "5", "FLAGS", ["\\Seen", "$x"], "BODY[HEADER.FIELDS (MESSAGE-ID)]", Buffer.from("lit"), "X", null, 'a "b"']);
  assert.deepEqual(imapSets([3, 1, 2, 9, 9]), ["1:3,9"]);
  assert.ok(imapSets(Array.from({ length: 2000 }, (_, i) => i * 2 + 1)).every((s) => s.length <= 900));
  assert.ok(parseImap(`${"(".repeat(5000)}`).length);
  const parts = readStructure([["text", "plain", ["charset", "utf-8"], null, null, "7bit", "10", "1", null, null], ["text", "html", null, null, null, "7bit", "10", "1", null, null], "alternative", null]);
  assert.deepEqual(parts.map((p) => [p.part, p.type, p.text]), [["1", "text/plain", true], ["2", "text/html", true]]);
});

test("the search field: words, exact words, without, operators", () => {
  const q = parseMailSearch('invoice "two words" -draft from:ann subject:"the plan" is:unread has:attachment after:2026-1-5 http://x');
  assert.deepEqual({ ...q, text: undefined }, { text: undefined, words: ["invoice", "two words", "http://x"], without: ["draft"], also: [], not: [], rest: 'invoice "two words" -draft from:ann subject:"the plan" is:unread has:attachment after:2026/1/5 http://x', from: "ann", subject: "the plan", unread: true, files: true, after: "2026-01-05" });
});

test("the search field: places, names of files, sizes, and a minus before any of them", () => {
  const q = parseMailSearch('-from:ann larger:5M -smaller:300k filename:"my plan.pdf" in:SENT label:"Big Project" -in:trash cc:bob is:read has:colour before:soon');
  assert.deepEqual({ ...q, text: undefined }, { text: undefined, words: ["has:colour", "before:soon"], without: [], also: [], not: [{ from: "ann" }, { smaller: 307200 }, { place: "trash" }],
    rest: '-from:ann larger:5242880 -smaller:307200 filename:"my plan.pdf" cc:bob is:read has:colour before:soon', larger: 5242880, filename: "my plan.pdf", place: "sent", label: "Big Project", cc: "bob", unread: false });
  assert.deepEqual([parseMailSearch("larger:5").larger, parseMailSearch("larger:5000000").larger, parseMailSearch("in:Receipts").label], [5242880, 5000000, "Receipts"]);
});

test("what a person reads about receiving exists in every language", async () => {
  const { readFile } = await import("node:fs/promises");
  const { RECEIVE_REASONS } = await import("../src/server/mail/receiveReasons.js");
  const service = await readFile(new URL("../src/server/services/UnifiedMailService.js", import.meta.url), "utf8");
  const files = [...service.split("FILE_WORDS = ")[1].split("});")[0].matchAll(/: "([^"]+)"/gu)].map((m) => m[1]);
  assert.equal(files.length, 6);
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of [...Object.values(RECEIVE_REASONS), ...files, "{count} new emails", "New Email", "A change to your mail was not made"]) assert.ok(words[key], `${lang}: ${key}`);
  }
});
