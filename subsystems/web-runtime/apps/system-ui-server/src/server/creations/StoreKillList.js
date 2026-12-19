// The store's kill list, checked before anything on this computer changes (security review
// 2026-12-07; contract in the portal's store API, "Kill list").
//
// The portal signs the list with its store feed key (ed25519):
//   { schemaVersion: 2, key, keyId, signature, payload }
// `payload` is the exact JSON text that was signed, after the context line below, so no
// re-encoding can change what was signed. Its content is
//   { kind: "appmage-store-kill-list", revision, generatedAt, entries: [{ appId, version, state, reason, at }] }
// with `state` "pulled" or "restored". `revision` only ever grows.
//
// This computer pins the feed key the first time it sees it (TOFU per store, like the app keys
// pinned on install) and never replaces it on its own. A list that is unsigned, signed by another
// key, malformed, or older than the last one applied is refused as a whole: nothing changes.
import { verify } from "node:crypto";
import { keyIdOf, publicKeyObject } from "./AppImage.js";

export const KILL_LIST_CONTEXT = "appmage-store-kill-list:v1\n";
const KIND = "appmage-store-kill-list";
const STATES = new Set(["pulled", "restored"]);
const MAX_ENTRIES = 5000;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;

const refuse = (code, error) => Object.assign(new Error(error), { code });
const text = (value, max) => typeof value === "string" && value.length <= max;

/**
 * Verify a fetched kill list. Returns { revision, generatedAt, entries, key: {key, keyId} }.
 * Throws BAD_KILL_LIST (unsigned, tampered, malformed), KILL_LIST_KEY_CHANGED (signed by a key
 * other than the pinned one) or KILL_LIST_ROLLBACK (older than `lastRevision`).
 */
export function verifyKillList(document, { pinned = null, lastRevision = null } = {}) {
  if (!document || typeof document !== "object" || document.schemaVersion !== 2) throw refuse("BAD_KILL_LIST", "The store's kill list is not signed (old or unknown format); nothing changed.");
  const { key, keyId, signature, payload } = document;
  if (!text(key, 200) || !text(keyId, 64) || !text(signature, 200) || !text(payload, 4 * 1024 * 1024)) throw refuse("BAD_KILL_LIST", "The store's kill list is not signed; nothing changed.");
  if (keyIdOf(key) !== keyId) throw refuse("BAD_KILL_LIST", "The store's kill list names a key it is not signed with; nothing changed.");
  if (pinned && (pinned.key !== key || pinned.keyId !== keyId)) throw refuse("KILL_LIST_KEY_CHANGED", "The store's kill list is signed with a key this computer does not trust; nothing changed.");
  let valid = false;
  try { valid = verify(null, Buffer.from(KILL_LIST_CONTEXT + payload), publicKeyObject(key), Buffer.from(signature, "base64")); } catch { valid = false; }
  if (!valid) throw refuse("BAD_KILL_LIST", "The store's kill list signature does not verify; nothing changed.");
  let body;
  try { body = JSON.parse(payload); } catch { throw refuse("BAD_KILL_LIST", "The store's kill list is not valid JSON; nothing changed."); }
  if (!body || body.kind !== KIND || !Number.isSafeInteger(body.revision) || body.revision < 0 || !Array.isArray(body.entries) || body.entries.length > MAX_ENTRIES) {
    throw refuse("BAD_KILL_LIST", "The store's kill list is malformed; nothing changed.");
  }
  for (const entry of body.entries) {
    if (!entry || typeof entry !== "object" || !APP_ID.test(String(entry.appId || "")) || !STATES.has(entry.state)
      || !(entry.version === null || text(entry.version, 64)) || !text(entry.reason ?? "", 2000) || !text(entry.at ?? "", 64)) {
      throw refuse("BAD_KILL_LIST", "The store's kill list has a malformed entry; nothing changed.");
    }
  }
  if (Number.isSafeInteger(lastRevision) && body.revision < lastRevision) {
    throw refuse("KILL_LIST_ROLLBACK", `The store's kill list is older (revision ${body.revision}) than one already applied (${lastRevision}); nothing changed.`);
  }
  return { revision: body.revision, generatedAt: body.generatedAt || null, entries: body.entries, key: { key, keyId } };
}
