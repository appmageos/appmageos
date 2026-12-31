import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "os";
import path from "path";
import { AsyncSqliteDatabase } from "../database/AsyncSqliteDatabase.js";
import { numberHas, typedDigits } from "../contacts/keypadSearch.js";

// Calls the Assistant placed, answered or took over keep an outcome and their transcript here
// (Assistant phone calls design §8.4, 2026-12-12: 30 days, local only, announced
// to the caller). Nothing is synced. Deleting call history deletes them too.
export const TRANSCRIPT_RETENTION_DAYS = 30;

// What counts for the Assistant's limits of a day (its minutes, and its calls to one number), apart from the call history:
// deleting calls gives the Assistant neither new minutes nor another call to a person it already called. Without anything
// that was said; the number only as a keyed mark, which says "the same number again" and nothing else. Gone after two days.
const USAGE_RETENTION_DAYS = 2;

export default class VoipDatabase {
  constructor({ baseDir } = {}) {
    this.baseDir = baseDir || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "appmage", "voip");
    this.dbPath = path.join(this.baseDir, "calls.db");
    this.db = null;
  }

  async init() {
    await fs.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.baseDir, 0o700);
    this.db = new AsyncSqliteDatabase(this.dbPath);
    await this.db.init();
    await fs.chmod(this.dbPath, 0o600);
    await this.db.exec("CREATE TABLE IF NOT EXISTS call_outcomes (call_id TEXT PRIMARY KEY, account_id TEXT, direction TEXT NOT NULL, peer_uri TEXT, normalized_peer TEXT, initiator_thread_id TEXT, intent TEXT, status TEXT NOT NULL, summary TEXT, facts_json TEXT, details_json TEXT, brief_json TEXT, handoffs_json TEXT, assistant_seconds INTEGER NOT NULL DEFAULT 0, duration_seconds INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, ended_at TEXT);");
    // A calls.db made before P1 has no details_json/brief_json: add them, or every
    // outcome store fails ("table call_outcomes has no column named details_json", 2026-12-12).
    const columns = new Set((await this.db.all("PRAGMA table_info(call_outcomes)")).map((c) => c.name));
    for (const column of ["details_json", "brief_json"]) {
      if (!columns.has(column)) await this.db.exec(`ALTER TABLE call_outcomes ADD COLUMN ${column} TEXT;`);
    }
    await this.db.exec("CREATE INDEX IF NOT EXISTS call_outcomes_started ON call_outcomes (started_at);");
    await this.db.exec("CREATE TABLE IF NOT EXISTS assistant_usage_key (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);");
    await this.db.run("INSERT OR IGNORE INTO assistant_usage_key (id, key) VALUES (1, ?)", [randomBytes(32).toString("hex")]);
    this.usageKey = Buffer.from((await this.db.get("SELECT key FROM assistant_usage_key WHERE id = 1")).key, "hex");
    if (!(await this.db.all("PRAGMA table_info(assistant_usage)")).some((c) => c.name === "number_mark")) {
      const earlier = await this.db.all("SELECT call_id, account_id, direction, normalized_peer, started_at, assistant_seconds FROM call_outcomes");
      await this.db.batch([{ type: "exec", sql: "DROP TABLE IF EXISTS assistant_usage" },
        { type: "exec", sql: "CREATE TABLE assistant_usage (call_id TEXT PRIMARY KEY, account_id TEXT, started_at TEXT NOT NULL, seconds INTEGER NOT NULL, number_mark TEXT)" },
        ...earlier.map((row) => this.usageOp({ callId: row.call_id, accountId: row.account_id, direction: row.direction, normalizedPeer: row.normalized_peer, startedAt: row.started_at, assistantSeconds: row.assistant_seconds }))]);
    }
    await this.db.exec("CREATE TABLE IF NOT EXISTS call_transcripts (call_id TEXT NOT NULL, seq INTEGER NOT NULL, speaker TEXT NOT NULL, text TEXT NOT NULL, at TEXT, PRIMARY KEY (call_id, seq));");
    await this.db.exec("CREATE TABLE IF NOT EXISTS calls (call_id TEXT PRIMARY KEY, account_id TEXT, contact_id TEXT, direction TEXT NOT NULL, peer_uri TEXT NOT NULL, display_name TEXT, state TEXT NOT NULL, reason TEXT, media_owner TEXT NOT NULL, started_at TEXT NOT NULL, established_at TEXT, ended_at TEXT, duration_seconds INTEGER NOT NULL DEFAULT 0, secure INTEGER NOT NULL DEFAULT 0, codec TEXT, contact_snapshot_json TEXT, disposition TEXT);");
    if (!(await this.db.all("PRAGMA table_info(calls)")).some((c) => c.name === "disposition")) await this.db.exec("ALTER TABLE calls ADD COLUMN disposition TEXT;");
  }

  /** The mark of a number the Assistant called; null for a call that came in. */
  numberMark(number) { return number ? createHmac("sha256", this.usageKey).update(String(number)).digest("hex") : null; }

  usageOp(outcome) {
    return { sql: "INSERT INTO assistant_usage (call_id,account_id,started_at,seconds,number_mark) VALUES (?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET seconds=excluded.seconds",
      params: [outcome.callId, outcome.accountId || null, outcome.startedAt || new Date().toISOString(), Math.round(Number(outcome.assistantSeconds || 0)), outcome.direction === "outgoing" ? this.numberMark(outcome.normalizedPeer) : null] };
  }

  async saveCall(call) {
    const sql = `INSERT INTO calls (call_id,account_id,contact_id,direction,peer_uri,display_name,state,reason,media_owner,started_at,established_at,ended_at,duration_seconds,secure,codec,contact_snapshot_json,disposition)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET account_id=excluded.account_id,contact_id=excluded.contact_id,direction=excluded.direction,peer_uri=excluded.peer_uri,display_name=excluded.display_name,state=excluded.state,reason=excluded.reason,media_owner=excluded.media_owner,established_at=excluded.established_at,ended_at=excluded.ended_at,duration_seconds=excluded.duration_seconds,secure=excluded.secure,codec=excluded.codec,contact_snapshot_json=excluded.contact_snapshot_json,disposition=excluded.disposition`;
    await this.db.run(sql, [call.callId, call.accountId || null, call.contactId || null, call.direction || "unknown", call.peerUri || "", call.displayName || null, call.state || "ENDED", call.reason || null, call.mediaOwner || "human", call.createdAt, call.establishedAt || null, call.endedAt || null, Number(call.duration || 0), call.secure ? 1 : 0, call.codec || null, JSON.stringify({ displayName: call.displayName || null }), call.disposition || null]);
  }

  /** Calls, newest first. `search`: part of a name or of a number, however it is written; `missed`: received, not answered, not declined. */
  async history({ limit = 100, offset = 0, search = "", missed = false } = {}) {
    const which = missed ? "WHERE direction = 'incoming' AND established_at IS NULL AND COALESCE(disposition, '') <> 'rejected'" : "";
    const text = String(search).trim().toLowerCase();
    let total, rows;
    if (text) {
      // Matched here, not in SQL: SQLite's LIKE knows upper and lower case only for English letters.
      const digits = typedDigits(text);
      const found = (await this.db.all(`SELECT call_id, display_name, peer_uri FROM calls ${which} ORDER BY started_at DESC`))
        .filter(row => [row.display_name, row.peer_uri].some(value => String(value || "").toLowerCase().includes(text)) || (digits && numberHas({ value: row.peer_uri }, digits)));
      const page = found.slice(Number(offset), Number(offset) + Number(limit)).map(row => row.call_id);
      total = found.length;
      rows = page.length ? await this.db.all(`SELECT * FROM calls WHERE call_id IN (${page.map(() => "?").join(",")}) ORDER BY started_at DESC`, page) : [];
    } else {
      total = Number((await this.db.get(`SELECT COUNT(*) AS count FROM calls ${which}`)).count);
      rows = await this.db.all(`SELECT * FROM calls ${which} ORDER BY started_at DESC LIMIT ? OFFSET ?`, [Number(limit), Number(offset)]);
    }
    return { total, calls: rows.map(row => ({ callId: row.call_id, accountId: row.account_id, contactId: row.contact_id, direction: row.direction, peerUri: row.peer_uri, displayName: row.display_name, state: row.state, reason: row.reason, mediaOwner: row.media_owner, createdAt: row.started_at, establishedAt: row.established_at, endedAt: row.ended_at, duration: row.duration_seconds, secure: Boolean(row.secure), codec: row.codec, disposition: row.disposition || null })) };
  }

  /** One outcome and the whole transcript of a call the Assistant spoke on, in one transaction. */
  async saveOutcome(outcome, transcript = []) {
    const ops = [{ sql: `INSERT INTO call_outcomes (call_id,account_id,direction,peer_uri,normalized_peer,initiator_thread_id,intent,status,summary,facts_json,details_json,brief_json,handoffs_json,assistant_seconds,duration_seconds,started_at,ended_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET status=excluded.status,summary=excluded.summary,facts_json=excluded.facts_json,details_json=excluded.details_json,handoffs_json=excluded.handoffs_json,assistant_seconds=excluded.assistant_seconds,duration_seconds=excluded.duration_seconds,ended_at=excluded.ended_at`,
    params: [outcome.callId, outcome.accountId || null, outcome.direction || "unknown", outcome.peerUri || null, outcome.normalizedPeer || null, outcome.initiatorThreadId || null, outcome.intent || null, outcome.status || "ended", outcome.summary || null,
      JSON.stringify(outcome.facts || []),
      JSON.stringify({ commitments: outcome.commitments || [], followUps: outcome.followUps || [], shared: outcome.shared || [], blocked: outcome.blocked || [], attempts: outcome.attempts || 1, planId: outcome.planId || null }),
      outcome.brief ? JSON.stringify(outcome.brief) : null, JSON.stringify(outcome.handoffs || []), Math.round(Number(outcome.assistantSeconds || 0)), Math.round(Number(outcome.duration || 0)), outcome.startedAt || new Date().toISOString(), outcome.endedAt || null] },
    { sql: "DELETE FROM call_transcripts WHERE call_id = ?", params: [outcome.callId] }, this.usageOp(outcome)];
    (transcript || []).forEach((entry, seq) => {
      if (entry?.text) ops.push({ sql: "INSERT INTO call_transcripts (call_id,seq,speaker,text,at) VALUES (?,?,?,?,?)", params: [outcome.callId, seq, String(entry.speaker || "unknown"), String(entry.text), entry.timestamp || null] });
    });
    await this.db.batch(ops);
  }

  /** Only what counts for the day's limits, of a call that was deleted from the history before its outcome was written. */
  async saveUsage(outcome) { const { sql, params } = this.usageOp(outcome); await this.db.run(sql, params); }

  async getOutcome(callId) {
    const row = await this.db.get("SELECT * FROM call_outcomes WHERE call_id = ?", [callId]);
    if (!row) return null;
    const transcript = await this.db.all("SELECT speaker, text, at FROM call_transcripts WHERE call_id = ? ORDER BY seq", [callId]);
    return { callId: row.call_id, accountId: row.account_id, direction: row.direction, peerUri: row.peer_uri, initiatorThreadId: row.initiator_thread_id, intent: row.intent, status: row.status, summary: row.summary,
      facts: JSON.parse(row.facts_json || "[]"), ...JSON.parse(row.details_json || "{}"), brief: row.brief_json ? JSON.parse(row.brief_json) : null, handoffs: JSON.parse(row.handoffs_json || "[]"), assistantSeconds: row.assistant_seconds, duration: row.duration_seconds, startedAt: row.started_at, endedAt: row.ended_at,
      transcript: transcript.map((t) => ({ speaker: t.speaker, text: t.text, timestamp: t.at })) };
  }

  /** The Assistant's call seconds on a line since `sinceIso`, and its outgoing calls to one number. */
  async assistantUsageSince(sinceIso, { accountId = null, normalizedPeer = null } = {}) {
    const [seconds, attempts] = await Promise.all([
      this.db.get("SELECT COALESCE(SUM(seconds),0) AS s FROM assistant_usage WHERE started_at >= ? AND (? IS NULL OR account_id = ?)", [sinceIso, accountId, accountId]),
      normalizedPeer ? this.db.get("SELECT COUNT(*) AS n FROM assistant_usage WHERE started_at >= ? AND number_mark = ?", [sinceIso, this.numberMark(normalizedPeer)]) : Promise.resolve({ n: 0 }),
    ]);
    return { assistantSecondsToday: Number(seconds?.s || 0), attemptsToNumberToday: Number(attempts?.n || 0) };
  }

  /** Deletes outcomes and transcripts older than the retention window (days; 0 or less keeps none). */
  async sweep(retentionDays = TRANSCRIPT_RETENTION_DAYS, now = new Date()) {
    const cutoff = new Date(now.getTime() - Math.max(0, Number(retentionDays) || 0) * 86_400_000).toISOString();
    await this.db.batch([
      { sql: "DELETE FROM call_transcripts WHERE call_id IN (SELECT call_id FROM call_outcomes WHERE started_at < ?)", params: [cutoff] },
      { sql: "DELETE FROM call_outcomes WHERE started_at < ?", params: [cutoff] },
      { sql: "DELETE FROM assistant_usage WHERE started_at < ?", params: [new Date(now.getTime() - USAGE_RETENTION_DAYS * 86_400_000).toISOString()] },
      { sql: "DELETE FROM call_transcripts WHERE call_id NOT IN (SELECT call_id FROM call_outcomes)", params: [] },
    ]);
    return { cutoff };
  }

  /** Forgets one call: its row, and the outcome and transcript of a call the Assistant spoke on. False when unknown. */
  async deleteCall(callId) {
    if (!await this.db.get("SELECT 1 AS found FROM calls WHERE call_id = ?", [callId])) return false;
    await this.db.batch(["calls", "call_transcripts", "call_outcomes"].map(table => ({ sql: `DELETE FROM ${table} WHERE call_id = ?`, params: [callId] })));
    return true;
  }

  async clear() { await this.db.batch([{ type: "exec", sql: "DELETE FROM calls" }, { type: "exec", sql: "DELETE FROM call_transcripts" }, { type: "exec", sql: "DELETE FROM call_outcomes" }]); }
  async close() { await this.db?.close?.(); this.db = null; }
}
