import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ContactsSqliteDatabase } from "./ContactsSqliteDatabase.js";

export class ContactsStorage extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.sqliteDb = new ContactsSqliteDatabase(options);
    this.baseDir = this.sqliteDb.baseDir;
    this.dbPath = this.sqliteDb.dbPath;
    this.blobsDir = this.sqliteDb.blobsDir;
    this.photosDir = this.sqliteDb.photosDir;
    this.thumbnailsDir = this.sqliteDb.thumbnailsDir;

    // In-memory active cache
    this.sources = new Map();         // sourceId -> source
    this.rawContacts = new Map();     // rawContactId -> rawContact; with deletedAt: deleted here, kept so a sync does not bring it back
    this.contactData = new Map();     // dataId -> dataItem
    this.contacts = new Map();        // contactId -> aggregateContact
    this.members = new Map();         // contactId -> Set<rawContactId>
    this.aggregationRules = new Map();// "rawA:rawB" -> rule
    this.redirects = new Map();       // oldId -> newId
    this.changes = new Map();         // rawContactId -> change that still has to reach the account (ContactOutbox)
    this.sourceState = new Map();     // sourceId -> what ContactLossGuard keeps about it
    this.lists = new Map();           // listId -> list
    this.listMembers = new Map();     // listId -> Set<contactId>
  }

  async init() {
    await this.sqliteDb.init();
    await this.loadFromSqlite();
  }

  async loadFromSqlite() {
    this.sources.clear();
    this.rawContacts.clear();
    this.contactData.clear();
    this.contacts.clear();
    this.members.clear();
    this.aggregationRules.clear();
    this.redirects.clear();
    this.changes.clear();
    this.sourceState.clear();
    this.lists.clear();
    this.listMembers.clear();

    const sources = await this.sqliteDb.prepare("SELECT * FROM contact_sources").all() || [];
    sources.forEach(s => {
      this.sources.set(s.id, {
        id: s.id,
        accountId: s.account_id,
        providerType: s.provider_type,
        providerSourceId: s.provider_source_id,
        displayName: s.display_name,
        enabled: Boolean(s.enabled),
        paused: Boolean(s.paused),
        syncStatus: s.sync_status,
        stableSyncCursor: s.stable_sync_cursor,
        lastSyncAt: s.last_sync_at,
        lastSuccessAt: s.last_success_at,
        lastError: s.last_error,
        createdAt: s.created_at,
        updatedAt: s.updated_at
      });
    });

    const raws = await this.sqliteDb.prepare("SELECT * FROM raw_contacts").all() || [];
    raws.forEach(r => {
      this.rawContacts.set(r.id, {
        id: r.id,
        sourceId: r.source_id,
        providerContactId: r.provider_contact_id,
        providerEtag: r.provider_etag,
        providerUpdatedAt: r.provider_updated_at,
        syncGeneration: r.sync_generation,
        payloadHash: r.payload_hash,
        deletedAt: r.deleted_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      });
    });

    const dataItems = await this.sqliteDb.prepare("SELECT * FROM contact_data").all() || [];
    dataItems.forEach(d => {
      this.contactData.set(d.id, {
        id: d.id,
        rawContactId: d.raw_contact_id,
        kind: d.kind,
        label: d.label,
        valueText: d.value_text,
        valueNormalized: d.value_normalized,
        valueJson: d.value_json ? JSON.parse(d.value_json) : null,
        isPrimary: d.is_primary,
        ordinal: d.ordinal,
        createdAt: d.created_at,
        updatedAt: d.updated_at
      });
    });

    const contacts = await this.sqliteDb.prepare("SELECT * FROM contacts").all() || [];
    contacts.forEach(c => {
      this.contacts.set(c.id, {
        id: c.id,
        displayName: c.display_name,
        sortName: c.sort_name,
        photoBlobId: c.photo_blob_id,
        starred: c.starred,
        favoriteRank: c.favorite_rank,
        status: c.status,
        lastInteractionAt: c.last_interaction_at,
        interactionCount: c.interaction_count,
        createdAt: c.created_at,
        updatedAt: c.updated_at
      });
    });

    const members = await this.sqliteDb.prepare("SELECT * FROM contact_members").all() || [];
    members.forEach(m => {
      if (!this.members.has(m.contact_id)) this.members.set(m.contact_id, new Set());
      this.members.get(m.contact_id).add(m.raw_contact_id);
    });

    const rules = await this.sqliteDb.prepare("SELECT * FROM aggregation_rules").all() || [];
    rules.forEach(r => {
      this.aggregationRules.set(`${r.raw_contact_a}::${r.raw_contact_b}`, r.rule);
    });

    const redirects = await this.sqliteDb.prepare("SELECT * FROM contact_redirects").all() || [];
    redirects.forEach(r => {
      this.redirects.set(r.old_contact_id, r.new_contact_id);
    });

    const changes = await this.sqliteDb.prepare("SELECT * FROM contact_changes").all() || [];
    changes.forEach(row => {
      try { this.changes.set(row.raw_contact_id, JSON.parse(row.change_json)); }
      catch (error) { this.log?.warn?.("A stored contact change is unreadable", { error: error?.message }); }
    });

    const states = await this.sqliteDb.prepare("SELECT * FROM contact_source_state").all() || [];
    states.forEach(row => {
      try { this.sourceState.set(row.source_id, JSON.parse(row.state_json)); }
      catch (error) { this.log?.warn?.("The stored state of a contact source is unreadable", { error: error?.message }); }
    });

    const lists = await this.sqliteDb.prepare("SELECT * FROM contact_lists").all() || [];
    lists.forEach(l => {
      this.lists.set(l.id, {
        id: l.id,
        name: l.name,
        icon: l.icon,
        color: l.color,
        createdAt: l.created_at,
        updatedAt: l.updated_at
      });
      if (!this.listMembers.has(l.id)) this.listMembers.set(l.id, new Set());
    });

    const listMembers = await this.sqliteDb.prepare("SELECT * FROM contact_list_members").all() || [];
    listMembers.forEach(lm => {
      if (!this.listMembers.has(lm.list_id)) this.listMembers.set(lm.list_id, new Set());
      this.listMembers.get(lm.list_id).add(lm.contact_id);
    });
  }

  // flushToSqlite() is a FULL rewrite of ~8 tables (DELETE ALL + reinsert
  // every row + FTS rebuild) -- for a WhatsApp account's ~1700 contacts that
  // used to be 1-4s of SYNCHRONOUS SQLite pinning the event loop (confirmed
  // 2026-09-02 via live CPU profiling as the actual cause of multi-second
  // freezes affecting every surface -- panel, dock, launcher, context menus
  // -- simultaneously). Now built as a single operations array sent once to
  // ContactsSqliteDatabase.batch(), which runs it as one worker-thread
  // transaction -- all the SQLite work happens off the main thread. save()
  // is called ~15x during a single sync; coalesce into one flush, 300ms
  // after the last mutation. Callers never await save().
  save() {
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flushToSqlite().catch(e => this._log?.warn?.("contacts flush failed", { error: e?.message }));
    }, 300);
    this._flushTimer?.unref?.();
  }

  // Explicit flush for shutdown / callers that must know the data is
  // durable before returning -- MUST be awaited by its callers now that
  // it's a real async operation, not a synchronous call.
  async flushNow() {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    await this.flushToSqlite();
  }

  async flushToSqlite() {
    if (!this.sqliteDb?.sqlite) return;
    try {
      const now = new Date().toISOString();
      const ops = [];

      // 1. Flush Sources (what is no longer in memory was removed, and goes from the file too)
      ops.push({ type: "exec", sql: "DELETE FROM contact_sources;" });
      for (const s of this.sources.values()) {
        ops.push({
          type: "run",
          sql: `INSERT OR REPLACE INTO contact_sources
            (id, account_id, provider_type, provider_source_id, display_name, enabled, paused, sync_status, stable_sync_cursor, last_sync_at, last_success_at, last_error, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            s.id, s.accountId || null, s.providerType, s.providerSourceId || s.id,
            s.displayName, s.enabled ? 1 : 0, s.paused ? 1 : 0, s.syncStatus || "healthy",
            s.stableSyncCursor || null, s.lastSyncAt || null, s.lastSuccessAt || null,
            s.lastError || null, s.createdAt || now, s.updatedAt || now
          ]
        });
      }

      // 2. Flush Raw Contacts
      ops.push({ type: "exec", sql: "DELETE FROM raw_contacts;" });
      for (const r of this.rawContacts.values()) {
        ops.push({
          type: "run",
          sql: `INSERT OR REPLACE INTO raw_contacts
            (id, source_id, provider_contact_id, provider_etag, provider_updated_at, sync_generation, payload_hash, deleted_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            r.id, r.sourceId, r.providerContactId || r.id, r.providerEtag || null,
            r.providerUpdatedAt || null, r.syncGeneration || 1, r.payloadHash || null,
            r.deletedAt || null, r.createdAt || now, r.updatedAt || now
          ]
        });
      }

      // 3. Flush Contact Data
      ops.push({ type: "exec", sql: "DELETE FROM contact_data;" });
      for (const d of this.contactData.values()) {
        ops.push({
          type: "run",
          sql: `INSERT INTO contact_data
            (id, raw_contact_id, kind, label, value_text, value_normalized, value_json, is_primary, ordinal, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            d.id, d.rawContactId, d.kind, d.label || null, d.valueText,
            d.valueNormalized || null, d.valueJson ? JSON.stringify(d.valueJson) : null,
            d.isPrimary ? 1 : 0, d.ordinal || 0, d.createdAt || now, d.updatedAt || now
          ]
        });
      }

      // 4. Flush Aggregate Contacts
      ops.push({ type: "exec", sql: "DELETE FROM contacts;" });
      for (const c of this.contacts.values()) {
        ops.push({
          type: "run",
          sql: `INSERT INTO contacts
            (id, display_name, sort_name, photo_blob_id, starred, favorite_rank, status, last_interaction_at, interaction_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            c.id, c.displayName, c.sortName || c.displayName.toLowerCase(),
            c.photoBlobId || null, c.starred ? 1 : 0, c.favoriteRank || 0,
            c.status || "active", c.lastInteractionAt || null,
            c.interactionCount || 0, c.createdAt || now, c.updatedAt || now
          ]
        });
      }

      // 5. Flush Members
      ops.push({ type: "exec", sql: "DELETE FROM contact_members;" });
      for (const [cId, memberSet] of this.members) {
        for (const rId of memberSet) {
          ops.push({
            type: "run",
            sql: "INSERT INTO contact_members (contact_id, raw_contact_id, link_type, confidence, created_at) VALUES (?, ?, ?, ?, ?)",
            params: [cId, rId, "automatic", 1.0, now]
          });
        }
      }

      // 6. Flush Rules & Redirects
      ops.push({ type: "exec", sql: "DELETE FROM aggregation_rules;" });
      for (const [key, rule] of this.aggregationRules) {
        const [a, b] = key.split("::");
        if (a && b) {
          ops.push({
            type: "run",
            sql: "INSERT INTO aggregation_rules (raw_contact_a, raw_contact_b, rule, created_at) VALUES (?, ?, ?, ?)",
            params: [a, b, rule, now]
          });
        }
      }

      // 6b. Redirects: a merged-away id must keep resolving to its survivor after a restart. Rewritten inside the same
      // transactional batch as everything else, so a failed flush leaves the previous durable set untouched.
      ops.push({ type: "exec", sql: "DELETE FROM contact_redirects;" });
      for (const [oldId, newId] of this.redirects) {
        if (!oldId || !newId || oldId === newId) continue;
        ops.push({
          type: "run",
          sql: "INSERT INTO contact_redirects (old_contact_id, new_contact_id, created_at) VALUES (?, ?, ?)",
          params: [oldId, newId, now]
        });
      }

      // 6c. In the same transaction as the values they are about
      ops.push({ type: "exec", sql: "DELETE FROM contact_changes;" });
      for (const [rawId, change] of this.changes) {
        ops.push({ type: "run", sql: "INSERT INTO contact_changes (raw_contact_id, change_json) VALUES (?, ?)", params: [rawId, JSON.stringify(change)] });
      }

      ops.push({ type: "exec", sql: "DELETE FROM contact_source_state;" });
      for (const [sourceId, state] of this.sourceState) {
        ops.push({ type: "run", sql: "INSERT INTO contact_source_state (source_id, state_json) VALUES (?, ?)", params: [sourceId, JSON.stringify(state)] });
      }

      // 7. Flush Lists
      for (const l of this.lists.values()) {
        ops.push({
          type: "run",
          sql: "INSERT OR REPLACE INTO contact_lists (id, name, icon, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          params: [l.id, l.name, l.icon, l.color, l.createdAt || now, l.updatedAt || now]
        });
      }

      ops.push({ type: "exec", sql: "DELETE FROM contact_list_members;" });
      for (const [lId, cIds] of this.listMembers) {
        for (const cId of cIds) {
          if (!this.contacts.has(cId)) continue;   // the contact is gone; one such row would undo the whole flush
          ops.push({
            type: "run",
            sql: "INSERT INTO contact_list_members (list_id, contact_id, created_at) VALUES (?, ?, ?)",
            params: [lId, cId, now]
          });
        }
      }

      // 8. Rebuild FTS index, only if the table exists (FTS5 may not be
      // available -- ContactsSqliteDatabase._migrateSchema() creates it
      // best-effort). A batch is one worker-side transaction: including a
      // DELETE/INSERT against a table that doesn't exist would fail and
      // roll back the ENTIRE flush, not just the FTS part, so check first.
      const ftsExists = await this.sqliteDb.get(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='contacts_fts'"
      ).catch(() => null);
      if (ftsExists) {
        ops.push({ type: "exec", sql: "DELETE FROM contacts_fts;" });
        for (const c of this.contacts.values()) {
          const phones = (c.phones || []).map(p => p.value).join(" ");
          const emails = (c.emails || []).map(e => e.value).join(" ");
          const orgs = (c.organizations || []).map(o => `${o.name} ${o.title || ""}`).join(" ");
          const notes = (c.notes || []).map(n => n.text).join(" ");
          ops.push({
            type: "run",
            sql: "INSERT INTO contacts_fts (contact_id, display_name, phones, emails, organizations, notes) VALUES (?, ?, ?, ?, ?, ?)",
            params: [c.id, c.displayName, phones, emails, orgs, notes]
          });
        }
      }

      await this.sqliteDb.batch(ops);
    } catch (err) {
      this.log.error("Failed to flush to SQLite:", err.message);
      throw err;
    }
  }
}
