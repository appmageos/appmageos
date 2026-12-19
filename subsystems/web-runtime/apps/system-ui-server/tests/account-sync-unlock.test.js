// sync-p1: how a new computer unlocks personal sync in 0.3.
//  1. "Approve on another device": the six-digit hand-over from any device already syncing,
//     including the MageLink phone app once it is an approved device.
//  2. "Use your recovery code": the sync code, typed on the new computer.
// The recovery code is shown once at first sync; later "Show recovery code" needs the person's
// password. No sync passphrase in 0.3.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";
import { REQUEST_COLLECTION, RESPONSE_COLLECTION, GRANT_COLLECTION, decodeRequest, newKeyRequest, encodeRequest, revealRequest,
  newKeyResponse, encodeResponse, decodeResponse, handoverSession, sealKey, openKey } from "../src/server/sync/SyncHandover.js";

/**
 * A phone approver written only against the hand-over protocol (no AccountSyncService): what the
 * MageLink phone app implements with WebCrypto (X25519, HKDF-SHA-256, AES-256-GCM).
 */
function phone({ portal, key, id = "phone-1" }) {
  let answer = null;
  return {
    async answer() {
      const row = (await portal.read(REQUEST_COLLECTION, 0)).records.find((r) => !r.deleted && r.id !== id);
      const request = decodeRequest(row.payload);
      const made = await newKeyResponse(request, { responderId: id, kind: "phone" });
      answer = { computerId: row.id, ...made, requestId: request.requestId };
      await portal.write(RESPONSE_COLLECTION, [{ id: row.id, payload: encodeResponse(made.response) }], id);
    },
    async code() {
      const request = decodeRequest((await portal.read(REQUEST_COLLECTION, 0)).records.find((r) => r.id === answer.computerId).payload);
      this.session = await handoverSession({ privateKey: answer.privateKey, peerPublic: request.publicKey,
        transcript: { requestId: answer.requestId, commitment: answer.commitment, newPublic: request.publicKey, existingPublic: answer.publicKey } });
      return this.session.checkCode;
    },
    async allow() { await portal.write(GRANT_COLLECTION, [{ id: answer.computerId, payload: sealKey(key, this.session) }], id); },
  };
}

test("approve on another device: the MageLink phone app can be the approver", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true });
  const key = await first.localKey();
  const fresh = await computer({ portal, home: path.join(home, "b"), settings: fakeSettings(DEFAULTS()) });
  await fresh.requestKey();
  const p = phone({ portal, key });
  await p.answer();
  const shown = await fresh.checkKeyGrant();
  assert.match(shown.checkCode, /^\d{3} \d{3}$/u);
  assert.equal(await p.code(), shown.checkCode, "the person compares the same six digits on the phone");
  const st = await fresh.status();
  assert.equal(st.waitingForKey.approver, "phone", "the new computer says where it was answered");
  await p.allow();
  assert.equal((await fresh.checkKeyGrant()).received, true);
  assert.deepEqual(await fresh.localKey(), key);
}));

test("a phone asking for the key is listed as a phone on the computer that allows it", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true });
  const { request, publicKey, privateKey } = await newKeyRequest({ computer: "Pixel", kind: "phone" });
  assert.equal(decodeRequest(encodeRequest(request)).kind, "phone");
  await portal.write(REQUEST_COLLECTION, [{ id: "phone-1", payload: encodeRequest(request) }], "phone-1");
  await first.keyRequests();
  const response = decodeResponse((await portal.read(RESPONSE_COLLECTION, 0)).records[0].payload);
  assert.equal(response.kind, "computer");
  await portal.write(REQUEST_COLLECTION, [{ id: "phone-1", payload: encodeRequest(revealRequest(request, publicKey)) }], "phone-1");
  const listed = (await first.keyRequests()).requests;
  assert.deepEqual(listed.map((r) => [r.computer, r.kind]), [["Pixel", "phone"]]);
  await first.approveKeyRequest({ computerId: "phone-1", requestId: request.requestId });
  const session = await handoverSession({ privateKey, peerPublic: response.publicKey,
    transcript: { requestId: request.requestId, commitment: request.commitment, newPublic: publicKey, existingPublic: response.publicKey } });
  const grant = (await portal.read(GRANT_COLLECTION, 0)).records[0];
  assert.deepEqual(openKey(grant.payload, session), await first.localKey());
}));

test("use your recovery code: no other device needed", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true });
  const { code } = await first.syncCode();
  const fresh = await computer({ portal, home: path.join(home, "b"), settings: fakeSettings(DEFAULTS()) });
  assert.equal((await fresh.useSyncCode(code)).verified, true);
}));

test("the recovery code: shown freely until the person saved it, then only with their password", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  const tried = [];
  first.passwordCheck = async (password) => { tried.push(password); return password === "right"; };
  await first.setSync({ on: true });
  assert.match((await first.syncCode()).code, /\S/u, "first sync: shown once to save it");
  await first.acknowledgeRecovery();
  await assert.rejects(first.syncCode(), { code: "SYNC_PASSWORD_NEEDED" });
  await assert.rejects(first.syncCode({ password: "wrong" }), { code: "SYNC_PASSWORD_WRONG" });
  assert.match((await first.syncCode({ password: "right" })).code, /\S/u);
  assert.deepEqual(tried, ["wrong", "right"]);
}));
