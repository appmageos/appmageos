import fs from "fs";
import path from "path";
import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MailSqliteDatabase } from "./MailSqliteDatabase.js";
import { MailAttachmentStore } from "./MailAttachmentStore.js";
import { factClauses, indexedWords, parseMailSearch, textClauses } from "./mailSearch.js";
import { unsubscribeWay } from "./listUnsubscribe.js";

/** Our id for a folder or label of the mail server; it says nothing of its name, which can be anything. */
export const serverFolderId = (accountId, path) => `folder_${crypto.createHash("sha256").update(`${accountId}\n${path}`).digest("hex").slice(0, 24)}`;
const OWN = "SELECT id FROM mail_folders WHERE role = 'server'";
/** Mails in a folder of the person's own or in spam: they show there and in no other list. */
const APART = `(COALESCE(m.folder_id, '') = 'spam' OR m.folder_id IN (${OWN}))`;
const OF_INBOX = "m.is_trashed = 0 AND m.is_archived = 0 AND m.is_draft = 0 AND (m.folder_id IS NULL OR m.folder_id = 'inbox' OR (m.folder_id NOT IN ('spam', 'archive') AND m.folder_id NOT LIKE '%sent%' AND m.folder_id NOT IN (SELECT id FROM mail_folders WHERE role <> 'inbox')))";
const IN_INBOX = `${OF_INBOX} AND m.snoozed_until IS NULL`;

/** What each list of the sidebar holds. */
const LISTS = {
  inbox: IN_INBOX, "all-inboxes": IN_INBOX,
  snoozed: `${OF_INBOX} AND m.snoozed_until IS NOT NULL`,
  starred: "m.is_starred = 1 AND m.is_trashed = 0 AND COALESCE(m.folder_id, '') <> 'spam'",
  unread: "m.is_unread = 1 AND m.is_trashed = 0 AND COALESCE(m.folder_id, '') <> 'spam'",
  drafts: "m.is_draft = 1 AND m.is_trashed = 0",
  sent: "(m.folder_id = 'sent' OR m.folder_id LIKE '%sent%') AND m.is_trashed = 0",
  archive: `m.is_archived = 1 AND m.is_trashed = 0 AND COALESCE(m.folder_id, '') <> 'sent' AND NOT ${APART}`,
  spam: "m.folder_id = 'spam' AND m.is_trashed = 0",
  trash: "m.is_trashed = 1",
  all: "m.is_trashed = 0 AND m.folder_id IS NOT 'spam'"
};

/** The mails used last. The database has them all; a whole mailbox would not fit in memory. */
class RecentMessages extends Map {
  set(id, message) {
    this.delete(id);
    if (this.size >= 500) this.delete(this.keys().next().value);
    return super.set(id, message);
  }
}

const IN_PLACE = Object.freeze({ trash: "is_trashed = 1", spam: "folder_id = 'spam' AND is_trashed = 0" });

export class MailStorage extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.sqliteDb = new MailSqliteDatabase(options);
    this.attachments = new MailAttachmentStore({ directory: this.sqliteDb.attachmentsDir }, appServer);
    this.accounts = new Map();
    this.folders = new Map();
    this.messages = new RecentMessages();
  }

  async init() {
    await this.sqliteDb.init();
    await this._removeEmptyDrafts();
    await this.loadAll();
  }

  async close() {
    await this.sqliteDb?.close();
  }

  async _removeEmptyDrafts() {
    try {
      // Nothing in them at all, not even a person, a subject or a file
      await this.sqliteDb.prepare(`
        DELETE FROM mail_messages
        WHERE (body_text IS NULL OR body_text = '')
          AND (body_html IS NULL OR body_html = '')
          AND (snippet IS NULL OR snippet = '')
          AND (from_email IS NULL OR from_email = '')
          AND subject = '' AND to_json = '[]' AND COALESCE(cc_json, '[]') = '[]' AND COALESCE(bcc_json, '[]') = '[]' AND has_attachments = 0
      `).run();
    } catch (err) {
      this.log.warn("Empty drafts were not removed:", err.message);
    }
  }

  async loadAll() {
    this.accounts.clear();
    this.folders.clear();
    this.messages.clear();

    const accRows = await this.sqliteDb.prepare("SELECT * FROM mail_accounts").all() || [];
    for (const r of accRows) {
      this.accounts.set(r.id, {
        id: r.id,
        label: r.label,
        email: r.email,
        providerType: r.provider_type,
        syncEnabled: r.sync_enabled !== 0,
        syncStatus: r.sync_status,
        syncCursor: r.sync_cursor,
        lastSyncAt: r.last_sync_at,
        unreadCount: r.unread_count || 0,
        totalCount: r.total_count || 0,
        config: r.config_json ? JSON.parse(r.config_json) : {},
        createdAt: r.created_at,
        updatedAt: r.updated_at
      });
    }

    const folderRows = await this.sqliteDb.prepare("SELECT * FROM mail_folders").all() || [];
    for (const r of folderRows) {
      this.folders.set(r.id, {
        id: r.id,
        accountId: r.account_id,
        name: r.name,
        path: r.path,
        role: r.role,
        unreadCount: r.unread_count || 0,
        totalCount: r.total_count || 0,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      });
    }
  }

  _rowToMessage(r) {
    return {
      id: r.id,
      accountId: r.account_id,
      folderId: r.folder_id,
      threadId: r.thread_id,
      threadCount: r.thread_count !== undefined ? Number(r.thread_count) : 1,
      hasUnread: r.thread_has_unread !== undefined ? Boolean(r.thread_has_unread) : Boolean(r.is_unread),
      providerMessageId: r.provider_message_id,
      messageIdHeader: r.message_id_header,
      inReplyTo: r.in_reply_to || null,
      references: r.references_header || null,
      ...(r.is_draft ? { revision: r.draft_revision || 0 } : {}),
      from: {
        name: r.from_name || "",
        address: r.from_email || ""
      },
      to: r.to_json ? JSON.parse(r.to_json) : [],
      cc: r.cc_json ? JSON.parse(r.cc_json) : [],
      bcc: r.bcc_json ? JSON.parse(r.bcc_json) : [],
      replyTo: r.reply_to_json ? JSON.parse(r.reply_to_json) : [],
      subject: r.subject || "",
      snippet: r.snippet || "",
      bodyText: r.body_text || "",
      bodyHtml: r.body_html || "",
      date: r.date,
      // The is_* columns are what every query filters on; flags_json can lag behind them (a move or restore
      // updates the columns), so they win. Mail usage.md M3: a restored mail must not still say "trashed".
      flags: { ...(r.flags_json ? JSON.parse(r.flags_json) : {}), unread: Boolean(r.is_unread), starred: Boolean(r.is_starred),
        draft: Boolean(r.is_draft), trashed: Boolean(r.is_trashed), archived: Boolean(r.is_archived) },
      sizeBytes: r.size_bytes || 0,
      hasAttachments: Boolean(r.has_attachments),
      attachments: r.attachments_json ? JSON.parse(r.attachments_json) : [],
      rawBlobId: r.raw_blob_id || null,
      ...(r.unsubscribe_json && r.folder_id !== "spam" ? { unsubscribe: { ...unsubscribeWay(JSON.parse(r.unsubscribe_json)), done: Boolean(r.unsubscribed_at) } } : {}),
      ...(r.snoozed_until ? { snoozedUntil: r.snoozed_until } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  async upsertAccount(account) {
    const now = new Date().toISOString();
    const existing = this.accounts.get(account.id);
    const merged = {
      id: account.id,
      label: account.label || existing?.label || "Mail Account",
      email: account.email || existing?.email || "",
      providerType: account.providerType || existing?.providerType || "custom",
      syncEnabled: account.syncEnabled !== undefined ? account.syncEnabled : (existing?.syncEnabled ?? true),
      syncStatus: account.syncStatus || existing?.syncStatus || "idle",
      syncCursor: account.syncCursor || existing?.syncCursor || null,
      lastSyncAt: account.lastSyncAt || existing?.lastSyncAt || null,
      unreadCount: account.unreadCount !== undefined ? account.unreadCount : (existing?.unreadCount || 0),
      totalCount: account.totalCount !== undefined ? account.totalCount : (existing?.totalCount || 0),
      config: account.config || existing?.config || {},
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    await this.sqliteDb.prepare(`
      INSERT INTO mail_accounts (id, label, email, provider_type, sync_enabled, sync_status, sync_cursor, last_sync_at, unread_count, total_count, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label=excluded.label,
        email=excluded.email,
        provider_type=excluded.provider_type,
        sync_enabled=excluded.sync_enabled,
        sync_status=excluded.sync_status,
        sync_cursor=excluded.sync_cursor,
        last_sync_at=excluded.last_sync_at,
        unread_count=excluded.unread_count,
        total_count=excluded.total_count,
        config_json=excluded.config_json,
        updated_at=excluded.updated_at
    `).run([
      merged.id,
      merged.label,
      merged.email,
      merged.providerType,
      merged.syncEnabled ? 1 : 0,
      merged.syncStatus,
      merged.syncCursor,
      merged.lastSyncAt,
      merged.unreadCount,
      merged.totalCount,
      JSON.stringify(merged.config),
      merged.createdAt,
      merged.updatedAt
    ]);

    this.accounts.set(merged.id, merged);
    return merged;
  }

  /** { undoSeconds, signatures: { accountId: text } } */
  async getSettings() {
    const settings = { undoSeconds: 10, signatures: {}, moreSignatures: {}, blocked: [] };
    for (const { account_id: account, name, value } of await this.sqliteDb.all("SELECT * FROM mail_settings")) {
      if (name === "signature") settings.signatures[account] = value;
      else if (name === "moreSignatures") try { settings.moreSignatures[account] = JSON.parse(value); } catch { settings.moreSignatures[account] = []; }
      else if (name.startsWith("blocked:")) settings.blocked.push(name.slice(8));
      else if (name === "undoSeconds") settings.undoSeconds = Number(value) || 0;
    }
    return settings;
  }

  /** W18: texts kept for later mails, as { id, name, subject, bodyHtml }, by name. One setting each, of no account. */
  async getTemplates() {
    const rows = await this.sqliteDb.all("SELECT name, value FROM mail_settings WHERE account_id = '' AND name LIKE 'template:%'");
    return rows.map((r) => { try { return { ...JSON.parse(r.value), id: r.name.slice(9) }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  }

  async deleteTemplate(id) { return this.removeSetting("", `template:${id}`); }

  async removeSetting(accountId, name) { return Boolean((await this.sqliteDb.run("DELETE FROM mail_settings WHERE account_id = ? AND name = ?", [accountId, name]))?.changes); }

  async setSetting(accountId, name, value) {
    await this.sqliteDb.run("INSERT INTO mail_settings (account_id, name, value) VALUES (?, ?, ?) ON CONFLICT (account_id, name) DO UPDATE SET value = excluded.value", [accountId, name, String(value)]);
  }

  async removeAccount(accountId) {
    await this.sqliteDb.run("DELETE FROM mail_settings WHERE account_id = ?", [accountId]);
    await this.sqliteDb.prepare("DELETE FROM mail_accounts WHERE id = ?").run([accountId]);
    this.accounts.delete(accountId);
    for (const [fId, f] of this.folders.entries()) {
      if (f.accountId === accountId) this.folders.delete(fId);
    }
    for (const [mId, m] of this.messages.entries()) {
      if (m.accountId === accountId) this.messages.delete(mId);
    }
  }

  /** What Trash or Spam holds, by account: [{ accountId, total, onlyHere }]. `onlyHere`: no mail server has these. */
  async heldIn(place) {
    return this.sqliteDb.all(`SELECT account_id AS accountId, COUNT(*) AS total, SUM(provider_message_id IS NULL) AS onlyHere FROM mail_messages WHERE ${IN_PLACE[place]} GROUP BY account_id`);
  }

  /** Deletes for good what Trash or Spam holds of accounts for which `isRemoved` is true. */
  async emptyGone(place, isRemoved) {
    const there = IN_PLACE[place];
    const gone = (await this.sqliteDb.all(`SELECT id, account_id FROM mail_messages WHERE ${there}`)).filter((m) => isRemoved(m.account_id));
    for (const { id } of gone) this.messages.delete(id);
    if (gone.length) await this.sqliteDb.batch(gone.map(({ id }) => ({ type: "run", sql: `DELETE FROM mail_messages WHERE id = ? AND ${there}`, params: [id] })));
    return gone.length;
  }

  async upsertFolder(folder) {
    const now = new Date().toISOString();
    const existing = this.folders.get(folder.id);
    const merged = {
      id: folder.id,
      accountId: folder.accountId,
      name: folder.name || existing?.name || "Folder",
      path: folder.path || existing?.path || folder.name || "",
      role: folder.role || existing?.role || "custom",
      unreadCount: folder.unreadCount !== undefined ? folder.unreadCount : (existing?.unreadCount || 0),
      totalCount: folder.totalCount !== undefined ? folder.totalCount : (existing?.totalCount || 0),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    await this.sqliteDb.prepare(`
      INSERT INTO mail_folders (id, account_id, name, path, role, unread_count, total_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        path=excluded.path,
        role=excluded.role,
        unread_count=excluded.unread_count,
        total_count=excluded.total_count,
        updated_at=excluded.updated_at
    `).run([
      merged.id,
      merged.accountId,
      merged.name,
      merged.path,
      merged.role,
      merged.unreadCount,
      merged.totalCount,
      merged.createdAt,
      merged.updatedAt
    ]);

    this.folders.set(merged.id, merged);
    return merged;
  }

  async resolveThreadId(msg) {
    // 1. Match by In-Reply-To or References Message-ID header
    const inReplyTo = msg.inReplyTo || msg.in_reply_to;
    if (inReplyTo) {
      const match = await this.sqliteDb.prepare("SELECT thread_id FROM mail_messages WHERE message_id_header = ? OR id = ? LIMIT 1").get([inReplyTo, inReplyTo]);
      if (match?.thread_id) {
        if (msg.threadId && msg.threadId !== match.thread_id) {
          await this.sqliteDb.prepare("UPDATE mail_messages SET thread_id = ? WHERE thread_id = ?").run([msg.threadId, match.thread_id]);
          return msg.threadId;
        }
        return match.thread_id;
      }
    }

    if (Array.isArray(msg.references) && msg.references.length > 0) {
      for (const ref of msg.references) {
        const match = await this.sqliteDb.prepare("SELECT thread_id FROM mail_messages WHERE message_id_header = ? OR id = ? LIMIT 1").get([ref, ref]);
        if (match?.thread_id) {
          if (msg.threadId && msg.threadId !== match.thread_id) {
            await this.sqliteDb.prepare("UPDATE mail_messages SET thread_id = ? WHERE thread_id = ?").run([msg.threadId, match.thread_id]);
            return msg.threadId;
          }
          return match.thread_id;
        }
      }
    } else if (typeof msg.references === "string" && msg.references.trim()) {
      const refs = msg.references.split(/\s+/).filter(Boolean);
      for (const ref of refs) {
        const match = await this.sqliteDb.prepare("SELECT thread_id FROM mail_messages WHERE message_id_header = ? OR id = ? LIMIT 1").get([ref, ref]);
        if (match?.thread_id) {
          if (msg.threadId && msg.threadId !== match.thread_id) {
            await this.sqliteDb.prepare("UPDATE mail_messages SET thread_id = ? WHERE thread_id = ?").run([msg.threadId, match.thread_id]);
            return msg.threadId;
          }
          return match.thread_id;
        }
      }
    }

    if (msg.threadId) return msg.threadId;

    // 2. A conversation of its own. The same subject says nothing: every shop's "Invoice" would be one conversation.
    const baseId = msg.id || msg.providerMessageId || msg.messageIdHeader || crypto.randomUUID();
    return `th_${crypto.createHash("sha256").update(`${msg.accountId || ""}_${baseId}`).digest("hex").slice(0, 16)}`;
  }

  async upsertMessage(msg) {
    if (msg.accountId && !this.accounts.has(msg.accountId)) {
      await this.upsertAccount({
        id: msg.accountId,
        label: msg.accountId,
        email: msg.from?.address || `${msg.accountId}@appmage.local`,
        providerType: "custom"
      });
    }

    const now = new Date().toISOString();
    const flags = msg.flags || {};
    const isUnread = flags.unread !== undefined ? (flags.unread ? 1 : 0) : 1;
    const isStarred = flags.starred ? 1 : 0;
    const isDraft = flags.draft ? 1 : 0;
    const isTrashed = flags.trashed ? 1 : 0;
    const isArchived = flags.archived ? 1 : 0;

    const fromName = msg.from?.name || "";
    const fromEmail = msg.from?.address || msg.from?.email || "";

    const id = msg.id || `msg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const threadId = msg.threadId || await this.resolveThreadId(msg);
    const date = msg.date || now;

    await this.sqliteDb.prepare(`
      INSERT INTO mail_messages (
        id, account_id, folder_id, thread_id, provider_message_id, message_id_header,
        from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
        subject, snippet, body_text, body_html, date, flags_json,
        is_unread, is_starred, is_draft, is_trashed, is_archived,
        size_bytes, has_attachments, attachments_json, raw_blob_id,
        created_at, updated_at, in_reply_to, references_header, draft_revision, sent_draft_id, fetched, conversation_id, unsubscribe_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        account_id=excluded.account_id,
        fetched=MAX(excluded.fetched, fetched),
        conversation_id=COALESCE(excluded.conversation_id, conversation_id),
        message_id_header=COALESCE(excluded.message_id_header, message_id_header),
        in_reply_to=COALESCE(excluded.in_reply_to, in_reply_to),
        references_header=COALESCE(excluded.references_header, references_header),
        draft_revision=excluded.draft_revision,
        unsubscribe_json=COALESCE(excluded.unsubscribe_json, unsubscribe_json),
        sent_draft_id=COALESCE(excluded.sent_draft_id, sent_draft_id),
        folder_id=excluded.folder_id,
        thread_id=excluded.thread_id,
        provider_message_id=excluded.provider_message_id,
        from_name=excluded.from_name,
        from_email=excluded.from_email,
        to_json=excluded.to_json,
        cc_json=excluded.cc_json,
        bcc_json=excluded.bcc_json,
        reply_to_json=excluded.reply_to_json,
        subject=excluded.subject,
        snippet=excluded.snippet,
        body_text=excluded.body_text,
        body_html=excluded.body_html,
        date=excluded.date,
        flags_json=excluded.flags_json,
        is_unread=excluded.is_unread,
        is_starred=excluded.is_starred,
        is_draft=excluded.is_draft,
        is_trashed=excluded.is_trashed,
        is_archived=excluded.is_archived,
        has_attachments=excluded.has_attachments,
        attachments_json=excluded.attachments_json,
        updated_at=excluded.updated_at
    `).run([
      id,
      msg.accountId,
      msg.folderId || null,
      threadId,
      msg.providerMessageId || null,
      msg.messageIdHeader || null,
      fromName,
      fromEmail,
      JSON.stringify(msg.to || []),
      JSON.stringify(msg.cc || []),
      JSON.stringify(msg.bcc || []),
      JSON.stringify(msg.replyTo || []),
      msg.subject || "",
      msg.snippet || "",
      msg.bodyText || "",
      msg.bodyHtml || "",
      date,
      JSON.stringify(flags),
      isUnread,
      isStarred,
      isDraft,
      isTrashed,
      isArchived,
      msg.sizeBytes || 0,
      (msg.attachments && msg.attachments.length > 0) ? 1 : 0,
      JSON.stringify(msg.attachments || []),
      msg.rawBlobId || null,
      msg.createdAt || now,
      now,
      msg.inReplyTo || null,
      (Array.isArray(msg.references) ? msg.references.join(" ") : msg.references) || null,
      msg.revision || 0,
      msg.sentDraftId || null,
      msg.fetched ? 1 : 0,
      msg.conversationId || null,
      msg.fetched && msg.unsubscribe ? JSON.stringify(msg.unsubscribe) : null
    ]);

    const enriched = {
      ...msg,
      id,
      threadId,
      from: { name: fromName, address: fromEmail },
      flags: { ...flags, unread: Boolean(isUnread), starred: Boolean(isStarred), draft: Boolean(isDraft), trashed: Boolean(isTrashed), archived: Boolean(isArchived) },
      createdAt: msg.createdAt || now,
      updatedAt: now
    };

    this.messages.set(id, enriched);
    return enriched;
  }

  /**
   * Saves a draft and returns it with its new revision. A save names the revision it was made from; when the stored
   * draft has moved on since (another window, the Assistant), both texts are kept: this one becomes a draft of its own.
   */
  async saveDraft(draft) {
    const run = (this._draftSaves || Promise.resolve()).then(() => this._saveDraft(draft));
    this._draftSaves = run.catch(() => {});
    return run;
  }

  async _saveDraft({ id = null, revision = null, threadId = null, ...draft }) {
    const stored = id ? await this.sqliteDb.get("SELECT is_draft, draft_revision, thread_id, provider_message_id, created_at FROM mail_messages WHERE id = ?", [id]) : null;
    if (stored && !stored.is_draft) throw Object.assign(new Error("That message is not a draft"), { code: "NOT_A_DRAFT" });
    const conflict = Boolean(stored && revision != null && revision !== (stored.draft_revision || 0));
    const own = !stored || conflict ? null : stored;
    // That draft was sent from another window meanwhile: what is written here now is a new mail.
    const gone = Boolean(id && !stored && (await this.sqliteDb.get("SELECT id FROM mail_outbox WHERE draft_id = ? UNION SELECT id FROM mail_messages WHERE sent_draft_id = ?", [id, id])));
    const draftId = id && !conflict && !gone ? id : `draft_${crypto.randomUUID()}`;
    const attachments = await this.attachments.keep(draft.attachments);
    const saved = await this.sqliteDb.durably(() => this.upsertMessage({
      ...draft, id: draftId, attachments, folderId: "drafts",
      // A new mail has its own conversation until it is sent: two drafts with one subject stay two drafts.
      threadId: threadId || own?.thread_id || `th_${draftId}`,
      providerMessageId: own?.provider_message_id || null,
      revision: (own?.draft_revision || 0) + 1,
      createdAt: own?.created_at,
      date: new Date().toISOString(),
      flags: { unread: false, starred: false, draft: true, trashed: false, archived: false }
    }));
    return { draft: saved, created: !own, conflict: conflict || gone };
  }

  /** A mail is somewhere else on the server now; null when only the next check can tell where. */
  async movedTo(messageId, ref, { durably = false } = {}) {
    const write = async () => {
      // A search can have read the mail under its new name before this was known: one mail on the server is one mail here.
      const same = ref && ref !== "moved" ? await this.sqliteDb.all("SELECT id FROM mail_messages WHERE provider_message_id = ? AND id <> ? AND account_id = (SELECT account_id FROM mail_messages WHERE id = ?)", [ref, messageId, messageId]) : [];
      await this.sqliteDb.batch([...same.flatMap(({ id }) => [
        { type: "run", sql: "UPDATE OR IGNORE mail_changes SET message_id = ? WHERE message_id = ?", params: [messageId, id] },
        { type: "run", sql: "DELETE FROM mail_changes WHERE message_id = ?", params: [id] },
        { type: "run", sql: "DELETE FROM mail_messages WHERE id = ?", params: [id] }]),
      { type: "run", sql: "UPDATE mail_messages SET provider_message_id = ? WHERE id = ?", params: [ref ?? null, messageId] }]);
      for (const { id } of same) this.messages.delete(id);
    };
    await (durably ? this.sqliteDb.durably(write) : write());
    const msg = this.messages.get(messageId);
    if (msg) msg.providerMessageId = ref ?? null;
  }

  /** Notes that a file of a mail is kept here now. Everything else about the mail stays as it is in the database. */
  async attachmentStored(messageId, index, { id, sizeBytes }) {
    const list = JSON.parse((await this.sqliteDb.get("SELECT attachments_json AS json FROM mail_messages WHERE id = ?", [messageId]))?.json || "[]");
    if (!list[index]) return;
    list[index] = { ...list[index], id, sizeBytes };
    await this.sqliteDb.run("UPDATE mail_messages SET attachments_json = ? WHERE id = ?", [JSON.stringify(list), messageId]);
    this.messages.delete(messageId);
  }

  async syncState(accountId) {
    try { return JSON.parse((await this.sqliteDb.get("SELECT state_json AS json FROM mail_sync WHERE account_id = ?", [accountId]))?.json || "null"); } catch { return null; }
  }

  async keepSyncState(accountId, state) {
    await this.sqliteDb.run("INSERT INTO mail_sync (account_id, state_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at", [accountId, JSON.stringify(state), new Date().toISOString()]);
  }

  /** The stored files some message still names. */
  async usedAttachmentIds() {
    const ids = (json, pick) => { try { return (pick(JSON.parse(json)) || []).map((a) => a.id).filter(Boolean); } catch { return []; } };
    const kept = await this.sqliteDb.all("SELECT attachments_json AS json FROM mail_messages WHERE has_attachments = 1");
    const waiting = await this.sqliteDb.all("SELECT draft_json AS json FROM mail_outbox");
    return new Set([...kept.flatMap((r) => ids(r.json, (list) => list)), ...waiting.flatMap((r) => ids(r.json, (draft) => draft.attachments))]);
  }

  // Builds the UPDATE op + resolved next-state for one message without
  // executing it -- shared by setFlags (single) and batchSetFlags (batched)
  // so both go through the exact same merge logic.
  async _buildSetFlagsOp(messageId, flagsUpdate = {}) {
    let existing = this.messages.get(messageId);
    if (!existing) {
      const row = await this.sqliteDb.prepare("SELECT * FROM mail_messages WHERE id = ?").get([messageId]);
      if (!row) return null;
      existing = this._rowToMessage(row);
    }

    const mergedFlags = { ...(existing.flags || {}), ...flagsUpdate };
    const isUnread = mergedFlags.unread !== undefined ? (mergedFlags.unread ? 1 : 0) : (existing.flags?.unread ? 1 : 0);
    const isStarred = mergedFlags.starred !== undefined ? (mergedFlags.starred ? 1 : 0) : (existing.flags?.starred ? 1 : 0);
    const isDraft = mergedFlags.draft !== undefined ? (mergedFlags.draft ? 1 : 0) : (existing.flags?.draft ? 1 : 0);
    const isTrashed = mergedFlags.trashed !== undefined ? (mergedFlags.trashed ? 1 : 0) : (existing.flags?.trashed ? 1 : 0);
    const isArchived = mergedFlags.archived !== undefined ? (mergedFlags.archived ? 1 : 0) : (existing.flags?.archived ? 1 : 0);
    const now = new Date().toISOString();

    return {
      op: {
        type: "run",
        sql: `UPDATE mail_messages SET
          flags_json = ?, is_unread = ?, is_starred = ?, is_draft = ?, is_trashed = ?, is_archived = ?, updated_at = ?
          WHERE id = ?`,
        params: [JSON.stringify(mergedFlags), isUnread, isStarred, isDraft, isTrashed, isArchived, now, messageId]
      },
      apply: () => {
        existing.flags = mergedFlags;
        existing.updatedAt = now;
        this.messages.set(messageId, existing);
        return existing;
      }
    };
  }

  async setFlags(messageId, flagsUpdate = {}) {
    const built = await this._buildSetFlagsOp(messageId, flagsUpdate);
    if (!built) return null;
    await this.sqliteDb.batch([built.op]);
    return built.apply();
  }

  async batchSetFlags(messageIds = [], flags = {}) {
    const built = [];
    for (const id of messageIds) {
      const b = await this._buildSetFlagsOp(id, flags);
      if (b) built.push(b);
    }
    if (built.length === 0) return [];
    await this.sqliteDb.batch(built.map(b => b.op));
    return built.map(b => b.apply());
  }

  async deleteMessage(messageId, permanent = false) {
    if (permanent) {
      await this.sqliteDb.prepare("DELETE FROM mail_messages WHERE id = ?").run([messageId]);
      this.messages.delete(messageId);
      return { id: messageId, deleted: true, permanent: true };
    }
    return this.setFlags(messageId, { trashed: true });
  }

  async batchDeleteMessages(messageIds = [], permanent = false) {
    if (permanent) {
      if (messageIds.length === 0) return [];
      await this.sqliteDb.batch(messageIds.map(id => ({ type: "run", sql: "DELETE FROM mail_messages WHERE id = ?", params: [id] })));
      const results = messageIds.map(id => { this.messages.delete(id); return { id, deleted: true, permanent: true }; });
      return results;
    }
    return this.batchSetFlags(messageIds, { trashed: true });
  }

  async listMessages(options = {}) {
    const {
      accountId,
      folderId,
      virtualFolder,
      search,
      from,
      to,
      subject,
      hasAttachment,
      afterDate,
      beforeDate,
      isUnread,
      isStarred,
      alsoIds,
      onlyIds = null,
      groupByThread = false,
      limit = 100,
      offset = 0,
      sort = "date_desc"
    } = options;

    const whereClauses = [];
    const params = [];

    const query = parseMailSearch(search);
    const parsedFrom = query.from || from, parsedTo = query.to || to, parsedSubject = query.subject || subject;
    const elsewhere = Boolean(query.place || query.label); // in: and label: say where to look, whatever list is open

    if (query.words.length) {
      whereClauses.push("m.id IN (SELECT id FROM mail_messages_fts WHERE mail_messages_fts MATCH ?)");
      params.push(indexedWords(query.words));
    }
    for (const word of query.without) {
      whereClauses.push("m.id NOT IN (SELECT id FROM mail_messages_fts WHERE mail_messages_fts MATCH ?)");
      params.push(indexedWords([word]));
    }

    const add = ([sql, values]) => { whereClauses.push(sql); params.push(...values); };
    textClauses({ ...query, from: parsedFrom, to: parsedTo, subject: parsedSubject, after: query.after || afterDate, before: query.before || beforeDate }).forEach(add);

    // What the mail server found for this search counts as found, also where its reading of the words differs from ours.
    if (alsoIds?.length && whereClauses.length) {
      const matches = whereClauses.splice(0).join(" AND ");
      whereClauses.push(`((${matches}) OR m.id IN (${alsoIds.map(() => "?").join(",")}))`);
      params.push(...alsoIds);
    }

    factClauses({ ...query, files: query.files || hasAttachment, unread: query.unread ?? isUnread, starred: query.starred ?? isStarred }).forEach(add);
    if (elsewhere) this._whereClauses(query).forEach(add);
    if (onlyIds) add(["m.id IN (SELECT value FROM json_each(?))", [JSON.stringify(onlyIds)]]);
    for (const more of query.also) for (const clause of [...textClauses(more), ...factClauses(more), ...this._whereClauses(more)]) add(clause);
    for (const no of query.not) {
      const parts = [...textClauses(no), ...factClauses(no), ...this._whereClauses(no)];
      add([`NOT COALESCE((${parts.map(([sql]) => sql).join(" AND ")}), 0)`, parts.flatMap(([, values]) => values)]);
    }

    if (accountId && accountId !== "all") {
      whereClauses.push("m.account_id = ?");
      params.push(accountId);
    }

    if (folderId && folderId !== "all" && !elsewhere) {
      if (this.folders.has(folderId)) {
        whereClauses.push("(m.folder_id = ? OR m.id IN (SELECT message_id FROM mail_message_folders WHERE folder_id = ?)) AND m.is_trashed = 0 AND m.folder_id IS NOT 'spam'");
        params.push(folderId, folderId);
      } else {
        whereClauses.push("m.folder_id = ?");
        params.push(folderId);
      }
    }

    if (virtualFolder && !elsewhere) {
      if (LISTS[virtualFolder]) whereClauses.push(LISTS[virtualFolder]);
    } else if (!folderId && !query.text && !parsedFrom && !parsedSubject) {
      whereClauses.push(IN_INBOX);
    } else if (!folderId && !query.place) {
      whereClauses.push("m.folder_id IS NOT 'spam'"); // a search finds spam only in Spam
    }

    const whereSql = whereClauses.length > 0 ? " WHERE " + whereClauses.join(" AND ") : "";
    // A snoozed mail that came back stands in the inbox where a mail of that moment would.
    const cameBack = ["inbox", "all-inboxes"].includes(virtualFolder) && Boolean(await this.sqliteDb.get("SELECT 1 AS yes FROM mail_messages WHERE back_at IS NOT NULL LIMIT 1"));
    const when = cameBack ? "MAX(m.date, COALESCE(m.back_at, ''))" : "m.date";
    if (groupByThread) {
      const cteSql = `
        WITH Filtered AS (
          SELECT m.*,
                 COUNT(*) OVER (PARTITION BY m.thread_id) as thread_count,
                 MAX(m.is_unread) OVER (PARTITION BY m.thread_id) as thread_has_unread,
                 ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY m.date DESC, m.id DESC) as rn,
                 MAX(${when}) OVER (PARTITION BY m.thread_id) as stands_at
          FROM mail_messages m
          ${whereSql}
        )
        SELECT * FROM Filtered WHERE rn = 1
        ORDER BY stands_at DESC LIMIT ? OFFSET ?
      `;
      params.push(limit, offset);
      const rows = await this.sqliteDb.prepare(cteSql).all(params) || [];
      return rows.map(r => this._rowToMessage(r));
    } else {
      let sql = "SELECT m.* FROM mail_messages m";
      if (whereClauses.length > 0) {
        sql += " WHERE " + whereClauses.join(" AND ");
      }
      sql += ` ORDER BY ${when} DESC LIMIT ? OFFSET ?`;
      params.push(limit, offset);
      const rows = await this.sqliteDb.prepare(sql).all(params) || [];
      return rows.map(r => this._rowToMessage(r));
    }
  }

  /** The inbox's mails of these are out of it until `until`, or in it again with null. Returns their ids. */
  async snooze(ids, until) {
    const done = [];
    for (const id of ids) {
      const res = await this.sqliteDb.run(`UPDATE mail_messages SET snoozed_until = ?, back_at = ? WHERE id IN (SELECT m.id FROM mail_messages m WHERE m.id = ? AND ${until ? OF_INBOX : "m.snoozed_until IS NOT NULL"})`, [until, until ? null : new Date().toISOString(), id]);
      if (res?.changes) { done.push(id); this.messages.delete(id); }
    }
    return done;
  }

  /** Takes back the mails whose time has come. Returns { back: the ids that are in the inbox again, next: the next time, or null }. */
  async wake(now) {
    const due = await this.sqliteDb.all(`SELECT m.id, (${OF_INBOX}) AS inbox FROM mail_messages m WHERE m.snoozed_until <= ? ORDER BY m.snoozed_until`, [now]);
    const back = []; // by this call: another one may be looking at the same time
    for (const row of due) {
      const res = await this.sqliteDb.run("UPDATE mail_messages SET snoozed_until = NULL, back_at = ? WHERE id = ? AND snoozed_until <= ?", [now, row.id, now]);
      if (res?.changes) { back.push(row); this.messages.delete(row.id); }
    }
    return { back: back.filter((r) => r.inbox).map((r) => r.id), next: (await this.sqliteDb.get("SELECT MIN(snoozed_until) AS at FROM mail_messages WHERE snoozed_until IS NOT NULL"))?.at || null };
  }

  /** The folders and labels with this name, in all accounts; a hyphen or underscore stands for a space, as Gmail writes them. */
  foldersNamed(name) {
    const plain = (text) => String(text).toLowerCase().replace(/[-_\s]+/gu, " ").trim(), wanted = plain(name);
    return [...this.folders.values()].filter((f) => ["server", "label", "custom"].includes(f.role) && (plain(f.name) === wanted || plain(f.path) === wanted));
  }

  /** in: and label: of a search, as [sql, params]. A name that no folder has finds nothing. */
  _whereClauses({ place, label }) {
    const out = place && LISTS[place] ? [[`(${LISTS[place]})`, []]] : [];
    if (label) {
      const ids = this.foldersNamed(label).map((f) => f.id), marks = ids.map(() => "?").join(",");
      out.push(ids.length ? [`((m.folder_id IN (${marks}) OR m.id IN (SELECT message_id FROM mail_message_folders WHERE folder_id IN (${marks}))) AND m.is_trashed = 0 AND m.folder_id IS NOT 'spam')`, [...ids, ...ids]] : ["0", []]);
    }
    return out;
  }

  async getThread(threadIdOrMsgId) {
    if (!threadIdOrMsgId) return [];
    let rows = await this.sqliteDb.prepare(`
      SELECT * FROM mail_messages
      WHERE thread_id = ?
        AND is_trashed = 0
        AND (is_draft = 0 OR (body_text IS NOT NULL AND body_text != '') OR (body_html IS NOT NULL AND body_html != ''))
      ORDER BY date ASC
    `).all([threadIdOrMsgId]) || [];
    if (rows.length === 0) {
      const single = await this.sqliteDb.prepare("SELECT thread_id FROM mail_messages WHERE id = ? LIMIT 1").get([threadIdOrMsgId]);
      if (single?.thread_id) {
        rows = await this.sqliteDb.prepare(`
          SELECT * FROM mail_messages
          WHERE thread_id = ?
            AND is_trashed = 0
            AND (is_draft = 0 OR (body_text IS NOT NULL AND body_text != '') OR (body_html IS NOT NULL AND body_html != ''))
          ORDER BY date ASC
        `).all([single.thread_id]) || [];
      }
    }
    return this._once(rows).map(r => this._rowToMessage(r));
  }

  /** A conversation without its spam, and with a mail once that a rule on the server copied into a folder as well. */
  _once(rows) {
    if (rows.some((r) => r.folder_id !== "spam")) rows = rows.filter((r) => r.folder_id !== "spam");
    const apart = (r) => this.folders.get(r.folder_id)?.role === "server";
    return rows.filter((r) => !(r.message_id_header && apart(r) && rows.some((o) => o !== r && o.message_id_header === r.message_id_header && (!apart(o) || o.id < r.id))));
  }

  async deleteThread(threadId, permanent = false) {
    if (!threadId) return { count: 0 };
    const messages = await this.getThread(threadId);
    const messageIds = messages.map(m => m.id);
    if (messageIds.length === 0) return { count: 0 };

    if (permanent) {
      await this.sqliteDb.prepare("DELETE FROM mail_messages WHERE thread_id = ?").run([threadId]);
      for (const id of messageIds) this.messages.delete(id);
      return { count: messageIds.length, permanent: true };
    }

    const now = new Date().toISOString();
    await this.sqliteDb.prepare("UPDATE mail_messages SET is_trashed = 1, folder_id = 'trash', updated_at = ? WHERE thread_id = ?").run([now, threadId]);
    for (const id of messageIds) {
      const m = this.messages.get(id);
      if (m) {
        m.flags = { ...(m.flags || {}), trashed: true };
        m.folderId = "trash";
        m.updatedAt = now;
      }
    }
    return { count: messageIds.length, trashed: true };
  }

  /**
   * The ids of every message in the conversations of these messages (Mail usage.md M1: a list row is a
   * conversation). Trashed messages are included only when asked (restoring from Trash). Mails in spam or in a folder of the
   * person's own are not touched by what was done elsewhere, nor the others by what was done there.
   */
  async expandToThreads(messageIds = [], { includeTrashed = false } = {}) {
    const ids = [...new Set((messageIds || []).filter(Boolean))];
    if (ids.length === 0) return [];
    const marks = ids.map(() => "?").join(",");
    const rows = await this.sqliteDb.prepare(`
      SELECT id, thread_id, folder_id FROM mail_messages
      WHERE (id IN (${marks}) OR thread_id IN (SELECT thread_id FROM mail_messages WHERE id IN (${marks}) AND thread_id IS NOT NULL))
        ${includeTrashed ? "" : "AND (is_trashed = 0 OR id IN (" + marks + "))"}
      ORDER BY date ASC
    `).all(includeTrashed ? [...ids, ...ids] : [...ids, ...ids, ...ids]) || [];
    const place = (r) => (r.folder_id === "spam" || this.folders.get(r.folder_id)?.role === "server" ? r.folder_id : "");
    const named = new Set(rows.filter((r) => ids.includes(r.id)).map((r) => `${r.thread_id}\n${place(r)}`));
    const out = rows.filter((r) => ids.includes(r.id) || named.has(`${r.thread_id}\n${place(r)}`)).map((r) => r.id);
    for (const id of ids) if (!out.includes(id)) out.push(id);
    return out;
  }

  async moveMessages(messageIds = [], targetFolderId = "inbox") {
    if (messageIds.length === 0) return [];
    const now = new Date().toISOString();
    const isTrash = targetFolderId === "trash" ? 1 : 0;
    const label = this.folders.get(targetFolderId)?.role === "label" ? targetFolderId : null;
    if (label) targetFolderId = "archive"; // a label is no place: the mail leaves the inbox and has the label
    // Out of the inbox also for version 0.3.0, which knows neither spam nor folders of the server.
    const isArchive = ["archive", "spam"].includes(targetFolderId) || this.folders.get(targetFolderId)?.role === "server" ? 1 : 0;
    // Trash is a state, not a folder: a trashed sent mail stays in Sent's folder, so restoring it does not
    // move it into the inbox. Every other move sets the folder.
    await this.sqliteDb.batch(messageIds.map(id => isTrash ? {
      type: "run",
      sql: `UPDATE mail_messages SET is_trashed = 1, is_archived = 0, updated_at = ? WHERE id = ?`,
      params: [now, id]
    } : {
      type: "run",
      sql: `UPDATE mail_messages SET folder_id = ?, is_trashed = 0, is_archived = ?, updated_at = ? WHERE id = ?`,
      params: [targetFolderId, isArchive, now, id]
    }));
    if (label) await this.sqliteDb.batch(messageIds.map((id) => ({ type: "run", sql: "INSERT OR IGNORE INTO mail_message_folders (message_id, folder_id) VALUES (?, ?)", params: [id, label] })));

    const updated = [];
    for (const id of messageIds) {
      const msg = this.messages.get(id);
      if (msg) {
        if (!isTrash) msg.folderId = targetFolderId;
        msg.flags = msg.flags || {};
        msg.flags.trashed = targetFolderId === "trash";
        msg.flags.archived = Boolean(isArchive);
        msg.updatedAt = now;
        updated.push(msg);
      }
    }
    return updated;
  }

  async deleteFolder(folderId) {
    await this.sqliteDb.batch([
      // Mails of a folder that was on the server are out of the inbox already and stay so; a folder of this computer gives them back.
      { type: "run", sql: "UPDATE mail_messages SET folder_id = CASE WHEN is_archived = 1 THEN 'archive' ELSE 'inbox' END WHERE folder_id = ?", params: [folderId] },
      { type: "run", sql: "DELETE FROM mail_folders WHERE id = ?", params: [folderId] }
    ]);
    this.messages.clear();
    this.folders.delete(folderId);
    return { success: true, folderId };
  }

  /** The folders of an account on the mail server: a new name is taken over, one that is no longer there goes. Returns true when something changed. */
  async keepServerFolders(accountId, folders) {
    let changed = false;
    const ids = new Set(folders.map((f) => serverFolderId(accountId, f.path)));
    for (const f of folders) {
      const id = serverFolderId(accountId, f.path), here = this.folders.get(id);
      if (here?.name === f.name) continue;
      await this.upsertFolder({ id, accountId, name: f.name, path: f.path, role: f.role });
      changed = true;
    }
    for (const f of [...this.folders.values()]) {
      if (f.accountId !== accountId || !["server", "label"].includes(f.role) || ids.has(f.id)) continue;
      await this.deleteFolder(f.id);
      changed = true;
    }
    return changed;
  }

  /** Unread mails in an account's inbox. */
  async unreadInInbox(accountId) {
    return Number((await this.sqliteDb.get(`SELECT COUNT(*) AS n FROM mail_messages m WHERE m.account_id = ? AND m.is_unread = 1 AND ${IN_INBOX}`, [accountId]))?.n) || 0;
  }

  /** Unread mails of a folder of the person's own. */
  async unreadInFolder(folderId) {
    return Number((await this.sqliteDb.get("SELECT COUNT(*) AS n FROM mail_messages m WHERE (m.folder_id = ? OR m.id IN (SELECT message_id FROM mail_message_folders WHERE folder_id = ?)) AND m.is_unread = 1 AND m.is_trashed = 0 AND m.folder_id IS NOT 'spam'", [folderId, folderId]))?.n) || 0;
  }

  async getMetrics() {
    const unreadRow = await this.sqliteDb.prepare(`SELECT COUNT(*) as c FROM mail_messages m WHERE m.is_unread = 1 AND ${IN_INBOX}`).get() || { c: 0 };
    const starredRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_starred = 1 AND is_trashed = 0 AND folder_id IS NOT 'spam'").get() || { c: 0 };
    const draftRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_draft = 1 AND is_trashed = 0").get() || { c: 0 };
    const totalRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_trashed = 0").get() || { c: 0 };

    return {
      allInboxesUnread: unreadRow.c,
      allStarred: starredRow.c,
      allDrafts: draftRow.c,
      allSnoozed: (await this.sqliteDb.get(`SELECT COUNT(*) AS c FROM mail_messages m WHERE ${LISTS.snoozed}`))?.c || 0,
      totalMessages: totalRow.c
    };
  }
}
