// AssistantDrafts -- what is written in a conversation's message box and not sent yet: its text and attached files.
//
// Kept in the conversation store, so it survives closing the window, a crash and a restart. Rules:
//  - a chat that was never sent is listed as soon as something is written in it, and gone again when that is deleted;
//  - each save names the revision it was made from; a save from an older one changes nothing and gets the stored draft,
//    so two windows never overwrite each other;
//  - `held` are messages the window sent without knowing yet that they arrived. The server drops the ones it has, so
//    a message that never arrived is still there and one that arrived does not come back;
//  - a stated password is stored masked, as in the messages.
import path from "node:path";
import { maskTyped } from "../secrets/TypedSecrets.js";

const EMPTY = Object.freeze({ text: "", files: [], held: [], revision: 0 });
const parsed = (json) => { try { return JSON.parse(json) || []; } catch { return []; } };

export class AssistantDrafts {
  /** @param {{ store: import("./SqliteThreadStore.js").SqliteThreadStore }} options */
  constructor({ store }) {
    this.store = store;
  }

  async _row(threadId) {
    const row = await this.store.sqlite.get("SELECT text, files, held, revision, updated_at FROM drafts WHERE thread_id = ?", [threadId]);
    return row ? { text: row.text, files: parsed(row.files), held: parsed(row.held), revision: row.revision, updatedAt: row.updated_at } : { ...EMPTY, updatedAt: 0 };
  }

  /** True when the server has this message: stored, or waiting for its turn. */
  async _arrived(threadId, { messageId, text, at = 0 }) {
    const { sqlite } = this.store;
    const stored = await sqlite.get(`SELECT 1 AS there FROM messages WHERE thread_id = ? AND role = 'user'
      AND (json_extract(data, '$.messageId') = ? OR (content = ? AND created_at >= ?)) LIMIT 1`, [threadId, messageId, maskTyped(text), at]);
    if (stored) return true;
    return Boolean(await sqlite.get(`SELECT 1 AS there FROM thread_inbox WHERE thread_id = ?
      AND ? IN (json_extract(payload, '$.options.messageId'), json_extract(payload, '$.options.retry.messageId')) LIMIT 1`, [threadId, messageId]));
  }

  async _notArrived(threadId, held) {
    const left = [];
    for (const message of held) if (!(await this._arrived(threadId, message))) left.push(message);
    return left;
  }

  /** @returns {Promise<{ text: string, files: string[], held: object[], revision: number }>} */
  async get(threadId) {
    await this.store.init();
    const { updatedAt: _at, ...draft } = await this._row(threadId);
    return { ...draft, held: await this._notArrived(threadId, draft.held) };
  }

  /**
   * @param {{ threadId: string, text?: string, files?: string[], held?: Array<{ messageId: string, text: string, at?: number }>, revision?: number }} draft
   * @returns {Promise<{ revision: number, arrived: string[], preview: string|null } | { conflict: true, draft: object }>}
   */
  async save({ threadId, text = "", files = [], held = [], revision = 0 }) {
    await this.store.init();
    return this.store._inOrder(threadId, async () => {
      const { updatedAt: _at, ...now } = await this._row(threadId);
      if (now.revision !== revision) return { conflict: true, draft: { ...now, held: await this._notArrived(threadId, now.held) } };
      const left = await this._notArrived(threadId, held);
      const arrived = held.filter((m) => !left.includes(m)).map((m) => m.messageId);
      const { sqlite } = this.store;
      if (!text.trim() && !files.length && !left.length) {
        await sqlite.batch([
          { type: "run", sql: "DELETE FROM drafts WHERE thread_id = ?", params: [threadId] },
          // The row a draft made for a chat that was never sent goes with it.
          { type: "run", sql: `DELETE FROM threads WHERE thread_id = ? AND title IS NULL AND backend_id IS NULL AND thinking_level IS NULL
            AND pinned = 0 AND starred = 0 AND archived = 0 AND no_memory = 0
            AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = threads.thread_id)
            AND NOT EXISTS (SELECT 1 FROM thread_inbox WHERE thread_id = threads.thread_id)`, params: [threadId] },
        ]);
        return { revision: 0, arrived, preview: null };
      }
      const at = Date.now(), next = Math.max(at, now.revision + 1);
      const masked = maskTyped(text), kept = left.map((m) => ({ messageId: m.messageId, text: maskTyped(m.text), at: m.at || at }));
      const words = [masked, ...kept.map((m) => m.text)].map((s) => s.replace(/\s+/gu, " ").trim()).find(Boolean) || files.map((file) => path.basename(file)).join(", ");
      const preview = words.slice(0, 120);
      await sqlite.batch([
        { type: "run", sql: "INSERT INTO threads (thread_id, created_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO NOTHING", params: [threadId, at, at] },
        { type: "run", sql: `INSERT INTO drafts (thread_id, text, files, held, preview, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET text = excluded.text, files = excluded.files, held = excluded.held, preview = excluded.preview, revision = excluded.revision, updated_at = excluded.updated_at`,
          params: [threadId, masked, JSON.stringify(files), JSON.stringify(kept), preview, next, at] },
      ]);
      return { revision: next, arrived, preview };
    });
  }
}
