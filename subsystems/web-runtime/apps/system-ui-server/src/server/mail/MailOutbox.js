import { accountAddress } from "../accounts/accountAddress.js";
import { randomUUID } from "node:crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ACCOUNT_PRIVACY_WORDS, isPrivacyError } from "../accounts/accountPrivacy.js";
import { isExplicitRejection } from "../accounts/accountFailure.js";
import { backoffMs, isNetworkError } from "../helpers/online-gate.js";
import { mailbox, newMessageId } from "./mimeMessage.js";

/** Why a mail is still here, as a person reads it (translation keys; {values} are filled in by the page). */
export const OUTBOX_REASONS = Object.freeze({
  WAITING: "Waiting to be sent.",
  HELD: "It is sent in a few seconds. Edit takes it back.",
  LATER: "It is sent on {time}. This computer has to be on then, with you signed in.",
  LATE: "It should have been sent on {time}, but this computer was off or had no connection. Send it now, or change it.",
  OFFLINE: "The mail server can't be reached. It is sent as soon as there is a connection.",
  TEMPORARY: "The mail server asked to wait. Mail tries again by itself.",
  UNKNOWN: "The connection broke while this mail was being sent, so it may have arrived. Check before you send it again.",
  SIGN_IN: "The account needs you to sign in again. Do that in Settings, then send this mail again.",
  CERTIFICATE: ACCOUNT_PRIVACY_WORDS["certificate-not-trusted"],
  NOT_ENCRYPTED: ACCOUNT_PRIVACY_WORDS["not-encrypted"],
  ADDRESS_REFUSED: "The mail server does not accept the address {address}. Correct it, then send this mail again.",
  TOO_LARGE: "This mail is too large for the mail server. Send a link instead of the files.",
  REFUSED: "The mail server refused this mail. Check the addresses and the files, then send it again.",
  ATTACHMENT_MISSING: "{file} is not on this computer. Attach it again or remove it.",
  CANNOT_SEND: "This account can't send mail.",
  ACCOUNT_REMOVED: "The account this mail was written with is no longer connected.",
  NOT_SENT: "The mail could not be sent. Try again."
});

/** How long after it went the same mail, given again without a draft, is still taken for that one (W7). */
const REPEATED_MS = 2 * 60_000;
/** A mail with a time of its own (W17) that is later than this is not sent any more without the person: "see you tonight" would be wrong. */
const TOO_LATE_MS = 12 * 60 * 60_000;
/** The longest wait for the next try of a mail that did not go. */
const MAX_WAIT_MS = 30 * 60_000;
const NEVER_REACHED = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ConnectionRefused|FailedToOpenSocket)$/u;

/**
 * What a failed attempt means for the mail:
 *   waiting   it did not go out and is tried again by itself;
 *   failed    it did not go out and a person has to change something first;
 *   uncertain it may have gone out. It is never sent again without the person saying so.
 */
export function sendFailure(error) {
  const outcome = (status, code, values = {}) => ({ status, code, values });
  if (error?.deliveryUnknown === true) return outcome("uncertain", "UNKNOWN");
  if (isPrivacyError(error)) return outcome("failed", error.code === "not-encrypted" ? "NOT_ENCRYPTED" : "CERTIFICATE");
  if (Object.hasOwn(OUTBOX_REASONS, error?.code ?? "")) return outcome("failed", error.code, error.filename ? { file: error.filename } : {});
  if (error?.code === "SMTP_REFUSED") {
    if (error.smtpCode < 500) return outcome("waiting", "TEMPORARY");
    if (error.smtpStage === "sign-in") return outcome("failed", "SIGN_IN");
    if (error.smtpStage === "recipient") return outcome("failed", "ADDRESS_REFUSED", { address: error.address });
    return outcome("failed", error.smtpCode === 552 ? "TOO_LARGE" : "REFUSED");
  }
  const status = Number(error?.status);
  if (status === 408 || status === 429 || status === 503) return outcome("waiting", "TEMPORARY");
  if (isExplicitRejection(error)) return outcome("failed", "SIGN_IN");
  if (status === 413) return outcome("failed", "TOO_LARGE");
  if (status >= 400 && status < 500) return outcome("failed", "REFUSED");
  const code = String(error?.code || error?.cause?.code || "");
  // An SMTP error before the message was handed over says so itself; a web service's does not.
  if (NEVER_REACHED.test(code) || (error?.deliveryUnknown === false && isNetworkError(error))) return outcome("waiting", "OFFLINE");
  if (status >= 500 || isNetworkError(error) || /^Invalid response/u.test(String(error?.message))) return outcome("uncertain", "UNKNOWN");
  return outcome("failed", "NOT_SENT");
}

const parse = (text, otherwise = {}) => { try { return JSON.parse(text) || otherwise; } catch { return otherwise; } };
/** The time a person chose for this mail (W17), also after attempts that could not reach the server. */
const chosenFor = (row) => row.error_code === "LATER" ? row.next_attempt_at : parse(row.error_detail).sendAt || null;
const isoDate = (text) => !text ? null : /[TZ]/u.test(text) ? text : `${text.replace(" ", "T")}Z`; // rows of earlier versions: SQLite's own form, UTC

/** Out of a person's hands again without a result: a mail that may have arrived is still one that may have arrived. */
const PUT_BACK = "UPDATE mail_outbox SET status = CASE WHEN error_code = 'UNKNOWN' THEN 'uncertain' ELSE 'failed' END, error_code = CASE WHEN COALESCE(error_code, 'HELD') IN ('HELD', 'LATER') THEN 'NOT_SENT' ELSE error_code END WHERE id = ? AND status = 'editing'";

/**
 * Mails on their way (Mail usage.md W5-W7). A mail is written here before the first attempt and leaves only when the server took
 * it (it becomes the copy in Sent) or a person takes it out. One attempt at a time holds a mail: it is claimed in the
 * database first, so a retry, a second press of Send and a sync never send it twice, and one that was being sent when the
 * session ended is found as such and not sent again by itself.
 */
export class MailOutbox extends BaseClass {
  /**
   * @param {object} deps
   * @param {import("./MailStorage.js").MailStorage} deps.storage
   * @param {(accountId: string) => Promise<{ account: object, provider: object, creds: object, renew: Function }>} deps.sender what sends for an account; throws a coded reason
   * @param {() => void} [deps.changed] the list changed
   * @param {(item: object) => void} [deps.gaveUp] a mail sent in the background needs the person now
   */
  constructor({ storage, sender, changed = () => {}, gaveUp = () => {}, answerMs = 20_000, now = Date.now }, appServer = null) {
    super(appServer);
    Object.assign(this, { storage, sender, changed, gaveUp, answerMs, now });
    this.running = new Map(); // id -> the attempt under way
    this.held = new Map(); // id -> the timer of a mail that can still be taken back (W14)
  }

  get db() { return this.storage.sqliteDb; }

  /** After a start: what the last session was doing. A mail then being sent may have arrived. */
  async recover() {
    for (const row of await this.db.all("SELECT * FROM mail_outbox WHERE status IN ('sending', 'editing')")) {
      if (this.running.has(row.id)) continue;
      if (row.status === "sending" && await this._sentCopy(row)) await this._leaves(row.id);
      else if (row.status === "sending") await this._settle(row.id, row.attempt_id, { status: "uncertain", code: "UNKNOWN", values: {} });
      else if (row.error_code === "UNKNOWN") await this.db.run(PUT_BACK, [row.id]);
      // The person had taken it back: it becomes the draft it was meant to be, so that nothing, not even "Send all", sends it.
      else await this._toDraft(row).catch((error) => { this.log?.error?.("A mail that was taken back is still in the Outbox", { outboxId: row.id, error: error?.message }); return this.db.run(PUT_BACK, [row.id]); });
    }
  }

  /** A mail that went leaves the Outbox; that it went is noted in the same step. */
  _leaves(id) {
    return this.db.batch([{ type: "run", sql: "UPDATE mail_given SET went_at = ?, lost = 0 WHERE outbox_id = ?", params: [this.now(), id] }, { type: "run", sql: "DELETE FROM mail_outbox WHERE id = ?", params: [id] }]);
  }

  /**
   * What became of a mail with the same content that was given before (`contentKey` of submit); null when there is none, when it
   * surely did not go, or when it went a while ago: then the same mail is a new one. It is on the disk, so a restart changes nothing.
   */
  async given(contentKey) {
    const now = this.now();
    const before = await this.db.get("SELECT g.outbox_id, g.went_at, g.lost, o.status FROM mail_given g LEFT JOIN mail_outbox o ON o.id = g.outbox_id WHERE g.content_key = ?", [contentKey]);
    if (!before) return null;
    if (before.status) return before.status === "failed" ? null : this._answer(before.outbox_id, null);
    if (before.went_at && Math.abs(now - before.went_at) > REPEATED_MS) return null; // far ahead: the clock was put back
    if (before.went_at && !before.lost) return { success: true };
    // Gone from the Outbox in a way nobody noted: never called sent, and not sent again for now.
    if (!before.lost) await this.db.run("UPDATE mail_given SET went_at = ?, lost = 1 WHERE content_key = ? AND went_at IS NULL", [now, contentKey]);
    return { success: false, queued: false, status: null, code: "OUTCOME_UNKNOWN", error: "It is not known whether this mail was sent. Look in Sent before sending it again." };
  }

  async _sentCopy(row) {
    return row.message_id_header ? this.db.get("SELECT id, thread_id FROM mail_messages WHERE message_id_header = ? AND is_draft = 0", [row.message_id_header]) : null;
  }

  /** Takes a mail over from its draft, in one step, and makes the first attempt. Asked again for the same draft it answers for the same mail. With `holdMs` the attempt waits that long, and edit() takes the mail back. `contentKey` names a mail without a draft by its content, see given(). */
  async submit({ draftId = null, revision = null, holdMs = 0, sendAt = null, contentKey = null, ...draft }) {
    if (sendAt) holdMs = 0;
    const id = `out_${randomUUID()}`;
    const now = new Date(this.now()).toISOString();
    const attachments = await this.storage.attachments.keep(draft.attachments);
    const [added] = await this.db.durably(() => this.db.batch([
      { type: "run", sql: `INSERT INTO mail_outbox (id, account_id, draft_json, status, created_at, updated_at, draft_id, message_id_header, error_code, next_attempt_at)
          SELECT ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM mail_outbox WHERE draft_id = ?) AND NOT EXISTS (SELECT 1 FROM mail_messages WHERE sent_draft_id = ?)`,
        params: [id, draft.accountId, JSON.stringify({ ...draft, attachments }), now, now, draftId, newMessageId(), sendAt ? "LATER" : holdMs ? "HELD" : null, sendAt || (holdMs ? new Date(this.now() + holdMs).toISOString() : null), draftId, draftId] },
      { type: "run", sql: "DELETE FROM mail_given WHERE went_at NOT BETWEEN ? AND ?", params: [this.now() - REPEATED_MS, this.now() + REPEATED_MS] },
      ...(contentKey ? [{ type: "run", sql: "INSERT OR REPLACE INTO mail_given (content_key, outbox_id) VALUES (?, ?)", params: [contentKey, id] }] : []),
      // Text another window saved in this draft since is not what is being sent: it stays, as a draft of its own.
      { type: "run", sql: "UPDATE mail_messages SET id = ? WHERE id = ? AND is_draft = 1 AND ? IS NOT NULL AND draft_revision <> ?", params: [`draft_${randomUUID()}`, draftId, revision, revision] },
      { type: "run", sql: "DELETE FROM mail_messages WHERE id = ? AND is_draft = 1 AND provider_message_id IS NULL AND EXISTS (SELECT 1 FROM mail_outbox WHERE id = ?)", params: [draftId, id] }
    ]));
    if (draftId) this.storage.messages.delete(draftId);
    if (added?.changes === 1 && holdMs) {
      const timer = setTimeout(() => { this.held.delete(id); void this._deliver(id, { background: true }).catch((error) => this.log?.error?.("A mail was not sent", { outboxId: id, error: error?.message })); }, holdMs);
      timer.unref?.();
      this.held.set(id, timer);
      this.changed();
      return this._answer(id, null);
    }
    if (added?.changes === 1 && sendAt) { this.changed(); return this._answer(id, null); }
    if (added?.changes === 1) { this.changed(); return this._answer(id, this._deliver(id)); }

    const sent = await this.db.get("SELECT id, thread_id FROM mail_messages WHERE sent_draft_id = ?", [draftId]);
    if (sent) return { success: true, alreadySent: true, messageId: sent.id, threadId: sent.thread_id };
    const waiting = await this.db.get("SELECT id FROM mail_outbox WHERE draft_id = ?", [draftId]);
    return this._answer(waiting.id, this.running.get(waiting.id));
  }

  /** The outcome of an attempt, or, when it takes long, that it is still going on: the page does not wait for ever. */
  async _answer(id, attempt) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), this.answerMs); });
    const done = await Promise.race([attempt || null, late]).finally(() => clearTimeout(timer));
    if (done?.success) return done;
    const item = (await this.list()).find((o) => o.id === id);
    return { success: false, queued: true, outboxId: id, messageId: id, sending: item?.status === "sending", ...(item?.reason?.code === "HELD" ? { undoUntil: item.nextAttemptAt } : item?.reason?.code === "LATER" ? { sendAt: item.nextAttemptAt } : {}), status: item?.status || null, reason: item?.reason || null, error: item?.reason?.text || null };
  }

  /** One attempt. Returns { success } once the mail was taken, null otherwise (the row says why). */
  _deliver(id, options = {}) {
    if (!this.running.has(id)) this.running.set(id, this._attempt(id, options).finally(() => this.running.delete(id)));
    return this.running.get(id);
  }

  async _attempt(id, { sendAgain = false, background = false } = {}) {
    clearTimeout(this.held.get(id)); this.held.delete(id);
    const attemptId = randomUUID();
    const from = sendAgain ? "('waiting', 'failed', 'uncertain')" : "('waiting', 'failed')";
    const claimed = await this.db.durably(() => this.db.run(
      `UPDATE mail_outbox SET status = 'sending', attempt_id = ?, message_id_header = COALESCE(message_id_header, ?), updated_at = ? WHERE id = ? AND status IN ${from}`,
      [attemptId, newMessageId(), new Date(this.now()).toISOString(), id]));
    if (claimed?.changes !== 1) return null;
    this.changed();
    const row = await this.db.get("SELECT * FROM mail_outbox WHERE id = ?", [id]);
    const draft = parse(row.draft_json);
    let accepted, account;
    try {
      const sender = await this.sender(row.account_id);
      account = sender.account;
      const attachments = await this.storage.attachments.load(draft.attachments);
      // A conversation belongs to one account; written from another one, the mail starts its own there.
      const known = draft.threadId && await this.db.get("SELECT 1 AS yes FROM mail_messages WHERE thread_id = ? AND account_id = ? AND is_draft = 0", [draft.threadId, row.account_id]);
      accepted = await sender.provider.sendMessage(sender.creds, { ...draft, threadId: known ? draft.threadId : undefined, attachments, messageId: row.message_id_header, from: accountAddress(account) || sender.creds?.email }, sender.renew);
      accepted ||= {};
      accepted.localIds = sender.provider.localIdsForSent?.(accepted) || null;
    } catch (error) {
      const failure = sendFailure(error);
      this.log?.warn?.("A mail was not sent", { outboxId: id, status: failure.status, reason: failure.code, code: error?.code, error: error?.message });
      const sendAt = background && failure.status === "waiting" ? chosenFor(row) : null; // pressed by the person, it goes as soon as it can
      await this._settle(id, attemptId, sendAt ? { ...failure, values: { ...failure.values, sendAt } } : failure, error?.message, row.retry_count || 0);
      if (background && failure.status !== "waiting") this.gaveUp({ draft, ...failure });
      return null;
    }
    return this._sent({ row, draft, account, localIds: accepted.localIds });
  }

  /** The server took the mail: from here on nothing may send it again, also when writing that down fails. */
  async _sent({ row, draft, account, localIds }) {
    let ids = localIds?.id ? localIds : { id: `sent_${row.id}` };
    try {
      // The server's own copy in Sent can be here already: this is that mail.
      const there = localIds?.id ? null : await this.db.get("SELECT id, provider_message_id AS ref, thread_id FROM mail_messages WHERE account_id = ? AND message_id_header = ? AND folder_id = 'sent' AND provider_message_id IS NOT NULL", [row.account_id, row.message_id_header]);
      if (there) ids = { id: there.id, providerMessageId: there.ref, threadId: there.thread_id };
      const copy = await this.db.durably(() => this.storage.upsertMessage({
        ...draft, id: ids.id, providerMessageId: ids.providerMessageId || null, messageIdHeader: row.message_id_header, sentDraftId: row.draft_id,
        threadId: ids.threadId || draft.threadId || undefined, accountId: row.account_id, folderId: "sent",
        from: { name: account.label, address: accountAddress(account) || account.label },
        bodyText: draft.bodyText || "", bodyHtml: draft.bodyHtml || draft.bodyText || "",
        snippet: (draft.bodyText || String(draft.bodyHtml || "").replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 120),
        date: new Date(this.now()).toISOString(),
        flags: { unread: false, starred: false, draft: false, trashed: false, archived: false }
      }));
      // The server's Sent folder gets it with a later check (MailSync), unless it has it by then.
      if (!ids.providerMessageId) await this.db.run("UPDATE mail_messages SET server_copy = 1 WHERE id = ?", [copy.id]);
      await this._leaves(row.id);
      this.changed();
      return { success: true, messageId: copy.id, threadId: copy.threadId };
    } catch (error) {
      // The row stays "being sent", which no retry touches; the next start finds the copy in Sent, or asks.
      this.log?.error?.("A sent mail could not be written down", { outboxId: row.id, error: error?.message });
      return { success: true, messageId: ids.id, threadId: ids.threadId || draft.threadId || null };
    }
  }

  async _settle(id, attemptId, { status, code, values }, technical = null, tries = 0) {
    const next = status === "waiting" ? new Date(this.now() + backoffMs(tries, { baseMs: 30_000, maxMs: MAX_WAIT_MS })).toISOString() : null;
    await this.db.run(
      "UPDATE mail_outbox SET status = ?, error_code = ?, error_detail = ?, last_error = ?, retry_count = retry_count + 1, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND attempt_id IS ?",
      [status, code, JSON.stringify(values || {}), String(technical || "").slice(0, 500) || null, next, new Date(this.now()).toISOString(), id, attemptId]);
    this.changed();
  }

  /** Sends what is due, one after another. `now`: also what still waits for its next try (the connection came back, or a person asked). */
  flush({ now = false } = {}) {
    this.flushing ||= this._flush(now).finally(() => { this.flushing = null; });
    return this.flushing;
  }

  async _flush(now) {
    const due = await this.db.all("SELECT id, next_attempt_at, error_code, error_detail, draft_json FROM mail_outbox WHERE status = 'waiting' ORDER BY created_at");
    for (const row of due) {
      if (this.held.has(row.id)) continue; // its own timer sends it
      if (chosenFor(row) && await this._notNow(row)) continue;
      const wait = row.error_code !== "LATER" && row.next_attempt_at ? Date.parse(row.next_attempt_at) - this.now() : 0;
      if (now || wait <= 0 || wait > MAX_WAIT_MS) /* longer than any wait: the clock was put back */ await this._deliver(row.id, { background: true });
    }
  }

  /** W17: true while a mail's own time has not come, or when it is so long past that the person has to decide. */
  async _notNow(row) {
    const time = chosenFor(row), late = this.now() - Date.parse(time);
    if (late < 0) return true;
    if (late <= TOO_LATE_MS) return false;
    const values = { time };
    const done = await this.db.run("UPDATE mail_outbox SET status = 'failed', error_code = 'LATE', error_detail = ?, next_attempt_at = NULL WHERE id = ? AND status = 'waiting' AND error_code IS ?", [JSON.stringify(values), row.id, row.error_code]);
    if (done?.changes === 1) { this.changed(); this.gaveUp({ draft: parse(row.draft_json), status: "failed", code: "LATE", values }); }
    return true;
  }

  /** A person presses Send again, for one mail or (without an id) for all. One that may have arrived goes only with `sendAgain`. */
  async retry({ id = null, sendAgain = false } = {}) {
    if (!id) {
      for (const row of await this.db.all("SELECT id FROM mail_outbox WHERE status = 'failed' OR (status = 'waiting' AND error_code IS NOT 'LATER') ORDER BY created_at")) await this._deliver(row.id);
      return this.list();
    }
    const row = await this.db.get("SELECT status FROM mail_outbox WHERE id = ?", [id]);
    if (!row) return this._refused("NOT_FOUND", "This mail is no longer in the Outbox.");
    if (row.status === "uncertain" && !sendAgain) return this._refused("MAY_HAVE_ARRIVED", OUTBOX_REASONS.UNKNOWN);
    return this._answer(id, this._deliver(id, { sendAgain }));
  }

  _refused(code, error) { return { success: false, code, error }; }

  /** Takes a mail out of the outbox so that nothing sends it any more, and hands its row over; null (with the reason) when it is being sent now. */
  async _take(id, statuses = "('waiting', 'failed', 'uncertain')") {
    const taken = await this.db.durably(() => this.db.run(`UPDATE mail_outbox SET status = 'editing' WHERE id = ? AND status IN ${statuses}`, [id]));
    if (taken?.changes === 1) { clearTimeout(this.held.get(id)); this.held.delete(id); }
    if (taken?.changes === 1) return { row: await this.db.get("SELECT * FROM mail_outbox WHERE id = ?", [id]) };
    const there = await this.db.get("SELECT 1 AS yes FROM mail_outbox WHERE id = ?", [id]);
    return { refused: there ? this._refused("BEING_SENT", "This mail is being sent right now.") : this._refused("NOT_FOUND", "This mail is no longer in the Outbox.") };
  }

  /** The draft is named by the mail, so that doing this again after a break does not make a second one. */
  async _toDraft(row) {
    const { draft } = await this.storage.saveDraft({ ...parse(row.draft_json), id: `draft_${row.id}`, accountId: row.account_id });
    // The person took it out: the same mail given again is meant.
    await this.db.batch(["mail_given WHERE outbox_id = ?", "mail_outbox WHERE id = ?"].map((what) => ({ type: "run", sql: `DELETE FROM ${what}`, params: [row.id] })));
    return draft.id;
  }

  /** Back to a draft, to correct it. `mayHaveArrived`: the person has to know that before sending it again. */
  async edit(id) {
    const { row, refused } = await this._take(id);
    if (refused) return refused;
    try {
      return { success: true, draftId: await this._toDraft(row), ...(row.error_code === "UNKNOWN" ? { mayHaveArrived: true } : {}) };
    } catch (error) {
      await this.db.run(PUT_BACK, [id]).catch(() => {});
      throw error;
    } finally { this.changed(); }
  }

  /** Not to be sent: it goes to Trash as a draft, where it can still be found. */
  async discard(id) {
    const res = await this.edit(String(id));
    if (!res.success) return res;
    await this.storage.moveMessages([res.draftId], "trash");
    return { success: true, discarded: String(id) };
  }

  /** The person knows that a mail in doubt did arrive. */
  async markSent(id) {
    const { row, refused } = await this._take(id, "('uncertain')");
    if (refused) return refused;
    const account = (await this.sender(row.account_id).catch(() => null))?.account || { label: "", user: "" };
    const res = await this._sent({ row, draft: parse(row.draft_json), account, localIds: null });
    const back = await this.db.run(PUT_BACK, [id]); // still there: its copy could not be written
    if (back?.changes !== 1) return res;
    this.changed();
    return this._refused("NOT_SAVED", "That did not work. The mail is still in the Outbox.");
  }

  async list() {
    return (await this.db.all("SELECT * FROM mail_outbox ORDER BY created_at DESC")).map((r) => {
      const draft = parse(r.draft_json);
      const code = Object.hasOwn(OUTBOX_REASONS, r.error_code ?? "") ? r.error_code : "WAITING";
      const reason = { code, text: OUTBOX_REASONS[code], values: code === "LATER" ? { time: r.next_attempt_at } : parse(r.error_detail) };
      return {
        id: r.id, accountId: r.account_id, draftId: r.draft_id || null, status: r.status, reason, lastError: r.error_code ? reason.text : null,
        // Names and sizes of the files, never their content.
        draft: { ...draft, attachments: (draft.attachments || []).map(({ dataBase64, ...a }) => a) },
        retryCount: r.retry_count || 0, createdAt: isoDate(r.created_at), updatedAt: isoDate(r.updated_at), nextAttemptAt: r.next_attempt_at || null
      };
    });
  }

  /** Before the session ends: gives an attempt under way a moment to finish, so it need not be asked about. What waited to be taken back goes now. */
  async settle(ms = 5000) {
    for (const id of [...this.held.keys()]) void this._deliver(id, { background: true }).catch(() => {});
    let timer;
    await Promise.race([Promise.allSettled(this.running.values()), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }
}

/** The time a person chose for a mail (W17) as ISO text, or null without one. At least half a minute and at most a year from now. */
export function chosenTime(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at < now + 30_000 || at > now + 366 * 86_400_000) throw Object.assign(new Error("Choose a time that is still to come, within a year."), { code: "MAIL_SEND_TIME" });
  return new Date(at).toISOString();
}

/** The people of a mail as { name, address, email }; the first that is no address stops it before it is stored for sending. */
export function checkedRecipients(draft) {
  const lists = {};
  for (const field of ["to", "cc", "bcc"]) {
    lists[field] = (draft[field] || []).map((given) => {
      const { name, address } = mailbox(given);
      if (!/^[^\s@<>,;]+@[^\s@<>,;]+$/u.test(address)) {
        throw Object.assign(new Error(`Not an email address: ${address || name || "(empty)"}`), { code: "INVALID_ADDRESS" });
      }
      return { name: name || address, address, email: address };
    });
  }
  if (!lists.to.length && !lists.cc.length && !lists.bcc.length) throw Object.assign(new Error("The mail has no recipient"), { code: "NO_RECIPIENT" });
  return lists;
}
