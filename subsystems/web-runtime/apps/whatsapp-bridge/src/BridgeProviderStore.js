import fs from "fs";
import path from "path";
import crypto from "crypto";
import { createRequire } from "node:module";
import { proto } from "@whiskeysockets/baileys";

// Node has no `require` in a module; each engine has its own SQLite, loaded when it is the one running.
const require = createRequire(import.meta.url);

/**
 * BridgeProviderStore
 * Local durable SQLite store for WhatsApp protocol state:
 * - Lossless WAMessage protobuf serialization (for getMessage, retries, media downloads)
 * - Conversation history pagination anchors (for restart-safe fetchMessageHistory)
 * - Contact and profile picture metadata cache
 */
export class BridgeProviderStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.dbPath = path.join(stateDir, "provider_store.db");
    this.isBun = typeof Bun !== "undefined" || Boolean(globalThis.Bun);
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 }); // sync-once: bridge process construction, not the session server
    if (this.isBun) {
      const { Database } = require("bun:sqlite");
      this.db = new Database(this.dbPath);
    } else {
      const { DatabaseSync } = require("node:sqlite");
      this.db = new DatabaseSync(this.dbPath);
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this._createTables();
  }

  async init() {
    return this;
  }

  getHistoryAnchor(conversationId) {
    return this.getOldestAnchor(conversationId);
  }

  _createTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS raw_envelopes (
        key_hash TEXT PRIMARY KEY,
        remote_jid TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,
        from_me INTEGER NOT NULL DEFAULT 0,
        participant TEXT,
        timestamp INTEGER NOT NULL,
        protobuf_blob BLOB NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_raw_jid_ts ON raw_envelopes (remote_jid, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_raw_msg_id ON raw_envelopes (provider_message_id);

      CREATE TABLE IF NOT EXISTS history_anchors (
        conversation_id TEXT PRIMARY KEY,
        oldest_key_hash TEXT NOT NULL,
        oldest_timestamp INTEGER NOT NULL,
        is_exhausted INTEGER NOT NULL DEFAULT 0,
        last_requested_at TEXT
      );

      CREATE TABLE IF NOT EXISTS contacts_meta (
        jid TEXT PRIMARY KEY,
        name TEXT,
        notify TEXT,
        verified_name TEXT,
        phone TEXT,
        photo_url TEXT,
        photo_confirmed_no_photo INTEGER DEFAULT 0,
        photo_checked_at TEXT,
        updated_at TEXT NOT NULL
      );

      -- Durable LID <-> PN identity map. Populated from history lidPnMappings
      -- and lid-mapping.update events. Survives restart so realtime @lid
      -- messages canonicalize to the same conversation as PN history.
      CREATE TABLE IF NOT EXISTS jid_map (
        lid TEXT PRIMARY KEY,
        pn  TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jid_map_pn ON jid_map (pn);
    `);
  }

  saveJidMapping(lid, pn) {
    if (!lid || !pn || typeof lid !== "string" || typeof pn !== "string") return;
    if (!lid.endsWith("@lid")) return;
    try {
      this.db.prepare(`
        INSERT INTO jid_map (lid, pn, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn, updated_at = excluded.updated_at
      `).run(lid, pn, new Date().toISOString());
    } catch {}
  }

  loadJidMap() {
    const lidToPn = new Map();
    const pnToLid = new Map();
    try {
      for (const row of this.db.prepare("SELECT lid, pn FROM jid_map").all()) {
        lidToPn.set(row.lid, row.pn);
        pnToLid.set(row.pn, row.lid);
      }
    } catch {}
    return { lidToPn, pnToLid };
  }

  computeKeyHash(key) {
    if (!key) return null;
    const remoteJid = key.remoteJid || "";
    const id = key.id || "";
    const fromMe = key.fromMe ? "1" : "0";
    const participant = key.participant || "";
    return crypto.createHash("sha256").update(`${remoteJid}:${id}:${fromMe}:${participant}`).digest("hex");
  }

  saveRawMessage(msg) {
    if (!msg || !msg.key) return null;
    const keyHash = this.computeKeyHash(msg.key);
    if (!keyHash) return null;

    try {
      const encoded = proto.WebMessageInfo.encode(msg).finish();
      const remoteJid = msg.key.remoteJid || "";
      const providerMsgId = msg.key.id || "";
      const fromMe = msg.key.fromMe ? 1 : 0;
      const participant = msg.key.participant || null;
      const ts = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
      const now = new Date().toISOString();

      if (this.isBun) {
        const stmt = this.db.prepare(`
          INSERT INTO raw_envelopes (key_hash, remote_jid, provider_message_id, from_me, participant, timestamp, protobuf_blob, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key_hash) DO UPDATE SET
            protobuf_blob = excluded.protobuf_blob,
            timestamp = excluded.timestamp
        `);
        stmt.run(keyHash, remoteJid, providerMsgId, fromMe, participant, ts, encoded, now);
      } else {
        const stmt = this.db.prepare(`
          INSERT INTO raw_envelopes (key_hash, remote_jid, provider_message_id, from_me, participant, timestamp, protobuf_blob, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key_hash) DO UPDATE SET
            protobuf_blob = excluded.protobuf_blob,
            timestamp = excluded.timestamp
        `);
        stmt.run(keyHash, remoteJid, providerMsgId, fromMe, participant, ts, encoded, now);
      }

      // Update history anchor if this message is older than the current anchor
      if (remoteJid && ts > 0) {
        this._updateOldestAnchor(remoteJid, keyHash, ts);
      }

      return keyHash;
    } catch {
      return null;
    }
  }

  _updateOldestAnchor(conversationId, keyHash, timestamp) {
    try {
      let existing;
      if (this.isBun) {
        existing = this.db.prepare("SELECT oldest_timestamp FROM history_anchors WHERE conversation_id = ?").get(conversationId);
      } else {
        existing = this.db.prepare("SELECT oldest_timestamp FROM history_anchors WHERE conversation_id = ?").get(conversationId);
      }

      if (!existing || timestamp < existing.oldest_timestamp) {
        const now = new Date().toISOString();
        if (this.isBun) {
          this.db.prepare(`
            INSERT INTO history_anchors (conversation_id, oldest_key_hash, oldest_timestamp, is_exhausted, last_requested_at)
            VALUES (?, ?, ?, 0, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
              oldest_key_hash = excluded.oldest_key_hash,
              oldest_timestamp = excluded.oldest_timestamp
          `).run(conversationId, keyHash, timestamp, now);
        } else {
          this.db.prepare(`
            INSERT INTO history_anchors (conversation_id, oldest_key_hash, oldest_timestamp, is_exhausted, last_requested_at)
            VALUES (?, ?, ?, 0, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
              oldest_key_hash = excluded.oldest_key_hash,
              oldest_timestamp = excluded.oldest_timestamp
          `).run(conversationId, keyHash, timestamp, now);
        }
      }
    } catch {}
  }

  getOldestAnchor(conversationId) {
    try {
      let row;
      if (this.isBun) {
        row = this.db.prepare(`
          SELECT a.oldest_timestamp, a.is_exhausted, r.protobuf_blob
          FROM history_anchors a
          JOIN raw_envelopes r ON r.key_hash = a.oldest_key_hash
          WHERE a.conversation_id = ?
        `).get(conversationId);
      } else {
        row = this.db.prepare(`
          SELECT a.oldest_timestamp, a.is_exhausted, r.protobuf_blob
          FROM history_anchors a
          JOIN raw_envelopes r ON r.key_hash = a.oldest_key_hash
          WHERE a.conversation_id = ?
        `).get(conversationId);
      }

      if (!row || !row.protobuf_blob) return null;
      const raw = proto.WebMessageInfo.decode(new Uint8Array(row.protobuf_blob));
      return {
        key: raw.key,
        message: raw,
        oldestTimestamp: row.oldest_timestamp,
        isExhausted: Boolean(row.is_exhausted)
      };
    } catch {
      return null;
    }
  }

  markAnchorExhausted(conversationId) {
    try {
      if (this.isBun) {
        this.db.prepare("UPDATE history_anchors SET is_exhausted = 1 WHERE conversation_id = ?").run(conversationId);
      } else {
        this.db.prepare("UPDATE history_anchors SET is_exhausted = 1 WHERE conversation_id = ?").run(conversationId);
      }
    } catch {}
  }

  /**
   * Forgets the kept copies of a person's deleted messages: one by its id, or a chat's up to a time in seconds.
   * @returns {object[]} the keys they had
   */
  forgetRawMessages({ jids = [], upTo = 0, id = null }) {
    const which = `remote_jid IN (${jids.map(() => "?").join(",")}) AND ${id ? "provider_message_id" : "timestamp"} ${id ? "=" : "<="} ?`;
    const args = [...jids, id || upTo];
    const rows = this.db.prepare(`SELECT key_hash, remote_jid, provider_message_id, from_me, participant FROM raw_envelopes WHERE ${which}`).all(...args);
    this.db.prepare(`DELETE FROM history_anchors WHERE oldest_key_hash IN (SELECT key_hash FROM raw_envelopes WHERE ${which})`).run(...args);
    this.db.prepare(`DELETE FROM raw_envelopes WHERE ${which}`).run(...args);
    return rows.map((row) => ({ remoteJid: row.remote_jid, id: row.provider_message_id, fromMe: Boolean(row.from_me), participant: row.participant }));
  }

  getRawMessage(keyOrId) {
    if (!keyOrId) return null;
    try {
      let row;
      if (typeof keyOrId === "object" && keyOrId.id) {
        const keyHash = this.computeKeyHash(keyOrId);
        if (this.isBun) {
          row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE key_hash = ?").get(keyHash);
        } else {
          row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE key_hash = ?").get(keyHash);
        }
        if (!row && keyOrId.id) {
          if (this.isBun) {
            row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE provider_message_id = ? LIMIT 1").get(keyOrId.id);
          } else {
            row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE provider_message_id = ? LIMIT 1").get(keyOrId.id);
          }
        }
      } else if (typeof keyOrId === "string") {
        if (this.isBun) {
          row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE provider_message_id = ? OR key_hash = ? LIMIT 1").get(keyOrId, keyOrId);
        } else {
          row = this.db.prepare("SELECT protobuf_blob FROM raw_envelopes WHERE provider_message_id = ? OR key_hash = ? LIMIT 1").get(keyOrId, keyOrId);
        }
      }

      if (!row || !row.protobuf_blob) return null;
      return proto.WebMessageInfo.decode(new Uint8Array(row.protobuf_blob));
    } catch {
      return null;
    }
  }

  countRawMessages() {
    try {
      return this.db.prepare("SELECT COUNT(*) AS c FROM raw_envelopes").get()?.c ?? 0;
    } catch {
      return 0;
    }
  }

  // Recovery path: replay every durably-stored raw WAMessage back through
  // normalization. Used after a normalization-pipeline bug is fixed to
  // backfill messages that were received from WhatsApp (and saved here) but
  // never made it past the buggy normalizer into Unified Chat.
  getRawMessagesPage({ offset = 0, limit = 500 } = {}) {
    try {
      const rows = this.db.prepare(
        "SELECT protobuf_blob FROM raw_envelopes ORDER BY timestamp ASC LIMIT ? OFFSET ?"
      ).all(limit, offset);
      return rows.map(r => proto.WebMessageInfo.decode(new Uint8Array(r.protobuf_blob)));
    } catch {
      return [];
    }
  }

  saveContact(contact) {
    if (!contact || !contact.id) return;
    try {
      const now = new Date().toISOString();
      const photoConfirmed = contact.photoConfirmedNoPhoto ? 1 : 0;
      if (this.isBun) {
        this.db.prepare(`
          INSERT INTO contacts_meta (jid, name, notify, verified_name, phone, photo_url, photo_confirmed_no_photo, photo_checked_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(jid) DO UPDATE SET
            name = COALESCE(excluded.name, contacts_meta.name),
            notify = COALESCE(excluded.notify, contacts_meta.notify),
            verified_name = COALESCE(excluded.verified_name, contacts_meta.verified_name),
            phone = COALESCE(excluded.phone, contacts_meta.phone),
            photo_url = COALESCE(excluded.photo_url, contacts_meta.photo_url),
            photo_confirmed_no_photo = excluded.photo_confirmed_no_photo,
            photo_checked_at = COALESCE(excluded.photo_checked_at, contacts_meta.photo_checked_at),
            updated_at = excluded.updated_at
        `).run(contact.id, contact.name || null, contact.notify || null, contact.verifiedName || null, contact.phone || null, contact.photoUrl || null, photoConfirmed, contact.photoCheckedAt || null, now);
      } else {
        this.db.prepare(`
          INSERT INTO contacts_meta (jid, name, notify, verified_name, phone, photo_url, photo_confirmed_no_photo, photo_checked_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(jid) DO UPDATE SET
            name = COALESCE(excluded.name, contacts_meta.name),
            notify = COALESCE(excluded.notify, contacts_meta.notify),
            verified_name = COALESCE(excluded.verified_name, contacts_meta.verified_name),
            phone = COALESCE(excluded.phone, contacts_meta.phone),
            photo_url = COALESCE(excluded.photo_url, contacts_meta.photo_url),
            photo_confirmed_no_photo = excluded.photo_confirmed_no_photo,
            photo_checked_at = COALESCE(excluded.photo_checked_at, contacts_meta.photo_checked_at),
            updated_at = excluded.updated_at
        `).run(contact.id, contact.name || null, contact.notify || null, contact.verifiedName || null, contact.phone || null, contact.photoUrl || null, photoConfirmed, contact.photoCheckedAt || null, now);
      }
    } catch {}
  }

  getContact(jid) {
    if (!jid) return null;
    try {
      if (this.isBun) {
        return this.db.prepare("SELECT * FROM contacts_meta WHERE jid = ?").get(jid) || null;
      } else {
        return this.db.prepare("SELECT * FROM contacts_meta WHERE jid = ?").get(jid) || null;
      }
    } catch {
      return null;
    }
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
      this.db = null;
    }
  }
}
