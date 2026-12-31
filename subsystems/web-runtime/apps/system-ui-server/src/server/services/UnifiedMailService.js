import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountAddress } from "../accounts/accountAddress.js";
import { fileAt } from "../helpers/file-at.js";
import { fileKey } from "../helpers/file-key.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { MailStorage } from "../mail/MailStorage.js";
import { createHash, randomUUID } from "node:crypto";
import { realpath, unlink } from "node:fs/promises";
import { ORIGIN } from "../mail/MailAttachmentStore.js";
import os from "node:os";
import path from "node:path";
import { usingPlaces } from "../helpers/open-places.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { OnlineGate, isNetworkError, withDeadline } from "../helpers/online-gate.js";
import { OpensByItself } from "../database/opensByItself.js";
import { AccountSyncBackoff } from "./AccountSyncBackoff.js";
import { MailOutbox, OUTBOX_REASONS, checkedRecipients, chosenTime } from "../mail/MailOutbox.js";
import { serverText } from "../desktop/serverText.js";
import { MailSync } from "../mail/MailSync.js";
import { buildMimeMessage } from "../mail/mimeMessage.js";
import { MailRules, ruleSearch } from "../mail/MailRules.js";
import { parseMailSearch } from "../mail/mailSearch.js";
import { askTheList, unsubscribeWay } from "../mail/listUnsubscribe.js";
import { vetAddress } from "../helpers/vetted-fetch.js";
import { reason, receiveFailure } from "../mail/receiveReasons.js";
import { saveToDownloads } from "../mail/saveToDownloads.js";
import { MAX_MAIL_FILE, ownPictures, readMailFile as parseMailFile } from "../mail/mailFile.js";

// A draft can name files to attach ({ path }): they are read here, from the person's own home only, up to these sizes.
// The Assistant could not attach anything before (s07 on the default VM 2026-12-11: "I didn't attach the PDFs").
export const ATTACH_LIMITS = Object.freeze({ files: 20, totalBytes: 20 * 1024 * 1024 });
const CONTENT_TYPES = Object.freeze({ ".pdf": "application/pdf", ".zip": "application/zip", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation" });

/** A deletion for good that leaves open which mails it is for, as a key; null for one that names each. */
const unnamed = ({ threadId = null, messageIds = null, includeThread = false }) => ((threadId && !messageIds) || includeThread ? JSON.stringify([threadId, [...(messageIds || [])].sort()]) : null);

/** Attachments given by path, read into the form providers send ({ filename, contentType, size, dataBase64 }). */
export async function readPathAttachments(attachments, { home = os.homedir() } = {}) {
  const list = Array.isArray(attachments) ? attachments : [];
  const byPath = list.filter((a) => a && typeof a.path === "string" && !a.dataBase64);
  if (!byPath.length) return list;
  if (list.length > ATTACH_LIMITS.files) throw Object.assign(new Error(`At most ${ATTACH_LIMITS.files} attachments`), { code: "TOO_MANY_ATTACHMENTS" });
  const root = await realpath(home);
  let total = 0;
  const out = [];
  for (const a of list) {
    if (!byPath.includes(a)) { const { path: _name, ...given } = a; out.push(given); continue; } // its content is given: the name is not used
    const wanted = path.resolve(home, a.path.replace(/^~(?=\/|$)/u, home));
    const refused = (code, message) => Object.assign(new Error(message), { code });
    await usingPlaces(async (places) => {
      const missing = (error) => { throw error.code === "ENOENT" || error.code === "ENOTDIR" ? refused("ATTACHMENT_NOT_FOUND", `No file to attach at ${wanted}`) : error; };
      const { real } = await places.target(wanted).catch(missing);
      if (real !== root && !real.startsWith(`${root}${path.sep}`)) throw refused("ATTACHMENT_OUTSIDE_HOME", `Only files in your home folder can be attached: ${wanted}`);
      const { handle } = await places.file(wanted).catch((error) => { if (["EISDIR", "NOT_A_REGULAR_FILE"].includes(error.code)) throw refused("ATTACHMENT_NOT_FILE", `Not a file: ${wanted}`); return missing(error); });
      const { size } = await handle.stat();
      total += size;
      if (total > ATTACH_LIMITS.totalBytes) throw refused("ATTACHMENTS_TOO_LARGE", `Attachments over ${ATTACH_LIMITS.totalBytes / 1024 / 1024} MB; zip them or send a link`);
      const filename = a.filename || path.basename(real);
      out.push({ filename, contentType: a.contentType || CONTENT_TYPES[path.extname(filename).toLowerCase()] || "application/octet-stream", size, dataBase64: (await handle.readFile()).toString("base64"), [ORIGIN]: filename === path.basename(real) ? filename : real });
    });
  }
  return out;
}

/** A mail as an operation that changes it answers with: what it says is read with getMessage. */
const withoutText = ({ id, threadId, accountId, folderId, subject, flags }) => ({ id, threadId, accountId, folderId, subject, flags });

/** Flags as a change on the server; null when the server has nothing of the kind. */
function serverChange(flags = {}) {
  const change = {};
  for (const key of ["unread", "starred"]) if (typeof flags?.[key] === "boolean") change[key] = flags[key];
  if (typeof flags?.archived === "boolean") change.place = flags.archived ? "archive" : "inbox";
  if (typeof flags?.trashed === "boolean") change.place = flags.trashed ? "trash" : "inbox";
  return Object.keys(change).length ? change : null;
}

/** A failed write said plainly: the text a person reads (a translation key), never the database's or the system's words. */
function saveError(error) {
  const words = `${error?.code || ""} ${error?.message || ""}`;
  const [code, text] = /ENOSPC|EDQUOT|NO_SPACE|SQLITE_FULL|disk is full/iu.test(words) ? ["NO_SPACE", "There is no space left on the disk, so the draft is not saved."]
    : /EACCES|EPERM|EROFS|NOT_WRITABLE|READ_ONLY|readonly|unable to open/iu.test(words) ? ["NOT_WRITABLE", "Mail can't write to its folder, so the draft is not saved."] : [null, null];
  return code ? Object.assign(new Error(text), { code, cause: error }) : error;
}

const FILE_WORDS = Object.freeze({
  NO_SPACE: "There is no space left on the disk, so the file can't be opened or saved.", NOT_WRITABLE: "The file can't be saved: that folder can't be written to.",
  OFFLINE: "The mail server can't be reached, so the file can't be fetched now. Try again later.", TEMPORARY: "The mail server is busy, so the file can't be fetched now. Try again later.",
  FAILED: "The file could not be opened. Try again.", GONE: "The file is no longer on the mail server."
});

/** What was asked is not done later by itself, so the words must not say so. */
const NOW_WORDS = Object.freeze({
  OFFLINE: "The mail server can't be reached. Try again when you're connected.", TEMPORARY: "The mail server is busy. Try again later.", FAILED: "That did not work. Try again."
});
const LIST_TEXT = 3 * 1024 * 1024;

// Rule 1 (First-Run spec §2): a sync asked for while offline says so instead of trying and failing.
export const OFFLINE_MESSAGE = "You're offline. Mail syncs when you're connected.";

export default class UnifiedMailService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this.storage = new MailStorage();
    this.userAccountService = null;
    this._syncTimer = null;
    this._activeAccountSyncs = new Set();
    this._syncBackoff = new AccountSyncBackoff();
    Object.assign(this, { askTheList, vetAddress });
    this._giving = new Map(); // what a mail without a draft says -> it is being given to the Outbox (W7)
    this._problems = new Map(); // accountId -> why its last check failed ({ code, text })
    this._counted = new Map(); // a deletion for good that doesn't name its mails -> the mails its question counted
    this.opening = new OpensByItself({ log: this.log });
  }

  async onServerStart() {
    this.log?.info?.("Initializing Unified Mail Storage and SQLite database...");
    await this.opening.start(() => this.storage.init(), async (late) => {
      await this._startMail();
      if (late) this.appServer?.io?.emit("mail-changed", { action: "opened" });
    });
  }

  /** The rest of the start, once the mails can be read. */
  async _startMail() {
    // Mail opens even when this fails: a mail left "being sent" is then touched by nothing until the next start.
    await this.outbox.recover().catch((err) => this.log?.error?.("The Outbox could not be looked through", { error: err?.message }));
    void this._tidyFiles();
    this.userAccountService = await this.appServer?.getService?.("UserAccountService");

    // No periodic sync while offline; one sync as soon as the machine is back online.
    const tellOpenWindows = () => this.appServer?.io?.emit("mail-changed", { action: "status" });
    this.online = new OnlineGate(this.appServer, { onOnline: () => { tellOpenWindows(); void this.flushOutbox({ now: true }).catch(() => {}); return this.syncAllAccounts(); }, onOffline: tellOpenWindows, log: this.log }).start();

    // Initialize deferred sync loop
    this._startSyncLoop();

    // The session event manager's subscriptions live on `local` (it has no `on`).
    const localEvents = this.appServer?.getEventManager?.()?.local;
    if (localEvents?.on) {
      this._onAccountsChanged = () => {
        this._reconcileSyncLoop().catch(() => {});
      };
      localEvents.on("online-accounts-changed", this._onAccountsChanged);
    }
  }

  async _tidyFiles() {
    try { await this.storage.attachments.sweep(await this.storage.usedAttachmentIds()); }
    catch (err) { this.log?.warn?.("Stored mail files were not tidied", { error: err?.message }); }
  }

  async onServerStop() {
    this.opening.stop();
    this.online?.stop();
    const localEvents = this.appServer?.getEventManager?.()?.local;
    if (localEvents?.off && this._onAccountsChanged) {
      localEvents.off("online-accounts-changed", this._onAccountsChanged);
      this._onAccountsChanged = null;
    }
    if (this._initialSyncTimer) {
      clearTimeout(this._initialSyncTimer);
      this._initialSyncTimer = null;
    }
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    clearTimeout(this._snoozeTimer); this._snoozeOver = true;
    await this._outbox?.settle();
    await withDeadline(Promise.resolve(this._sync?.stop()), 5000, "mail sync").catch(() => {});
    await this.storage?.close?.();
  }

  async _getMailAccounts() {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    if (!this.userAccountService) return [];
    const accounts = this.userAccountService.listAccounts() || [];
    return accounts.filter(a => a.services?.mail?.enabled !== false);
  }

  /** A person removed this account. Not merely missing: the list of accounts can be one that was not read whole. */
  _isRemoved(accountId) { return this.userAccountService?.accountState?.(accountId) === "removed"; }

  /** What Empty Trash or Empty Spam would delete, for the question before it: { trash: { total, onlyHere }, spam: … }. */
  async _emptiable(accountIds) {
    const of = async (place) => (await this.storage.heldIn(place)).filter((h) => accountIds ? accountIds.has(h.accountId) : this._isRemoved(h.accountId))
      .reduce((sum, h) => ({ total: sum.total + h.total, onlyHere: sum.onlyHere + (accountIds ? h.onlyHere : h.total) }), { total: 0, onlyHere: 0 });
    return { trash: await of("trash"), spam: await of("spam") };
  }

  async _reconcileSyncLoop() {
    const mailAccounts = await this._getMailAccounts();
    if (mailAccounts.length === 0) {
      if (this._syncTimer) {
        clearInterval(this._syncTimer);
        this._syncTimer = null;
      }
      return;
    }

    // Accounts exist: maintain strict 30-second periodic sync
    if (!this._syncTimer) {
      this._syncTimer = setInterval(() => {
        this.syncAllAccounts().catch(err => {
          this.log?.warn?.(`Periodic sync error: ${err.message}`);
        });
      }, 30 * 1000);
      this._syncTimer?.unref?.();
      this.syncAllAccounts().catch(() => {});
    }
  }

  _startSyncLoop() {
    if (this._initialSyncTimer) clearTimeout(this._initialSyncTimer);
    if (this._syncTimer) clearInterval(this._syncTimer);

    void this.wakeSnoozed();
    // Initial mail sync after brief 10s warmup if accounts exist
    this._initialSyncTimer = setTimeout(async () => {
      this._initialSyncTimer = null;
      const mailAccounts = await this._getMailAccounts();
      if (mailAccounts.length > 0) {
        await this.syncAllAccounts().catch(err => {
          this.log?.warn?.(`Initial sync error: ${err.message}`);
        });
      }
      await this._reconcileSyncLoop();
    }, 10_000);
    this._initialSyncTimer?.unref?.();
  }

  async _notifyIncomingMail(message) {
    if (!message?.flags?.unread || (message?.folderId && message?.folderId !== "inbox")) return;
    try {
      const notifService = await this.appServer?.getService?.("OSNotificationService");
      if (notifService?.addNotification) {
        const t = await serverText(this.appServer);
        const fromName = message.from?.name || message.from?.address || t("New Email");
        const subject = message.subject || t("(No Subject)");
        const snippet = (message.snippet || "").trim();
        await notifService.addNotification({
          title: fromName,
          text: `${subject}${snippet ? " — " + snippet : ""}`.slice(0, 140),
          appName: "Mail",
          icon: "appmage-mail",
          appId: "org.appmage.Mail",
          category: "mail",
          // Who it is from (focus modes let chosen people through) and an inline reply
          // through the generic notification reply contract (OSNotificationService.submitReply).
          person: { name: message.from?.name || "", address: message.from?.address || "" },
          ...(message.id ? { replyTarget: { rpc: "MailRpc.quickReply", params: { messageId: message.id } } } : {}),
          data: { messageId: message.id || null, threadId: message.threadId || null }
        });
      }
    } catch (err) {
      this.log?.warn?.(`Failed to show notification: ${err.message}`);
    }
  }

  /**
   * Checks every account. `manual`: a person asked, so an account that waits after a failure is tried too. Returns
   * { success, accounts: [{ accountId, label, success, problem }] }.
   */
  async syncAllAccounts({ manual = false } = {}) {
    // Offline: skip the round (no 30 s retries); never two rounds at once.
    if (this.online?.offline) return { success: false, offline: true, message: OFFLINE_MESSAGE };
    // What is due goes at once: an account that is slow to answer, or a round still going on, does not make it late.
    void this._getMailAccounts().then((all) => all.length ? this.flushOutbox() : null).catch((err) => this.log?.warn?.("The outbox was not sent", { error: err?.message }));
    if (this._syncAllInFlight) return manual ? this._syncAllInFlight : { success: true, status: "already_syncing" };
    this._syncAllInFlight = this._syncAll(manual).finally(() => { this._syncAllInFlight = null; });
    return this._syncAllInFlight;
  }

  /** A person asks for new mail. Answers with what became of it, or after a while that it still goes on. */
  async syncNow(accountId = null) {
    const work = accountId
      ? this._getMailAccounts().then(async (all) => {
        const account = all.find((a) => a.id === accountId);
        if (!account) return { success: false, message: "Account not found" };
        if (this.online?.offline) return { success: false, offline: true, message: OFFLINE_MESSAGE };
        const one = await this._syncOne(account, true);
        return { success: one.success, accounts: [one] };
      })
      : this.syncAllAccounts({ manual: true });
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ success: true, status: "running", accounts: [] }), 20_000); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  async _syncAll(manual) {
    let accounts = [];
    try {
      const mailAccounts = await this._getMailAccounts();
      if (mailAccounts.length === 0) {
        if (this._syncTimer) {
          clearInterval(this._syncTimer);
          this._syncTimer = null;
        }
        return { success: true, accounts };
      }
      // Together: a server that is slow to answer does not hold up the mail of the others.
      accounts = (await Promise.all(mailAccounts.filter((acc) => !acc.paused).map((acc) => this._syncOne(acc, manual)))).filter(Boolean);
    } catch (err) {
      this.log?.warn?.(`syncAllAccounts error: ${err.message}`);
      return { success: false, accounts, problem: reason(receiveFailure(err)) };
    }
    // Sending does not depend on receiving: a mail also goes out when the sync of an account failed.
    await this.flushOutbox().catch((err) => this.log?.warn?.("The outbox was not sent", { error: err?.message }));
    return { success: accounts.every((a) => a.success), accounts };
  }

  async _syncOne(acc, manual) {
    await this.storage.upsertAccount({
      id: acc.id,
      label: acc.label,
      email: accountAddress(acc) || acc.label,
      providerType: acc.providerId,
      syncEnabled: acc.services?.mail?.enabled !== false
    });

    // A failing account waits (1, 2, 4 … min, at most an hour); a refused sign-in waits for the
    // person to sign in again. Logged once per new reason (AccountSyncBackoff).
    const signInKey = acc.updatedAt || "";
    const problem = () => ({ accountId: acc.id, label: acc.label, success: false, problem: this._problems.get(acc.id) || null });
    if (!this._syncBackoff.ready(acc.id, signInKey) && !manual) return problem();
    try {
      const res = await this.syncAccount(acc.id, { all: manual });
      this._syncBackoff.succeeded(acc.id);
      return res?.success === false ? problem() : { accountId: acc.id, label: acc.label, success: true };
    } catch (err) {
      // Offline is not the account's fault: the online gate wakes sync on reconnect.
      if (isNetworkError(err)) return problem();
      if (this._syncBackoff.failed(acc.id, err, signInKey)) {
        this.log?.warn?.(`Failed to sync account ${acc.id}: ${err.message}`);
      }
      return problem();
    }
  }

  /** Why an account's mail can't be received now, or null. Open windows are told when that changes. */
  _noteProblem(accountId, problem) {
    if ((this._problems.get(accountId)?.code || null) === (problem?.code || null)) return;
    if (problem) this._problems.set(accountId, problem); else this._problems.delete(accountId);
    this.appServer?.io?.emit("mail-changed", { action: "status", accountId });
  }

  /** What keeps the mails here and on the servers the same; it belongs to the storage it writes to (tests replace the storage). */
  get sync() {
    if (this._sync?.storage !== this.storage) {
      this._sync = new MailSync({
        storage: this.storage, open: (accountId) => this._openMailbox(accountId), offline: () => Boolean(this.online?.offline),
        removed: (accountId) => this.userAccountService?.accountState?.(accountId) === "removed",
        leaving: (accountId) => this.userAccountService?.isBeingRemoved?.(accountId) === true,
        changed: (accountId, count) => this.appServer?.io?.emit("mail-changed", { action: "sync", accountId, count }),
        foldersChanged: (accountId) => this.appServer?.io?.emit("mail-changed", { action: "folders", accountId })
      }, this.appServer);
    }
    return this._sync;
  }

  /** How many mails have a change made here that the account's server doesn't know yet. */
  unsentOf(accountId) { return this.sync.unsent(accountId); }

  /** A person removed this account: what waited for its server is never told. Its received mails and what is in the Outbox stay. */
  async forgetAccount(accountId) {
    await this.sync.forget(accountId);
    this.appServer?.io?.emit("mail-changed", { action: "status", accountId });
  }

  async _openMailbox(accountId) {
    const account = this.userAccountService?.getAccount?.(accountId);
    const provider = account ? accountProviderRegistry.getProvider(account.providerId) : null;
    const creds = await this.userAccountService?.getCredentials?.(accountId);
    if (!provider || !creds) throw Object.assign(new Error("No credentials for this account"), { code: "MAIL_NO_CREDENTIALS" });
    return provider.openMailbox(creds, (renewed) => this.userAccountService.storeCredentials(accountId, renewed));
  }

  /** True for an account whose mail MailSync handles; the others have the simpler fetchMessages(). */
  async _hasMailbox(accountId) {
    if (!this.userAccountService) this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    const account = this.userAccountService?.getAccount?.(accountId);
    return typeof (account ? accountProviderRegistry.getProvider(account.providerId) : null)?.openMailbox === "function";
  }

  /** `all`: every folder now, also on a server that must be asked about each one. */
  async syncAccount(accountId, { all = false } = {}) {
    if (this.online?.offline) return { success: false, offline: true, message: OFFLINE_MESSAGE };
    // Per-account mutex lock to prevent concurrent duplicate sync runs
    if (this._activeAccountSyncs.has(accountId)) {
      return { success: true, status: "already_syncing" };
    }
    this._activeAccountSyncs.add(accountId);

    let before = null;
    try {
      if (!this.userAccountService) {
        this.userAccountService = await this.appServer?.getService?.("UserAccountService");
      }
      const account = this.userAccountService?.getAccount?.(accountId);
      if (!account) return { success: false, message: "Account not found" };

      if (account.services?.mail?.enabled === false) {
        return { success: false, message: "Mail service disabled for account" };
      }

      const provider = accountProviderRegistry.getProvider(account.providerId);
      const mailbox = typeof provider?.openMailbox === "function";
      if (!mailbox && typeof provider?.fetchMessages !== "function") {
        return { success: false, message: "Provider does not support Mail sync" };
      }

      before = await this._shownOf(accountId);
      await this.storage.upsertAccount({ id: accountId, syncStatus: "syncing" });
      const count = mailbox ? await this._syncMailbox(accountId, all) : await this._syncList(accountId, provider);
      await this.storage.upsertAccount({ id: accountId, syncStatus: "idle", lastSyncAt: new Date().toISOString() });
      this._noteProblem(accountId, null);
      return { success: true, count };
    } catch (err) {
      const problem = reason(this.online?.offline ? "OFFLINE" : receiveFailure(err));
      // lastSyncAt is when it last worked: a failed round leaves it as it was.
      await this.storage.upsertAccount({ id: accountId, syncStatus: problem.code === "OFFLINE" ? "offline" : "error" }).catch(() => {});
      this._noteProblem(accountId, problem);
      throw err;
    } finally {
      this._activeAccountSyncs.delete(accountId);
      // A check can tell the server what waited, or be the first one, without any mail changing: the windows say both.
      if (before !== null && await this._shownOf(accountId).catch(() => before) !== before) this.appServer?.io?.emit("mail-changed", { action: "status", accountId });
    }
  }

  /** What the windows say of an account besides its mails and its problem: the changes that wait, and whether it was ever checked. */
  async _shownOf(accountId) { return `${await this.sync.changes.count(accountId)} ${Boolean(this.storage.accounts.get(accountId)?.lastSyncAt)}`; }

  async _syncMailbox(accountId, all) {
    const { count, fresh, refused, unkept } = await this.sync.check(accountId, { all });
    const sorted = await this._sortArrived(accountId);
    await this._notifyNewMails(accountId, fresh.filter((id) => !sorted.has(id)));
    if (refused.length) await this._notifyRefused(refused, "A change to your mail was not made");
    if (unkept.length) await this._notifyRefused(unkept, "The mail server did not take the copy for its Sent folder. The mail was sent and is in Sent on this computer.");
    return count;
  }

  /** What is done once with each new mail of the inbox: one from a blocked sender (M14) goes to Spam, the others meet the person's rules (M15). Returns the ids nobody has to be told of. */
  async _sortArrived(accountId) {
    const db = this.storage.sqliteDb, gone = new Set();
    try {
      const rows = await db.all("SELECT id, from_email, folder_id, is_trashed, is_archived FROM mail_messages WHERE account_id = ? AND arrived = 1", [accountId]);
      if (!rows.length) return gone;
      const blocked = new Set((await this.storage.getSettings()).blocked);
      const toSpam = rows.filter((r) => r.folder_id === "inbox" && !r.is_trashed && !r.is_archived && blocked.has(String(r.from_email).toLowerCase())).map((r) => r.id);
      if (toSpam.length) for (const id of this._doneHere(await this.moveMessages(toSpam, "spam"))) gone.add(id);
      for (const id of await this.rules.arrived(accountId, rows.map((r) => r.id).filter((id) => !gone.has(id)))) gone.add(id);
      for (const r of rows) await db.run("UPDATE mail_messages SET arrived = 0 WHERE id = ?", [r.id]);
    } catch (error) { this.log?.warn?.("New mails were not looked at for blocked senders and rules; the next check does it", { accountId, error: error?.message }); }
    return gone;
  }

  /** The mails of a provider without openMailbox: its newest 50. */
  async _syncList(accountId, provider) {
    const creds = await this.userAccountService.getCredentials(accountId);
    if (!creds) throw Object.assign(new Error("No credentials for this account"), { code: "MAIL_NO_CREDENTIALS" });
    const renewed = (fresh) => this.userAccountService.storeCredentials(accountId, fresh);
    const ids = async () => new Set((await this.storage.sqliteDb.all("SELECT id FROM mail_messages WHERE account_id = ?", [accountId])).map((r) => r.id));
    const known = await ids();
    const { messages = [] } = await provider.fetchMessages(creds, { limit: 50, knownIds: [...known] }, renewed);
    let count = 0;
    for (const m of messages) {
      await this.storage.upsertMessage({ ...m, accountId });
      if (known.has(m.id)) continue;
      count += 1;
      if (m.flags?.unread && (m.folderId === "inbox" || !m.folderId)) this._notifyIncomingMail(m);
    }
    if (count) this.appServer?.io?.emit("mail-changed", { action: "sync", accountId, count });
    return count;
  }

  /** Up to three new mails are told one by one; more (after a holiday) as one line. */
  async _notifyNewMails(accountId, ids) {
    if (ids.length <= 3) {
      for (const id of ids) await this._notifyIncomingMail(await this.getMessage(id));
      return;
    }
    const t = await serverText(this.appServer);
    await this._notify({ title: t("{count} new emails", { count: ids.length }), text: this.storage.accounts.get(accountId)?.label || "" });
  }

  /** Something told to the mail server later was refused: a change (the mail shows as it is there again), or the copy for Sent. */
  async _notifyRefused(refused, title) {
    const t = await serverText(this.appServer);
    const names = refused.slice(0, 3).map((r) => r.subject || t("(No Subject)")).join(", ");
    await this._notify({ title: t(title), text: `${names}: ${t(reason(refused[0].code).text)}`.slice(0, 200) });
  }

  async _notify({ title, text, data = null }) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      await notifications?.addNotification?.({ title, text, appName: "Mail", icon: "appmage-mail", appId: "org.appmage.Mail", category: "mail", ...(data ? { data } : {}) });
    } catch (error) { this.log?.warn?.("A notice about mail was not shown", { error: error?.message }); }
  }

  /** Older mail of a folder, from the servers. Returns { added, done, problems: [{ accountId, label, code, text }] }. */
  async loadOlder({ accountId = null, virtualFolder = null, folderId = null } = {}) {
    const own = this.storage.folders.get(folderId);
    if (own && !this._placeOf(own.id)) return { added: 0, done: true, problems: [] }; // a folder of this computer only
    const place = own ? this._placeOf(own.id) : { "all-inboxes": "inbox" }[virtualFolder] || virtualFolder || null;
    if (own) accountId = own.accountId;
    const { results, problems } = await this._onServers(accountId, (id) => this.sync.older(id, place));
    return { added: results.reduce((sum, r) => sum + r.added, 0), done: !problems.length && results.every((r) => r.done), problems };
  }

  /**
   * Finds mails here and on the mail servers. Returns { messages, complete, more, problems }; `complete` is false when a server
   * could not be asked, so there may be more than what is shown.
   */
  async searchMail({ search, accountId = null, limit = 150, ...rest }) {
    const own = this.storage.folders.get(rest.folderId), place = own ? this._placeOf(own.id) : rest.virtualFolder === "spam" ? "spam" : null;
    const query = parseMailSearch(search);
    if (!query.text) return { messages: [], complete: true, more: false, problems: [] };
    let { results, problems } = { results: [], problems: [] };
    if (query.label) {
      // Asked in the folders of that name, of each account that has one. One that is only on this computer is on no server.
      const named = this.storage.foldersNamed(query.label).filter((f) => this._placeOf(f.id) && (!accountId || accountId === "all" || f.accountId === accountId));
      for (const f of named) { const one = await this._onServers(f.accountId, (id) => this.sync.search(id, query, this._placeOf(f.id))); results.push(...one.results); problems.push(...one.problems); }
    } else if (query.place) {
      // Drafts and stars are asked everywhere; what is no draft or has no star is left out below.
      const at = ["inbox", "sent", "archive", "spam", "trash"].includes(query.place) ? query.place : null;
      ({ results, problems } = await this._onServers(accountId, (id) => this.sync.search(id, query, at)));
    } else if (!own || place) ({ results, problems } = await this._onServers(own?.accountId || accountId, (id) => this.sync.search(id, query, place)));
    const messages = await this.getMessages({ ...rest, search, accountId: accountId || undefined, limit, alsoIds: results.flatMap((r) => r.ids).slice(0, 500) });
    return { messages, complete: problems.length === 0, more: results.some((r) => r.more), problems };
  }

  /** Asks the servers of one or all accounts; one that can't be asked is a problem to be told, not an error. */
  async _onServers(accountId, ask) {
    const accounts = (await this._getMailAccounts()).filter((a) => !accountId || accountId === "all" || a.id === accountId);
    const results = [], problems = [];
    await Promise.all(accounts.map(async (a) => {
      if (!(await this._hasMailbox(a.id))) return;
      try {
        if (this.online?.offline) throw Object.assign(new Error(OFFLINE_MESSAGE), { code: "ENETUNREACH" });
        results.push(await withDeadline(ask(a.id), 25_000, "mail server"));
      } catch (error) {
        this.log?.warn?.("A mail server could not be asked", { accountId: a.id, error: error?.message });
        problems.push({ accountId: a.id, label: a.label, ...reason(receiveFailure(error)) });
      }
    }));
    return { results, problems };
  }

  getSettings() { return this.storage.getSettings(); }

  /** What the person chose: the signature of an account, the seconds Send can be undone. */
  async setSettings({ accountId, signature, moreSignatures, undoSeconds }) {
    const plain = (text) => text.replace(/\r\n?/gu, "\n").replace(/\s+$/u, "");
    if (signature !== undefined || moreSignatures !== undefined) {
      if (!(await this._getMailAccounts()).some((a) => a.id === accountId)) throw Object.assign(new Error("Connect a mail account first."), { code: "NO_MAIL_ACCOUNT" });
      if (signature !== undefined) await this.storage.setSetting(accountId, "signature", plain(signature));
      if (moreSignatures !== undefined) await this.storage.setSetting(accountId, "moreSignatures", JSON.stringify(moreSignatures.map((s) => ({ name: s.name.trim(), text: plain(s.text) })).filter((s) => s.name && s.text)));
    }
    if (undoSeconds !== undefined) await this.storage.setSetting("", "undoSeconds", undoSeconds);
    this.appServer?.io?.emit("mail-changed", { action: "settings" });
    return this.getSettings();
  }

  /** M14. New mails of this address go to Spam; with `alsoHere` the ones in the inbox now do too. */
  async blockSender({ address, alsoHere = false }) {
    const who = String(address).trim().toLowerCase();
    if (!/^[^\s@<>",;]+@[^\s@<>",;]+$/u.test(who)) throw Object.assign(new Error("That is not a mail address."), { code: "MAIL_BLOCK_ADDRESS" });
    if ((await this._getMailAccounts()).some((a) => accountAddress(a).toLowerCase() === who)) throw Object.assign(new Error("That is your own address."), { code: "MAIL_BLOCK_OWN" });
    await this.storage.setSetting("", `blocked:${who}`, new Date().toISOString());
    const here = alsoHere ? await this.storage.sqliteDb.all("SELECT id FROM mail_messages WHERE LOWER(from_email) = ? AND folder_id = 'inbox' AND is_trashed = 0 AND is_archived = 0 AND is_draft = 0", [who]) : [];
    const res = here.length ? await this.moveMessages(here.map((r) => r.id), "spam") : { count: 0, failed: [] };
    this.appServer?.io?.emit("mail-changed", { action: "settings" });
    return { success: true, address: who, moved: res.count, failed: res.failed };
  }

  async unblockSender({ address }) {
    const who = String(address).trim().toLowerCase(), was = await this.storage.removeSetting("", `blocked:${who}`);
    this.appServer?.io?.emit("mail-changed", { action: "settings" });
    return { success: true, address: who, wasBlocked: was };
  }

  /** M16. The conversations of these mails are out of the inbox until `until` (ISO time), or back in it now with null. On this computer only. */
  async snoozeMails({ messageIds, until = null }) {
    const time = chosenTime(until), done = await this.storage.snooze(await this.storage.expandToThreads(messageIds), time);
    if (!done.length) throw Object.assign(new Error(time ? "Only mails in the inbox can be snoozed." : "This mail is not snoozed."), { code: "MAIL_SNOOZE_NONE" });
    this.appServer?.io?.emit("mail-changed", { action: "snooze", messageIds: done });
    await this.wakeSnoozed();
    return { success: true, count: done.length, ...(time ? { until: time } : {}) };
  }

  /** Brings back what is due, tells of it, and comes again for the next one. The clock is asked every minute: a timer stands still while the computer sleeps. */
  async wakeSnoozed(now = Date.now()) {
    clearTimeout(this._snoozeTimer);
    let next = null;
    try {
      const { back, next: at } = await this.storage.wake(new Date(now).toISOString());
      next = at;
      if (back.length) {
        this.appServer?.io?.emit("mail-changed", { action: "snooze", messageIds: back });
        const t = await serverText(this.appServer), mails = await Promise.all(back.slice(0, 50).map((id) => this.getMessage(id)));
        const talks = [...new Map(mails.filter(Boolean).map((m) => [m.threadId || m.id, m])).values()]; // one notice for a conversation
        if (talks.length > 3) await this._notify({ title: t("{count} snoozed emails are back in your inbox", { count: talks.length }), text: "" });
        else for (const m of talks) await this._notify({ title: t("Back in your inbox: {subject}", { subject: m.subject || t("(No Subject)") }), text: m.from?.name || m.from?.address || "", data: { messageId: m.id, threadId: m.threadId || null } });
      }
    } catch (error) { this.log?.warn?.("Snoozed mails were not looked at", { error: error?.message }); next = new Date(now + 60_000).toISOString(); }
    if (next && !this._snoozeOver) {
      this._snoozeTimer = setTimeout(() => void this.wakeSnoozed(), Math.min(60_000, Math.max(1000, Date.parse(next) - now)));
      this._snoozeTimer?.unref?.();
    }
  }

  get rules() {
    return this._rules ||= new MailRules({ storage: this.storage, act: {
      move: async (ids, target) => { const res = await this.moveMessages(ids, target); return this._doneHere(res); },
      flags: async (ids, flags) => (await this.batchSetFlags(ids, flags)).updated
    } });
  }

  async getRules() { return { rules: await this.rules.list(), done: await this.rules.done() }; }

  /** M15. Which mails of the inbox a rule would be for; changes nothing. */
  async previewRule({ match, folderId = null }) {
    const { all: _all, ...found } = await this.rules.preview({ match, accountId: this.storage.folders.get(folderId)?.accountId || null });
    return { ...found, search: ruleSearch(match) };
  }

  /** M15. With `useNow` the rule is also used on what is in the inbox now. */
  async saveRule({ useNow = false, ...input }) {
    const rule = await this.rules.save(input), used = useNow ? await this.rules.useNow(rule.id) : 0;
    this.appServer?.io?.emit("mail-changed", { action: "rules" });
    return { ...rule, used };
  }

  async deleteRule({ id }) {
    await this.rules.remove(id);
    this.appServer?.io?.emit("mail-changed", { action: "rules" });
    return { success: true, id };
  }

  /** M15. Takes back one thing a rule did. */
  async undoRule({ id }) {
    await this.rules.undo(id);
    this.appServer?.io?.emit("mail-changed", { action: "rules" });
    return { success: true, id };
  }

  async getTemplates() { return { templates: await this.storage.getTemplates() }; }

  /** W18. With `id` that template is replaced; a name that another one has is refused. */
  async saveTemplate({ id = null, name, subject = "", bodyHtml = "", bodyText = "" }) {
    const all = await this.storage.getTemplates(), called = String(name).replace(/\s+/gu, " ").trim();
    const refuse = (code, text) => { throw Object.assign(new Error(text), { code }); };
    if (!called) refuse("MAIL_TEMPLATE_NAME", "A template needs a name.");
    if (id && !all.some((t) => t.id === id)) refuse("MAIL_TEMPLATE_GONE", "This template is no longer here.");
    if (all.some((t) => t.id !== id && t.name.toLowerCase() === called.toLowerCase())) refuse("MAIL_TEMPLATE_EXISTS", "There is a template with this name already.");
    if (!id && all.length >= 200) refuse("MAIL_TEMPLATE_MANY", "There are 200 templates. Delete one you don't need first.");
    const text = (part) => part.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/\n/gu, "<br>");
    const html = bodyHtml || bodyText.replace(/\r\n?/gu, "\n").split(/\n{2,}/u).filter((p) => p.trim()).map((p) => `<p>${text(p)}</p>`).join("");
    if (!html) refuse("MAIL_TEMPLATE_EMPTY", "A template needs a text.");
    const template = { name: called, subject: subject.trim(), bodyHtml: html }, own = id || randomUUID();
    await this.storage.setSetting("", `template:${own}`, JSON.stringify(template));
    return { ...template, id: own };
  }

  async deleteTemplate({ id }) {
    if (!(await this.storage.deleteTemplate(id))) throw Object.assign(new Error("This template is no longer here."), { code: "MAIL_TEMPLATE_GONE" });
    return { success: true, id };
  }

  async getInboxes() {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    const accounts = (this.userAccountService ? this.userAccountService.listAccounts() : []).filter(a => {
      const provider = accountProviderRegistry.getProvider(a.providerId);
      const supported = provider?.supportedServices || provider?.constructor?.supportedServices || [];
      return supported.includes("mail") && a.services?.mail?.enabled !== false;
    });
    const metrics = await this.storage.getMetrics();
    const settings = await this.storage.getSettings();

    const accountRows = await Promise.all(accounts.map(async a => {
      const stored = this.storage.accounts.get(a.id);
      const unread = await this.storage.unreadInInbox(a.id);

      // Standard folders for this account
      const standardFolderDefs = [
        { id: "inbox", name: "Inbox", role: "inbox" },
        { id: "sent", name: "Sent", role: "sent" },
        { id: "drafts", name: "Drafts", role: "drafts" },
        { id: "archive", name: "Archive", role: "archive" },
        { id: "spam", name: "Spam", role: "spam" },
        { id: "trash", name: "Trash", role: "trash" }
      ];

      const standardFoldersWithCounts = await Promise.all(standardFolderDefs.map(async sf => {
        let count = 0, total;
        if (sf.id === "inbox") {
          count = unread;
        } else if (sf.id === "drafts") {
          count = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND (folder_id = 'drafts' OR is_draft = 1) AND is_trashed = 0").get([a.id]))?.c || 0;
        } else if (sf.id === "spam") {
          total = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND folder_id = 'spam' AND is_trashed = 0").get([a.id]))?.c || 0;
        } else if (sf.id === "trash") {
          count = total = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND (folder_id = 'trash' OR is_trashed = 1)").get([a.id]))?.c || 0;
        }
        return {
          id: sf.id,
          name: sf.name,
          role: sf.role,
          unreadCount: count,
          ...(total === undefined ? {} : { total })
        };
      }));

      // Custom folders for this account
      const customFolders = await Promise.all(Array.from(this.storage.folders.values())
        .filter(f => f.accountId === a.id)
        .sort((x, y) => x.name.localeCompare(y.name))
        .map(async f => {
          const count = await this.storage.unreadInFolder(f.id);
          return {
            id: f.id,
            name: f.name,
            role: f.role || "custom",
            unreadCount: count
          };
        }));

      return {
        accountId: a.id,
        accountLabel: a.label,
        email: accountAddress(a) || a.label,
        providerId: a.providerId,
        syncEnabled: a.services?.mail?.enabled !== false,
        syncStatus: stored?.syncStatus || "idle",
        lastSyncAt: stored?.lastSyncAt || null,
        problem: this._problems.get(a.id) || null,
        waitingChanges: await this.sync.changes.count(a.id),
        unreadCount: unread,
        signature: settings.signatures[a.id] || "",
        moreSignatures: settings.moreSignatures[a.id] || [],
        emptiable: await this._emptiable(new Set([a.id])),
        folders: [...standardFoldersWithCounts, ...customFolders]
      };
    }));

    return {
      unified: {
        allInboxesUnread: metrics.allInboxesUnread,
        allStarred: metrics.allStarred,
        allDrafts: metrics.allDrafts,
        allSnoozed: metrics.allSnoozed,
        totalMessages: metrics.totalMessages
      },
      undoSeconds: settings.undoSeconds,
      blocked: settings.blocked,
      offline: Boolean(this.online?.offline),
      // M12: mails of accounts that were removed.
      emptiable: await this._emptiable(null),
      // Accounts mails were written with that are not connected any more: a draft of one says which.
      gone: [...this.storage.accounts.values()].filter((a) => a.email && !a.email.endsWith("@appmage.local") && !accountRows.some((r) => r.accountId === a.id)).map((a) => ({ accountId: a.id, email: a.email, ...(this.userAccountService?.getAccount?.(a.id) ? { off: true } : {}) })),
      // Kinds of accounts this version can't connect, and what to say about it (usage.md R14).
      notYet: Object.fromEntries(["microsoft"].map((id) => [id, accountProviderRegistry.getProvider(id)?.unavailableReason?.()?.text]).filter(([, text]) => text)),
      accounts: accountRows
    };
  }

  async getMessages(query = {}) {
    // Drafts are listed one by one: two unfinished answers in one conversation are two things to finish.
    const messages = await this.storage.listMessages({ ...query, groupByThread: query.groupByThread !== false && query.virtualFolder !== "drafts" });
    // One answer holds at most 16 MiB: after the first few MB a list comes without the mails' full text, which getMessage and getThread have.
    let size = 0;
    return messages.map((m) => {
      size += m.bodyText.length + m.bodyHtml.length;
      return size > LIST_TEXT ? { ...m, bodyText: "", bodyHtml: "", bodyOmitted: true } : m;
    });
  }

  async getMessage(messageId) {
    const msg = this.storage.messages.get(messageId) || await this.storage.sqliteDb.prepare("SELECT * FROM mail_messages WHERE id = ?").get([messageId]);
    if (!msg) return null;
    return typeof msg.flags === "object" ? msg : this.storage._rowToMessage(msg);
  }

  async getThread(threadId) {
    return this.storage.getThread(threadId);
  }

  /** Where a folder of the person's own is on the mail server ("own:<path>", "label:<id>"); null for one of this computer only. */
  _placeOf(folderId) {
    const folder = this.storage.folders.get(folderId);
    return folder?.role === "server" ? `own:${folder.path}` : folder?.role === "label" ? `label:${folder.path}` : null;
  }

  /** Runs something a person asked of an account's mail server that can't wait for later: when it fails, the error says why in plain words. */
  async _onServerNow(work) {
    try {
      if (this.online?.offline) throw Object.assign(new Error(OFFLINE_MESSAGE), { code: "ENETUNREACH" });
      return await withDeadline(work(), 25_000, "mail server");
    } catch (error) {
      const code = receiveFailure(error);
      this.log?.warn?.("The mail server did not do what was asked", { code, error: error?.message });
      throw Object.assign(new Error(NOW_WORDS[code] || reason(code).text), { code: `MAIL_${code}`, cause: error });
    }
  }

  /** Makes a folder on the account's mail server (a label in Gmail). An account whose provider has no mailbox gets one on this computer. */
  async createFolder(accountId, name, parentPath = "") {
    await this._known(this.userAccountService?.getAccount?.(accountId));
    const wanted = [parentPath, name].map((p) => String(p || "").trim()).filter(Boolean).join("/");
    if (!String(name || "").trim() || wanted.length > 200) throw Object.assign(new Error(reason("FOLDER_NAME").text), { code: "MAIL_FOLDER_NAME" });
    let folder;
    if (await this._hasMailbox(accountId)) folder = await this._onServerNow(() => this.sync.createFolder(accountId, wanted));
    else {
      // The folder made before under this path keeps its id; two names never share one.
      const same = [...this.storage.folders.values()].find((known) => known.accountId === accountId && known.role === "custom" && String(known.path).toLowerCase() === wanted.toLowerCase());
      folder = await this.storage.upsertFolder({ id: same?.id || `folder_${accountId}_${fileKey(wanted.toLowerCase())}`, accountId, name: String(name).trim(), path: wanted, role: "custom" });
    }
    this.appServer?.io?.emit("mail-changed", { action: "folders", accountId });
    return folder;
  }

  async deleteFolder(folderId) {
    const folder = this.storage.folders.get(folderId);
    if (!folder) return { success: true, folderId };
    if (this._placeOf(folderId)) await this._onServerNow(() => this.sync.deleteFolder(folder));
    else await this.storage.deleteFolder(folderId);
    this.appServer?.io?.emit("mail-changed", { action: "folders", accountId: folder.accountId });
    return { success: true, folderId };
  }

  /**
   * M13. Leaves the mailing list of a mail. `address` is the one the person was shown: with any other nothing is asked. Returns
   * { success, way, address, open }; with `open` the person finishes it on that page.
   */
  async unsubscribe({ messageId, address }) {
    const row = await this.storage.sqliteDb.get("SELECT account_id, folder_id, unsubscribe_json FROM mail_messages WHERE id = ?", [messageId]);
    const offer = row?.unsubscribe_json && row.folder_id !== "spam" ? JSON.parse(row.unsubscribe_json) : null, use = unsubscribeWay(offer);
    if (!use) throw Object.assign(new Error("This mail does not say how to unsubscribe."), { code: "MAIL_NO_UNSUBSCRIBE" });
    if (address !== use.address) throw Object.assign(new Error("That is not the address of this mail's list. Open the mail and try again."), { code: "MAIL_UNSUBSCRIBE_ADDRESS" });
    if (use.way === "mail") {
      const sent = await this.sendMail({ accountId: row.account_id, to: [use.address], subject: offer.mail.subject, bodyText: offer.mail.body || offer.mail.subject });
      if (!sent.success && !sent.queued) throw Object.assign(new Error("The mail to the list was not sent. Try again."), { code: "MAIL_UNSUBSCRIBE_NOT_SENT" });
    } else {
      if (this.online?.offline) throw Object.assign(new Error("Unsubscribing needs a connection. Try again when you're connected."), { code: "MAIL_OFFLINE" });
      try {
        if (use.way === "page") { await this.vetAddress(use.address); return { success: true, ...use, open: use.address }; }
        await this.askTheList(use.address);
      } catch (error) {
        this.log?.warn?.("A mailing list did not take the request", { messageId, code: error?.code, status: error?.status, error: error?.message });
        throw Object.assign(new Error("The list did not accept this. You can use the link in the mail instead."), { code: "MAIL_UNSUBSCRIBE_REFUSED" });
      }
    }
    await this.storage.sqliteDb.run("UPDATE mail_messages SET unsubscribed_at = ? WHERE id = ?", [new Date().toISOString(), messageId]);
    this.storage.messages.delete(messageId);
    this.appServer?.io?.emit("mail-changed", { action: "unsubscribe", messageIds: [messageId] });
    return { success: true, ...use };
  }

  /** Deletes for good every mail in Trash or Spam, of one or all accounts, on the servers and here. Returns { deleted, problems }. */
  async emptyFolder({ folder, accountId = null }) {
    let deleted = 0;
    const accounts = (await this._getMailAccounts()).filter((a) => !accountId || accountId === "all" || a.id === accountId), problems = [];
    for (const a of accounts) {
      if (!(await this._hasMailbox(a.id))) continue;
      try {
        const done = await this._onServerNow(() => this.sync.empty(a.id, folder));
        deleted += done.deleted;
        if (done.refused.length) await this._notifyRefused(done.refused, "A change to your mail was not made");
      } catch (error) { problems.push({ accountId: a.id, label: a.label, code: error.code, text: error.message }); }
    }
    // Mails of an account that was removed are only here; no server can be asked about them.
    if (!accountId || accountId === "all") {
      deleted += await this.storage.emptyGone(folder, (id) => this._isRemoved(id));
      if ((await this.storage.heldIn(folder)).some(({ accountId: id }) => this.userAccountService?.accountState?.(id) === "unknown")) problems.push({ label: "", code: "ACCOUNTS_UNREAD", text: "Mails of an account that can't be found right now were kept." });
    }
    this.appServer?.io?.emit("mail-changed", { action: "delete" });
    return { success: !problems.length, deleted, problems };
  }

  /**
   * Mail usage.md M1-M4, M7: the provider first, then the local copy for exactly the messages it accepted.
   * Returns { success, count, moved, failed: [{ id, subject, error }], localOnly }.
   */
  async moveMessages(messageIds = [], targetFolderId = "inbox", { includeThread = false } = {}) {
    const ids = includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    // Inbox, archive, trash and spam exist on every provider; a folder with the role "custom" is this device's own (localOnly).
    const serverFolder = ["inbox", "archive", "trash", "spam"].includes(targetFolderId), own = this._placeOf(targetFolderId);
    // A folder deleted meanwhile, also one a rule still names: moved there, a mail would be in no list any more.
    const refuse = serverFolder || this.storage.folders.has(targetFolderId) ? null : "FOLDER_GONE";
    const res = await this._applyEach(ids, (msg, upstream) => serverFolder && upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, targetFolderId, refresh)) : null, serverFolder || own ? { place: own || targetFolderId } : null, { named: messageIds, refuse, onlyAccount: this.storage.folders.get(targetFolderId)?.accountId });
    const done = this._doneHere(res);
    if (done.length) await this.storage.moveMessages(done, targetFolderId);
    this.appServer?.io?.emit("mail-changed", { action: "move", messageIds: done, targetFolderId });
    return { success: res.failed.length === 0, count: done.length, targetFolderId, ...res };
  }

  async restoreMessages(messageIds = [], { includeThread = false } = {}) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return { success: true, count: 0, moved: [], failed: [], localOnly: [] };
    const ids = includeThread ? await this.storage.expandToThreads(messageIds, { includeTrashed: true }) : [...new Set(messageIds)];
    const res = await this._applyEach(ids, (msg, upstream) => upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, "inbox", refresh)) : null, { place: "inbox", restore: true });
    const done = this._doneHere(res);
    if (done.length) {
      const placeholders = done.map(() => "?").join(",");
      await this.storage.sqliteDb.prepare(`UPDATE mail_messages SET is_archived = CASE WHEN folder_id IN (SELECT id FROM mail_folders WHERE role = 'server') THEN 1 ELSE 0 END, folder_id = CASE WHEN folder_id IN ('sent', 'drafts') OR folder_id IN (SELECT id FROM mail_folders) THEN folder_id ELSE 'inbox' END, is_trashed = 0, updated_at = ? WHERE id IN (${placeholders})`).run([new Date().toISOString(), ...done]);
      for (const id of done) this.storage.messages.delete(id);
    }
    this.appServer?.io?.emit("mail-changed", { action: "restore", messageIds: done });
    return { success: res.failed.length === 0, count: done.length, ...res };
  }

  /** The provider and credentials that own one stored message, or null for a message only this device has. */
  async _upstreamFor(msg) {
    if (!msg?.providerMessageId || !msg.accountId) return null;
    if (!this.userAccountService) this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    const account = this.userAccountService?.getAccount?.(msg.accountId);
    const provider = account ? accountProviderRegistry.getProvider(account.providerId) : null;
    if (!provider) return null;
    return {
      provider,
      mailbox: typeof provider.openMailbox === "function",
      moveMessage: typeof provider.moveMessage === "function",
      setFlags: typeof provider.setFlags === "function",
      call: async (fn) => {
        const creds = await this.userAccountService.getCredentials(msg.accountId);
        if (!creds) throw Object.assign(new Error("No credentials for this account"), { code: "MAIL_NO_CREDENTIALS" });
        return fn(provider, creds, (renewed) => this.userAccountService.storeCredentials(msg.accountId, renewed));
      }
    };
  }

  /**
   * Runs one provider change per message (a few at a time) and sorts the outcome honestly (usage.md M4, M7, M8):
   * moved = the provider accepted it (or the message exists only on this device), waiting = done here and told to the server
   * as soon as it can be reached, localOnly = its provider cannot make this change on the server, failed = refused or
   * missing, with the subject so a person can tell which and the reason in plain words.
   * apply(msg, upstream) returns a promise for a provider call, or null when the provider has no such call. `change` is the same
   * change for accounts with a mailbox (MailSync.change): { unread, starred, place }, or null when it is only made here. `named` are
   * the mails the person chose, `ids` also the rest of their conversations; `onlyAccount`: the target is a folder of this account; `refuse`: why none of them can go there.
   */
  async _applyEach(ids, apply, change, { concurrency = 5, named = [], onlyAccount = null, refuse = null } = {}) {
    const moved = [], failed = [], localOnly = [], waiting = [], unmoved = [], boxes = new Map();
    const fail = (msg, code, error = null) => failed.push({ id: msg.id, threadId: msg.threadId || null, subject: msg.subject || "", error: error?.message || reason(code).text, reason: reason(code) });
    const queue = [...ids];
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        const msg = await this.getMessage(id);
        if (!msg) { failed.push({ id, subject: null, error: "Message not found", reason: reason("GONE") }); continue; }
        try {
          if (refuse) { fail(msg, refuse); continue; }
          if (onlyAccount && msg.accountId !== onlyAccount) { fail(msg, "OTHER_ACCOUNT"); continue; }
          const upstream = await this._upstreamFor(msg);
          if (!upstream) { moved.push(id); continue; }
          if (upstream.mailbox) {
            if (!change) { localOnly.push(id); continue; }
            // A conversation is archived without what was sent in it: that is in Sent, not in the inbox.
            const elsewhere = ["archive", "inbox", "spam"].includes(change.place) || (/^(?:own|label):/u.test(change.place || "") && !named.includes(id));
            if (msg.folderId === "sent" && elsewhere && !change.restore) { moved.push(id); unmoved.push(id); continue; }
            // Out of the trash a mail goes back to where it was.
            const back = change.restore ? (msg.folderId === "sent" ? "sent" : /^own:/u.test(this._placeOf(msg.folderId) || "") ? this._placeOf(msg.folderId) : null) : null;
            const place = back || change.place;
            const key = `${msg.accountId} ${place || ""}`;
            if (!boxes.has(key)) boxes.set(key, { accountId: msg.accountId, change: { ...change, place, restore: undefined }, messages: [] });
            boxes.get(key).messages.push(msg);
            continue;
          }
          const pending = apply(msg, upstream);
          if (!pending) { localOnly.push(id); continue; }
          await pending;
          moved.push(id);
        } catch (err) {
          this.log?.warn?.("Mail provider refused a change", { messageId: id, error: err?.message });
          fail(msg, receiveFailure(err), err);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
    await Promise.all([...boxes.values()].map(async (box) => {
      const res = await this.sync.change(box.accountId, box.messages, box.change);
      moved.push(...res.moved.map((m) => m.id));
      waiting.push(...res.waiting.map((m) => m.id));
      for (const { message, code } of res.failed) fail(message, code);
    }));
    const order = new Map(ids.map((id, i) => [id, i]));
    const byOrder = (a, b) => order.get(a.id ?? a) - order.get(b.id ?? b);
    return { moved: moved.sort(byOrder), failed: failed.sort(byOrder), localOnly: localOnly.sort(byOrder), ...(waiting.length ? { waiting: waiting.sort(byOrder) } : {}), ...(unmoved.length ? { unmoved } : {}) };
  }

  /** The mails a change is now made for on this computer; what the server refused stays as it was. */
  _doneHere({ moved, localOnly, waiting = [], unmoved = [] }) { return [...moved, ...waiting, ...localOnly].filter((id) => !unmoved.includes(id)); }

  async ingestRawMessage(accountId, rawMessage) {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    const account = this.userAccountService?.getAccount?.(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);

    const provider = accountProviderRegistry.getProvider(account.providerId);
    if (!provider) throw new Error(`Provider not found: ${account.providerId}`);

    const canonical = provider.toCanonicalMessage({ ...rawMessage, accountId });
    await this.storage.upsertMessage(canonical);
    return canonical;
  }

  /** An account that was just connected can be used before its first check. */
  async _known(account) {
    if (account && !this.storage.accounts.has(account.id)) await this.storage.upsertAccount({ id: account.id, label: account.label, email: accountAddress(account) || account.label, providerType: account.providerId });
  }

  /** The account a mail is written from: the one named, or null when that one is gone; the first that can do mail only when none is named. */
  async _writingAccount(accountId) {
    if (!this.userAccountService) this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    const named = this.userAccountService?.getAccount?.(accountId);
    if (named) return named;
    const able = (this.userAccountService?.listAccounts?.() || []).filter((a) => {
      const provider = accountProviderRegistry.getProvider(a.providerId);
      const supported = provider?.supportedServices || provider?.constructor?.supportedServices || [];
      return supported.includes("mail") && a.services?.mail?.enabled !== false;
    });
    if (!accountId || accountId === "default") return able[0] || null;
    // The Assistant and os-cfg may name an account by its address, which is just as exact.
    return able.find((a) => accountAddress(a).toLowerCase() === String(accountId).trim().toLowerCase()) || null;
  }

  /**
   * Sends a mail (usage.md W5-W7): it is stored in the outbox first, its draft leaves Drafts, and it is in Sent only once the
   * mail server took it. Otherwise { success: false, queued: true, reason } and it waits in the outbox. Sending the same
   * draft twice sends one mail.
   */
  async sendMail(input) {
    // The composer names its draft, and that is sent once. A mail without one (the Assistant, a quick answer, os-cfg) is
    // known by what it says. The same one again is that mail for as long as it is being sent or is in the Outbox, however
    // long that takes, and for a short while after it went (MailOutbox.given, on the disk).
    if (input?.draftId || input?.undo === true) return this._sendMail(input);
    const contentKey = createHash("sha256").update(JSON.stringify(["accountId", "to", "cc", "bcc", "subject", "bodyText", "bodyHtml", "inReplyTo", "references", "threadId", "attachments", "sendAt"].map((name) => input?.[name] ?? null))).digest("base64");
    // Until it is in the Outbox, the same mail given meanwhile waits for it here.
    for (let first; (first = this._giving.get(contentKey));) await first.catch(() => {});
    const giving = (async () => {
      const before = await this.outbox.given(contentKey);
      return before ? { ...before, repeated: true } : this._sendMail({ ...input, contentKey });
    })();
    this._giving.set(contentKey, giving);
    try { return await giving; } finally { this._giving.delete(contentKey); }
  }

  async _sendMail(input) {
    // No other address is ever taken in place of a chosen one (usage.md W16).
    await assertMachineFeature("mailSend");
    const account = await this._writingAccount(input?.accountId), people = checkedRecipients(input || {});
    if (!account) throw input?.accountId && input.accountId !== "default" ? await this._accountGone({ ...input, ...people }) : Object.assign(new Error("Connect a mail account first."), { code: "NO_MAIL_ACCOUNT" });
    input = await this._withItsDraft(input);
    const { from: _from, messageId: _messageId, ...draft } = { ...input, ...people, accountId: account.id };
    // W14: only who can press Undo asks for the wait.
    draft.sendAt = chosenTime(draft.sendAt);
    draft.holdMs = draft.undo === true ? (await this.storage.getSettings()).undoSeconds * 1000 : 0;
    delete draft.undo;
    draft.attachments = await this._receivedFiles(await readPathAttachments(draft.attachments));
    if (String(draft.threadId || "").startsWith("th_draft_")) delete draft.threadId;
    if (!draft.threadId) draft.threadId = await this.storage.resolveThreadId(draft);
    await this._known(account);

    let result;
    try { result = await this.outbox.submit(draft); } catch (error) {
      const plain = saveError(error);
      throw plain === error ? error : Object.assign(new Error(plain.code === "NO_SPACE" ? "There is no space left on the disk, so the mail was not sent." : "Mail can't write to its folder, so the mail was not sent."), { code: plain.code, cause: error });
    }
    // A draft the provider also has goes to its trash there.
    await this._draftDone(draft.draftId).catch((error) => this.log?.warn?.("The draft of a sent mail was not cleaned up", { error: error?.message }));
    if (result.success) this.appServer?.io?.emit("mail-changed", { action: "send", messageId: result.messageId });
    return result;
  }

  /** W4. A draft sent by its id takes the mail it answers along; a subject, text or file of it that is not named is asked for: who sends has to say what goes. */
  async _withItsDraft(input) {
    const kept = input.draftId && ["subject", "attachments", "inReplyTo", "references", "threadId"].some((name) => input[name] === undefined) ? await this.getMessage(input.draftId) : null;
    if (!kept?.flags?.draft) return input;
    const text = (m) => String(m.bodyText || "").trim() || String(m.bodyHtml || "").replace(/<[^>]*>|&nbsp;/gu, "").trim();
    if ((input.subject === undefined && kept.subject) || (input.bodyText === undefined && input.bodyHtml === undefined && text(kept))) {
      throw Object.assign(new Error("Give the draft's subject and text too: MailRpc.getMessage has them. Nothing was sent."), { code: "DRAFT_INCOMPLETE" });
    }
    if (input.attachments === undefined && kept.attachments?.length) {
      throw Object.assign(new Error(`The draft has files: ${kept.attachments.map((a) => a.filename).join(", ")}. Give them as attachments (MailRpc.getMessage has them), or [] to leave them out. Nothing was sent.`), { code: "DRAFT_INCOMPLETE" });
    }
    const own = Object.fromEntries(["inReplyTo", "references", "threadId"].filter((name) => input[name] === undefined && kept[name]).map((name) => [name, kept[name]]));
    return { ...input, ...own };
  }

  /** What sends for an account: its provider and sign-in. Every way this can fail has its own reason. */
  async _senderFor(accountId) {
    const refuse = (code) => { throw Object.assign(new Error(`Mail account can't send: ${code}`), { code }); };
    if (!this.userAccountService) this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    const account = this.userAccountService?.getAccount?.(accountId) || refuse("ACCOUNT_REMOVED");
    const provider = accountProviderRegistry.getProvider(account.providerId);
    if (typeof provider?.sendMessage !== "function") refuse("CANNOT_SEND");
    const creds = await this.userAccountService.getCredentials(accountId) || refuse("SIGN_IN");
    return { account, provider, creds, renew: (renewed) => this.userAccountService.storeCredentials(accountId, renewed) };
  }

  /** The outbox belongs to the storage it writes to (tests replace the storage). */
  get outbox() {
    if (this._outbox?.storage !== this.storage) {
      this._outbox = new MailOutbox({
        storage: this.storage, sender: (accountId) => this._senderFor(accountId),
        changed: () => this.appServer?.io?.emit("mail-changed", { action: "outbox" }),
        gaveUp: (item) => { void this._notifyNotSent(item); }
      }, this.appServer);
    }
    return this._outbox;
  }

  /** What to answer when the chosen account is not connected any more. The mail is kept as a draft of that account; the person chooses another one. */
  async _accountGone(input) {
    if (!this.storage.accounts.has(input.accountId)) return Object.assign(new Error(`There is no mail account "${input.accountId}", so nothing was sent. MailRpc.getInboxes lists the accounts.`), { code: "UNKNOWN_ACCOUNT" });
    const address = this.storage.accounts.get(input.accountId)?.email || input.accountId;
    // The composer saved it just before (it names the revision); anything else is saved now, as it was given.
    const kept = input.draftId && input.revision != null && (await this.getMessage(input.draftId))?.flags?.draft;
    const draftId = kept ? input.draftId : (await this.saveDraft(input))?.draftId || null;
    return Object.assign(new Error(`The account ${address} is no longer connected, so the mail was not sent. It is in Drafts. Choose the account to send it from.`), { code: "ACCOUNT_REMOVED", details: { account: address, accountId: input.accountId, draftId } });
  }

  /** A mail that failed while nobody was looking is told once, in the notifications. */
  async _notifyNotSent({ draft, code, values }) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const t = await serverText(this.appServer);
      await notifications.addNotification({
        title: t("Mail not sent: {subject}", { subject: draft.subject || t("(No Subject)") }), text: t(code === "ACCOUNT_REMOVED" && values?.account ? "{account} is no longer connected. The mail is in Drafts. Choose the account to send it from." : code === "LATE" ? "Its time passed while this computer was off or had no connection. Open the Outbox to send it now or to change it." : OUTBOX_REASONS[code], values),
        appName: "Mail", icon: "appmage-mail", appId: "org.appmage.Mail", category: "mail"
      });
    } catch (error) { this.log?.warn?.("The notice about an unsent mail was not shown", { error: error?.message }); }
  }

  /**
   * A short reply to one message, from its notification. Replies to the sender in the
   * same thread from the account it arrived on; a reply that could not go out now waits in the
   * outbox and is still a reply sent (queued: true).
   */
  async quickReply(messageId, text) {
    const body = String(text || "").trim();
    if (!body) throw Object.assign(new Error("Reply text is empty"), { code: "INVALID_COMMAND_INPUT" });
    const message = await this.getMessage(messageId);
    if (!message) throw Object.assign(new Error("That message is no longer here"), { code: "TARGET_NOT_FOUND" });
    const replyTo = [message.replyTo].flat().filter((r) => r?.address);
    const to = replyTo.length ? replyTo : message.from?.address ? [message.from] : [];
    if (!to.length) throw Object.assign(new Error("The message has no address to reply to"), { code: "CONTROL_NOT_ACTIONABLE" });
    const subject = String(message.subject || "");
    const refId = message.messageIdHeader || null;
    const result = await this.sendMail({
      accountId: message.accountId,
      to,
      subject: /^re:/iu.test(subject) ? subject : `Re: ${subject}`.trim(),
      bodyText: body,
      inReplyTo: refId,
      references: [message.references, refId].filter(Boolean).join(" ") || null,
      threadId: message.threadId || null,
    }).catch(async (error) => {
      if (error?.code === "ACCOUNT_REMOVED") await this._notifyNotSent({ draft: { subject }, code: error.code, values: error.details });
      throw error;
    });
    // Waiting in the outbox counts as answered, unless a person has to do something about it first.
    return result?.queued && ["failed", "uncertain"].includes(result.status) ? result : result?.queued ? { ...result, success: true } : result;
  }

  /** Cancels a mail that has not gone: it leaves the outbox, is not sent, and can still be found in Trash. */
  async discardOutboxMessage(id) { return this.outbox.discard(id); }

  async getOutboxMessages() { return this.outbox.list(); }

  /** Without an id: everything that did not go. With one: that mail (sendAgain also when it may have arrived). */
  async retryOutbox({ id = null, sendAgain = false } = {}) {
    await assertMachineFeature("mailSend");
    return this.outbox.retry({ id, sendAgain });
  }

  async editOutboxMessage(id) { return this.outbox.edit(id); }

  async markOutboxSent(id) { return this.outbox.markSent(id); }

  /**
   * Saves what a person has written so far (usage.md W1, W3). `draftId` and `revision` come from the save before; files
   * are named by the ids they were stored under, or given by path or content once. Returns the draft's id, its new
   * revision, its files, and `conflict` when another window had changed it, so this text was kept as a draft of its own.
   */
  async saveDraft(draft) {
    if (!draft) return null;
    const has = (list) => Array.isArray(list) && list.length > 0;
    const written = [draft.subject, draft.bodyText, draft.bodyHtml].some((t) => String(t || "").replace(/<(?:p|br|\/p)[^>]*>/gu, "").trim());
    if (!draft.draftId && !written && ![draft.to, draft.cc, draft.bcc, draft.attachments].some(has)) return null;

    const account = await this._writingAccount(draft.accountId);
    // The account of a draft can be gone (removed while writing); the text is kept under it all the same.
    const accountId = account?.id || (draft.accountId !== "default" && draft.accountId) || null;
    if (!accountId) throw Object.assign(new Error("Connect a mail account first."), { code: "NO_MAIL_ACCOUNT" });
    const address = accountAddress(account);
    const bodyText = draft.bodyText || "", bodyHtml = draft.bodyHtml || "";
    const preview = bodyText || bodyHtml.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");
    try {
      const { draft: saved, created, conflict } = await this.storage.saveDraft({
        id: draft.draftId || null, revision: draft.revision ?? null, threadId: draft.threadId || null, accountId,
        from: { name: account?.label || address.split("@")[0] || "", address },
        to: draft.to || [], cc: draft.cc || [], bcc: draft.bcc || [],
        // Never empty: at its start version 0.3.0 deletes a message without text, preview and sender address, and a draft may have none of them yet.
        subject: draft.subject || "", bodyText, bodyHtml, snippet: preview.trim().slice(0, 120) || " ",
        inReplyTo: draft.inReplyTo || null, references: draft.references || null,
        attachments: await this._receivedFiles(await readPathAttachments(draft.attachments))
      });
      if (conflict) this.log?.info?.("A draft changed in two places; both are kept", { draftId: draft.draftId, keptAs: saved.id });
      if (created) this.appServer?.io?.emit("mail-changed", { action: "draft", messageId: saved.id });
      return { success: true, id: saved.id, draftId: saved.id, revision: saved.revision, conflict, savedAt: saved.updatedAt,
        accountId, threadId: saved.threadId, subject: saved.subject, attachments: saved.attachments, flags: saved.flags };
    } catch (error) {
      throw saveError(error);
    }
  }

  /** The draft of a mail that is on its way leaves Drafts. One the provider also has goes to its trash, or it would come back with the next sync. */
  async _draftDone(draftId) {
    const draft = draftId ? await this.getMessage(draftId) : null;
    if (!draft?.flags?.draft) return;
    if (!draft.providerMessageId) { await this.storage.batchDeleteMessages([draftId], true); return; }
    const res = await this.moveMessages([draftId], "trash");
    if (res.failed.length) await this.storage.moveMessages([draftId], "trash");
  }

  /** A file for a draft, sent in pieces (one message holds at most 16 MiB). An empty file is complete at once. */
  async beginAttachment({ sizeBytes = 0, filename = "" }) {
    if (sizeBytes > ATTACH_LIMITS.totalBytes) throw Object.assign(new Error("The files of one mail can be 20 MB together. Send a link instead."), { code: "ATTACHMENTS_TOO_LARGE" });
    return this._storeFile(() => this.storage.attachments.begin({ sizeBytes, filename, maxBytes: ATTACH_LIMITS.totalBytes }));
  }

  async appendAttachment(piece) { return this._storeFile(() => this.storage.attachments.append(piece)); }
  async finishAttachment(input) { return this._storeFile(() => this.storage.attachments.finish(input)); }

  /**
   * A piece of a file kept with a message (index: its place in the message's attachments). A received file is fetched from the
   * mail server the first time; { pending: true } means that it still arrives: ask again.
   */
  async readAttachment({ messageId, index, offset = 0 }) {
    const { id } = await this._file(messageId, index);
    return id ? this.storage.attachments.read(id, { offset }) : { pending: true };
  }

  /** Puts a file of a mail into the Downloads folder, under its own name (S5); one with that name there already is kept. Returns { path, name }. */
  async saveAttachment({ messageId, index }) {
    const { id, attachment } = await this._file(messageId, index);
    if (!id) return { pending: true };
    try { return await saveToDownloads(this.storage.attachments.file(id), attachment.filename, this.homeDir); } catch (error) { throw this._fileProblem(error); }
  }

  /** R15. The whole mail as a file in Downloads: as the server has it, or as it was written here. Returns { path, name }, or { pending }. */
  async saveMail({ messageId }) {
    const message = await this.getMessage(messageId);
    if (!message) throw Object.assign(new Error("This mail is no longer here."), { code: "MAIL_GONE" });
    const name = `${message.subject || "mail"}.eml`, onServer = message.providerMessageId && message.providerMessageId !== "moved" && await this._hasMailbox(message.accountId);
    try {
      if (!onServer) {
        const { raw } = buildMimeMessage({ ...message, messageId: message.messageIdHeader || undefined, bodyHtml: message.bodyHtml === message.bodyText ? "" : message.bodyHtml, attachments: await this.storage.attachments.load(message.attachments) }, { includeBcc: true });
        return await saveToDownloads(Buffer.from(raw), name, this.homeDir);
      }
      const id = await this.sync.source(message);
      if (!id) return { pending: true };
      const saved = await saveToDownloads(this.storage.attachments.file(id), name, this.homeDir);
      this.sync.sources.delete(messageId);
      await unlink(this.storage.attachments.file(id)).catch(() => {});
      return saved;
    } catch (error) { throw this._fileProblem(error); }
  }

  /** R15. A mail kept as a file, to be looked at: it is stored nowhere. `pictures` are the ones that belong into its text, by cid. */
  async readMailFile({ path: file }) {
    const { mail, files, name, real } = await this._mailFile(file);
    return { ...mail, name, path: real, attachments: files.map(({ bytes: _bytes, ...about }) => about), pictures: ownPictures(files) };
  }

  async saveMailFileAttachment({ path: file, index }) {
    const { files } = await this._mailFile(file);
    if (!files[index]) throw Object.assign(new Error("No such attachment"), { code: "ATTACHMENT_NOT_FOUND" });
    try { return await saveToDownloads(files[index].bytes, files[index].filename, this.homeDir); } catch (error) { throw this._fileProblem(error); }
  }

  async _mailFile(file) {
    const refuse = (code, text) => Object.assign(new Error(text), { code }), home = this.homeDir || os.homedir();
    const bytes = await usingPlaces(async (places) => {
      const { handle } = await places.file(path.resolve(home, String(file).replace(/^~(?=\/|$)/u, home)));
      if ((await handle.stat()).size > MAX_MAIL_FILE) throw refuse("MAIL_FILE_TOO_LARGE", "This mail file is too large to open here.");
      return handle.readFile();
    }).catch((error) => {
      if (error.code === "MAIL_FILE_TOO_LARGE") throw error;
      this.log?.warn?.("A mail file could not be read", { code: error?.code, error: error?.message });
      throw error.code === "ENOENT" || error.code === "ENOTDIR" ? refuse("MAIL_FILE_NOT_FOUND", "This file is no longer there.") : refuse("MAIL_FILE_UNREADABLE", "This file can't be read.");
    });
    const read = parseMailFile(bytes);
    if (!read) throw refuse("MAIL_FILE_NOT_MAIL", "This file is not a mail.");
    return { ...read, name: path.basename(String(file)), real: String(file) };
  }

  async _file(messageId, index) {
    const message = await this.getMessage(messageId), attachment = message?.attachments?.[index];
    if (!attachment) throw Object.assign(new Error("No such attachment"), { code: "ATTACHMENT_NOT_FOUND" });
    try { return { id: await this.sync.file(message, index), attachment }; } catch (error) { throw this._fileProblem(error); }
  }

  _fileProblem(error) {
    if (error?.code === "ATTACHMENT_MISSING") return error;
    this.log?.warn?.("A file of a mail could not be opened", { code: error?.code, error: error?.message });
    const code = receiveFailure(error);
    return Object.assign(new Error(FILE_WORDS[code] || reason(code).text), { code: `MAIL_${code}`, cause: error });
  }

  /** Files of a received mail that is forwarded ({ receivedIn: { messageId, index } }): their content is fetched before the draft names them. */
  async _receivedFiles(attachments = []) {
    return Promise.all((attachments || []).map(async (a) => {
      if (!a?.receivedIn || await this.storage.attachments.has(a.id)) return a;
      const file = await this._file(a.receivedIn.messageId, a.receivedIn.index).catch(() => null);
      return file?.id ? { ...a, id: file.id, missing: undefined } : a;
    }));
  }

  async _storeFile(work) {
    try { return await work(); } catch (error) {
      const plain = saveError(error);
      throw plain === error ? error : Object.assign(new Error(plain.code === "NO_SPACE" ? "There is no space left on the disk, so the file is not attached." : "Mail can't write to its folder, so the file is not attached."), { code: plain.code, cause: error });
    }
  }

  /** Trash (or permanently remove here) a whole conversation, on the provider first (usage.md M1, M2, M7). */
  async deleteThread(threadId, permanent = false, messageIds = null) {
    // Deleting for good is for what is already in the trash, and of that for what was asked about. When nothing is
    // there, or was when it was asked about, the conversation goes to the trash, without an unfinished answer in it.
    let ids = permanent ? await (messageIds ? this.forGood({ threadId, messageIds }) : this._namedForGood({ threadId })) : null;
    if (!ids) {
      ids = (await this.storage.getThread(threadId)).filter((m) => !permanent || !m.flags?.draft).map((m) => m.id);
      permanent = false;
    }
    if (ids.length === 0) return { count: 0, moved: [], failed: [], localOnly: [] };
    const res = await this.batchDeleteMessages(ids, permanent);
    return { ...res, threadId, ...(permanent ? { permanent: true } : { trashed: true, permanent: false }) };
  }

  /** The mails that deleting for good takes: of a conversation only what is in Trash, and of that only `messageIds` when they are given. */
  async forGood({ threadId = null, messageIds = null, includeThread = false }) {
    const named = [...new Set(messageIds || [])];
    if (!threadId && !includeThread) return named;
    const marks = named.map(() => "?").join(",") || "NULL";
    const of = threadId ? ["thread_id = ?", [threadId]] : [`thread_id IN (SELECT thread_id FROM mail_messages WHERE id IN (${marks}) AND thread_id IS NOT NULL)`, named];
    const trashed = (await this.storage.sqliteDb.all(`SELECT id FROM mail_messages WHERE ${of[0]} AND is_trashed = 1 ORDER BY date ASC`, of[1])).map((m) => m.id);
    return threadId ? trashed.filter((id) => !messageIds || named.includes(id)) : [...new Set([...named, ...trashed])];
  }

  /** The same for the question before it. A call that doesn't name each mail then takes these and no others (_namedForGood). */
  async countForGood(input) {
    const ids = await this.forGood(input), key = unnamed(input);
    if (key) {
      this._counted.delete(key); this._counted.set(key, ids);
      if (this._counted.size > 200) this._counted.delete(this._counted.keys().next().value);
    }
    return ids;
  }

  /**
   * The mails that a deletion which doesn't name them all is for: those its question counted, since more can be in Trash by now;
   * null when none was in Trash, and then none may go for good. Without a question it is refused, with the ids to name.
   */
  async _namedForGood(input) {
    const key = unnamed(input), now = await this.forGood(input), counted = this._counted.get(key);
    this._counted.delete(key);
    if (counted) return counted.length ? counted.filter((id) => now.includes(id)) : null;
    if (now.every((id) => input.messageIds?.includes(id))) return now.length ? now : null;
    throw Object.assign(new Error(`Deleting for good needs the ids of the mails, so that only those go: messageIds ${JSON.stringify(now)}. Nothing was deleted.`), { code: "MAILS_NOT_NAMED" });
  }

  /** How many mails emptying a folder deletes, as far as they are known here: the server may hold more. */
  async countToEmpty({ folder, accountId = null }) {
    const all = !accountId || accountId === "all";
    return (await this.storage.heldIn(folder)).filter((a) => all || a.accountId === accountId).reduce((sum, a) => sum + a.total, 0);
  }

  async getTrashedThread(threadId) { return Promise.all((await this.forGood({ threadId })).map((id) => this.getMessage(id))); }

  /**
   * The files a call sends, by the name they arrive with, their real size, and `from` when they had another name: those given, a
   * draft's, or an Outbox mail's. Of a stored or received file nothing is taken from the call but the name it goes with.
   */
  async filesThatGo({ attachments, draftId = null, outbox = false, outboxId = null } = {}) {
    let files = attachments;
    if (outbox) files = (await this.outbox.list()).filter((m) => (outboxId ? m.id === outboxId : m.status !== "uncertain" && m.reason?.code !== "LATER")).flatMap((m) => m.draft?.attachments || []);
    else if (!files && draftId) files = (await this.getMessage(draftId))?.attachments;
    return Promise.all((files || []).map(async (a) => {
      if (typeof a?.dataBase64 === "string") return { name: a.filename || "attachment", sizeBytes: Buffer.byteLength(a.dataBase64, "base64") };
      if (typeof a?.path === "string") return fileAt(a.path, a.filename, this.homeDir);
      const real = await this.storage.attachments.origin(a?.id) || await this._receivedAbout(a?.receivedIn);
      const name = a?.filename || "attachment", from = real?.name;
      return { name, sizeBytes: real?.sizeBytes ?? null, ...(from && from !== name ? { from } : {}) };
    }));
  }

  /** Name and size of a received mail's file, as that mail has them. */
  async _receivedAbout(place) {
    const file = place?.messageId ? (await this.getMessage(place.messageId))?.attachments?.[place.index] : null;
    return file ? { name: file.filename, sizeBytes: file.sizeBytes ?? null } : null;
  }

  /** One message's flags: the provider first, so a refused change is an error and not a local-only success (usage.md M2). */
  async setFlags(messageId, flags) {
    const res = await this.batchSetFlags([messageId], flags);
    if (res.failed.length) {
      const f = res.failed[0];
      throw Object.assign(new Error(f.error === "Message not found" ? `Message not found: ${messageId}` : f.error), { code: "MAIL_PROVIDER_REFUSED" });
    }
    const updated = withoutText(await this.getMessage(messageId));
    return res.localOnly.length ? { ...updated, localOnly: true } : updated;
  }

  async batchSetFlags(messageIds, flags, { includeThread = false } = {}) {
    const ids = includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    // archived/trashed are folder changes: only a provider that can move mail makes them on the server.
    const movesFolder = flags && ("archived" in flags || "trashed" in flags);
    const res = await this._applyEach(ids, (msg, upstream) => upstream.setFlags && (!movesFolder || upstream.moveMessage)
      ? upstream.call((p, creds, refresh) => p.setFlags(creds, msg.providerMessageId, flags, refresh)) : null, serverChange(flags));
    const done = this._doneHere(res);
    if (done.length) await this.storage.batchSetFlags(done, flags);
    this.appServer?.io?.emit("mail-changed", { action: "flags", messageIds: done });
    return { success: res.failed.length === 0, count: done.length, updated: done, ...res };
  }

  async deleteMessage(messageId, permanent = false) {
    const res = await this.batchDeleteMessages([messageId], permanent);
    if (res.failed.length) {
      const f = res.failed[0];
      if (f.error === "Message not found") return { id: messageId, deleted: false };
      throw Object.assign(new Error(f.error), { code: "MAIL_PROVIDER_REFUSED" });
    }
    return permanent ? { id: messageId, deleted: true, permanent: true, localOnly: res.localOnly.length > 0 } : { ...withoutText(await this.getMessage(messageId)), localOnly: res.localOnly.length > 0 };
  }

  /** Trash on the provider, then here; permanent then deletes them for good, there and here (usage.md M12). */
  async batchDeleteMessages(messageIds, permanent = false, { includeThread = false } = {}) {
    const ids = permanent ? (includeThread ? await this._namedForGood({ messageIds, includeThread }) || [] : await this.forGood({ messageIds })) : includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    const res = await this._applyEach(ids, (msg, upstream) => upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, "trash", refresh)) : null, { place: "trash" });
    const done = this._doneHere(res);
    if (done.length) {
      // What the server doesn't know yet stays, in Trash: without its row nothing would tell the server.
      const waits = new Set(res.waiting || []);
      await this.storage.moveMessages(done, "trash");
      if (permanent) {
        await this._deleteForGood(done.filter((id) => !waits.has(id)), res);
        // Nothing deletes them later, so this is said now and not counted as done.
        for (const m of await Promise.all([...waits].map((id) => this.getMessage(id)))) if (m) res.failed.push({ id: m.id, threadId: m.threadId || null, subject: m.subject || "", error: reason("NOT_FOR_GOOD").text, reason: reason("NOT_FOR_GOOD") });
        delete res.waiting;
      }
    }
    const kept = new Set(res.failed.map((f) => f.id)), deleted = done.filter((id) => !kept.has(id));
    this.appServer?.io?.emit("mail-changed", { action: "delete", messageIds: done });
    return { success: res.failed.length === 0, count: deleted.length, deleted, ...res };
  }

  /** What is in Trash goes for good: first on the server, then here. What a server keeps stays in Trash and is added to `res.failed`. */
  async _deleteForGood(ids, res) {
    const here = [], accounts = new Map();
    for (const id of ids) {
      const msg = await this.getMessage(id);
      if (!msg) continue;
      if (!msg.providerMessageId || !(await this._hasMailbox(msg.accountId))) { here.push(id); continue; }
      accounts.set(msg.accountId, [...(accounts.get(msg.accountId) || []), msg]);
    }
    if (here.length) await this.storage.batchDeleteMessages(here, true);
    for (const [accountId, mails] of accounts) {
      let gone = new Set(), why = reason("STILL_IN_TRASH");
      try { gone = new Set((await this._onServerNow(() => this.sync.empty(accountId, "trash", mails.map((m) => m.id)))).ids); } catch (error) { why = { code: error.code, text: error.message }; }
      for (const m of mails) if (!gone.has(m.id)) res.failed.push({ id: m.id, threadId: m.threadId || null, subject: m.subject || "", error: why.text, reason: why });
    }
    const kept = new Set(res.failed.map((f) => f.id));
    res.moved = res.moved.filter((id) => !kept.has(id));
  }

  /** Sends what waits in the outbox and is due. Nothing happens while offline or when this computer may not send mail. */
  async flushOutbox({ now = false } = {}) {
    if (this.online?.offline) return;
    try { await assertMachineFeature("mailSend"); } catch { return; }
    await this.outbox.flush({ now });
  }
}
