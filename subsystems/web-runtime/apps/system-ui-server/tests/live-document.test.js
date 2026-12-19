import test from "node:test";
import assert from "node:assert/strict";
import { mergeText, textChanges, changedRanges, diffLines, LiveDocumentWatch, Debouncer } from "../src/client/core/LiveDocument.js";

// EDITOR-live: the shared live-document helper every editing app uses.

const apply = (text, changes) => {
  let out = text;
  for (const change of [...changes].sort((a, b) => b.from - a.from)) out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  return out;
};

test("textChanges reproduces the new text exactly and touches only what changed", () => {
  assert.deepEqual(textChanges("alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\n"), [{ from: 6, to: 10, insert: "BETA" }]);
  assert.deepEqual(textChanges("same", "same"), []);
  // random round trips
  let seed = 7;
  const rand = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const words = ["a", "b", "c\n", "dd\n", "\n", "e f\n"];
  for (let i = 0; i < 300; i++) {
    const make = () => Array.from({ length: rand(12) }, () => words[rand(words.length)]).join("");
    const before = make(), after = make();
    const changes = textChanges(before, after);
    assert.equal(apply(before, changes), after, JSON.stringify({ before, after }));
    for (let k = 1; k < changes.length; k++) assert.ok(changes[k].from >= changes[k - 1].to, "sorted, non-overlapping");
  }
});

test("changedRanges places each change in the new text", () => {
  const before = "one\ntwo\nthree\n", after = "ONE\ntwo\nthree and more\n";
  const changes = textChanges(before, after);
  const ranges = changedRanges(changes);
  assert.deepEqual(ranges.map(range => after.slice(range.from, range.to)), ["ONE", " and more"]);
});

test("mergeText keeps both sides' edits when they touch different lines", () => {
  const base = "title\n\nfirst\nsecond\nthird\n";
  const mine = "title\n\nfirst\nsecond\nthird\nmy new line\n";
  const theirs = "Title (by the Assistant)\n\nfirst\nsecond\nthird\n";
  assert.deepEqual(mergeText(base, mine, theirs), { ok: true, text: "Title (by the Assistant)\n\nfirst\nsecond\nthird\nmy new line\n" });
  // identical change on both sides counts once
  assert.deepEqual(mergeText("a\nb\n", "a\nB\n", "a\nB\n"), { ok: true, text: "a\nB\n" });
  // adjacent but distinct lines merge
  assert.deepEqual(mergeText("a\nb\nc\n", "A\nb\nc\n", "a\nB\nc\n"), { ok: true, text: "A\nB\nc\n" });
});

test("mergeText refuses to guess when both sides change the same lines", () => {
  assert.deepEqual(mergeText("a\nb\nc\n", "a\nmine\nc\n", "a\ntheirs\nc\n"), { ok: false, reason: "overlap" });
  assert.equal(mergeText("a\n", "a\nx\n", "a\ny\n").ok, false, "two insertions at the same point");
});

test("diffLines narrows to the changed lines", () => {
  assert.deepEqual(diffLines("a\nb\nc\nd\n", "a\nX\nc\nY\n"), [{ start: 1, end: 2, lines: ["X\n"] }, { start: 3, end: 4, lines: ["Y\n"] }]);
});

test("LiveDocumentWatch reports real changes once, with the writer, and ignores the app's own saves", async () => {
  const handlers = new Map();
  const socket = { on: (n, f) => handlers.set(n, f), off: n => handlers.delete(n) };
  const calls = [];
  const disk = { "/h/u/a.md": "one\n" };
  let baseline = "one\n";
  const seen = [];
  const watch = new LiveDocumentWatch({
    rpc: async (method, params) => { calls.push([method, params.directoryPath]); },
    socket, read: async p => disk[p], baseline: () => baseline, onChange: (p, content, info) => { seen.push([p, content, info.by]); baseline = content; }, debounceMs: 5
  });
  watch.sync(["/h/u/a.md", null, "relative.txt"]);
  assert.deepEqual(calls, [["FileManagerRpc.watchDirectory", "/h/u"]]);
  handlers.get("directory-changed")({ event: "change", itemPath: "/h/u/a.md" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen, [], "same bytes as the baseline: the app's own save");
  disk["/h/u/a.md"] = "two\n";
  handlers.get("document-file-written")({ path: "/h/u/a.md" });
  handlers.get("directory-changed")({ event: "change", itemPath: "/h/u/a.md" });
  await new Promise(resolve => setTimeout(resolve, 20));
  await watch.queues.get("/h/u/a.md");
  assert.deepEqual(seen, [["/h/u/a.md", "two\n", "assistant"]], "debounced into one report");
  handlers.get("directory-changed")({ event: "change", itemPath: "/h/u/other.md" });
  handlers.get("connect")();
  assert.equal(calls.filter(call => call[0] === "FileManagerRpc.watchDirectory").length, 2, "re-armed after a reconnect");
  watch.dispose();
  assert.deepEqual(calls.at(-1), ["FileManagerRpc.unwatchDirectory", "/h/u"]);
  assert.equal(handlers.size, 0);
});

test("Debouncer runs once after the last schedule", async () => {
  const debouncer = new Debouncer(10);
  let runs = 0;
  debouncer.schedule("a", () => runs++);
  debouncer.schedule("a", () => runs++);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(runs, 1);
});
