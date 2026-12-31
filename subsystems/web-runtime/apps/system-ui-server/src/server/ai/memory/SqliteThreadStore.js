// SQLite-backed replacement for the old JsonThreadStore (one-JSON-file-per-thread).
// Built on AsyncSqliteDatabase (worker_threads), the same non-blocking pattern already
// used by ChatSqliteDatabase -- ALL database work happens on a dedicated worker thread,
// never synchronously on the main Bun event loop.
//
// *** Display history vs. agent context (2026-08-28, matches AdvancedAIWorkspace) ***
// `messages` is the full, permanent, append-only conversation record -- nothing is ever
// deleted or rewritten in it by compaction. It's what the chat UI shows and paginates
// ("load older messages" scrolling up) and what full-text search searches. It is NOT
// the same thing as "what the model sees on the next turn": once a thread crosses
// HistoryCompactor's trigger threshold, the OLDEST messages get folded into a running
// summary for context-window purposes only -- that summary + a pointer (how far it
// covers) lives on the `threads` row itself (compacted_summary/compacted_through_seq),
// entirely separate from the `messages` table. loadAgentContext() is the one method
// that applies that summary; load()/loadPage() never do. This means a user can always
// scroll all the way back to message #1 of a very old, heavily-compacted thread, while
// the model itself only ever pays for [summary, ...recent] tokens on an ordinary turn.
//
// Public API for callers that only care about "what the model sees" or basic
// persistence mirrors the old JsonThreadStore method-for-method where it still applies
// (append, listThreads, setTitle, clear, deleteThread, setFlag, markRead,
// incrementUnread, searchMessages) -- every call is now awaited (JsonThreadStore was
// synchronous; this store never can be, by design -- see AsyncSqliteDatabase's own doc
// comment).
import { access, readdir, readFile, mkdir, rm } from "node:fs/promises";
import { freeSpaceAt } from "../../helpers/storage-space.js";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import { idPath, isPlainId } from "../../../../../user-session-server/src/runtime-kit/PlainId.js";
import { AsyncSqliteDatabase } from "../../database/AsyncSqliteDatabase.js";

// flag name -> column. noMemory: this conversation is not remembered in others.
const FLAG_COLUMNS = { pinned: "pinned", starred: "starred", archived: "archived", noMemory: "no_memory" };
const FLAGS = Object.keys(FLAG_COLUMNS);

// The thread list's columns (one message count per row returned, not per thread).
const THREAD_COLUMNS = `SELECT t.thread_id, t.title, t.pinned, t.starred, t.archived, t.unread_count, t.created_at, t.updated_at,
  t.total_tokens, t.prompt_tokens, t.completion_tokens, t.backend_id, t.model, t.thinking_level, t.no_memory,
  (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS message_count,
  (SELECT d.preview FROM drafts d WHERE d.thread_id = t.thread_id) AS draft
  FROM threads t`;

function threadFromRow(r) {
  return ({
      threadId: r.thread_id,
      title: r.title || null,
      backendId: r.backend_id || null,
      model: r.model || null,
      thinkingLevel: r.thinking_level || null,
      pinned: Boolean(r.pinned),
      starred: Boolean(r.starred),
      archived: Boolean(r.archived),
      noMemory: Boolean(r.no_memory),
      unreadCount: r.unread_count || 0,
      createdAt: r.created_at || null,
      updatedAt: r.updated_at || null,
      messageCount: r.message_count || 0,
      draft: r.draft || null, // the first words of what is written there and not sent (AssistantDrafts)
      totalTokens: r.total_tokens || 0,
      promptTokens: r.prompt_tokens || 0,
      completionTokens: r.completion_tokens || 0,
    });
}

const INSERT_MESSAGE = "INSERT INTO messages (thread_id, seq, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?)";

// Every table that keeps something of a conversation. None of them takes a row of a deleted one.
const CONVERSATION_TABLES = ["threads", "messages", "thread_inbox", "turn_progress", "drafts", "memory_vectors"];
/** Conversations with a fixed name: the next call there starts a new one, also after it was deleted. */
export const FIXED_CONVERSATIONS = Object.freeze(["avatar-live", "magelink-voice", "assistant"]);

export const threadDeleted = () => Object.assign(new Error("This conversation was deleted."), { code: "THREAD_DELETED" });

/** The database, with the refusal of the triggers below as an error that names what happened. */
class ConversationDatabase extends AsyncSqliteDatabase {
  _call(...args) {
    return super._call(...args).catch((error) => { throw /THREAD_DELETED/u.test(error?.message || "") ? threadDeleted() : error; });
  }
}

export class SqliteThreadStore {
  constructor(userConfigDir) {
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.dir = path.join(userConfigDir, "ai-agent");
    this.dbPath = path.join(this.dir, "threads.db");
    this.legacyDir = path.join(this.dir, "threads"); // old JsonThreadStore layout, for one-time import
    this.sqlite = null;
    this.initPromise = null;
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      this.sqlite = new ConversationDatabase(this.dbPath);
      await this.sqlite.init();
      await this._migrateSchema();
      await this._importLegacyJsonIfNeeded();
    })();
    return this.initPromise;
  }

  async _ensure() {
    // init() sets this.sqlite before the schema migration finishes; waiting on the shared
    // promise keeps a concurrent first caller from querying tables that do not exist yet.
    await this.init();
  }

  async _migrateSchema() {
    await this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        -- Agent-context-only compaction state (see header comment) -- NEVER affects
        -- what the messages table holds or what the UI displays.
        compacted_summary TEXT,
        compacted_through_seq INTEGER NOT NULL DEFAULT -1,
        backend_id TEXT,
        model TEXT
      );

      -- Full, permanent, append-only display history. seq is a stable, monotonically
      -- increasing per-thread position -- once assigned, a row's seq is never reused or
      -- reassigned, so a client can safely paginate ("give me messages before seq N")
      -- without ever seeing the same message move or duplicate across pages.
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT,
        content TEXT,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages (thread_id, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content, thread_id UNINDEXED, seq UNINDEXED, role UNINDEXED, tokenize='unicode61'
      );

      -- messages is genuinely append-only now (never deleted except a whole-thread
      -- clear/delete, which drops matching FTS rows explicitly below) -- an INSERT
      -- trigger keeping the FTS index in sync is safe and matches MailSqliteDatabase's
      -- own established convention, instead of hand-writing both tables everywhere.
      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ai AFTER INSERT ON messages
      WHEN NEW.content IS NOT NULL
      BEGIN
        INSERT INTO messages_fts (content, thread_id, seq, role) VALUES (NEW.content, NEW.thread_id, NEW.seq, NEW.role);
      END;
    `);

    // Forward-only additive migration for a threads.db created before the
    // compacted_summary/compacted_through_seq columns existed -- CREATE TABLE IF NOT
    // EXISTS above is a no-op against an already-existing table, so a column added
    // after a build already shipped needs its own explicit ALTER TABLE, same pattern
    // as ChatSqliteDatabase.js. Never rebuild or drop the table.
    const threadColumns = await this.sqlite.all("PRAGMA table_info(threads)");
    if (!threadColumns.some((c) => c.name === "compacted_summary")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN compacted_summary TEXT");
    }
    if (!threadColumns.some((c) => c.name === "compacted_through_seq")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN compacted_through_seq INTEGER NOT NULL DEFAULT -1");
    }
    if (!threadColumns.some((c) => c.name === "total_tokens")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0");
    }
    if (!threadColumns.some((c) => c.name === "prompt_tokens")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0");
    }
    if (!threadColumns.some((c) => c.name === "completion_tokens")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0");
    }
    if (!threadColumns.some((c) => c.name === "backend_id")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN backend_id TEXT");
    }
    if (!threadColumns.some((c) => c.name === "model")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN model TEXT");
    }
    // The context size the provider last reported for this thread (prompt +
    // completion of the turn's last model call; null after compaction until the next turn),
    // and when the thread was last compacted.
    if (!threadColumns.some((c) => c.name === "context_tokens")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN context_tokens INTEGER");
    }
    // What the provider counts beyond the messages (system prompt, tool definitions), so an
    // estimate made between turns (right after compaction) is not just the message text.
    if (!threadColumns.some((c) => c.name === "context_overhead_tokens")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN context_overhead_tokens INTEGER");
    }
    // The last message seq that measurement covered; later messages are estimated.
    if (!threadColumns.some((c) => c.name === "context_tokens_seq")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN context_tokens_seq INTEGER");
    }
    if (!threadColumns.some((c) => c.name === "compacted_at")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN compacted_at INTEGER");
    }
    // Per-thread thinking level (null = the model's default).
    if (!threadColumns.some((c) => c.name === "thinking_level")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN thinking_level TEXT");
    }
    if (!threadColumns.some((c) => c.name === "runtime_session_id")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN runtime_session_id TEXT");
    }
    if (!threadColumns.some((c) => c.name === "no_memory")) {
      await this.sqlite.exec("ALTER TABLE threads ADD COLUMN no_memory INTEGER NOT NULL DEFAULT 0");
    }
    // Memory across conversations. One row per exchange (a user message and
    // the Assistant's answer) per embedding model, the vector as float32. Deleted with the thread.
    await this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS memory_vectors (
        thread_id TEXT NOT NULL,
        user_seq INTEGER NOT NULL,
        answer_seq INTEGER NOT NULL,
        model TEXT NOT NULL,
        text TEXT NOT NULL,
        vector BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, user_seq, model)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_vectors_model ON memory_vectors (model);
    `);
    // The thread run queue's durable inbox -- items waiting (state 'queued') or
    // in progress ('running') on a thread, so a restart can restore the queue and repair a
    // turn that was cut off. Rows are deleted once their item has run.
    await this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS thread_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_inbox_thread ON thread_inbox (thread_id, id);
      -- The steps of a turn that has not finished yet (and the approval it waits on),
      -- so a restart can tell the user and the model what already ran.
      CREATE TABLE IF NOT EXISTS turn_progress (
        thread_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      -- What is written in a conversation's message box and not sent yet (AssistantDrafts).
      CREATE TABLE IF NOT EXISTS drafts (
        thread_id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        files TEXT NOT NULL,
        held TEXT NOT NULL,
        preview TEXT,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const messageColumns = await this.sqlite.all("PRAGMA table_info(messages)");
    if (!messageColumns.some((c) => c.name === "created_at")) {
      await this.sqlite.exec("ALTER TABLE messages ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
    }
    // Deleted stays deleted, whoever writes late (a call, a background task, a wake-up, another window, another
    // process with this file open) and also after a restart: the database itself refuses. Only ids and times are kept.
    await this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS deleted_threads (thread_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
      ${CONVERSATION_TABLES.map((table) => `CREATE TRIGGER IF NOT EXISTS trg_${table}_deleted BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM deleted_threads WHERE thread_id = NEW.thread_id)
      BEGIN SELECT RAISE(ABORT, 'THREAD_DELETED'); END;`).join("\n      ")}
    `);
  }

  /** One-time import of any pre-existing JsonThreadStore data (<dir>/threads/*.json +
   * *.archive.jsonl) so upgrading this build never silently drops a user's real
   * conversation history. Idempotent: skips any threadId already present in the new DB,
   * and never deletes the legacy files (kept as a passive backup). The old archive's
   * pre-compaction messages are imported straight into `messages` (full display
   * history) at the front, since under the new model that's exactly where they belong
   * -- there's no more separate archive table for them to go. */
  async _importLegacyJsonIfNeeded() {
    let files;
    try {
      files = (await readdir(this.legacyDir)).filter((f) => f.endsWith(".json") && !f.endsWith(".archive.jsonl"));
    } catch {
      return;
    }
    if (!files.length) return;
    for (const file of files) {
      const threadId = file.replace(/\.json$/, "");
      const existing = await this.sqlite.get("SELECT thread_id FROM threads WHERE thread_id = ?", [threadId]);
      if (existing || await this.sqlite.get("SELECT 1 AS gone FROM deleted_threads WHERE thread_id = ?", [threadId])) continue;
      let data;
      try {
        data = JSON.parse(await readFile(path.join(this.legacyDir, file), "utf8"));
      } catch {
        continue;
      }
      const liveMessages = Array.isArray(data?.messages) ? data.messages : [];

      let archivedMessages = [];
      const archivePath = path.join(this.legacyDir, `${threadId}.archive.jsonl`);
      const archiveText = await readFile(archivePath, "utf8").catch(() => null);
      if (archiveText !== null) {
        const lines = archiveText.split("\n").filter(Boolean);
        for (const line of lines) {
          try {
            archivedMessages.push(JSON.parse(line));
          } catch {
            /* skip a corrupt line rather than aborting the whole import */
          }
        }
      }

      await this._createThreadRow(threadId, {
        title: data?.title ?? null,
        pinned: Boolean(data?.pinned),
        starred: Boolean(data?.starred),
        archived: Boolean(data?.archived),
        unreadCount: data?.unreadCount || 0,
        createdAt: data?.createdAt || Date.now(),
        updatedAt: data?.updatedAt || Date.now(),
      });
      // Archived (pre-compaction) messages belong before the live ones in true
      // chronological/display order; the old live array itself was already
      // [summaryMessage?, ...recentMessages] if that thread had ever compacted --
      // brought over as ordinary messages here too, since post-migration compaction
      // state starts fresh (compacted_through_seq only ever governs NEW compactions).
      await this._insertMessages(threadId, [...archivedMessages, ...liveMessages]);

      try {
        await rm(path.join(this.legacyDir, file), { force: true });
        await rm(archivePath, { force: true });
      } catch {
        /* ignore legacy cleanup failure */
      }
    }
  }

  async _createThreadRow(threadId, { title, pinned, starred, archived, unreadCount, createdAt, updatedAt, totalTokens = 0, promptTokens = 0, completionTokens = 0, backendId = null, model = null, runtimeSessionId = null }) {
    await this.sqlite.run(
      `INSERT INTO threads (thread_id, title, pinned, starred, archived, unread_count, created_at, updated_at, total_tokens, prompt_tokens, completion_tokens, backend_id, model, runtime_session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO NOTHING`,
      [threadId, title ?? null, pinned ? 1 : 0, starred ? 1 : 0, archived ? 1 : 0, unreadCount || 0, createdAt, updatedAt, totalTokens, promptTokens, completionTokens, backendId, model, runtimeSessionId]
    );
  }

  async getThread(threadId) {
    await this._ensure();
    const r = await this.sqlite.get("SELECT * FROM threads WHERE thread_id = ?", [threadId]);
    if (!r) return null;
    return {
      threadId: r.thread_id,
      title: r.title || null,
      backendId: r.backend_id || null,
      model: r.model || null,
      thinkingLevel: r.thinking_level || null,
      contextTokens: Number.isFinite(r.context_tokens) ? r.context_tokens : null,
      contextOverheadTokens: Number.isFinite(r.context_overhead_tokens) ? r.context_overhead_tokens : null,
      contextTokensSeq: Number.isFinite(r.context_tokens_seq) ? r.context_tokens_seq : null,
      compactedThroughSeq: r.compacted_through_seq ?? -1,
      compactedAt: r.compacted_at || null,
      runtimeSessionId: r.runtime_session_id || null,
      noMemory: Boolean(r.no_memory),
      pinned: Boolean(r.pinned),
      starred: Boolean(r.starred),
      archived: Boolean(r.archived),
      unreadCount: r.unread_count || 0,
      createdAt: r.created_at || null,
      updatedAt: r.updated_at || null,
      totalTokens: r.total_tokens || 0,
      promptTokens: r.prompt_tokens || 0,
      completionTokens: r.completion_tokens || 0,
    };
  }

  async setRuntimeSessionId(threadId, runtimeSessionId) {
    await this._ensure();
    await this.sqlite.run("UPDATE threads SET runtime_session_id = ? WHERE thread_id = ?", [runtimeSessionId, threadId]);
  }

  /** Pure append: assigns the next seq value(s) after whatever's already there and
   * inserts -- never touches an existing row. */
  async _insertMessages(threadId, messages) {
    if (!messages.length) return;
    return this._inOrder(threadId, () => this._insertMessagesNow(threadId, messages));
  }

  _inOrder(threadId, change) {
    // One append per thread at a time: reading MAX(seq) and inserting are two steps, and a voice
    // steer stored while the turn stored its own messages got the same seq ("UNIQUE constraint
    // failed: messages.thread_id, messages.seq", 2026-12-06), so the steer was lost.
    const chains = (this._appendChains ||= new Map());
    const run = (chains.get(threadId) || Promise.resolve()).then(change);
    const settled = run.catch(() => {});
    chains.set(threadId, settled);
    settled.then(() => { if (chains.get(threadId) === settled) chains.delete(threadId); });
    return run;
  }

  async _insertMessagesNow(threadId, messages) {
    const row = await this.sqlite.get("SELECT MAX(seq) AS maxSeq FROM messages WHERE thread_id = ?", [threadId]);
    let seq = (row?.maxSeq ?? -1) + 1;
    const now = Date.now();
    await this.sqlite.batch(messages.map((message) => this._insertOp(threadId, seq++, message, now)));
  }

  /** The end of a conversation, oldest first: [{ seq, message }]. */
  async lastRows(threadId, limit = 400) {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT seq, data FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?", [threadId, limit]);
    return rows.reverse().map((r) => ({ seq: r.seq, message: JSON.parse(r.data) }));
  }

  _removeFrom(threadId, fromSeq) {
    return [
      { type: "run", sql: "DELETE FROM messages WHERE thread_id = ? AND seq >= ?", params: [threadId, fromSeq] },
      { type: "run", sql: "DELETE FROM messages_fts WHERE thread_id = ? AND seq >= ?", params: [threadId, fromSeq] },
      { type: "run", sql: "DELETE FROM memory_vectors WHERE thread_id = ? AND answer_seq >= ?", params: [threadId, fromSeq] },
      { type: "run", sql: "UPDATE threads SET context_tokens = NULL, context_tokens_seq = NULL WHERE thread_id = ? AND context_tokens_seq >= ?", params: [threadId, fromSeq] },
    ];
  }

  /** Retry and Regenerate (AskAgain): the end of the conversation from `fromSeq` on is taken out, `instead` stands in
   * its place, both or neither. Returns the rows taken out, for putBack(). The one place where stored messages go
   * without the person clearing or deleting the conversation. */
  async takeBack(threadId, fromSeq, instead = []) {
    await this._ensure();
    let taken = [];
    await this._inOrder(threadId, async () => {
      taken = await this.sqlite.all("SELECT seq, role, content, data, created_at FROM messages WHERE thread_id = ? AND seq >= ? ORDER BY seq", [threadId, fromSeq]);
      await this.sqlite.batch([...this._removeFrom(threadId, fromSeq), ...instead.map((message, i) => this._insertOp(threadId, fromSeq + i, message, Date.now()))]);
    });
    return taken;
  }

  /** The rows takeBack() returned stand there again instead of the attempt that failed. What the person added to that attempt follows them, then `after`. */
  async putBack(threadId, fromSeq, taken, after = []) {
    await this._ensure();
    await this._inOrder(threadId, async () => {
      const since = await this.sqlite.all("SELECT data, created_at FROM messages WHERE thread_id = ? AND seq >= ? ORDER BY seq", [threadId, fromSeq]);
      const added = since.map((r) => ({ message: JSON.parse(r.data), at: r.created_at })).filter(({ message: m }) => m.role === "user" && m.steered);
      let seq = taken.length ? taken[taken.length - 1].seq + 1 : fromSeq;
      await this.sqlite.batch([...this._removeFrom(threadId, fromSeq),
        ...taken.map((r) => ({ type: "run", sql: INSERT_MESSAGE, params: [threadId, r.seq, r.role, r.content, r.data, r.created_at] })),
        ...[...added, ...after.map((message) => ({ message, at: Date.now() }))].map(({ message, at }) => this._insertOp(threadId, seq++, message, at))]);
    });
  }

  _insertOp(threadId, seq, message, at) {
    return { type: "run", sql: INSERT_MESSAGE, params: [threadId, seq, message?.role ?? null, message?.content != null ? String(message.content) : null, JSON.stringify(message), at] };
  }

  /** Full, permanent display history -- every message ever sent in this thread, in
   * order, regardless of compaction. Used by the chat UI's initial hydrate and by
   * getHistory(). For a long thread, prefer loadPage() to avoid pulling everything at
   * once. */
  async load(threadId) {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT data FROM messages WHERE thread_id = ? ORDER BY seq ASC", [threadId]);
    return rows.map((r) => JSON.parse(r.data));
  }

  /** Paginated display history for "scroll up to load more" -- returns the page of
   * messages immediately before `beforeSeq` (or the most recent page if omitted),
   * oldest-first within the page, plus whether an older page still exists. Storage
   * primitive for the client's incremental-history-on-scroll-up UI (a distinct,
   * follow-up client wiring task -- this method is what it will call). */
  async loadPage(threadId, { beforeSeq = null, limit = 50 } = {}) {
    await this._ensure();
    const rows = beforeSeq == null
      ? await this.sqlite.all("SELECT seq, data FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?", [threadId, limit + 1])
      : await this.sqlite.all("SELECT seq, data FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?", [threadId, beforeSeq, limit + 1]);
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
    return {
      // seq lets the client find a search hit (messageIndex is a seq) in a partly loaded thread.
      messages: page.map((r) => ({ ...JSON.parse(r.data), seq: r.seq })),
      oldestSeq: page.length ? page[0].seq : null,
      hasMore,
    };
  }

  /** Display history trimmed to what the model should see on the next turn: if a
   * compaction summary exists, [summaryMessage, ...messagesAfterSummary]; otherwise the
   * full history. An ordinary turn never pays for compacted messages. Preserves the
   * stable summary prefix across turns for prompt caching. Returns [] if no messages
   * exist yet -- does not fabricate an empty-history system message.
   *
   * Note on compaction-row lookup: uses load() directly if the thread has never
   * compacted, which is the common case. */
  async loadAgentContext(threadId) {
    const { summaryMessage, recent } = await this._loadAgentContextRows(threadId);
    return summaryMessage ? [summaryMessage, ...recent.map((r) => r.message)] : recent.map((r) => r.message);
  }

  /** Same as loadAgentContext, but keeps each recent message's seq attached -- used
   * only by HistoryCompactor, which needs to know exactly which seq a new compaction
   * round should cover. Not for general use (plain message objects have no seq field
   * outside this pairing). */
  async _loadAgentContextRows(threadId) {
    await this._ensure();
    const thread = await this.sqlite.get("SELECT compacted_summary, compacted_through_seq FROM threads WHERE thread_id = ?", [threadId]);
    const throughSeq = thread?.compacted_through_seq ?? -1;
    const rows = await this.sqlite.all("SELECT seq, data FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC", [threadId, throughSeq]);
    // Compaction markers (role "compaction") are display-only events, never model context.
    const recent = rows.map((r) => ({ seq: r.seq, message: JSON.parse(r.data) })).filter((r) => r.message?.role !== "compaction");
    const summaryMessage = thread?.compacted_summary ? { role: "system", content: thread.compacted_summary, compactedSummary: true } : null;
    return { summaryMessage, recent };
  }

  /** Switch a thread's backend/model/thinking level; applies from its next turn.
   * Only the fields given change (`undefined` leaves one as is, `null` clears the level). */
  async setThreadModel(threadId, { backendId, model, thinkingLevel } = {}) {
    await this._ensure();
    const existing = await this.sqlite.get("SELECT thread_id FROM threads WHERE thread_id = ?", [threadId]);
    if (!existing) {
      const now = Date.now();
      await this._createThreadRow(threadId, { title: null, pinned: false, starred: false, archived: false, unreadCount: 0, createdAt: now, updatedAt: now, backendId: backendId ?? null, model: model ?? null });
    } else {
      if (backendId !== undefined) await this.sqlite.run("UPDATE threads SET backend_id = ? WHERE thread_id = ?", [backendId, threadId]);
      if (model !== undefined) await this.sqlite.run("UPDATE threads SET model = ? WHERE thread_id = ?", [model, threadId]);
    }
    if (thinkingLevel !== undefined) {
      await this.sqlite.run("UPDATE threads SET thinking_level = ? WHERE thread_id = ?", [thinkingLevel && thinkingLevel !== "default" ? thinkingLevel : null, threadId]);
    }
    return this.getThread(threadId);
  }

  async append(threadId, newMessages, tokenUsage = null, options = {}) {
    await this._ensure();
    const promptTokens = Number(tokenUsage?.promptTokens || 0);
    const completionTokens = Number(tokenUsage?.completionTokens || 0);
    const totalTokens = Number(tokenUsage?.totalTokens || (promptTokens + completionTokens));

    const existing = await this.sqlite.get("SELECT thread_id, backend_id, model FROM threads WHERE thread_id = ?", [threadId]);
    if (!existing) {
      const now = Date.now();
      await this._createThreadRow(threadId, {
        title: null, pinned: false, starred: false, archived: false, unreadCount: 0,
        createdAt: now, updatedAt: now,
        totalTokens, promptTokens, completionTokens,
        backendId: options.backendId || null,
        model: options.model || null,
      });
    } else {
      await this.sqlite.run(
        "UPDATE threads SET updated_at = ?, total_tokens = total_tokens + ?, prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ? WHERE thread_id = ?",
        [Date.now(), totalTokens, promptTokens, completionTokens, threadId]
      );
    }
    await this._insertMessages(threadId, newMessages);
    return this.load(threadId);
  }

  /** Records a compaction round: `summaryText` covers every display message with
   * seq <= throughSeq going forward (loadAgentContext then serves [summary, ...after])
   * -- the `messages` table itself is never touched, so the full display history stays
   * intact and scrollable no matter how many times a thread compacts. */
  async compactContext(threadId, { summaryText, throughSeq, marker = null }) {
    await this._ensure();
    // The measured context size is stale once the context shrinks; the next turn reports it again.
    await this.sqlite.run("UPDATE threads SET compacted_summary = ?, compacted_through_seq = ?, compacted_at = ?, context_tokens = NULL, context_tokens_seq = NULL WHERE thread_id = ?", [summaryText, throughSeq, Date.now(), threadId]);
    // A display-only event in the thread, so the person sees where earlier messages were summarized.
    if (marker) await this._insertMessages(threadId, [{ role: "compaction", content: null, timestamp: Date.now(), ...marker }]);
  }

  /** Records the context size the provider reported for the thread's last full-context
   * call, and the last message seq it covered. */
  async setContextTokens(threadId, tokens, { overheadTokens = null, throughSeq = null } = {}) {
    await this._ensure();
    const round = (n) => (Number.isFinite(n) ? Math.round(n) : null);
    await this.sqlite.run("UPDATE threads SET context_tokens = ?, context_overhead_tokens = COALESCE(?, context_overhead_tokens), context_tokens_seq = ? WHERE thread_id = ?", [round(tokens), round(overheadTokens), round(throughSeq), threadId]);
  }

  /** Sets one of pinned/starred/archived without touching messages or updatedAt. */
  async setFlag(threadId, flag, value) {
    if (!FLAGS.includes(flag)) throw new Error(`Unknown thread flag '${flag}'.`);
    await this._ensure();
    const existing = await this.sqlite.get("SELECT thread_id FROM threads WHERE thread_id = ?", [threadId]);
    if (!existing) {
      const now = Date.now();
      await this._createThreadRow(threadId, { title: null, pinned: false, starred: false, archived: false, unreadCount: 0, createdAt: now, updatedAt: now });
    }
    await this.sqlite.run(`UPDATE threads SET ${FLAG_COLUMNS[flag]} = ? WHERE thread_id = ?`, [value ? 1 : 0, threadId]);
    if (flag === "noMemory" && value) await this.sqlite.run("DELETE FROM memory_vectors WHERE thread_id = ?", [threadId]);
    return this.sqlite.get("SELECT * FROM threads WHERE thread_id = ?", [threadId]);
  }

  async markRead(threadId) {
    await this._ensure();
    await this.sqlite.run("UPDATE threads SET unread_count = 0 WHERE thread_id = ?", [threadId]);
  }

  async incrementUnread(threadId) {
    await this._ensure();
    await this.sqlite.run("UPDATE threads SET unread_count = unread_count + 1 WHERE thread_id = ?", [threadId]);
  }

  /** { threadId, title, createdAt, updatedAt, messageCount, pinned, starred, archived,
   * unreadCount, totalTokens, promptTokens, completionTokens, backendId, model }[], newest-updated first. */
  /**
   * One page of the thread list -- pinned first, then newest -- with the total, so a
   * list of thousands draws its first screen at once. `filter` is the sidebar's (all hides
   * archived; any is everything), `query` matches the title, `include` adds threads by id that
   * fall outside the page (the open one). Internal conversations (calls, sub-agents) never show.
   */
  async listThreadPage({ limit = 100, offset = 0, filter = "any", query = "", include = [] } = {}) {
    await this._ensure();
    const where = ["t.thread_id NOT LIKE 'voip-%'", "t.thread_id NOT LIKE 'subagent-%'"];
    const params = [];
    if (filter === "all") where.push("t.archived = 0");
    else if (filter === "pinned") where.push("t.pinned = 1 AND t.archived = 0");
    else if (filter === "unread") where.push("t.unread_count > 0");
    else if (filter === "starred") where.push("t.starred = 1");
    else if (filter === "archived") where.push("t.archived = 1");
    const needle = String(query || "").trim().toLowerCase();
    if (needle) {
      where.push("(lower(coalesce(t.title, '')) LIKE ? ESCAPE '\\' OR t.thread_id LIKE ? ESCAPE '\\')");
      const like = `%${needle.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`;
      params.push(like, like);
    }
    const clause = `WHERE ${where.join(" AND ")}`;
    const size = Math.max(1, Math.min(1000, Number(limit) || 100));
    const skip = Math.max(0, Number(offset) || 0);
    const [count] = await this.sqlite.all(`SELECT COUNT(*) AS n FROM threads t ${clause}`, params);
    const rows = await this.sqlite.all(`${THREAD_COLUMNS} ${clause} ORDER BY t.pinned DESC, t.updated_at DESC LIMIT ? OFFSET ?`, [...params, size, skip]);
    const ids = new Set(rows.map((r) => r.thread_id));
    const extra = (Array.isArray(include) ? include : []).filter((id) => typeof id === "string" && id && !ids.has(id)).slice(0, 20);
    if (extra.length) rows.push(...await this.sqlite.all(`${THREAD_COLUMNS} WHERE t.thread_id IN (${extra.map(() => "?").join(",")})`, extra));
    return { threads: rows.map(threadFromRow), total: count?.n || 0, offset: skip, limit: size };
  }

  async listThreads() {
    await this._ensure();
    const rows = await this.sqlite.all(`
      SELECT t.thread_id, t.title, t.pinned, t.starred, t.archived, t.unread_count, t.created_at, t.updated_at,
             t.total_tokens, t.prompt_tokens, t.completion_tokens, t.backend_id, t.model, t.thinking_level, t.no_memory,
             (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS message_count
      FROM threads t
      ORDER BY t.updated_at DESC
    `);
    return rows.map(threadFromRow);
  }

  async setTitle(threadId, title) {
    await this._ensure();
    const existing = await this.sqlite.get("SELECT thread_id FROM threads WHERE thread_id = ?", [threadId]);
    if (!existing) {
      const now = Date.now();
      await this._createThreadRow(threadId, { title, pinned: false, starred: false, archived: false, unreadCount: 0, createdAt: now, updatedAt: now });
      return;
    }
    await this.sqlite.run("UPDATE threads SET title = ? WHERE thread_id = ?", [title, threadId]);
  }

  async clear(threadId) { return this._remove(threadId); }

  /** Everything of a conversation goes in one step; `gone`: it is also marked as deleted first. */
  async _remove(threadId, { gone = false } = {}) {
    await this._ensure();
    const drop = (table) => ({ type: "run", sql: `DELETE FROM ${table} WHERE thread_id = ?`, params: [threadId] });
    await this.sqlite.batch([
      ...(gone ? [{ type: "run", sql: "INSERT OR REPLACE INTO deleted_threads (thread_id, deleted_at) VALUES (?, ?)", params: [threadId, Date.now()] }, drop("drafts")] : []),
      ...["messages", "messages_fts", "memory_vectors", "threads", "thread_inbox", "turn_progress"].map(drop),
    ]);
    if (!isPlainId(threadId)) return; // no file was ever kept under such an id
    try {
      await rm(idPath(this.legacyDir, threadId, ".json"), { force: true });
      await rm(idPath(this.legacyDir, threadId, ".archive.jsonl"), { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }

  // --- Run-queue inbox ---

  async inboxAdd(threadId, item) {
    await this._ensure();
    const row = await this.sqlite.get(
      "INSERT INTO thread_inbox (thread_id, kind, payload, state, created_at) VALUES (?, ?, ?, 'queued', ?) RETURNING id",
      [threadId, String(item?.kind || "user"), JSON.stringify(item?.payload ?? {}), Date.now()],
    );
    return row?.id ?? null;
  }

  async inboxMarkRunning(id) {
    await this._ensure();
    await this.sqlite.run("UPDATE thread_inbox SET state = 'running' WHERE id = ?", [id]);
  }

  async inboxRemove(id) {
    await this._ensure();
    await this.sqlite.run("DELETE FROM thread_inbox WHERE id = ?", [id]);
  }

  // --- Turn progress ---

  async progressPut(threadId, data) {
    await this._ensure();
    await this.sqlite.run(
      "INSERT INTO turn_progress (thread_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      [threadId, JSON.stringify(data ?? {}), Date.now()],
    );
  }

  async progressClear(threadId) {
    await this._ensure();
    await this.sqlite.run("DELETE FROM turn_progress WHERE thread_id = ?", [threadId]);
  }

  /** [{ threadId, data, updatedAt }] */
  async progressList() {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT thread_id, data, updated_at FROM turn_progress ORDER BY updated_at");
    return rows.map((row) => {
      let data = {};
      try { data = JSON.parse(row.data); } catch { /* keep {} */ }
      return { threadId: row.thread_id, data, updatedAt: row.updated_at };
    });
  }

  /** Every inbox row, oldest first: [{ id, threadId, kind, payload, state, createdAt }]. */
  async inboxList() {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT id, thread_id, kind, payload, state, created_at FROM thread_inbox ORDER BY id");
    return rows.map((row) => {
      let payload = {};
      try { payload = JSON.parse(row.payload); } catch { /* keep {} */ }
      return { id: row.id, threadId: row.thread_id, kind: row.kind, payload, state: row.state, createdAt: row.created_at };
    });
  }

  /** Permanently deletes a thread. From here on every write to it fails with THREAD_DELETED. */
  async deleteThread(threadId) { await this._remove(threadId, { gone: true }); }

  async isDeleted(threadId) {
    await this._ensure();
    return Boolean(await this.sqlite.get("SELECT 1 AS gone FROM deleted_threads WHERE thread_id = ?", [threadId]));
  }

  /** The person starts a new conversation under one of the fixed names. Any other deleted id stays refused. */
  async startAgain(threadId) {
    await this._ensure();
    if (FIXED_CONVERSATIONS.includes(threadId)) await this.sqlite.run("DELETE FROM deleted_threads WHERE thread_id = ?", [threadId]);
  }

  /**
   * Give back the space of deleted conversations. Deleting rows leaves free pages in
   * threads.db that SQLite reuses but never returns to the disk; on a test laptop, 14.5k leftover probe
   * conversations held most of a 299 MB file. Conversations themselves are never trimmed: this
   * only compacts free pages, and only when they are a large share of the file (at least
   * `minFreeBytes` and `minFraction` of it), so it runs about once after a big cleanup and is a
   * no-op otherwise. VACUUM rewrites the file, so it needs that much free disk; it is skipped
   * without it. With auto_vacuum=INCREMENTAL, incremental_vacuum is enough.
   */
  async reclaimFreeSpace({ minFreeBytes = 32 * 1024 * 1024, minFraction = 0.25 } = {}) {
    await this._ensure();
    const number = async (pragma) => Number(Object.values((await this.sqlite.get(`PRAGMA ${pragma}`)) || {})[0] || 0);
    const pageSize = await number("page_size");
    const pages = await number("page_count");
    const freePages = await number("freelist_count");
    const freeBytes = freePages * pageSize;
    const before = pages * pageSize;
    if (freeBytes < minFreeBytes || freePages < pages * minFraction) return { vacuumed: false, freeBytes, sizeBytes: before };
    const autoVacuum = await number("auto_vacuum");
    if (autoVacuum !== 2) {
      // VACUUM writes a full copy of the database next to it: measured now, at this folder.
      const { availableBytes } = await freeSpaceAt(this.dir);
      if (availableBytes < before + 64 * 1024 * 1024) {
        return { vacuumed: false, freeBytes, sizeBytes: before, reason: "low-disk" };
      }
      await this.sqlite.exec("VACUUM");
    } else {
      await this.sqlite.exec("PRAGMA incremental_vacuum");
    }
    await this.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const after = (await number("page_count")) * pageSize;
    return { vacuumed: true, freeBytes, sizeBytes: before, afterBytes: after };
  }

  /** Full-message-content search over the permanent display history via the FTS5
   * index -- matches AppBuilder's WorkspaceSidebar search overlay. Case-insensitive
   * (unicode61 tokenizer). Pass `threadId` to scope the search to one conversation
   * (used by the agent's own search_conversation_history tool); omitted, it searches
   * across every thread (used by the sidebar's cross-thread search). Since `messages`
   * is never trimmed by compaction, this reaches the thread's entire history either
   * way, not just its live agent-context window.
   * Returns [{ threadId, title, messageIndex, role, snippet }], most-recently-updated
   * threads first, capped at maxResults. */
  async searchMessages(query, { maxResults = 50, threadId = null } = {}) {
    const needle = String(query ?? "").trim();
    if (!needle) return [];
    await this._ensure();
    const escaped = needle.replace(/"/g, '""');
    const params = [`"${escaped}"`];
    let whereThread = "";
    if (threadId) {
      whereThread = "AND f.thread_id = ?";
      params.push(threadId);
    }
    params.push(maxResults);
    let rows;
    try {
      rows = await this.sqlite.all(
        `SELECT f.thread_id, f.seq, f.role, snippet(messages_fts, 0, '…', '…', '…', 12) AS snippet,
                t.title, t.updated_at
         FROM messages_fts f
         JOIN threads t ON t.thread_id = f.thread_id
         WHERE messages_fts MATCH ? ${whereThread}
         ORDER BY t.updated_at DESC
         LIMIT ?`,
        params
      );
    } catch {
      // A query FTS5 can't parse (bare punctuation, etc.) -- fail soft to no results
      // rather than surfacing a syntax error from the search box.
      return [];
    }
    return rows.map((r) => ({ threadId: r.thread_id, title: r.title || null, messageIndex: r.seq, role: r.role, snippet: r.snippet }));
  }

  // --- Memory across conversations ---

  /** Exchanges not yet embedded for `model`, oldest first: a user message (not a wake-up or a
   * harness note) and the Assistant's next answer with text. Remembered conversations only. */
  async memoryUnindexed(model, { limit = 50, threadId = null } = {}) {
    await this._ensure();
    const threads = await this.sqlite.all(
      `SELECT thread_id FROM threads WHERE no_memory = 0 ${threadId ? "AND thread_id = ?" : ""} ORDER BY updated_at DESC`, threadId ? [threadId] : []);
    const out = [];
    for (const { thread_id: id } of threads) {
      const done = new Set((await this.sqlite.all("SELECT user_seq FROM memory_vectors WHERE thread_id = ? AND model = ?", [id, model])).map((r) => r.user_seq));
      const rows = await this.sqlite.all("SELECT seq, role, data FROM messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY seq", [id]);
      let pending = null;
      for (const row of rows) {
        let m;
        try { m = JSON.parse(row.data); } catch { continue; }
        if (row.role === "user") {
          const real = typeof m.content === "string" && m.content.trim() && !m.harnessNote && (!m.wakeKind || m.wakeKind === "user");
          pending = real ? { seq: row.seq, message: m } : pending;
        } else if (pending && typeof m.content === "string" && m.content.trim()) {
          if (!done.has(pending.seq)) out.push({ threadId: id, userSeq: pending.seq, answerSeq: row.seq, user: pending.message, answer: m });
          pending = null;
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }

  async memoryPut(rows) {
    await this._ensure();
    if (!rows.length) return;
    const now = Date.now();
    await this.sqlite.batch(rows.map((r) => ({
      type: "run",
      sql: "INSERT OR REPLACE INTO memory_vectors (thread_id, user_seq, answer_seq, model, text, vector, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM threads WHERE thread_id = ? AND no_memory = 0)",
      params: [r.threadId, r.userSeq, r.answerSeq, r.model, r.text, Buffer.from(Float32Array.from(r.vector).buffer), now, r.threadId],
    })));
  }

  /** How many remembered exchanges each model has indexed: Map(model -> count). */
  async memoryCounts() {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT v.model, COUNT(*) AS count FROM memory_vectors v JOIN threads t ON t.thread_id = v.thread_id WHERE t.no_memory = 0 GROUP BY v.model");
    return new Map(rows.map((r) => [r.model, Number(r.count)]));
  }

  /** Every remembered exchange's vector for `model` (brute-force search; see design §20.9). */
  async memoryVectors(model) {
    await this._ensure();
    const rows = await this.sqlite.all(
      `SELECT v.thread_id, v.user_seq, v.answer_seq, v.text, v.vector, v.created_at, t.title
       FROM memory_vectors v JOIN threads t ON t.thread_id = v.thread_id
       WHERE v.model = ? AND t.no_memory = 0`, [model]);
    return rows.map((r) => {
      const buf = Buffer.isBuffer(r.vector) ? r.vector : Buffer.from(r.vector);
      return { threadId: r.thread_id, userSeq: r.user_seq, answerSeq: r.answer_seq, text: r.text, title: r.title || null, createdAt: r.created_at,
        vector: new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    });
  }

  /** Keyword hits on user/assistant messages of remembered conversations: [{threadId, seq, role}]. */
  /** Messages matching any word of `query`, best first. `userOnly`: only the person's own messages,
   * each with its text (`content`), so a caller can look for something they said (a decision). */
  // skipPrefix: threads left out before the limit, not after it (b3 on a test VM, 2026-12-11: fourteen "Find venue" helper
  // threads filled the top 40 for "venue", so the "Launch venue" chat the person had just written was never a hit)
  async memoryKeyword(query, { limit = 30, userOnly = false, skipPrefix = null } = {}) {
    await this._ensure();
    const words = String(query || "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];
    if (!words.length) return [];
    const match = [...new Set(words)].slice(0, 12).map((w) => `"${w}"`).join(" OR ");
    const skip = skipPrefix ? `${String(skipPrefix).replace(/[\\%_]/gu, (c) => `\\${c}`)}%` : null;
    try {
      const rows = await this.sqlite.all(
        `SELECT f.thread_id, f.seq, f.role${userOnly ? ", f.content" : ""} FROM messages_fts f JOIN threads t ON t.thread_id = f.thread_id
         WHERE messages_fts MATCH ? AND f.role IN (${userOnly ? "'user'" : "'user', 'assistant'"}) AND t.no_memory = 0${skip ? " AND t.thread_id NOT LIKE ? ESCAPE '\\'" : ""}
         ORDER BY bm25(messages_fts) LIMIT ?`, skip ? [match, skip, limit] : [match, limit]);
      return rows.map((r) => ({ threadId: r.thread_id, seq: Number(r.seq), role: r.role, ...(userOnly ? { content: String(r.content ?? "") } : {}) }));
    } catch { return []; }
  }

  /** Messages of one conversation from seq `from` to `to` (display rows, compaction markers left out). */
  async messagesBetween(threadId, from, to) {
    await this._ensure();
    const rows = await this.sqlite.all("SELECT seq, data FROM messages WHERE thread_id = ? AND seq BETWEEN ? AND ? ORDER BY seq", [threadId, from, to]);
    return rows.map((r) => ({ seq: r.seq, message: JSON.parse(r.data) })).filter((r) => r.message?.role !== "compaction");
  }

  async close() {
    if (this.sqlite) {
      await this.sqlite.close();
      this.sqlite = null;
      this.initPromise = null;
    }
  }
}
