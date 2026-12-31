import { createHash } from "node:crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverFolderId } from "./MailStorage.js";

const parse = (text) => { try { return JSON.parse(text) || []; } catch { return []; } };
const hash = (...parts) => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
const chunks = (list, size = 500) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const marks = (list) => list.map(() => "?").join(",");
/** In place of a mail's name on the server while only the next check can tell where the server moved it. */
export const MOVED = "moved";
/** A mail that is on the server no more, or not where Mail looks: out of the inbox, and still here. */
const KEEP_HERE = "UPDATE mail_messages SET provider_message_id = NULL, is_archived = CASE WHEN folder_id IN ('inbox', 'archive') THEN 1 ELSE is_archived END, folder_id = CASE WHEN folder_id = 'inbox' OR folder_id IN (SELECT id FROM mail_folders WHERE role = 'server') THEN 'archive' ELSE folder_id END WHERE id = ?";
/** A folder of the person's own as a mailbox names a mail's place: "own:" and its path on the server. */
export const ownPlace = (path) => `own:${path}`;
/** Version 0.3.0 named an IMAP mail by its bare number, which says neither the folder nor whose it is. */
const BARE = "provider_message_id NOT GLOB '*[^0-9]*'";

/**
 * The mails that came from a mail server, as this computer keeps them. `ref` is a mail's name on the server
 * (provider_message_id); an account has each one once. Rows this version read itself have fetched = 1; the others were written by
 * version 0.3.0, without their files, Cc and Reply-To, and are read again.
 */
export class ReceivedMails extends BaseClass {
  constructor(storage, appServer = null) { super(appServer); this.storage = storage; this.names = new Map(); }
  get db() { return this.storage.sqliteDb; }

  /** Notes new mails of the inbox for what is done with them once (blocked senders); the note stays until it was done, also after a restart. */
  async arrived(ids) { for (const id of ids) await this.db.run("UPDATE mail_messages SET arrived = 1 WHERE id = ?", [id]); }

  async refs(accountId) {
    return (await this.db.all("SELECT provider_message_id AS ref FROM mail_messages WHERE account_id = ? AND provider_message_id IS NOT NULL AND provider_message_id <> 'moved'", [accountId])).map((r) => r.ref);
  }

  /** The rows there are for these refs, by ref. */
  async rows(accountId, refs) {
    const found = new Map();
    for (const part of chunks(refs)) for (const r of await this.db.all(`SELECT id, provider_message_id AS ref, date, folder_id, is_unread, is_starred, is_trashed, is_archived, is_draft, updated_at FROM mail_messages WHERE account_id = ? AND provider_message_id IN (${marks(part)})`, [accountId, ...part])) found.set(r.ref, r);
    return found;
  }

  /** Mails to be read again: what version 0.3.0 kept of them is not whole. */
  async notWhole(accountId, count) {
    return this.db.all(`SELECT id, provider_message_id AS ref FROM mail_messages WHERE account_id = ? AND fetched = 0 AND provider_message_id IS NOT NULL AND provider_message_id <> 'moved' AND NOT (is_draft = 1 AND draft_revision > 0)
      ORDER BY date DESC LIMIT ?`, [accountId, count]);
  }

  /** The rows 0.3.0 wrote for an IMAP account since we last ran, each with the number it had in the inbox. */
  async bare(accountId) { return this.db.all(`SELECT id, provider_message_id AS uid, message_id_header FROM mail_messages WHERE account_id = ? AND ${BARE} AND provider_message_id <> ''`, [accountId]); }

  /**
   * Gives those rows their place on the server. The mail there is only the same one when its Message-ID is; one that is already
   * kept under its full name was doubled by 0.3.0 and goes. Every other row is no longer in the inbox there: it is kept as gone() does.
   */
  async nameBare(accountId, refOf, readIds) {
    const rows = await this.bare(accountId);
    if (!rows.length) return 0;
    const refs = new Map(rows.map((r) => [r.id, refOf(Number(r.uid))]).filter(([, ref]) => ref));
    const there = await readIds([...refs.values()]), known = await this.rows(accountId, [...refs.values()]);
    await this.db.batch(rows.map((r) => {
      const ref = refs.get(r.id), old = (r.message_id_header || "").trim();
      // 0.3.0 did not find every Message-ID; without one the number has to do.
      const same = Boolean(ref) && there.has(ref) && (!old || there.get(ref) === old);
      if (same && known.has(ref)) return { type: "run", sql: "DELETE FROM mail_messages WHERE id = ?", params: [r.id] };
      // fetched = 0: its text is the raw mail, also where we had read it before 0.3.0 wrote over it.
      return same ? { type: "run", sql: "UPDATE mail_messages SET provider_message_id = ?, fetched = 0 WHERE id = ?", params: [ref, r.id] } : { type: "run", sql: KEEP_HERE, params: [r.id] };
    }));
    for (const r of rows) this.storage.messages.delete(r.id);
    return rows.length;
  }

  /**
   * Keeps one mail as the server has it. Returns { id, isNew }. A mail already here under another place (it was moved, or it
   * was sent from here) takes the new place instead of becoming a second one.
   */
  async store(accountId, mail, { localId = null, lost = null, since = null } = {}) {
    const found = await this._rowFor(accountId, mail, localId, lost);
    // The mail and what still waits to be told to the server, read in one step.
    const row = found && (await this.db.get(`SELECT m.*, m.provider_message_id AS ref, c.change_json FROM mail_messages m LEFT JOIN mail_changes c ON c.message_id = m.id WHERE m.id = ?`, [found.id]) || found);
    if (row && row.is_draft && row.draft_revision > 0) { await this.db.run("UPDATE mail_messages SET provider_message_id = ?, fetched = 1 WHERE id = ?", [mail.ref, row.id]); return { id: row.id, isNew: false }; }
    const own = /^own:(.*)$/su.exec(mail.place)?.[1], place = own === undefined ? mail.place : serverFolderId(accountId, own);
    // Spam can name any mail as the one it answers: it never joins a conversation.
    const conversation = mail.place === "spam" ? `th_${hash(accountId, "spam", mail.ref)}` : mail.conversation || await this._conversation(accountId, mail);
    // What the person did and the server doesn't know yet stays, and only that; or all, when it was done while this mail was being read.
    const waits = row?.change_json ? parse(row.change_json, {}) : null, recent = Boolean(!waits && row && row.fetched && since && row.updated_at >= since);
    const keeps = (name) => recent || waits?.[name] !== undefined, placed = keeps("place");
    // Version 0.3.0 could archive and delete IMAP mail on this computer only: it stays where the person put it.
    const old = Boolean(row && !row.fetched && !mail.conversation && row.folder_id !== "sent");
    const trashed = placed ? Boolean(row.is_trashed) : mail.place === "trash" || Boolean(old && row.is_trashed);
    const archived = placed ? Boolean(row.is_archived) : !trashed && (["archive", "spam"].includes(mail.place) || own !== undefined || Boolean(old && row.is_archived));
    const saved = await this.storage.upsertMessage({
      id: row?.id || await this._freeId(accountId, mail.ref, localId), accountId, providerMessageId: mail.ref, fetched: true, conversationId: conversation, threadId: conversation,
      folderId: placed ? row.folder_id : mail.place === "trash" ? row?.folder_id || "inbox" : archived && mail.place === "inbox" ? "archive" : place, date: mail.date, createdAt: row?.created_at,
      messageIdHeader: mail.messageIdHeader, inReplyTo: mail.inReplyTo, references: mail.references, from: mail.from, to: mail.to, cc: mail.cc, bcc: mail.bcc, replyTo: mail.replyTo,
      unsubscribe: mail.unsubscribe, subject: mail.subject, snippet: mail.snippet, bodyText: mail.bodyText, bodyHtml: mail.bodyHtml, sizeBytes: mail.sizeBytes, attachments: withStored(mail.attachments, parse(row?.attachments_json)),
      flags: { unread: Boolean(keeps("unread") ? row.is_unread : mail.unread), starred: Boolean(keeps("starred") ? row.is_starred : mail.starred), draft: mail.place === "drafts" || Boolean(mail.draft), trashed, archived }
    });
    this.storage.messages.delete(saved.id); // read back as the database has it
    if (mail.labels && waits?.place === undefined) await this._label(accountId, saved.id, mail.labels);
    await this._doneMeanwhile(accountId, saved.id, row?.change_json);
    await this._gather(accountId, mail, conversation);
    // A mail in doubt in the Outbox that is in Sent did go out: nobody has to be asked.
    if (mail.place === "sent" && mail.messageIdHeader) {
      const inDoubt = "FROM mail_outbox WHERE account_id = ? AND message_id_header = ? AND status = 'uncertain'", params = [accountId, mail.messageIdHeader];
      await this.db.batch([{ type: "run", sql: `UPDATE mail_given SET went_at = ? WHERE outbox_id IN (SELECT id ${inDoubt})`, params: [Date.now(), ...params] }, { type: "run", sql: `DELETE ${inDoubt}`, params }]);
    }
    return { id: saved.id, isNew: !row };
  }

  /** What the person did between reading a mail's row and writing it, which the writing covered up: done here again. */
  async _doneMeanwhile(accountId, id, seen = null) {
    const now = (await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [id]))?.change_json;
    if (!now || now === seen) return;
    const { unread, starred, place } = parse(now, {}), folder = /^(?:own|label):(.*)$/su.exec(place || "")?.[1];
    if (unread !== undefined || starred !== undefined) await this.storage.batchSetFlags([id], { ...(unread === undefined ? {} : { unread }), ...(starred === undefined ? {} : { starred }) });
    if (place) await this.storage.moveMessages([id], folder === undefined ? place : serverFolderId(accountId, folder));
    this.storage.messages.delete(id);
  }

  /** The labels of a mail, all of them. One we don't know the name of yet comes with the next list of labels. */
  async _label(accountId, id, labels) {
    const folders = labels.map((l) => serverFolderId(accountId, l)).filter((f) => this.storage.folders.has(f));
    await this.db.batch([{ type: "run", sql: "DELETE FROM mail_message_folders WHERE message_id = ?", params: [id] },
      ...folders.map((f) => ({ type: "run", sql: "INSERT OR IGNORE INTO mail_message_folders (message_id, folder_id) VALUES (?, ?)", params: [id, f] }))]);
  }

  /** Mails the server moved without saying where to. */
  async anyMoved(accountId) { return Boolean(await this.db.get("SELECT 1 AS yes FROM mail_messages WHERE account_id = ? AND provider_message_id = 'moved'", [accountId])); }

  async _rowFor(accountId, mail, localId, lost) {
    const columns = "id, provider_message_id AS ref, folder_id, is_unread, is_starred, is_trashed, is_archived, is_draft, draft_revision, attachments_json, created_at, updated_at, fetched, from_email, size_bytes, date";
    const known = await this.db.get(`SELECT ${columns} FROM mail_messages WHERE account_id = ? AND provider_message_id = ?`, [accountId, mail.ref])
      || (localId ? await this.db.get(`SELECT ${columns} FROM mail_messages WHERE id = ? AND account_id = ?`, [localId, accountId]) : null);
    if (known || !mail.messageIdHeader) return known;
    // The same mail in two folders at once is two mails (one sent to oneself): only one that lost its place can be this one. Its
    // Message-ID was chosen by whoever sent it, so sender and size or date must be those of the mail that lost its place, too.
    return (await this.db.all(`SELECT ${columns} FROM mail_messages WHERE account_id = ? AND message_id_header = ? AND is_draft = 0 ORDER BY COALESCE(provider_message_id, '') IN ('', 'moved')`, [accountId, mail.messageIdHeader]))
      .find((r) => (r.ref && r.ref !== MOVED ? lost?.has(r.ref) : !(r.folder_id === "sent" && ["inbox", "spam"].includes(mail.place))) && sameMail(r, mail)) || null;
  }

  /**
   * 0.3.0 calls a mail gmsg_<id> or, in an IMAP inbox, imap_<number>: with the same name it finds our row instead of adding a second
   * one. Another account can have that name already, or be taking it at this moment: then this mail gets a name of its own.
   */
  async _freeId(accountId, ref, localId) {
    const inbox = /^\d+\.(\d+)\/INBOX$/u.exec(ref), wanted = localId || (inbox ? `imap_${inbox[1]}` : null), owner = `${accountId}\n${ref}`;
    if (wanted && !(await this.db.get("SELECT 1 AS yes FROM mail_messages WHERE id = ?", [wanted]))) {
      if ((this.names.get(wanted) ?? owner) === owner) { this.names.set(wanted, owner); return wanted; }
    }
    return `${localId ? "gmsg" : "imap"}_${hash(accountId, ref)}`;
  }

  /** For a server that knows no conversations: a mail belongs to the one it answers, else it starts one. Its subject says nothing. */
  async _conversation(accountId, mail) {
    const ids = [...(mail.references || "").split(" "), mail.inReplyTo].filter(Boolean);
    const here = ids.length ? await this.db.get(`SELECT thread_id FROM mail_messages WHERE account_id = ? AND message_id_header IN (${marks(ids)}) AND is_draft = 0 ORDER BY date LIMIT 1`, [accountId, ...ids]) : null;
    return here?.thread_id || `th_${hash(accountId, ids[0] || mail.messageIdHeader || mail.ref)}`;
  }

  /** Answers that came before the mail they answer, and what was written here in answer to it, join its conversation. */
  async _gather(accountId, mail, conversation) {
    if (!mail.messageIdHeader) return;
    const started = `th_${hash(accountId, mail.messageIdHeader)}`;
    const moved = started === conversation ? [] : await this.db.all("SELECT id FROM mail_messages WHERE account_id = ? AND conversation_id = ?", [accountId, started]);
    if (moved.length) await this.db.run("UPDATE mail_messages SET thread_id = ?, conversation_id = ? WHERE account_id = ? AND conversation_id = ?", [conversation, conversation, accountId, started]);
    const written = await this.db.all("SELECT id FROM mail_messages WHERE account_id = ? AND in_reply_to = ? AND provider_message_id IS NULL AND thread_id <> ?", [accountId, mail.messageIdHeader, conversation]);
    if (written.length) await this.db.run("UPDATE mail_messages SET thread_id = ? WHERE account_id = ? AND in_reply_to = ? AND provider_message_id IS NULL", [conversation, accountId, mail.messageIdHeader]);
    for (const { id } of [...moved, ...written]) this.storage.messages.delete(id);
  }

  /**
   * Read, starred and moved elsewhere. `flags`: [{ ref, unread, starred, inbox, trashed, spam, labels: { [label]: has it } }], each only where the server said so;
   * `place` in place of inbox, trashed and spam, from a server where a mail is in one folder.
   * What still waits to be told to the server is newer and stays, and only that; so does a mail changed here since `since`.
   * Returns the changed ids.
   */
  async applyFlags(accountId, flags, since, tries = 0) {
    if (!flags.length) return [];
    const rows = await this.rows(accountId, flags.map((f) => f.ref)), ops = [], changed = [], told = []; // told: which operation is for which mail
    const waiting = new Map((await this.db.all("SELECT message_id, change_json FROM mail_changes WHERE account_id = ?", [accountId])).map((r) => [r.message_id, parse(r.change_json, {})]));
    const labels = new Set(flags.some((f) => f.labels) ? (await this.db.all("SELECT l.message_id, l.folder_id FROM mail_message_folders l JOIN mail_messages m ON m.id = l.message_id WHERE m.account_id = ?", [accountId])).map((r) => `${r.message_id} ${r.folder_id}`) : []);
    for (const f of flags) {
      const row = rows.get(f.ref);
      const waits = row && waiting.get(row.id);
      if (!row || (!waits && row.updated_at >= since)) continue;
      const next = { unread: f.unread ?? Boolean(row.is_unread), starred: f.starred ?? Boolean(row.is_starred), trashed: Boolean(row.is_trashed), archived: Boolean(row.is_archived), folder: row.folder_id };
      if (f.place) {
        const own = /^own:(.*)$/su.exec(f.place)?.[1];
        next.trashed = f.place === "trash";
        next.archived = !next.trashed && (own !== undefined || f.place === "archive" || f.place === "spam");
        if (!next.trashed) next.folder = own === undefined ? f.place : serverFolderId(accountId, own);
      }
      if (f.trashed !== undefined) { next.trashed = f.trashed; if (f.trashed) next.archived = false; }
      if (f.inbox) Object.assign(next, { folder: "inbox", archived: false, trashed: false });
      else if (f.inbox === false && (!next.folder || next.folder === "inbox")) Object.assign(next, { folder: "archive", archived: !next.trashed });
      if (f.trashed === false && !f.inbox && next.folder === "archive") next.archived = true;
      let labelled = false;
      for (const [label, on] of Object.entries(f.labels || {})) {
        const folder = serverFolderId(accountId, label);
        if (waits?.place !== undefined || !this.storage.folders.has(folder) || labels.has(`${row.id} ${folder}`) === on) continue;
        labelled = true;
        ops.push({ type: "run", sql: on ? "INSERT OR IGNORE INTO mail_message_folders (message_id, folder_id) VALUES (?, ?)" : "DELETE FROM mail_message_folders WHERE message_id = ? AND folder_id = ?", params: [row.id, folder] });
      }
      if (labelled) changed.push(row.id);
      if (f.spam) Object.assign(next, { folder: "spam", archived: true });
      else if (f.spam === false && next.folder === "spam") next.folder = next.archived ? "archive" : "inbox";
      if (waits?.unread !== undefined) next.unread = Boolean(row.is_unread);
      if (waits?.starred !== undefined) next.starred = Boolean(row.is_starred);
      if (waits?.place !== undefined) Object.assign(next, { trashed: Boolean(row.is_trashed), archived: Boolean(row.is_archived), folder: row.folder_id });
      const now = [next.unread, next.starred, next.trashed, next.archived].map(Number);
      const sent = Boolean(f.place && f.place !== "drafts" && f.place !== "trash" && row.is_draft); // a draft that went out from elsewhere
      if (now.join() === [row.is_unread, row.is_starred, row.is_trashed, row.is_archived].map((v) => Number(Boolean(v))).join() && next.folder === row.folder_id && !sent) continue;
      if (!labelled) changed.push(row.id);
      ops.push({ type: "run", sql: "UPDATE mail_messages SET is_unread = ?, is_starred = ?, is_trashed = ?, is_archived = ?, folder_id = ?, is_draft = ?, updated_at = ? WHERE id = ? AND updated_at = ?", params: [...now, next.folder, sent ? 0 : Number(Boolean(row.is_draft)), new Date().toISOString(), row.id, row.updated_at] });
      told.push([ops.length - 1, f]);
    }
    const done = [];
    for (const part of chunks(ops, 200)) done.push(...await this.db.batch(part));
    // Changed by the person in this very moment: looked at again, so that neither side is lost.
    const again = told.filter(([i]) => done[i]?.changes === 0).map(([, f]) => f);
    if (again.length && tries < 3) await this.applyFlags(accountId, again, since, tries + 1);
    for (const id of changed) this.storage.messages.delete(id);
    return changed;
  }

  /**
   * Mails that are no longer on the server where they were. What was in the trash there, or was deleted for good (`forGood`:
   * the server says so), goes here too, and so do spam and drafts, which are deleted elsewhere all the time; anything else stays,
   * out of the inbox, as a mail of this computer.
   */
  async gone(accountId, refs, { forGood = false } = {}) {
    const rows = [...(await this.rows(accountId, refs)).values()];
    if (!rows.length) return [];
    await this.db.batch(rows.flatMap((r) => forGood || r.is_trashed || r.is_draft || r.folder_id === "spam"
      ? [{ type: "run", sql: "DELETE FROM mail_messages WHERE id = ? AND NOT (is_draft = 1 AND draft_revision > 0)", params: [r.id] }, { type: "run", sql: "UPDATE mail_messages SET provider_message_id = NULL WHERE id = ?", params: [r.id] }]
      : [{ type: "run", sql: KEEP_HERE, params: [r.id] }]));
    for (const r of rows) this.storage.messages.delete(r.id);
    return rows.map((r) => r.id);
  }
}

/** Rows of version 0.3.0 and mails sent from here (no size yet) have less to compare. */
function sameMail(row, mail) {
  if (!row.fetched || !row.size_bytes || !mail.sizeBytes) return true;
  const same = String(row.from_email || "").toLowerCase() === String(mail.from?.address || "").toLowerCase();
  return same && (row.size_bytes === mail.sizeBytes || Date.parse(row.date) === Date.parse(mail.date));
}

/** The files as the server lists them, with the content that was already fetched. */
function withStored(attachments, before) {
  const left = before.filter((a) => a?.id);
  return attachments.map((a) => {
    const i = left.findIndex((b) => (b.part === undefined || b.part === a.part) && b.filename === a.filename);
    return i < 0 ? a : { ...a, id: left.splice(i, 1)[0].id };
  });
}
