// Spec: app-spec.md, "Closing never loses work": unsaved work survives a crash.
import test from "node:test";
import assert from "node:assert/strict";
import { DocumentDrafts } from "../src/client/core/DocumentDrafts.js";
import { UnsavedWorkGuard } from "../src/client/core/UnsavedWorkGuard.js";
import { draftStore } from "./helpers/draft-store.js";

const open = (store, windowId, appId = "a.b") => { const drafts = new DocumentDrafts({ appId, ...store.window(windowId) }); drafts.start(); return drafts; };

test("a draft goes to the next window only when its own window is gone, and only once", async () => {
  const store = draftStore();
  const one = open(store, "w1");
  await one.keep("t1", { title: "notes" }, { content: "hello" });
  const two = open(store, "w2");
  assert.deepEqual(await two.takeOver(async () => "x"), []);
  store.crash("w1");
  const seen = [];
  assert.deepEqual(await two.takeOver(async (draft) => { seen.push(draft); return "t2"; }), ["t2"]);
  assert.deepEqual([seen[0].title, seen[0].parts.content, seen[0].tabId], ["notes", "hello", "t1"]);
  // Crashed again before anything was typed: still there, once.
  store.crash("w2");
  assert.deepEqual(await open(store, "w3").takeOver(async () => "t3"), ["t3"]);
});

test("another app's drafts are left alone, and one that can't be opened stays", async () => {
  const store = draftStore();
  await open(store, "w1").keep("t1", {}, { content: "mine" });
  store.crash("w1");
  assert.deepEqual(await open(store, "w2", "c.d").takeOver(async () => "x"), []);
  assert.deepEqual(await open(store, "w3").takeOver(async () => null), []);
  assert.deepEqual(await open(store, "w4").takeOver(async () => "t"), ["t"]);
});

test("a big part is written once, a dropped draft is gone with all its parts", async () => {
  const store = draftStore(), drafts = open(store, "w1"), big = "x".repeat(1000);
  const writes = [], { write } = store.database;
  store.database.write = function (values) { writes.push(values.map(([key]) => key.split("|")[3] || "about")); return write.call(this, values); };
  await drafts.keep("t", { n: 1 }, { content: big, paint: "p1" });
  await drafts.keep("t", { n: 2 }, { content: big, paint: "p2" });
  await drafts.keep("t", { n: 3 }, { content: big });
  assert.deepEqual(writes, [["about", "content", "paint"], ["about", "paint"], ["about", "paint"]]);
  assert.equal(store.map.size, 2);
  await drafts.drop("t");
  assert.equal(store.map.size, 0);
});

test("a draft that could not be stored is tried whole again", async () => {
  const store = draftStore(), drafts = open(store, "w1");
  store.database.fail = new Error("no space");
  await assert.rejects(drafts.keep("t", {}, { content: "a" }));
  store.database.fail = null;
  await drafts.keep("t", {}, { content: "a" });
  assert.equal([...store.map.values()].includes("a"), true);
});

test("Don't Save gives the work up before the window may close; Cancel does not", async () => {
  for (const [answer, given] of [["discard", ["d"]], ["cancel", []], ["save", []]]) {
    const gone = [];
    let items = [{ id: "d", title: "d" }];
    const guard = new UnsavedWorkGuard({ t: (text) => text, unsavedWork: () => items, askUnsaved: async () => answer, saveUnsavedWork: async () => { items = []; return true; }, forgetUnsavedWork: async (list) => { gone.push(...list.map((item) => item.id)); } });
    await guard.confirmClose();
    assert.deepEqual(gone, given, answer);
  }
});

test("a recovered draft that can't be stored again is opened, reported, and stays where it was", async () => {
  const store = draftStore();
  const one = open(store, "w1");
  await one.keep("t1", {}, { content: "a" });
  await one.keep("t2", {}, { content: "b" });
  store.crash("w1");
  store.database.fail = Object.assign(new Error("full"), { name: "QuotaExceededError" });
  const reported = [], seen = [];
  const opened = await open(store, "w2").takeOver(async (draft) => { seen.push(draft.parts.content); return `new-${draft.tabId}`; }, (error) => reported.push(error.message));
  assert.deepEqual([opened, seen, reported], [["new-t1", "new-t2"], ["a", "b"], ["full", "full"]]);
  store.database.fail = null; store.crash("w2");
  assert.equal((await open(store, "w3").takeOver(async (draft) => draft.tabId)).length, 2);
});
