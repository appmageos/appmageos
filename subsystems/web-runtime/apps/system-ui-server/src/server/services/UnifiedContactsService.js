import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ContactsStorage } from "../contacts/ContactsStorage.js";
import { ContactsAggregationEngine } from "../contacts/ContactsAggregationEngine.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { ChangesBegun } from "../accounts/accountRemoval.js";
import crypto from "crypto";
import { lstat } from "node:fs/promises";
import { CHANGE_REASONS, ContactOutbox } from "../contacts/ContactOutbox.js";
import { ContactLossGuard } from "../contacts/ContactLossGuard.js";
import { ContactPhotos } from "../contacts/ContactPhotos.js";
import { findDuplicates } from "../contacts/contactDuplicates.js";
import { newContacts, readVcardFile, writeVcards } from "../contacts/vcardFile.js";
import { replaceFileContent } from "../helpers/replace-file-content.js";
import { OnlineGate } from "../helpers/online-gate.js";
import { serverText } from "../desktop/serverText.js";
import { comparePhoneIdentities, normalizePhoneIdentity, regionFromLocale } from "../contacts/PhoneIdentity.js";

export const NEW_ACCOUNT_SYNC_DELAY_MS = 5_000;

// heard names (s07 on default, 2026-12-11): also used by the Assistant's contact resolver
export { soundKey, soundsLikeName } from "../contacts/NameSound.js";
import { soundKey, soundsLikeName } from "../contacts/NameSound.js";
import { keypadDigits, numberHas, typedDigits } from "../contacts/keypadSearch.js";

/** YYYY-MM-DD, or --MM-DD without a year; "" takes it out. */
function checkBirthday(text) {
  if (!text) return;
  const [, year, month, day] = /^(\d{4}|-)-(\d{2})-(\d{2})$/u.exec(text) || [];
  const date = new Date(Date.UTC(year === "-" ? 2000 : Number(year), Number(month) - 1, Number(day)));
  if (!day || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) throw Object.assign(new Error("There is no such day"), { code: "INVALID_COMMAND_INPUT" });
}

export default class UnifiedContactsService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this.storage = new ContactsStorage();
    this.userAccountService = null;
    this.changesBegun = new ChangesBegun();
    this._syncTimer = null;
    this._initialSyncTimeout = null;
    this._activeSyncs = new Set();
  }

  get photos() { return new ContactPhotos(this.storage.photosDir); }

  /** The outbox belongs to the storage it writes to (tests replace the storage). */
  get outbox() {
    if (this._outbox?.storage !== this.storage) {
      this._outbox = new ContactOutbox({
        storage: this.storage, guard: this.guard, sender: (accountId) => this._senderFor(accountId),
        accountOf: (raw) => this.storage.sources.get(raw.sourceId)?.accountId || raw.sourceId.replace(/^source_/u, ""),
        replaceData: (raw, contact) => this.#replaceData(raw, contact),
        takesChanges: (raw) => Boolean(this.#writer(raw.sourceId)),
        offline: () => this.online?.offline === true,
        changed: () => this.appServer?.io?.emit?.("contacts-changed", { action: "account-changes" }),
        needsPerson: (change) => { void this._notifyChange(change); }
      }, this.appServer);
    }
    return this._outbox;
  }

  get guard() {
    if (this._guard?.storage !== this.storage) this._guard = new ContactLossGuard({ storage: this.storage, ask: (sourceId, kind) => { void this._notifyQuestion(sourceId, kind); } }, this.appServer);
    return this._guard;
  }

  /** The provider of a source when contacts can be changed in it, else null. */
  #writer(sourceId) {
    const account = sourceId && sourceId !== "source_local" ? this.userAccountService?.getAccount?.(this.storage.sources.get(sourceId)?.accountId || sourceId.replace(/^source_/u, "")) : null;
    if (!account || account.services?.contacts?.enabled === false || this.storage.sources.get(sourceId)?.syncEnabled === false) return null;
    const provider = accountProviderRegistry.getProvider(account.providerId);
    return typeof provider?.updateContact === "function" ? provider : null;
  }

  /** The account has this record and lets it be changed. */
  #canWrite(raw) { return this.#writer(raw.sourceId)?.canWriteContact?.(raw.providerContactId) === true; }

  async #writableAccounts() {
    this.userAccountService ||= await this.appServer?.getService?.("UserAccountService");
    const accounts = await Promise.resolve(this.userAccountService?.listAccounts?.() || []);
    return accounts.filter((account) => this.#writer(`source_${account.id}`));
  }

  /** Where a new contact goes unless the person says otherwise: the one account that takes contacts, else this computer. */
  async #defaultSourceId() {
    const accounts = await this.#writableAccounts();
    return accounts.length === 1 ? `source_${accounts[0].id}` : "source_local";
  }

  async _senderFor(accountId) {
    this.userAccountService ||= await this.appServer?.getService?.("UserAccountService");
    const signIn = () => Object.assign(new Error("The account has no sign-in"), { code: "SIGN_IN" });
    const account = this.userAccountService?.getAccount?.(accountId);
    const provider = account && accountProviderRegistry.getProvider(account.providerId);
    const creds = provider && await this.userAccountService.getCredentials(accountId);
    if (!creds) throw signIn();
    const sender = { provider, account, creds, renew: (renewed) => this.userAccountService.storeCredentials(accountId, renewed) };
    await this.guard.checkOwner(`source_${accountId}`, sender);
    return sender;
  }

  #sendSoon(accountId = null) {
    void this.outbox.flush({ accountId }).catch((error) => this.log?.warn?.("Contact changes were not sent", { error: error?.message }));
  }

  #accountName(rawId) { return this.#sourceName(this.storage.rawContacts.get(rawId)?.sourceId); }

  #sourceName(sourceId) { return this.storage.sources.get(sourceId)?.displayName || "Google"; }

  /** A question about a whole account is told once; it stays in Contacts until it is answered. */
  async _notifyQuestion(sourceId, kind) {
    try {
      await new Promise((resolve) => setImmediate(resolve));   // the count is complete then
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      const question = this.guard.questions(sourceId).find((item) => item.kind === kind);
      if (!notifications?.addNotification || !question) return;
      const t = await serverText(this.appServer);
      await notifications.addNotification({ title: t("Contacts"), text: t(question.text, { account: this.#sourceName(sourceId), count: question.count }),
        appName: "Contacts", icon: "appmage-contacts", appId: "org.appmage.Contacts", category: "contacts" });
    } catch (error) { this.log?.warn?.("The question about a contact account was not shown", { error: error?.message }); }
  }

  /** A person's answer about many contacts at once (ContactLossGuard). */
  async decideSource(sourceId, choice) {
    const open = this.storage.sources.has(sourceId) ? this.guard.questions(sourceId) : [];
    if (!open.some((question) => question.choices.includes(choice))) throw Object.assign(new Error(`There is nothing to answer with "${choice}" for this account`), { code: "INVALID_COMMAND_INPUT" });
    const accountId = this.storage.sources.get(sourceId).accountId || sourceId.replace(/^source_/u, "");
    const count = await this.outbox.lane(accountId, async () => {
      const decided = this.guard.decide(sourceId, choice, this.outbox);
      ContactsAggregationEngine.reaggregate(this.storage);
      await this.storage.flushNow();
      return decided;
    });
    if (choice === "delete-there") this.#sendSoon(accountId);
    this.appServer?.io?.emit?.("contacts-changed", { action: "account-changes", sourceId });
    return { success: true, sourceId, choice, count };
  }

  /** A refusal or a question that came up while nobody was looking is told once, in the notifications. */
  async _notifyChange(change) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const t = await serverText(this.appServer);
      const [contactId] = [...this.storage.members].find(([, members]) => members.has(change.rawId)) || [];
      const contact = this.storage.contacts.get(contactId);
      await notifications.addNotification({
        title: contact?.displayName || t("Contacts"), text: t(CHANGE_REASONS[change.code], { account: this.#accountName(change.rawId) }),
        appName: "Contacts", icon: "appmage-contacts", appId: "org.appmage.Contacts", category: "contacts"
      });
    } catch (error) { this.log?.warn?.("The notice about a contact was not shown", { error: error?.message }); }
  }

  /** What still has to happen in the account for this contact, or null. */
  #changeOf(contactId) {
    const change = this.outbox.forContact(contactId);
    if (!change) return null;
    return { op: change.op, status: change.status, code: change.code, text: change.op === "delete" && change.code === "WAITING" ? CHANGE_REASONS.DELETING : CHANGE_REASONS[change.code],
      account: this.#accountName(change.rawId), choices: this.outbox.choices(change) };
  }

  /** A person's answer to a change that was refused, or to a contact that was deleted in the account and changed here. */
  async decideChange(id, choice) {
    const contactId = this.getContactId(id);
    const change = this.outbox.forContact(contactId);
    if (!change) return { success: true, contactId, done: true };
    if (!this.outbox.choices(change).includes(choice)) throw Object.assign(new Error(`This contact has no choice "${choice}" now`), { code: "INVALID_COMMAND_INPUT" });
    const accountId = this.outbox.accountOf(this.storage.rawContacts.get(change.rawId));
    if (choice === "delete") {
      if (change.code !== "CHANGED_THERE") this.outbox.forget(change.rawId);   // that one is still in the account
      await this.#deleteContacts([contactId]);
    } else {
      this.outbox.decide(change, choice);
      await this.storage.flushNow();
      this.#sendSoon(accountId);
    }
    this.appServer?.io?.emit?.("contacts-changed", { action: "account-changes", contactId });
    return { success: true, contactId, choice };
  }

  // Light: open the DB + resolve deps + wire listeners so contacts RPCs
  // work the moment the socket is up. The heavy background sync is deferred
  // to onServerStart().
  async initialize() {
    await this.storage.init();
    this.userAccountService = await this.appServer?.getService?.("UserAccountService");

    // Build the in-memory aggregate (contact -> phones/emails/orgs) from the
    // persisted raw+data rows now, so the Contacts app's first listContacts()
    // returns complete contacts immediately. Without this the aggregate stays
    // bare until the first provider sync runs reaggregate(), and that sync +
    // reaggregate + flush is what froze the app on first open.
    try {
      ContactsAggregationEngine.keepShown(this.storage);
      ContactsAggregationEngine.reaggregate(this.storage);
    } catch (e) { this.log?.warn?.("initial reaggregate failed", { error: e?.message }); }

    // Ensure no redundant "Favorites" custom list exists (favorites is a primary filter, not a custom list)
    for (const [id, list] of this.storage.lists.entries()) {
      if (list.name?.toLowerCase?.() === "favorites" || id === "list_favorites") {
        this.storage.lists.delete(id);
        this.storage.listMembers.delete(id);
      }
    }
    this.#wireAccountListeners();
  }

  async destroy() {
    await this.onServerStop();
  }

  async onServerStart() {
    if (this._syncLoopStarted) return;
    this._syncLoopStarted = true;
    if (!this.storage.sources) await this.storage.init();
    if (!this.userAccountService) this.userAccountService = await this.appServer?.getService?.("UserAccountService");

    this.online = new OnlineGate(this.appServer, { onOnline: () => this.outbox.flush({ now: true }), log: this.log }).start();
    this.#sendSoon();

    // Without any contact the list may be new or put back empty: then no picture counts as unused.
    if (this.storage.contacts.size) void this.photos.sweep([...this.storage.contactData.values()].filter(item => item.kind === "photo").map(item => item.valueText))
      .catch(error => this.log?.warn?.("Unused contact pictures were not removed", { error: error?.message }));

    // Start background sync loop with a 2-minute initial delay so desktop boot and login is immediate
    this._startSyncLoop();
  }

  #wireAccountListeners() {

    // Trigger contacts sync whenever an online account is added, reconnected, removed, or network restores
    if (typeof this.appServer?.io?.on === "function") {
      this.appServer.io.on("online-accounts-changed", ({ accountId, action, account } = {}) => {
        if (action === "added" && account?.id) {
          // A newly added account had to wait for the 30-minute loop (2026-12-04: a Google
          // account's contacts never appeared). Short delay: OAuth completion finishes first.
          this.log?.info?.(`Contacts sync scheduled for new account ${account.id}`);
          const t = setTimeout(() => this.syncSource(account.id).catch(() => {}), NEW_ACCOUNT_SYNC_DELAY_MS);
          t?.unref?.();
        } else if (action === "connected" && accountId) {
          void this.outbox.flush({ accountId, now: true }).catch(() => {});
          const sourceId = `source_${accountId}`;
          const source = this.storage.sources.get(sourceId);
          const lastSync = source?.lastSyncAt ? new Date(source.lastSyncAt).getTime() : 0;
          if (Date.now() - lastSync > 30 * 60 * 1000) {
            this.log?.info?.(`Deferred sync scheduled for reconnected account ${accountId}`);
            // 90s, not 5s: a full provider snapshot ingest is heavy and the
            // account "connected" event fires during boot -- keep it well
            // clear of the desktop/panel hydration window.
            const t = setTimeout(() => this.syncSource(accountId).catch(() => {}), 90_000);
            t?.unref?.();
          }
        } else if (action === "removed" && accountId) {
          this.log?.info?.(`Purging source for removed account ${accountId}`);
          this.removeSource(`source_${accountId}`).catch(() => {});
        } else if (action === "network_online") {
          this.log?.info?.("Network restored: initiating deferred background sync");
          const t = setTimeout(() => this.syncAllSources().catch(() => {}), 10000);
          t?.unref?.();
        }
      });
    }
  }

  async onServerStop() {
    if (this._initialSyncTimeout) {
      clearTimeout(this._initialSyncTimeout);
      this._initialSyncTimeout = null;
    }
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    this.online?.stop();
    this.outbox.stop();
    // flushNow() is genuinely async now (worker-thread SQLite) -- must be
    // awaited here so shutdown durability is real, not fire-and-forget.
    if (this.storage.flushNow) await this.storage.flushNow();
    else this.storage.save();
    await this.storage.sqliteDb?.close?.();
  }

  _startSyncLoop() {
    this._initialSyncTimeout = setTimeout(() => {
      this.syncAllSources().catch(() => {});
    }, 120_000);
    this._initialSyncTimeout?.unref?.();

    this._syncTimer = setInterval(() => {
      this.syncAllSources().catch(() => {});
    }, 30 * 60 * 1000);
    this._syncTimer?.unref?.();
  }

  /** `asked`: a person or the Assistant wants it now (syncSource). */
  async syncAllSources({ asked = false } = {}) {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    if (!this.userAccountService) return { success: false, results: [], reason: "accounts-unavailable" };

    const accounts = await this.userAccountService.listAccounts();
    const results = [];
    for (const acc of accounts) {
      const sourceId = `source_${acc.id}`;
      const src = this.storage.sources.get(sourceId);
      const isSrcEnabled = src ? src.syncEnabled !== false : true;
      if (acc.services?.contacts?.enabled !== false && isSrcEnabled && acc.health === "connected") {
        try {
          const result = await this.syncSource(acc.id, { asked });
          // A provider that fails inside syncSource returns {success:false, error|message}: keep a bounded reason per source.
          const reason = result?.success === true ? "" : String(result?.error || result?.message || "").slice(0, 200);
          results.push({ sourceId, success: result?.success === true,
            coalesced: result?.coalesced === true, throttled: result?.throttled === true, ...(reason ? { error: reason } : {}) });
        } catch (err) {
          this.log.warn(`Error syncing contacts for account ${acc.id}: ${err.message}`);
          results.push({ sourceId, success: false, error: String(err.message || "Synchronization failed").slice(0, 200) });
        }
      }
    }
    return { success: results.every(result => result.success), results };
  }

  async resyncCachedSourcesFromStart(accountId = null) {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    const accounts = await Promise.resolve(this.userAccountService?.listAccounts?.() || []);
    const selected = accounts.filter(acc => !accountId || acc.id === accountId);
    // Read whole and compared, never emptied first: the account may not answer, or not with everything.
    const results = [];
    for (const acc of selected) {
      if (acc.services?.contacts?.enabled !== false && acc.health === "connected") {
        const result = await this.syncSource(acc.id, { force: true, rebuild: true });
        results.push({ sourceId: `source_${acc.id}`, success: result?.success === true, ...(result?.success ? {} : { error: String(result?.error || result?.message || "").slice(0, 200) }) });
      }
    }
    this.appServer?.io?.emit?.("contacts-changed", { action: "full-local-resync", accountId });
    return { success: results.every(result => result.success), accountIds: selected.map(acc => acc.id), results };
  }

  async setSourceSyncEnabled(sourceIdOrAccountId, enabled, purgeContacts = false) {
    const sourceId = sourceIdOrAccountId.startsWith("source_") ? sourceIdOrAccountId : `source_${sourceIdOrAccountId}`;
    const source = this.storage.sources.get(sourceId);
    if (source) {
      source.syncEnabled = Boolean(enabled);
      this.storage.save();
    }

    const accountId = sourceId.startsWith("source_") ? sourceId.slice(7) : sourceId;
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    if (this.userAccountService) {
      if (this.userAccountService.getAccount(accountId)) {
        await this.userAccountService.updateAccount({ accountId, services: { contacts: { enabled: Boolean(enabled) } } })
          .catch((error) => this.log.warn("The choice to sync an account's contacts could not be saved", { accountId, error: error?.message }));
      }
    }

    if (!enabled && purgeContacts) {
      await this.removeSource(sourceId);
    } else if (enabled) {
      await this.syncSource(sourceId, { asked: true });
    }

    this.appServer?.io?.emit?.("contacts-changed", { action: "source-sync-toggle", sourceId, enabled: Boolean(enabled) });
    return { success: true, sourceId, enabled: Boolean(enabled) };
  }

  /**
   * `asked`: a person or the Assistant wants it now. Then it isn't left out because one ran a moment ago, and what waits to be
   * sent is tried at once. WhatsApp stays as it is: its contacts arrive by themselves, and asking its connection often helps nobody.
   */
  async syncSource(sourceIdOrAccountId, { force = false, rebuild = false, asked = false } = {}) {
    if (!this.userAccountService) {
      this.userAccountService = await this.appServer?.getService?.("UserAccountService");
    }
    const accountId = sourceIdOrAccountId.startsWith("source_") ? sourceIdOrAccountId.slice(7) : sourceIdOrAccountId;
    const sourceId = `source_${accountId}`;

    if (this._activeSyncs.has(accountId)) {
      this.log?.info?.(`Sync already in progress for account ${accountId}, coalescing.`);
      return { success: true, coalesced: true };
    }
    // Throttle: a full provider snapshot ingest is expensive (esp. WhatsApp's
    // ~1700 contacts). Event-driven triggers (bridge reconnect, history-sync
    // complete, boot reconcile) can fire it repeatedly and wedge the event
    // loop. Skip if we synced this account successfully in the last 5 min.
    this._lastSyncOk = this._lastSyncOk || new Map();
    const lastOk = this._lastSyncOk.get(accountId) || 0;
    const atOnce = force || (asked && this.userAccountService?.getAccount(accountId)?.providerId !== "whatsapp");
    if (!atOnce && Date.now() - lastOk < 5 * 60 * 1000) {
      return { success: true, throttled: true };
    }
    this._activeSyncs.add(accountId);

    try {
      const source = this.storage.sources.get(sourceId);
      if (source && source.syncEnabled === false) {
        this.log?.info?.(`Skipping sync for ${sourceId}: contact sync disabled for this source.`);
        return { success: false, message: "Contact sync is disabled for this source" };
      }

      const account = this.userAccountService?.getAccount(accountId);
      if (!account) {
        this.log?.warn?.(`Cannot sync account ${accountId}: account record not found.`);
        return { success: false, message: "Account not found" };
      }

      if (account.services?.contacts?.enabled === false) {
        this.log?.info?.(`Contact sync disabled in account services for ${accountId}`);
        return { success: false, message: "Contact sync disabled for this account" };
      }

      const provider = accountProviderRegistry.getProvider(account.providerId);
      if (!provider || typeof provider.fetchContacts !== "function") {
        this.log?.info?.(`Provider ${account.providerId} does not support Contacts fetch.`);
        return { success: false, message: "Provider does not support Contacts fetch" };
      }

      const creds = await this.userAccountService.getCredentials(accountId);
      if (!creds) {
        this.log?.warn?.(`No credentials found in Keyring for account ${accountId}`);
        return { success: false, message: "No credentials found" };
      }

      try {
       return await this.outbox.lane(accountId, async () => {
        const renew = async (renewed) => { await this.userAccountService.storeCredentials(accountId, renewed); };
        await this.guard.checkOwner(sourceId, { provider, account, creds, renew });
        // What was changed here goes first, so that the answer already has it.
        await this.outbox.sendDue(accountId, atOnce);
        const cursor = rebuild ? null : this.storage.sources.get(sourceId)?.stableSyncCursor || null;
        this.log?.info?.(`Fetching contacts for account ${accountId} (provider=${account.providerId}, label="${account.label}")...`);
        const result = await provider.fetchContacts(creds, cursor, renew, this.appServer, account);
        
        if (source && this.storage.sources.get(sourceId) !== source) return { success: false, error: "The account was removed" };
        const count = (result.contacts || []).length;
        this.log?.info?.(`Fetched ${count} contact(s) from provider ${account.providerId} for account ${accountId}`);
        
        // Asked to rebuild, a source that only ever adds is compared too.
        const whole = rebuild && !result.completeFor && count > 0;
        const { sure } = await this.ingestProviderSnapshot(accountId, sourceId, result.contacts || [], whole ? { completeFor: [""], confirmGone: async (ids) => ids }
          : { ...result, confirmGone: provider.contactsGone ? (ids) => provider.contactsGone(creds, ids, renew, account) : null });
        
        const now = this.storage.sources.get(sourceId);
        if (now) {
          // Where the provider says which contacts it lists completely, its cursor is only what it gave this time.
          // What could not be checked is compared again next time, with the whole list.
          now.stableSyncCursor = sure ? result.nextSyncCursor || (result.completeFor ? null : cursor) : null;
          now.syncStatus = "healthy";
          now.lastSyncAt = new Date().toISOString();
          now.lastSuccessAt = new Date().toISOString();
          now.lastError = null;
          this.storage.save();
        }
        this._lastSyncOk.set(accountId, Date.now());
        return { success: true, count };
       });
      } catch (err) {
        this.log?.error?.(`Error syncing source ${sourceId}: ${err.message}`);
        if (source) {
          source.syncStatus = "error";
          source.lastError = err.message;
          this.storage.save();
        }
        return { success: false, error: err.message };
      }
    } finally {
      this._activeSyncs.delete(accountId);
    }
  }

  getContactId(idOrRedirect) {
    let curr = idOrRedirect;
    const visited = new Set();
    while (this.storage.redirects.has(curr)) {
      if (visited.has(curr)) throw new Error("Contact redirect cycle");
      visited.add(curr);
      curr = this.storage.redirects.get(curr);
    }
    return curr;
  }

  async listContacts(options = {}) {
    const { listId, sourceId, starred, hasPhone, hasEmail, search, keypad = false, limit = 500, offset = 0, sort = "name", countOnly = false } = options;
    let list = Array.from(this.storage.contacts.values());

    if (starred === true || starred === "true" || starred === 1 || starred === "1") {
      list = list.filter(c => Number(c.starred) === 1 || c.starred === true);
    }

    if (hasPhone === true || hasPhone === "true" || hasPhone === 1 || hasPhone === "1") {
      list = list.filter(c => (c.phones || []).length > 0);
    }

    if (hasEmail === true || hasEmail === "true" || hasEmail === 1 || hasEmail === "1") {
      list = list.filter(c => (c.emails || []).length > 0);
    }

    if (listId && listId !== "all") {
      const members = this.storage.listMembers.get(listId) || new Set();
      list = list.filter(c => members.has(c.id));
    }

    if (sourceId && sourceId !== "all") {
      list = list.filter(c => (c.sources || []).some(s => s.sourceId === sourceId || s.providerType === sourceId || s.id === sourceId));
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const digits = typedDigits(q);
      list = list.filter(c => {
        if (c.displayName.toLowerCase().includes(q)) return true;
        if (c.phones?.some(p => p.value.includes(q) || p.valueNormalized.includes(q) || (digits && numberHas(p, digits)))) return true;
        if (keypad) return Boolean(digits) && keypadDigits(c.displayName).includes(digits);
        if (c.emails?.some(e => e.value.toLowerCase().includes(q))) return true;
        if (c.organizations?.some(o => o.name.toLowerCase().includes(q))) return true;
        if (c.notes?.some(n => n.text.toLowerCase().includes(q))) return true;
        return false;
      });
    }

    // Filter out completely empty ghost contacts
    list = list.filter(c => c.isNamed || (c.phones || []).length > 0 || (c.emails || []).length > 0 || (c.organizations || []).length > 0);

    if (countOnly) {
      return { total: list.length, limit: 0, offset: 0, contacts: [] };
    }

    const getSortKey = (c) => c.sortKey || ContactsAggregationEngine.computeSortKey(c.displayName);
    // ONE reusable collator. `String.prototype.localeCompare(s, undefined,
    // {numeric:true,...})` builds a fresh Intl.Collator on every call -- with
    // ~1700 contacts that's ~19k collator allocations per sort and was an
    // ~8s synchronous freeze every time the Contacts app opened.
    const collator = (this._sortCollator ||= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }));

    if (sort === "name") {
      list.sort((a, b) => collator.compare(getSortKey(a), getSortKey(b)));
    } else if (sort === "recent") {
      list.sort((a, b) => (b.lastInteractionAt || "").localeCompare(a.lastInteractionAt || "") || collator.compare(getSortKey(a), getSortKey(b)));
    } else if (sort === "favorite") {
      list.sort((a, b) => (Number(b.starred) || 0) - (Number(a.starred) || 0) || collator.compare(getSortKey(a), getSortKey(b)));
    }

    const total = list.length;
    const items = list.slice(offset, offset + limit);

    return {
      total,
      limit,
      offset,
      contacts: items.map(c => this._enrichContactWithLists(c))
    };
  }

  async searchContacts(queryOrOpts, maybeOpts = {}) {
    let query = "";
    let limit = 20;
    if (typeof queryOrOpts === "string") {
      query = queryOrOpts;
      limit = maybeOpts?.limit ?? 20;
    } else if (queryOrOpts && typeof queryOrOpts === "object") {
      query = queryOrOpts.query || "";
      limit = queryOrOpts.limit ?? 20;
    }

    if (!query || !query.trim()) {
      return (await this.listContacts({ limit })).contacts;
    }

    const q = query.trim().toLowerCase();
    const all = Array.from(this.storage.contacts.values());
    const scored = [];

    // each result says how it matched (matchedBy: [{by, field, value}]), so a caller can tell a heard name from an exact
    // one: s07 on default (2026-12-11) found Meera Vantoor, Accountant, for "my accountant, Mira" and still asked "Is
    // she your accountant?". A query of several words ("Mira accountant") matches when every word matches the name (by
    // spelling or by sound), the job title or the organization.
    const words = q.split(/\s+/u).filter((w) => w.length >= 2);
    for (const c of all) {
      let score = 0;
      const nameLower = c.displayName.toLowerCase();
      const matchedBy = [];
      const by = (kind, field, value) => { if (!matchedBy.some((m) => m.by === kind && m.field === field && m.value === value)) matchedBy.push({ by: kind, field, value }); };

      if (nameLower === q) { score += 100; by("name", "displayName", c.displayName); }
      else if (nameLower.startsWith(q)) { score += 60; by("name", "displayName", c.displayName); }
      else if (nameLower.includes(` ${q}`)) { score += 30; by("name", "displayName", c.displayName); }
      // a name heard rather than typed ("Mira" for Meera, s07 on default 2026-12-11): one of its words sounds the same,
      // which ranks above the query sitting inside another word ("Amirah")
      else if (soundsLikeName(nameLower, q)) { score += 28; by("sound", "displayName", c.displayName); }
      else if (nameLower.includes(q)) { score += 10; by("name", "displayName", c.displayName); }

      for (const p of (c.phones || [])) {
        if (p.valueNormalized === q || p.value === q) { score += 90; by("phone", "phones", p.value); }
        else if (p.value.includes(q) || p.valueNormalized.includes(q)) { score += 40; by("phone", "phones", p.value); }
      }

      for (const e of (c.emails || [])) {
        if (e.valueNormalized === q) { score += 95; by("email", "emails", e.value); }
        else if (e.value.toLowerCase().includes(q)) { score += 35; by("email", "emails", e.value); }
      }

      for (const o of (c.organizations || [])) {
        if (String(o.name || "").toLowerCase().includes(q)) { score += 25; by("organization", "organizations.name", o.name); }
        // the role a person names them by ("my accountant"): the job title
        if (o.title && String(o.title).toLowerCase().includes(q)) { score += 25; by("title", "organizations.title", o.title); }
      }

      if (words.length > 1) {
        const nameWords = nameLower.split(/\s+/u).filter(Boolean);
        const word = (w) => {
          if (nameWords.some((n) => n.startsWith(w))) return ["name", "displayName", c.displayName];
          if (w.length >= 3 && nameWords.some((n) => soundKey(n) === soundKey(w))) return ["sound", "displayName", c.displayName];
          const title = (c.organizations || []).find((o) => o.title && String(o.title).toLowerCase().includes(w));
          if (title) return ["title", "organizations.title", title.title];
          const org = (c.organizations || []).find((o) => String(o.name || "").toLowerCase().includes(w));
          if (org) return ["organization", "organizations.name", org.name];
          return null;
        };
        const each = words.map(word);
        if (each.every(Boolean)) {
          score += 20 * words.length;
          for (const m of each) by(...m);
        }
      }

      if (score > 0 && c.starred) score += 10;

      if (score > 0) {
        scored.push({ contact: { ...this._enrichContactWithLists(c), matchedBy }, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.contact.sortName.localeCompare(b.contact.sortName));
    return scored.slice(0, limit).map(s => s.contact);
  }

  async resolvePhoneIdentity(rawNumber, { defaultRegion } = {}) {
    const region = String(defaultRegion || regionFromLocale(process.env.LANG)).toUpperCase();
    const identity = normalizePhoneIdentity(rawNumber, region);
    if (!identity.matchKeys.length) return { identity, contact: null, confidence: "none", ambiguous: false };
    const matches = [];
    for (const contact of this.storage.contacts.values()) {
      for (const phone of contact.phones || []) {
        const comparison = comparePhoneIdentities(identity, phone.valueNormalized || phone.value, region);
        if (comparison.matched) {
          matches.push({ contact: this._enrichContactWithLists(contact), phone, confidence: comparison.confidence });
          break;
        }
      }
    }
    if (matches.length !== 1) return { identity, contact: null, confidence: matches.length ? "ambiguous" : "none", ambiguous: matches.length > 1 };
    return { identity, ...matches[0], ambiguous: false };
  }

  async getContact(id) {
    const contactId = this.getContactId(id);
    const contact = this.storage.contacts.get(contactId);
    if (!contact) return null;
    return this._enrichContactWithLists(contact);
  }

  createContact(payload) { return this.changesBegun.run(() => this._createContact(payload)); }
  async _createContact(payload) {
    const { displayName, phones = [], emails = [], listIds = [] } = payload;
    checkBirthday(payload.birthday);
    const sourceId = await this.#sourceForNew(payload.sourceId);
    if (!displayName && phones.length === 0 && emails.length === 0) {
      throw new Error("Contact must have at least a name, phone number, or email address");
    }

    const photo = payload.photo ? { photoBlobId: await this.photos.keep(payload.photo) } : {};
    const rawContactId = this.#addRecord({ ...payload, ...photo }, sourceId);

    // Reaggregate
    ContactsAggregationEngine.reaggregate(this.storage);

    // Find resulting aggregate contact
    let resultingContact = null;
    for (const [cId, memberSet] of this.storage.members) {
      if (memberSet.has(rawContactId)) {
        resultingContact = this.storage.contacts.get(cId);
        break;
      }
    }

    if (resultingContact && Array.isArray(listIds)) {
      for (const lId of listIds) {
        if (this.storage.lists.has(lId)) {
          if (!this.storage.listMembers.has(lId)) this.storage.listMembers.set(lId, new Set());
          this.storage.listMembers.get(lId).add(resultingContact.id);
        }
      }
      this.storage.save();
    }

    if (sourceId !== "source_local") {
      await this.storage.flushNow();   // on the disk before anyone is told it is saved
      this.#sendSoon(this.outbox.accountOf(this.storage.rawContacts.get(rawContactId)));
    }
    this.appServer?.io?.emit("contacts-changed", { action: "create", contactId: resultingContact?.id });
    return { ...this._enrichContactWithLists(resultingContact), savedIn: this.#savedIn(sourceId) };
  }

  /** The source a new contact is saved in, ready to take it. */
  async #sourceForNew(wanted) {
    const sourceId = wanted || await this.#defaultSourceId();
    if (sourceId === "source_local") return sourceId;
    this.userAccountService ||= await this.appServer?.getService?.("UserAccountService");
    if (!this.#writer(sourceId)) throw Object.assign(new Error("Contacts can't be saved in this account"), { code: "CONTACT_SOURCE_WRITE_UNSUPPORTED" });
    this.userAccountService.refuseWhileRemoving?.(this.storage.sources.get(sourceId)?.accountId || sourceId.replace(/^source_/u, ""));
    await this.#ensureSource(sourceId.replace(/^source_/u, ""), sourceId);
    return sourceId;
  }

  /** A change to these entries that an account takes is not made while the person removes that account. */
  #assertStay(rawIds) {
    for (const id of rawIds) {
      const raw = this.storage.rawContacts.get(id);
      if (raw && raw.sourceId !== "source_local" && (this.storage.changes.get(id)?.op === "create" || this.#canWrite(raw))) this.userAccountService?.refuseWhileRemoving?.(this.outbox.accountOf(raw));
    }
  }

  #savedIn(sourceId) {
    const account = sourceId === "source_local" ? null : this.userAccountService?.getAccount?.(this.storage.sources.get(sourceId)?.accountId || sourceId.replace(/^source_/u, ""));
    return { sourceId, onlyThisComputer: sourceId === "source_local", account: account ? account.displayName || account.label || account.username || account.id : null };
  }

  /** One new record with its values; the list is made anew by the caller. */
  #addRecord(payload, sourceId) {
    const id = `raw_local_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`, now = new Date().toISOString();
    this.storage.rawContacts.set(id, { id, sourceId, providerContactId: id, providerEtag: null, providerUpdatedAt: now, syncGeneration: 1, deletedAt: null, createdAt: now, updatedAt: now });
    if (sourceId !== "source_local") this.outbox.queue(id, "create");
    this.#addRows(id, ContactsAggregationEngine.rowsOf(payload, { emailLabel: "personal" }), now);
    return id;
  }

  /** Every contact with the names of all its entries. */
  #withNames() {
    const names = new Map();
    for (const item of this.storage.contactData.values()) if (item.kind === "name") names.set(item.rawContactId, [...(names.get(item.rawContactId) || []), item.valueText]);
    return [...this.storage.contacts.values()].map((contact) => ({ contact, names: [...(this.storage.members.get(contact.id) || [])].flatMap((id) => names.get(id) || []) }));
  }

  /** What importing this file would do; nothing changes. */
  async readVcards(file) {
    const { contacts, unread } = await readVcardFile(file), fresh = newContacts(contacts, this.#withNames());
    return { found: contacts.length, new: fresh.length, known: contacts.length - fresh.length, unread, names: fresh.slice(0, 5).map((contact) => contact.displayName.slice(0, 128)) };
  }

  /** Adds the contacts of a file that aren't here yet; all of them, or none when they can't be kept. */
  importVcards(file, options) { return this.changesBegun.run(() => this._importVcards(file, options)); }
  async _importVcards(file, { sourceId: wanted } = {}) {
    const { contacts, unread } = await readVcardFile(file), sourceId = await this.#sourceForNew(wanted);
    for (const contact of newContacts(contacts, this.#withNames())) {
      // A picture that isn't one doesn't keep the contact out.
      if (contact.photo) contact.photoBlobId = await this.photos.keep(contact.photo).catch(() => null);
    }
    // Looked at again, without a pause until they are in: the list may have changed while the pictures were kept.
    const added = newContacts(contacts, this.#withNames()).map((contact) => this.#addRecord(contact, sourceId));
    if (added.length) {
      ContactsAggregationEngine.reaggregate(this.storage);
      await this.storage.flushNow();
      if (sourceId !== "source_local") this.#sendSoon(this.outbox.accountOf(this.storage.rawContacts.get(added[0])));
      this.appServer?.io?.emit("contacts-changed", { action: "import", count: added.length });
    }
    return { added: added.length, known: contacts.length - added.length, unread, savedIn: this.#savedIn(sourceId) };
  }

  /** Writes contacts to a file: these, those of a list, or all. */
  async exportVcards(file, { contactIds, listId, replace = false } = {}) {
    const ids = contactIds ? new Set(contactIds.map((id) => this.getContactId(id))) : listId ? this.storage.listMembers.get(listId) || new Set() : null;
    const contacts = [...this.storage.contacts.values()].filter((contact) => !ids || ids.has(contact.id)).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    if (!contacts.length || (contactIds && contacts.length < ids.size)) throw Object.assign(new Error(contacts.length ? "Some of these contacts are not there any more" : "There are no contacts to save"), { code: "CONTACT_NOT_FOUND" });
    if (!replace && await lstat(file).then(() => true, () => false)) throw Object.assign(new Error("There is a file with this name already"), { code: "FILE_EXISTS" });
    await replaceFileContent(file, await writeVcards(contacts, this.storage.photosDir), "utf8", { endings: [".vcf", ".vcard"] });   // an export never takes the place of another kind of file
    return { count: contacts.length, file };
  }

  #addRows(rawContactId, rows, now) {
    for (const row of rows) {
      const id = `data_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
      this.storage.contactData.set(id, { id, rawContactId, ...row, createdAt: now, updatedAt: now });
    }
  }

  /**
   * Changes a contact. A synced record is not written to here; the difference is kept in the
   * contact's local record: new or changed values, and which of the account's values the person took out
   * ("suppressed"), so a corrected number replaces the old one and later changes in the account still arrive.
   * The local record is joined to the synced ones by rule: an edit that leaves no shared number or address
   * must not split the contact in two. Where the account takes changes, the difference is sent there (ContactOutbox)
   * and the local record gives it up once the account has it.
   */
  updateContact(id, payload) { return this.changesBegun.run(() => this._updateContact(id, payload)); }
  async _updateContact(id, payload) {
    const contactId = this.getContactId(id);
    const contact = this.storage.contacts.get(contactId);
    if (!contact) throw new Error(`Contact not found: ${id}`);

    checkBirthday(payload.birthday);
    const photoBlobId = payload.photo ? await this.photos.keep(payload.photo) : payload.photo ?? payload.photoBlobId;

    const now = new Date().toISOString();
    const memberRaws = this.storage.members.get(contactId) || new Set();
    this.storage.members.set(contactId, memberRaws);
    const rawsOf = (local) => [...memberRaws].filter(rId => {
      const raw = this.storage.rawContacts.get(rId);
      // One made here that is not in its account yet is written to like a local one.
      return raw && !raw.deletedAt && (raw.sourceId === "source_local" || this.storage.changes.get(rId)?.op === "create") === local;
    });
    const syncedRaws = rawsOf(false);
    this.userAccountService ||= await this.appServer?.getService?.("UserAccountService");
    this.#assertStay(memberRaws);
    const localRaws = new Set(rawsOf(true));
    let localRawId = [...localRaws].find(rId => this.storage.changes.get(rId)?.op === "create") || [...localRaws][0];
    // The account may already have another version than the one known here: then everything typed is kept, not only the difference.
    const onItsWay = [...memberRaws].some(rId => this.outbox.onItsWay(rId));

    if (!localRawId) {
      localRawId = `raw_local_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.storage.rawContacts.set(localRawId, {
        id: localRawId,
        sourceId: "source_local",
        providerContactId: localRawId,
        providerEtag: null,
        providerUpdatedAt: now,
        syncGeneration: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      });
      memberRaws.add(localRawId);
      localRaws.add(localRawId);
    }
    for (const rId of syncedRaws) {
      const key = ContactsAggregationEngine.getRuleKey(localRawId, rId);
      if (!this.storage.aggregationRules.has(key)) this.storage.aggregationRules.set(key, "force_link");
    }

    // This RPC accepts partial updates. Replace only explicitly provided
    // fields; omitted fields must retain their existing local override rows.
    const wanted = new Map();
    const rowsOf = ContactsAggregationEngine.rowsOf({ ...payload, photoBlobId }, { emailLabel: "personal" });
    const given = { name: payload.displayName, photo: photoBlobId, phone: payload.phones, email: payload.emails, organization: payload.organizations, note: payload.notes,
      postal_address: payload.addresses, website: payload.websites, birthday: payload.birthday };
    for (const [kind, value] of Object.entries(given)) if (value !== undefined) wanted.set(kind, rowsOf.filter(row => row.kind === kind && row.valueText));

    const synced = new Map(); // kind -> items of the synced records
    for (const [dId, d] of this.storage.contactData) {
      if (localRaws.has(d.rawContactId)) {
        if (wanted.has(d.kind === "suppressed" ? d.label : d.kind)) this.storage.contactData.delete(dId);
      } else if (memberRaws.has(d.rawContactId) && wanted.has(d.kind)) {
        if (!synced.has(d.kind)) synced.set(d.kind, []);
        synced.get(d.kind).push(d);
      }
    }

    const keyOf = ContactsAggregationEngine.valueKey;
    for (const [kind, rows] of wanted) {
      const theirs = synced.get(kind) || [];
      const single = kind === "name" || kind === "photo";
      rows.forEach((row, idx) => {
        const key = keyOf(kind, row.valueText, row.label);
        const same = theirs.find(item => ContactsAggregationEngine.itemKey(item) === key);
        // What the account has already is not copied: the copy would stay when the account changes it.
        const there = !onItsWay && (single ? theirs.length > 0 && theirs.every(item => item.valueText === row.valueText) : same && same.valueText === row.valueText && (same.label || row.label) === row.label && (idx > 0 || same.isPrimary));
        // What is typed now comes before what was chosen in a merge: the first place goes to the entry that has the first value.
        if (idx === 0) ContactsAggregationEngine.passLead(this.storage, memberRaws, kind, there ? (same || theirs[0]).rawContactId : localRawId);
        if (!there) this.#addRows(localRawId, [row], now);
      });
      if (single) continue;
      const kept = new Set(rows.map(row => keyOf(kind, row.valueText, row.label)));
      const removed = new Set(theirs.map(item => ContactsAggregationEngine.itemKey(item)).filter(key => !kept.has(key)));
      this.#addRows(localRawId, [...removed].map((key, ordinal) => ({ kind: "suppressed", label: kind, valueText: key, valueNormalized: null, isPrimary: 0, ordinal })), now);
    }

    const kinds = [...wanted.keys()].filter(kind => kind !== "photo");   // a picture stays on this computer
    const writable = [...syncedRaws, localRawId].map(rId => this.storage.rawContacts.get(rId))
      .filter(raw => raw && raw.sourceId !== "source_local" && (this.storage.changes.get(raw.id)?.op === "create" || this.#canWrite(raw)));
    // A new name goes to the entries that had the name shown here, not to one that is called something else in its account.
    const called = new Map((contact.sources || []).map(source => [source.rawContactId, source.name]));
    const renamed = writable.filter(raw => called.get(raw.id) === contact.displayName || this.storage.changes.get(raw.id)?.kinds?.includes("name"));
    for (const raw of writable) {
      const own = renamed.length ? renamed.includes(raw) : writable.length === 1;   // none has the shown name: it stays here
      const wantedKinds = own ? kinds : kinds.filter(kind => kind !== "name");
      if (wantedKinds.length) this.outbox.queue(raw.id, "update", wantedKinds);
    }

    // Update List Memberships
    if (Array.isArray(payload.listIds)) {
      for (const [lId, memberSet] of this.storage.listMembers) {
        if (payload.listIds.includes(lId)) {
          memberSet.add(contactId);
        } else {
          memberSet.delete(contactId);
        }
      }
    }

    ContactsAggregationEngine.reaggregate(this.storage, { preferredContactId: contactId });
    const updated = this.storage.contacts.get(contactId);
    if (this.outbox.forContact(contactId)) {
      await this.storage.flushNow();   // on the disk before anyone is told it is saved
      this.#sendSoon();
    }
    this.appServer?.io?.emit("contacts-changed", { action: "update", contactId });
    return this._enrichContactWithLists(updated);
  }

  deleteContact(id) { return this.changesBegun.run(() => this._deleteContact(id)); }
  async _deleteContact(id) {
    await this.#deleteContacts([id]);
    this.appServer?.io?.emit("contacts-changed", { action: "delete", contactId: this.getContactId(id) });
    return { success: true };
  }

  batchDeleteContacts(contactIds) { return this.changesBegun.run(() => this._batchDeleteContacts(contactIds)); }
  async _batchDeleteContacts(contactIds = []) {
    await this.#deleteContacts(contactIds);
    this.appServer?.io?.emit("contacts-changed", { action: "batch_delete", count: contactIds.length });
    return { success: true, count: contactIds.length };
  }

  /**
   * Deletes contacts, in the account too where it takes changes (ContactOutbox). Elsewhere a synced record stays in its
   * account and comes with every sync, so it is kept here as deleted (its values are gone) and ingestProviderSnapshot
   * leaves it that way; removing the account forgets it. A contact made here is gone completely.
   */
  async #deleteContacts(contactIds) {
    // O(1) lookup per raw contact instead of re-scanning the entire
    // contactData Map once per member-raw of every contact being deleted --
    // same class of bug as removeSource()/ingestProviderSnapshot() (see
    // their comments), and "select all, delete" is a genuine bulk operation,
    // so it's exactly as exposed to a multi-second freeze on a large contact set.
    const dataIdsByRaw = new Map();
    for (const [dId, d] of this.storage.contactData) {
      let arr = dataIdsByRaw.get(d.rawContactId);
      if (!arr) { arr = []; dataIdsByRaw.set(d.rawContactId, arr); }
      arr.push(dId);
    }

    const now = new Date().toISOString();
    this.userAccountService ||= await this.appServer?.getService?.("UserAccountService");
    for (const id of contactIds) this.#assertStay(this.storage.members.get(this.getContactId(id)) || []); // all of them, or none
    let processed = 0;
    for (const id of contactIds) {
      // Cooperatively yield so RPCs / websocket heartbeats are serviced
      // during a large batch delete.
      if (++processed % 50 === 0) await new Promise(r => setTimeout(r, 0));
      const contactId = this.getContactId(id);

      const was = { id: contactId, starred: this.storage.contacts.get(contactId)?.starred ?? 0, listIds: [...this.storage.listMembers].filter(([, set]) => set.has(contactId)).map(([listId]) => listId) };
      for (const rId of this.storage.members.get(contactId) || []) {
        const raw = this.storage.rawContacts.get(rId);
        if (!raw) continue;
        // Its values stay until the account has deleted it: if it refuses, the contact is shown again.
        if (this.storage.changes.get(rId)?.op === "create" || (!raw.deletedAt && this.#canWrite(raw))) {
          this.outbox.remove(raw);
          const change = this.storage.changes.get(rId);
          if (change) change.was = was;
          continue;
        }
        if (raw.sourceId === "source_local") this.storage.rawContacts.delete(rId);
        else this.storage.rawContacts.set(rId, { ...raw, deletedAt: now, updatedAt: now });
        for (const dId of dataIdsByRaw.get(rId) || []) this.storage.contactData.delete(dId);
      }

      for (const memberSet of this.storage.listMembers.values()) {
        memberSet.delete(contactId);
      }
      this.storage.contacts.delete(contactId);
      this.storage.members.delete(contactId);
    }

    ContactsAggregationEngine.reaggregate(this.storage);
    // On the disk before anyone is told it is deleted.
    await this.storage.flushNow();
    if (this.storage.changes.size) this.#sendSoon();
  }

  async setFavorite(id, starred) {
    const contactId = this.getContactId(id);
    const contact = this.storage.contacts.get(contactId);
    if (!contact) throw new Error(`Contact not found: ${id}`);
    contact.starred = starred ? 1 : 0;
    this.storage.save();
    this.appServer?.io?.emit("contacts-changed", { action: "favorite", contactId, starred: contact.starred });
    return this._enrichContactWithLists(contact);
  }

  async mergeContacts(idA, idB) {
    const contactIdA = this.getContactId(idA);
    const sourceIds = [...new Set((Array.isArray(idB) ? idB : [idB]).map(id => this.getContactId(id)))].filter(id => id !== contactIdA);
    if (!this.storage.contacts.has(contactIdA)) throw new Error("Merge target not found");
    for (const id of sourceIds) {
      if (!this.storage.contacts.has(id)) throw new Error("Merge source not found");
    }
    if (!sourceIds.length) return this.getContact(contactIdA);
    const rawsA = Array.from(this.storage.members.get(contactIdA) || []);
    const rawsB = sourceIds.flatMap(id => Array.from(this.storage.members.get(id) || []));
    if (!rawsA.length || !rawsB.length) throw new Error("Merge contacts have no raw members");

    ContactsAggregationEngine.chooseLeads(this.storage, rawsA, rawsB);
    for (const rA of rawsA) {
      for (const rB of rawsB) {
        const key = ContactsAggregationEngine.getRuleKey(rA, rB);
        this.storage.aggregationRules.set(key, "force_link");
      }
    }

    ContactsAggregationEngine.reaggregate(this.storage, { preferredContactId: contactIdA });
    for (const sourceId of sourceIds) this.storage.redirects.set(sourceId, contactIdA);
    for (const members of this.storage.listMembers.values()) {
      for (const sourceId of sourceIds) {
        if (members.delete(sourceId)) members.add(contactIdA);
      }
    }
    this.storage.save();
    await this.storage.flushNow();
    this.appServer?.io?.emit("contacts-changed", { action: "merge", contactId: contactIdA });
    return this.getContact(contactIdA);
  }

  /** Contacts that may be the same person twice (contactDuplicates.js). */
  async findDuplicates({ limit = 100 } = {}) {
    const groups = findDuplicates([...this.storage.contacts.values()], this.storage.aggregationRules);
    return { total: groups.length, groups: groups.slice(0, limit).map(({ reason, contacts }) => ({ reason, contacts: contacts.map(contact => this._enrichContactWithLists(contact)) })) };
  }

  /** The person said that these are different people: they are not suggested or joined again. */
  async keepApart(contactIds) {
    const members = [...new Set(contactIds.map(id => this.getContactId(id)))].map(id => {
      if (!this.storage.contacts.has(id)) throw Object.assign(new Error("No such contact"), { code: "TARGET_NOT_FOUND" });
      return [...(this.storage.members.get(id) || [])];
    });
    if (members.length < 2) throw Object.assign(new Error("At least two contacts are needed"), { code: "INVALID_COMMAND_INPUT" });
    members.forEach((own, at) => { for (const other of members.slice(at + 1)) for (const a of own) for (const b of other) this.storage.aggregationRules.set(ContactsAggregationEngine.getRuleKey(a, b), "force_separate"); });
    this.storage.save();
    await this.storage.flushNow();
    return { success: true, contactIds };
  }

  /** Takes one entry out of a joined contact; the person's answer stays, so a sync doesn't join them again. */
  async splitContact(id, rawContactId) {
    const contactId = this.getContactId(id);
    const others = [...(this.storage.members.get(contactId) || [])].filter(rawId => rawId !== rawContactId);
    if (!this.storage.members.get(contactId)?.has(rawContactId)) throw Object.assign(new Error("The contact has no such entry"), { code: "TARGET_NOT_FOUND" });
    if (!others.length) throw Object.assign(new Error("The contact has only this entry"), { code: "NOTHING_TO_SEPARATE" });
    for (const other of others) this.storage.aggregationRules.set(ContactsAggregationEngine.getRuleKey(rawContactId, other), "force_separate");
    // The rest keeps the contact's id, lists and star.
    const kept = this.storage.contacts.get(contactId);
    this.storage.members.set(contactId, new Set(others));
    ContactsAggregationEngine.reaggregate(this.storage, { preferredContactId: contactId });
    const separatedId = [...this.storage.members].find(([, members]) => members.has(rawContactId))?.[0];
    this.storage.save();
    await this.storage.flushNow();
    this.appServer?.io?.emit("contacts-changed", { action: "separate", contactId });
    return { success: true, contactId, separatedId, name: kept?.displayName ?? null };
  }

  async separateContacts(rawA, rawB) {
    const key = ContactsAggregationEngine.getRuleKey(rawA, rawB);
    this.storage.aggregationRules.set(key, "force_separate");
    ContactsAggregationEngine.reaggregate(this.storage);
    this.appServer?.io?.emit("contacts-changed", { action: "separate" });
    return { success: true };
  }

  async getRoutes(id) {
    const contact = await this.getContact(id);
    if (!contact) return [];

    const routes = [];

    // 1. Phone / Cellular / SIP Routes
    for (const p of (contact.phones || [])) {
      routes.push({
        channel: "phone",
        label: p.label,
        address: p.value,
        normalized: p.valueNormalized,
        icon: "bi bi-telephone-fill",
        action: "call"
      });
      routes.push({
        channel: "sms",
        label: p.label,
        address: p.value,
        normalized: p.valueNormalized,
        icon: "bi bi-chat-left-dots-fill",
        action: "message"
      });

      // WhatsApp route for each normalized phone number
      routes.push({
        channel: "whatsapp",
        label: `${p.label} (WhatsApp)`,
        address: p.valueNormalized,
        icon: "bi bi-whatsapp",
        action: "chat"
      });
    }

    // 2. Email Routes
    for (const e of (contact.emails || [])) {
      routes.push({
        channel: "email",
        label: e.label,
        address: e.value,
        normalized: e.valueNormalized,
        icon: "bi bi-envelope-fill",
        action: "email"
      });
    }

    return routes;
  }

  async listSources() {
    let accountService = null;
    try {
      accountService = await this.appServer?.getService?.("UserAccountService");
    } catch {}

    this.userAccountService ||= accountService;
    const defaultSourceId = await this.#defaultSourceId();
    // An account that was never synchronized yet can be saved to already.
    for (const account of await this.#writableAccounts()) await this.#ensureSource(account.id, `source_${account.id}`);
    const sources = [];

    for (const s of this.storage.sources.values()) {
      const isSyncEnabled = s.syncEnabled !== false;
      if (s.id === "source_local" || s.providerType === "local" || s.accountId === "local") {
        sources.push({ ...s, syncEnabled: true, displayName: "AppMageOS Local Contacts", writable: true, isDefault: s.id === defaultSourceId });
        continue;
      }

      if (s.accountId && accountService) {
        const acc = accountService.getAccount(s.accountId);
        // Not found is not removed: the accounts may be unreadable just now. Removing an account removes its contacts (removeSource).
        if (!acc) continue;
        const accountSyncEnabled = acc.services?.contacts?.enabled !== false && isSyncEnabled;
        sources.push({
          ...s,
          syncEnabled: accountSyncEnabled,
          writable: Boolean(this.#writer(s.id)),
          isDefault: s.id === defaultSourceId,
          questions: this.guard.questions(s.id),
          displayName: acc.displayName || acc.label || acc.username || s.displayName,
          providerType: acc.providerId || s.providerType
        });
      } else {
        sources.push({ ...s, syncEnabled: isSyncEnabled });
      }
    }

    return sources;
  }

  async listLists() {
    return Array.from(this.storage.lists.values())
      .filter(l => l.name?.toLowerCase?.() !== "favorites" && l.id !== "list_favorites")
      .map(l => ({
        ...l,
        memberCount: (this.storage.listMembers.get(l.id) || new Set()).size
      }));
  }

  async createList({ name, icon = "bi bi-tag-fill", color = "#0d6efd" }) {
    if (!name || !name.trim()) throw new Error("List name is required");
    const listId = `list_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const list = {
      id: listId,
      name: name.trim(),
      icon,
      color,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.storage.lists.set(listId, list);
    this.storage.listMembers.set(listId, new Set());
    this.storage.save();
    return list;
  }

  async updateList({ listId, name, icon, color }) {
    const list = this.storage.lists.get(listId);
    if (!list) throw new Error(`List not found: ${listId}`);
    if (name) list.name = name.trim();
    if (icon) list.icon = icon;
    if (color) list.color = color;
    list.updatedAt = new Date().toISOString();
    this.storage.save();
    return list;
  }

  async deleteList(listIdOrObj) {
    const listId = typeof listIdOrObj === "object" ? listIdOrObj.listId : listIdOrObj;
    this.storage.lists.delete(listId);
    this.storage.listMembers.delete(listId);
    this.storage.save();
    return { success: true };
  }

  async setListMembership(listIdOrObj, contactId, isMember) {
    const listId = typeof listIdOrObj === "object" ? listIdOrObj.listId : listIdOrObj;
    const cId = typeof listIdOrObj === "object" ? listIdOrObj.contactId : contactId;
    const member = typeof listIdOrObj === "object" ? listIdOrObj.isMember : isMember;

    const list = this.storage.lists.get(listId);
    if (!list) throw new Error(`List not found: ${listId}`);

    const realContactId = this.getContactId(cId);
    if (!this.storage.listMembers.has(listId)) {
      this.storage.listMembers.set(listId, new Set());
    }

    const members = this.storage.listMembers.get(listId);
    if (member) {
      members.add(realContactId);
    } else {
      members.delete(realContactId);
    }

    this.storage.save();
    return { success: true, listId, contactId: realContactId, isMember: Boolean(member) };
  }

  async #ensureSource(accountId, sourceId) {
    let source = this.storage.sources.get(sourceId);
    let displayName = `${accountId} Contacts`;
    let providerType = "cloud";
    try {
      const accountService = await this.appServer?.getService?.("UserAccountService");
      const acc = accountService?.getAccount?.(accountId);
      if (acc) {
        displayName = acc.displayName || acc.label || acc.username || displayName;
        providerType = acc.providerId || providerType;
      }
    } catch {}

    if (!source) {
      source = {
        id: sourceId,
        accountId,
        providerType,
        providerSourceId: sourceId,
        displayName,
        enabled: true,
        paused: false,
        syncStatus: "healthy",
        lastSyncAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      this.storage.sources.set(sourceId, source);
    } else {
      source.displayName = displayName;
      source.providerType = providerType;
    }

    return source;
  }

  /**
   * `deletedIds` and `completeFor`: see GoogleProvider.fetchContacts. A provider that gives neither only adds and changes.
   * `confirmGone(ids)` asks the account which of the missing ones it really doesn't have (ContactLossGuard).
   */
  async ingestProviderSnapshot(accountId, sourceId, providerContacts = [], { deletedIds = [], completeFor = null, confirmGone = null } = {}) {
    const source = await this.#ensureSource(accountId, sourceId);
    const now = new Date().toISOString();

    // O(1) "clear existing items for this raw contact" instead of scanning
    // the entire contactData map once per provider contact -- that made a
    // 1700-contact WhatsApp snapshot an ~8M-iteration synchronous block that
    // froze the session-server event loop (panel/apps hang, then burst).
    const dataIdsByRaw = new Map();
    for (const [dId, d] of this.storage.contactData) {
      let arr = dataIdsByRaw.get(d.rawContactId);
      if (!arr) { arr = []; dataIdsByRaw.set(d.rawContactId, arr); }
      arr.push(dId);
    }

    // A contact made here keeps its own id, so records are found by the account's id.
    const rawByProviderId = new Map();
    for (const raw of this.storage.rawContacts.values()) if (raw.sourceId === sourceId) rawByProviderId.set(raw.providerContactId, raw.id);
    const waitingCreates = new Map([...this.storage.changes.values()].filter(change => change.op === "create").map(change => [change.id, change.rawId]));

    let processed = 0;
    for (const pContact of providerContacts) {
      // Cooperatively yield so RPCs / websocket heartbeats are serviced
      // during a large snapshot ingest.
      if (++processed % 50 === 0) await new Promise(r => setTimeout(r, 0));
      // The account was removed meanwhile, and what had come from it too: nothing more is added.
      if (this.storage.sources.get(sourceId) !== source) return { sure: false };
      // Made here, and the answer to that was lost: this is it.
      const made = pContact.clientId && !rawByProviderId.has(pContact.providerContactId) ? waitingCreates.get(pContact.clientId) : null;
      if (made && this.storage.rawContacts.has(made)) { this.outbox.accept(made, pContact); rawByProviderId.set(pContact.providerContactId, made); continue; }
      const rawId = rawByProviderId.get(pContact.providerContactId) || `raw_${sourceId}_${pContact.providerContactId || crypto.randomBytes(4).toString("hex")}`;
      if (this.outbox.listIsOlder(pContact)) continue;
      // Deleted on this computer: the account still sends it, and it stays deleted here.
      if (this.storage.rawContacts.get(rawId)?.deletedAt) continue;
      this.storage.rawContacts.set(rawId, {
        id: rawId,
        sourceId,
        providerContactId: pContact.providerContactId || rawId,
        providerEtag: pContact.etag || null,
        providerUpdatedAt: pContact.updatedAt || now,
        syncGeneration: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      });

      // Clear existing items for this raw contact (indexed, O(1))
      const existingDataIds = dataIdsByRaw.get(rawId);
      if (existingDataIds) {
        for (const dId of existingDataIds) this.storage.contactData.delete(dId);
      }

      this.#addRows(rawId, ContactsAggregationEngine.rowsOf(pContact), now);
    }

    const present = new Set(providerContacts.map(contact => contact.providerContactId));
    const comparable = completeFor?.length ? [...rawByProviderId.keys()].filter(providerId => !this.outbox.justWritten(providerId) && completeFor.some(prefix => String(providerId).startsWith(prefix))) : null;
    const { remove, sure } = await this.guard.gone(sourceId, { byProviderId: rawByProviderId, comparable, present, deletedIds, confirm: confirmGone });
    for (const rawId of remove) this.outbox.goneThere(rawId);

    source.lastSyncAt = now;
    source.lastSuccessAt = now;
    ContactsAggregationEngine.reaggregate(this.storage);
    this.appServer?.io?.emit("contacts-changed", { action: "sync", sourceId });
    return { sure };
  }

  /** The account's version of one record replaces the one here. */
  #replaceData(raw, pContact) {
    for (const [dId, d] of this.storage.contactData) if (d.rawContactId === raw.id) this.storage.contactData.delete(dId);
    raw.providerEtag = pContact.etag || null;
    raw.updatedAt = new Date().toISOString();
    if (pContact.updatedAt) raw.providerUpdatedAt = pContact.updatedAt;
    this.#addRows(raw.id, ContactsAggregationEngine.rowsOf(pContact), raw.updatedAt);
  }

  /** How many changes are lost with an account. A contact made here stays on this computer, so only those of contacts the account has. */
  async unsentOf(accountId) {
    await this.changesBegun.written();
    if (!this.storage.sqliteDb?.sqlite) await this.storage.init(); // throws when they can't be read: then nobody can say
    return [...this.storage.changes].filter(([id, change]) => change.op !== "create" && this.storage.rawContacts.get(id)?.sourceId === `source_${accountId}`).length;
  }

  async removeSource(sourceId) {
    if (!this.storage.sources.has(sourceId)) return;
    this.storage.sources.delete(sourceId);
    this.storage.sourceState.delete(sourceId);
    this.guard.rule.owners.delete(sourceId);

    const rawToDelete = [];
    for (const [rId, raw] of this.storage.rawContacts) {
      if (raw.sourceId === sourceId) {
        const change = this.storage.changes.get(rId);
        this.storage.changes.delete(rId);
        // Made here and never in the account: it stays on this computer.
        if (change?.op === "create" && !raw.deletedAt) { Object.assign(raw, { sourceId: "source_local", providerContactId: rId }); continue; }
        rawToDelete.push(rId);
      }
    }

    // O(1) lookup per raw contact instead of re-scanning the entire
    // contactData Map for each one (was O(rawToDelete.length x
    // contactData.size) -- for ~1700 WhatsApp contacts, ~3M synchronous
    // iterations, confirmed 2026-09-02 as a real ~12-13s event-loop freeze
    // on account removal. Same fix already applied to
    // ingestProviderSnapshot()'s equivalent loop for the same reason --
    // this one was missed.
    const dataIdsByRaw = new Map();
    for (const [dId, d] of this.storage.contactData) {
      if (!dataIdsByRaw.has(d.rawContactId)) dataIdsByRaw.set(d.rawContactId, []);
      dataIdsByRaw.get(d.rawContactId).push(dId);
    }
    for (const rId of rawToDelete) {
      this.storage.rawContacts.delete(rId);
      for (const dId of dataIdsByRaw.get(rId) || []) {
        this.storage.contactData.delete(dId);
      }
    }

    ContactsAggregationEngine.reaggregate(this.storage);
    this.storage.save();
    this.appServer?.io?.emit("contacts-changed", { action: "source_removed", sourceId });
  }

  async ingestRawContact(accountId, rawContact) {
    const pContact = {
      providerContactId: rawContact.id || rawContact.providerContactId,
      name: rawContact.displayName || rawContact.name,
      phones: (rawContact.phones || []).map(p => typeof p === "string" ? p : (p.number || p.value)),
      emails: (rawContact.emails || []).map(e => typeof e === "string" ? e : (e.address || e.value))
    };
    await this.ingestProviderSnapshot(accountId, `source_${accountId}`, [pContact]);
  }

  async getContacts(query = {}) {
    const res = await this.listContacts({
      search: query.search,
      starred: query.starred,
      sourceId: query.accountId
    });
    return res.contacts.map(c => ({
      ...c,
      linkedAccountIds: (c.sources || []).map(s => s.sourceId)
    }));
  }

  async autocomplete(term) {
    return this.searchContacts({ query: term, limit: 10 });
  }

  async getContactActivityTimeline(contactId, options = {}) {
    const limit = options.limit || 25;
    const contact = this.storage.contacts.get(contactId) || this.storage.getContactById?.(contactId);
    if (!contact) return { contactId, timeline: [] };

    const emails = (contact.emails || []).map(e => typeof e === "string" ? e : (e.value || e.address)).filter(Boolean);
    const phones = (contact.phones || []).map(p => typeof p === "string" ? p : (p.value || p.number)).filter(Boolean);

    const timeline = [];

    // 1. Email interactions from UnifiedMailService
    try {
      const mailService = await this.appServer?.getService?.("UnifiedMailService");
      if (mailService?.storage?.sqliteDb && emails.length > 0) {
        const placeholders = emails.map(() => "?").join(",");
        const mailSql = `
          SELECT id, thread_id, subject, snippet, date, is_unread, is_starred, folder_id, from_name, from_email, to_json
          FROM mail_messages
          WHERE from_email IN (${placeholders})
          ORDER BY date DESC
          LIMIT ?
        `;
        const rows = mailService.storage.sqliteDb.prepare(mailSql).all([...emails, limit]) || [];
        for (const r of rows) {
          timeline.push({
            type: "mail",
            id: r.id,
            threadId: r.thread_id,
            subject: r.subject,
            snippet: r.snippet,
            date: r.date,
            isUnread: Boolean(r.is_unread),
            isStarred: Boolean(r.is_starred),
            folderId: r.folder_id,
            from: { name: r.from_name, address: r.from_email }
          });
        }
      }
    } catch (err) {
      this.log?.warn?.(`Error querying mail timeline: ${err.message}`);
    }

    // 2. Chat / IM interactions from UnifiedChatService
    try {
      const chatService = await this.appServer?.getService?.("UnifiedChatService");
      if (chatService?.storage?.sqliteDb && phones.length > 0) {
        const phonePatterns = phones.map(p => `%${p.replace(/[^0-9]/g, "").slice(-8)}%`);
        for (const pattern of phonePatterns) {
          const chatSql = `
            SELECT m.id, m.conversation_id, m.sender_identity_id,
                   m.sent_at, m.is_from_self, m.local_state,
                   GROUP_CONCAT(CASE WHEN p.kind = 'text' THEN p.text_content END, '\n') AS text
            FROM messages m
            JOIN conversations c ON c.id = m.conversation_id
            LEFT JOIN message_parts p ON p.message_id = m.id
            WHERE c.provider_conversation_id LIKE ? OR m.sender_identity_id LIKE ?
            GROUP BY m.id
            ORDER BY m.sent_at DESC
            LIMIT ?
          `;
          const cRows = await chatService.storage.sqliteDb.prepare(chatSql).all([pattern, pattern, limit]) || [];
          for (const cr of cRows) {
            timeline.push({
              type: "chat",
              id: cr.id,
              conversationId: cr.conversation_id,
              text: cr.text,
              date: cr.sent_at,
              isOutgoing: Boolean(cr.is_from_self),
              status: cr.local_state
            });
          }
        }
      }
    } catch {}

    // Sort combined timeline by date descending
    timeline.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    return {
      contactId,
      contact: {
        name: contact.displayName || contact.name,
        emails,
        phones,
        photoUrl: contact.photoUrl || null
      },
      timeline: timeline.slice(0, limit)
    };
  }

  _enrichContactWithLists(contact) {
    if (!contact) return null;
    const attachedLists = [];
    for (const [lId, memberSet] of this.storage.listMembers) {
      if (memberSet.has(contact.id)) {
        const list = this.storage.lists.get(lId);
        if (list) attachedLists.push(list);
      }
    }
    const change = this.#changeOf(contact.id);
    return {
      ...contact,
      sources: (contact.sources || []).map(source => ({ ...source, takesChanges: this.#canWrite(source) })),
      lists: attachedLists,
      ...(change ? { change } : {})
    };
  }
}
