import { muteEnd, mutedNow } from "./MuteTime.js";
import crypto from "crypto";
import { ChatSqliteDatabase } from "./ChatSqliteDatabase.js";
import { outboxView, storedState } from "./ChatOutbox.js";

/** The words of a search in any script: letters and numbers with their signs, without what the index reads as syntax. */
const searchWords = (query) => String(query || "").normalize("NFC").match(/[\p{L}\p{N}\p{M}]+/gu) || [];
const searchForm = (text) => String(text).normalize("NFC").toLowerCase();

/**
 * ChatStorage
 * Asynchronous Data Access Layer for Unified Chat backed by ChatSqliteDatabase.
 */
export class ChatStorage {
  static DELETED_PREVIEW = "🚫 This message was deleted";

  constructor(options = {}) {
    this.sqliteDb = options.db || new ChatSqliteDatabase(options);
  }

  async init() {
    await this.sqliteDb.init();
  }

  // --- SOURCES / ACCOUNTS ---

  async upsertSource(source) {
    const now = new Date().toISOString();
    await this.sqliteDb.prepare(`
      INSERT INTO chat_sources (
        id, account_id, provider_type, provider_account_id, display_name,
        enabled, paused, connection_state, sync_state, sync_mode,
        capabilities_json, last_connected_at, last_sync_at, last_success_at,
        last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        account_id = excluded.account_id,
        provider_type = excluded.provider_type,
        provider_account_id = excluded.provider_account_id,
        display_name = excluded.display_name,
        enabled = excluded.enabled,
        paused = excluded.paused,
        connection_state = excluded.connection_state,
        sync_state = excluded.sync_state,
        sync_mode = excluded.sync_mode,
        capabilities_json = excluded.capabilities_json,
        last_connected_at = excluded.last_connected_at,
        last_sync_at = excluded.last_sync_at,
        last_success_at = excluded.last_success_at,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at;
    `).run([
      source.id,
      source.accountId || source.account_id,
      source.providerType || source.provider_type,
      source.providerAccountId || source.provider_account_id || null,
      source.displayName || source.display_name || "Account",
      source.enabled !== false ? 1 : 0,
      source.paused ? 1 : 0,
      source.connectionState || source.connection_state || "disconnected",
      source.syncState || source.sync_state || "never",
      source.syncMode || source.sync_mode || "realtime",
      typeof source.capabilities === "object" ? JSON.stringify(source.capabilities) : (source.capabilities_json || "{}"),
      source.lastConnectedAt || source.last_connected_at || null,
      source.lastSyncAt || source.last_sync_at || null,
      source.lastSuccessAt || source.last_success_at || null,
      source.lastError || source.last_error || null,
      source.createdAt || source.created_at || now,
      now
    ]);
    return (await this.getSources()).find(item => item.id === source.id) || null;
  }

  async getSources() {
    const rows = await this.sqliteDb.prepare("SELECT * FROM chat_sources ORDER BY display_name ASC").all();
    return rows.map(r => ({
      id: r.id,
      accountId: r.account_id,
      providerType: r.provider_type,
      providerAccountId: r.provider_account_id,
      displayName: r.display_name,
      enabled: Boolean(r.enabled),
      paused: Boolean(r.paused),
      connectionState: r.connection_state,
      syncState: r.sync_state,
      syncMode: r.sync_mode,
      capabilities: JSON.parse(r.capabilities_json || "{}"),
      lastConnectedAt: r.last_connected_at,
      lastSyncAt: r.last_sync_at,
      lastSuccessAt: r.last_success_at,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  /**
   * Clears what a source's provider can deliver again, before a full resync. What only exists here stays: messages
   * that are not sent yet and half-written ones, and what the person deleted for themselves, also when the phone
   * doesn't know it yet; each with its conversation (the resync finds it by its address).
   */
  async clearSyncedMessages(sourceId) {
    const convSel = "SELECT id FROM conversations WHERE source_id = ?";
    const msgSel = `SELECT id FROM messages WHERE conversation_id IN (${convSel}) AND id NOT IN (SELECT message_id FROM chat_outbox)`;
    const goneSel = `${convSel} AND id NOT IN (SELECT conversation_id FROM chat_outbox) AND id NOT IN (SELECT conversation_id FROM chat_drafts) AND id NOT IN (SELECT conversation_id FROM chat_removed)`;
    const run = (sql) => ({ type: "run", sql, params: [sourceId] });
    await this.sqliteDb.batch([
      run(`DELETE FROM messages_fts WHERE message_id IN (${msgSel})`),
      run(`DELETE FROM pinned_messages WHERE conversation_id IN (${convSel})`),
      run(`DELETE FROM pending_pinned_messages WHERE conversation_id IN (${convSel})`),
      run(`DELETE FROM chat_mutations WHERE conversation_id IN (${convSel}) AND NOT (operation IN ('clear_chat', 'delete_chat', 'delete_for_me') AND state NOT IN ('completed', 'failed'))`),
      run(`DELETE FROM message_parts WHERE message_id IN (${msgSel})`),
      run(`DELETE FROM message_reactions WHERE message_id IN (${msgSel})`),
      run(`DELETE FROM messages WHERE id IN (${msgSel})`),
      run(`DELETE FROM conversation_participants WHERE conversation_id IN (${goneSel})`),
      run(`DELETE FROM conversations WHERE id IN (${goneSel})`),
      run("DELETE FROM chat_identity_aliases WHERE source_id = ?"),
      run("DELETE FROM chat_identities WHERE source_id = ?"),
      run("DELETE FROM whatsapp_history_sync_state WHERE account_id = ?")
    ]);
  }

  /** All of it or nothing; a failure is the caller's to finish later. */
  async purgeSource(sourceId) {
    // Explicit, complete purge -- do not rely on ON DELETE CASCADE (foreign
    // key enforcement may be off). Order matters: children before parents.
    const convSel = "SELECT id FROM conversations WHERE source_id = ?";
    const msgSel = `SELECT id FROM messages WHERE conversation_id IN (${convSel})`;
    await this.sqliteDb.batch([
      { type: "run", sql: `DELETE FROM message_parts WHERE message_id IN (${msgSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM message_reactions WHERE message_id IN (${msgSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM messages_fts WHERE message_id IN (${msgSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM messages_fts WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM pinned_messages WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM pending_pinned_messages WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM chat_outbox WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM conversation_participants WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM chat_mutations WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM chat_removed WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM chat_drafts WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: `DELETE FROM messages WHERE conversation_id IN (${convSel})`, params: [sourceId] },
      { type: "run", sql: "DELETE FROM conversations WHERE source_id = ?", params: [sourceId] },
      { type: "run", sql: "DELETE FROM chat_identity_aliases WHERE source_id = ?", params: [sourceId] },
      { type: "run", sql: "DELETE FROM chat_identities WHERE source_id = ?", params: [sourceId] },
      { type: "run", sql: "DELETE FROM whatsapp_history_sync_state WHERE account_id = ?", params: [sourceId] },
      { type: "run", sql: "DELETE FROM chat_sources WHERE id = ?", params: [sourceId] }
    ]);
  }

  /**
   * The same account linked again has a new id: everything of the old source goes on under the new one, with the ids it
   * had. What the new link already brought is joined to it: a chat with the same address, a person with the same alias.
   */
  async moveSource(fromId, toId, attempt = 1) {
    if (!fromId || !toId || fromId === toId) return;
    const both = await this.sqliteDb.all(`SELECT o.id AS old_id, n.id AS new_id FROM conversations o
      JOIN conversations n ON n.source_id = ? AND n.provider_conversation_id = o.provider_conversation_id WHERE o.source_id = ?`, [toId, fromId]);
    for (const pair of both) await this.mergeConversations(pair.old_id, pair.new_id);
    // Also by the person's own provider id: someone first seen as two people keeps a row that no alias leads to any more.
    const pairs = await this.sqliteDb.all(`SELECT o.identity_id AS old_id, n.identity_id AS new_id, 0 AS rank FROM chat_identity_aliases o
      JOIN chat_identity_aliases n ON n.source_id = ? AND n.alias = o.alias WHERE o.source_id = ? AND o.identity_id <> n.identity_id
      UNION SELECT o.id, n.id, 1 FROM chat_identities o
      JOIN chat_identities n ON n.source_id = ? AND n.provider_identity_id = o.provider_identity_id WHERE o.source_id = ? ORDER BY rank`, [toId, fromId, toId, fromId]);
    const people = new Map();
    for (const { old_id: was, new_id: is } of pairs) if (!people.has(was)) people.set(was, is);
    const steps = [], run = (sql, params) => steps.push({ type: "run", sql, params });
    for (const [was, is] of people) {
      run("UPDATE messages SET sender_identity_id = ? WHERE sender_identity_id = ?", [is, was]);
      for (const table of ["message_reactions", "message_receipts", "conversation_participants"]) run(`UPDATE ${table} SET identity_id = ? WHERE identity_id = ?`, [is, was]);
      run("UPDATE OR IGNORE chat_identity_aliases SET source_id = ?, identity_id = ? WHERE identity_id = ?", [toId, is, was]);
      run("DELETE FROM chat_identity_aliases WHERE identity_id = ?", [was]);
      run("DELETE FROM chat_identities WHERE id = ?", [was]);
    }
    for (const table of ["chat_identities", "chat_identity_aliases", "conversations", "chat_outbox"]) run(`UPDATE ${table} SET source_id = ? WHERE source_id = ?`, [toId, fromId]);
    run("UPDATE OR IGNORE chat_sources SET id = ?, account_id = ? WHERE id = ?", [toId, toId, fromId]);
    run("DELETE FROM chat_sources WHERE id = ?", [fromId]);
    run("DELETE FROM whatsapp_history_sync_state WHERE account_id = ?", [fromId]);
    try {
      await this.sqliteDb.durably(() => this.sqliteDb.batch(steps));
    } catch (error) {
      // The new link brought one more chat or person in between: joined in the next round.
      if (attempt >= 3 || !/UNIQUE/u.test(String(error?.message))) throw error;
      await this.moveSource(fromId, toId, attempt + 1);
    }
  }

  async repairInvalidContactLinks() {
    await this.sqliteDb.batch([
      { type: "run", sql: "UPDATE conversations SET contact_id = NULL WHERE kind = 'group' OR provider_conversation_id LIKE '%@lid'", params: [] },
      { type: "run", sql: `UPDATE conversations SET contact_id = NULL WHERE contact_id IN (
          SELECT contact_id FROM conversations
          WHERE contact_id IS NOT NULL
          GROUP BY contact_id HAVING COUNT(DISTINCT provider_conversation_id) > 10
        )`, params: [] }
    ]);
  }

  async upsertBlob(blob) {
    await this.sqliteDb.prepare(`
      INSERT INTO chat_blobs (
        id, sha256, mime_type, original_filename, size, storage_path,
        remote_reference_json, download_state, scan_state, width, height,
        duration_ms, created_at, last_access_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        storage_path = COALESCE(excluded.storage_path, chat_blobs.storage_path),
        download_state = excluded.download_state,
        scan_state = excluded.scan_state,
        last_access_at = excluded.last_access_at
    `).run([
      blob.id, blob.sha256, blob.mimeType || "application/octet-stream",
      blob.originalFilename || null, blob.size || 0, blob.storagePath || null,
      blob.remoteReference ? JSON.stringify(blob.remoteReference) : null,
      blob.downloadState || "available", blob.scanState || "unknown",
      blob.width || null, blob.height || null, blob.durationMs || null,
      blob.createdAt || new Date().toISOString(), blob.lastAccessAt || new Date().toISOString()
    ]);
    return this.getBlob(blob.id);
  }

  async getBlob(id) {
    const row = await this.sqliteDb.prepare("SELECT * FROM chat_blobs WHERE id = ?").get([id]);
    if (!row) return null;
    return {
      id: row.id,
      sha256: row.sha256,
      mimeType: row.mime_type,
      originalFilename: row.original_filename,
      size: row.size,
      storagePath: row.storage_path,
      remoteReference: row.remote_reference_json ? JSON.parse(row.remote_reference_json) : null,
      downloadState: row.download_state,
      scanState: row.scan_state,
      width: row.width,
      height: row.height,
      durationMs: row.duration_ms
    };
  }

  // --- CONVERSATIONS ---

  async getConversations(filter = {}) {
    let query = "SELECT * FROM conversations WHERE local_hidden = 0";
    const params = [];

    // Confirmed live 2026-08-27 against the real account: 793 of 804
    // "WhatsApp Business Account" rows have ZERO stored messages and a
    // provider_conversation_id ending in @lid -- these are contact-sync-only
    // entries WhatsApp hands us with no message ever exchanged, not
    // conversations we failed to load content for (fetchMessageHistory/
    // requestPlaceholderResend both need an existing message key, so
    // there's genuinely nothing to pull for these). Deliberately scoped to
    // the @lid pattern rather than "any conversation with no messages" --
    // the broader form also hid freshly-created direct/group conversations
    // before their first message, breaking createDirectConversation et al.
    if (!filter.includeEmpty) {
      query += " AND NOT (last_message_preview IS NULL AND provider_conversation_id LIKE '%@lid')";
    }

    if (filter.isArchived !== undefined && filter.isArchived !== null) {
      query += " AND is_archived = ?";
      params.push(filter.isArchived ? 1 : 0);
    } else {
      query += " AND (is_archived = 0 OR is_archived IS NULL)";
    }
    if (filter.sourceId) {
      query += " AND source_id = ?";
      params.push(filter.sourceId);
    }
    if (filter.providerType) {
      query += " AND source_id IN (SELECT id FROM chat_sources WHERE provider_type = ?)";
      params.push(filter.providerType);
    }
    if (filter.contactId) {
      query += " AND contact_id = ?";
      params.push(filter.contactId);
    }
    if (filter.unreadOnly) {
      query += " AND unread_count <> 0"; // -1: marked as unread by hand
    }
    if (filter.readOnly) {
      query += " AND unread_count = 0";
    }
    if (filter.isPinned !== undefined && filter.isPinned !== null) {
      query += " AND is_pinned = ?";
      params.push(filter.isPinned ? 1 : 0);
    }
    if (filter.isBlocked !== undefined && filter.isBlocked !== null) {
      query += " AND is_blocked = ?";
      params.push(filter.isBlocked ? 1 : 0);
    }
    if (filter.isMuted !== undefined && filter.isMuted !== null) {
      query += ` AND ${filter.isMuted ? "" : "NOT "}(is_muted = 1 AND (mute_until IS NULL OR mute_until > ?))`;
      params.push(new Date().toISOString());
    }
    if (filter.kind) {
      query += " AND kind = ?";
      params.push(filter.kind);
    }

    if (filter.sortOrder === "alphabetical") {
      // Confirmed live 2026-08-27, user's own words comparing directly
      // against a real WhatsApp client: pinned conversations always float
      // above everything else, in every view -- not just "unread_first".
      // The default "recent" sort here previously ordered purely by
      // last_activity_at with no is_pinned tiebreak at all, so even a
      // correctly-pinned conversation would sort wherever its own
      // recency put it, same as an unpinned one.
      query += " ORDER BY is_pinned DESC, COALESCE(pinned_rank, 0) DESC, title COLLATE NOCASE ASC";
    } else if (filter.sortOrder === "unread_first") {
      query += " ORDER BY is_pinned DESC, COALESCE(pinned_rank, 0) DESC, ABS(unread_count) DESC, (last_message_preview IS NOT NULL OR unread_count <> 0) DESC, COALESCE(last_activity_at, '1970-01-01') DESC, updated_at DESC";
    } else {
      query += " ORDER BY is_pinned DESC, COALESCE(pinned_rank, 0) DESC, COALESCE(last_activity_at, '1970-01-01') DESC, updated_at DESC";
    }

    // UI paging asks for <=100; internal reconciliation passes (merge dup
    // conversations, avatar/metadata backfill) legitimately need the whole
    // set, so only clamp when the caller didn't ask for more.
    const limit = filter.limit && filter.limit > 100 ? filter.limit : Math.min(filter.limit || 50, 100);
    query += " LIMIT ?";
    params.push(limit);

    if (filter.offset) {
      query += " OFFSET ?";
      params.push(filter.offset);
    }

    const rows = await this.sqliteDb.prepare(query).all(params);
    return rows.map(r => this._formatConversation(r));
  }

  async getConversation(id) {
    const row = await this.sqliteDb.prepare("SELECT * FROM conversations WHERE id = ?").get([id]);
    return row ? this._formatConversation(row) : null;
  }

  async getConversationByProviderId(sourceId, providerConversationId) {
    const row = await this.sqliteDb.prepare("SELECT * FROM conversations WHERE source_id = ? AND provider_conversation_id = ?").get([sourceId, providerConversationId]);
    return row ? this._formatConversation(row) : null;
  }

  /** Every address the provider gave for the person with this one, itself first: a phone address and an "@lid" are one person. */
  async addressesOf(sourceId, address) {
    const rows = await this.sqliteDb.all(`
      SELECT other.alias FROM chat_identity_aliases mine
      JOIN chat_identity_aliases other ON other.source_id = mine.source_id AND other.identity_id = mine.identity_id
      WHERE mine.source_id = ? AND mine.alias = ?`, [sourceId, address]);
    return [...new Set([address, ...rows.map((r) => r.alias)])];
  }

  async upsertIdentity(sourceId, identity = {}) {
    const aliases = [...new Set([identity.providerIdentityId, ...(identity.aliases || [])].filter(Boolean))];
    if (aliases.length === 0) throw new Error("Provider identity requires at least one alias");

    let existing = null;
    for (const alias of aliases) {
      existing = await this.sqliteDb.prepare(`
        SELECT i.* FROM chat_identity_aliases a
        JOIN chat_identities i ON i.id = a.identity_id
        WHERE a.source_id = ? AND a.alias = ?
      `).get([sourceId, alias]);
      if (existing) break;
    }

    const id = existing?.id || identity.id || crypto.randomUUID();
    const now = new Date().toISOString();
    await this.sqliteDb.prepare(`
      INSERT INTO chat_identities (
        id, source_id, provider_identity_id, display_name, phone, email,
        username, contact_id, avatar_blob_id, is_self, provider_updated_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(excluded.display_name, chat_identities.display_name),
        phone = COALESCE(excluded.phone, chat_identities.phone),
        contact_id = COALESCE(excluded.contact_id, chat_identities.contact_id),
        avatar_blob_id = COALESCE(excluded.avatar_blob_id, chat_identities.avatar_blob_id),
        provider_updated_at = COALESCE(excluded.provider_updated_at, chat_identities.provider_updated_at),
        updated_at = excluded.updated_at
    `).run([
      id, sourceId, identity.providerIdentityId || aliases[0], identity.displayName || null,
      identity.phone || null, identity.email || null, identity.username || null,
      identity.contactId || null, identity.avatarBlobId || null, identity.isSelf ? 1 : 0,
      identity.providerUpdatedAt || null, existing?.created_at || now, now
    ]);

    for (const alias of aliases) {
      const aliasKind = alias.endsWith("@lid") ? "lid" : (alias.endsWith("@s.whatsapp.net") ? "phone_jid" : "provider");
      await this.sqliteDb.prepare(`
        INSERT INTO chat_identity_aliases (source_id, alias, identity_id, alias_kind, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_id, alias) DO UPDATE SET identity_id = excluded.identity_id, alias_kind = excluded.alias_kind
      `).run([sourceId, alias, id, aliasKind, now]);
    }
    return { id, sourceId, aliases, phone: identity.phone || existing?.phone || null };
  }

  async upsertConversation(conv) {
    const existing = await this.getConversationByProviderId(
      conv.sourceId || conv.source_id,
      conv.providerConversationId || conv.provider_conversation_id
    );
    // What the caller doesn't mention stays: finding a chat that is there never takes its pin, archive, mute, block or count.
    if (existing) {
      const kept = Object.fromEntries(["isArchived", "isPinned", "isMuted", "isBlocked", "unreadCount", "mentionCount", "securityMode"].map((k) => [k, existing[k]]));
      if (existing.markedUnread) kept.unreadCount = -1;
      conv = { ...kept, ...Object.fromEntries(Object.entries(conv).filter(([, value]) => value !== undefined)) };
    }
    const id = conv.id || existing?.id || crypto.randomUUID();
    const now = new Date().toISOString();

    await this.sqliteDb.prepare(`
      INSERT INTO conversations (
        id, source_id, provider_conversation_id, kind, title, topic,
        avatar_blob_id, contact_id, created_by_identity_id, is_archived,
        is_muted, mute_until, is_pinned, pinned_rank, is_blocked, local_hidden,
        provider_archived, provider_muted, last_message_id, last_activity_at,
        last_message_preview, unread_count, mention_count, draft_exists,
        security_mode, disappearing_mode_json, capabilities_json,
        provider_updated_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, provider_conversation_id) DO UPDATE SET
        title = COALESCE(excluded.title, conversations.title),
        topic = COALESCE(excluded.topic, conversations.topic),
        avatar_blob_id = COALESCE(excluded.avatar_blob_id, conversations.avatar_blob_id),
        contact_id = COALESCE(excluded.contact_id, conversations.contact_id),
        is_archived = excluded.is_archived,
        is_pinned = excluded.is_pinned,
        is_blocked = excluded.is_blocked,
        is_muted = excluded.is_muted,
        last_message_id = COALESCE(excluded.last_message_id, conversations.last_message_id),
        last_activity_at = COALESCE(excluded.last_activity_at, conversations.last_activity_at),
        last_message_preview = COALESCE(excluded.last_message_preview, conversations.last_message_preview),
        unread_count = COALESCE(excluded.unread_count, conversations.unread_count),
        mention_count = COALESCE(excluded.mention_count, conversations.mention_count),
        security_mode = COALESCE(excluded.security_mode, conversations.security_mode),
        updated_at = excluded.updated_at;
    `).run([
      id,
      conv.sourceId || conv.source_id,
      conv.providerConversationId || conv.provider_conversation_id,
      conv.kind || "direct",
      conv.title || null,
      conv.topic || null,
      conv.avatarBlobId || conv.avatar_blob_id || null,
      conv.contactId || conv.contact_id || null,
      conv.createdByIdentityId || conv.created_by_identity_id || null,
      conv.isArchived ? 1 : 0,
      conv.isMuted ? 1 : 0,
      muteEnd(conv.muteUntil ?? conv.mute_until),
      conv.isPinned ? 1 : 0,
      conv.pinnedRank || conv.pinned_rank || null,
      conv.isBlocked ? 1 : 0,
      conv.localHidden ? 1 : 0,
      conv.providerArchived ? 1 : 0,
      conv.providerMuted ? 1 : 0,
      conv.lastMessageId || conv.last_message_id || null,
      conv.lastActivityAt || conv.last_activity_at || null,
      conv.lastMessagePreview || conv.last_message_preview || null,
      conv.unreadCount || 0,
      conv.mentionCount || 0,
      conv.draftExists ? 1 : 0,
      conv.securityMode || "unknown",
      conv.disappearingMode ? JSON.stringify(conv.disappearingMode) : null,
      typeof conv.capabilities === "object" ? JSON.stringify(conv.capabilities) : (conv.capabilities_json || "{}"),
      conv.providerUpdatedAt || null,
      conv.createdAt || now,
      now
    ]);

    return await this.getConversation(id) || this.getConversationByProviderId(conv.sourceId || conv.source_id, conv.providerConversationId || conv.provider_conversation_id);
  }

  /** The statement that writes these fields of a conversation; null when there is none to write. */
  _conversationUpdate(id, updates) {
    const fields = [];
    const params = [];

    const fieldMap = {
      title: "title",
      topic: "topic",
      avatarBlobId: "avatar_blob_id",
      contactId: "contact_id",
      isArchived: "is_archived",
      isMuted: "is_muted",
      muteUntil: "mute_until",
      isPinned: "is_pinned",
      pinnedRank: "pinned_rank",
      isBlocked: "is_blocked",
      localHidden: "local_hidden",
      lastMessageId: "last_message_id",
      lastActivityAt: "last_activity_at",
      lastMessagePreview: "last_message_preview",
      unreadCount: "unread_count",
      mentionCount: "mention_count",
      providerConversationId: "provider_conversation_id",
      draftExists: "draft_exists",
      securityMode: "security_mode"
    };

    for (const [key, dbCol] of Object.entries(fieldMap)) {
      if (updates[key] !== undefined) {
        fields.push(`${dbCol} = ?`);
        let val = updates[key];
        if (typeof val === "boolean") val = val ? 1 : 0;
        params.push(val);
      }
    }

    if (fields.length === 0) return null;
    return { type: "run", sql: `UPDATE conversations SET ${fields.join(", ")}, updated_at = ? WHERE id = ?`, params: [...params, new Date().toISOString(), id] };
  }

  async updateConversation(id, updates) {
    const step = this._conversationUpdate(id, updates);
    if (step) await this.sqliteDb.run(step.sql, step.params);
    return this.getConversation(id);
  }

  // --- MESSAGES & PARTS ---

  /** How far back one message may be to be opened with everything after it. */
  static MOST_FROM_ONE = 3000;

  async getMessages(conversationId, options = {}) {
    let limit = options.limit || 50;
    let query = "SELECT * FROM messages WHERE conversation_id = ?";
    const params = [conversationId];

    // Everything from a little before one message up to now, so that what is shown has no gap. Nothing when that is too much.
    if (options.fromMessageId) {
      const target = await this.sqliteDb.get("SELECT sent_at FROM messages WHERE id = ? AND conversation_id = ?", [options.fromMessageId, conversationId]);
      const newer = target && await this.sqliteDb.get("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sent_at >= ?", [conversationId, target.sent_at]);
      if (!target || newer.n > ChatStorage.MOST_FROM_ONE) return [];
      limit = newer.n + 20;
    }

    if (options.beforeTimestamp) {
      query += " AND sent_at < ?";
      params.push(options.beforeTimestamp);
    }
    if (options.threadRootMessageId) {
      query += " AND thread_root_message_id = ?";
      params.push(options.threadRootMessageId);
    }

    query += " ORDER BY sent_at DESC LIMIT ?";
    params.push(limit);

    const messageRows = await this.sqliteDb.prepare(query).all(params);
    // Reverse to chronological order (oldest -> newest)
    messageRows.reverse();

    if (messageRows.length === 0) return [];

    const messageIds = messageRows.map(m => m.id);
    const placeholders = messageIds.map(() => "?").join(",");

    // Fetch message parts
    const partsRows = await this.sqliteDb.prepare(`
      SELECT * FROM message_parts WHERE message_id IN (${placeholders}) ORDER BY ordinal ASC
    `).all(messageIds);

    const partsByMessage = new Map();
    for (const part of partsRows) {
      if (!partsByMessage.has(part.message_id)) partsByMessage.set(part.message_id, []);
      partsByMessage.get(part.message_id).push({
        id: part.id,
        ordinal: part.ordinal,
        kind: part.kind,
        textContent: part.text_content,
        blobId: part.blob_id,
        mediaState: part.media_state,
        downloadAttempts: part.download_attempts,
        lastErrorCode: part.last_error_code,
        lastErrorClass: part.last_error_class,
        metadata: part.metadata_json ? JSON.parse(part.metadata_json) : null
      });
    }

    // Fetch reactions
    const reactionsRows = await this.sqliteDb.prepare(`
      SELECT * FROM message_reactions WHERE message_id IN (${placeholders}) ORDER BY created_at ASC
    `).all(messageIds);

    const reactionsByMessage = new Map();
    for (const r of reactionsRows) {
      if (!reactionsByMessage.has(r.message_id)) reactionsByMessage.set(r.message_id, []);
      reactionsByMessage.get(r.message_id).push({
        id: r.id,
        identityId: r.identity_id,
        contactId: r.contact_id,
        reaction: r.reaction,
        createdAt: r.created_at
      });
    }

    // What is not sent yet says so, and why.
    const outboxRows = await this.sqliteDb.all(`SELECT * FROM chat_outbox WHERE message_id IN (${placeholders})`, messageIds);
    const outboxByMessage = new Map(outboxRows.map(r => [r.message_id, r]));

    return messageRows.map(m => this._formatMessage(m, partsByMessage.get(m.id) || [], reactionsByMessage.get(m.id) || [], outboxByMessage.get(m.id)));
  }

  async getMessage(id) {
    const row = await this.sqliteDb.prepare("SELECT * FROM messages WHERE id = ?").get([id]);
    if (!row) return null;

    const parts = await this.sqliteDb.prepare("SELECT * FROM message_parts WHERE message_id = ? ORDER BY ordinal ASC").all([id]);
    const reactions = await this.sqliteDb.prepare("SELECT * FROM message_reactions WHERE message_id = ? ORDER BY created_at ASC").all([id]);

    return this._formatMessage(
      row,
      parts.map(p => ({
        id: p.id,
        ordinal: p.ordinal,
        kind: p.kind,
        textContent: p.text_content,
        blobId: p.blob_id,
        mediaState: p.media_state,
        downloadAttempts: p.download_attempts,
        lastErrorCode: p.last_error_code,
        lastErrorClass: p.last_error_class,
        metadata: p.metadata_json ? JSON.parse(p.metadata_json) : null
      })),
      reactions.map(r => ({
        id: r.id,
        identityId: r.identity_id,
        contactId: r.contact_id,
        reaction: r.reaction,
        createdAt: r.created_at
      })),
      row.is_from_self ? await this.sqliteDb.get("SELECT * FROM chat_outbox WHERE message_id = ?", [id]) : null
    );
  }

  /** The step that notes a message, or with an empty id everything up to a time, as deleted by the person. */
  static removedMark(conversationId, providerMessageId, sentAt) {
    return { type: "run", sql: `INSERT INTO chat_removed (conversation_id, provider_message_id, sent_at) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id, provider_message_id) DO UPDATE SET sent_at = MAX(sent_at, excluded.sent_at)`, params: [conversationId, providerMessageId || "", new Date(sentAt || Date.now()).toISOString()] };
  }

  /** Whether the person deleted this message for themselves. A time counts only for history: a new message may be older than it arrives. */
  async wasRemoved(conversationId, providerMessageId, sentAt, isHistory) {
    const rows = await this.sqliteDb.all("SELECT provider_message_id AS id, sent_at AS at FROM chat_removed WHERE conversation_id = ? AND provider_message_id IN (?, '')", [conversationId, providerMessageId || ""]);
    return rows.some((row) => row.id || (isHistory && Date.parse(sentAt) <= Date.parse(row.at)));
  }

  /** Whether the person cleared or deleted this chat before. */
  async wasCleared(conversationId) {
    return Boolean(await this.sqliteDb.get("SELECT 1 AS yes FROM chat_removed WHERE conversation_id = ? AND provider_message_id = ''", [conversationId]));
  }

  /** The stored files a message shows. */
  static filesOf(parts) { return (parts || []).flatMap((p) => [p.blobId, p.metadata?.thumbnailBlobId]).filter(Boolean); }

  /** Forgets those of these stored files that nothing uses any more. @returns {Promise<string[]>} the files on the disk that can go */
  async forgetUnusedFiles(ids) {
    const left = new Set(ids);
    if (!left.size) return [];
    const parse = (json) => { try { return JSON.parse(json || "null"); } catch { return null; } };
    for (const row of await this.sqliteDb.all("SELECT blob_id, metadata_json FROM message_parts WHERE kind <> 'text'")) {
      left.delete(row.blob_id); left.delete(parse(row.metadata_json)?.thumbnailBlobId);
    }
    const files = [];
    for (const id of left) {
      const { fileUnused, path } = await this.deleteUnusedBlob(id);
      if (fileUnused && path) files.push(path);
    }
    return files;
  }

  /**
   * Takes the messages of a chat out, in one step; with `hide` the chat and what is half-written in it too. A message
   * that is not sent yet stays.
   */
  async clearConversation(id, { hide = false, also = [] } = {}) {
    const sent = "SELECT id FROM messages WHERE conversation_id = ? AND id NOT IN (SELECT message_id FROM chat_outbox)";
    const parts = await this.sqliteDb.all(`SELECT blob_id, metadata_json FROM message_parts WHERE kind <> 'text' AND message_id IN (${sent})`, [id]);
    // Up to the last message known here, as the phone is told: one that was written since and comes with the history is new.
    const last = await this.sqliteDb.get("SELECT MAX(at) AS at FROM (SELECT MAX(sent_at) AS at FROM messages WHERE conversation_id = ?1 UNION ALL SELECT MAX(sent_at) FROM chat_removed WHERE conversation_id = ?1)", [id]);
    const draft = hide ? await this.getDraft(id) : null, upTo = last?.at || new Date().toISOString();
    // One's own messages carry this computer's time, WhatsApp's history its own: the latest ones are named too.
    const dayBefore = new Date(Date.parse(upTo) - 86_400_000).toISOString();
    const run = (sql, params = [id]) => ({ type: "run", sql, params });
    await this.sqliteDb.durably(() => this.sqliteDb.batch([
      ...["message_parts", "message_reactions", "message_receipts", "messages_fts", "pinned_messages"].map((table) => run(`DELETE FROM ${table} WHERE message_id IN (${sent})`)),
      run("DELETE FROM pending_pinned_messages WHERE conversation_id = ?"),
      run("DELETE FROM chat_removed WHERE conversation_id = ? AND provider_message_id <> '' AND sent_at < ?", [id, dayBefore]),
      run("INSERT OR IGNORE INTO chat_removed (conversation_id, provider_message_id, sent_at) SELECT conversation_id, provider_message_id, sent_at FROM messages WHERE conversation_id = ? AND is_from_self = 1 AND provider_message_id <> '' AND sent_at >= ?", [id, dayBefore]),
      run(`DELETE FROM messages WHERE id IN (${sent})`),
      ChatStorage.removedMark(id, "", upTo),
      ...also,
      ...(hide ? [run("DELETE FROM chat_drafts WHERE conversation_id = ?")] : []),
      // An empty preview, not none: a chat with none and an "@lid" address counts as never written in.
      this._conversationUpdate(id, { lastMessageId: null, lastMessagePreview: "", unreadCount: 0, mentionCount: 0, ...(hide ? { localHidden: true, draftExists: false, isPinned: false, pinnedRank: 0 } : {}) })
    ]));
    const files = ChatStorage.filesOf([...parts.map((p) => ({ blobId: p.blob_id, metadata: JSON.parse(p.metadata_json || "null") })), ...(draft?.attachments || [])]);
    return { conversation: await this.getConversation(id), files: await this.forgetUnusedFiles(files) };
  }

  async blobIsSent(id) { return Boolean(await this.sqliteDb.get("SELECT 1 AS sent FROM message_parts WHERE blob_id = ?", [id])); }

  /** Forgets a stored file nothing uses. `fileUnused`: no other entry has the same content, so the file can go. */
  async deleteUnusedBlob(id) {
    const path = (await this.sqliteDb.get("SELECT storage_path FROM chat_blobs WHERE id = ?", [id]))?.storage_path;
    const [gone] = await this.sqliteDb.batch([{ type: "run", sql: `DELETE FROM chat_blobs WHERE id = ? AND NOT EXISTS (SELECT 1 FROM message_parts WHERE blob_id = ?)
      AND NOT EXISTS (SELECT 1 FROM chat_drafts WHERE instr(attachment_drafts_json, ?) > 0)`, params: [id, id, id] }]);
    const deleted = gone.changes > 0;
    return { deleted, path, fileUnused: deleted && !(await this.sqliteDb.get("SELECT 1 AS used FROM chat_blobs WHERE storage_path = ?", [path])) };
  }

  async attachBlobToMessagePart(partId, blobId, metadata = null) {
    await this.sqliteDb.prepare(`
      UPDATE message_parts
      SET blob_id = ?, metadata_json = COALESCE(?, metadata_json)
      WHERE id = ?
    `).run([blobId, metadata ? JSON.stringify(metadata) : null, partId]);
  }

  async getMessageByProviderId(conversationId, providerMessageId) {
    if (!conversationId || !providerMessageId) return null;
    const row = await this.sqliteDb.prepare("SELECT id FROM messages WHERE conversation_id = ? AND provider_message_id = ?").get([conversationId, providerMessageId]);
    if (!row) return null;
    return this.getMessage(row.id);
  }

  async saveMessage(msg, parts = []) {
    const id = msg.id || crypto.randomUUID();
    await this.sqliteDb.batch(this._messageStatements({ ...msg, id }, parts));
    return this.getMessage(id);
  }

  /** Stores new messages, their parts and what belongs to them (`also`) in one step: all of it, or nothing. A message id that exists already is an error. */
  async saveNewMessages(entries, also = []) {
    await this.sqliteDb.batch([...entries.flatMap(({ message, parts }) => this._messageStatements(message, parts, { onlyNew: true })), ...also]);
    return Promise.all(entries.map(({ message }) => this.getMessage(message.id)));
  }

  _messageStatements(msg, parts = [], { onlyNew = false } = {}) {
    const statements = [];
    const add = (sql, params) => statements.push({ type: "run", sql, params });
    const id = msg.id;
    const now = new Date().toISOString();
    const sentAt = msg.sentAt || msg.sent_at || now;

    // 1. Insert message
    add(`
      INSERT INTO messages (
        id, conversation_id, provider_message_id, sender_identity_id, sender_contact_id,
        sender_name, is_from_self, message_type, reply_to_message_id, thread_root_message_id,
        provider_reply_id, provider_thread_id, sent_at, received_at, provider_timestamp,
        edited_at, deleted_at, local_state, failure_reason, is_forwarded, is_starred,
        mentions_self, expires_at, view_once, provider_sequence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ${onlyNew ? "" : `ON CONFLICT(id) DO UPDATE SET
        provider_message_id = COALESCE(excluded.provider_message_id, messages.provider_message_id),
        edited_at = excluded.edited_at,
        deleted_at = excluded.deleted_at,
        local_state = excluded.local_state,
        failure_reason = excluded.failure_reason,
        is_starred = excluded.is_starred,
        updated_at = excluded.updated_at`}
    `, [
      id,
      msg.conversationId || msg.conversation_id,
      msg.providerMessageId || msg.provider_message_id || null,
      msg.senderIdentityId || msg.sender_identity_id || null,
      msg.senderContactId || msg.sender_contact_id || null,
      msg.senderName || msg.sender_name || null,
      msg.isFromSelf || msg.is_from_self ? 1 : 0,
      msg.messageType || msg.message_type || "normal",
      msg.replyToMessageId || msg.reply_to_message_id || null,
      msg.threadRootMessageId || msg.thread_root_message_id || null,
      msg.providerReplyId || msg.provider_reply_id || null,
      msg.providerThreadId || msg.provider_thread_id || null,
      sentAt,
      msg.receivedAt || msg.received_at || now,
      msg.providerTimestamp || msg.provider_timestamp || null,
      msg.editedAt || msg.edited_at || null,
      msg.deletedAt || msg.deleted_at || null,
      storedState(msg.localState || msg.local_state || "received"),
      msg.failureReason || msg.failure_reason || null,
      msg.isForwarded ? 1 : 0,
      msg.isStarred ? 1 : 0,
      msg.mentionsSelf ? 1 : 0,
      msg.expiresAt || msg.expires_at || null,
      msg.viewOnce ? 1 : 0,
      msg.providerSequence || null,
      msg.createdAt || now,
      now
    ]);

    // 2. Insert message parts
    if (parts.length > 0) {
      add("DELETE FROM message_parts WHERE message_id = ?", [id]);
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        add(`
          INSERT INTO message_parts (
            id, message_id, ordinal, kind, text_content, blob_id, metadata_json,
            media_state, download_attempts, last_error_code, last_error_class
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          part.id || crypto.randomUUID(),
          id,
          part.ordinal !== undefined ? part.ordinal : i,
          part.kind || "text",
          part.textContent || part.text_content || null,
          part.blobId || part.blob_id || null,
          part.metadata ? JSON.stringify(part.metadata) : (part.metadata_json || null),
          part.mediaState || part.media_state || (part.blobId ? "available" : (part.kind && part.kind !== "text" ? "metadata_only" : null)),
          part.downloadAttempts || part.download_attempts || 0,
          part.lastErrorCode || part.last_error_code || null,
          part.lastErrorClass || part.last_error_class || null
        ]);
      }
    }

    // 3. Update conversation last_activity_at and preview
    const textPart = parts.find(p => p.kind === "text");
    let preview = "";
    if (textPart?.textContent) {
      preview = textPart.textContent;
    } else if (parts[0]) {
      const k = parts[0].kind;
      if (k === "image") preview = "📷 Photo";
      else if (k === "video") preview = "🎥 Video";
      else if (k === "audio" || k === "voice") preview = "🎤 Voice message";
      else if (k === "document") preview = `📄 ${parts[0].metadata?.originalFilename || parts[0].metadata?.fileName || "Document"}`;
      else if (k === "sticker") preview = "💟 Sticker";
      else if (k === "location") preview = `📍 ${parts[0].metadata?.name || "Location"}`;
      else if (k === "contact") preview = `👤 ${parts[0].metadata?.displayName || "Contact"}`;
      else preview = `[${k}]`;
    }
    const isIncoming = !(msg.isFromSelf || msg.is_from_self);
    const incrementUnread = msg.incrementUnread === undefined ? isIncoming : (isIncoming && Boolean(msg.incrementUnread));

    add(`
      UPDATE conversations SET
        last_message_id = CASE WHEN last_activity_at IS NULL OR ? >= last_activity_at THEN ? ELSE last_message_id END,
        last_activity_at = CASE WHEN last_activity_at IS NULL OR ? >= last_activity_at THEN ? ELSE last_activity_at END,
        last_message_preview = CASE WHEN last_activity_at IS NULL OR ? >= last_activity_at THEN ? ELSE last_message_preview END,
        unread_count = CASE WHEN ? THEN MAX(unread_count, 0) + 1 ELSE unread_count END,
        updated_at = ?
      WHERE id = ?
    `, [
      sentAt,
      id,
      sentAt,
      sentAt,
      sentAt,
      preview || "(Message)",
      incrementUnread ? 1 : 0,
      now,
      msg.conversationId || msg.conversation_id
    ]);

    // 4. Update FTS5 index
    const textContent = parts.map(p => p.textContent || p.text_content || "").filter(Boolean).join(" ");
    const fileNames = parts.map(p => p.metadata?.originalFilename || "").filter(Boolean).join(" ");
    const conversationId = msg.conversationId || msg.conversation_id;
    add(`
      INSERT INTO messages_fts (message_id, conversation_id, conversation_title, sender_name, text_content, attachment_names)
      VALUES (?, ?, COALESCE((SELECT title FROM conversations WHERE id = ?), ''), ?, ?, ?)
    `, [id, conversationId, conversationId, msg.senderName || "", textContent, fileNames]);
    return statements;
  }

  async updateMessage(id, updates) {
    const fields = [];
    const params = [];

    const fieldMap = {
      localState: "local_state",
      failureReason: "failure_reason",
      editedAt: "edited_at",
      deletedAt: "deleted_at",
      isStarred: "is_starred",
      providerMessageId: "provider_message_id"
    };

    for (const [key, dbCol] of Object.entries(fieldMap)) {
      if (updates[key] !== undefined) {
        fields.push(`${dbCol} = ?`);
        let val = updates[key];
        if (typeof val === "boolean") val = val ? 1 : 0;
        params.push(val);
      }
    }

    if (fields.length === 0) return this.getMessage(id);

    fields.push("updated_at = ?");
    params.push(new Date().toISOString());
    params.push(id);

    await this.sqliteDb.prepare(`UPDATE messages SET ${fields.join(", ")} WHERE id = ?`).run(params);
    return this.getMessage(id);
  }

  async replaceMessageText(id, text, editedAt = new Date().toISOString()) {
    const files = [...ChatStorage.CAPTIONED].map((kind) => `'${kind}'`).join(",");
    // The text of its own, else the caption that a photo, video or file carries itself.
    const existingText = await this.sqliteDb.prepare(`
      SELECT id, text_content FROM message_parts WHERE message_id = ? AND (kind = 'text' OR (kind IN (${files}) AND text_content <> '')) ORDER BY kind = 'text' DESC, ordinal ASC LIMIT 1
    `).get([id]);
    if (existingText) {
      // Older messages hold the caption twice.
      await this.sqliteDb.prepare(`UPDATE message_parts SET text_content = NULL WHERE message_id = ? AND id <> ? AND kind IN (${files}) AND text_content = ?`).run([id, existingText.id, existingText.text_content]);
      await this.sqliteDb.prepare("UPDATE message_parts SET text_content = ? WHERE id = ?").run([text, existingText.id]);
    } else {
      await this.sqliteDb.prepare(`
        INSERT INTO message_parts (id, message_id, ordinal, kind, text_content, blob_id, metadata_json)
        VALUES (?, ?, 0, 'text', ?, NULL, NULL)
      `).run([crypto.randomUUID(), id, text]);
    }
    await this.sqliteDb.prepare("UPDATE messages SET edited_at = ?, updated_at = ? WHERE id = ?").run([editedAt, editedAt || new Date().toISOString(), id]);
    const found = await this.sqliteDb.get("SELECT attachment_names FROM messages_fts WHERE message_id = ?", [id]);
    await this.sqliteDb.prepare("DELETE FROM messages_fts WHERE message_id = ?").run([id]);
    const message = await this.getMessage(id);
    const conversation = await this.getConversation(message.conversationId);
    await this.sqliteDb.prepare(`
      INSERT INTO messages_fts (message_id, conversation_id, conversation_title, sender_name, text_content, attachment_names)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run([id, message.conversationId, conversation?.title || "", message.senderName || "", text || "", found?.attachment_names || ""]);
    if (text && await this._isLastMessage(message.conversationId, id)) {
      await this.sqliteDb.prepare("UPDATE conversations SET last_message_preview = ? WHERE id = ?").run([text, message.conversationId]);
    }
    return this.getMessage(id);
  }

  /** The message with this provider key, limited to one chat source when it is known. */
  async findMessageByProviderKey(providerMessageId, sourceId = null) {
    if (!providerMessageId) return null;
    const row = sourceId
      ? await this.sqliteDb.prepare(`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE m.provider_message_id = ? AND c.source_id = ? LIMIT 1`).get([providerMessageId, sourceId])
      : await this.sqliteDb.prepare("SELECT id FROM messages WHERE provider_message_id = ? LIMIT 1").get([providerMessageId]);
    return row ? this.getMessage(row.id) : null;
  }

  /**
   * Delete for everyone (Chat usage.md, Behaviour > Deletes and edits made elsewhere): the message stays as a
   * "deleted" placeholder, its text, captions and file names leave the store and search, and a conversation whose
   * latest message it was no longer previews the old text. Returns {message, conversation} (conversation only when
   * its preview changed).
   */
  async markMessageDeleted(id, deletedAt = new Date().toISOString()) {
    await this.sqliteDb.prepare("UPDATE messages SET deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ?").run([deletedAt, deletedAt, id]);
    await this.sqliteDb.prepare("UPDATE message_parts SET text_content = NULL, metadata_json = NULL WHERE message_id = ?").run([id]);
    await this.sqliteDb.prepare("DELETE FROM messages_fts WHERE message_id = ?").run([id]);
    const message = await this.getMessage(id);
    let conversation = null;
    if (message && await this._isLastMessage(message.conversationId, id)) {
      await this.sqliteDb.prepare("UPDATE conversations SET last_message_preview = ?, updated_at = ? WHERE id = ?")
        .run([ChatStorage.DELETED_PREVIEW, deletedAt, message.conversationId]);
      conversation = await this.getConversation(message.conversationId);
    }
    return { message, conversation };
  }

  /**
   * Delete for me (Chat usage.md, Behaviour > Deletes and edits made elsewhere): the message leaves the
   * conversation with no placeholder. Returns {conversationId, conversation} (conversation only when its preview
   * pointed at this message), or null when there was no such message. `also`: statements of the same step.
   */
  async removeMessage(id, also = []) {
    const message = await this.getMessage(id);
    if (!message) return null;
    const wasLast = await this._isLastMessage(message.conversationId, id);
    await this.sqliteDb.batch([...[
      "DELETE FROM messages_fts WHERE message_id = ?",
      "DELETE FROM message_parts WHERE message_id = ?",
      "DELETE FROM message_reactions WHERE message_id = ?",
      "DELETE FROM message_receipts WHERE message_id = ?",
      "DELETE FROM pinned_messages WHERE message_id = ?",
      "DELETE FROM messages WHERE id = ?"
    ].map(sql => ({ type: "run", sql, params: [id] })), ...also]);
    let conversation = null;
    if (wasLast) {
      // The preview falls back to the newest remaining message's text, or to none.
      const prev = await this.sqliteDb.prepare(`SELECT m.id, m.deleted_at, (SELECT p.text_content FROM message_parts p
          WHERE p.message_id = m.id AND p.kind = 'text' ORDER BY p.ordinal LIMIT 1) AS text
        FROM messages m WHERE m.conversation_id = ? ORDER BY m.sent_at DESC LIMIT 1`).get([message.conversationId]);
      const preview = !prev ? null : (prev.deleted_at ? ChatStorage.DELETED_PREVIEW : (prev.text || null));
      await this.sqliteDb.prepare("UPDATE conversations SET last_message_id = ?, last_message_preview = ?, updated_at = ? WHERE id = ?")
        .run([prev?.id || null, preview, new Date().toISOString(), message.conversationId]);
      conversation = await this.getConversation(message.conversationId);
    }
    return { conversationId: message.conversationId, conversation };
  }

  async _isLastMessage(conversationId, messageId) {
    const row = await this.sqliteDb.prepare("SELECT last_message_id FROM conversations WHERE id = ?").get([conversationId]);
    return row?.last_message_id === messageId;
  }

  // --- REACTIONS ---

  async addReaction(reaction) {
    const id = reaction.id || crypto.randomUUID();
    const now = new Date().toISOString();
    // One person has one reaction on a message: a new one takes the place of the last.
    const who = reaction.identityId || reaction.identity_id || null;
    await this.sqliteDb.batch([...(who ? [{ type: "run", sql: "DELETE FROM message_reactions WHERE message_id = ? AND identity_id = ?", params: [reaction.messageId || reaction.message_id, who] }] : []), { type: "run", sql: `
      INSERT INTO message_reactions (id, message_id, identity_id, contact_id, reaction, provider_reaction_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, params: [
      id,
      reaction.messageId || reaction.message_id,
      reaction.identityId || reaction.identity_id || null,
      reaction.contactId || reaction.contact_id || null,
      reaction.reaction,
      reaction.providerReactionId || null,
      now,
      now
    ] }]);
  }

  async removeReaction(messageId, identityId, reactionText) {
    await this.sqliteDb.prepare(`
      DELETE FROM message_reactions WHERE message_id = ? AND identity_id = ? AND reaction = ?
    `).run([messageId, identityId, reactionText]);
  }

  async removeReactionsByIdentity(messageId, identityId) {
    await this.sqliteDb.prepare(`
      DELETE FROM message_reactions WHERE message_id = ? AND identity_id = ?
    `).run([messageId, identityId]);
  }

  // --- DRAFTS ---

  async getDraft(conversationId) {
    const row = await this.sqliteDb.prepare("SELECT * FROM chat_drafts WHERE conversation_id = ?").get([conversationId]);
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      text: row.text,
      replyToMessageId: row.reply_to_message_id,
      attachments: JSON.parse(row.attachment_drafts_json || "[]"),
      revision: row.revision,
      updatedAt: row.updated_at
    };
  }

  /** Writes the draft of a conversation, whatever was there; nothing written means no draft. */
  async saveDraft(conversationId, text, replyToMessageId = null, attachments = []) {
    const current = await this.getDraft(conversationId);
    return (await this.replaceDraft({ conversationId, text, replyToMessageId, attachments, revision: current?.revision || 0 })).draft;
  }

  /**
   * Writes a draft over the one with this revision (0: there was none). A draft someone else wrote since stays, and is
   * returned as { conflict: true, draft }.
   */
  async replaceDraft({ conversationId, text = "", replyToMessageId = null, attachments = [], revision = 0 }) {
    const next = this._draftRevision = Math.max(Date.now(), (this._draftRevision || 0) + 1, revision + 1);
    const files = JSON.stringify(attachments || []);
    const [, written] = await this.sqliteDb.durably(() => this.sqliteDb.batch([
      { type: "run", sql: "DELETE FROM chat_drafts WHERE conversation_id = ? AND revision = ?", params: [conversationId, revision] },
      { type: "run", sql: `INSERT INTO chat_drafts (conversation_id, text, reply_to_message_id, attachment_drafts_json, updated_at, revision)
          SELECT ?, ?, ?, ?, ?, ? WHERE ? AND NOT EXISTS (SELECT 1 FROM chat_drafts WHERE conversation_id = ?)`,
        params: [conversationId, text || "", replyToMessageId, files, new Date().toISOString(), next, text || attachments?.length ? 1 : 0, conversationId] },
      ChatStorage.draftMark(conversationId)
    ]));
    const draft = await this.getDraft(conversationId);
    if (written.changes === 1 || !draft) return { draft };
    const same = draft.text === (text || "") && JSON.stringify(draft.attachments) === files && (draft.replyToMessageId || null) === (replyToMessageId || null);
    return same ? { draft } : { conflict: true, draft };
  }

  static draftMark(conversationId) {
    return { type: "run", sql: "UPDATE conversations SET draft_exists = EXISTS (SELECT 1 FROM chat_drafts WHERE conversation_id = ?) WHERE id = ?", params: [conversationId, conversationId] };
  }

  /** The statements that end a draft with the message it became: only that text, not what was written since. */
  static draftSent(conversationId, revision) {
    return [{ type: "run", sql: "DELETE FROM chat_drafts WHERE conversation_id = ? AND revision = ?", params: [conversationId, revision] }, ChatStorage.draftMark(conversationId)];
  }

  // --- MUTATIONS ---

  async createMutation(mutation) { await this.sqliteDb.batch([ChatStorage.mutationStep(mutation)]); }

  /** The step that stores a change for the chat service, so that it can go in one with what changes here. */
  static mutationStep(mutation) {
    return { type: "run", sql: `
      INSERT INTO chat_mutations (
        id, conversation_id, message_id, operation, payload_json, state,
        attempt_count, next_attempt_at, last_error, provider_correlation_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, params: [
      mutation.id,
      mutation.conversation_id,
      mutation.message_id || null,
      mutation.operation,
      mutation.payload_json,
      mutation.state || "pending",
      mutation.attempt_count || 0,
      mutation.next_attempt_at,
      mutation.last_error || null,
      mutation.provider_correlation_id || null,
      mutation.created_at,
      mutation.updated_at
    ] };
  }

  async getNextPendingMutation(conversationId) {
    const row = await this.sqliteDb.prepare(`
      SELECT * FROM chat_mutations 
      WHERE conversation_id = ? AND state IN ('pending', 'retry') AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT 1
    `).get([conversationId, new Date().toISOString()]);
    return row || null;
  }

  /** What was under way when the last session ended is made again: these changes may be repeated. */
  async resumeInterruptedMutations() {
    await this.sqliteDb.run("UPDATE chat_mutations SET state = 'retry' WHERE state IN ('processing', 'uncertain') AND operation <> 'send'");
  }

  async getDistinctPendingMutationConversations() {
    const rows = await this.sqliteDb.prepare(`
      SELECT DISTINCT conversation_id FROM chat_mutations WHERE state IN ('pending', 'retry')
    `).all();
    return rows.map(r => r.conversation_id);
  }

  async updateMutation(id, updates) {
    const fields = [];
    const params = [];
    for (const [col, val] of Object.entries(updates)) {
      fields.push(`${col} = ?`);
      params.push(val);
    }
    params.push(id);
    await this.sqliteDb.prepare(`UPDATE chat_mutations SET ${fields.join(", ")} WHERE id = ?`).run(params);
  }

  // --- SEARCH ---

  async searchMessages(query, limit = 20) {
    const words = searchWords(query);
    if (!words.length) return [];
    const ftsQuery = words.map((word, i) => `"${word}"${i === words.length - 1 ? "*" : ""}`).join(" ");
    const rows = await this.sqliteDb.prepare(`
      SELECT fts.message_id, m.conversation_id, COALESCE(c.title, fts.conversation_title) AS conversation_title, fts.sender_name, fts.text_content,
             fts.attachment_names, m.sent_at, m.is_from_self, m.local_state
      FROM messages_fts fts
      JOIN messages m ON fts.message_id = m.id
      LEFT JOIN conversations c ON c.id = m.conversation_id
      WHERE messages_fts MATCH ? AND COALESCE(c.local_hidden, 0) = 0
      ORDER BY rank
      LIMIT ?
    `).all([ftsQuery, limit * 10]);

    // The index leaves out the vowel signs of Tamil and Hindi, so it also finds other words with the same letters.
    const said = (r) => searchForm(`${r.text_content || ""} ${r.conversation_title || ""} ${r.sender_name || ""} ${r.attachment_names || ""}`);
    const signed = words.filter((word) => /[\p{Mc}\p{Mn}]/u.test(word)).map(searchForm);
    return rows.filter((r) => { const text = signed.length ? said(r) : ""; return signed.every((word) => text.includes(word)); }).slice(0, limit).map(r => ({
      messageId: r.message_id,
      conversationId: r.conversation_id,
      conversationTitle: r.conversation_title,
      senderName: r.sender_name,
      textContent: r.text_content,
      sentAt: r.sent_at,
      isFromSelf: Boolean(r.is_from_self)
    }));
  }

  // Confirmed live 2026-08-27, user's own words: "it must search and
  // filter against the entire dataset... client needs all data to at
  // least filter and search." searchMessages above only matches message
  // CONTENT via FTS -- a conversation whose messages haven't backfilled
  // yet (see the placeholder-resend queue in bridge-server.js; a real
  // WhatsApp account can have hundreds of conversations still trickling
  // in) is invisible to search even when its name is an exact match,
  // since the conversation's title itself was always fully synced from
  // WhatsApp's chat-list metadata regardless of message-content status.
  // This is a plain LIKE scan, not FTS, but conversation counts (hundreds,
  // not the millions FTS exists for) make that a non-issue.
  async searchConversationsByTitle(query, limit = 20) {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const rows = await this.sqliteDb.prepare(`
      SELECT id, title, last_activity_at, last_message_preview
      FROM conversations
      WHERE local_hidden = 0 AND title LIKE ? ESCAPE '\\'
      ORDER BY COALESCE(last_activity_at, '1970-01-01') DESC
      LIMIT ?
    `).all([`%${cleanQuery.replace(/[%_\\]/g, m => `\\${m}`)}%`, limit]);

    return rows.map(r => ({
      messageId: null,
      conversationId: r.id,
      conversationTitle: r.title,
      senderName: null,
      textContent: r.last_message_preview || null,
      sentAt: r.last_activity_at,
      isFromSelf: false
    }));
  }

  // --- FORMATTERS ---

  _formatConversation(r) {
    return {
      id: r.id,
      sourceId: r.source_id,
      providerConversationId: r.provider_conversation_id,
      kind: r.kind,
      title: r.title,
      topic: r.topic,
      avatarBlobId: r.avatar_blob_id,
      contactId: r.contact_id,
      mergedInto: r.merged_into || null,
      createdByIdentityId: r.created_by_identity_id,
      isArchived: Boolean(r.is_archived),
      isMuted: mutedNow(r.is_muted, muteEnd(r.mute_until)),
      muteUntil: mutedNow(r.is_muted, muteEnd(r.mute_until)) ? muteEnd(r.mute_until) : null,
      isPinned: Boolean(r.is_pinned),
      pinnedRank: r.pinned_rank,
      isBlocked: Boolean(r.is_blocked),
      localHidden: Boolean(r.local_hidden),
      lastMessageId: r.last_message_id,
      lastActivityAt: r.last_activity_at,
      lastMessagePreview: r.last_message_preview,
      unreadCount: Math.max(0, r.unread_count || 0),
      markedUnread: r.unread_count < 0,
      mentionCount: r.mention_count || 0,
      draftExists: Boolean(r.draft_exists),
      securityMode: r.security_mode,
      capabilities: JSON.parse(r.capabilities_json || "{}"),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  /** The files that can carry a text of their own. */
  static CAPTIONED = new Set(["image", "video", "document", "file", "audio", "voice", "sticker"]);

  _formatMessage(m, allParts = [], reactions = [], outboxRow = null) {
    const textPart = allParts.find(p => p.kind === "text"), outbox = outboxView(outboxRow);
    // A caption is stored as the message's text and, in older messages, with the file too: it is said once.
    const parts = allParts.map((p) => (textPart?.textContent && p.textContent === textPart.textContent && ChatStorage.CAPTIONED.has(p.kind) ? { ...p, textContent: null } : p));
    return {
      id: m.id,
      conversationId: m.conversation_id,
      providerMessageId: m.provider_message_id,
      senderId: m.sender_identity_id || m.sender_contact_id || (m.is_from_self ? "me" : "contact"),
      senderIdentityId: m.sender_identity_id,
      senderContactId: m.sender_contact_id,
      senderName: m.sender_name,
      text: textPart?.textContent || "",
      isFromSelf: Boolean(m.is_from_self),
      messageType: m.message_type,
      replyToMessageId: m.reply_to_message_id,
      threadRootMessageId: m.thread_root_message_id,
      sentAt: m.sent_at,
      receivedAt: m.received_at,
      editedAt: m.edited_at,
      deletedAt: m.deleted_at,
      localState: outbox?.status || m.local_state,
      failureReason: m.failure_reason,
      outbox,
      isForwarded: Boolean(m.is_forwarded),
      isStarred: Boolean(m.is_starred),
      mentionsSelf: Boolean(m.mentions_self),
      parts,
      reactions,
      createdAt: m.created_at,
      updatedAt: m.updated_at
    };
  }

  // --- HISTORY SYNC STATE ---

  async saveHistorySyncState({ accountId, syncType, chunkOrder, isLatest, progress, status }) {
    const now = new Date().toISOString();
    await this.sqliteDb.prepare(`
      INSERT INTO whatsapp_history_sync_state (account_id, sync_type, chunk_order, is_latest, progress, status, last_event_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, sync_type) DO UPDATE SET
        chunk_order = excluded.chunk_order,
        is_latest = excluded.is_latest,
        progress = excluded.progress,
        status = excluded.status,
        last_event_at = excluded.last_event_at
    `).run([
      accountId,
      syncType,
      chunkOrder || 0,
      isLatest ? 1 : 0,
      progress || 0,
      status || "syncing",
      now
    ]);
  }

  async getHistorySyncState(accountId) {
    const rows = await this.sqliteDb.prepare(`
      SELECT * FROM whatsapp_history_sync_state WHERE account_id = ?
    `).all([accountId]);
    return (rows || []).map(r => ({
      accountId: r.account_id,
      syncType: r.sync_type,
      chunkOrder: r.chunk_order,
      isLatest: Boolean(r.is_latest),
      progress: r.progress,
      status: r.status,
      lastEventAt: r.last_event_at
    }));
  }

  // --- ATTACHMENT / PART MEDIA STATE ---

  async setMessagePartMetadata(partId, metadata) {
    await this.sqliteDb.prepare("UPDATE message_parts SET metadata_json = ? WHERE id = ?")
      .run([JSON.stringify(metadata || {}), partId]);
  }

  async updateMessagePartMediaState(partId, options = {}) {
    const mediaState = options.mediaState || options.media_state || null;
    const downloadAttempts = options.downloadAttempts !== undefined ? options.downloadAttempts : (options.download_attempts !== undefined ? options.download_attempts : null);
    const lastErrorCode = options.lastErrorCode || options.last_error_code || options.errorCode || options.error_code || null;
    const lastErrorClass = options.lastErrorClass || options.last_error_class || options.errorClass || options.error_class || null;
    const nextRetryAt = options.nextRetryAt || options.next_retry_at || null;

    await this.sqliteDb.prepare(`
      UPDATE message_parts SET
        media_state = COALESCE(?, media_state),
        download_attempts = COALESCE(?, download_attempts),
        last_error_code = COALESCE(?, last_error_code),
        last_error_class = COALESCE(?, last_error_class),
        next_retry_at = ?
      WHERE id = ?
    `).run([
      mediaState,
      downloadAttempts,
      lastErrorCode ? String(lastErrorCode) : null,
      lastErrorClass,
      nextRetryAt,
      partId
    ]);
  }

  // --- PINNED MESSAGES ---

  async getPinnedMessages(conversationId) {
    const rows = await this.sqliteDb.prepare(`
      SELECT p.conversation_id, p.message_id, p.provider_message_id, p.pinned_by_identity_id, p.pinned_at, p.expires_at,
             m.sender_name, m.sent_at, m.message_type
      FROM pinned_messages p
      LEFT JOIN messages m ON m.id = p.message_id
      WHERE p.conversation_id = ?
      ORDER BY p.pinned_at DESC
    `).all([conversationId]);
    return rows.map(r => ({
      conversationId: r.conversation_id,
      messageId: r.message_id,
      providerMessageId: r.provider_message_id,
      pinnedByIdentityId: r.pinned_by_identity_id,
      pinnedAt: r.pinned_at,
      expiresAt: r.expires_at,
      senderName: r.sender_name,
      sentAt: r.sent_at,
      messageType: r.message_type
    }));
  }

  async getPendingPinnedMessages(conversationId) {
    const rows = await this.sqliteDb.prepare(`
      SELECT * FROM pending_pinned_messages
      WHERE conversation_id = ?
      ORDER BY pinned_at DESC
    `).all([conversationId]);
    return rows.map(r => ({
      conversationId: r.conversation_id,
      providerMessageId: r.provider_message_id,
      pinnedByIdentityId: r.pinned_by_identity_id,
      pinnedAt: r.pinned_at,
      expiresAt: r.expires_at,
      createdAt: r.created_at
    }));
  }

  async pinMessage(conversationId, messageId, providerMessageId = null, pinnedByIdentityId = null, pinnedAt = null, expiresAt = null) {
    const now = (typeof pinnedAt === "string" ? pinnedAt : null) || new Date().toISOString();
    let msg = null;
    if (messageId) {
      msg = await this.getMessage(messageId);
    }
    if (!msg && (providerMessageId || messageId)) {
      msg = await this.getMessageByProviderId(conversationId, providerMessageId || messageId);
    }

    if (msg) {
      await this.sqliteDb.prepare(`
        INSERT INTO pinned_messages (conversation_id, message_id, provider_message_id, pinned_by_identity_id, pinned_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, message_id) DO UPDATE SET
          pinned_at = excluded.pinned_at,
          expires_at = excluded.expires_at
      `).run([conversationId, msg.id, msg.providerMessageId || providerMessageId, pinnedByIdentityId, now, expiresAt]);
    } else {
      const pId = providerMessageId || messageId;
      await this.sqliteDb.prepare(`
        INSERT INTO pending_pinned_messages (conversation_id, provider_message_id, pinned_by_identity_id, pinned_at, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, provider_message_id) DO UPDATE SET
          pinned_at = excluded.pinned_at,
          expires_at = excluded.expires_at
      `).run([conversationId, pId, pinnedByIdentityId, now, expiresAt, now]);
    }
  }

  async unpinMessage(conversationId, messageIdOrProviderId) {
    await this.sqliteDb.prepare(`
      DELETE FROM pinned_messages
      WHERE conversation_id = ? AND (message_id = ? OR provider_message_id = ?)
    `).run([conversationId, messageIdOrProviderId, messageIdOrProviderId]);

    await this.sqliteDb.prepare(`
      DELETE FROM pending_pinned_messages
      WHERE conversation_id = ? AND provider_message_id = ?
    `).run([conversationId, messageIdOrProviderId]);
  }

  async reconcilePendingPins(conversationId, messageId, providerMessageId) {
    if (!providerMessageId) return;
    const pending = await this.sqliteDb.prepare(`
      SELECT * FROM pending_pinned_messages
      WHERE conversation_id = ? AND provider_message_id = ?
    `).get([conversationId, providerMessageId]);

    if (pending) {
      await this.sqliteDb.prepare(`
        INSERT INTO pinned_messages (conversation_id, message_id, provider_message_id, pinned_by_identity_id, pinned_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, message_id) DO UPDATE SET
          pinned_at = excluded.pinned_at,
          expires_at = excluded.expires_at
      `).run([conversationId, messageId, providerMessageId, pending.pinned_by_identity_id, pending.pinned_at, pending.expires_at]);

      await this.sqliteDb.prepare(`
        DELETE FROM pending_pinned_messages
        WHERE conversation_id = ? AND provider_message_id = ?
      `).run([conversationId, providerMessageId]);
    }
  }

  // Fold `loserId` into `keeperId`: move messages/parts/pins, sum unread,
  // keep the better title, then hide the loser. Idempotent-ish: a message
  // that already exists in the keeper (same provider_message_id) is dropped
  // from the loser rather than duplicated.
  async mergeConversations(keeperId, loserId) {
    if (!keeperId || !loserId || keeperId === loserId) return { merged: 0 };
    const keeper = await this.getConversation(keeperId);
    const loser = await this.getConversation(loserId);
    if (!keeper || !loser) return { merged: 0 };

    const keeperProv = await this.sqliteDb.prepare(
      "SELECT provider_message_id FROM messages WHERE conversation_id = ? AND provider_message_id IS NOT NULL"
    ).all([keeperId]);
    const have = new Set(keeperProv.map(r => r.provider_message_id));

    const loserMsgs = await this.sqliteDb.prepare("SELECT id, provider_message_id FROM messages WHERE conversation_id = ?").all([loserId]);
    // All of it or nothing: a session that ends halfway leaves both conversations whole.
    const steps = [], run = (sql, params) => steps.push({ type: "run", sql, params });
    let moved = 0;
    for (const m of loserMsgs) {
      if (m.provider_message_id && have.has(m.provider_message_id)) {
        // The other conversation has it from the provider, so an unsent copy here did arrive.
        run("DELETE FROM chat_outbox WHERE message_id = ?", [m.id]);
        run("DELETE FROM messages WHERE id = ?", [m.id]);
      } else moved++;
    }
    run("UPDATE messages SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);
    run("UPDATE OR IGNORE pinned_messages SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);
    run("UPDATE OR IGNORE pending_pinned_messages SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);

    const updates = {
      unreadCount: keeper.unreadCount + loser.unreadCount || (keeper.markedUnread || loser.markedUnread ? -1 : 0),
      localHidden: false
    };
    // Prefer a real (non-placeholder) title / a real avatar from either side.
    const { isPlaceholderTitle } = await import("../contacts/PhoneIdentity.js");
    if (isPlaceholderTitle(keeper.title) && !isPlaceholderTitle(loser.title)) updates.title = loser.title;
    if (!keeper.avatarBlobId && loser.avatarBlobId) updates.avatarBlobId = loser.avatarBlobId;
    if (!keeper.contactId && loser.contactId) updates.contactId = loser.contactId;
    if (loser.isPinned && !keeper.isPinned) { updates.isPinned = true; updates.pinnedRank = loser.pinnedRank || Date.now(); }
    const latest = await this.sqliteDb.get("SELECT MAX(sent_at) AS m FROM messages WHERE conversation_id IN (?, ?)", [keeperId, loserId]);
    if (latest?.m) updates.lastActivityAt = latest.m;
    steps.push(this._conversationUpdate(keeperId, updates));

    // What waits or is half-written goes along, and a window that still shows the loser is led to the keeper.
    const [mine, theirs] = [await this.getDraft(keeperId), await this.getDraft(loserId)];
    if (theirs) {
      const next = this._draftRevision = Math.max(Date.now(), (this._draftRevision || 0) + 1, (mine?.revision || 0) + 1);
      run("DELETE FROM chat_drafts WHERE conversation_id IN (?, ?)", [keeperId, loserId]);
      run("INSERT INTO chat_drafts (conversation_id, text, reply_to_message_id, attachment_drafts_json, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)",
        [keeperId, [...new Set([mine?.text, theirs.text])].filter(Boolean).join("\n"), mine?.replyToMessageId || theirs.replyToMessageId || null, JSON.stringify([...(mine?.attachments || []), ...theirs.attachments]), new Date().toISOString(), next]);
      steps.push(ChatStorage.draftMark(keeperId));
    }
    run("UPDATE chat_outbox SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);
    run("UPDATE chat_mutations SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);
    run("UPDATE OR IGNORE chat_removed SET conversation_id = ? WHERE conversation_id = ?", [keeperId, loserId]);
    run("DELETE FROM chat_removed WHERE conversation_id = ?", [loserId]);
    run("UPDATE conversations SET merged_into = ? WHERE merged_into = ?", [keeperId, loserId]);
    // Hide the loser and free its unique provider id so a future event can't
    // recreate a colliding row.
    run("UPDATE conversations SET local_hidden = 1, draft_exists = 0, merged_into = ?, provider_conversation_id = ? WHERE id = ?", [keeperId, `merged:${loser.providerConversationId}:${loserId}`, loserId]);
    await this.sqliteDb.batch(steps);
    return { merged: moved, keeperId, loserId };
  }

  async close() {
    try {
      this.sqliteDb?.close?.();
    } catch {}
  }
}
