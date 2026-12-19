// Security (2026-12-07): the sync key hand-over's check code can't be ground by the portal.
// Before, the code was a hash of the new computer's public key alone; a portal that relays the
// request could make keys until one gave the same six digits and have the key sealed to itself.
import test from "node:test";
import assert from "node:assert/strict";
import { newKeyRequest, revealRequest, encodeRequest, decodeRequest, newKeyResponse, decodeResponse, encodeResponse,
  handoverSession, revealMatches, commitmentOf, sealKey, openKey } from "../src/server/sync/SyncHandover.js";

const relay = (record, decode) => decode(encodeRequest(record));

async function honestRun() {
  const n = await newKeyRequest({ computer: "laptop" });
  const seenByExisting = relay(n.request, decodeRequest);
  const e = await newKeyResponse(seenByExisting, { responderId: "desk" });
  return { n, e, seenByExisting };
}

test("a request goes out as a commitment; the bare-key requests of version 1 are refused", async () => {
  const n = await newKeyRequest({ computer: "laptop" });
  const sent = JSON.parse(Buffer.from(encodeRequest(n.request), "base64url").toString("utf8"));
  assert.equal(sent.publicKey, undefined, "the public key is not sent before the other computer answers");
  assert.ok(revealMatches(sent.commitment, n.request.requestId, n.publicKey));
  const v1 = Buffer.from(JSON.stringify({ requestId: n.request.requestId, publicKey: n.publicKey, computer: "laptop", at: Date.now() })).toString("base64url");
  assert.equal(decodeRequest(v1), null, "a request without a commitment can be ground and is refused");
});

test("a portal that swaps in its own key after seeing the answer is caught by the commitment", async () => {
  const { n, e } = await honestRun();
  // The portal, playing the new computer toward the existing one, now knows the existing
  // computer's key and could grind keys of its own for a matching code; any key it reveals
  // must match the commitment the existing computer saw before answering.
  let matched = 0;
  for (let i = 0; i < 300; i += 1) {
    const candidate = await newKeyRequest({ computer: "laptop" });
    if (revealMatches(e.commitment, n.request.requestId, candidate.publicKey)) matched += 1;
    await assert.rejects(handoverSession({ privateKey: e.privateKey, peerPublic: candidate.publicKey,
      transcript: { requestId: n.request.requestId, commitment: e.commitment, newPublic: candidate.publicKey, existingPublic: e.publicKey } }),
    (err) => err.code === "SYNC_HANDOVER_INVALID");
  }
  assert.equal(matched, 0, "no ground key opens the commitment");
});

test("a portal in the middle of both sides must fix its keys before it sees the ones it would need", async () => {
  const n = await newKeyRequest({ computer: "laptop" });
  // Toward the existing computer the portal poses as the new one: it commits to its own key M1
  // (it has to, before the existing computer answers).
  const m1 = await newKeyRequest({ computer: "laptop" });
  const fakeRequest = { ...m1.request, requestId: n.request.requestId, commitment: commitmentOf(n.request.requestId, m1.publicKey) };
  const e = await newKeyResponse(relay(fakeRequest, decodeRequest), { responderId: "desk" });
  const existingCode = (await handoverSession({ privateKey: e.privateKey, peerPublic: m1.publicKey,
    transcript: { requestId: n.request.requestId, commitment: e.commitment, newPublic: m1.publicKey, existingPublic: e.publicKey } })).checkCode;
  // Toward the new computer it poses as the existing one: it must answer with a key M2 while
  // the new computer's key is still hidden behind its commitment, so it cannot pick M2 to
  // reproduce `existingCode`. The codes then match only by chance (one in a million).
  const m2 = await newKeyResponse(relay(n.request, decodeRequest), { responderId: "portal" });
  const newCode = (await handoverSession({ privateKey: n.privateKey, peerPublic: m2.publicKey,
    transcript: { requestId: n.request.requestId, commitment: n.request.commitment, newPublic: n.publicKey, existingPublic: m2.publicKey } })).checkCode;
  assert.notEqual(newCode, existingCode, "the person sees two different codes and does not allow it");
});

test("the code and the sealed key bind the whole transcript; a later answer can't open the grant", async () => {
  const { n, e } = await honestRun();
  const transcript = { requestId: n.request.requestId, commitment: n.request.commitment, newPublic: n.publicKey, existingPublic: e.publicKey };
  const onNew = await handoverSession({ privateKey: n.privateKey, peerPublic: decodeResponse(encodeResponse(e.response)).publicKey, transcript });
  const onExisting = await handoverSession({ privateKey: e.privateKey, peerPublic: relay(revealRequest(n.request, n.publicKey), decodeRequest).publicKey, transcript });
  assert.equal(onNew.checkCode, onExisting.checkCode);
  const key = Buffer.alloc(32, 7);
  assert.deepEqual(openKey(sealKey(key, onExisting), onNew), key);
  // A grant from a portal key swapped in after the new computer revealed (when it could grind)
  // doesn't open: the new computer keeps the first answer it saw.
  const late = await newKeyResponse(n.request, { responderId: "portal" });
  const portalSide = await handoverSession({ privateKey: late.privateKey, peerPublic: n.publicKey,
    transcript: { ...transcript, existingPublic: late.publicKey } });
  assert.throws(() => openKey(sealKey(key, portalSide), onNew), (err) => err.code === "SYNC_HANDOVER_INVALID");
});
