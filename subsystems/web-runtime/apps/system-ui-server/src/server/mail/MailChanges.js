import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MOVED } from "./ReceivedMails.js";
import { passes, receiveFailure } from "./receiveReasons.js";

const parse = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };

/**
 * What a person did to a mail (read, starred, moved) that the mail server doesn't know yet, because it could not be
 * reached (Mail usage.md M8). One row per mail holds everything still to be told; it goes only when the server took it or
 * refused it. Until then a sync leaves what the person did as it is.
 */
export class MailChanges extends BaseClass {
  /** @param {(accountId: string) => boolean} [removed] a person removed this account: nothing more is told to it */
  constructor(storage, appServer = null, removed = () => false) { super(appServer); this.storage = storage; this.removed = removed; }
  get db() { return this.storage.sqliteDb; }

  async add(messages, change) {
    const now = new Date().toISOString(), ops = [];
    for (const m of messages) {
      const before = parse((await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [m.id]))?.change_json);
      ops.push({ type: "run", sql: `INSERT INTO mail_changes (message_id, account_id, change_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET change_json = excluded.change_json, updated_at = excluded.updated_at`, params: [m.id, m.accountId, JSON.stringify({ ...before, ...change, unsaid: undefined }), now, now] });
    }
    if (ops.length) await this.db.batch(ops);
  }

  /**
   * Notes, on the disk, a change that is being made right now and could be cut off half way (`copying`, see ImapMailbox.change).
   * unsaid: the person was not told yet that it was done; add() takes that away when it has to wait.
   */
  async put(message, change, last = {}) {
    for (;;) {
      const now = new Date().toISOString(), row = await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [message.id]);
      // What was added since `last` was read or written here is newer than this change, and stays.
      const since = Object.fromEntries(Object.entries(parse(row?.change_json)).filter(([name, value]) => !["copying", "unsaid"].includes(name) && value !== last[name]));
      const { changes } = await this.db.durably(() => (row
        ? this.db.run("UPDATE mail_changes SET change_json = ?, updated_at = ? WHERE message_id = ? AND change_json = ?", [JSON.stringify({ ...change, ...since }), now, message.id, row.change_json])
        : this.db.run("INSERT OR IGNORE INTO mail_changes (message_id, account_id, change_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [message.id, message.accountId, JSON.stringify(change), now, now])));
      if (Number(changes)) return;
    }
  }

  async waiting(messageId) { const row = await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [messageId]); return row ? parse(row.change_json) : null; }

  /** The server took or refused `sent`: that is no longer to be told. What was done to the same mail meanwhile still is, and only that. */
  async settle(messageId, sent) {
    for (;;) {
      const row = await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [messageId]);
      if (!row) return;
      const rest = Object.fromEntries(Object.entries(parse(row.change_json)).filter(([name, value]) => !["copying", "unsaid"].includes(name) && sent[name] !== value));
      const { changes } = Object.keys(rest).length
        ? await this.db.run("UPDATE mail_changes SET change_json = ? WHERE message_id = ? AND change_json = ?", [JSON.stringify(rest), messageId, row.change_json])
        : await this.db.run("DELETE FROM mail_changes WHERE message_id = ? AND change_json = ?", [messageId, row.change_json]);
      if (Number(changes)) return; // otherwise it was added to in this very moment
    }
  }

  /** The server refused `change`: what waited for the mail before (`earlier`) waits again, and what was done meanwhile stays. */
  async takeBack(messageId, change, earlier) {
    for (;;) {
      const row = await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [messageId]);
      if (!row) return;
      const { copying: _copying, unsaid: _unsaid, ...now } = parse(row.change_json);
      for (const [name, value] of Object.entries(change)) if (now[name] === value) { if (earlier?.[name] === undefined) delete now[name]; else now[name] = earlier[name]; }
      if (earlier?.unsaid && Object.keys(now).length) now.unsaid = true;
      const { changes } = Object.keys(now).length
        ? await this.db.run("UPDATE mail_changes SET change_json = ? WHERE message_id = ? AND change_json = ?", [JSON.stringify(now), messageId, row.change_json])
        : await this.db.run("DELETE FROM mail_changes WHERE message_id = ? AND change_json = ?", [messageId, row.change_json]);
      if (Number(changes)) return;
    }
  }

  /** The mails of an account that have a change waiting. */
  async ids(accountId) { return (await this.db.all("SELECT message_id FROM mail_changes WHERE account_id = ?", [accountId])).map((row) => row.message_id); }

  async count(accountId = null) { return Number((await this.db.get(`SELECT COUNT(*) AS n FROM mail_changes${accountId ? " WHERE account_id = ?" : ""}`, accountId ? [accountId] : []))?.n) || 0; }

  /** What waits for an account is no longer told: the account was removed. The mails stay as they are here. */
  async forget(accountId) { await this.db.durably(() => this.db.run("DELETE FROM mail_changes WHERE account_id = ?", [accountId])); }

  /**
   * Tells the server what waits for one account. Stops at the first sign that it can't be reached (that error is thrown).
   * Returns { refused: [{ id, ref, subject, code }], again: [ref] }: the mails whose change was refused, and those whose change was
   * cut off with the session and is done now. Both show the server's state again.
   */
  async send(accountId, box) {
    const refused = [], again = [];
    const rows = await this.db.all(`SELECT c.message_id, c.change_json, m.provider_message_id AS ref, m.subject FROM mail_changes c
      LEFT JOIN mail_messages m ON m.id = c.message_id WHERE c.account_id = ? ORDER BY c.created_at`, [accountId]);
    for (const row of rows) {
      if (this.removed(accountId)) break;
      let code = null, at = row.ref;
      const change = parse(row.change_json);
      const note = async (copying) => {
        const now = (await this.db.get("SELECT change_json FROM mail_changes WHERE message_id = ?", [row.message_id]))?.change_json || row.change_json;
        const next = JSON.stringify({ ...parse(now), copying });
        await this.db.durably(() => this.db.run("UPDATE mail_changes SET change_json = ? WHERE message_id = ? AND change_json = ?", [next, row.message_id, now]));
      };
      if (row.ref === MOVED) continue; // its new place is found with this check, and the change goes with the next
      if (row.ref) {
        try {
          const { ref } = await box.change(row.ref, change, { note, moved: (now) => { at = now; return this.storage.movedTo(row.message_id, now, { durably: true }); } });
          await this.storage.movedTo(row.message_id, ref);
          if (change.unsaid && ref && ref !== MOVED) again.push(ref);
        } catch (error) {
          code = receiveFailure(error);
          if (passes(code) || code === "SIGN_IN") throw error;
          this.log?.warn?.("The mail server refused a change", { messageId: row.message_id, code, error: error?.message });
          refused.push({ id: row.message_id, ref: at, subject: row.subject, code });
        }
      }
      await this.settle(row.message_id, change); // only what was sent
    }
    return { refused, again };
  }
}
