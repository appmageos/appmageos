// Print in Files: pictures and text through the shared print window, a document in its own app (docs/usage.md).
import test from "node:test";
import assert from "node:assert/strict";
import { FilePrint, printKind } from "../src/client/FilePrint.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

const bytes = (...text) => new TextEncoder().encode(text.join(""));
const FILES = { "/p/notes.txt": bytes("<b>one</b>\n", "two"), "/p/old.txt": new Uint8Array([0x63, 0x61, 0x66, 0xe9]), "/p/data.txt": new Uint8Array([65, 0, 0, 0, 1, 66]) };

function files({ reply = { success: true }, broken = [], length } = {}) {
  const printed = [], opened = [], before = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const data = FILES[decodeURIComponent(url.split("path=")[1])];
    return { ok: Boolean(data), status: data ? 200 : 404, headers: { get: () => String(length ?? data?.length ?? 0) }, body: { cancel: async () => {} }, arrayBuffer: async () => data.slice().buffer };
  };
  const app = {
    el: (tag, className = "") => ({ tag, className, children: [], append(...nodes) { this.children.push(...nodes); }, setAttribute() {}, async decode() { if (broken.some((name) => this.src.includes(name))) throw new Error("EncodingError"); } }),
    rpc: async (method, input) => { opened.push([method, input]); return reply; },
    _printPreview: (page, css) => printed.push({ sheets: page.children.map(({ children: [node] }) => node), css }),
  };
  return { print: (...paths) => new FilePrint(app).print(paths), printed, opened, close() { globalThis.fetch = before; } };
}

test("which files Files prints, which their app prints, and which nobody can", () => {
  for (const name of ["a.JPG", "a.png", "a.svg"]) assert.equal(printKind(name), "picture", name);
  for (const name of ["a.txt", "a.log", "a.md", "a.py", "a.json"]) assert.equal(printKind(name), "text", name);
  for (const name of ["a.pdf", "a.docx", "a.ods", "a.html", "a.tiff"]) assert.equal(printKind(name), "app", name);
  for (const name of ["a.mp4", "a.mp3", "a.zip", "a.iso", "noending"]) assert.equal(printKind(name), null, name);
});

test("pictures and text go to one print window, each on its own page, text as it is", async () => {
  const { print, printed, close } = files();
  try {
    assert.deepEqual(await print("/p/a b.png", "/p/notes.txt", "/p/old.txt", "/p/notes.txt"), { printWindowOpened: true, openedInApp: false });
    const [{ sheets, css }] = printed;
    assert.deepEqual(sheets.map(({ tag }) => tag), ["img", "pre", "pre"]);
    assert.equal(sheets[0].src, "/api/files/stream?path=%2Fp%2Fa%20b.png");
    assert.equal(sheets[1].textContent, "<b>one</b>\ntwo");
    assert.equal(sheets[2].textContent, "café", "an old file's encoding is read");
    assert.match(css, /break-after: page/u);
  } finally { close(); }
});

test("a document opens in its own app; an app that does not open is an error", async () => {
  const { print, printed, opened, close } = files();
  try {
    assert.deepEqual(await print("/p/a.pdf"), { printWindowOpened: false, openedInApp: true });
    assert.deepEqual(opened, [["DesktopAppRegistryRpc.openFile", { filePath: "/p/a.pdf" }]]);
    assert.deepEqual(printed, []);
  } finally { close(); }
  const refused = files({ reply: { success: false } });
  try { await assert.rejects(refused.print("/p/a.pdf"), { code: "OPEN_FAILED" }); } finally { refused.close(); }
});

test("nothing is printed when one of the files can't be", async () => {
  const { print, printed, close } = files({ broken: ["bad.png"] });
  try {
    for (const paths of [["/p/a.png", "/p/a.mp4"], ["/p/a.png", "/p/a.pdf"], ["/p/data.txt"], []]) await assert.rejects(print(...paths), { code: "CANNOT_PRINT" }, String(paths));
    await assert.rejects(print("/p/a.png", "/p/bad.png"), /EncodingError/u);
    await assert.rejects(print("/p/gone.txt"), { code: "READ_FAILED" });
    assert.deepEqual(printed, []);
  } finally { close(); }
  const long = files({ length: 3 * 1024 * 1024 });
  try { await assert.rejects(long.print("/p/notes.txt"), { code: "CANNOT_PRINT" }); } finally { long.close(); }
});

test("the menu says what happened, never a raw error", async () => {
  const said = [], app = Object.create(OsFileManagerApp.prototype);
  Object.assign(app, { log: { warn() {} }, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => values[name]), appClient: { notifier: { toast: (text) => said.push(text) } } });
  const answers = [{ openedInApp: true }, { openedInApp: false }, Object.assign(new Error("x"), { code: "CANNOT_PRINT" }), new Error("socket hang up")];
  app.execute = async () => { const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; };
  for (let i = 0; i < 4; i += 1) await app.printFiles(["/p/report.pdf"]);
  assert.deepEqual(said, ["“report.pdf” opens in its app. Print it there.", "This can't be printed from Files. Open it in its app and print it there.", "The file could not be printed."]);
});
