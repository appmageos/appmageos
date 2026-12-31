import { createHash, randomUUID } from "node:crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { backoffMs, withDeadline } from "../helpers/online-gate.js";

/** Why a message is still here, as a person reads it (translation keys; {values} are filled in by the page). */
export const CHAT_OUTBOX_REASONS = Object.freeze({
  WAITING: "Waiting to be sent.",
  OFFLINE: "There is no connection to the chat service. The message is sent as soon as it is back.",
  UNKNOWN: "The connection broke while this message was being sent, so it may have arrived. Check before you send it again.",
  REJECTED: "The chat service did not accept this message.",
  ATTACHMENT_MISSING: "{file} is not on this computer any more. Delete this message and attach the file again.",
  EARLIER_VERSION: "This message was not sent. Send it again or delete it.",
  EARLIER_FILES: "These files were not sent. Delete this message and send the files again.",
  ACCOUNT_REMOVED: "The account of this conversation is no longer connected.",
  CANNOT_SEND: "Messages can't be sent in this conversation.",
  NOT_SENT: "The message could not be sent. Try again."
});

/** Errors of the bridge that are raised before it hands anything to the provider. */
const NEVER_HANDED_OVER = /^(?:WhatsApp bridge not connected|WhatsApp bridge manager unavailable|Cannot reach WhatsApp daemon|WhatsApp daemon did not create its socket|WhatsApp socket not found)/u;

/**
 * What a failed attempt means for the message:
 *   waiting   it did not go out and is tried again by itself;
 *   failed    it did not go out and a person has to decide something first;
 *   uncertain it may have gone out. It is never sent again without the person saying so.
 */
export function chatSendFailure(error) {
  if (error?.notHandedOver === true || NEVER_HANDED_OVER.test(String(error?.message || ""))) return { status: "waiting", code: "OFFLINE", values: {} };
  if (Object.hasOwn(CHAT_OUTBOX_REASONS, error?.code ?? "")) return { status: "failed", code: error.code, values: error.filename ? { file: error.filename } : {} };
  if (/^Media file not found/u.test(String(error?.message || ""))) return { status: "failed", code: "ATTACHMENT_MISSING", values: { file: error?.filename || "" } };
  return { status: "uncertain", code: "UNKNOWN", values: {} };
}

const parse = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };

/** The state and reason of an outbox row, as it goes with its message. */
export function outboxView(row) {
  if (!row) return null;
  const code = Object.hasOwn(CHAT_OUTBOX_REASONS, row.error_code ?? "") ? row.error_code : "WAITING";
  return { id: row.id, status: row.state === "editing" ? "waiting" : row.state, reason: { code, text: CHAT_OUTBOX_REASONS[code], values: parse(row.error_detail) }, attempts: row.attempts || 0, nextAttemptAt: row.next_retry_at || null };
}

/** The message ids of one press of Send: the same press always gives the same ids. */
export const messageIdFor = (conversationId, sendKey, index) => `out_${createHash("sha256").update(`${conversationId}\n${sendKey}\n${index}`).digest("hex").slice(0, 32)}`;

/**
 * How a message's state is kept in its own row. The outbox row holds the exact state; this one is what 0.3.0 reads when
 * a person starts it again after an update. It shows every word it doesn't know as "Sent", so a message that is not, or
 * perhaps not, sent is kept under one it shows as still on its way.
 */
export const storedState = (status) => (status === "waiting" || status === "uncertain" ? "queued" : status);

/**
 * What a start has to put right, as operations of one step; reads only columns every version has, and is safe to repeat.
 *   - A send 0.3.0 left in its queue (chat_mutations) is taken out, so that neither version sends it by itself: a person decides.
 *   - A message being sent when the session ended may have arrived.
 *   - 0.3.0 ran in between: a message that arrived or was deleted there leaves the outbox, and one that waited while
 *     0.3.0 sent something in the same conversation waits for the person, who may have written it again.
 */
export async function takeOverOperations(db, now = new Date().toISOString()) {
  const steps = [], run = (sql, params = []) => steps.push({ type: "run", sql, params });
  const settle = (row, state, code) => {
    run("UPDATE messages SET local_state = ? WHERE id = ?", [storedState(state), row.message_id]);
    run("UPDATE chat_outbox SET state = ?, error_code = ?, updated_at = ? WHERE id = ?", [state, code, now, row.id]);
  };
  const rows = await db.all(`SELECT o.id, o.message_id, o.conversation_id, o.state, o.attempts, o.created_at, m.id AS there, m.local_state, m.deleted_at,
      (SELECT COUNT(*) FROM message_parts p WHERE p.message_id = m.id AND p.kind <> 'text') AS files
    FROM chat_outbox o LEFT JOIN messages m ON m.id = o.message_id ORDER BY o.created_at, o.rowid`);
  const sends = await db.all("SELECT message_id, conversation_id, state, attempt_count, last_error, created_at FROM chat_mutations WHERE operation = 'send' ORDER BY created_at");
  const sendOf = new Map(sends.map((s) => [s.message_id, s]));
  for (const row of rows) {
    if (!row.there || row.deleted_at || ["sent", "delivered", "read", "played", "server_acknowledged"].includes(row.local_state)) {
      run("DELETE FROM chat_outbox WHERE id = ?", [row.id]);
    } else if (row.local_state === "received" && row.state === "waiting") {
      // "Received" is no state of one's own message. Never tried and not taken over by 0.3.0: it simply waits; else a person decides.
      if (row.attempts || sendOf.has(row.message_id)) settle(row, "uncertain", "UNKNOWN");
      else if (sends.some((s) => s.conversation_id === row.conversation_id && s.created_at > row.created_at)) settle(row, "failed", "EARLIER_VERSION");
      else run("UPDATE messages SET local_state = ? WHERE id = ?", [storedState("waiting"), row.message_id]);
    } else if (["queued", "retry_wait", "sent"].includes(row.state)) {
      const sent = sendOf.get(row.message_id);
      if (!sent || sent.state === "completed" || !["sending", "queued", "failed", "uncertain"].includes(row.local_state)) { run("DELETE FROM chat_outbox WHERE id = ?", [row.id]); continue; }
      const neverTried = sent.state === "pending" && !sent.attempt_count;
      if (row.files > 1) settle(row, "failed", "EARLIER_FILES"); // refused by 0.3.0 before handing anything over
      else if (neverTried || (sent.state === "retry" && chatSendFailure({ message: sent.last_error }).status !== "uncertain")) settle(row, "failed", "EARLIER_VERSION");
      else settle(row, "uncertain", "UNKNOWN");
    } else if (row.state === "sending") settle(row, "uncertain", "UNKNOWN");
    else if (row.state === "waiting" && sends.some((s) => s.conversation_id === row.conversation_id && s.created_at > row.created_at)) settle(row, "failed", "EARLIER_VERSION");
    else if (row.state === "editing") {
      run("UPDATE chat_outbox SET state = CASE WHEN error_code = 'UNKNOWN' THEN 'uncertain' WHEN error_code IS NULL OR error_code = 'OFFLINE' THEN 'waiting' ELSE 'failed' END WHERE id = ?", [row.id]);
    }
  }
  if (sends.length) run("DELETE FROM chat_mutations WHERE operation = 'send'");
  return steps;
}

/**
 * Messages on their way (Chat usage.md S1-S6), after Mail's MailOutbox. A message and its row here are stored together
 * before the first attempt; the row goes when the provider took the message or a person takes it out. What is sent
 * is read from the message itself. One attempt at a time holds a message: it is claimed in the database first, so a
 * retry, a second press of Send and a reconnect never send it twice, and one that was being sent when the session
 * ended is found as such and not sent again by itself. Messages of one conversation go in the order they were written.
 */
export class ChatOutbox extends BaseClass {
  /**
   * @param {object} deps
   * @param {import("./ChatStorage.js").ChatStorage} deps.storage
   * @param {(message: object) => Promise<object>} deps.prepare what sends this message: { allocateId(), send(providerMessageId), deadlineMs }; throws a coded reason
   * @param {(message: object) => void} [deps.added] a message was stored
   * @param {(message: object) => void} [deps.changed] a message's state changed
   * @param {(message: object) => void} [deps.gaveUp] a message that failed while nobody waited for the answer needs the person now
   * @param {() => boolean} [deps.paused] true while there is no internet
   */
  constructor({ storage, prepare, added = () => {}, changed = () => {}, gaveUp = () => {}, paused = () => false, answerMs = 20_000, now = Date.now }, appServer = null) {
    super(appServer);
    Object.assign(this, { storage, prepare, added, changed, gaveUp, paused, answerMs, now });
    this.lanes = new Map(); // conversationId -> the work queued for it
    this.stopped = false;
    this.timer = null;
  }

  get db() { return this.storage.sqliteDb; }
  _time() { return new Date(this.now()).toISOString(); }

  /** After a start: what the last session, or an earlier version started again in between, left behind. */
  async recover() {
    const steps = await takeOverOperations(this.db, this._time());
    if (steps.length) await this.db.durably(() => this.db.batch(steps));
  }

  /**
   * Stores the messages of one press of Send with their rows, in one step, and starts sending. Asked again with the
   * same key it answers for the same messages. Nothing is sent when storing fails.
   * @param {{ message: object, parts: object[] }[]} entries in the order they go out
   * @param {object[]} [also] further statements of the same step
   */
  async submit(entries, also = []) {
    const now = this._time();
    const rows = entries.map(({ message }) => ({ type: "run",
      sql: "INSERT INTO chat_outbox (id, conversation_id, source_id, message_id, payload_json, state, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 'waiting', ?, ?, ?)",
      params: [randomUUID(), message.conversationId, message.sourceId, message.id, message.id, message.sentAt, now] }));
    let messages, fresh = true;
    try {
      messages = await this.db.durably(() => this.storage.saveNewMessages(entries, [...rows, ...also]));
    } catch (error) {
      messages = (await Promise.all(entries.map(({ message }) => this.storage.getMessage(message.id)))).filter(Boolean);
      if (messages.length !== entries.length) throw error;
      fresh = false;
    }
    if (fresh) for (const message of messages) this.added(message);
    return { messages, fresh, done: this.drain(messages[0].conversationId, { now: fresh }) };
  }

  /** The messages as they are once sent or stopped, or after a while: a caller does not wait for ever. */
  async answer(messages, done) {
    let timer;
    await Promise.race([done, new Promise((resolve) => { timer = setTimeout(resolve, this.answerMs); })]).finally(() => clearTimeout(timer));
    const after = (await Promise.all(messages.map((m) => this.storage.getMessage(m.id)))).filter(Boolean);
    const open = after.find((m) => m.outbox);
    return { ...(open || after[0] || messages[0]), messages: after, success: !open, ...(open ? { queued: open.outbox.status === "waiting" || open.outbox.status === "sending", status: open.outbox.status, reason: open.outbox.reason, error: open.outbox.reason.text } : {}) };
  }

  /** Work of one conversation runs one after another. */
  _lane(conversationId, work) {
    const run = (this.lanes.get(conversationId) || Promise.resolve()).then(() => (this.stopped ? null : work())).catch((error) => {
      this.log?.error?.("The chat outbox stopped early", { conversationId, error: error?.message });
    });
    this.lanes.set(conversationId, run);
    void run.finally(() => { if (this.lanes.get(conversationId) === run) this.lanes.delete(conversationId); });
    return run;
  }

  /** Sends what waits in one conversation, oldest first; one that must wait holds the ones after it. `now`: also before its next try is due. */
  drain(conversationId, { now = false, background = false } = {}) {
    return this._lane(conversationId, async () => {
      const tried = new Set();
      while (!this.stopped) {
        const row = await this.db.get("SELECT id, next_retry_at FROM chat_outbox WHERE conversation_id = ? AND state = 'waiting' ORDER BY created_at, rowid LIMIT 1", [conversationId]);
        if (!row || tried.has(row.id) || (!now && row.next_retry_at && Date.parse(row.next_retry_at) > this.now())) break;
        tried.add(row.id);
        await this._attempt(row.id, { background });
      }
      await this._arm();
    });
  }

  /** Sends what is due in every conversation. `now`: the connection came back. */
  async flush({ now = false } = {}) {
    const rows = await this.db.all("SELECT DISTINCT conversation_id FROM chat_outbox WHERE state = 'waiting'");
    await Promise.all(rows.map((row) => this.drain(row.conversation_id, { now, background: true })));
  }

  /** Wakes for the next try that is due. While there is no internet the reconnect wakes it instead. */
  async _arm() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const next = await this.db.get("SELECT MIN(COALESCE(next_retry_at, '')) AS at FROM chat_outbox WHERE state = 'waiting'").catch(() => null);
    if (this.stopped || next?.at === null || next?.at === undefined) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.paused()) void this.flush().catch(() => {}); }, Math.max(1000, (Date.parse(next.at) || 0) - this.now()));
    this.timer.unref?.();
  }

  async _changed(messageId) {
    const message = await this.storage.getMessage(messageId).catch(() => null);
    if (message) this.changed(message);
    return message;
  }

  /** One attempt; the row and the message say how it went. */
  async _attempt(id, { sendAgain = false, background = false } = {}) {
    const attemptId = randomUUID(), started = Date.now();
    const [claimed] = await this.db.durably(() => this.db.batch([
      { type: "run", sql: `UPDATE chat_outbox SET state = 'sending', attempt_id = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND state IN ('waiting', 'failed'${sendAgain ? ", 'uncertain'" : ""})`, params: [attemptId, this._time(), id] },
      { type: "run", sql: "UPDATE messages SET local_state = 'sending' WHERE id = (SELECT message_id FROM chat_outbox WHERE id = ? AND attempt_id = ?)", params: [id, attemptId] }
    ]));
    if (claimed?.changes !== 1) return;
    const row = await this.db.get("SELECT * FROM chat_outbox WHERE id = ?", [id]);
    await this._changed(row.message_id);
    let handedOver = null;
    try {
      const message = await this.storage.getMessage(row.message_id);
      const sender = await this.prepare(message);
      const providerId = row.provider_send_id || await this._newProviderId(row, attemptId, sender);
      handedOver = Promise.resolve(sender.send(providerId));
      const accepted = await withDeadline(handedOver, sender.deadlineMs || 60_000, "sending a chat message");
      await this.arrived(row.message_id, { providerMessageId: accepted?.providerMessageId || providerId });
    } catch (error) {
      const failure = error?.name === "TimeoutError" ? { status: "uncertain", code: "UNKNOWN", values: {} } : chatSendFailure(error);
      this.log?.warn?.("A chat message was not sent", { outboxId: id, status: failure.status, reason: failure.code, error: error?.message });
      const after = await this._settle(row, attemptId, failure, error?.message);
      if (after?.outbox && failure.status !== "waiting" && (background || Date.now() - started > this.answerMs)) this.gaveUp(after);
      // It took too long to wait for, but may still be answered: then it was sent after all.
      if (error?.name === "TimeoutError") handedOver?.then((accepted) => this.arrived(row.message_id, { providerMessageId: accepted?.providerMessageId || null })).catch(() => {});
    }
  }

  /** The id the provider will know the message by, written down before it is handed over: a second try carries the same one, and its echo is recognised. */
  async _newProviderId(row, attemptId, sender) {
    let providerId;
    try { providerId = await withDeadline(Promise.resolve(sender.allocateId()), 15_000, "a message id"); }
    catch (error) { throw Object.assign(new Error(error?.message || "No message id"), { notHandedOver: true }); }
    await this.db.durably(() => this.db.batch([
      { type: "run", sql: "UPDATE chat_outbox SET provider_send_id = ? WHERE id = ? AND attempt_id = ?", params: [providerId, row.id, attemptId] },
      { type: "run", sql: "UPDATE messages SET provider_message_id = ? WHERE id = ?", params: [providerId, row.message_id] }
    ]));
    return providerId;
  }

  async _settle(row, attemptId, { status, code, values }, technical = null) {
    const next = status === "waiting" ? new Date(this.now() + backoffMs(row.attempts - 1, { baseMs: 5_000, maxMs: 5 * 60_000 })).toISOString() : null;
    await this.db.batch([
      { type: "run", sql: "UPDATE messages SET local_state = ? WHERE id = (SELECT message_id FROM chat_outbox WHERE id = ? AND state = 'sending' AND attempt_id = ?)", params: [storedState(status), row.id, attemptId] },
      { type: "run", sql: "UPDATE chat_outbox SET state = ?, error_code = ?, error_detail = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ? AND state = 'sending' AND attempt_id = ?",
        params: [status, code, JSON.stringify(values || {}), String(technical || "").slice(0, 500) || null, next, this._time(), row.id, attemptId] }
    ]);
    return this._changed(row.message_id);
  }

  /**
   * The provider has the message: its answer, its echo or a delivery receipt says so. Nothing may send it again.
   * A state only moves forward (sent, delivered, read), whatever order the news comes in.
   */
  async arrived(messageId, { state = "sent", providerMessageId = null } = {}) {
    const rank = { sent: 1, delivered: 2, read: 3, played: 3 }[state] || 1;
    await this.db.durably(() => this.db.batch([
      { type: "run", sql: `UPDATE messages SET local_state = ?, failure_reason = NULL, provider_message_id = COALESCE(?, provider_message_id), updated_at = ? WHERE id = ?
          AND CASE local_state WHEN 'read' THEN 3 WHEN 'played' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 WHEN 'server_acknowledged' THEN 1 ELSE 0 END < ?`,
        params: [state, providerMessageId, this._time(), messageId, rank] },
      { type: "run", sql: "DELETE FROM chat_outbox WHERE message_id = ?", params: [messageId] }
    ]));
    return this._changed(messageId);
  }

  /** The provider says it did not take a message it was given: the person decides. A second try is a new message to the provider. */
  async rejected(message) {
    if (!message?.isFromSelf || ["delivered", "read", "played"].includes(message.localState)) return;
    const now = this._time();
    await this.db.batch([
      { type: "run", sql: "DELETE FROM chat_outbox WHERE message_id = ?", params: [message.id] },
      { type: "run", sql: `INSERT INTO chat_outbox (id, conversation_id, source_id, message_id, payload_json, state, error_code, attempts, idempotency_key, created_at, updated_at)
          SELECT ?, c.id, c.source_id, ?, '{}', 'failed', 'REJECTED', 1, ?, ?, ? FROM conversations c WHERE c.id = ?`, params: [randomUUID(), message.id, message.id, message.sentAt || now, now, message.conversationId] },
      { type: "run", sql: "UPDATE messages SET local_state = 'failed' WHERE id = ?", params: [message.id] }
    ]);
    const after = await this._changed(message.id);
    if (after?.outbox) this.gaveUp(after);
  }

  _refused(code, error) { return { success: false, code, error }; }
  _row(messageId) { return this.db.get("SELECT * FROM chat_outbox WHERE message_id = ?", [messageId]); }

  /** A person presses Send again. A message that may have arrived goes only with `sendAgain`. */
  async retry(messageId, { sendAgain = false } = {}) {
    const row = await this._row(messageId);
    if (!row) return this._refused("NOT_FOUND", "This message is not waiting to be sent any more.");
    if (row.state === "uncertain" && !sendAgain) return this._refused("MAY_HAVE_ARRIVED", CHAT_OUTBOX_REASONS.UNKNOWN);
    if (row.error_code === "EARLIER_FILES") return this._refused("EARLIER_FILES", CHAT_OUTBOX_REASONS.EARLIER_FILES);
    const message = await this.storage.getMessage(messageId);
    return this.answer([message], row.state === "waiting"
      ? this.drain(row.conversation_id, { now: true })
      : this._lane(row.conversation_id, () => this._attempt(row.id, { sendAgain })));
  }

  /** Holds a message so that nothing sends it while `work` runs; refused when it is being sent now. `work` returns true when the row is gone or replaced. */
  async hold(messageId, work, { states = "'waiting', 'failed', 'uncertain'" } = {}) {
    const row = await this._row(messageId);
    const taken = row && await this.db.durably(() => this.db.run(`UPDATE chat_outbox SET state = 'editing' WHERE id = ? AND state = ? AND state IN (${states})`, [row.id, row.state]));
    if (taken?.changes !== 1) {
      return (await this._row(messageId)) ? this._refused("BEING_SENT", row?.state === "uncertain" ? CHAT_OUTBOX_REASONS.UNKNOWN : "This message is being sent right now.") : this._refused("NOT_FOUND", "This message is not waiting to be sent any more.");
    }
    try {
      return await work(row);
    } finally {
      const back = await this.db.run("UPDATE chat_outbox SET state = ? WHERE id = ? AND state = 'editing'", [row.state, row.id]).catch(() => null);
      await this._changed(messageId);
      if (back?.changes === 1 && row.state === "waiting") void this.drain(row.conversation_id);
    }
  }

  /** Not to be sent: the message and its row go. */
  discard(messageId) {
    return this.hold(messageId, async (row) => {
      const removed = await this.storage.removeMessage(messageId, [{ type: "run", sql: "DELETE FROM chat_outbox WHERE id = ?", params: [row.id] }]);
      void this.drain(row.conversation_id);
      return { success: true, discarded: messageId, ...removed };
    });
  }

  /** The person knows that a message in doubt did arrive. */
  markSent(messageId) {
    return this.hold(messageId, async () => { await this.arrived(messageId); return { success: true, messageId }; }, { states: "'uncertain'" });
  }

  /** Every message that is not sent yet, newest first. */
  async list(conversationId = null) {
    const rows = await this.db.all(`SELECT message_id FROM chat_outbox ${conversationId ? "WHERE conversation_id = ?" : ""} ORDER BY created_at DESC`, conversationId ? [conversationId] : []);
    return (await Promise.all(rows.map((row) => this.storage.getMessage(row.message_id)))).filter(Boolean);
  }

  /** Before the session ends: no new attempt starts, and one under way gets a moment to finish, so it need not be asked about. */
  async settle(ms = 5000) {
    this.stopped = true;
    clearTimeout(this.timer);
    let timer;
    await Promise.race([Promise.allSettled(this.lanes.values()), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }
}
