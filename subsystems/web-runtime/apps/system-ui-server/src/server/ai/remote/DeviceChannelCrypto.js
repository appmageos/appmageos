// The device channel's crypto (agent-connection-protocol.md "Device Channel").
//
// X25519 ephemeral keys, a transcript hash both ends sign (machine key, then device key), then
// AES-256-GCM records with per-direction counters. Device and machine keys are ECDSA P-256
// ("ES256", SPKI DER, IEEE P1363 signatures, what Secure Enclave and WebCrypto make) or Ed25519
// ("EdDSA"). Everything on the wire is base64url. The same module serves the machine side and the
// Node test device; the browser test client has its own WebCrypto copy of these rules.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify } from "node:crypto";

export const PROTOCOL_VERSION = 1;
export const TRANSCRIPT_CONTEXT = "appmage-device-channel:v1\n";
export const MACHINE_SIG_CONTEXT = "appmage-device-channel-machine:v1\n";
// The two contexts below are the portal's (OSPortal services/devices/device-formats.js).
export const DEVICE_PROOF_CONTEXT = "appmage-device-proof:v1\n";
export const DEVICE_APPROVAL_CONTEXT = "appmage-device-approval:v1\n";
export const KEY_INFO = Object.freeze({ d2m: "appmage-dc/1 d2m", m2d: "appmage-dc/1 m2d" });
export const MAX_RECORD_BYTES = 1024 * 1024;
export const ALGORITHMS = Object.freeze(["ES256", "EdDSA"]);

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const B64URL = /^[A-Za-z0-9_-]*$/;

export const b64u = (buf) => Buffer.from(buf).toString("base64url");
export function fromB64u(text, { bytes = null, name = "value" } = {}) {
  if (typeof text !== "string" || !B64URL.test(text)) throw channelError("BAD_HANDSHAKE", `${name} is not base64url`);
  const buf = Buffer.from(text, "base64url");
  if (bytes !== null && buf.length !== bytes) throw channelError("BAD_HANDSHAKE", `${name} must be ${bytes} bytes`);
  return buf;
}

export function channelError(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---- ephemeral X25519 -------------------------------------------------------------------------

export function newEphemeral() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { privateKey, publicRaw: b64u(publicKey.export({ format: "der", type: "spki" }).subarray(-32)) };
}

export function sharedSecret(privateKey, peerRawB64u) {
  const raw = fromB64u(peerRawB64u, { bytes: 32, name: "eph" });
  const publicKey = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
  return diffieHellman({ privateKey, publicKey });
}

// ---- signing keys -----------------------------------------------------------------------------

/** A public key object from the wire shape {alg, spki}. Refuses anything but ES256 / EdDSA. */
export function publicKeyOf(key, name = "key") {
  if (!key || !ALGORITHMS.includes(key.alg)) throw channelError("BAD_HANDSHAKE", `${name} has no supported alg`);
  const der = fromB64u(key.spki, { name: `${name}.spki` });
  if (der.length < 32 || der.length > 200) throw channelError("BAD_HANDSHAKE", `${name}.spki has a wrong size`);
  let k;
  try { k = createPublicKey({ key: der, format: "der", type: "spki" }); } catch { throw channelError("BAD_HANDSHAKE", `${name} is not a public key`); }
  const type = k.asymmetricKeyType;
  if (key.alg === "ES256" && !(type === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1")) throw channelError("BAD_HANDSHAKE", `${name} is not P-256`);
  if (key.alg === "EdDSA" && type !== "ed25519") throw channelError("BAD_HANDSHAKE", `${name} is not Ed25519`);
  return k;
}

export function wireKey(publicKey, alg) {
  return { alg, spki: b64u(publicKey.export({ format: "der", type: "spki" })) };
}

/** Generates a signing key pair: { alg, privateKey, publicKey, wire: {alg, spki} }. */
export function generateSigningKey(alg = "ES256") {
  const pair = alg === "EdDSA" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { alg, ...pair, wire: wireKey(pair.publicKey, alg) };
}

export function signWith(alg, privateKey, message) {
  const data = Buffer.from(message);
  return b64u(alg === "EdDSA" ? sign(null, data, privateKey) : sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" }));
}

export function verifyWith(key, message, signatureB64u) {
  let sig;
  try { sig = fromB64u(signatureB64u, { name: "sig" }); } catch { return false; }
  const k = publicKeyOf(key);
  const data = Buffer.from(message);
  try {
    return key.alg === "EdDSA" ? verify(null, data, k, sig) : verify("sha256", data, { key: k, dsaEncoding: "ieee-p1363" }, sig);
  } catch {
    return false;
  }
}

// ---- transcript and keys ----------------------------------------------------------------------

const TRANSCRIPT_FIELDS = ["channelId", "machineId", "localUser", "deviceId", "deviceKey", "presenceKey", "deviceEph", "deviceNonce", "machineKey", "machineEph", "machineNonce"];

/** SHA-256 over the context and the fields, one per line (none may hold a newline). */
export function transcriptHash(fields) {
  const lines = TRANSCRIPT_FIELDS.map((name) => {
    const value = fields[name];
    if (typeof value !== "string" || !value || value.length > 4096 || /[\r\n]/.test(value)) throw channelError("BAD_HANDSHAKE", `transcript field ${name} is missing or invalid`);
    return value;
  });
  return createHash("sha256").update(TRANSCRIPT_CONTEXT + lines.join("\n")).digest();
}

export const machineSigMessage = (th) => MACHINE_SIG_CONTEXT + Buffer.from(th).toString("hex");
export const deviceProofMessage = ({ channelId, machineId, th }) => DEVICE_PROOF_CONTEXT + JSON.stringify({ channelId, machineId, th: Buffer.from(th).toString("hex") });
export const approvalMessage = ({ approvalId, approved, machineId, channelId, at }) => DEVICE_APPROVAL_CONTEXT + JSON.stringify({ approvalId, approved: Boolean(approved), machineId, channelId, at });

export function deriveKeys(secret, th) {
  const key = (info) => Buffer.from(hkdfSync("sha256", secret, th, Buffer.from(info), 32));
  return { d2m: key(KEY_INFO.d2m), m2d: key(KEY_INFO.m2d) };
}

// ---- records ----------------------------------------------------------------------------------

function iv(counter) {
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64BE(BigInt(counter), 4);
  return buf;
}

/** One direction of the record layer. Strict counters: a skipped or replayed record fails. */
export class RecordCipher {
  constructor(key, aad) {
    this.key = key;
    this.aad = Buffer.from(String(aad));
    this.counter = 0;
  }

  seal(message) {
    const plain = Buffer.from(typeof message === "string" ? message : JSON.stringify(message));
    if (plain.length > MAX_RECORD_BYTES) throw channelError("RECORD_TOO_LARGE", "record too large");
    const n = this.counter++;
    const cipher = createCipheriv("aes-256-gcm", this.key, iv(n));
    cipher.setAAD(this.aad);
    const c = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return { t: "r", n, c: b64u(c) };
  }

  open(record) {
    if (record?.t !== "r" || record.n !== this.counter) throw channelError("BAD_RECORD", "record out of order");
    const data = fromB64u(record.c, { name: "c" });
    if (data.length < 16 || data.length > MAX_RECORD_BYTES + 16) throw channelError("BAD_RECORD", "record has a wrong size");
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv(record.n));
    decipher.setAAD(this.aad);
    decipher.setAuthTag(data.subarray(-16));
    let plain;
    try { plain = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]); }
    catch { throw channelError("BAD_RECORD", "record does not authenticate"); }
    this.counter++;
    try { return JSON.parse(plain.toString("utf8")); } catch { throw channelError("BAD_RECORD", "record is not JSON"); }
  }
}

export const newNonce = () => b64u(randomBytes(16));
