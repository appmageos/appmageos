// sync-p1: the person's syncing devices ("Computers I sync to") and key rotation on Remove.
//
// Each device that holds the sync key keeps a long-term X25519 key pair (private half in the
// person's keyring) and publishes a plain **device record** (collection `devices`, id = device id):
// its name, kind (computer | phone), when it was last seen, its public key, and a MAC under the
// current sync key. The portal can read the outline (MageLink shows it; names are already visible
// to it as the writer of each record), but can't add a device the person's devices accept: the
// MAC needs the sync key.
//
// Remove (or Report lost) on a device that stays: a new sync key, sealed to each remaining
// device's public key (`keyrotate`, ephemeral X25519 + HKDF-SHA-256 + AES-256-GCM, AAD = device
// id and new key id); the account's records are forgotten and this device re-sends its data under
// the new key. The removed device gets nothing sealed, so it can't read what is synced from then
// on, and its old recovery code no longer matches. Limit (spec): a device that is removed later
// could, while it still held the key, have published a second device record with a key of its own;
// such a record shows in the list as a separate device, and removing it too cuts it off.
import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPair, hkdf, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const DEVICES_COLLECTION = "devices";
export const ROTATE_COLLECTION = "keyrotate";
const VERSION = 1;
const INFO = "appmage-sync-key-rotate-v1";
const KINDS = ["computer", "phone"];
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const genKeyPair = promisify(generateKeyPair);
const deriveKey = promisify(hkdf);
const problem = (code, error) => Object.assign(new Error(error), { code });
const enc = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const dec = (p) => { try { return JSON.parse(Buffer.from(String(p || ""), "base64url").toString("utf8")); } catch { return null; } };

const rawPublic = (k) => k.export({ type: "spki", format: "der" }).subarray(X25519_SPKI_PREFIX.length).toString("base64url");
const publicFromRaw = (raw) => {
  const bytes = Buffer.from(String(raw || ""), "base64url");
  if (bytes.length !== 32) throw problem("SYNC_DEVICE_INVALID", "A device key is not valid.");
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
};
const privateFromB64 = (b) => createPrivateKey({ key: Buffer.from(String(b || ""), "base64url"), format: "der", type: "pkcs8" });

export async function newDeviceKeyPair() {
  const { publicKey, privateKey } = await genKeyPair("x25519");
  return { publicKey: rawPublic(publicKey), privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url") };
}

function macOf(syncKey, id, d) {
  return createHmac("sha256", syncKey).update(`appmage-sync-device-v1|${id}|${d.name}|${d.kind}|${d.publicKey}`).digest("base64url");
}

/** The plain device record this device publishes. */
export function encodeDevice(syncKey, id, { name, kind, publicKey, at }) {
  const d = { v: VERSION, name: String(name || "").slice(0, 64), kind: KINDS.includes(kind) ? kind : "computer", publicKey, at: Number(at) || 0 };
  return enc({ ...d, mac: macOf(syncKey, id, d) });
}

/** A device record, or null; `verified` when its MAC matches the given sync key. */
export function decodeDevice(payload, id, syncKey = null) {
  const d = dec(payload);
  if (!d || d.v !== VERSION || typeof d.publicKey !== "string") return null;
  const out = { id, name: String(d.name || "").slice(0, 64), kind: KINDS.includes(d.kind) ? d.kind : "computer", publicKey: d.publicKey, at: Number(d.at) || 0 };
  if (syncKey) {
    const want = Buffer.from(macOf(syncKey, id, out), "base64url");
    const got = Buffer.from(String(d.mac || ""), "base64url");
    out.verified = want.length === got.length && timingSafeEqual(want, got);
  }
  return out;
}

async function rotationKey(shared, deviceId, keyId) {
  return Buffer.from(await deriveKey("sha256", shared, Buffer.from(`${deviceId}|${keyId}`), INFO, 32));
}

/** Seal a new sync key to one remaining device. */
export async function sealToDevice(newKey, keyId, deviceId, devicePublic) {
  const eph = await genKeyPair("x25519");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(devicePublic) });
  const key = await rotationKey(shared, deviceId, keyId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${INFO}|${deviceId}|${keyId}`));
  const ct = Buffer.concat([cipher.update(newKey), cipher.final()]);
  return enc({ v: VERSION, keyId, epk: rawPublic(eph.publicKey), iv: iv.toString("base64url"), ct: ct.toString("base64url"), tag: cipher.getAuthTag().toString("base64url") });
}

/** Open the new sync key sealed to this device. */
export async function openRotation(payload, deviceId, devicePrivate) {
  const r = dec(payload);
  if (!r || r.v !== VERSION) throw problem("SYNC_ROTATION_INVALID", "The new sync key is not valid.");
  const shared = diffieHellman({ privateKey: privateFromB64(devicePrivate), publicKey: publicFromRaw(r.epk) });
  const key = await rotationKey(shared, deviceId, r.keyId);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(r.iv, "base64url"));
  decipher.setAAD(Buffer.from(`${INFO}|${deviceId}|${r.keyId}`));
  decipher.setAuthTag(Buffer.from(r.tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(r.ct, "base64url")), decipher.final()]);
}
