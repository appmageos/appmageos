// Handing the account sync key to a new computer without the sync code.
//
// A short authentication string (SAS) with a hash commitment, as in ZRTP (RFC 6189 §4.4.1.1)
// and Matrix's m.sas.v1 key verification: the side that commits sends a hash of its public key
// first, the other side answers with its public key in the clear, and only then is the
// committed key revealed. Both computers derive the six-digit check code from the X25519
// shared secret and the whole transcript, and the person compares the two codes before
// allowing. The portal relays every message, so it can play both ends, but it has to fix its
// key toward each computer before it sees the key it would need to match, so it cannot grind
// a matching code: one try per request, about one in a million.
//
// 1. New computer N: an X25519 key pair; posts {requestId, commitment = H(pubN)} (`keyreq`).
// 2. A computer E that holds the sync key: an X25519 key pair of its own, generated after it
//    saw the commitment, which it keeps; posts {requestId, pubE} (`keyresp`).
// 3. N: keeps pubE (never takes a later one), then reveals pubN on its request.
// 4. E: checks pubN against the commitment it kept; both show the code from DH(pubN, pubE).
// 5. The person allows on E: E seals the sync key with a key derived from the same secret and
//    transcript (`keygrant`). N opens it, then checks it against the account's key check record.
//
// Before 2026-12-07 the code was a hash of N's public key alone, which the portal could grind
// (about a million X25519 keys, seconds) and get the key sealed to itself. Requests last ten
// minutes; the sync code stays as the fallback.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPair, hkdf, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const REQUEST_COLLECTION = "keyreq";
export const RESPONSE_COLLECTION = "keyresp";
export const GRANT_COLLECTION = "keygrant";
export const REQUEST_TTL_MS = 10 * 60_000;
const VERSION = 2;
const INFO = "appmage-sync-key-handover-v2";
// Either side may be a computer or a phone (the MageLink phone app, once it is an approved device):
// the protocol is X25519 + HKDF-SHA-256 + AES-256-GCM, which WebCrypto on a phone provides.
export const DEVICE_KINDS = ["computer", "phone"];
const kindOf = (k) => (DEVICE_KINDS.includes(k) ? k : "computer");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const genKeyPair = promisify(generateKeyPair);
const deriveKey = promisify(hkdf);
const problem = (code, error) => Object.assign(new Error(error), { code });
const b64 = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(s);

const rawPublic = (keyObject) => keyObject.export({ type: "spki", format: "der" }).subarray(X25519_SPKI_PREFIX.length);
const publicFromRaw = (raw) => {
  const bytes = Buffer.from(String(raw || ""), "base64url");
  if (bytes.length !== 32) throw problem("SYNC_HANDOVER_INVALID", "The key request is not valid.");
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
};
const privateFromB64 = (b) => createPrivateKey({ key: Buffer.from(String(b || ""), "base64url"), format: "der", type: "pkcs8" });

async function keyPair() {
  const { publicKey, privateKey } = await genKeyPair("x25519");
  return { publicKey: rawPublic(publicKey).toString("base64url"), privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url") };
}

/** The commitment N sends first: a hash of its public key, bound to the request. */
export const commitmentOf = (requestId, publicKey) =>
  createHash("sha256").update(`${INFO}|commit|${requestId}|${publicKey}`).digest("base64url");

/** Whether a revealed key is the one the commitment named. */
export function revealMatches(commitment, requestId, publicKey) {
  if (!b64(commitment) || !b64(publicKey)) return false;
  const a = Buffer.from(commitmentOf(requestId, publicKey), "base64url");
  const b = Buffer.from(commitment, "base64url");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Step 1, on the new computer: the request (commitment only) and the key pair it keeps. */
export async function newKeyRequest({ computer, kind, now = Date.now } = {}) {
  const pair = await keyPair();
  const requestId = randomBytes(9).toString("base64url");
  const request = { v: VERSION, requestId, commitment: commitmentOf(requestId, pair.publicKey), computer: String(computer || "").slice(0, 64), kind: kindOf(kind), at: now() };
  return { request, publicKey: pair.publicKey, privateKey: pair.privateKey };
}

/** Step 3: the same request with N's public key revealed. */
export const revealRequest = (request, publicKey) => ({ ...request, publicKey });

/** Records the portal relays: plain (they hold only public values), base64url-encoded JSON. */
export const encodeRequest = (request) => Buffer.from(JSON.stringify(request), "utf8").toString("base64url");
export const encodeResponse = encodeRequest;

export function decodeRequest(payload) {
  try {
    const r = JSON.parse(Buffer.from(String(payload || ""), "base64url").toString("utf8"));
    // Version 1 requests (a bare public key, no commitment) are refused: their code can be ground.
    if (!r || r.v !== VERSION || !b64(r.requestId) || !b64(r.commitment)) return null;
    if (r.publicKey !== undefined) publicFromRaw(r.publicKey);
    return { v: VERSION, requestId: r.requestId.slice(0, 32), commitment: r.commitment, ...(r.publicKey ? { publicKey: r.publicKey } : {}),
      computer: String(r.computer || "").slice(0, 64), kind: kindOf(r.kind), at: Number(r.at) || 0 };
  } catch {
    return null;
  }
}

/** Step 2, on a computer that holds the key: its answer, made only after seeing the commitment. */
export async function newKeyResponse(request, { responderId, kind } = {}) {
  const pair = await keyPair();
  return { response: { v: VERSION, requestId: request.requestId, publicKey: pair.publicKey, responderId: String(responderId || "").slice(0, 64), kind: kindOf(kind) },
    publicKey: pair.publicKey, privateKey: pair.privateKey, commitment: request.commitment };
}

export function decodeResponse(payload) {
  try {
    const r = JSON.parse(Buffer.from(String(payload || ""), "base64url").toString("utf8"));
    if (!r || r.v !== VERSION || !b64(r.requestId)) return null;
    publicFromRaw(r.publicKey);
    return { v: VERSION, requestId: r.requestId, publicKey: r.publicKey, responderId: String(r.responderId || "").slice(0, 64), kind: kindOf(r.kind) };
  } catch {
    return null;
  }
}

export const isFresh = (request, now = Date.now()) => Boolean(request) && now - request.at < REQUEST_TTL_MS && request.at <= now + 60_000;

/**
 * What both computers derive once N's key is revealed: the check code and the key the grant is
 * sealed with. `transcript` is {requestId, commitment, newPublic, existingPublic}; each side
 * passes its own private key and the other side's public key.
 */
export async function handoverSession({ privateKey, peerPublic, transcript }) {
  const { requestId, commitment, newPublic, existingPublic } = transcript || {};
  if (!revealMatches(commitment, requestId, newPublic)) throw problem("SYNC_HANDOVER_INVALID", "The other computer's key does not match what it promised.");
  const shared = diffieHellman({ privateKey: privateFromB64(privateKey), publicKey: publicFromRaw(peerPublic) });
  const bound = `${INFO}|${requestId}|${commitment}|${newPublic}|${existingPublic}`;
  const derive = async (label, length) => Buffer.from(await deriveKey("sha256", shared, Buffer.from(requestId, "utf8"), Buffer.from(`${bound}|${label}`, "utf8"), length));
  const sas = await derive("sas", 8);
  const n = Number(sas.readBigUInt64BE(0) % 1_000_000n);
  const s = String(n).padStart(6, "0");
  return { checkCode: `${s.slice(0, 3)} ${s.slice(3)}`, wrapKey: await derive("wrap", 32), aad: Buffer.from(bound, "utf8") };
}

/** Step 5, on the computer that holds the key: seal it for the session. */
export function sealKey(syncKey, session) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", session.wrapKey, iv);
  cipher.setAAD(session.aad);
  const body = Buffer.concat([cipher.update(syncKey), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()]).toString("base64url");
}

/** On the new computer: open a grant with its side of the session. */
export function openKey(sealed, session) {
  const raw = Buffer.from(String(sealed || ""), "base64url");
  if (raw.length !== 1 + 12 + 32 + 16 || raw[0] !== VERSION) throw problem("SYNC_HANDOVER_INVALID", "The key from your other computer could not be read.");
  const decipher = createDecipheriv("aes-256-gcm", session.wrapKey, raw.subarray(1, 13));
  decipher.setAAD(session.aad);
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  try {
    return Buffer.concat([decipher.update(raw.subarray(13, 45)), decipher.final()]);
  } catch {
    throw problem("SYNC_HANDOVER_INVALID", "The key from your other computer could not be read.");
  }
}
