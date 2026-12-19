// The Assistant reads and sets the clipboard and uses its history; secrets are never read.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ClipboardService, { classify, parseHistory, urisToPaths, SECRET_HINT } from "../src/server/services/ClipboardService.js";

/** A fake Wayland clipboard + cliphist: wl-copy sets it, wl-paste reads it. */
function fakeClipboard(initial = { types: [], data: Buffer.alloc(0) }, history = []) {
  const board = { ...initial };
  const calls = [];
  const runner = async (command, rawArgs, { input } = {}) => {
    calls.push([command, ...rawArgs]);
    // Every cliphist call names the one shared database.
    const args = command === "cliphist" ? (rawArgs[0] === "-db-path" ? rawArgs.slice(2) : ["<no db path>"]) : rawArgs;
    const out = (v) => ({ code: 0, stdout: Buffer.isBuffer(v) ? v : Buffer.from(String(v)), stderr: "" });
    if (command === "wl-paste" && args[0] === "--list-types") return out(board.types.join("\n"));
    if (command === "wl-paste") return out(board.data);
    if (command === "wl-copy" && args[0] === "--clear") { board.types = []; board.data = Buffer.alloc(0); return out(""); }
    if (command === "wl-copy") {
      const type = args[0] === "--type" ? args[1] : "text/plain;charset=utf-8";
      board.types = type.startsWith("text/") && type !== "text/uri-list" ? [type, "text/plain"] : [type];
      if (args.includes("--sensitive")) board.types.push(SECRET_HINT); // what wl-copy --sensitive offers
      board.data = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""));
      return out("");
    }
    if (command === "cliphist" && args[0] === "list") return out(history.map(([id, p]) => `${id}\t${p}`).join("\n"));
    if (command === "cliphist" && args[0] === "decode") { const h = history.find(([id]) => id === args[1]); return h ? out(h[2] ?? h[1]) : { code: 1, stdout: Buffer.alloc(0), stderr: "not found" }; }
    if (command === "cliphist" && args[0] === "delete") { const line = String(input); const i = history.findIndex(([id]) => line.startsWith(`${id}\t`)); if (i >= 0) history.splice(i, 1); return out(""); }
    if (command === "cliphist" && args[0] === "wipe") { history.length = 0; return out(""); }
    return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
  };
  const service = new ClipboardService({ getService: async () => ({ getCurrentUser: () => ({ home: board.home }) }) }, {});
  service.runner = runner;
  return { service, board, calls, history };
}

test("the kind of a clipboard comes from its types; a password manager's secret is its own kind", () => {
  assert.equal(classify([]).kind, "empty");
  assert.equal(classify(["text/plain;charset=utf-8", SECRET_HINT]).kind, "secret");
  assert.equal(classify(["text/uri-list", "text/plain"]).kind, "files");
  assert.equal(classify(["image/png"]).kind, "image");
  assert.equal(classify(["text/html", "text/plain", "image/png"]).kind, "text", "rich text with a picture is pasted as text");
  assert.deepEqual(urisToPaths("file:///home/u/My%20File.pdf\r\n# comment\r\n"), ["/home/u/My File.pdf"]);
  assert.deepEqual(parseHistory("3\thttps://a.example\n2\t[[ binary data 10 KiB png 10x10 ]]\nbad line\n1\thello", { query: "" }).map((i) => [i.id, i.kind]),
    [["3", "text"], ["2", "image"], ["1", "text"]]);
  assert.deepEqual(parseHistory("3\thttps://a.example\n1\thello", { query: "HTTP" }).map((i) => i.id), ["3"]);
});

test("read: text, a copied picture saved as a file, copied files; a secret is refused", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "clip-"));
  const text = fakeClipboard({ types: ["text/plain;charset=utf-8"], data: Buffer.from("hello there") });
  assert.deepEqual(await text.service.read(), { ok: true, kind: "text", text: "hello there", length: 11, truncated: false, hasHtml: false });

  const secret = fakeClipboard({ types: ["text/plain", SECRET_HINT], data: Buffer.from("hunter2") });
  const refused = await secret.service.read();
  assert.equal(refused.code, "CLIPBOARD_SECRET");
  assert.ok(!JSON.stringify(refused).includes("hunter2"), "the secret is never in the result");
  assert.ok(!secret.calls.some(([c, ...a]) => c === "wl-paste" && a[0] !== "--list-types"), "the secret is never even read");

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const image = fakeClipboard({ types: ["image/png"], data: png, home });
  const saved = await image.service.read();
  assert.equal(saved.kind, "image");
  assert.ok(saved.path.startsWith(path.join(home, "Pictures", "Clipboard")));
  assert.deepEqual(await readFile(saved.path), png);

  const files = fakeClipboard({ types: ["text/uri-list"], data: Buffer.from("file:///home/u/a.txt\r\n") });
  assert.deepEqual((await files.service.read()).paths, ["/home/u/a.txt"]);
});

test("write: text is read back to confirm; a picture and files go on with their types", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "clip-"));
  const { service, board } = fakeClipboard();
  assert.deepEqual(await service.write({ text: "Meeting moved to 3 pm" }), { ok: true, verified: true, kind: "text" });
  assert.equal(board.data.toString(), "Meeting moved to 3 pm");
  const pic = path.join(home, "p.png");
  await writeFile(pic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal((await service.write({ imagePath: pic })).kind, "image");
  assert.deepEqual(board.types, ["image/png"]);
  assert.equal((await service.write({ filePaths: ["/home/u/My File.pdf"] })).kind, "files");
  assert.equal(board.data.toString(), "file:///home/u/My%20File.pdf\r\n");
  assert.equal((await service.write({ imagePath: path.join(home, "none.png") })).code, "NOT_FOUND");
  assert.equal((await service.write({})).code, "INVALID_ARGS");
  assert.equal((await service.clear()).cleared, true);
  assert.equal(board.data.length, 0);
});

test("history: list, search, read one, copy it again, forget it", async () => {
  const { service, board, history } = fakeClipboard({ types: [], data: Buffer.alloc(0) },
    [["3", "https://shop.example/order/42"], ["2", "call Sam at 5"], ["1", "https://news.example"]]);
  assert.deepEqual((await service.history({ query: "https" })).items.map((i) => i.id), ["3", "1"]);
  assert.equal((await service.get({ id: "2" })).text, "call Sam at 5");
  assert.equal((await service.restore({ id: "2" })).verified, true);
  assert.equal(board.data.toString(), "call Sam at 5");
  assert.equal((await service.get({ id: "9" })).code, "NOT_FOUND");
  assert.deepEqual(await service.forget({ query: "example" }), { ok: true, removed: 2 });
  assert.deepEqual(history.map(([id]) => id), ["2"]);
  assert.deepEqual(await service.forget({ all: true }), { ok: true, removed: "all" });
  assert.equal(history.length, 0);
});

test("the history store skips secrets and a cleared clipboard", async () => {
  const script = await readFile(path.resolve(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/appmage/appmage-clipboard-store"), "utf8");
  assert.match(script, /sensitive\|clear\|nil\) cat >\/dev\/null; exit 0/u);
  // The watcher and the session server have different XDG_CACHE_HOME; both name the same file.
  assert.match(script, /-db-path "\$HOME\/\.cache\/cliphist\/db"/u);
  const service = new ClipboardService({}, {});
  assert.deepEqual(service.historyDb(), ["-db-path", `${process.env.HOME}/.cache/cliphist/db`]);
  const unit = await readFile(path.resolve(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/systemd/user/appmage-clipboard-history.service"), "utf8");
  assert.match(unit, /WantedBy=graphical-session\.target/u, "starts with the desktop session, when WAYLAND_DISPLAY exists");
});

test("A Wallet password is copied marked secret, so clipboard history never keeps it", async () => {
  const { service, calls } = fakeClipboard();
  const r = await service.write({ text: "Wallet-Pass-7741", secret: true });
  assert.equal(r.ok, true);
  assert.equal(r.kind, "secret");
  assert.ok(calls.some((c) => c[0] === "wl-copy" && c.includes("--sensitive")), "the standard password-manager hint is set");
  assert.equal((await service.read()).code, "CLIPBOARD_SECRET", "and the Assistant cannot read it back");
  const plain = await service.write({ text: "just text" });
  assert.equal(plain.ok, true);
  assert.ok(!calls.at(-3).includes("--sensitive") && calls.filter((c) => c.includes("--sensitive")).length === 1, "ordinary copies are not marked");
});

test("The history store never stores a clipboard marked secret", async () => {
  const script = await readFile(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-clipboard-store", import.meta.url), "utf8");
  assert.match(script, /case "\$\{CLIPBOARD_STATE[^}]*\}" in\s*\n\s*sensitive\|/u, "wl-paste reports a hinted clipboard as sensitive; it is dropped");
});

test("A password pasted by reference leaves the history, then the clipboard after the delay unless something newer was copied", async () => {
  const secret = "Clip-Pass-9931";
  const { service, board, history } = fakeClipboard({ types: ["text/plain"], data: Buffer.from(secret) },
    [["5", secret], ["4", "a shopping list"], ["3", `${secret}\n`]]);
  const logged = [];
  service.log = { info: (...a) => logged.push(a), warn: (...a) => logged.push(a), debug: () => {} };
  const r = await service.forgetSecret(secret, { clearAfterMs: 20 });
  assert.equal(r.removed, 2);
  assert.deepEqual(history.map(([id]) => id), ["4"], "only the password's entries go");
  assert.equal(board.data.toString(), secret, "still pasteable for a moment");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(board.data.length, 0, "cleared after the delay");
  assert.doesNotMatch(JSON.stringify(logged), /Clip-Pass/u, "the value is never logged");

  const again = fakeClipboard({ types: ["text/plain"], data: Buffer.from(secret) }, []);
  await again.service.forgetSecret(secret, { clearAfterMs: 20 });
  await again.service.write({ text: "something newer" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(again.board.data.toString(), "something newer", "a newer copy is left alone");
});
