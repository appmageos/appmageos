import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncSqliteDatabase } from "../src/server/database/AsyncSqliteDatabase.js";
import VoipDatabase from "../src/server/voip/VoipDatabase.js";

test("call history keeps how a call ended, also in a database made before that was stored", async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "voip-history-"));
  const database = new VoipDatabase({ baseDir });
  t.after(() => { database.close?.(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  const old = new AsyncSqliteDatabase(database.dbPath);
  await old.init();
  await old.exec("CREATE TABLE calls (call_id TEXT PRIMARY KEY, account_id TEXT, contact_id TEXT, direction TEXT NOT NULL, peer_uri TEXT NOT NULL, display_name TEXT, state TEXT NOT NULL, reason TEXT, media_owner TEXT NOT NULL, started_at TEXT NOT NULL, established_at TEXT, ended_at TEXT, duration_seconds INTEGER NOT NULL DEFAULT 0, secure INTEGER NOT NULL DEFAULT 0, codec TEXT, contact_snapshot_json TEXT); INSERT INTO calls (call_id,direction,peer_uri,state,media_owner,started_at) VALUES ('old','incoming','sip:a@example.test','ENDED','human','2026-01-01T00:00:00Z');");
  await old.close();
  await database.init();
  await database.saveCall({ callId: "new", direction: "incoming", peerUri: "sip:b@example.test", createdAt: "2026-01-02T00:00:00Z", disposition: "rejected" });
  const { calls } = await database.history();
  assert.deepEqual(calls.map(({ callId, disposition }) => [callId, disposition]), [["new", "rejected"], ["old", null]]);
});

test("deleting one call takes its transcript and outcome with it and leaves the others", async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "voip-delete-"));
  const database = new VoipDatabase({ baseDir });
  t.after(() => { database.close?.(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  await database.init();
  for (const callId of ["one", "two"]) {
    await database.saveCall({ callId, direction: "outgoing", peerUri: "sip:a@example.test", createdAt: "2026-01-02T00:00:00Z" });
    await database.saveOutcome({ callId, direction: "outgoing", startedAt: "2026-01-02T00:00:00Z" }, [{ speaker: "user", text: "Hello" }]);
  }
  assert.equal(await database.deleteCall("one"), true);
  assert.equal(await database.deleteCall("one"), false);
  assert.deepEqual((await database.history()).calls.map(call => call.callId), ["two"]);
  assert.equal(await database.getOutcome("one"), null);
  assert.equal((await database.db.get("SELECT COUNT(*) AS n FROM call_transcripts WHERE call_id = 'one'")).n, 0);
  assert.equal((await database.getOutcome("two")).transcript.length, 1);
});

test("deleting calls gives the Assistant neither its minutes of the day back nor another call to the same number", async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "voip-usage-"));
  let database = new VoipDatabase({ baseDir });
  t.after(() => { database.close?.(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  await database.init();
  const day = "2026-01-02T00:00:00.000Z", call = (callId, assistantSeconds) => ({ callId, accountId: "line", direction: "outgoing", normalizedPeer: "+12025550147", startedAt: "2026-01-02T09:00:00.000Z", assistantSeconds });
  const seconds = async () => (await database.assistantUsageSince(day, { accountId: "line" })).assistantSecondsToday;
  const attempts = async (normalizedPeer = "+12025550147") => (await database.assistantUsageSince(day, { accountId: "line", normalizedPeer })).attemptsToNumberToday;
  for (const [callId, spoke] of [["one", 600], ["two", 300]]) {
    await database.saveCall({ callId, direction: "outgoing", peerUri: "sip:+12025550147@example.test", createdAt: "2026-01-02T09:00:00.000Z" });
    await database.saveOutcome(call(callId, spoke), []);
  }
  await database.db.exec("DROP TABLE assistant_usage"); await database.close(); // as before this was counted apart
  database = new VoipDatabase({ baseDir });
  await database.init();
  assert.equal(await seconds(), 900, "an update does not lose the count");
  assert.deepEqual([await attempts(), await attempts("+12025550148")], [2, 0]);
  await database.deleteCall("one"); assert.equal(await seconds(), 900);
  await database.clear(); assert.equal(await seconds(), 900);
  assert.equal(await attempts(), 2, "the person called is still protected");
  await database.saveUsage(call("late", 60)); assert.deepEqual([await seconds(), await attempts()], [960, 3]);
  await database.saveUsage({ ...call("in", 0), direction: "incoming" }); assert.equal(await attempts(), 3, "a call that came in is no attempt");
  await database.close(); database = new VoipDatabase({ baseDir }); await database.init();
  assert.equal(await attempts(), 3, "also after a restart");
  assert.equal(JSON.stringify(await database.db.all("SELECT * FROM assistant_usage")).includes("2025550147"), false);
  await database.sweep(30, new Date("2026-01-05T00:00:00Z")); assert.deepEqual([await seconds(), await attempts()], [0, 0], "not kept longer than it is needed");
});

test("the search and Missed look through all calls, not only the newest ones", async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "voip-search-"));
  const database = new VoipDatabase({ baseDir });
  t.after(() => { database.close?.(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  await database.init();
  const save = (n, more) => database.saveCall({ callId: `c${n}`, direction: "outgoing", peerUri: "sip:+12025550100@example.test", createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), ...more });
  await save(0, { displayName: "\u00c9lodie \u0100", direction: "incoming", disposition: "missed" });
  await save(1, { peerUri: "sip:+12025550147@example.test", direction: "incoming", disposition: "rejected" });
  await save(2, { displayName: "100% of_it" });
  for (let n = 3; n < 160; n += 1) await save(n, { displayName: `Caller ${n}` });
  const ids = async query => { const { total, calls } = await database.history(query); return [total, calls.map(call => call.callId)]; };
  assert.deepEqual(await ids({ search: "\u00e9LODIE \u0101" }), [1, ["c0"]]);
  assert.deepEqual(await ids({ search: "(202) 555-0147" }), [1, ["c1"]]);
  assert.deepEqual(await ids({ search: "% of_" }), [1, ["c2"]], "no wildcards");
  assert.deepEqual(await ids({ missed: true }), [1, ["c0"]]);
  assert.deepEqual(await ids({ missed: true, search: "caller" }), [0, []]);
  assert.deepEqual(await ids({ search: "caller", limit: 2, offset: 100 }), [157, ["c59", "c58"]]);
  assert.equal((await database.history()).total, 160);
});
