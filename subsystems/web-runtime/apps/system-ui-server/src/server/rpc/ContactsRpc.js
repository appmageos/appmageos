import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

import { ownPath } from "../helpers/own-path.js";

export default class ContactsRpc extends BaseRpc {
  static ownerApps = [
    "org.appmage.Calendar", "org.appmage.Chat", "org.appmage.Contacts",
    "org.appmage.Mail", "org.appmage.Phone"
  ];

  async service() {
    return this.appServer.getService("UnifiedContactsService");
  }

  async ownFile(file) {
    const identity = await this.appServer.getService("OSIdentityService");
    return ownPath(identity.requireCurrentUser().home, file);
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
      keypad: z.boolean().optional().describe("Search only names and numbers, also a name spelled with the keys of a dial pad"),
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

  @rpcMethod({ destinations: { notes: "none", addresses: "none", websites: "none", photo: "none" }, permission: "contacts.write",
    description: "Create a contact. Without sourceId it is saved in the one connected account that takes contacts (Google, CardDAV, Nextcloud), else on this computer; listSources says which (isDefault, writable); source_local is only this computer. The answer's savedIn says where it went, its change says when it is not in the account yet.",
    schema: z.object({
      sourceId: z.string().max(256).optional(),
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
      websites: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      birthday: z.string().max(10).optional().describe("YYYY-MM-DD, or --MM-DD without the year; empty takes it out"),
      photo: z.string().max(750000).optional().describe("A small picture as a data:image/jpeg, png or webp address; it stays on this computer; empty takes it out"),
      photoBlobId: z.string().optional(),
      listIds: z.array(z.string()).optional()
    })
  })
  async createContact(payload) {
    const s = await this.service();
    return s.createContact(payload);
  }

  @rpcMethod({ destinations: { notes: "none", addresses: "none", websites: "none", photo: "none" }, permission: "contacts.write",
    description: "Change a contact; only the fields given change. The change is also made in the contact's account when that takes changes (Google, CardDAV, Nextcloud); in other accounts nothing changes. The answer's change says when it is not in the account yet.",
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
      addresses: z.array(z.union([
        z.string(),
        z.object({ address: z.string(), label: z.string().optional() })
      ])).optional(),
      websites: z.array(z.union([
        z.string(),
        z.object({ value: z.string(), label: z.string().optional() })
      ])).optional(),
      birthday: z.string().max(10).optional().describe("YYYY-MM-DD, or --MM-DD without the year; empty takes it out"),
      photo: z.string().max(750000).optional().describe("A small picture as a data:image/jpeg, png or webp address; it stays on this computer; empty takes it out"),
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
    description: "Delete a contact, in its account too when that takes changes (Google, CardDAV, Nextcloud). In accounts that take no changes it stays, and is only hidden here.",
    schema: z.object({
      contactId: z.string().optional(),
      id: z.string().optional()
    })
  })
  async deleteContact({ contactId, id }) {
    const s = await this.service();
    return s.deleteContact(contactId || id);
  }

  @rpcMethod({ check: "ContactsRpc.getContact", risk: "destructive", permission: "contacts.write",
    description: "Decide about a contact's change that its account refused or asks about (a contact's change field lists its choices): retry sends it again, keep leaves the contact as it is on this computer, restore puts a contact deleted in the account back there, delete deletes it here too",
    schema: z.object({
      contactId: z.string().max(256),
      choice: z.enum(["retry", "keep", "restore", "delete"])
    })
  })
  async decideChange({ contactId, choice }) {
    const s = await this.service();
    return s.decideChange(contactId, choice);
  }

  @rpcMethod({ check: "ContactsRpc.listSources", risk: "destructive", permission: "contacts.write",
    description: "Answer what an account asks about many contacts at once (questions in listSources). Many gone in the account: keep-here (they stay on this computer) or delete-here. Many deleted here: restore, keep-there (only hidden here) or delete-there (in the account too)",
    schema: z.object({
      sourceId: z.string().max(256),
      choice: z.enum(["keep-here", "delete-here", "restore", "keep-there", "delete-there"])
    })
  })
  async decideSource({ sourceId, choice }) {
    const s = await this.service();
    return s.decideSource(sourceId, choice);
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
    description: "Delete several contacts, in their accounts too when those take changes (Google, CardDAV, Nextcloud). In accounts that take no changes they stay, and are only hidden here.",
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

  @rpcMethod({ permission: "contacts.read", risk: "read",
    description: "Contacts that may be the same person twice, in groups, with the reason: the same name, or one phone number or email address under names that go together. Joining them is mergeContacts, after the person agreed.",
    intents: ["find duplicate contacts", "do I have anyone twice in my contacts", "clean up my contacts"],
    schema: z.object({ limit: z.number().int().min(1).max(200).optional() }).optional()
  })
  async findDuplicates(options = {}) {
    const s = await this.service();
    return s.findDuplicates(options);
  }

  @rpcMethod({ permission: "contacts.write", risk: "local-write", check: "ContactsRpc.findDuplicates",
    description: "Remember that these contacts are different people, as the person said: findDuplicates doesn't suggest them again, and a sync doesn't join them",
    schema: z.object({ contactIds: z.array(z.string().min(1).max(256)).min(2).max(50) })
  })
  async keepApart({ contactIds }) {
    const s = await this.service();
    return s.keepApart(contactIds);
  }

  @rpcMethod({ permission: "contacts.write",
    risk: "local-write",
    description: "Take one entry (rawContactId of the contact's sources) out of a joined contact, so that it is a contact of its own again; a sync doesn't join them again. The answer has both ids.",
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

  // The three file methods are the person's own: an installed app's right to contacts is no right to files.
  @rpcMethod({ paths: { filePath: "read" }, permission: "system-only", risk: "read",
    description: "Look into a .vcf (vCard) file before importing it: how many contacts are in it, how many of them are new, known already or can't be read, and the first names. Nothing changes.",
    schema: z.object({ filePath: z.string().min(1).max(4096) })
  })
  async readVcardFile({ filePath }) {
    const s = await this.service();
    return s.readVcards(await this.ownFile(filePath));
  }

  @rpcMethod({ paths: { filePath: "read" }, permission: "system-only", risk: "local-write", check: "ContactsRpc.readVcardFile",
    description: "Add the contacts of a .vcf (vCard) file that aren't in Contacts yet. They are saved where createContact saves (sourceId; source_local is only this computer); savedIn says where. known: were here already; unread: left out because they can't be read.",
    intents: ["import contacts from a file", "import a vcf file", "load my old contacts"],
    schema: z.object({ filePath: z.string().min(1).max(4096), sourceId: z.string().max(256).optional() })
  })
  async importVcardFile({ filePath, sourceId }) {
    const s = await this.service();
    return s.importVcards(await this.ownFile(filePath), { sourceId });
  }

  @rpcMethod({ loses: { replace: true }, paths: { filePath: "write" }, permission: "system-only", risk: "local-write", check: "ContactsRpc.readVcardFile",
    description: "Save contacts to a .vcf (vCard) file other address books can read: contactIds, or those of a list (listId), else all. A file that is there already is only replaced with replace.",
    intents: ["export my contacts", "save my contacts to a file", "back up my contacts"],
    schema: z.object({ filePath: z.string().min(1).max(4096), contactIds: z.array(z.string().min(1).max(256)).min(1).max(20000).optional(), listId: z.string().max(256).optional(), replace: z.boolean().optional() })
  })
  async exportVcardFile({ filePath, ...options }) {
    const s = await this.service();
    return s.exportVcards(await this.ownFile(filePath), options);
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "Resolve active communication routes (Phone, WhatsApp, Email, SIP) for a contact",
    schema: z.object({
      contactId: z.string()
    })
  })
  async getRoutes({ contactId }) {
    const s = await this.service();
    return s.getRoutes(contactId);
  }

  @rpcMethod({ risk: "read", permission: "contacts.read",
    description: "List all configured contact sources (this computer, Google, Microsoft, CardDAV, Nextcloud, WhatsApp)",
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

  @rpcMethod({ risk: "outward", permission: "contacts.write",
    description: "Trigger immediate contacts synchronization across all connected cloud accounts or a specific account",
    schema: z.object({
      accountId: z.string().optional()
    }).optional()
  })
  async syncNow(payload = {}) {
    const s = await this.service();
    if (payload?.accountId) {
      return s.syncSource(payload.accountId, { asked: true });
    }
    return s.syncAllSources({ asked: true });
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
