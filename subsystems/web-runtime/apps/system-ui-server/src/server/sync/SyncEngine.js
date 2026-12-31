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
// - offered: the record as it was last given to the app. Whether the app could keep it is not known: only
//   what it hands over next says so.
// - What is missing in the app's list says nothing, and comes back: a full disk, a list that can't be read
//   or a second window with an older list deletes nothing. Only `deletions` delete: what the person really
//   deleted, with the time.
// - Computers with AppMageOS 0.3 still send what is only missing as deleted. `named` says whether a
//   deletion comes from a computer that names them. Many others at once from one computer (or everything)
//   are more likely a lost list: they are not taken over, and the account gets the records back, at most once
//   a day (owed: who lost them), so that two computers never go on and on against each other. Only a full part
//   (PART) can have a second one: what that computer deletes within a day after it belongs to the loss (lostBy).
// - A record that is given back is no edit: it says so inside its encrypted content (back) and keeps the time
//   of its last edit. Only for such a record the times decide: when it is older than the one here, ours goes
//   out again, so the newest edit wins whichever computer gives back first. Every other record that arrives is
//   an edit made later than what is here, whatever the clocks say.
// - cursor: the account's change number this computer has read up to (the portal's ordering, so
//   computers never need their clocks to agree to not miss a change).
// - modified: when the record was last edited, from the editing computer's clock, but always later than the
//   edit it replaces (after): a clock that is behind makes no edit look older than what it changed. Newest
//   edit wins when the same record changed on two computers before they synced.
// - A delete is a tombstone (deleted, no data) so the other computers learn of it. A tombstone from
//   another computer carries no time, so an edit made here that is still waiting to be sent wins
//   over it (the record comes back rather than silently losing the edit).
// Collections with scope "device" hold one record per computer (open tabs): this computer only ever
// writes its own record and reads the others'.
import { createHash } from "node:crypto";
import { encryptRecord, decryptRecord } from "./SyncCrypto.js";

const GIVE_BACK_MS = 24 * 60 * 60_000;
/** The most records in one write to the account, in every version: a longer list arrives in parts. */
const PART = 200;
const after = (time, record) => Math.max(time, (record?.modified || 0) + 1);
/** So many deletions without a name at once that a list was lost: more than 10, or all there was. */
export const lostList = (count, known) => count > 10 || (count > 1 && count >= known);
const hashOf = (data) => createHash("sha256").update(JSON.stringify(data ?? null)).digest("hex").slice(0, 32);
export const emptyMirror = () => ({ cursor: 0, records: {} });
// What the app holds of a record (mirrors written before appHash existed: what was synced).
const appHashOf = (here) => (!here ? null : here.appHash === undefined ? (here.deleted ? null : here.hash) : here.appHash);

const heldOf = (here, stamp) => ({ appHash: appHashOf(here), ...(here?.offered ? { offered: here.offered } : {}),
  ...(here?.stamp || (stamp && here?.data) ? { stamp: here.data && stamp ? stamp(here.data) : here.stamp } : {}) });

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
   * @param {object} [options]
   * @param {"shared"|"device"} [options.scope]
   * @param {Array<{id: string, at: number}>|((mirror: object) => Array)} [options.deletions]  what the person deleted here
   * @param {boolean} [options.whole]  one place holds these records and `local` was read whole: a deleted
   *   record that is there after it was gone was added again
   * @param {(remote: object) => boolean} [options.named]  whether this deletion on the account was a named one
   * @param {(records: object) => string[]} [options.expired]  records that are too old to stay on the account
   * @param {(data: object) => number} [options.stamp]  the record's own time: a copy no newer than a deleted one stays deleted
   * @returns {Promise<{mirror, items: Array<{id, data, device}>, pulled: number, pushed: number, gaveBack: string[]}>}
   *   gaveBack: the computers whose lost records went back to the account now
   */
  async sync(collection, mirror, local, { scope = "shared", deletions, whole = false, named = null, expired = null, stamp = null } = {}) {
    mirror ||= emptyMirror();
    const mine = (id) => scope !== "device" || id === this.device;
    if (local && scope === "shared" && !deletions) throw new Error("Name what was deleted (deletions): a missing record says nothing");
    if (local && scope === "shared") this.noteHeld(mirror, local, typeof deletions === "function" ? deletions(mirror) : deletions, { stamp, whole });
    else if (local) this.noteOwn(mirror, local.filter((item) => mine(String(item?.id || ""))));
    const pulled = await this.pull(collection, mirror, stamp, scope === "shared" ? named : null);
    this.giveBack(mirror);
    for (const id of expired?.(mirror.records) || []) this.bury(mirror, id, this.now(), stamp);
    const { pushed, gaveBack } = await this.push(collection, mirror);
    // The app gets every live record back (items below).
    if (local && scope === "shared") { for (const record of Object.values(mirror.records)) if (!record.deleted) record.offered = record.hash; }
    else if (local) for (const record of Object.values(mirror.records)) record.appHash = record.deleted ? null : record.hash;
    const items = Object.entries(mirror.records)
      .filter(([, r]) => !r.deleted)
      .map(([id, r]) => ({ id, data: r.data, device: r.device || null, modified: r.modified || 0 }));
    const deleted = (local || []).map((item) => String(item?.id || "")).filter((id) => mirror.records[id]?.deleted);
    return { mirror, items, deleted, pulled, pushed, gaveBack };
  }

  /** What the app holds and what the person deleted. A record that is only missing is left alone. */
  noteHeld(mirror, local, deletions, { stamp = null, whole = false } = {}) {
    const now = this.now();
    const here = new Set(local.map((item) => String(item?.id || "")));
    for (const item of local) {
      const id = String(item?.id || "");
      if (!id) continue;
      const hash = hashOf(item.data);
      const known = mirror.records[id];
      if (known && (known.hash === hash || appHashOf(known) === hash || known.offered === hash)) { known.appHash = hash; continue; } // not edited here
      if (known?.deleted && stamp && known.stamp && stamp(item.data) <= known.stamp) continue;
      mirror.records[id] = { data: item.data, hash, modified: after(Number(item.modified) || now, known), deleted: false, dirty: true, device: this.device, appHash: hash };
    }
    for (const { id, at } of deletions) {
      const record = mirror.records[id];
      if (!record || record.deleted) continue;
      if (whole && here.has(id)) { Object.assign(record, { modified: after(now, record), dirty: true }); delete record.back; delete record.owed; continue; } // added again since: newer than a deletion elsewhere
      if (stamp?.(record.data) > at) continue; // a page visited again after it was deleted
      // Edited on another computer after it was deleted here, and never shown here: the edit wins.
      const shown = record.hash === appHashOf(record) || record.hash === record.offered;
      if (shown || (record.modified || 0) <= at) this.bury(mirror, id, Math.min(Number(at) || now, now), stamp);
    }
    // Gone here too: when it is there again, it was added again.
    if (whole) for (const [id, record] of Object.entries(mirror.records)) if (record.deleted && !here.has(id)) { record.appHash = null; delete record.offered; }
  }

  /** The record becomes a tombstone; what the app held stays known, so its old copy does not bring it back. */
  bury(mirror, id, at, stamp = null) {
    const record = mirror.records[id];
    if (!record || record.deleted) return;
    mirror.records[id] = { data: null, hash: null, modified: after(at, record), deleted: true, dirty: true, device: this.device, ...heldOf(record, stamp) };
  }

  /** This computer's own record of a per-computer collection. Nobody else writes it; without one it leaves the account. */
  noteOwn(mirror, local) {
    if (!local.length && mirror.records[this.device]) this.bury(mirror, this.device, this.now());
    for (const item of local) {
      const id = String(item.id), hash = hashOf(item.data), known = mirror.records[id];
      if (known && ((!known.deleted && known.hash === hash) || known.appHash === hash)) continue;
      mirror.records[id] = { data: item.data, hash, modified: Number(item.modified) || this.now(), deleted: false, dirty: true, device: this.device, appHash: hash };
    }
  }

  /** The records that another computer lost go back to the account, at most once a day. */
  giveBack(mirror) {
    const owed = Object.values(mirror.records).filter((record) => record.owed && !record.deleted), now = this.now();
    if (!owed.length || (mirror.gaveBack <= now && now - mirror.gaveBack < GIVE_BACK_MS)) return;
    for (const record of owed) { Object.assign(record, { dirty: true, back: record.owed }); delete record.owed; }
    mirror.gaveBack = now;
  }

  async pull(collection, mirror, stamp = null, named = null) {
    let count = 0;
    const unnamed = new Map(), sent = new Map(); // sent: how many deletions of each computer arrive, also of what is not here
    const take = (remote) => {
      const here = mirror.records[remote.id];
      mirror.records[remote.id] = { data: null, hash: null, modified: here?.modified || 0, deleted: true, dirty: false, device: remote.device, ...heldOf(here, stamp) };
    };
    for (let page = 0; page < 100; page += 1) {
      const { records = [], cursor, more } = await this.portal.read(collection, mirror.cursor);
      for (const remote of records) {
        count += 1;
        const here = mirror.records[remote.id];
        unnamed.delete(remote.id);
        if (remote.deleted) {
          if (named && !named(remote)) sent.set(remote.device, (sent.get(remote.device) || 0) + 1);
          if (here?.dirty && !here.deleted) continue; // an edit here waiting to be sent wins
          if (here && !here.deleted && named && !named(remote)) unnamed.set(remote.id, remote); else take(remote);
          continue;
        }
        const value = decryptRecord(this.key, collection, remote.id, remote.payload);
        const newer = (here?.modified || 0) > (Number(value.modified) || 0);
        if (here?.dirty && !here.back && newer) continue; // edited here meanwhile
        if (value.back === true && here?.data && !here.deleted && newer) { // given back by a computer without the last edit
          delete here.owed; delete here.back;
          here.dirty = here.hash !== hashOf(value.data);
          if (here.dirty) here.back = true;
          continue;
        }
        mirror.records[remote.id] = { data: value.data, hash: hashOf(value.data), modified: Number(value.modified) || 0, deleted: false, dirty: false, device: remote.device, ...heldOf(here, stamp) };
      }
      mirror.cursor = Math.max(mirror.cursor, Number(cursor) || 0);
      if (!more) break;
    }
    const live = Object.values(mirror.records).filter((record) => !record.deleted).length, now = this.now(), by = new Map();
    for (const remote of unnamed.values()) by.set(remote.device, [...(by.get(remote.device) || []), remote]);
    mirror.lostBy = Object.fromEntries(Object.entries(mirror.lostBy || {}).filter(([, at]) => at <= now && now - at < GIVE_BACK_MS));
    for (const [device, remotes] of by) {
      const lost = lostList(remotes.length, live);
      for (const remote of remotes) if (lost || Object.hasOwn(mirror.lostBy, device)) mirror.records[remote.id].owed = device || true; else take(remote);
      if (lost && device && sent.get(device) >= PART) mirror.lostBy[device] = now;
    }
    return count;
  }

  async push(collection, mirror) {
    const dirty = Object.entries(mirror.records).filter(([, r]) => r.dirty), gaveBack = new Set();
    for (let i = 0; i < dirty.length; i += PART) {
      const batch = dirty.slice(i, i + PART).map(([id, r]) => (r.deleted
        ? { id, deleted: true }
        : { id, payload: encryptRecord(this.key, collection, id, { data: r.data, modified: r.modified, ...(r.back ? { back: true } : {}) }) }));
      const { records = [] } = await this.portal.write(collection, batch, this.device);
      for (const written of records) {
        const r = mirror.records[written.id];
        if (!r) continue;
        r.dirty = false;
        if (typeof r.back === "string") gaveBack.add(r.back);
        delete r.back;
      }
      // Our own writes come back on the next read; skipping past them is safe because the account
      // counter only moves forward and we just wrote them.
      const top = Math.max(0, ...records.map((w) => Number(w.modified) || 0));
      if (top === mirror.cursor + records.length) mirror.cursor = top;
    }
    return { pushed: dirty.length, gaveBack: [...gaveBack] };
  }
}
