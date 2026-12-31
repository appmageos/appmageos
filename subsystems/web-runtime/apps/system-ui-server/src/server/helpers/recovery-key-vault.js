// Recovery keys between Root1 and the one reveal screen (OsRecoveryKeyReveal).
//
// A key never travels in an RPC result an agent can call: showing or replacing this computer's
// recovery key (DiskProtectionRpc) and creating a backup plan (StorageRpc) put the key here and
// answer only with a revealId. The reveal screen takes it with RecoveryKeyRpc.take (agent: false),
// once. A key not taken within TTL_MS is dropped. In memory only: never written, never logged.
//
// A backup plan's new recovery passphrase goes the other way: prepare() makes it here (the same
// modhex format as this computer's recovery key), the person sees and confirms it, and only then
// does the change consume it (consume()). A cancelled reveal discards it.

import { randomBytes, randomUUID } from "node:crypto";
import { sinceStart } from "../../../../user-session-server/src/runtime-kit/index.js";

export const TTL_MS = 10 * 60 * 1000;
const MODHEX = "cbdefghijklnrtuv";
const entries = new Map();

/** A new key in systemd-cryptenroll's recovery-key (modhex64) form: 32 random bytes, 8 dashed groups of 8. */
export function makeRecoveryKey() {
  const text = [...randomBytes(32)].map((b) => MODHEX[b >> 4] + MODHEX[b & 15]).join("");
  return text.match(/.{8}/g).join("-");
}

/** The dashed lowercase form of a typed key (upper case, no dashes and spaces accepted), or null. */
export function normalizeRecoveryKey(value) {
  if (typeof value !== "string" || value.length > 256) return null;
  const compact = value.toLowerCase().replace(/[\s-]/g, "");
  if (compact.length !== 64 || [...compact].some((c) => !MODHEX.includes(c))) return null;
  return compact.match(/.{8}/g).join("-");
}

function sweep(now = sinceStart()) {
  for (const [id, entry] of entries) if (entry.expiresAt <= now) entries.delete(id);
}

/** Keep KEY for the reveal screen; returns its revealId. meta (purpose, labels) is not secret. */
export function deposit(key, meta = {}, { now = sinceStart() } = {}) {
  sweep(now);
  const revealId = randomUUID();
  entries.set(revealId, { key, meta, expiresAt: now + TTL_MS, prepared: false });
  return revealId;
}

/** The reveal screen's one read: the key and its meta, then forgotten. */
export function take(revealId, { now = sinceStart() } = {}) {
  sweep(now);
  const entry = entries.get(revealId);
  if (!entry || entry.prepared) return null;
  entries.delete(revealId);
  return { key: entry.key, meta: entry.meta };
}

/** A new key for a change that will use it after the person confirms it (see consume()). */
export function prepare(meta = {}, { now = sinceStart() } = {}) {
  sweep(now);
  const key = makeRecoveryKey();
  const revealId = randomUUID();
  entries.set(revealId, { key, meta, expiresAt: now + TTL_MS, prepared: true });
  return { revealId, key };
}

/** The confirmed key of a prepared change, once. */
export function consume(revealId, purpose, { now = sinceStart() } = {}) {
  sweep(now);
  const entry = entries.get(revealId);
  if (!entry || !entry.prepared || entry.meta?.purpose !== purpose) return null;
  entries.delete(revealId);
  return entry.key;
}

export function discard(revealId) {
  return entries.delete(revealId);
}

/** For tests. */
export function _size() {
  return entries.size;
}
