// Live sync test, 2026-12-13: a computer that once held the sync key couldn't recover after the
// account's key changed (Start over elsewhere, a rotation, or removed and added back). Its key is
// stale: Settings says so and offers both ways in; the stale key is replaced only by one that
// opens the account's key check, so a failed attempt keeps it.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";
import { REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION, decodeRequest, newKeyResponse, encodeResponse, handoverSession, sealKey } from "../src/server/sync/SyncHandover.js";
import { newSyncKey } from "../src/server/sync/SyncCrypto.js";

async function pair(home) {
  const portal = fakePortal();
  const a = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await a.setSync({ on: true });
  const b = await computer({ portal, home: path.join(home, "b"), settings: fakeSettings(DEFAULTS()), keyStore: memoryStore() });
  await b.useSyncCode((await a.syncCode()).code);
  await b.setSync({ on: true });
  await b.syncNow();
  return { portal, a, b };
}

/** An approver that seals `key` for whichever device asks (the hand-over protocol only). */
async function approve(portal, key, id = "approver-1") {
  const row = (await portal.read(REQUEST_COLLECTION, 0)).records.find((r) => !r.deleted && r.id !== id);
  const request = decodeRequest(row.payload);
  const made = await newKeyResponse(request, { responderId: id, kind: "computer" });
  await portal.write(RESPONSE_COLLECTION, [{ id: row.id, payload: encodeResponse(made.response) }], id);
  return {
    async allow(computerSide) {
      await computerSide.checkKeyGrant(); // reveals the new side's key
      const revealed = decodeRequest((await portal.read(REQUEST_COLLECTION, 0)).records.find((r) => r.id === row.id).payload);
      const session = await handoverSession({ privateKey: made.privateKey, peerPublic: revealed.publicKey,
        transcript: { requestId: request.requestId, commitment: made.commitment, newPublic: revealed.publicKey, existingPublic: made.publicKey } });
      await portal.write(GRANT_COLLECTION, [{ id: row.id, payload: sealKey(key, session) }], id);
    },
  };
}

test("after Start over elsewhere: the key is stale, Settings is told, and both ways in are allowed", () => withHomes(async (home) => {
  const { a, b } = await pair(home);
  const old = Buffer.from(await b.localKey());
  await a.startOver();
  await assert.rejects(b.syncNow(), { code: "SYNC_KEY_MISMATCH" });
  const st = await b.status();
  assert.equal(st.keyStale, true);
  assert.equal(st.recoverySaved, false);
  await b.requestKey(); // was SYNC_HAS_KEY
  assert.ok((await b.status()).waitingForKey, "waiting for the hand-over");
  assert.deepEqual(await b.localKey(), old, "kept until a verified key arrives");
}));

test("a hand-over that doesn't match the account keeps the old key; a verified one replaces it", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  const old = Buffer.from(await b.localKey());
  await a.startOver();
  await assert.rejects(b.syncNow(), { code: "SYNC_KEY_MISMATCH" });
  await b.requestKey();
  const wrong = await approve(portal, newSyncKey());
  await wrong.allow(b);
  await assert.rejects(b.checkKeyGrant());
  assert.deepEqual(await b.localKey(), old, "a failed attempt keeps the old key");
  await assert.rejects(b.useSyncCode("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA").catch((e) => { throw e; }));
  assert.deepEqual(await b.localKey(), old, "a wrong code keeps it too");
  assert.equal((await b.status()).keyStale, true);
}));

test("a verified hand-over replaces the stale key and sync works again", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  await assert.rejects(b.syncNow(), { code: "SYNC_KEY_MISMATCH" });
  await b.requestKey();
  const right = await approve(portal, await a.localKey());
  await right.allow(b);
  assert.equal((await b.checkKeyGrant()).received, true);
  assert.deepEqual(await b.localKey(), await a.localKey());
  await b.syncNow();
  const st = await b.status();
  assert.equal(st.keyStale, false);
  assert.equal(st.waitingForKey, undefined);
}));

test("removed from sync, then added back with the recovery code", () => withHomes(async (home) => {
  const { a, b } = await pair(home);
  await a.removeComputer({ computerId: (await b.loadState()).device.id });
  await assert.rejects(b.syncNow(), (e) => ["SYNC_KEY_MISMATCH", "SYNC_STALE_GENERATION"].includes(e.code));
  assert.equal((await b.status()).keyStale, true);
  await b.useSyncCode((await a.syncCode()).code);
  await b.syncNow();
  assert.deepEqual(await b.localKey(), await a.localKey());
  assert.equal((await b.status()).keyStale, false);
}));

// A review found: replacing an existing key needs a present, verified key check, and a
// stale key found by requestKey (before any local sync) is recorded so the hand-over shows and polls.
test("an existing key is never replaced when the account's key check is missing (code or hand-over)", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  await assert.rejects(b.syncNow(), { code: "SYNC_KEY_MISMATCH" });
  const old = Buffer.from(await b.localKey());
  const code = (await a.syncCode()).code;
  await b.requestKey();
  const right = await approve(portal, await a.localKey());
  await right.allow(b);
  const read = portal.read.bind(portal);
  portal.read = async (name, ...rest) => (name === "meta" ? { ok: true, records: [], more: false, cursor: 0 } : read(name, ...rest));
  await assert.rejects(b.useSyncCode(code), { code: "SYNC_NO_KEY_CHECK" });
  assert.deepEqual(await b.localKey(), old, "the recovery code path keeps the old key");
  await assert.rejects(b.checkKeyGrant(), { code: "SYNC_NO_KEY_CHECK" });
  assert.deepEqual(await b.localKey(), old, "the hand-over path keeps it too");
  portal.read = read;
  assert.equal((await b.checkKeyGrant()).received, true, "with the key check back, the verified grant is taken");
}));

test("requestKey right after Start over elsewhere (no local sync yet) records the stale key: the hand-over shows and completes", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  await b.requestKey();
  const st = await b.status();
  assert.equal(st.keyStale, true);
  assert.ok(st.waitingForKey, "the live request is shown");
  const right = await approve(portal, await a.localKey());
  await right.allow(b);
  assert.equal((await b.checkKeyGrant()).received, true, "and polled to completion");
  assert.deepEqual(await b.localKey(), await a.localKey());
}));

// Live test bug 2 (2026-12-13): after a rotation the removed or stale computer's key request was
// stamped with its old generation and refused by the store, so the hand-over never started.
// The hand-over messages aren't sync-key data: they go out on the account's current generation.
test("after a rotation, a removed computer's key request reaches the other device and, once approved there, it syncs again", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  const bId = (await b.loadState()).device.id;
  await a.removeComputer({ computerId: bId });
  assert.equal(portal.generation, 1);
  await assert.rejects(b.syncNow());
  await b.requestKey();
  assert.equal((await b.status()).keyRequestError ?? null, null);
  await a.keyRequests(); // a answers
  assert.ok((await b.checkKeyGrant()).checkCode, "b shows the check code");
  const [req] = (await a.keyRequests()).requests;
  assert.equal(req.computerId, bId, "the request reached the other device");
  assert.equal((await b.checkKeyGrant()).received, false, "no key without the person's approval");
  assert.notDeepEqual(await b.localKey(), await a.localKey());
  await a.approveKeyRequest({ computerId: bId, requestId: req.requestId });
  assert.equal((await b.checkKeyGrant()).received, true);
  await b.syncNow();
  assert.deepEqual(await b.localKey(), await a.localKey());
  assert.equal((await b.status()).keyStale, false);
}));

test("a key request that can't be sent is reported with no endless wait, and can be retried", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  portal.fail = (collection, op) => (collection === "keyreq" && op === "write" ? Object.assign(new Error("down"), { code: "SYNC_PORTAL_REFUSED" }) : null);
  await assert.rejects(b.requestKey(), { code: "SYNC_PORTAL_REFUSED" });
  let st = await b.status();
  assert.equal(st.waitingForKey, undefined, "never 'Waiting…' for a request that wasn't sent");
  assert.equal(st.keyRequestError?.code, "SYNC_PORTAL_REFUSED");
  portal.fail = null;
  await b.requestKey();
  st = await b.status();
  assert.ok(st.waitingForKey);
  assert.equal(st.keyRequestError, null);
}));

// Live item 5 (2026-12-13): once the new computer has the key, its request, the answer and the
// grant leave the portal, even if the approver answered again meanwhile or a delete failed (next tick).
test("after a hand-over, no hand-over record of this computer stays live; a failed delete is retried on the next sync", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  await b.requestKey();
  const right = await approve(portal, await a.localKey());
  await right.allow(b);
  const bId = (await b.loadState()).device.id;
  const live = () => ["keyreq", "keyresp", "keygrant"].filter((c) => [...portal.rows.values()].some((r) => r.collection === c && r.id === bId && !r.deleted));
  let failOnce = true;
  portal.fail = (collection, op) => (collection === "keyresp" && op === "write" && failOnce ? (failOnce = false, Object.assign(new Error("down"), { code: "SYNC_PORTAL_REFUSED" })) : null);
  assert.equal((await b.checkKeyGrant()).received, true);
  portal.fail = null;
  assert.deepEqual(live(), ["keyresp"], "the failed delete left the answer");
  await b.syncNow();
  assert.deepEqual(live(), [], "retried on the next sync");
}));

test("the request is withdrawn first, so an approver answering mid-cleanup can't leave a live answer", () => withHomes(async (home) => {
  const { portal, a, b } = await pair(home);
  await a.startOver();
  await b.requestKey();
  const right = await approve(portal, await a.localKey());
  await right.allow(b);
  const bId = (await b.loadState()).device.id;
  const order = [];
  const write = portal.write.bind(portal);
  portal.write = async (collection, records, ...rest) => { if (records.some((r) => r.deleted && r.id === bId)) order.push(collection); return write(collection, records, ...rest); };
  await b.checkKeyGrant();
  assert.equal(order[0], "keyreq");
}));
