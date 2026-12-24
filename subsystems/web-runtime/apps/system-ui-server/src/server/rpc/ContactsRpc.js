import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class ContactsRpc extends BaseRpc {
  static ownerApps = [
    "org.appmage.Calendar", "org.appmage.Chat", "org.appmage.Contacts",
    "org.appmage.Mail", "org.appmage.Phone"
  ];

  async service() {
    return this.appServer.getService("UnifiedContactsService");
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "List aggregated contacts with optional filtering by list, source, starred, or search",
    schema: z.object({
      listId: z.string().optional(),
      sourceId: z.string().optional(),
      starred: z.boolean().optional(),
      hasPhone: z.boolean().optional(),
      hasEmail: z.boolean().optional(),
      search: z.string().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      countOnly: z.boolean().optional(),
      sort: z.enum(["name", "recent", "favorite"]).optional()
    }).optional()
  })
  async listContacts(options = {}) {
    const s = await this.service();
    return s.listContacts(options);
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "Legacy backwards-compatible endpoint to query deduplicated contacts",
    schema: z.object({
      accountId: z.string().optional(),
      search: z.string().optional(),
      starred: z.boolean().optional()
    }).optional()
  })
  async getContacts(query = {}) {
    const s = await this.service();
    const res = await s.listContacts({
      sourceId: query?.accountId,
      search: query?.search,
      starred: query?.starred
    });
    return res.contacts;
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "Search contacts with ranked relevance scoring across names, phones, emails, organizations, and notes",
    schema: z.object({
      query: z.string(),
      limit: z.number().optional()
    })
  })
  async searchContacts({ query, limit }) {
    const s = await this.service();
    return s.searchContacts({ query, limit });
  }

  @rpcMethod({ permission: "contacts.read",
    risk: "read",
    description: "Fast OS-wide contact autocomplete search by name, email, or phone",
    schema: z.object({
      term: z.string()
    })
  })
  async autocomplete({ term }) {
    const s = await this.service();
    return s.searchContacts({ query: term, limit: 10 });
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "Get full contact details, all linked phone/email identities, and source provenance",
    schema: z.object({
      contactId: z.string()
    })
  })
  async getContact({ contactId }) {
    const s = await this.service();
    return s.getContact(contactId);
  }

  @rpcMethod({ destinations: { notes: "none", addresses: "none" }, permission: "contacts.write",
    description: "Create a new local contact in AppMageOS Local Contacts",
    schema: z.object({
      displayName: z.string().optional(),
      phones: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      emails: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      organizations: z.array(z.union([
        z.string(),
        z.object({ name: z.string(), title: z.string().optional() })
      ])).optional(),
      notes: z.array(z.union([
        z.string(),
        z.object({ text: z.string() })
      ])).optional(),
      addresses: z.array(z.union([
        z.string(),
        z.object({ address: z.string(), label: z.string().optional() })
      ])).optional(),
      photoBlobId: z.string().optional(),
      listIds: z.array(z.string()).optional()
    })
  })
  async createContact(payload) {
    const s = await this.service();
    return s.createContact(payload);
  }

  @rpcMethod({ destinations: { notes: "none" }, permission: "contacts.write",
    description: "Update an aggregate contact (writes local raw contact / overrides without touching cloud sources)",
    schema: z.object({
      contactId: z.string(),
      displayName: z.string().optional(),
      phones: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      emails: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      organizations: z.array(z.union([
        z.string(),
        z.object({ name: z.string(), title: z.string().optional() })
      ])).optional(),
      notes: z.array(z.union([
        z.string(),
        z.object({ text: z.string() })
      ])).optional(),
      photoBlobId: z.string().optional(),
      listIds: z.array(z.string()).optional()
    })
  })
  async updateContact(payload) {
    const s = await this.service();
    const { contactId, ...rest } = payload;
    return s.updateContact(contactId, rest);
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Delete contact information from local store",
    schema: z.object({
      contactId: z.string().optional(),
      id: z.string().optional()
    })
  })
  async deleteContact({ contactId, id }) {
    const s = await this.service();
    return s.deleteContact(contactId || id);
  }

  @rpcMethod({ permission: "contacts.write", check: "ContactsRpc.listContacts",
    description: "Star or unstar a contact for favorites lists and desktop quick access",
    schema: z.object({
      contactId: z.string().optional(),
      id: z.string().optional(),
      starred: z.boolean()
    })
  })
  async setFavorite({ contactId, id, starred }) {
    const s = await this.service();
    return s.setFavorite(contactId || id, starred);
  }

  @rpcMethod({ risk: "destructive", permission: "contacts.write",
    description: "Manually merge contacts into a single unified identity",
    schema: z.object({
      contactIdA: z.string().optional(),
      contactIdB: z.string().optional(),
      contactIds: z.array(z.string().min(1).max(256)).min(1).max(50).optional(),
      sourceContactIds: z.array(z.string().min(1).max(256)).min(1).max(50).optional(),
      primaryContactId: z.string().optional(),
      targetContactId: z.string().optional()
    })
  })
  async mergeContacts({ contactIdA, contactIdB, contactIds, sourceContactIds, primaryContactId, targetContactId }) {
    const s = await this.service();
    const ids = contactIds || sourceContactIds || [contactIdA, contactIdB].filter(Boolean);
    const targetId = primaryContactId || targetContactId || ids[0];
    if (!targetId || ids.length === 0) throw new Error("Merge requires a target and source contacts");
    return s.mergeContacts(targetId, ids.filter(id => id !== targetId));
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Batch delete multiple contacts by IDs",
    schema: z.object({
      contactIds: z.array(z.string()).optional(),
      ids: z.array(z.string()).optional()
    })
  })
  async batchDeleteContacts({ contactIds, ids }) {
    const s = await this.service();
    return s.batchDeleteContacts(contactIds || ids || []);
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Batch assign or remove multiple contacts from a custom list",
    schema: z.object({
      listId: z.string(),
      contactIds: z.array(z.string()),
      isMember: z.boolean()
    })
  })
  async batchSetListMembership({ listId, contactIds, isMember }) {
    const s = await this.service();
    for (const cId of contactIds) {
      await s.setListMembership(listId, cId, isMember);
    }
    return { success: true, count: contactIds.length };
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Split a raw contact out of an aggregated contact into an independent record",
    schema: z.object({
      contactId: z.string(),
      rawContactId: z.string()
    })
  })
  async splitContact({ contactId, rawContactId }) {
    const s = await this.service();
    return s.splitContact(contactId, rawContactId);
  }

  @rpcMethod({ permission: "contacts.write",
    risk: "local-write",
    description: "Separate two raw contacts that were automatically or manually merged",
    schema: z.object({
      rawContactIdA: z.string(),
      rawContactIdB: z.string()
    })
  })
  async separateContacts({ rawContactIdA, rawContactIdB }) {
    const s = await this.service();
    return s.separateContacts(rawContactIdA, rawContactIdB);
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "Resolve active communication routes (Phone, WhatsApp, Telegram, Signal, Email, SIP) for a contact",
    schema: z.object({
      contactId: z.string()
    })
  })
  async getRoutes({ contactId }) {
    const s = await this.service();
    return s.getRoutes(contactId);
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "List all configured contact sources (Local, Google, Microsoft, CardDAV)",
    schema: z.object({}).optional()
  })
  async listSources() {
    const s = await this.service();
    return s.listSources();
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "List custom user-defined contact lists",
    schema: z.object({}).optional()
  })
  async listLists() {
    const s = await this.service();
    return s.listLists();
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Create a custom contact list (e.g. Family, VIP, Customers)",
    schema: z.object({
      name: z.string(),
      icon: z.string().optional(),
      color: z.string().optional()
    })
  })
  async createList(payload) {
    const s = await this.service();
    return s.createList(payload);
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Delete a custom contact list",
    schema: z.object({
      listId: z.string()
    })
  })
  async deleteList({ listId }) {
    const s = await this.service();
    return s.deleteList(listId);
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Add or remove a contact from a custom list",
    schema: z.object({
      listId: z.string(),
      contactId: z.string(),
      isMember: z.boolean()
    })
  })
  async setListMembership(payload) {
    const s = await this.service();
    return s.setListMembership(payload.listId, payload.contactId, payload.isMember);
  }

  @rpcMethod({ permission: "contacts.write",
    description: "Trigger immediate contacts synchronization across all connected cloud accounts or a specific account",
    schema: z.object({
      accountId: z.string().optional()
    }).optional()
  })
  async syncNow(payload = {}) {
    const s = await this.service();
    if (payload?.accountId) {
      return s.syncSource(payload.accountId);
    }
    return s.syncAllSources();
  }

  @rpcMethod({ permission: "system-only",
    description: "Purge locally cached provider contacts and rebuild them without deleting remote contacts or accounts",
    schema: z.object({ accountId: z.string().optional() }).optional()
  })
  async resyncFromStart(payload = {}) {
    const s = await this.service();
    return s.resyncCachedSourcesFromStart(payload?.accountId || null);
  }

  @rpcMethod({ permission: "system-only",
    description: "Toggle contacts synchronization for a specific source/account with optional cached contacts purge",
    schema: z.object({
      sourceId: z.string(),
      enabled: z.boolean(),
      purgeContacts: z.boolean().optional()
    })
  })
  async setSourceSyncEnabled({ sourceId, enabled, purgeContacts }) {
    const s = await this.service();
    return s.setSourceSyncEnabled(sourceId, enabled, purgeContacts);
  }

  @rpcMethod({ private: "chats", risk: "read", permission: "contacts.read",
    description: "Get cross-service communication timeline (emails, chats, calls, meetings) for a contact",
    schema: z.object({
      contactId: z.string(),
      limit: z.number().optional()
    })
  })
  async getContactActivityTimeline({ contactId, limit }) {
    const s = await this.service();
    return s.getContactActivityTimeline(contactId, { limit });
  }
}
