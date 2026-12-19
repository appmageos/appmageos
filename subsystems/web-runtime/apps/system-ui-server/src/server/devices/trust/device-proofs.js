// MageLink device proofs, checked on this machine (design magelink-connector-app.md §5).
//
// The portal signs three kinds of document with its device ticket key (ed25519), in one envelope
//   { v: 1, kind, keyId, payload, signature }
// where `payload` is the exact JSON text that was signed and `signature` is base64url ed25519 over
// CONTEXT[kind] + payload. This file must stay byte-identical with the portal's
// device-formats.js in contexts and rules.
//
// The device signs two things with its own keys, never the portal:
//   - a proof of possession over the machine's challenge, by the device key:
//       DEVICE_PROOF_CONTEXT + ticketId + "\n" + machineId + "\n" + challenge
//   - an approval, by the presence key (biometric / device PIN), as an envelope
//       { v: 1, kind: "appmage-device-approval", payload, signature } over DEVICE_APPROVAL_CONTEXT + payload
// Keys are JWKs: P-256 (ES256, signature r||s, 64 bytes) or Ed25519 (EdDSA, 64 bytes).
import { createHash, createPublicKey, verify } from "node:crypto";

export const CONTEXTS = {
  "appmage-device-ticket": "appmage-device-ticket:v1\n",
  "appmage-device-revocation": "appmage-device-revocation:v1\n",
  "appmage-device-revocations": "appmage-device-revocations:v1\n",
};
export const DEVICE_PROOF_CONTEXT = "appmage-device-proof:v1\n";
export const DEVICE_APPROVAL_CONTEXT = "appmage-device-approval:v1\n";
export const TICKET_CAPABILITIES = ["remote-desktop", "assistant", "approvals", "connector", "input", "terminal"];

const B64URL = /^[A-Za-z0-9_-]+$/u;
const refuse = (code, message) => Object.assign(new Error(message), { code });

/** A public JWK reduced to its required members, or null (private keys and other types refused). */
export function publicJwk(jwk) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) || "d" in jwk) return null;
  const is32 = (v) => typeof v === "string" && v.length === 43 && B64URL.test(v);
  if (jwk.kty === "EC" && jwk.crv === "P-256" && is32(jwk.x) && is32(jwk.y)) return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519" && is32(jwk.x)) return { kty: "OKP", crv: "Ed25519", x: jwk.x };
  return null;
}

/** RFC 7638 thumbprint (SHA-256, base64url). */
export function jwkThumbprint(jwk) {
  const k = publicJwk(jwk);
  if (!k) throw refuse("DEVICE_KEY_INVALID", "The device key is not a supported public key.");
  const canonical = k.kty === "EC" ? `{"crv":"${k.crv}","kty":"EC","x":"${k.x}","y":"${k.y}"}` : `{"crv":"${k.crv}","kty":"OKP","x":"${k.x}"}`;
  return createHash("sha256").update(canonical).digest("base64url");
}

export function verifyWithJwk(jwk, data, signature) {
  const k = publicJwk(jwk);
  if (!k || typeof signature !== "string" || !B64URL.test(signature)) return false;
  const sig = Buffer.from(signature, "base64url");
  if (sig.length !== 64) return false;
  try {
    const key = createPublicKey({ key: k, format: "jwk" });
    return k.kty === "EC" ? verify("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }, sig) : verify(null, Buffer.from(data), key, sig);
  } catch { return false; }
}

export const keyIdOfRaw = (rawB64) => createHash("sha256").update(Buffer.from(String(rawB64), "base64")).digest("hex").slice(0, 32);

function ed25519FromRaw(rawB64) {
  const raw = Buffer.from(String(rawB64), "base64");
  if (raw.length !== 32) throw refuse("PORTAL_KEY_INVALID", "The portal key is not an ed25519 key.");
  return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
}

/** A portal ticket key as served at /public/devices/ticket-key, checked for shape. */
export function portalKeyFrom(doc) {
  if (!doc || typeof doc.key !== "string" || typeof doc.keyId !== "string") throw refuse("PORTAL_KEY_INVALID", "The portal did not send a device ticket key.");
  if (keyIdOfRaw(doc.key) !== doc.keyId) throw refuse("PORTAL_KEY_INVALID", "The portal's ticket key does not match its id.");
  ed25519FromRaw(doc.key);
  return { key: doc.key, keyId: doc.keyId };
}

/** Open a portal-signed envelope with the pinned key; returns the parsed body or throws. */
export function openPortalEnvelope(envelope, pinned, kind) {
  if (!pinned?.key) throw refuse("PORTAL_KEY_UNKNOWN", "This computer has not pinned the portal's ticket key yet.");
  if (!envelope || envelope.v !== 1 || envelope.kind !== kind || typeof envelope.payload !== "string" || typeof envelope.signature !== "string" || envelope.payload.length > 64 * 1024) {
    throw refuse("TICKET_INVALID", "Not a signed portal document.");
  }
  if (envelope.keyId !== pinned.keyId) throw refuse("PORTAL_KEY_CHANGED", "Signed by a portal key this computer does not trust.");
  let ok = false;
  try { ok = verify(null, Buffer.from(CONTEXTS[kind] + envelope.payload), ed25519FromRaw(pinned.key), Buffer.from(envelope.signature, "base64url")); } catch { ok = false; }
  if (!ok) throw refuse("TICKET_INVALID", "The portal signature does not verify.");
  let body;
  try { body = JSON.parse(envelope.payload); } catch { throw refuse("TICKET_INVALID", "The signed document is not JSON."); }
  if (!body || body.kind !== kind) throw refuse("TICKET_INVALID", "The signed document is of another kind.");
  return body;
}

/** The string the device signs to prove it holds its key, for one ticket on one machine. */
export const deviceProofMessage = (ticketId, machineId, challenge) => `${DEVICE_PROOF_CONTEXT}${ticketId}\n${machineId}\n${challenge}`;

/** Open a device approval envelope with the device's pinned presence key. */
export function openApproval(envelope, presenceJwk) {
  if (!envelope || envelope.v !== 1 || envelope.kind !== "appmage-device-approval" || typeof envelope.payload !== "string" || envelope.payload.length > 8192) throw refuse("APPROVAL_INVALID", "Not a signed approval.");
  if (!presenceJwk) throw refuse("APPROVAL_INVALID", "This device has no presence key for approvals.");
  if (!verifyWithJwk(presenceJwk, DEVICE_APPROVAL_CONTEXT + envelope.payload, envelope.signature)) throw refuse("APPROVAL_INVALID", "The approval signature does not verify.");
  let body;
  try { body = JSON.parse(envelope.payload); } catch { throw refuse("APPROVAL_INVALID", "The approval is not JSON."); }
  if (body?.kind !== "appmage-device-approval") throw refuse("APPROVAL_INVALID", "Not an approval.");
  return body;
}
