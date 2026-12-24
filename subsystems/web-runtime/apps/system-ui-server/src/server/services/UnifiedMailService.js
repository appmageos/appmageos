import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { MailStorage } from "../mail/MailStorage.js";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { serverText } from "../desktop/serverText.js";
import { usingPlaces } from "../helpers/open-places.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { OnlineGate, isNetworkError } from "../helpers/online-gate.js";
import { AccountSyncBackoff } from "./AccountSyncBackoff.js";

// A draft can name files to attach ({ path }): they are read here, from the person's own home only, up to these sizes.
// The Assistant could not attach anything before (s07 on the default VM 2026-12-11: "I didn't attach the PDFs").
export const ATTACH_LIMITS = Object.freeze({ files: 20, totalBytes: 20 * 1024 * 1024 });
const CONTENT_TYPES = Object.freeze({ ".pdf": "application/pdf", ".zip": "application/zip", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation" });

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
      out.push({ filename, contentType: a.contentType || CONTENT_TYPES[path.extname(filename).toLowerCase()] || "application/octet-stream", size, dataBase64: (await handle.readFile()).toString("base64") });
    });
  }
  return out;
}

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
  }

  async onServerStart() {
    this.log?.info?.("Initializing Unified Mail Storage and SQLite database...");
    await this.storage.init();
    this.userAccountService = await this.appServer?.getService?.("UserAccountService");

    // No periodic sync while offline; one sync as soon as the machine is back online.
    this.online = new OnlineGate(this.appServer, { onOnline: () => this.syncAllAccounts(), log: this.log }).start();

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

  async onServerStop() {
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

  async _autoHarvestContact(name, email) {
    if (!email || !email.includes("@")) return;
    try {
      const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
      if (!contactsService) return;
      const existing = contactsService.storage?.listContacts?.({ search: email, limit: 1 }) || [];
      if (existing.length === 0) {
        contactsService.storage?.upsertContact?.({
          name: name || email.split("@")[0],
          emails: [{ value: email, label: "work" }],
          lists: ["other"],
          source: "email_harvest"
        });
      }
    } catch {}
  }

  async _notifyIncomingMail(message) {
    if (!message?.flags?.unread || (message?.folderId && message?.folderId !== "inbox")) return;
    try {
      const notifService = await this.appServer?.getService?.("OSNotificationService");
      if (notifService?.addNotification) {
        const fromName = message.from?.name || message.from?.address || "New Email";
        const subject = message.subject || "(No Subject)";
        const snippet = message.snippet || "";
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

  async syncAllAccounts() {
    // Offline: skip the round (no 30 s retries); never two rounds at once.
    if (this.online?.offline) return { success: false, offline: true, message: OFFLINE_MESSAGE };
    if (this._syncAllInFlight) return { success: true, status: "already_syncing" };
    this._syncAllInFlight = true;
    try {
      if (!this.userAccountService) {
        this.userAccountService = await this.appServer?.getService?.("UserAccountService");
      }
      if (!this.userAccountService) return;

      const accounts = this.userAccountService.listAccounts() || [];
      const mailAccounts = accounts.filter(a => a.services?.mail?.enabled !== false);
      if (mailAccounts.length === 0) {
        if (this._syncTimer) {
          clearInterval(this._syncTimer);
          this._syncTimer = null;
        }
        return;
      }

      for (const acc of mailAccounts) {
        await this.storage.upsertAccount({
          id: acc.id,
          label: acc.label,
          email: acc.user || acc.label,
          providerType: acc.providerId,
          syncEnabled: acc.services?.mail?.enabled !== false
        });

        // A failing account waits (1, 2, 4 … min, at most an hour); a refused sign-in waits for the
        // person to sign in again. Logged once per new reason (AccountSyncBackoff).
        const signInKey = acc.updatedAt || "";
        if (!this._syncBackoff.ready(acc.id, signInKey)) continue;
        try {
          await this.syncAccount(acc.id);
          this._syncBackoff.succeeded(acc.id);
        } catch (err) {
          // Offline is not the account's fault: the online gate wakes sync on reconnect.
          if (isNetworkError(err)) continue;
          if (this._syncBackoff.failed(acc.id, err, signInKey)) {
            this.log?.warn?.(`Failed to sync account ${acc.id}: ${err.message}`);
          }
        }
      }
    } catch (err) {
      this.log?.warn?.(`syncAllAccounts error: ${err.message}`);
    } finally {
      this._syncAllInFlight = false;
    }
  }

  async syncAccount(accountId) {
    if (this.online?.offline) return { success: false, offline: true, message: OFFLINE_MESSAGE };
    // Per-account mutex lock to prevent concurrent duplicate sync runs
    if (this._activeAccountSyncs.has(accountId)) {
      return { success: true, status: "already_syncing" };
    }
    this._activeAccountSyncs.add(accountId);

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
      if (!provider || typeof provider.fetchMessages !== "function") {
        return { success: false, message: "Provider does not support Mail sync" };
      }

      const creds = await this.userAccountService.getCredentials(accountId);
      if (!creds) return { success: false, message: "No credentials in Keyring" };

      await this.storage.upsertAccount({ id: accountId, syncStatus: "syncing" });

      const existingIds = Array.from(this.storage.messages.keys());
      const res = await provider.fetchMessages(creds, { limit: 50, knownIds: existingIds }, async (renewed) => {
        await this.userAccountService.storeCredentials(accountId, renewed);
      });

      const messages = res.messages || [];
      for (const m of messages) {
        const isExisting = this.storage.messages.has(m.id);
        await this.storage.upsertMessage({
          ...m,
          accountId
        });

        // If new unread message in inbox, trigger OS notification and auto-harvest contact
        if (!isExisting) {
          if (m.flags?.unread && (m.folderId === "inbox" || !m.folderId)) {
            this._notifyIncomingMail(m);
          }
          if (m.from?.address) {
            this._autoHarvestContact(m.from.name, m.from.address);
          }
        }
      }

      if (typeof provider.listInboxIds === "function") {
        try {
          await this._reconcileInbox(accountId, await provider.listInboxIds(creds, {}, async (renewed) => {
            await this.userAccountService.storeCredentials(accountId, renewed);
          }));
        } catch (err) {
          this.log?.warn?.("Inbox reconcile skipped", { accountId, error: err?.message });
        }
      }

      await this.storage.upsertAccount({
        id: accountId,
        syncStatus: "idle",
        lastSyncAt: new Date().toISOString(),
        syncCursor: res.nextCursor || null
      });

      // Flush outbox
      await this.flushOutbox(accountId);

      // Broadcast real-time change event to UI
      if (this.appServer?.broadcast) {
        this.appServer.broadcast("mail-changed", { accountId, count: messages.length });
      }

      return { success: true, count: messages.length };
    } catch (err) {
      // lastSyncAt is when it last worked: a failed round leaves it as it was.
      await this.storage.upsertAccount({
        id: accountId,
        syncStatus: this.online?.offline || isNetworkError(err) ? "offline" : "error"
      });
      throw err;
    } finally {
      this._activeAccountSyncs.delete(accountId);
    }
  }

  /**
   * Mail usage.md M3: the provider's inbox is the truth. A message in it shows in the inbox here (archived or
   * moved back elsewhere); a message no longer in it leaves the inbox here, but only when the provider listed
   * its whole inbox, so a long inbox never archives what simply was not listed. Trash and drafts are left alone.
   */
  async _reconcileInbox(accountId, { ids, complete } = {}) {
    if (!(ids instanceof Set)) return { unarchived: 0, archived: 0 };
    const rows = await this.storage.sqliteDb.prepare(`
      SELECT id, provider_message_id, folder_id, is_archived FROM mail_messages
      WHERE account_id = ? AND provider_message_id IS NOT NULL AND is_trashed = 0 AND is_draft = 0
    `).all([accountId]) || [];
    const toInbox = [], toArchive = [];
    for (const r of rows) {
      const inInbox = ids.has(r.provider_message_id);
      if (inInbox && (r.is_archived || r.folder_id !== "inbox")) toInbox.push(r.id);
      else if (!inInbox && complete && !r.is_archived && r.folder_id === "inbox") toArchive.push(r.id);
    }
    if (toInbox.length) await this.storage.moveMessages(toInbox, "inbox");
    if (toArchive.length) await this.storage.batchSetFlags(toArchive, { archived: true });
    return { unarchived: toInbox.length, archived: toArchive.length };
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

    const accountRows = await Promise.all(accounts.map(async a => {
      const stored = this.storage.accounts.get(a.id);
      const unreadRow = await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND is_unread = 1 AND is_trashed = 0").get([a.id]);

      // Standard folders for this account
      const standardFolderDefs = [
        { id: "inbox", name: "Inbox", role: "inbox" },
        { id: "sent", name: "Sent", role: "sent" },
        { id: "drafts", name: "Drafts", role: "drafts" },
        { id: "archive", name: "Archive", role: "archive" },
        { id: "trash", name: "Trash", role: "trash" }
      ];

      const standardFoldersWithCounts = await Promise.all(standardFolderDefs.map(async sf => {
        let count = 0;
        if (sf.id === "inbox") {
          count = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND folder_id = 'inbox' AND is_unread = 1 AND is_trashed = 0").get([a.id]))?.c || 0;
        } else if (sf.id === "drafts") {
          count = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND (folder_id = 'drafts' OR is_draft = 1) AND is_trashed = 0").get([a.id]))?.c || 0;
        } else if (sf.id === "trash") {
          count = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND (folder_id = 'trash' OR is_trashed = 1)").get([a.id]))?.c || 0;
        }
        return {
          id: sf.id,
          name: sf.name,
          role: sf.role,
          unreadCount: count
        };
      }));

      // Custom folders for this account
      const customFolders = await Promise.all(Array.from(this.storage.folders.values())
        .filter(f => f.accountId === a.id)
        .map(async f => {
          const count = (await this.storage.sqliteDb.prepare("SELECT COUNT(*) as c FROM mail_messages WHERE account_id = ? AND folder_id = ? AND is_unread = 1 AND is_trashed = 0").get([a.id, f.id]))?.c || 0;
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
        email: a.user || a.label,
        providerId: a.providerId,
        syncEnabled: a.services?.mail?.enabled !== false,
        syncStatus: stored?.syncStatus || "idle",
        lastSyncAt: stored?.lastSyncAt || null,
        unreadCount: unreadRow?.c || 0,
        folders: [...standardFoldersWithCounts, ...customFolders]
      };
    }));

    return {
      unified: {
        allInboxesUnread: metrics.allInboxesUnread,
        allStarred: metrics.allStarred,
        allDrafts: metrics.allDrafts,
        totalMessages: metrics.totalMessages
      },
      // Accounts mails were written with that are not connected any more: a draft of one says which.
      gone: [...this.storage.accounts.values()].filter((a) => a.email && !a.email.endsWith("@appmage.local") && !accountRows.some((r) => r.accountId === a.id)).map((a) => ({ accountId: a.id, email: a.email })),
      accounts: accountRows
    };
  }

  async getMessages(query = {}) {
    return this.storage.listMessages({ ...query, groupByThread: query.groupByThread !== false });
  }

  async getMessage(messageId) {
    const msg = this.storage.messages.get(messageId) || await this.storage.sqliteDb.prepare("SELECT * FROM mail_messages WHERE id = ?").get([messageId]);
    if (!msg) return null;
    return typeof msg.flags === "object" ? msg : this.storage._rowToMessage(msg);
  }

  async getThread(threadId) {
    return this.storage.getThread(threadId);
  }

  async createFolder(accountId, name, parentPath = "") {
    const folderId = `folder_${accountId}_${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    return this.storage.upsertFolder({
      id: folderId,
      accountId,
      name,
      path: fullPath,
      role: "custom"
    });
  }

  async deleteFolder(folderId) {
    return this.storage.deleteFolder(folderId);
  }

  /**
   * Mail usage.md M1-M4, M7: the provider first, then the local copy for exactly the messages it accepted.
   * Returns { success, count, moved, failed: [{ id, subject, error }], localOnly }.
   */
  async moveMessages(messageIds = [], targetFolderId = "inbox", { includeThread = false } = {}) {
    const ids = includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    // Inbox, archive and trash exist on every provider; a custom folder here is this device's own (localOnly).
    const serverFolder = ["inbox", "archive", "trash"].includes(targetFolderId);
    const res = await this._applyEach(ids, (msg, upstream) => serverFolder && upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, targetFolderId, refresh)) : null);
    const done = [...res.moved, ...res.localOnly];
    if (done.length) await this.storage.moveMessages(done, targetFolderId);
    this.appServer?.io?.emit("mail-changed", { action: "move", messageIds: done, targetFolderId });
    return { success: res.failed.length === 0, count: done.length, targetFolderId, ...res };
  }

  async restoreMessages(messageIds = [], { includeThread = false } = {}) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return { success: true, count: 0, moved: [], failed: [], localOnly: [] };
    const ids = includeThread ? await this.storage.expandToThreads(messageIds, { includeTrashed: true }) : [...new Set(messageIds)];
    const res = await this._applyEach(ids, (msg, upstream) => upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, "inbox", refresh)) : null);
    const done = [...res.moved, ...res.localOnly];
    if (done.length) {
      const placeholders = done.map(() => "?").join(",");
      await this.storage.sqliteDb.prepare(`UPDATE mail_messages SET folder_id = CASE WHEN folder_id IS NULL OR folder_id IN ('trash', 'archive') THEN 'inbox' ELSE folder_id END, is_trashed = 0, is_archived = 0, updated_at = ? WHERE id IN (${placeholders})`).run([new Date().toISOString(), ...done]);
      for (const id of done) {
        const msg = this.storage.messages.get(id);
        if (msg) {
          if (!msg.folderId || msg.folderId === "trash" || msg.folderId === "archive") msg.folderId = "inbox";
          msg.flags = { ...(msg.flags || {}), trashed: false, archived: false };
          msg.is_trashed = 0;
        }
      }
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
   * Runs one provider change per message (a few at a time) and sorts the outcome honestly (usage.md M4, M7):
   * moved = the provider accepted it (or the message exists only on this device), localOnly = its provider
   * cannot make this change on the server, failed = refused or missing, with the subject so a person can tell which.
   * apply(msg, upstream) returns a promise for a provider call, or null when the provider has no such call.
   */
  async _applyEach(ids, apply, { concurrency = 5 } = {}) {
    const moved = [], failed = [], localOnly = [];
    const queue = [...ids];
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        const msg = await this.getMessage(id);
        if (!msg) { failed.push({ id, subject: null, error: "Message not found" }); continue; }
        try {
          const upstream = await this._upstreamFor(msg);
          if (!upstream) { moved.push(id); continue; }
          const pending = apply(msg, upstream);
          if (!pending) { localOnly.push(id); continue; }
          await pending;
          moved.push(id);
        } catch (err) {
          this.log?.warn?.("Mail provider refused a change", { messageId: id, error: err?.message });
          failed.push({ id, threadId: msg.threadId || null, subject: msg.subject || "", error: err?.message || String(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
    const order = new Map(ids.map((id, i) => [id, i]));
    const byOrder = (a, b) => order.get(a.id ?? a) - order.get(b.id ?? b);
    return { moved: moved.sort(byOrder), failed: failed.sort(byOrder), localOnly: localOnly.sort(byOrder) };
  }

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

  async sendMail(input) {
    await assertMachineFeature("mailSend");
    const draft = { ...input, attachments: await readPathAttachments(input?.attachments) };
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    let targetAccountId = draft.accountId;
    let account = this.userAccountService?.getAccount?.(targetAccountId);
    // No other address is ever taken in place of a chosen one (usage.md M8).
    if (!account && targetAccountId && targetAccountId !== "default") throw await this._accountGone(draft);
    if (!account) {
      // No account was named: the first enabled mail account.
      const allAccs = (this.userAccountService ? this.userAccountService.listAccounts() : []).filter(a => {
        const provider = accountProviderRegistry.getProvider(a.providerId);
        const supported = provider?.supportedServices || provider?.constructor?.supportedServices || [];
        return supported.includes("mail") && a.services?.mail?.enabled !== false;
      });
      if (allAccs.length > 0) {
        account = allAccs[0];
        targetAccountId = account.id;
      }
    }
    if (!account) throw new Error(`No active email account found to send message`);

    const provider = accountProviderRegistry.getProvider(account.providerId);
    if (!provider) throw new Error(`Provider not found: ${account.providerId}`);

    const creds = await this.userAccountService.getCredentials(targetAccountId);

    // Resolve threadId across RFC 5322 In-Reply-To / References / Subject
    const resolvedThreadId = draft.threadId || await this.storage.resolveThreadId(draft);

    // Save as sent message in local store immediately
    const sentMsg = await this.storage.upsertMessage({
      accountId: targetAccountId,
      folderId: "sent",
      threadId: resolvedThreadId,
      inReplyTo: draft.inReplyTo || null,
      references: draft.references || null,
      to: draft.to,
      cc: draft.cc || [],
      bcc: draft.bcc || [],
      from: { name: account.label, address: account.user || account.label },
      subject: draft.subject,
      bodyText: draft.bodyText || "",
      bodyHtml: draft.bodyHtml || draft.bodyText || "",
      snippet: (draft.bodyText || draft.bodyHtml || "").slice(0, 120),
      // The sent copy lists what went with it (names and sizes, not the bytes).
      attachments: (draft.attachments || []).map((att) => ({ filename: att.filename || "attachment", contentType: att.contentType || "application/octet-stream", sizeBytes: att.size ?? (att.dataBase64 ? Math.floor(att.dataBase64.length * 3 / 4) : 0) })),
      date: new Date().toISOString(),
      flags: { unread: false, starred: false, draft: false, trashed: false, archived: false }
    });

    // Auto-harvest outgoing recipients into contacts index
    for (const rec of (draft.to || [])) {
      const email = typeof rec === "string" ? rec : (rec.address || rec.email);
      const name = typeof rec === "string" ? "" : rec.name;
      if (email) this._autoHarvestContact(name, email);
    }

    // A mail that did not reach the provider waits in the outbox; it is never reported as sent.
    const queue = async (message) => {
      this.log?.warn?.(`Send failed, queuing in outbox: ${message}`);
      await this.storage.sqliteDb.prepare(`
        INSERT INTO mail_outbox (id, account_id, draft_json, status, last_error, created_at, updated_at)
        VALUES (?, ?, ?, 'pending', ?, datetime('now'), datetime('now'))
        ON CONFLICT(id) DO UPDATE SET status='pending', last_error=excluded.last_error, updated_at=datetime('now')
      `).run([sentMsg.id, targetAccountId, JSON.stringify({ ...draft, accountId: targetAccountId }), message]);
      return { success: false, queued: true, messageId: sentMsg.id, threadId: resolvedThreadId, error: message };
    };
    if (!provider.sendMessage) return queue(`${account.providerId} accounts cannot send mail`);
    if (!creds) return queue("No credentials for this account");

    let sent;
    try {
      sent = await provider.sendMessage(creds, {
        ...draft,
        from: account.user || account.label
      }, async (renewed) => {
        await this.userAccountService.storeCredentials(targetAccountId, renewed);
      });
    } catch (err) {
      return queue(err.message);
    }

    // Ensure outbox is purged if this item was in queue
    await this.storage.sqliteDb.prepare("DELETE FROM mail_outbox WHERE id = ?").run([sentMsg.id]);
    // Keep the sent copy under the provider's own ids, so the next sync finds it known
    // instead of adding a second copy in a separate conversation. The mail is already sent: a
    // failure here only leaves the local copy under its local id.
    let stored = sentMsg;
    try {
      const ids = typeof provider.localIdsForSent === "function" ? provider.localIdsForSent(sent) : null;
      if (ids?.id && ids.id !== sentMsg.id) {
        stored = await this.storage.upsertMessage({ ...sentMsg, id: ids.id, providerMessageId: ids.providerMessageId, threadId: ids.threadId || sentMsg.threadId, accountId: targetAccountId, createdAt: undefined });
        await this.storage.batchDeleteMessages([sentMsg.id], true);
      }
    } catch (err) {
      this.log?.warn?.("Sent copy kept under its local id", { error: err?.message });
    }
    this.appServer?.io?.emit("mail-changed", { action: "send", messageId: stored.id });
    return { success: true, messageId: stored.id, threadId: stored.threadId };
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
    const to = message.replyTo?.address ? [message.replyTo] : message.from?.address ? [message.from] : [];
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
      if (error?.code === "ACCOUNT_REMOVED") await this._tellAccountGone(subject, error.details.account);
      throw error;
    });
    return result?.queued ? { ...result, success: true } : result;
  }

  /** What to answer when the chosen account is not connected any more. The mail is kept in Drafts; the person chooses another account. */
  async _accountGone(draft) {
    const account = this.storage.accounts.get(draft.accountId)?.email || draft.accountId;
    const kept = await this.saveDraft(draft);
    const files = draft.attachments?.length ? " Its files must be attached again." : "";
    return Object.assign(new Error(`The account ${account} is no longer connected, so the mail was not sent. It is in Drafts.${files} Choose the account to send it from.`), { code: "ACCOUNT_REMOVED", details: { account, accountId: draft.accountId, draftId: kept?.id || null } });
  }

  /** A quick answer has no window of its own: its notice says what is missing. */
  async _tellAccountGone(subject, account) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const t = await serverText(this.appServer);
      await notifications.addNotification({
        title: t("Mail not sent: {subject}", { subject: subject || t("(No Subject)") }), text: t("{account} is no longer connected. The mail is in Drafts. Choose the account to send it from.", { account }),
        appName: "Mail", icon: "appmage-mail", appId: "org.appmage.Mail", category: "mail"
      });
    } catch (error) { this.log?.warn?.("The notice about an unsent mail was not shown", { error: error?.message }); }
  }

  /** Cancels a queued email that has not gone yet: it is removed from the outbox and will not be retried. */
  async discardOutboxMessage(id) {
    const row = await this.storage.sqliteDb.prepare("SELECT id FROM mail_outbox WHERE id = ?").get([String(id)]);
    if (!row) return { success: false, code: "NOT_FOUND", error: `No queued email ${id} in the outbox.` };
    await this.storage.sqliteDb.prepare("DELETE FROM mail_outbox WHERE id = ?").run([String(id)]);
    return { success: true, discarded: String(id) };
  }

  async getOutboxMessages() {
    const rows = await this.storage.sqliteDb.prepare("SELECT * FROM mail_outbox ORDER BY created_at DESC").all() || [];
    return rows.map(r => ({
      id: r.id,
      accountId: r.account_id,
      draft: JSON.parse(r.draft_json || "{}"),
      status: r.status,
      retryCount: r.retry_count || 0,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  async retryOutbox() {
    await this.flushOutbox();
    return this.getOutboxMessages();
  }

  async saveDraft(draft) {
    if (!draft) return null;
    const bodyText = draft.bodyText || "";
    const bodyHtml = draft.bodyHtml || "";
    const subject = draft.subject || "";
    const to = draft.to || [];

    // Guard: Don't persist empty phantom draft messages
    if (!subject.trim() && !bodyText.trim() && !bodyHtml.trim() && to.length === 0) {
      return null;
    }

    const account = this.userAccountService?.getAccount?.(draft.accountId);
    const fromAddress = account?.user || account?.email || "";
    const fromName = account?.label || fromAddress.split("@")[0] || "";

    const draftMsg = await this.storage.upsertMessage({
      id: draft.draftId,
      accountId: draft.accountId,
      folderId: "drafts",
      from: { name: fromName, address: fromAddress },
      to,
      cc: draft.cc || [],
      bcc: draft.bcc || [],
      subject: subject || "(Draft)",
      bodyText,
      bodyHtml: bodyHtml || bodyText,
      snippet: (bodyText || bodyHtml).slice(0, 120),
      date: new Date().toISOString(),
      flags: { unread: false, starred: false, draft: true, trashed: false }
    });
    return draftMsg;
  }

  /** Trash (or permanently remove here) a whole conversation, on the provider first (usage.md M1, M2, M7). */
  async deleteThread(threadId, permanent = false) {
    const thread = await this.storage.getThread(threadId);
    const ids = thread.map((m) => m.id);
    if (ids.length === 0) return { count: 0, moved: [], failed: [], localOnly: [] };
    const res = await this.batchDeleteMessages(ids, permanent);
    if (this.appServer?.broadcast) {
      this.appServer.broadcast("mail-changed", { threadId, action: "delete_thread" });
    }
    return { ...res, threadId, ...(permanent ? { permanent: true } : { trashed: true }) };
  }

  /** One message's flags: the provider first, so a refused change is an error and not a local-only success (usage.md M2). */
  async setFlags(messageId, flags) {
    const res = await this.batchSetFlags([messageId], flags);
    if (res.failed.length) {
      const f = res.failed[0];
      throw Object.assign(new Error(f.error === "Message not found" ? `Message not found: ${messageId}` : f.error), { code: "MAIL_PROVIDER_REFUSED" });
    }
    const updated = await this.getMessage(messageId);
    return res.localOnly.length ? { ...updated, localOnly: true } : updated;
  }

  async batchSetFlags(messageIds, flags, { includeThread = false } = {}) {
    const ids = includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    // archived/trashed are folder changes: only a provider that can move mail makes them on the server.
    const movesFolder = flags && ("archived" in flags || "trashed" in flags);
    const res = await this._applyEach(ids, (msg, upstream) => upstream.setFlags && (!movesFolder || upstream.moveMessage)
      ? upstream.call((p, creds, refresh) => p.setFlags(creds, msg.providerMessageId, flags, refresh)) : null);
    const done = [...res.moved, ...res.localOnly];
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
    return permanent ? { id: messageId, deleted: true, permanent: true, localOnly: res.localOnly.length > 0 } : { ...(await this.getMessage(messageId)), localOnly: res.localOnly.length > 0 };
  }

  /** Trash on the provider, then here; permanent also removes the local copy (the provider keeps it in its trash). */
  async batchDeleteMessages(messageIds, permanent = false, { includeThread = false } = {}) {
    const ids = includeThread ? await this.storage.expandToThreads(messageIds) : [...new Set(messageIds || [])];
    const res = await this._applyEach(ids, (msg, upstream) => upstream.moveMessage
      ? upstream.call((p, creds, refresh) => p.moveMessage(creds, msg.providerMessageId, "trash", refresh)) : null);
    const done = [...res.moved, ...res.localOnly];
    if (done.length) {
      if (permanent) await this.storage.batchDeleteMessages(done, true);
      else await this.storage.moveMessages(done, "trash");
    }
    this.appServer?.io?.emit("mail-changed", { action: "delete", messageIds: done });
    return { success: res.failed.length === 0, count: done.length, deleted: done, ...res };
  }

  async flushOutbox(accountId = null) {
    let sql = "SELECT * FROM mail_outbox WHERE status = 'pending'";
    const params = [];
    if (accountId) {
      sql += " AND account_id = ?";
      params.push(accountId);
    }
    const pending = await this.storage.sqliteDb.prepare(sql).all(params) || [];

    for (const item of pending) {
      try {
        const draft = JSON.parse(item.draft_json);
        const account = this.userAccountService?.getAccount?.(item.account_id);
        const provider = account ? accountProviderRegistry.getProvider(account.providerId) : null;
        const creds = await this.userAccountService?.getCredentials?.(item.account_id);

        if (provider?.sendMessage && creds) {
          await provider.sendMessage(creds, draft, (renewed) => {
            this.userAccountService.storeCredentials(item.account_id, renewed);
          });
          await this.storage.sqliteDb.prepare("DELETE FROM mail_outbox WHERE id = ?").run([item.id]);
        }
      } catch (err) {
        await this.storage.sqliteDb.prepare("UPDATE mail_outbox SET retry_count = retry_count + 1, last_error = ? WHERE id = ?").run([err.message, item.id]);
      }
    }
  }
}
