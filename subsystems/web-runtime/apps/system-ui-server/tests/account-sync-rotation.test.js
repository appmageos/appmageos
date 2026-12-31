// sync-p1 review: removing a computer rotates the key durably. Everything is prepared before the
// first change (complete device pages, every envelope, every collection readable); then the key
// generation is bumped (stale writers refused), every collection is re-encrypted from the portal
// (unselected ones too), and a completion marker publishes the switch at once. An interruption at
// any step resumes after a restart; an incomplete resend shows in Settings and retries.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";
import { decryptRecord, encryptRecord } from "../src/server/sync/SyncCrypto.js";
import { randomBytes } from "node:crypto";

// Each test sets up three computers and runs a real key rotation through the atomic state writes
// (file + directory fsync per save, about sixty saves per computer): ~3-4.5 s alone, more when the
// whole suite runs at once. bun's 5 s default cut one off under load; the I/O is the point here.
const SLOW = { timeout: 30_000 };

async function fleet(home) {
  const portal = fakePortal();
  const stores = {};
  const mk = async (n, s = stores[n] ||= { keyStore: memoryStore(), deviceKeyStore: memoryStore(), pendingKeyStore: memoryStore(), settings: fakeSettings(DEFAULTS()) }) =>
    computer({ portal, home: path.join(home, n), ...s });
  const a = await mk("a"); await a.setSync({ on: true });
  const b = await mk("b"); await b.useSyncCode((await a.syncCode()).code); await b.setSync({ on: true, kinds: { history: true } });
  const c = await mk("c"); await c.useSyncCode((await a.syncCode()).code); await c.setSync({ on: true });
  for (const x of [a, b, c]) await x.syncNow();
  // History is on only on b: on a it is unselected, and must survive a's rotation.
  await b.reconcile("history", [{ id: "h1", data: { url: "https://kept.example/", title: "kept", visitCount: 1, lastVisitTime: Date.now() } }]);
  const restart = (n) => mk(n);
  return { portal, a, b, c, restart, id: async (x) => (await x.loadState()).device.id };
}

async function settled({ portal, b, c }, key, oldKey) {
  // Every record on the account opens with the new key; the unselected history survived.
  for (const r of portal.rows.values()) {
    if (!r.payload || ["devices", "keyreq", "keyresp", "keygrant", "keyrotate"].includes(r.collection)) continue;
    assert.doesNotThrow(() => decryptRecord(key, r.collection, r.id, r.payload), `${r.collection}/${r.id} opens with the new key`);
    assert.throws(() => decryptRecord(oldKey, r.collection, r.id, r.payload));
  }
  assert.equal(decryptRecord(key, "history", "h1", portal.live("history").find((r) => r.id === "h1").payload).data.url, "https://kept.example/");
  await b.syncNow();
  assert.deepEqual(await b.localKey(), key, "a remaining computer takes the new key");
  await assert.rejects(c.syncNow());
  assert.notDeepEqual(await c.localKey(), key, "the removed one is cut off");
}

test("an uninterrupted removal: all collections re-encrypted, others get the key, the removed one is cut off", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  const oldKey = Buffer.from(await f.a.localKey());
  // Since when each computer names its deletions: what the row says, else the row's own change number.
  const names = (k) => Object.fromEntries(f.portal.live("meta").filter((r) => r.id.startsWith("names-")).map((r) => [r.id, Number(decryptRecord(k, "meta", r.id, r.payload).since) || Number(r.modified)]));
  const since = names(oldKey);
  assert.equal(Object.keys(since).length, 3);
  await f.a.removeComputer({ computerId: await f.id(f.c) });
  const key = await f.a.localKey();
  assert.notDeepEqual(key, oldKey);
  assert.equal(f.portal.generation, 1);
  assert.equal((await f.a.status()).rotation, null);
  assert.deepEqual(names(key), since, "since when each computer names its deletions is kept");
  await settled(f, key, oldKey);
}));

// "promoted": the key is saved and the pending copy removed, but the completed checkpoint isn't.
for (const step of ["prepared", "bumped", "publishing", "published", "promoted", "completed"]) {
  test(`interrupted at "${step}": a restart resumes and finishes the same rotation`, SLOW, () => withHomes(async (home) => {
    const f = await fleet(home);
    const oldKey = Buffer.from(await f.a.localKey());
    f.a.rotationFault = (at) => { if (at === step) throw Object.assign(new Error(`power lost at ${step}`), { code: "TEST_CRASH" }); };
    await assert.rejects(f.a.removeComputer({ computerId: await f.id(f.c) }), { code: "TEST_CRASH" });
    if (step !== "completed" && step !== "promoted") {
      // Until the switch is published, a remaining computer waits instead of mixing keys.
      if (step === "published") await assert.rejects(f.b.syncNow(), { code: "SYNC_ROTATING" });
      // Before that, b may still read the old-key data (consistent); any write it tries is refused.
      else await f.b.syncNow().catch((e) => assert.ok(["SYNC_ROTATING", "SYNC_STALE_GENERATION"].includes(e.code), e.code));
      assert.deepEqual(await f.b.localKey(), oldKey);
    }
    const a2 = await f.restart("a");
    assert.equal((await a2.status()).rotation?.pending, true, "Settings shows the unfinished rotation");
    await a2.syncNow();
    const key = await a2.localKey();
    assert.notDeepEqual(key, oldKey);
    assert.equal((await a2.status()).rotation, null);
    assert.equal(f.portal.generation, 1, "one rotation, not two");
    await settled(f, key, oldKey);
  }));
}

test("nothing changes on the account until everything is prepared: an unreadable page aborts cleanly", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  const before = JSON.stringify([...f.portal.rows.values()]);
  f.portal.pageSize = 1;
  f.portal.fail = (collection, op) => (collection === "history" && op === "read" ? Object.assign(new Error("offline"), { code: "SYNC_OFFLINE" }) : null);
  await assert.rejects(f.a.removeComputer({ computerId: await f.id(f.c) }), { code: "SYNC_OFFLINE" });
  assert.equal(f.portal.generation, 0);
  assert.equal(JSON.stringify([...f.portal.rows.values()]), before);
  assert.equal((await f.a.status()).rotation, null);
}));

test("device records are read to the last page before sealing: every remaining computer gets the key", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  f.portal.pageSize = 1;
  const oldKey = Buffer.from(await f.a.localKey());
  await f.a.removeComputer({ computerId: await f.id(f.c) });
  f.portal.pageSize = Infinity;
  await settled(f, await f.a.localKey(), oldKey);
}));

test("a stale writer is refused after the bump, concurrently and afterwards", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  f.a.rotationFault = (at) => { if (at === "bumped") throw Object.assign(new Error("pause"), { code: "TEST_CRASH" }); };
  await assert.rejects(f.a.removeComputer({ computerId: await f.id(f.c) }), { code: "TEST_CRASH" });
  // b and c still hold the old key: their writes land nowhere.
  const rows = f.portal.rows.size;
  await assert.rejects(f.c.reconcile("bookmarks", [{ id: "x", data: { url: "https://stale.example/" } }]));
  assert.ok(f.portal.rejected.length > 0);
  assert.equal(f.portal.rows.size, rows);
  const a2 = await f.restart("a");
  await a2.syncNow();
  await assert.rejects(f.c.reconcile("bookmarks", [{ id: "y", data: { url: "https://stale2.example/" } }]));
  assert.equal(f.portal.live("bookmarks").some((r) => r.id === "x" || r.id === "y"), false);
}));

test("an incomplete resend is shown and retried", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  let failResend = true;
  f.a.rotationFault = (at) => { if (at === "resend" && failResend) throw Object.assign(new Error("offline"), { code: "SYNC_OFFLINE" }); };
  const out = await f.a.removeComputer({ computerId: await f.id(f.c) });
  assert.equal(out.resendPending, true);
  const st = (await f.a.status()).rotation;
  assert.equal(st.pending, true);
  assert.equal(st.step, "resend");
  assert.equal(st.error, "SYNC_OFFLINE");
  failResend = false;
  await f.a.syncNow();
  assert.equal((await f.a.status()).rotation, null);
}));

test("a record no key here can open aborts the removal before anything changes; it is never deleted", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  const foreign = encryptRecord(randomBytes(32), "history", "alien", { data: "x" });
  await f.portal.write("history", [{ id: "alien", payload: foreign }], "elsewhere", { generation: f.portal.generation });
  const before = JSON.stringify([...f.portal.rows.values()]);
  const oldKey = Buffer.from(await f.a.localKey());
  await assert.rejects(f.a.removeComputer({ computerId: await f.id(f.c) }), { code: "SYNC_UNREADABLE" });
  assert.equal(JSON.stringify([...f.portal.rows.values()]), before, "the account is untouched");
  assert.equal(f.portal.generation, 0);
  assert.deepEqual(await f.a.localKey(), oldKey);
  assert.equal((await f.a.status()).rotation, null);
}));

test("a record that turns unreadable between prepare and publish is preserved as it is, not tombstoned", SLOW, () => withHomes(async (home) => {
  const f = await fleet(home);
  const foreign = encryptRecord(randomBytes(32), "history", "late", { data: "x" });
  f.a.rotationFault = async (at) => {
    // Admitted before the bump: an old-generation write lands after prepare read everything.
    if (at === "prepared") await f.portal.write("history", [{ id: "late", payload: foreign }], "elsewhere", { generation: f.portal.generation });
  };
  await f.a.removeComputer({ computerId: await f.id(f.c) });
  const row = f.portal.rows.get("history/late");
  assert.equal(row.deleted, false);
  assert.equal(row.payload, foreign, "kept byte for byte");
}));
