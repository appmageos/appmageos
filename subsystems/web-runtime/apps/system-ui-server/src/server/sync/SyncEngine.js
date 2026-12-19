// The generic sync engine. Any kind of data that follows the person across their
// computers (browser bookmarks, history and tabs now; settings and clipboard next) is a collection
// of records with stable ids. The app hands the engine what it holds now; the engine works out what
// changed here, takes what changed on the other computers, settles conflicts and sends this
// computer's changes. It returns what the app should hold afterwards.
//
// Local state per collection (the mirror) is what this computer last agreed with the account:
//   { cursor, records: { [id]: { data, hash, modified, deleted, dirty, device, appHash } } }
// - appHash: the record as the app last held it (null: the app doesn't have it). A pull made without
//   the app (a background "sync now") can bring in, change or delete records the app hasn't been
//   given yet; when the app next hands over its list, a record it never had isn't a delete, and one
//   it still holds as it was given isn't an edit.
// - cursor: the account's change number this computer has read up to (the portal's ordering, so
//   computers never need their clocks to agree to not miss a change).
// - modified: when the record was last edited, from the editing computer's clock. Newest edit wins
//   when the same record changed on two computers before they synced.
// - A delete is a tombstone (deleted, no data) so the other computers learn of it. A tombstone from
//   another computer carries no time, so an edit made here that is still waiting to be sent wins
//   over it (the record comes back rather than silently losing the edit).
// Collections with scope "device" hold one record per computer (open tabs): this computer only ever
// writes its own record and reads the others'.
import { createHash } from "node:crypto";
import { encryptRecord, decryptRecord } from "./SyncCrypto.js";

const hashOf = (data) => createHash("sha256").update(JSON.stringify(data ?? null)).digest("hex").slice(0, 32);
export const emptyMirror = () => ({ cursor: 0, records: {} });
// What the app holds of a record (mirrors written before appHash existed: what was synced).
const appHashOf = (here) => (!here ? null : here.appHash === undefined ? (here.deleted ? null : here.hash) : here.appHash);

export class SyncEngine {
  /**
   * @param {object} deps
   * @param {{ read(collection, since): Promise<{records, cursor, more}>, write(collection, records, device): Promise<{records}> }} deps.portal
   * @param {Buffer} deps.key  the account sync key
   * @param {string} deps.device  this computer's sync id
   * @param {() => number} [deps.now]
   */
  constructor({ portal, key, device, now = Date.now }) {
    Object.assign(this, { portal, key, device, now });
  }

  /**
   * Reconcile one collection.
   * @param {string} collection
   * @param {object} mirror  the stored mirror (changed in place and returned)
   * @param {Array<{id: string, data: object}>|null} local  what the app holds now (null: nothing changed here, just pull)
   * @param {{ scope?: "shared"|"device" }} [options]
   * @returns {Promise<{mirror, items: Array<{id, data, device}>, pulled: number, pushed: number}>}
   */
  async sync(collection, mirror, local, { scope = "shared" } = {}) {
    mirror ||= emptyMirror();
    const mine = (id) => scope !== "device" || id === this.device;
    if (local) this.noteLocal(mirror, local, mine);
    const pulled = await this.pull(collection, mirror);
    const pushed = await this.push(collection, mirror);
    // The app gets every live record back (items below): it now holds them as they are.
    if (local) for (const record of Object.values(mirror.records)) record.appHash = record.deleted ? null : record.hash;
    const items = Object.entries(mirror.records)
      .filter(([, r]) => !r.deleted)
      .map(([id, r]) => ({ id, data: r.data, device: r.device || null, modified: r.modified || 0 }));
    return { mirror, items, pulled, pushed };
  }

  /** What changed here since the mirror: new or edited records become dirty; missing ones, tombstones. */
  noteLocal(mirror, local, mine = () => true) {
    const now = this.now();
    const seen = new Set();
    for (const item of local) {
      const id = String(item?.id || "");
      if (!id || !mine(id)) continue;
      seen.add(id);
      const hash = hashOf(item.data);
      const known = mirror.records[id];
      if (known && !known.deleted && known.hash === hash) continue;
      if (known && known.appHash === hash) continue; // unchanged since the app got it: changed elsewhere since
      mirror.records[id] = { data: item.data, hash, modified: Number(item.modified) || now, deleted: false, dirty: true, device: this.device, appHash: hash };
    }
    for (const [id, record] of Object.entries(mirror.records)) {
      if (seen.has(id) || record.deleted || !mine(id)) continue;
      if (record.appHash === null && !record.dirty) continue; // the app never had it: not a delete
      mirror.records[id] = { data: null, hash: null, modified: now, deleted: true, dirty: true, device: this.device, appHash: null };
    }
  }

  async pull(collection, mirror) {
    let count = 0;
    for (let page = 0; page < 100; page += 1) {
      const { records = [], cursor, more } = await this.portal.read(collection, mirror.cursor);
      for (const remote of records) {
        count += 1;
        const here = mirror.records[remote.id];
        if (remote.deleted) {
          if (here?.dirty && !here.deleted) continue; // an edit here waiting to be sent wins
          mirror.records[remote.id] = { data: null, hash: null, modified: here?.modified || 0, deleted: true, dirty: false, device: remote.device, appHash: appHashOf(here) };
          continue;
        }
        const value = decryptRecord(this.key, collection, remote.id, remote.payload);
        if (here?.dirty && (here.modified || 0) > (Number(value.modified) || 0)) continue; // newer here
        mirror.records[remote.id] = { data: value.data, hash: hashOf(value.data), modified: Number(value.modified) || 0, deleted: false, dirty: false, device: remote.device, appHash: appHashOf(here) };
      }
      mirror.cursor = Math.max(mirror.cursor, Number(cursor) || 0);
      if (!more) break;
    }
    return count;
  }

  async push(collection, mirror) {
    const dirty = Object.entries(mirror.records).filter(([, r]) => r.dirty);
    for (let i = 0; i < dirty.length; i += 200) {
      const batch = dirty.slice(i, i + 200).map(([id, r]) => (r.deleted
        ? { id, deleted: true }
        : { id, payload: encryptRecord(this.key, collection, id, { data: r.data, modified: r.modified }) }));
      const { records = [] } = await this.portal.write(collection, batch, this.device);
      for (const written of records) {
        const r = mirror.records[written.id];
        if (r) r.dirty = false;
      }
      // Our own writes come back on the next read; skipping past them is safe because the account
      // counter only moves forward and we just wrote them.
      const top = Math.max(0, ...records.map((w) => Number(w.modified) || 0));
      if (top === mirror.cursor + records.length) mirror.cursor = top;
    }
    return dirty.length;
  }
}
