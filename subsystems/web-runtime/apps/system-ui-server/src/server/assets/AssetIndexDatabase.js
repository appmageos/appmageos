import { AsyncSqliteDatabase } from "../database/AsyncSqliteDatabase.js";

// Asset Engine index (item 8): a persistent, lightweight SQLite index --
// NOT the full catalog held resident in RAM. Runs on the same worker-thread
// AsyncSqliteDatabase every other indexed store in this codebase already
// uses (Calendar/Mail/Contacts), so a large search never blocks the
// session-server event loop, and idle memory is whatever SQLite itself
// costs at rest (negligible), not a JS object graph of the catalog.
//
// One row per known asset (from any provider, cached or not). `cachedPath`/
// `contentHash` are null until the asset has actually been downloaded --
// search results can and do include not-yet-cached assets.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,          -- "<source>:<sourceId>"
  source TEXT NOT NULL,
  sourceId TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  type TEXT,
  categories TEXT,               -- JSON array
  tags TEXT,                     -- JSON array
  license TEXT,
  licenseUrl TEXT,
  attribution TEXT,
  sourceUrl TEXT,
  formats TEXT,                  -- JSON array
  variants TEXT,                 -- JSON (provider-specific, opaque to callers other than resolve())
  downloadSize INTEGER,
  contentHash TEXT,
  localStatus TEXT NOT NULL DEFAULT 'not_cached', -- not_cached | downloading | cached | failed
  localObjectId TEXT,            -- sha256 hex once cached
  dimensions TEXT,                -- JSON
  polygonCount INTEGER,
  animations TEXT,               -- JSON array
  lod TEXT,                       -- JSON
  textureInfo TEXT,               -- JSON
  provenance TEXT,                -- JSON
  licensePolicy TEXT,             -- JSON: {commercialUse, derivativesAllowed, attributionRequired, shareAlike, nonCommercial, noDerivatives, editorialOnly, rawRedistributionAllowed, projectDistributionAllowed} -- absent/null for older rows and any provider that hasn't set it yet (BuiltInSeedProvider, PolyHavenProvider); never required for search/download to work
  acquisitionPolicy TEXT,         -- "cacheable" | "link-only" | "generated" -- see project/docs asset-federation research; null means "unspecified" (treat like "link-only", the conservative default), never inferred from content hash
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assets_type ON assets(type);
CREATE INDEX IF NOT EXISTS idx_assets_source ON assets(source);
CREATE INDEX IF NOT EXISTS idx_assets_license ON assets(license);
CREATE INDEX IF NOT EXISTS idx_assets_localStatus ON assets(localStatus);
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  id UNINDEXED, name, description, tags, content='assets', content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS assets_ai AFTER INSERT ON assets BEGIN
  INSERT INTO assets_fts(rowid, id, name, description, tags) VALUES (new.rowid, new.id, new.name, new.description, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS assets_ad AFTER DELETE ON assets BEGIN
  INSERT INTO assets_fts(assets_fts, rowid, id, name, description, tags) VALUES ('delete', old.rowid, old.id, old.name, old.description, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS assets_au AFTER UPDATE ON assets BEGIN
  INSERT INTO assets_fts(assets_fts, rowid, id, name, description, tags) VALUES ('delete', old.rowid, old.id, old.name, old.description, old.tags);
  INSERT INTO assets_fts(rowid, id, name, description, tags) VALUES (new.rowid, new.id, new.name, new.description, new.tags);
END;
`;

const JSON_COLUMNS = new Set(["categories", "tags", "formats", "variants", "dimensions", "animations", "lod", "textureInfo", "provenance", "licensePolicy"]);

function serializeRow(row) {
  const out = { ...row };
  for (const col of JSON_COLUMNS) {
    if (out[col] !== undefined) out[col] = out[col] == null ? null : JSON.stringify(out[col]);
  }
  return out;
}

// bun:sqlite's named-parameter binding requires the bound object's keys to
// carry the SAME prefix as the SQL placeholder (`@col` in SQL needs a
// `"@col"` key, not `col`) -- confirmed live via a standalone repro, not
// obvious from the API shape. This codebase's sqlite-worker.js runs under
// Bun in production (isBun branch); not re-verified against the node:
// sqlite fallback path specifically.
function prefixParams(params) {
  const out = {};
  for (const [key, value] of Object.entries(params)) out[`@${key}`] = value;
  return out;
}

function deserializeRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const col of JSON_COLUMNS) {
    if (out[col]) {
      try { out[col] = JSON.parse(out[col]); } catch { /* leave raw */ }
    }
  }
  return out;
}

export class AssetIndexDatabase {
  constructor(dbPath) {
    this.db = new AsyncSqliteDatabase(dbPath);
    this._ready = null;
  }

  async init() {
    if (!this._ready) {
      this._ready = this.db.init().then(() => this.db.exec(SCHEMA)).then(() => this._migrate());
    }
    return this._ready;
  }

  // Forward-only additive migration for an index.db created before
  // licensePolicy/acquisitionPolicy existed -- CREATE TABLE IF NOT EXISTS
  // above is a no-op against an already-existing table, same pattern as
  // ChatSqliteDatabase.js/SqliteThreadStore.js. Never rebuild or drop the table.
  async _migrate() {
    const columns = await this.db.all("PRAGMA table_info(assets)", {});
    if (!columns.some((c) => c.name === "licensePolicy")) {
      await this.db.exec("ALTER TABLE assets ADD COLUMN licensePolicy TEXT");
    }
    if (!columns.some((c) => c.name === "acquisitionPolicy")) {
      await this.db.exec("ALTER TABLE assets ADD COLUMN acquisitionPolicy TEXT");
    }
  }

  async upsert(asset) {
    await this.init();
    const now = Date.now();
    const existing = await this.getById(asset.id);
    const row = serializeRow({
      ...asset,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    const columns = Object.keys(row);
    const placeholders = columns.map((c) => `@${c}`).join(", ");
    const updates = columns.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ");
    await this.db.run(
      `INSERT INTO assets (${columns.join(", ")}) VALUES (${placeholders})
       ON CONFLICT(id) DO UPDATE SET ${updates}`,
      prefixParams(row)
    );
  }

  async getById(id) {
    await this.init();
    return deserializeRow(await this.db.get("SELECT * FROM assets WHERE id = @id", prefixParams({ id })));
  }

  async getByHash(hash) {
    await this.init();
    return deserializeRow(await this.db.get("SELECT * FROM assets WHERE contentHash = @hash LIMIT 1", prefixParams({ hash })));
  }

  async listCached() {
    await this.init();
    const rows = await this.db.all("SELECT * FROM assets WHERE localStatus = 'cached' ORDER BY updatedAt DESC", {});
    return rows.map(deserializeRow);
  }

  /**
   * `query`: { text, tags[], category, type, license, provider (=source), cachedOnly, limit }.
   * Text search uses FTS5 when `text` is given; every other field is a
   * plain indexed-column filter, composed with AND.
   */
  async search(query = {}) {
    await this.init();
    const clauses = [];
    const params = {};
    let from = "assets";
    if (query.text) {
      from = "assets JOIN assets_fts ON assets.rowid = assets_fts.rowid";
      clauses.push("assets_fts MATCH @text");
      params.text = query.text;
    }
    if (query.type) { clauses.push("assets.type = @type"); params.type = query.type; }
    if (query.category) { clauses.push("assets.categories LIKE @category"); params.category = `%"${query.category}"%`; }
    if (query.license) { clauses.push("assets.license = @license"); params.license = query.license; }
    if (query.provider) { clauses.push("assets.source = @provider"); params.provider = query.provider; }
    if (query.cachedOnly) { clauses.push("assets.localStatus = 'cached'"); }
    if (Array.isArray(query.tags) && query.tags.length) {
      query.tags.forEach((tag, i) => {
        clauses.push(`assets.tags LIKE @tag${i}`);
        params[`tag${i}`] = `%"${tag}"%`;
      });
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
    const rows = await this.db.all(`SELECT assets.* FROM ${from} ${where} ORDER BY assets.updatedAt DESC LIMIT ${limit}`, prefixParams(params));
    return rows.map(deserializeRow);
  }

  async close() {
    await this.db.close();
  }
}
