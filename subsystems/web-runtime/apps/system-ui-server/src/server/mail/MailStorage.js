import fs from "fs";
import path from "path";
import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MailSqliteDatabase } from "./MailSqliteDatabase.js";

export class MailStorage extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.sqliteDb = new MailSqliteDatabase(options);
    this.accounts = new Map();
    this.folders = new Map();
    this.messages = new Map();
  }

  async init() {
    await this.sqliteDb.init();
    await this._healBrokenThreads();
    await this.loadAll();
  }

  async close() {
    await this.sqliteDb?.close();
  }

  async _healBrokenThreads() {
    try {
      // 1. Delete phantom empty drafts with no body and no sender
      await this.sqliteDb.prepare(`
        DELETE FROM mail_messages
        WHERE (body_text IS NULL OR body_text = '')
          AND (body_html IS NULL OR body_html = '')
          AND (snippet IS NULL OR snippet = '')
          AND (from_email IS NULL OR from_email = '')
      `).run();

      // 2. Unify split threads by normalized subject
      const messages = await this.sqliteDb.prepare("SELECT id, account_id, thread_id, subject, date FROM mail_messages ORDER BY date ASC").all() || [];
      const subMap = new Map();
      const retargets = [];
      for (const m of messages) {
        const norm = this.normalizeSubject(m.subject);
        if (!norm || norm.length < 3) continue;
        const key = `${m.account_id}_${norm}`;
        if (subMap.has(key)) {
          const targetThreadId = subMap.get(key);
          if (m.thread_id !== targetThreadId) {
            retargets.push({ type: "run", sql: "UPDATE mail_messages SET thread_id = ? WHERE thread_id = ?", params: [targetThreadId, m.thread_id] });
          }
        } else {
          subMap.set(key, m.thread_id);
        }
      }
      if (retargets.length > 0) await this.sqliteDb.batch(retargets);
    } catch (err) {
      this.log.warn("healBrokenThreads error:", err.message);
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

    const msgRows = await this.sqliteDb.prepare("SELECT * FROM mail_messages ORDER BY date DESC LIMIT 2000").all() || [];
    for (const r of msgRows) {
      const msg = this._rowToMessage(r);
      this.messages.set(msg.id, msg);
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

  async removeAccount(accountId) {
    await this.sqliteDb.prepare("DELETE FROM mail_accounts WHERE id = ?").run([accountId]);
    this.accounts.delete(accountId);
    for (const [fId, f] of this.folders.entries()) {
      if (f.accountId === accountId) this.folders.delete(fId);
    }
    for (const [mId, m] of this.messages.entries()) {
      if (m.accountId === accountId) this.messages.delete(mId);
    }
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

  normalizeSubject(subject) {
    if (!subject) return "";
    let clean = subject;
    let prev = "";
    while (clean !== prev) {
      prev = clean;
      clean = clean
        .replace(/^(\s*(re|fwd|fw|aw|sv|vs|ref|antw|wg)\s*(\[\d+\])?\s*:\s*)/i, "")
        .replace(/^(\s*\[(ext|external|internal|ticket|\d+)\]\s*)/i, "")
        .trim();
    }
    return clean
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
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

    // 2. Match by normalized subject within the same account
    const normSub = this.normalizeSubject(msg.subject);
    if (normSub && normSub.length >= 3 && msg.accountId) {
      const match = await this.sqliteDb.prepare(`
        SELECT thread_id FROM mail_messages
        WHERE account_id = ? AND LOWER(subject) LIKE ?
        ORDER BY date DESC LIMIT 1
      `).get([msg.accountId, `%${normSub}%`]);
      if (match?.thread_id) {
        if (msg.threadId && msg.threadId !== match.thread_id) {
          await this.sqliteDb.prepare("UPDATE mail_messages SET thread_id = ? WHERE thread_id = ?").run([msg.threadId, match.thread_id]);
          return msg.threadId;
        }
        return match.thread_id;
      }
    }

    if (msg.threadId) return msg.threadId;

    // 3. Fallback deterministic thread ID
    const baseId = msg.id || msg.providerMessageId || msg.messageIdHeader || crypto.randomUUID();
    return `th_${crypto.createHash("sha256").update(`${msg.accountId || ""}_${normSub || baseId}`).digest("hex").slice(0, 16)}`;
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
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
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
      now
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
      groupByThread = false,
      limit = 100,
      offset = 0,
      sort = "date_desc"
    } = options;

    const whereClauses = [];
    const params = [];

    // Parse search operators if present
    let rawSearch = (search || "").trim();
    let parsedFrom = from;
    let parsedTo = to;
    let parsedSubject = subject;
    let parsedHasAtt = hasAttachment;
    let parsedAfter = afterDate;
    let parsedBefore = beforeDate;
    let parsedUnread = isUnread;
    let parsedStarred = isStarred;

    if (rawSearch) {
      // Extract from:
      rawSearch = rawSearch.replace(/\bfrom:([^\s]+)/gi, (_, val) => {
        parsedFrom = val;
        return "";
      });
      // Extract to:
      rawSearch = rawSearch.replace(/\bto:([^\s]+)/gi, (_, val) => {
        parsedTo = val;
        return "";
      });
      // Extract subject:
      rawSearch = rawSearch.replace(/\bsubject:([^\s]+)/gi, (_, val) => {
        parsedSubject = val;
        return "";
      });
      // Extract has:attachment / has:attach
      rawSearch = rawSearch.replace(/\bhas:(attachment|attach|file)\b/gi, () => {
        parsedHasAtt = true;
        return "";
      });
      // Extract is:unread / is:starred
      rawSearch = rawSearch.replace(/\bis:unread\b/gi, () => {
        parsedUnread = true;
        return "";
      });
      rawSearch = rawSearch.replace(/\bis:starred\b/gi, () => {
        parsedStarred = true;
        return "";
      });
      // Extract after:YYYY-MM-DD
      rawSearch = rawSearch.replace(/\bafter:([0-9\-\/]+)/gi, (_, val) => {
        parsedAfter = val;
        return "";
      });
      // Extract before:YYYY-MM-DD
      rawSearch = rawSearch.replace(/\bbefore:([0-9\-\/]+)/gi, (_, val) => {
        parsedBefore = val;
        return "";
      });
      rawSearch = rawSearch.trim();
    }

    if (rawSearch) {
      whereClauses.push("mail_messages_fts MATCH ?");
      params.push(`"${rawSearch.replace(/"/g, '""')}"*`);
    }

    if (parsedFrom) {
      whereClauses.push("(m.from_name LIKE ? OR m.from_email LIKE ?)");
      params.push(`%${parsedFrom}%`, `%${parsedFrom}%`);
    }

    if (parsedTo) {
      whereClauses.push("m.to_json LIKE ?");
      params.push(`%${parsedTo}%`);
    }

    if (parsedSubject) {
      whereClauses.push("m.subject LIKE ?");
      params.push(`%${parsedSubject}%`);
    }

    if (parsedHasAtt) {
      whereClauses.push("m.has_attachments = 1");
    }

    if (parsedUnread !== undefined) {
      whereClauses.push("m.is_unread = ?");
      params.push(parsedUnread ? 1 : 0);
    }

    if (parsedStarred !== undefined) {
      whereClauses.push("m.is_starred = ?");
      params.push(parsedStarred ? 1 : 0);
    }

    if (parsedAfter) {
      whereClauses.push("m.date >= ?");
      params.push(new Date(parsedAfter).toISOString());
    }

    if (parsedBefore) {
      whereClauses.push("m.date <= ?");
      params.push(new Date(parsedBefore).toISOString());
    }

    if (accountId && accountId !== "all") {
      whereClauses.push("m.account_id = ?");
      params.push(accountId);
    }

    if (folderId && folderId !== "all") {
      whereClauses.push("m.folder_id = ?");
      params.push(folderId);
    }

    if (virtualFolder) {
      if (virtualFolder === "starred") {
        whereClauses.push("m.is_starred = 1 AND m.is_trashed = 0");
      } else if (virtualFolder === "unread") {
        whereClauses.push("m.is_unread = 1 AND m.is_trashed = 0");
      } else if (virtualFolder === "drafts") {
        whereClauses.push("m.is_draft = 1 AND m.is_trashed = 0");
      } else if (virtualFolder === "sent") {
        whereClauses.push("(m.folder_id = 'sent' OR m.folder_id LIKE '%sent%') AND m.is_trashed = 0");
      } else if (virtualFolder === "archive") {
        whereClauses.push("m.is_archived = 1 AND m.is_trashed = 0");
      } else if (virtualFolder === "trash") {
        whereClauses.push("m.is_trashed = 1");
      } else if (virtualFolder === "all-inboxes" || virtualFolder === "inbox") {
        whereClauses.push("m.is_trashed = 0 AND m.is_archived = 0 AND m.is_draft = 0 AND (m.folder_id IS NULL OR m.folder_id = 'inbox' OR m.folder_id NOT LIKE '%sent%')");
      }
    } else if (!folderId && !rawSearch && !parsedFrom && !parsedSubject) {
      whereClauses.push("m.is_trashed = 0 AND m.is_archived = 0 AND m.is_draft = 0 AND (m.folder_id IS NULL OR m.folder_id = 'inbox' OR m.folder_id NOT LIKE '%sent%')");
    }

    const whereSql = whereClauses.length > 0 ? " WHERE " + whereClauses.join(" AND ") : "";
    if (groupByThread) {
      const fromClause = rawSearch ? "mail_messages m JOIN mail_messages_fts fts ON m.id = fts.id" : "mail_messages m";
      const cteSql = `
        WITH Filtered AS (
          SELECT m.*,
                 COUNT(*) OVER (PARTITION BY m.thread_id) as thread_count,
                 MAX(m.is_unread) OVER (PARTITION BY m.thread_id) as thread_has_unread,
                 ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY m.date DESC, m.id DESC) as rn
          FROM ${fromClause}
          ${whereSql}
        )
        SELECT * FROM Filtered WHERE rn = 1
        ORDER BY date DESC LIMIT ? OFFSET ?
      `;
      params.push(limit, offset);
      const rows = await this.sqliteDb.prepare(cteSql).all(params) || [];
      return rows.map(r => this._rowToMessage(r));
    } else {
      let sql = rawSearch ? "SELECT m.* FROM mail_messages m JOIN mail_messages_fts fts ON m.id = fts.id" : "SELECT m.* FROM mail_messages m";
      if (whereClauses.length > 0) {
        sql += " WHERE " + whereClauses.join(" AND ");
      }
      sql += " ORDER BY m.date DESC LIMIT ? OFFSET ?";
      params.push(limit, offset);
      const rows = await this.sqliteDb.prepare(sql).all(params) || [];
      return rows.map(r => this._rowToMessage(r));
    }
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
    return rows.map(r => this._rowToMessage(r));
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
   * conversation). Trashed messages are included only when asked (restoring from Trash).
   */
  async expandToThreads(messageIds = [], { includeTrashed = false } = {}) {
    const ids = [...new Set((messageIds || []).filter(Boolean))];
    if (ids.length === 0) return [];
    const marks = ids.map(() => "?").join(",");
    const rows = await this.sqliteDb.prepare(`
      SELECT id FROM mail_messages
      WHERE (id IN (${marks}) OR thread_id IN (SELECT thread_id FROM mail_messages WHERE id IN (${marks}) AND thread_id IS NOT NULL))
        ${includeTrashed ? "" : "AND (is_trashed = 0 OR id IN (" + marks + "))"}
      ORDER BY date ASC
    `).all(includeTrashed ? [...ids, ...ids] : [...ids, ...ids, ...ids]) || [];
    const out = rows.map((r) => r.id);
    for (const id of ids) if (!out.includes(id)) out.push(id);
    return out;
  }

  async moveMessages(messageIds = [], targetFolderId = "inbox") {
    if (messageIds.length === 0) return [];
    const now = new Date().toISOString();
    const isTrash = targetFolderId === "trash" ? 1 : 0;
    const isArchive = targetFolderId === "archive" ? 1 : 0;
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

    const updated = [];
    for (const id of messageIds) {
      const msg = this.messages.get(id);
      if (msg) {
        if (!isTrash) msg.folderId = targetFolderId;
        msg.flags = msg.flags || {};
        msg.flags.trashed = targetFolderId === "trash";
        msg.flags.archived = targetFolderId === "archive";
        msg.updatedAt = now;
        updated.push(msg);
      }
    }
    return updated;
  }

  async deleteFolder(folderId) {
    await this.sqliteDb.batch([
      { type: "run", sql: "DELETE FROM mail_folders WHERE id = ?", params: [folderId] },
      { type: "run", sql: "UPDATE mail_messages SET folder_id = 'inbox' WHERE folder_id = ?", params: [folderId] }
    ]);
    this.folders.delete(folderId);
    return { success: true, folderId };
  }

  async getMetrics() {
    const unreadRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_unread = 1 AND is_trashed = 0").get() || { c: 0 };
    const starredRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_starred = 1 AND is_trashed = 0").get() || { c: 0 };
    const draftRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_draft = 1 AND is_trashed = 0").get() || { c: 0 };
    const totalRow = await this.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE is_trashed = 0").get() || { c: 0 };

    return {
      allInboxesUnread: unreadRow.c,
      allStarred: starredRow.c,
      allDrafts: draftRow.c,
      totalMessages: totalRow.c
    };
  }

  async queueOutboxMessage(draft, errorMsg = "") {
    const id = `outbox_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();
    await this.sqliteDb.prepare(`
      INSERT OR REPLACE INTO mail_outbox (id, account_id, draft_json, status, last_error, retry_count, created_at, updated_at)
      VALUES (?, ?, ?, 'queued', ?, 0, ?, ?)
    `).run([id, draft.accountId || "default", JSON.stringify(draft), errorMsg, now, now]);
    return id;
  }

  async getOutboxMessages() {
    const rows = await this.sqliteDb.prepare("SELECT * FROM mail_outbox ORDER BY created_at DESC").all() || [];
    return rows.map(r => ({
      id: r.id,
      accountId: r.account_id,
      draft: r.draft_json ? JSON.parse(r.draft_json) : {},
      status: r.status,
      last_error: r.last_error,
      retry_count: r.retry_count,
      created_at: r.created_at,
      updated_at: r.updated_at
    }));
  }

  async deleteOutboxMessage(id) {
    await this.sqliteDb.prepare("DELETE FROM mail_outbox WHERE id = ?").run([id]);
  }
}
