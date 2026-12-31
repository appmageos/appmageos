// A text file keeps every byte it had, whatever its encoding (TXT-1).
import test from "node:test";
import assert from "node:assert/strict";
import { decodeDocument, encodeDocument, encodingLabel } from "../src/client/core/DocumentEncoding.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

globalThis.window ||= {};
const same = (a, b) => assert.deepEqual([...a], [...b]);
const utf16 = (text, big = false, mark = true) => { const b = Buffer.from((mark ? "\uFEFF" : "") + text, "utf16le"); return new Uint8Array(big ? b.swap16() : b); };

const files = [
  ["UTF-8", new TextEncoder().encode("naïve ✓ 日本"), "naïve ✓ 日本"],
  ["UTF-8 BOM", new TextEncoder().encode("\uFEFFhello"), "hello"],
  ["UTF-16 LE", utf16("Hëllo ✓\r\n"), "Hëllo ✓\r\n"],
  ["UTF-16 BE", utf16("Hëllo ✓", true), "Hëllo ✓"],
  ["UTF-16 LE", utf16("plain words without a mark", false, false), "plain words without a mark"],
  ["Windows-1252", Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80]), "café €"],
];
for (const [label, bytes, text] of files) test(`${label}: read as itself and written back byte for byte (${text.slice(0, 12).trim()})`, () => {
  const read = decodeDocument(bytes);
  assert.equal(read.text, text);
  assert.equal(encodingLabel(read.format), label);
  same(encodeDocument(read.text, read.format), bytes);
});

test("any bytes at all come back unchanged, also broken UTF-8, broken UTF-16 and an odd length", () => {
  same(encodeDocument("", decodeDocument(new Uint8Array()).format), []);
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16 & 0xff;
  const cases = [Uint8Array.from({ length: 256 }, (_, i) => i), Uint8Array.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]), Uint8Array.from([0xff, 0xfe, 0x41]), Uint8Array.from([0xef, 0xbb, 0xbf, 0xff])];
  for (let n = 0; n < 300; n += 1) cases.push(Uint8Array.from({ length: n % 40 }, random));
  for (const bytes of cases) { const { text, format } = decodeDocument(bytes); same(encodeDocument(text, format), bytes); }
});

test("a character the encoding has no place for is an error with a name, never a question mark", () => {
  assert.throws(() => encodeDocument("café ✓ 日", { encoding: "windows-1252" }), (error) => error.code === "ENCODING_CANNOT_HOLD" && error.characters.join("") === "✓日");
});

/** The real shell on a disk of bytes, reading as the file stream does (invalid UTF-8 becomes U+FFFD). */
function shell(disk, { answer = false } = {}) {
  const alerts = [];
  const owner = Object.assign(Object.create(OsAppShellBase.prototype), {
    config: { documentMode: true }, documentTabs: [], tabs: [], activeTabId: null, t: (x) => x, _log: { error() {}, warn() {} },
    emit() {}, setTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, mountEditor() {},
    confirmDialog: async () => answer, _alert: async (m) => alerts.push(m),
    readDocumentFile: async (file, encoding) => (encoding === "base64" ? Buffer.from(disk[file]).toString("base64") : new TextDecoder("utf-8", { ignoreBOM: true }).decode(disk[file])),
    rpc: async (method, { filePath, content, encoding }) => { if (method === "FileManagerRpc.writeFile") disk[filePath] = new Uint8Array(Buffer.from(content, encoding)); return {}; },
  });
  return { owner, alerts };
}

for (const [name, bytes, edited] of [
  ["Latin-1", Uint8Array.from([0x63, 0x61, 0x66, 0xe9]), Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x21])],
  ["UTF-16", utf16("café"), utf16("café!")],
  ["UTF-8 with a mark", new TextEncoder().encode("\uFEFFcafé"), new TextEncoder().encode("\uFEFFcafé!")],
]) test(`${name}: one letter typed changes one letter in the file`, async () => {
  const disk = { "/h/old.txt": bytes };
  const { owner } = shell(disk);
  const tab = await owner.loadFile("/h/old.txt");
  assert.equal(tab.content, "café");
  tab.content += "!"; tab.dirty = true;
  assert.equal(await owner.saveFile(tab), true);
  same(disk["/h/old.txt"], edited);
});

test("a character that does not fit: the file stays, the person is asked, and only their yes makes it UTF-8", async () => {
  const old = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]);
  const disk = { "/h/old.txt": old };
  for (const [answer, options] of [[false, {}], [true, { notifyOnError: false }]]) {
    const { owner } = shell(disk, { answer });
    const tab = await owner.loadFile("/h/old.txt");
    tab.content += " ✓"; tab.dirty = true;
    assert.equal(await owner.saveFile(tab, options), false, "a refusal, and an auto-save that cannot ask");
    same(disk["/h/old.txt"], old);
    assert.equal(tab.dirty, true);
  }
  const { owner } = shell(disk, { answer: true });
  const tab = await owner.loadFile("/h/old.txt");
  tab.content += " ✓"; tab.dirty = true;
  assert.equal(await owner.saveFile(tab), true);
  assert.equal(new TextDecoder().decode(disk["/h/old.txt"]), "café ✓");
});

// TXT-2: an editor joins lines with "\n"; the file keeps the ending it had.
for (const [name, before, after, shown] of [
  ["Windows line endings", "one\r\ntwo\r\n", "one!\r\ntwo\r\n", "one\ntwo\n"],
  ["old Mac line endings", "one\rtwo\r", "one!\rtwo\r", "one\ntwo\n"],
  ["mixed line endings", "one\r\ntwo\nthree\r", "one!\r\ntwo\nthree\r", "one\r\ntwo\nthree\r"],
  ["ordinary line endings", "one\ntwo\n", "one!\ntwo\n", "one\ntwo\n"],
]) for (const [encoding, bytes] of [["UTF-8", (text) => new TextEncoder().encode(text)], ["UTF-16", (text) => utf16(text)], ["Latin-1", (text) => Uint8Array.from(Buffer.from(`\u00e9${text}`, "latin1"))]]) {
  test(`${name} in ${encoding}: one letter typed changes one line of the file`, async () => {
    const disk = { "/h/lines.txt": bytes(before) };
    const { owner } = shell(disk);
    const tab = await owner.loadFile("/h/lines.txt");
    assert.equal(tab.content.replace("\u00e9", ""), shown);
    tab.content = tab.content.replace("one", "one!"); tab.dirty = true;
    assert.equal(await owner.saveFile(tab), true);
    same(disk["/h/lines.txt"], bytes(after));
  });
}

test("saving as UTF-8 instead keeps the Windows line endings", async () => {
  const disk = { "/h/old.txt": Uint8Array.from(Buffer.from("caf\u00e9\r\nb", "latin1")) };
  const { owner } = shell(disk, { answer: true });
  const tab = await owner.loadFile("/h/old.txt");
  tab.content += " \u2713"; tab.dirty = true;
  assert.equal(await owner.saveFile(tab), true);
  same(disk["/h/old.txt"], new TextEncoder().encode("caf\u00e9\r\nb \u2713"));
});

test("a draft from a version that did not remember line endings doesn't look like a change on disk", async () => {
  const { owner } = shell({});
  const tab = { path: "/h/a.txt", textFormat: null, diskFormat: null };
  await owner.applyDraft(tab, { base: "one\r\ntwo\r\n", content: "one!\ntwo\n" });
  assert.deepEqual([tab.originalContent, tab.content, tab.textFormat.eol, tab.diskFormat.eol], ["one\ntwo\n", "one!\ntwo\n", "crlf", "crlf"]);
});
