import { contractError } from "@appmage/app-sdk";

const CONTROL = /[\u0000-\u001f\u007f]/u;
const LIST_LIMIT = 50;
const digits = value => String(value ?? "").replace(/[^0-9]/g, "");
const text = (value, max) => String(value ?? "").slice(0, max);

/**
 * Contacts domain: the ONE place Contacts operations are validated and executed. The sidebar, list pane, detail pane, editor and
 * dialogs call these methods through the shared command executor, as does the agent contract. Every mutation is confirmed by
 * reading the record back through the owning ContactsRpc (stable aggregate id), never from the optimistic store cache. Remote
 * provider freshness is NOT claimed: sync reports local-aggregate readback and per-source flags only.
 */
export class ContactsModel {
  constructor({ store, isLive }) {
    this.store = store;
    this.isLive = isLive || (() => true);
    this.listeners = new Set();
    this.unsubscribeStore = store.subscribe(() => this.notify());
  }

  dispose() { this.unsubscribeStore?.(); this.listeners.clear(); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }

  get state() { return this.store.getState(); }
  get alive() { return this.isLive() && !this.store.disposed; }
  get ready() { return this.alive && this.state.loaded === true; }
  rpc(method, params) { return this.store.rpc(method, params); }

  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Contacts window changed or was closed");
    if (!this.state.loaded) throw contractError("TARGET_NOT_READY", "Contacts is still loading");
    return this.store;
  }

  /** Bounded, content-free projection. Contact names, numbers and notes are only returned by explicit list/read queries. */
  snapshot() {
    const state = this.state;
    if (!this.alive) return { ready: false };
    return {
      ready: state.loaded === true,
      loading: state.isLoading === true,
      syncing: state.isSyncing === true,
      refresh: { at: state.lastRefresh?.at ?? null, ok: state.lastRefresh?.ok ?? null, error: state.lastRefresh?.error ? text(state.lastRefresh.error, 200) : null },
      filter: { ...Object.fromEntries(["sourceId", "listId"].map(key => [key, text(state.activeFilter[key], 128)])), starred: state.activeFilter.starred === true, hasPhone: state.activeFilter.hasPhone === true, hasEmail: state.activeFilter.hasEmail === true },
      searchLength: String(state.searchQuery ?? "").length,
      counts: { listed: state.contacts.length, total: state.totalCount ?? 0, all: state.totalAllCount ?? 0, starred: state.totalStarredCount ?? 0 },
      selection: { contactId: state.selectedContactId ? text(state.selectedContactId, 128) : null, multiSelect: state.isMultiSelectMode === true, selectedCount: state.selectedContactIds.size },
      modal: state.activeModal ? { kind: text(state.activeModal, 16) } : null,
      sources: state.sources.slice(0, 32).map(source => ({ id: text(source.id, 128), name: text(source.displayName || source.name || source.id, 128), providerType: text(source.providerType, 32), contactCount: Number.isFinite(source.contactCount) ? source.contactCount : null, syncEnabled: source.syncEnabled !== false, syncStatus: source.syncStatus ? text(source.syncStatus, 16) : null })),
      lists: state.lists.slice(0, 64).map(list => ({ id: text(list.id, 128), name: text(list.name, 128), contactCount: Number.isFinite(list.contactCount) ? list.contactCount : null }))
    };
  }

  /** The visible (already filtered) list, a bounded page of minimal rows. */
  list({ limit = LIST_LIMIT, offset = 0 } = {}) {
    const all = this.state.contacts;
    const rows = all.slice(offset, offset + limit).map(contact => ({
      id: text(contact.id, 128), displayName: text(contact.displayName, 128), starred: contact.starred === true || contact.starred === 1,
      organization: text(contact.organizations?.[0]?.name, 128), hasPhone: (contact.phones || []).length > 0, hasEmail: (contact.emails || []).length > 0
    }));
    return { total: all.length, offset, returned: rows.length, truncated: offset + rows.length < all.length, rows };
  }

  // ---- normalization ----------------------------------------------------------------------------------------------------------
  channelList(list, kind) {
    if (list === undefined) return undefined;
    return list.map(item => {
      const value = String(item.value).trim();
      if (!value || value.length > 254 || CONTROL.test(value)) throw contractError("INVALID_COMMAND_INPUT", `Each ${kind} needs a printable value`);
      if (kind === "email" && !/^[^\s@]+@[^\s@]+$/u.test(value)) throw contractError("INVALID_COMMAND_INPUT", "Email addresses need the form name@host");
      if (kind === "phone" && digits(value).length < 3) throw contractError("INVALID_COMMAND_INPUT", "Phone numbers need at least three digits");
      return { value, ...(item.label ? { label: text(item.label, 16) } : {}) };
    });
  }

  payload(input, { creating }) {
    const name = input.displayName === undefined ? undefined : String(input.displayName).trim();
    if (creating && !name) throw contractError("INVALID_COMMAND_INPUT", "A display name is required");
    if (name !== undefined && (!name || name.length > 128 || CONTROL.test(name))) throw contractError("INVALID_COMMAND_INPUT", "displayName must be 1-128 printable characters");
    const phones = this.channelList(input.phones, "phone");
    const emails = this.channelList(input.emails, "email");
    let organizations;
    if (input.organization !== undefined) {
      const org = { name: String(input.organization.name ?? "").trim(), title: String(input.organization.title ?? "").trim() };
      if (CONTROL.test(org.name + org.title)) throw contractError("INVALID_COMMAND_INPUT", "Organization fields must be printable");
      organizations = org.name || org.title ? [org] : [];
    }
    let notes;
    if (input.notes !== undefined) {
      if (input.notes.includes("\0")) throw contractError("INVALID_COMMAND_INPUT", "Notes may not contain NUL");
      notes = input.notes.trim() ? [input.notes.trim()] : [];
    }
    return { ...(name !== undefined ? { displayName: name } : {}), ...(phones ? { phones } : {}), ...(emails ? { emails } : {}), ...(organizations ? { organizations } : {}), ...(notes ? { notes } : {}) };
  }

  async fetch(contactId) {
    return this.rpc("ContactsRpc.getContact", { contactId });
  }

  async requireContact(contactId) {
    const contact = await this.fetch(contactId);
    if (!contact?.id) throw contractError("TARGET_NOT_FOUND", "No such contact");
    return contact;
  }

  summary(contact) {
    return {
      id: text(contact.id, 128), displayName: text(contact.displayName, 128), starred: contact.starred === true || contact.starred === 1,
      phones: (contact.phones || []).slice(0, 20).map(p => ({ label: text(p.label, 16), value: text(p.value, 64) })),
      emails: (contact.emails || []).slice(0, 20).map(e => ({ label: text(e.label, 16), value: text(e.value, 254) })),
      organization: { name: text(contact.organizations?.[0]?.name, 128), title: text(contact.organizations?.[0]?.title, 128) },
      notes: text(Array.isArray(contact.notes) ? contact.notes.map(n => (typeof n === "string" ? n : n?.text || "")).join("\n") : contact.notes, 1024),
      sourceCount: (contact.sources || contact.rawContacts || []).length
    };
  }

  // ---- read-only detail -------------------------------------------------------------------------------------------------------
  async readContact({ contactId }) {
    this.live();
    return this.summary(await this.requireContact(contactId));
  }

  // ---- list view --------------------------------------------------------------------------------------------------------------
  async setSearch({ query }) {
    const store = this.live();
    if (CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Search text must be printable");
    clearTimeout(store._searchDebounceTimer);
    store.setState({ searchQuery: query });
    await store.refreshContacts(true);
    if (store.state.lastRefresh.ok !== true) throw contractError("CONTROL_NOT_ACTIONABLE", `Contacts could not be listed: ${store.state.lastRefresh.error}`);
    return { listed: store.state.contacts.length, total: store.state.totalCount };
  }

  async setFilter(patch) {
    const store = this.live();
    const keys = Object.keys(patch);
    if (!keys.length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one filter");
    if (patch.sourceId !== undefined && patch.sourceId !== "all" && !store.state.sources.some(item => item.id === patch.sourceId)) throw contractError("TARGET_NOT_FOUND", "No such contact source");
    if (patch.listId !== undefined && patch.listId !== "all" && !store.state.lists.some(item => item.id === patch.listId)) throw contractError("TARGET_NOT_FOUND", "No such contact list");
    await store.setActiveFilter(patch);
    if (store.state.lastRefresh.ok !== true) throw contractError("CONTROL_NOT_ACTIONABLE", `Contacts could not be listed: ${store.state.lastRefresh.error}`);
    return { listed: store.state.contacts.length, total: store.state.totalCount };
  }

  /** Independent count for the filter the list is currently showing. */
  async independentTotal() {
    const result = await this.rpc("ContactsRpc.listContacts", { ...this.store.currentFilterOptions(), countOnly: true });
    return result?.total ?? 0;
  }

  async select({ contactId }) {
    const store = this.live();
    if (!store.state.contacts.some(item => item.id === contactId)) await this.requireContact(contactId);
    await store.selectContact(contactId);
    return { contactId };
  }

  setSelection({ multiSelect, contactIds, allVisible }) {
    const store = this.live();
    if (multiSelect === undefined && contactIds === undefined && allVisible === undefined) throw contractError("INVALID_COMMAND_INPUT", "Provide multiSelect, contactIds or allVisible");
    if (allVisible !== undefined && contactIds !== undefined) throw contractError("INVALID_COMMAND_INPUT", "Provide contactIds or allVisible, not both");
    const visible = new Set(store.state.contacts.map(item => item.id));
    if (allVisible !== undefined) {
      store.setState({ selectedContactIds: allVisible ? new Set(visible) : new Set(), isMultiSelectMode: multiSelect ?? (allVisible || store.state.isMultiSelectMode) });
      return { selectedCount: store.state.selectedContactIds.size, multiSelect: store.state.isMultiSelectMode };
    }
    if (contactIds !== undefined) {
      const unique = [...new Set(contactIds)];
      const missing = unique.find(id => !visible.has(id));
      if (missing) throw contractError("TARGET_NOT_FOUND", "A selected contact is not in the visible list");
      store.setState({ selectedContactIds: new Set(unique), isMultiSelectMode: multiSelect ?? (unique.length > 0 || store.state.isMultiSelectMode) });
    } else {
      store.setState({ isMultiSelectMode: multiSelect, selectedContactIds: multiSelect ? store.state.selectedContactIds : new Set() });
    }
    return { selectedCount: store.state.selectedContactIds.size, multiSelect: store.state.isMultiSelectMode };
  }

  // ---- record mutations (verified through the owning RPC) ------------------------------------------------------------------------
  async setFavorite({ contactId, starred }) {
    const store = this.live();
    await this.requireContact(contactId);
    await this.rpc("ContactsRpc.setFavorite", { contactId, starred });
    await store.refreshContacts(false);
    return { contactId, starred };
  }

  async createContact(input) {
    const store = this.live();
    const payload = this.payload(input, { creating: true });
    const created = await this.rpc("ContactsRpc.createContact", payload);
    if (!created?.id) throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no contact id");
    await store.refreshContacts(false);
    return { contactId: created.id, expected: payload };
  }

  async updateContact({ contactId, ...fields }) {
    const store = this.live();
    await this.requireContact(contactId);
    const payload = this.payload(fields, { creating: false });
    if (!Object.keys(payload).length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one field to change");
    const updated = await this.rpc("ContactsRpc.updateContact", { contactId, ...payload });
    await store.refreshContacts(false);
    return { contactId: updated?.id || contactId, expected: payload };
  }

  /** True when the readback record satisfies every field the caller asked for (phones by digits, emails case-insensitively). */
  matches(contact, expected) {
    if (!contact) return false;
    if (expected.displayName !== undefined && contact.displayName !== expected.displayName) return false;
    const has = (list, wanted, norm) => (wanted === undefined) || (norm ? wanted.every(item => (list || []).some(have => norm(have.value) === norm(item.value))) : true);
    if (!has(contact.phones, expected.phones, digits)) return false;
    if (!has(contact.emails, expected.emails, value => String(value).toLowerCase())) return false;
    if (expected.organizations !== undefined) {
      const wantedName = expected.organizations[0]?.name ?? "";
      if ((contact.organizations?.[0]?.name ?? "") !== wantedName) return false;
    }
    if (expected.notes !== undefined) {
      const flat = Array.isArray(contact.notes) ? contact.notes.map(n => (typeof n === "string" ? n : n?.text || "")).join("\n") : String(contact.notes ?? "");
      if (flat.trim() !== (expected.notes[0] ?? "")) return false;
    }
    return true;
  }

  async deleteContacts({ contactIds }) {
    const store = this.live();
    const unique = [...new Set(contactIds)];
    for (const id of unique) await this.requireContact(id);
    await this.rpc("ContactsRpc.batchDeleteContacts", { contactIds: unique });
    const remaining = new Set([...store.state.selectedContactIds].filter(id => !unique.includes(id)));
    store.setState({ selectedContactIds: remaining });
    await store.refreshContacts(true);
    return { contactIds: unique };
  }

  async mergeContacts({ targetContactId, sourceContactIds }) {
    const store = this.live();
    const sources = [...new Set(sourceContactIds)].filter(id => id !== targetContactId);
    if (!sources.length) throw contractError("INVALID_COMMAND_INPUT", "Merge needs at least one source different from the target");
    const target = await this.requireContact(targetContactId);
    const originals = [target];
    for (const id of sources) originals.push(await this.requireContact(id));
    const expectedPhones = [...new Set(originals.flatMap(contact => (contact.phones || []).map(phone => phone.valueNormalized || phone.value)))];
    const expectedEmails = [...new Set(originals.flatMap(contact => (contact.emails || []).map(email => email.valueNormalized || String(email.value).toLowerCase())))];
    const result = await this.rpc("ContactsRpc.mergeContacts", { targetContactId, sourceContactIds: sources });
    store.setState({ selectedContactIds: new Set(), isMultiSelectMode: false });
    await store.refreshContacts(false);
    return { targetContactId, sourceContactIds: sources, resultId: result?.id ?? null, expectedPhones, expectedEmails };
  }

  // ---- lists ------------------------------------------------------------------------------------------------------------------
  async createList({ name, color, icon }) {
    const store = this.live();
    const clean = String(name).trim();
    if (!clean || clean.length > 64 || CONTROL.test(clean)) throw contractError("INVALID_COMMAND_INPUT", "List name must be 1-64 printable characters");
    if (color !== undefined && !/^#[0-9a-fA-F]{6}$/u.test(color)) throw contractError("INVALID_COMMAND_INPUT", "color must be #rrggbb");
    if (icon !== undefined && !/^(bi )?bi-[a-z0-9-]{1,40}$/u.test(icon)) throw contractError("INVALID_COMMAND_INPUT", "icon must be a bootstrap icon class");
    const list = await this.rpc("ContactsRpc.createList", { name: clean, ...(color ? { color } : {}), ...(icon ? { icon } : {}) });
    if (!list?.id) throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no list id");
    await store.refreshLists();
    return { listId: list.id, name: clean };
  }

  async deleteList({ listId }) {
    const store = this.live();
    if (!store.state.lists.some(item => item.id === listId)) throw contractError("TARGET_NOT_FOUND", "No such contact list");
    await this.rpc("ContactsRpc.deleteList", { listId });
    if (store.state.activeFilter.listId === listId) await store.setActiveFilter({ listId: "all" });
    await store.refreshLists();
    return { listId };
  }

  async setMembership({ listId, contactIds, isMember }) {
    const store = this.live();
    if (!store.state.lists.some(item => item.id === listId)) throw contractError("TARGET_NOT_FOUND", "No such contact list");
    const unique = [...new Set(contactIds)];
    for (const id of unique) await this.requireContact(id);
    await this.rpc("ContactsRpc.batchSetListMembership", { listId, contactIds: unique, isMember });
    await Promise.all([store.refreshLists(), store.refreshContacts(false)]);
    return { listId, contactIds: unique, isMember };
  }

  async memberIds(listId, contactIds) {
    const result = await this.rpc("ContactsRpc.listContacts", { listId, limit: 1000 });
    const present = new Set((result?.contacts || []).map(item => item.id));
    return contactIds.filter(id => present.has(id));
  }

  // ---- synchronization --------------------------------------------------------------------------------------------------------
  async syncNow() {
    const store = this.live();
    await store.syncNow();
    const sources = await this.rpc("ContactsRpc.listSources", {});
    return {
      sources: (Array.isArray(sources) ? sources : []).slice(0, 32).map(source => ({ id: text(source.id, 128), providerType: text(source.providerType, 32), syncEnabled: source.syncEnabled !== false, syncStatus: source.syncStatus ? text(source.syncStatus, 16) : null, lastError: source.lastError ? text(source.lastError, 200) : null })),
      listRefreshOk: store.state.lastRefresh.ok === true,
      syncResults: (store.state.lastSync?.results || []).slice(0, 32).map(item => ({ ...item })),
      remoteFreshnessProven: false
    };
  }
}
