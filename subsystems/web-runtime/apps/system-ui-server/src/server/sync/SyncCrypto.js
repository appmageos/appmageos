// The account sync key. Sync records are encrypted here, on the computer, before they go
// to the portal (AES-256-GCM, a 256-bit key kept in the person's keyring). The portal stores only
// ciphertext; it never sees the key, so it can't read bookmarks, history or tabs.
//
// Each record is bound to its place (collection/id as additional data), so the portal can't move
// one record's ciphertext into another. A short key id (HMAC of a fixed label) tells computers
// whether they hold the same key without revealing it.
//
// A new computer gets the key one of two ways: from another of the person's computers as a sync
// code, the recovery code (Settings › Online Accounts › Sync › Show recovery code) typed or pasted in, or by
// starting over (a new key; what was synced before is forgotten at the portal).
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
// Crockford base32 for the sync code: no I, L, O, U, so it survives being read aloud or retyped.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const newSyncKey = () => randomBytes(32);

export const keyIdOf = (key) => createHmac("sha256", key).update("appmage-sync-key-id").digest("hex").slice(0, 16);

const where = (collection, id) => Buffer.from(`${collection}/${id}`, "utf8");

export function encryptRecord(key, collection, id, value) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(where(collection, id));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()]).toString("base64url");
}

export function decryptRecord(key, collection, id, payload) {
  const raw = Buffer.from(String(payload || ""), "base64url");
  if (raw.length < 1 + IV_BYTES + TAG_BYTES || raw[0] !== VERSION) throw Object.assign(new Error("A synced record is in an unknown format."), { code: "SYNC_RECORD_FORMAT" });
  const iv = raw.subarray(1, 1 + IV_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(where(collection, id));
  decipher.setAuthTag(tag);
  try {
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(1 + IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8"));
  } catch {
    throw Object.assign(new Error("A synced record could not be read with this computer's sync key."), { code: "SYNC_KEY_MISMATCH" });
  }
}

/** The key as a sync code: 52 base32 characters in groups of four, plus a 4-character check. */
export function syncCodeOf(key) {
  const bits = [...key].map((b) => b.toString(2).padStart(8, "0")).join("");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  out += keyIdOf(key).slice(0, 4).toUpperCase().replace(/[^0-9A-Z]/gu, "0");
  return out.match(/.{1,4}/gu).join("-");
}

export function keyFromSyncCode(code) {
  const clean = String(code || "").toUpperCase().replace(/[\s-]/gu, "").replace(/O/gu, "0").replace(/[IL]/gu, "1");
  if (clean.length !== 56 || [...clean.slice(0, 52)].some((c) => !ALPHABET.includes(c))) {
    throw Object.assign(new Error("That isn't a sync code. It has 56 letters and numbers, in groups of four."), { code: "SYNC_CODE_INVALID" });
  }
  const bits = [...clean.slice(0, 52)].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, "0")).join("").slice(0, 256);
  const key = Buffer.from(bits.match(/.{8}/gu).map((b) => parseInt(b, 2)));
  if (keyIdOf(key).slice(0, 4).toUpperCase() !== clean.slice(52)) {
    throw Object.assign(new Error("That sync code has a typo. Check it against the other computer."), { code: "SYNC_CODE_INVALID" });
  }
  return key;
}
