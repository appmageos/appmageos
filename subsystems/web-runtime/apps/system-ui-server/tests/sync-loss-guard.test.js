// project/docs/architecture/specs/sync-never-deletes-by-mistake.md
import test from "node:test";
import assert from "node:assert/strict";
import { SyncLossGuard, requireList } from "../src/server/helpers/sync-loss-guard.js";

const ids = (count, from = 0) => Array.from({ length: count }, (_, at) => `i${at + from}`);
function guard() {
  const states = {}, asked = [];
  let time = 0;
  const made = new SyncLossGuard({ state: (id) => (states[id] ||= {}), ask: (...question) => asked.push(question), now: () => time });
  return { guard: made, states, asked, pass: (ms) => { time += ms; } };
}

test("an answer without a list is an error, never an empty list", () => {
  assert.deepEqual(requireList([]), []);
  for (const answer of [undefined, null, {}, "<html>"]) assert.throws(() => requireList(answer), { code: "INCOMPLETE_ANSWER" });
});

test("only a complete answer deletes; anything else is compared again", async () => {
  const { guard: g } = guard();
  for (const complete of [undefined, false, "yes"]) {
    assert.deepEqual(await g.decide("s", { known: ids(5), listed: ids(4), complete }), { remove: [], held: [], sure: false });
  }
  assert.deepEqual(await g.decide("s", { known: ids(5), listed: ids(4), complete: true }), { remove: ["i4"], held: [], sure: true });
  assert.deepEqual(await g.decide("s", { known: ids(5), deleted: ["i1", "unknown"] }), { remove: ["i1"], held: [], sure: true });
});

test("where one can be asked for, only what the other side says it doesn't have is gone", async () => {
  const { guard: g } = guard();
  const answer = { known: ids(6), listed: ids(3), complete: true };
  assert.deepEqual(await g.decide("s", { ...answer, confirm: async () => ["i5", "i0"] }), { remove: ["i5"], held: [], sure: true });
  assert.deepEqual(await g.decide("s", { ...answer, confirm: async () => { throw new Error("offline"); } }), { remove: [], held: [], sure: false });
  assert.deepEqual(await g.decide("s", { ...answer, confirm: async () => undefined }), { remove: [], held: [], sure: false });
});

test("many at once, or everything, is asked about once and waits; what is back is no question any more", async () => {
  const { guard: g, asked, states } = guard();
  const gone = (listed) => g.decide("s", { known: ids(40), listed, complete: true });
  assert.equal((await gone(ids(30))).remove.length, 10);
  assert.equal((await gone(ids(29))).held.length, 11);
  assert.equal((await gone(ids(28))).held.length, 12);
  assert.deepEqual([asked, states.s.gone.length], [[["s", "gone-there"]], 12]);
  assert.equal((await g.decide("s", { known: ids(40), seen: ids(40, 30) })).held.length, 2, "seen again in an answer with only the changes");
  assert.deepEqual(await gone(ids(40)), { remove: [], held: [], sure: true });
  assert.equal(g.held("s").length, 0);
  assert.equal((await g.decide("few", { known: ids(2), listed: [], complete: true })).held.length, 2);
  assert.deepEqual([g.answered("few"), g.held("few")], [ids(2), []]);
  assert.equal((await g.decide("few", { known: ids(2), deleted: ids(2) })).remove.length, 2, "reported one by one, and few");
});

test("a place that is emptied as a matter of course (Trash, Spam) asks nothing, but still needs a complete answer", async () => {
  const { guard: g, asked } = guard();
  const emptied = { known: ids(40), listed: [], question: false };
  assert.deepEqual(await g.decide("trash", { ...emptied, complete: false }), { remove: [], held: [], sure: false });
  assert.equal((await g.decide("trash", { ...emptied, complete: true })).remove.length, 40);
  assert.deepEqual(asked, []);
});

test("another account behind the sign-in stops everything, and is asked once", async () => {
  const { guard: g, asked } = guard();
  let owner = "ada", reads = 0;
  const check = (signIn) => g.checkOwner("s", signIn, async () => { reads += 1; return owner; });
  await check("one"); await check("one");
  assert.equal(reads, 1);
  owner = "bob";
  await assert.rejects(check("two"), { code: "SYNC_OTHER_ACCOUNT" });
  await assert.rejects(check("two"), { code: "SYNC_OTHER_ACCOUNT" });
  assert.deepEqual(asked, [["s", "other-account"]]);
  owner = "ada";
  await check("three");
  owner = null;
  await check("four");
});

test("deletions made here that would empty the account wait, also one by one within a day", () => {
  const { guard: g, asked, pass } = guard();
  let live = 30, sent = 0;
  for (; !g.holdDeletes("s", 1, live - 1); live -= 1) { g.deleteSent("s"); sent += 1; }
  assert.deepEqual([sent, asked], [10, [["s", "deleted-here"]]]);
  assert.equal(g.holdDeletes("s", 1, 100, { asked: true }), true);
  assert.equal(asked.length, 1);
  pass(25 * 60 * 60_000);
  assert.equal(g.holdDeletes("s", 1, live), false, "yesterday's don't count");
  g.deletesAllowed("s");
  assert.equal(g.holdDeletes("s", 0, 0), false);
});
