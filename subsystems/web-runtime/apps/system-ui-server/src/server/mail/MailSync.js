import { randomUUID } from "node:crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { withDeadline } from "../helpers/online-gate.js";
import { MailChanges } from "./MailChanges.js";
import { buildMimeMessage } from "./mimeMessage.js";
import { MOVED, ReceivedMails } from "./ReceivedMails.js";
import { serverFolderId } from "./MailStorage.js";
import { passes, receiveFailure, stopsAll } from "./receiveReasons.js";

const BATCH = 50;
/** What is read by itself: at least so many mails of each place, and everything of the last month (`own`: of a folder of the person's own or spam, only so many); per check at most `round`. The rest comes on request. */
const KEEP = Object.freeze({ mails: 200, own: 50, days: 30, round: 250 });
/** A mail server that keeps sent mails itself has done so after this long; then Mail looks, and puts there what is missing. */
const SENT_MS = 10_000;
/** So often a server may refuse the copy for Sent before the person is told. */
const REFUSALS = 5;
/** A mail that can't be read is asked for again this often before the others go on without it. */
const TRIES = 5;
/** After a failed connection, changes wait at once for this long instead of each trying it again. */
const UNREACHABLE_MS = 60_000;
/** On the page's side a request must be answered within 30 s; a large file goes on arriving meanwhile. */
const FILE_WAIT_MS = 15_000;
/** So long the removal of an account waits for a change that is on its way to the server. */
const FORGET_WAIT_MS = 10_000;

/** One piece of work at a time per account; what a person does goes before what runs by itself. */
class Turns {
  constructor() { this.accounts = new Map(); }
  async run(accountId, work, { first = false } = {}) {
    const turn = this.accounts.get(accountId) || { busy: false, waiting: [] };
    this.accounts.set(accountId, turn);
    if (turn.busy) await new Promise((resolve) => { first ? turn.waiting.unshift(resolve) : turn.waiting.push(resolve); });
    turn.busy = true;
    try { return await work(); } finally {
      const next = turn.waiting.shift();
      if (next) next(); else turn.busy = false; // the next one is busy already: nobody slips in between
    }
  }
}

/**
 * Keeps the mails here and on the mail servers the same (Mail usage.md R1-R9, M8), for accounts whose provider opens a mailbox
 * (openMailbox: GmailMailbox, ImapMailbox, GraphMailbox). A mark of how far an account was read is only kept after everything up to it is stored.
 */
export class MailSync extends BaseClass {
  /**
   * @param {object} deps
   * @param {import("./MailStorage.js").MailStorage} deps.storage
   * @param {(accountId: string) => Promise<object>} deps.open opens an account's mailbox
   * @param {() => boolean} [deps.offline]
   * @param {(accountId: string) => boolean} [deps.removed] a person removed this account
   * @param {(accountId: string) => boolean} [deps.leaving] a person is removing this account just now
   * @param {(accountId: string, count: number) => void} [deps.changed] mails came or changed
   * @param {(accountId: string) => void} [deps.foldersChanged] the account has other folders now
   */
  constructor({ storage, open, offline = () => false, removed = () => false, leaving = () => false, changed = () => {}, foldersChanged = () => {}, now = Date.now, keep = KEEP, fileWaitMs = FILE_WAIT_MS, forgetWaitMs = FORGET_WAIT_MS }, appServer = null) {
    super(appServer);
    Object.assign(this, { storage, open, offline, removed, leaving, changed, foldersChanged, now, keep, fileWaitMs, forgetWaitMs, received: new ReceivedMails(storage, appServer), changes: new MailChanges(storage, appServer, removed) });
    this.turns = new Turns();
    this.boxes = new Set();
    this.unreachable = new Map(); // accountId -> until when
    this.sources = new Map(); // a whole mail that was fetched to be saved: mail -> its id in the file store
    this.files = new Map(); // a file on its way, by mail and place
    this.running = new Set();
    this.telling = new Map(); // account -> the changes that are being told to its server
    this.begun = new Map(); // account -> what a person did that is not told and not noted yet: it waits for its turn, or is being told
  }

  /** Runs `work`, which tells the server of an account about changes; forget() waits for it. */
  async _told(accountId, work) {
    const run = work(), mine = this.telling.get(accountId) || new Set();
    this.telling.set(accountId, mine.add(run));
    try { return await run; } finally { mine.delete(run); }
  }

  /**
   * A person removed the account: what its server doesn't know yet is never told, also not if the account comes back. A change that
   * is on its way can't be called back: it is waited for, and no other starts. Throws when it takes too long; it may be called again.
   */
  async forget(accountId) {
    for (const mine of this.begun.get(accountId) || []) mine.dropped = true; // one that waits for its turn ends there, also when the account is back by then
    await this.changes.forget(accountId);
    const underWay = [...this.telling.get(accountId) || []];
    if (!underWay.length) return;
    const after = Promise.allSettled(underWay).then(() => this.changes.forget(accountId)); // what it noted meanwhile goes too
    await withDeadline(after, this.forgetWaitMs, "the mail server");
  }

  /** How many mails have a change the account's server doesn't know yet, each once: noted, waiting for its turn, or being told. */
  async unsent(accountId) {
    // These first: one that is noted meanwhile is then in both, not in neither.
    const begun = [...this.begun.get(accountId) || []].flatMap(({ messages, moved, failed }) => {
      const over = new Set([...moved, ...failed.map((item) => item.message)].map((message) => message.id));
      return messages.map((message) => message.id).filter((id) => !over.has(id));
    });
    return new Set([...begun, ...await this.changes.ids(accountId)]).size;
  }

  /** Ends what is going on: a check that is cut off is made again from the same mark. */
  async stop() {
    this.stopped = true;
    for (const box of this.boxes) box.close();
    await Promise.allSettled(this.running);
  }

  async _with(accountId, work) {
    const run = (async () => {
      if (this.stopped) throw new Error("Mail is closing");
      const box = await this.open(accountId);
      this.boxes.add(box);
      try { return await work(box); } finally { this.boxes.delete(box); box.close(); }
    })();
    this.running.add(run);
    try {
      const result = await run;
      this.unreachable.delete(accountId);
      return result;
    } catch (error) {
      if (receiveFailure(error) === "OFFLINE") this.unreachable.set(accountId, this.now() + UNREACHABLE_MS);
      throw error;
    } finally { this.running.delete(run); }
  }

  /**
   * One check of an account; `all`: every folder now. Returns { count, fresh: the new unread inbox mails, refused: changes the
   * server did not take, unkept: sent mails whose copy it did not take }.
   */
  async check(accountId, { all = false } = {}) {
    return this._with(accountId, async (box) => {
      const out = { count: 0, fresh: [], refused: [], unkept: [], since: new Date(this.now()).toISOString() };
      let state;
      await this.turns.run(accountId, async () => {
        const since = new Date(this.now()).toISOString();
        await box.nameOld?.(accountId, this.received); // first: a change needs the mail's full name
        const told = await this._told(accountId, () => this.changes.send(accountId, box));
        out.refused = told.refused;
        // What the server refused shows again as it is there, however short ago it was done here; only a newer change that waits stays.
        await this._read(accountId, box, [...told.refused.map((r) => r.ref).filter(Boolean), ...told.again], out, { again: true, since: null });

        const before = await this.storage.syncState(accountId);
        const found = await box.changes(before, () => this.received.refs(accountId), { all: all || await this.received.anyMoved(accountId), at: this.now() });
        await this._folders(accountId, box);
        const lost = new Set(found.gone), retry = Object.entries(before?.unread || {});
        const added = [...found.added, ...retry.filter(([ref]) => !lost.has(ref)).map(([ref, r]) => ({ ref, fresh: r.fresh }))];
        state = { ...found.state, back: { ...before?.back }, unread: {} };
        for (const place of found.reset || []) delete state.back[place];
        const known = await this.received.rows(accountId, added.map((a) => a.ref));
        await this._read(accountId, box, added.filter((a) => !known.has(a.ref)).map((a) => a.ref), out, { lost, state, before, isFresh: new Map(added.map((a) => [a.ref, a.fresh])) });
        if (found.changed?.length) await this._read(accountId, box, found.changed.filter((ref) => !lost.has(ref)), out, { again: true });
        const changed = await this.received.applyFlags(accountId, found.flags, since);
        const gone = await this.received.gone(accountId, found.gone, { forGood: box.constructor.goneIsDeleted === true });
        state.at = since;
        await this.storage.keepSyncState(accountId, state);
        this._tell(accountId, out, changed.length + gone.length);
      });
      if (box.keepSent) await this._keepSent(accountId, box, out);
      await this._readBack(accountId, box, state, out);
      return out;
    });
  }

  async _folders(accountId, box) {
    const folders = box.folders?.();
    if (folders && await this.storage.keepServerFolders(accountId, folders)) this.foldersChanged(accountId);
  }

  /**
   * Mails sent from here go into the server's Sent folder (usage.md W10). It is asked for each one first, right before: what is there
   * is never put there again, also when the answer to an earlier try was lost.
   */
  async _keepSent(accountId, box, out) {
    const rows = await this.storage.sqliteDb.all("SELECT id, server_copy, subject FROM mail_messages WHERE account_id = ? AND server_copy > 0 AND provider_message_id IS NULL AND message_id_header IS NOT NULL AND is_trashed = 0 AND date <= ? ORDER BY date", [accountId, new Date(this.now() - SENT_MS).toISOString()]);
    for (const { id, server_copy: tries, subject } of rows) {
      await this.turns.run(accountId, async () => {
        const row = await this.storage.sqliteDb.get("SELECT * FROM mail_messages WHERE id = ? AND provider_message_id IS NULL", [id]);
        if (!row) return;
        const mail = this.storage._rowToMessage(row);
        try {
          const kept = await box.keepSent(mail.messageIdHeader, async () => Buffer.from(buildMimeMessage({ ...mail, messageId: mail.messageIdHeader, bodyHtml: mail.bodyHtml === mail.bodyText ? "" : mail.bodyHtml, attachments: await this.storage.attachments.load(mail.attachments) }, { includeBcc: true }).raw), mail.date);
          await this.storage.sqliteDb.run("UPDATE mail_messages SET server_copy = 0 WHERE id = ?", [id]);
          if (kept) await this.storage.movedTo(id, kept.ref);
        } catch (error) {
          // A full mailbox takes no copy, but the rest of the check goes on.
          if (stopsAll(error)) throw error;
          this.log?.warn?.("The mail server did not take the copy of a sent mail", { messageId: id, tries, error: error?.message });
          await this.storage.sqliteDb.run("UPDATE mail_messages SET server_copy = ? WHERE id = ?", [tries < REFUSALS ? tries + 1 : 0, id]);
          const code = receiveFailure(error);
          if (tries >= REFUSALS) out.unkept.push({ id, subject, code: passes(code) ? "REFUSED" : code }); // not tried again
        }
      });
    }
  }

  /** Makes a folder on the server; returns its id here. */
  async createFolder(accountId, name) {
    return this._with(accountId, (box) => this.turns.run(accountId, async () => {
      const folder = await box.createFolder(name);
      return this.storage.upsertFolder({ id: serverFolderId(accountId, folder.path), accountId, ...folder });
    }, { first: true }));
  }

  async deleteFolder({ accountId, id, path }) {
    await this._with(accountId, (box) => this.turns.run(accountId, async () => { await box.deleteFolder(path); await this.storage.deleteFolder(id); }, { first: true }));
  }

  /**
   * Deletes for good what is in Trash or Spam on the server, and here exactly those mails. What this computer shows there but the
   * server has elsewhere is not deleted: it shows where it is. With `only` (ids) it is just about these mails. Returns { deleted, ids, refused }.
   */
  async empty(accountId, place, only = null) {
    return this._with(accountId, (box) => this.turns.run(accountId, async () => {
      const out = { count: 0, fresh: [], since: null }, db = this.storage.sqliteDb;
      const there = `account_id = ? AND ${place === "trash" ? "is_trashed = 1" : "folder_id = 'spam' AND is_trashed = 0"}`;
      const chosen = only && new Set(only);
      const shown = async () => (await db.all(`SELECT m.id, m.provider_message_id AS ref, c.change_json AS waits FROM mail_messages m LEFT JOIN mail_changes c ON c.message_id = m.id WHERE m.${there}`, [accountId])).filter((r) => !chosen || chosen.has(r.id));
      // First what the server doesn't know yet: a mail deleted without a connection is not in its Trash.
      await box.nameOld?.(accountId, this.received);
      const { refused, again } = await this._told(accountId, () => this.changes.send(accountId, box));
      await this._read(accountId, box, [...refused.map((r) => r.ref).filter(Boolean), ...again], out, { again: true });
      const emptied = new Set(await box.empty(place, chosen && new Set((await shown()).map((r) => r.ref).filter((r) => r && r !== MOVED)))), left = [], gone = [];
      for (const { id, ref, waits } of await shown()) {
        // Without a name on the server it is only here, or was moved there by a server that doesn't say its new name.
        if (emptied.has(ref) || !ref || (ref === MOVED && !waits && !chosen)) gone.push(id); else if (ref !== MOVED) left.push(ref);
      }
      for (const id of gone) this.storage.messages.delete(id);
      if (gone.length) await db.batch(gone.map((id) => ({ type: "run", sql: `DELETE FROM mail_messages WHERE id = ? AND ${there}`, params: [id, accountId] })));
      await this._read(accountId, box, left, out, { again: true });
      return { deleted: gone.length, ids: gone, refused };
    }, { first: true }));
  }

  _tell(accountId, out, count) {
    if (!count) return;
    out.count += count;
    this.changed(accountId, count);
  }

  /**
   * Reads and stores mails, a batch at a time. The first sign of a lost connection, a refused sign-in or a full disk ends it;
   * a single mail that can't be read does not keep the others away: it is noted in `state.unread` and asked for again.
   */
  async _read(accountId, box, refs, out, { lost = null, state = null, before = null, isFresh = null, again = false, since = out.since } = {}) {
    let stored = 0, oldest = Infinity;
    for (let i = 0; i < refs.length; i += BATCH) {
      if (this.stopped) throw new Error("Mail is closing");
      const batch = refs.slice(i, i + BATCH);
      let count = 0, failed = null;
      const read = await box.read(batch);
      for (const r of read) {
        if (r.missing) { if (again) count += (await this.received.gone(accountId, [r.ref], { forGood: box.constructor.goneIsDeleted === true })).length; continue; }
        if (r.error) {
          if (stopsAll(r.error)) { failed ||= r.error; continue; }
          if (!state) { this.log?.warn?.("A mail could not be read", { accountId, error: r.error?.message }); continue; }
          const tries = (before?.unread?.[r.ref]?.tries || 0) + 1;
          this.log?.warn?.("A mail could not be read", { accountId, tries, error: r.error?.message });
          if (tries < TRIES) state.unread[r.ref] = { tries, fresh: Boolean(isFresh?.get(r.ref)) };
          continue;
        }
        const saved = await this.received.store(accountId, r.mail, { localId: box.localId?.(r.ref) || null, lost, since });
        count += 1;
        oldest = Math.min(oldest, Date.parse(r.mail.date));
        if (saved.isNew && isFresh?.get(r.ref) && r.mail.unread && r.mail.place === "inbox") { out.fresh.push(saved.id); await this.received.arrived([saved.id]); }
      }
      stored += count;
      this._tell(accountId, out, count);
      // Every mail that was asked for has an answer; without one the mark must not move past it.
      if (!failed && new Set(read.map((r) => r.ref)).size < new Set(batch).size) failed = new Error("The mail server did not answer for every mail");
      if (failed) throw failed;
    }
    return { stored, oldest };
  }

  /** The mails before the newest, until enough of them are here; and once more what version 0.3.0 did not keep whole. */
  async _readBack(accountId, box, state, out) {
    let left = this.keep.round;
    const month = this.now() - this.keep.days * 86_400_000;
    for (const place of box.readsBack) {
      const key = place || "all", few = place === "spam" || /^(?:own|label):/u.test(key);
      for (;;) {
        const back = state.back[key] || { read: 0, reach: null, done: false };
        const enough = back.done || (few ? back.read >= (this.keep.own ?? KEEP.own) : back.read >= this.keep.mails && back.reach !== null && back.reach < month);
        const gap = place ? null : state.gap;
        if (left <= 0 || (enough && !gap)) break;
        const more = await this.turns.run(accountId, async () => {
          const page = await this._page(accountId, box, state, place, out, { fresh: gap?.since });
          // Mails between the last check and now (a gap) are no step further back.
          if (!gap) page.state.back = { ...page.state.back, [key]: { read: back.read + page.refs, reach: Number.isFinite(page.oldest) ? page.oldest : back.reach, done: page.done } };
          state = page.state;
          await this.storage.keepSyncState(accountId, state);
          return page;
        });
        left -= Math.max(1, more.refs);
        if (more.done && gap) break;
      }
    }
    if (left <= 0) return;
    await this.turns.run(accountId, async () => {
      const rows = await this.received.notWhole(accountId, Math.min(left, 100));
      const { stored } = await this._read(accountId, box, rows.map((r) => r.ref), out, { again: true });
      if (stored) this.log?.info?.("Mails of the previous version were read again", { accountId, stored });
    });
  }

  /** The next page of older mails of a place, stored. */
  async _page(accountId, box, state, place, out, { fresh = null } = {}) {
    const page = await box.older(state, BATCH, place);
    const known = await this.received.rows(accountId, page.refs), unread = { ...state.unread };
    const next = { ...page.state, unread };
    const read = await this._read(accountId, box, page.refs.filter((ref) => !known.has(ref)), out, { state: next, before: state });
    const oldest = Math.min(read.oldest, ...[...known.values()].map((r) => Date.parse(r.date)));
    if (fresh) { const ids = await this._since(accountId, page.refs.filter((ref) => !known.has(ref)), fresh); out.fresh.push(...ids); await this.received.arrived(ids); }
    return { state: box.walked?.(next, oldest, place) || next, refs: page.refs.length, stored: read.stored, oldest, done: page.done };
  }

  /** Of these mails the unread ones in the inbox that came after `since`. */
  async _since(accountId, refs, since) {
    return [...(await this.received.rows(accountId, refs)).values()].filter((r) => r.is_unread && r.folder_id === "inbox" && r.date > since).map((r) => r.id);
  }

  /** A person asks for older mail of a place. Returns { added, done }: `done` when the server has none before what is here. */
  async older(accountId, place = null) {
    return this._with(accountId, (box) => this.turns.run(accountId, async () => {
      const out = { count: 0, fresh: [] };
      let state = await this.storage.syncState(accountId), added = 0, done = false;
      if (!state) return { added, done };
      // Pages of mails that are here already (they came with another place) are passed quickly.
      for (let pages = 0; pages < 20 && !done && added < BATCH / 2; pages += 1) {
        const page = await this._page(accountId, box, state, place, out);
        ({ state, done } = page);
        added += page.stored;
        await this.storage.keepSyncState(accountId, state);
      }
      return { added, done };
    }, { first: true }));
  }

  /** Asks the server for mails with these words, in one place or everywhere, and keeps what it finds. Returns { ids, more }. */
  async search(accountId, query, place = null) {
    return this._with(accountId, (box) => this.turns.run(accountId, async () => {
      const { refs, more } = await box.search(query, BATCH, place);
      const known = await this.received.rows(accountId, refs);
      await this._read(accountId, box, refs.filter((ref) => !known.has(ref)), { count: 0, fresh: [] });
      return { ids: [...(await this.received.rows(accountId, refs)).values()].map((r) => r.id), more };
    }, { first: true }));
  }

  /**
   * Does what a person did to mails of one account on the server: change is { unread, starred, place }. Returns
   * { moved, waiting, failed: [{ message, code }] }. What can't be told to the server now waits (MailChanges).
   */
  async change(accountId, messages, change) {
    if (this.leaving(accountId)) return { moved: [], failed: messages.map((message) => ({ message, code: "ACCOUNT_BEING_REMOVED" })), waiting: [], code: "ACCOUNT_BEING_REMOVED" };
    const mine = { messages, moved: [], failed: [], dropped: false }, all = this.begun.get(accountId) || new Set();
    this.begun.set(accountId, all.add(mine));
    try { return await this._change(accountId, change, mine); } finally { all.delete(mine); }
  }

  async _change(accountId, change, mine) {
    const { messages, moved, failed } = mine, over = () => mine.dropped || this.removed(accountId);
    change = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)); // an earlier change to the same mail keeps what this one doesn't name
    let left = [...messages], code = null;
    if (this.offline() || (this.unreachable.get(accountId) || 0) > this.now()) code = "OFFLINE";
    else {
      try {
        await this._with(accountId, (box) => this.turns.run(accountId, () => this._told(accountId, () => this._each(box, left.splice(0), change, { moved, failed, left, over })), { first: true }));
      } catch (error) {
        code = receiveFailure(error);
        if (!left.length && !moved.length && !failed.length) left = [...messages]; // the mailbox did not open
        if (!over() && !passes(code) && code !== "SIGN_IN") { failed.push(...left.splice(0).map((message) => ({ message, code }))); }
        this.log?.warn?.("A change waits for the mail server", { accountId, code, count: left.length, error: error?.message });
      }
    }
    if (left.length && !over()) await this._told(accountId, () => this.changes.add(left, change)); // forget() waits for it
    // Its account went meanwhile: nothing is noted, so nothing waits.
    if (left.length && over()) { code = "ACCOUNT_BEING_REMOVED"; failed.push(...left.splice(0).map((message) => ({ message, code }))); }
    return { moved, failed, waiting: left, code };
  }

  async _each(box, queue, change, { moved, failed, left, over }) {
    let stop = null;
    const worker = async () => {
      while (queue.length && !stop && !over()) {
        const message = queue.shift();
        let earlier = null, both = change, noted = false;
        try {
          const row = await this.storage.sqliteDb.get("SELECT provider_message_id AS ref FROM mail_messages WHERE id = ?", [message.id]);
          // Something done before still waits for this mail: both are told together, in order.
          earlier = await this.changes.waiting(message.id);
          if (row?.ref === MOVED) { left.push(message); continue; }
          if (!row?.ref) { moved.push(message); continue; }
          both = { ...earlier, ...change };
          // What waits is from now on what is being told: a value that this change replaces must not go to the server after it.
          if (earlier) { noted = true; await this.changes.put(message, { ...both, unsaid: true }, earlier); }
          const note = async (copying) => { noted = true; await this.changes.put(message, { ...both, copying, unsaid: true }, both); };
          await this.storage.movedTo(message.id, (await box.change(row.ref, both, { note, moved: (now) => this.storage.movedTo(message.id, now, { durably: true }) })).ref);
          moved.push(message);
          // It is done: one that could not be noted as done is told once more, which changes nothing.
          if (noted) await this.changes.settle(message.id, both).catch((error) => this.log?.warn?.("A change was not noted as done", { messageId: message.id, error: error?.message }));
        } catch (error) {
          const code = receiveFailure(error);
          if (passes(code) || code === "SIGN_IN") { stop ||= error; left.push(message); } else { this.log?.warn?.("The mail server refused a change", { messageId: message.id, code, error: error?.message }); failed.push({ message, code });
            if (noted) await this.changes.takeBack(message.id, change, earlier).catch((e) => this.log?.warn?.("A refused change was not taken back", { messageId: message.id, error: e?.message }));
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(box.constructor.parallel, queue.length) }, worker));
    left.push(...queue.splice(0));
    if (stop) throw stop;
  }

  /**
   * The content of a file of a received mail, fetched once and then kept. Returns its id in the attachment store, or null while it
   * still arrives. The name in the mail plays no part in where it is kept.
   */
  async file(message, index) {
    const attachment = message.attachments?.[index];
    if (await this.storage.attachments.has(attachment?.id)) return attachment.id;
    if (!message.providerMessageId || attachment?.part === undefined) throw Object.assign(new Error("The attached file is not on this computer"), { code: "ATTACHMENT_MISSING" });
    return this._soon(`${message.id} ${index}`, () => this._with(message.accountId, async (box) => {
      const bytes = await box.file(message.providerMessageId, attachment), id = attachment.id || randomUUID();
      await this.storage.attachments.write(id, bytes, attachment.filename);
      await this.storage.attachmentStored(message.id, index, { id, sizeBytes: bytes.length });
      return id;
    }));
  }

  /** The whole mail as the server has it, in the file store under the id that is returned; null while it still arrives. */
  async source(message) {
    const kept = this.sources.get(message.id);
    if (await this.storage.attachments.has(kept)) return kept;
    return this._soon(`${message.id} source`, () => this._with(message.accountId, async (box) => {
      const id = randomUUID();
      await this.storage.attachments.write(id, await box.source(message.providerMessageId));
      this.sources.set(message.id, id);
      return id;
    }));
  }

  /** Starts `work` once for everybody who asks for `key`; null when it takes longer than a page should wait. */
  async _soon(key, start) {
    if (!this.files.has(key)) {
      const work = start();
      this.files.set(key, work);
      const over = () => this.files.delete(key);
      // Forgotten as soon as it is over: who tries again after a failure asks the server again.
      work.then(over, over);
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), this.fileWaitMs); });
    return Promise.race([this.files.get(key), late]).finally(() => clearTimeout(timer));
  }
}
