import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ContactsStorage } from "../contacts/ContactsStorage.js";
import { ContactsAggregationEngine } from "../contacts/ContactsAggregationEngine.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import crypto from "crypto";
import { comparePhoneIdentities, normalizePhoneIdentity, regionFromLocale } from "../contacts/PhoneIdentity.js";

export const NEW_ACCOUNT_SYNC_DELAY_MS = 5_000;

// heard names (s07 on default, 2026-12-11): also used by the Assistant's contact resolver
export { soundKey, soundsLikeName } from "../contacts/NameSound.js";
import { soundKey, soundsLikeName } from "../contacts/NameSound.js";

export default class UnifiedContactsService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this.storage = new ContactsStorage();
    this.userAccountService = null;
    this._syncTimer = null;
    this._initialSyncTimeout = null;
    this._activeSyncs = new Set();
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
    try { ContactsAggregationEngine.reaggregate(this.storage); } catch (e) { this.log?.warn?.("initial reaggregate failed", { error: e?.message }); }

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
    // flushNow() is genuinely async now (worker-thread SQLite) -- must be
    // awaited here so shutdown durability is real, not fire-and-forget.
    if (this.storage.flushNow) await this.storage.flushNow();
    else this.storage.save();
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

  async syncAllSources() {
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
          const result = await this.syncSource(acc.id);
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
    for (const acc of selected) {
      const sourceId = `source_${acc.id}`;
      if (this.storage.sources.has(sourceId)) await this.removeSource(sourceId);
    }
    for (const acc of selected) {
      if (acc.services?.contacts?.enabled !== false && acc.health === "connected") {
        await this.syncSource(acc.id);
      }
    }
    this.appServer?.io?.emit?.("contacts-changed", { action: "full-local-resync", accountId });
    return { success: true, accountIds: selected.map(acc => acc.id) };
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
      const account = this.userAccountService.getAccount(accountId);
      if (account) {
        if (!account.services) account.services = {};
        if (!account.services.contacts) account.services.contacts = {};
        account.services.contacts.enabled = Boolean(enabled);
        await this.userAccountService.updateAccount(accountId, { services: account.services }).catch(() => {});
      }
    }

    if (!enabled && purgeContacts) {
      await this.removeSource(sourceId);
    } else if (enabled) {
      await this.syncSource(sourceId);
    }

    this.appServer?.io?.emit?.("contacts-changed", { action: "source-sync-toggle", sourceId, enabled: Boolean(enabled) });
    return { success: true, sourceId, enabled: Boolean(enabled) };
  }

  async syncSource(sourceIdOrAccountId, { force = false } = {}) {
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
    if (!force && Date.now() - lastOk < 5 * 60 * 1000) {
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

      const cursor = source?.stableSyncCursor || null;

      try {
        this.log?.info?.(`Fetching contacts for account ${accountId} (provider=${account.providerId}, label="${account.label}")...`);
        const result = await provider.fetchContacts(creds, cursor, async (renewed) => {
          await this.userAccountService.storeCredentials(accountId, renewed);
        }, this.appServer, account);
        
        if (source && this.storage.sources.get(sourceId) !== source) return { success: false, error: "The account was removed" };
        const count = (result.contacts || []).length;
        this.log?.info?.(`Fetched ${count} contact(s) from provider ${account.providerId} for account ${accountId}`);
        
        await this.ingestProviderSnapshot(accountId, sourceId, result.contacts || []);
        
        if (source) {
          source.stableSyncCursor = result.nextSyncCursor || cursor;
          source.syncStatus = "healthy";
          source.lastSyncAt = new Date().toISOString();
          source.lastSuccessAt = new Date().toISOString();
          source.lastError = null;
          this.storage.save();
        }
        this._lastSyncOk.set(accountId, Date.now());
        return { success: true, count };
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
    const { listId, sourceId, starred, hasPhone, hasEmail, search, limit = 500, offset = 0, sort = "name", countOnly = false } = options;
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
      list = list.filter(c => {
        if (c.displayName.toLowerCase().includes(q)) return true;
        if (c.phones?.some(p => p.value.includes(q) || p.valueNormalized.includes(q))) return true;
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

  async createContact(payload) {
    const { displayName, phones = [], emails = [], organizations = [], notes = [], addresses = [], listIds = [], photoBlobId } = payload;
    if (!displayName && phones.length === 0 && emails.length === 0) {
      throw new Error("Contact must have at least a name, phone number, or email address");
    }

    const rawContactId = `raw_local_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();

    const rawContact = {
      id: rawContactId,
      sourceId: "source_local",
      providerContactId: rawContactId,
      providerEtag: null,
      providerUpdatedAt: now,
      syncGeneration: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    };

    this.storage.rawContacts.set(rawContactId, rawContact);

    // Add Name
    if (displayName) {
      const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.storage.contactData.set(dId, {
        id: dId,
        rawContactId,
        kind: "name",
        label: "display",
        valueText: displayName.trim(),
        valueNormalized: displayName.trim().toLowerCase(),
        isPrimary: 1,
        ordinal: 0,
        createdAt: now,
        updatedAt: now
      });
    }

    // Add Photo
    if (photoBlobId) {
      const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.storage.contactData.set(dId, {
        id: dId,
        rawContactId,
        kind: "photo",
        label: "avatar",
        valueText: photoBlobId,
        valueNormalized: null,
        isPrimary: 1,
        ordinal: 0,
        createdAt: now,
        updatedAt: now
      });
    }

    // Add Phones
    phones.forEach((p, idx) => {
      const val = typeof p === "string" ? p : p.value;
      const label = typeof p === "object" ? p.label : "mobile";
      if (val && val.trim()) {
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId,
          kind: "phone",
          label: label || "mobile",
          valueText: val.trim(),
          valueNormalized: ContactsAggregationEngine.normalizePhone(val),
          isPrimary: idx === 0 ? 1 : 0,
          ordinal: idx,
          createdAt: now,
          updatedAt: now
        });
      }
    });

    // Add Emails
    emails.forEach((e, idx) => {
      const val = typeof e === "string" ? e : e.value;
      const label = typeof e === "object" ? e.label : "personal";
      if (val && val.trim()) {
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId,
          kind: "email",
          label: label || "personal",
          valueText: val.trim(),
          valueNormalized: ContactsAggregationEngine.normalizeEmail(val),
          isPrimary: idx === 0 ? 1 : 0,
          ordinal: idx,
          createdAt: now,
          updatedAt: now
        });
      }
    });

    // Add Organizations
    organizations.forEach((o, idx) => {
      const val = typeof o === "string" ? o : o.name;
      const title = typeof o === "object" ? o.title : "";
      if (val && val.trim()) {
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId,
          kind: "organization",
          label: title || "Member",
          valueText: val.trim(),
          valueNormalized: val.trim().toLowerCase(),
          isPrimary: idx === 0 ? 1 : 0,
          ordinal: idx,
          createdAt: now,
          updatedAt: now
        });
      }
    });

    // Add Notes
    notes.forEach((n, idx) => {
      const val = typeof n === "string" ? n : n.text;
      if (val && val.trim()) {
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId,
          kind: "note",
          label: "note",
          valueText: val.trim(),
          valueNormalized: null,
          isPrimary: 0,
          ordinal: idx,
          createdAt: now,
          updatedAt: now
        });
      }
    });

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

    this.appServer?.io?.emit("contacts-changed", { action: "create", contactId: resultingContact?.id });
    return this._enrichContactWithLists(resultingContact);
  }

  async updateContact(id, payload) {
    const contactId = this.getContactId(id);
    const contact = this.storage.contacts.get(contactId);
    if (!contact) throw new Error(`Contact not found: ${id}`);

    const memberRaws = this.storage.members.get(contactId) || new Set();
    let localRawId = null;

    // Find existing local raw contact or create one for local override
    for (const rId of memberRaws) {
      const raw = this.storage.rawContacts.get(rId);
      if (raw && raw.sourceId === "source_local") {
        localRawId = rId;
        break;
      }
    }

    const now = new Date().toISOString();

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
    }

    // This RPC accepts partial updates. Replace only explicitly provided
    // fields; omitted fields must retain their existing local override rows.
    const replacingKinds = new Set();
    if (payload.displayName !== undefined) replacingKinds.add("name");
    if (payload.photoBlobId !== undefined) replacingKinds.add("photo");
    if (payload.phones !== undefined) replacingKinds.add("phone");
    if (payload.emails !== undefined) replacingKinds.add("email");
    if (payload.organizations !== undefined) replacingKinds.add("organization");
    if (payload.notes !== undefined) replacingKinds.add("note");
    for (const [dId, d] of this.storage.contactData) {
      if (d.rawContactId === localRawId && replacingKinds.has(d.kind)) {
        this.storage.contactData.delete(dId);
      }
    }

    // Set updated Display Name
    if (payload.displayName) {
      const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.storage.contactData.set(dId, {
        id: dId,
        rawContactId: localRawId,
        kind: "name",
        label: "display",
        valueText: payload.displayName.trim(),
        valueNormalized: payload.displayName.trim().toLowerCase(),
        isPrimary: 1,
        ordinal: 0,
        createdAt: now,
        updatedAt: now
      });
    }

    // Set updated Photo
    if (payload.photoBlobId) {
      const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      this.storage.contactData.set(dId, {
        id: dId,
        rawContactId: localRawId,
        kind: "photo",
        label: "avatar",
        valueText: payload.photoBlobId,
        valueNormalized: null,
        isPrimary: 1,
        ordinal: 0,
        createdAt: now,
        updatedAt: now
      });
    }

    // Set Phones
    if (Array.isArray(payload.phones)) {
      payload.phones.forEach((p, idx) => {
        const val = typeof p === "string" ? p : p.value;
        const label = typeof p === "object" ? p.label : "mobile";
        if (val && val.trim()) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: localRawId,
            kind: "phone",
            label: label || "mobile",
            valueText: val.trim(),
            valueNormalized: ContactsAggregationEngine.normalizePhone(val),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });
    }

    // Set Emails
    if (Array.isArray(payload.emails)) {
      payload.emails.forEach((e, idx) => {
        const val = typeof e === "string" ? e : e.value;
        const label = typeof e === "object" ? e.label : "personal";
        if (val && val.trim()) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: localRawId,
            kind: "email",
            label: label || "personal",
            valueText: val.trim(),
            valueNormalized: ContactsAggregationEngine.normalizeEmail(val),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });
    }

    // Preserve organization edits in the local override after old local
    // data items were purged above (the create path stores the same shape).
    if (Array.isArray(payload.organizations)) {
      payload.organizations.forEach((organization, idx) => {
        const name = typeof organization === "string" ? organization : organization.name;
        const title = typeof organization === "object" && organization ? organization.title : "";
        if (name && name.trim()) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: localRawId,
            kind: "organization",
            label: title || "Member",
            valueText: name.trim(),
            valueNormalized: name.trim().toLowerCase(),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });
    }

    // Set Notes
    if (Array.isArray(payload.notes)) {
      payload.notes.forEach((n, idx) => {
        const val = typeof n === "string" ? n : n.text;
        if (val && val.trim()) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: localRawId,
            kind: "note",
            label: "note",
            valueText: val.trim(),
            valueNormalized: null,
            isPrimary: 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });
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

    ContactsAggregationEngine.reaggregate(this.storage);
    const updated = this.storage.contacts.get(contactId);
    this.appServer?.io?.emit("contacts-changed", { action: "update", contactId });
    return this._enrichContactWithLists(updated);
  }

  async deleteContact(id) {
    await this.#deleteContacts([id]);
    this.appServer?.io?.emit("contacts-changed", { action: "delete", contactId: this.getContactId(id) });
    return { success: true };
  }

  async batchDeleteContacts(contactIds = []) {
    await this.#deleteContacts(contactIds);
    this.appServer?.io?.emit("contacts-changed", { action: "batch_delete", count: contactIds.length });
    return { success: true, count: contactIds.length };
  }

  /**
   * Deletes contacts on this computer. A synced record stays in its account and comes with every sync, so
   * it is kept here as deleted (its values are gone) and ingestProviderSnapshot leaves it that way; removing the
   * account forgets it. A contact made here is gone completely.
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
    let processed = 0;
    for (const id of contactIds) {
      // Cooperatively yield so RPCs / websocket heartbeats are serviced
      // during a large batch delete.
      if (++processed % 50 === 0) await new Promise(r => setTimeout(r, 0));
      const contactId = this.getContactId(id);

      for (const rId of this.storage.members.get(contactId) || []) {
        const raw = this.storage.rawContacts.get(rId);
        if (!raw) continue;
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

    const sources = [];
    const staleSources = [];

    for (const s of this.storage.sources.values()) {
      const isSyncEnabled = s.syncEnabled !== false;
      if (s.id === "source_local" || s.providerType === "local" || s.accountId === "local") {
        sources.push({ ...s, syncEnabled: true, displayName: "AppMageOS Local Contacts" });
        continue;
      }

      if (s.accountId && accountService) {
        const acc = accountService.getAccount(s.accountId);
        if (!acc) {
          staleSources.push(s.id);
          continue;
        }
        const accountSyncEnabled = acc.services?.contacts?.enabled !== false && isSyncEnabled;
        sources.push({
          ...s,
          syncEnabled: accountSyncEnabled,
          displayName: acc.displayName || acc.label || acc.username || s.displayName,
          providerType: acc.providerId || s.providerType
        });
      } else {
        sources.push({ ...s, syncEnabled: isSyncEnabled });
      }
    }

    // Auto-prune stale orphaned sources in background
    if (staleSources.length > 0) {
      for (const sourceId of staleSources) {
        this.removeSource(sourceId).catch(() => {});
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

  async ingestProviderSnapshot(accountId, sourceId, providerContacts = []) {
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

    let processed = 0;
    for (const pContact of providerContacts) {
      // Cooperatively yield so RPCs / websocket heartbeats are serviced
      // during a large snapshot ingest.
      if (++processed % 50 === 0) await new Promise(r => setTimeout(r, 0));
      // The account was removed meanwhile, and what had come from it too: nothing more is added.
      if (this.storage.sources.get(sourceId) !== source) return;
      const rawId = `raw_${sourceId}_${pContact.providerContactId || crypto.randomBytes(4).toString("hex")}`;
      // Deleted on this computer: the account still sends it, and it stays deleted here.
      if (this.storage.rawContacts.get(rawId)?.deletedAt) continue;
      this.storage.rawContacts.set(rawId, {
        id: rawId,
        sourceId,
        providerContactId: pContact.providerContactId || rawId,
        providerEtag: pContact.etag || null,
        providerUpdatedAt: now,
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

      // Populate items
      if (pContact.name) {
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId: rawId,
          kind: "name",
          label: "display",
          valueText: pContact.name.trim(),
          valueNormalized: pContact.name.trim().toLowerCase(),
          isPrimary: 1,
          ordinal: 0,
          createdAt: now,
          updatedAt: now
        });
      }

      if (pContact.photoUrl || pContact.avatarUrl || pContact.photoBlobId) {
        const photoVal = pContact.photoUrl || pContact.avatarUrl || pContact.photoBlobId;
        const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        this.storage.contactData.set(dId, {
          id: dId,
          rawContactId: rawId,
          kind: "photo",
          label: "avatar",
          valueText: photoVal,
          valueNormalized: null,
          isPrimary: 1,
          ordinal: 0,
          createdAt: now,
          updatedAt: now
        });
      }

      (pContact.phones || []).forEach((p, idx) => {
        const val = typeof p === "string" ? p : p.value;
        const label = typeof p === "object" ? p.label : "mobile";
        if (val) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: rawId,
            kind: "phone",
            label: label || "mobile",
            valueText: val.trim(),
            valueNormalized: ContactsAggregationEngine.normalizePhone(val),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });

      (pContact.emails || []).forEach((e, idx) => {
        const val = typeof e === "string" ? e : e.value;
        const label = typeof e === "object" ? e.label : "work";
        if (val) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: rawId,
            kind: "email",
            label: label || "work",
            valueText: val.trim(),
            valueNormalized: ContactsAggregationEngine.normalizeEmail(val),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });

      (pContact.organizations || []).forEach((o, idx) => {
        if (o.name || o.title) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: rawId,
            kind: "organization",
            label: o.title || "work",
            valueText: o.name || "",
            valueNormalized: (o.name || "").toLowerCase(),
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });

      (pContact.notes || []).forEach((n, idx) => {
        if (n.text) {
          const dId = `data_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          this.storage.contactData.set(dId, {
            id: dId,
            rawContactId: rawId,
            kind: "note",
            label: "note",
            valueText: n.text,
            valueNormalized: null,
            isPrimary: idx === 0 ? 1 : 0,
            ordinal: idx,
            createdAt: now,
            updatedAt: now
          });
        }
      });
    }

    source.lastSyncAt = now;
    source.lastSuccessAt = now;
    ContactsAggregationEngine.reaggregate(this.storage);
    this.appServer?.io?.emit("contacts-changed", { action: "sync", sourceId });
  }

  async removeSource(sourceId) {
    if (!this.storage.sources.has(sourceId)) return;
    this.storage.sources.delete(sourceId);

    const rawToDelete = [];
    for (const [rId, raw] of this.storage.rawContacts) {
      if (raw.sourceId === sourceId) {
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
    return {
      ...contact,
      lists: attachedLists
    };
  }
}
