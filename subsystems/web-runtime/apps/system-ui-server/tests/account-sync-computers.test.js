// sync-p1: "Computers I sync to" with Remove. Remove rotates the sync key, re-encrypts on a
// remaining computer and cuts the removed one off (account-sync.md "Computers I sync to").
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { DEVICES_COLLECTION, decodeDevice } from "../src/server/sync/SyncDevices.js";

// Each test sets up computers and runs real key rotations through the atomic state writes (file +
// directory fsync per save). Fine alone, but bun's 5 s default cut one off when the whole suite runs
// at once; the I/O is the point here (same budget as account-sync-rotation).
const SLOW = { timeout: 30_000 };

async function three(home) {
  const portal = fakePortal();
  const mk = async (n) => computer({ portal, home: path.join(home, n), settings: fakeSettings(DEFAULTS()) });
  const a = await mk("a"); await a.setSync({ on: true });
  const b = await mk("b"); await b.useSyncCode((await a.syncCode()).code); await b.setSync({ on: true });
  const c = await mk("c"); await c.useSyncCode((await a.syncCode()).code); await c.setSync({ on: true });
  for (const x of [a, b, c]) await x.syncNow();
  return { portal, a, b, c };
}

test("every computer that syncs is listed, with this one marked; the outline is readable by the portal, not forgeable", SLOW, () => withHomes(async (home) => {
  const { portal, a, b, c } = await three(home);
  const list = (await a.computers()).computers;
  assert.equal(list.length, 3);
  assert.deepEqual(list.filter((x) => x.here).map((x) => x.id), [(await a.loadState()).device.id]);
  assert.ok(list.every((x) => x.kind === "computer" && x.lastSeen > 0));
  // The portal sees names (the outline MageLink shows), never the key; a record it adds isn't accepted.
  const row = portal.live(DEVICES_COLLECTION)[0];
  assert.ok(decodeDevice(row.payload, row.id).name);
  const forged = { ...JSON.parse(Buffer.from(row.payload, "base64url")), name: "evil", publicKey: Buffer.alloc(32, 7).toString("base64url") };
  await portal.write(DEVICES_COLLECTION, [{ id: "evil-1", payload: Buffer.from(JSON.stringify(forged)).toString("base64url") }], "evil-1");
  assert.equal((await a.computers()).computers.length, 3, "a record without the sync key's MAC is not listed");
  void b; void c;
}));

test("Remove: a new key reaches the remaining computers; the removed one is cut off; data is re-encrypted", SLOW, () => withHomes(async (home) => {
  const { portal, a, b, c } = await three(home);
  const oldKey = Buffer.from(await a.localKey());
  const cId = (await c.loadState()).device.id;
  const out = await a.removeComputer({ computerId: cId });
  assert.equal(out.ok, true);
  const newKey = await a.localKey();
  assert.notDeepEqual(newKey, oldKey, "the key rotated");
  assert.equal((await a.status()).recoverySaved, false, "the new recovery code is shown to save again");
  // b receives the new key on its next sync, sealed to its own device key.
  await b.syncNow();
  assert.deepEqual(await b.localKey(), newKey);
  // c is cut off: its key no longer matches and nothing was sealed to it.
  await assert.rejects(c.syncNow(), (e) => e.code === "SYNC_KEY_MISMATCH" || e.code === "SYNC_NEEDS_CODE");
  assert.deepEqual(await c.localKey(), oldKey);
  // Nothing on the portal opens with the old key any more (re-encrypted).
  const { decryptRecord } = await import("../src/server/sync/SyncCrypto.js");
  const encrypted = [...portal.rows.values()].filter((r) => r.payload && r.collection.startsWith("settings-"));
  assert.ok(encrypted.length > 0);
  for (const r of encrypted) assert.throws(() => decryptRecord(oldKey, r.collection, r.id, r.payload));
  assert.deepEqual((await a.computers()).computers.map((x) => x.id).sort(), [(await a.loadState()).device.id, (await b.loadState()).device.id].sort());
}));

test("Remove is the person's: the Assistant can't; this computer can't remove itself; Report lost is the same with a hook", SLOW, () => withHomes(async (home) => {
  const { a, c } = await three(home);
  const cId = (await c.loadState()).device.id;
  await assert.rejects(runAsAgent(() => a.removeComputer({ computerId: cId })), { code: "HUMAN_ONLY" });
  await assert.rejects(a.removeComputer({ computerId: (await a.loadState()).device.id }), { code: "SYNC_REMOVE_SELF" });
  const lost = [];
  a.onComputerLost = async (info) => lost.push(info);
  await a.removeComputer({ computerId: cId, reason: "lost" });
  assert.deepEqual(lost.map((l) => l.computerId), [cId]);
}));
