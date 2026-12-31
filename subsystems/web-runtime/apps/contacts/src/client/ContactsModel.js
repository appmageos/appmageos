import { contractError } from "@appmage/app-sdk";
import { pictureOfFile } from "./contactPicture.js";
import { contactText, openLink, reachUrl } from "./escape.js";

const CONTROL = /[\u0000-\u001f\u007f]/u;
const LIST_LIMIT = 50;
/** Why a contacts file can't be used, by the service's code. */
const FILE_PROBLEMS = {
  NOT_A_VCARD: "There are no contacts in this file.",
  VCARD_TOO_LARGE: "This file is too large to import.",
  FILE_EXISTS: "There is a file with this name already.",
  CONTACT_NOT_FOUND: "There are no contacts to save.",
  WRONG_FILE_ENDING: "Contacts are saved to a .vcf or .vcard file only.",
  CONTACT_SOURCE_WRITE_UNSUPPORTED: "New contacts can't be saved there."
};
const place = value => String(value ?? "").replace(/[\s,]+/gu, " ").toLowerCase();
const digits = value => String(value ?? "").replace(/[^0-9]/g, "");
const text = (value, max) => String(value ?? "").slice(0, max);

/**
 * Contacts domain: the ONE place Contacts operations are validated and executed. The sidebar, list pane, detail pane, editor and
 * dialogs call these methods through the shared command executor, as does the agent contract. Every mutation is confirmed by
 * reading the record back through the owning ContactsRpc (stable aggregate id), never from the optimistic store cache. Remote
 * provider freshness is NOT claimed: sync reports local-aggregate readback and per-source flags only.
 */
export class ContactsModel {
  constructor({ store, isLive, readPicture = pictureOfFile }) {
    this.readPicture = readPicture;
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
      sources: state.sources.slice(0, 32).map(source => ({ id: text(source.id, 128), name: text(source.displayName || source.name || source.id, 128), providerType: text(source.providerType, 32), contactCount: Number.isFinite(source.contactCount) ? source.contactCount : null, syncEnabled: source.syncEnabled !== false, syncStatus: source.syncStatus ? text(source.syncStatus, 16) : null, savesNewContacts: source.writable === true, isDefault: source.isDefault === true, ...(source.questions?.length ? { questions: this.questionsOf(source.id) } : {}) })),
      lists: state.lists.slice(0, 64).map(list => ({ id: text(list.id, 128), name: text(list.name, 128), contactCount: Number.isFinite(list.contactCount) ? list.contactCount : null }))
    };
  }

  /** The visible (already filtered) list, a bounded page of minimal rows. */
  list({ limit = LIST_LIMIT, offset = 0 } = {}) {
    const all = this.state.contacts;
    const rows = all.slice(offset, offset + limit).map(contact => ({
      id: text(contact.id, 128), displayName: text(contact.displayName, 128), starred: contact.starred === true || contact.starred === 1,
      organization: text(contact.organizations?.[0]?.name, 128), ...this.changeOf(contact), hasPhone: (contact.phones || []).length > 0, hasEmail: (contact.emails || []).length > 0
    }));
    return { total: all.length, offset, returned: rows.length, truncated: offset + rows.length < all.length, rows };
  }

  /** What still has to happen in the account, as the detail pane shows it; nothing when the account has everything. */
  changeOf(contact) {
    const change = contact?.change;
    return change ? { accountChange: { status: change.status, choices: [...change.choices], text: this.store.appClient?.t?.(change.text, { account: change.account }) ?? change.text.replaceAll("{account}", change.account) } } : {};
  }

  // ---- normalization ----------------------------------------------------------------------------------------------------------
  channelList(list, kind) {
    if (list === undefined) return undefined;
    return list.map(item => {
      const value = String(item.value).trim();
      if (!value || value.length > 254 || CONTROL.test(value)) throw contractError("INVALID_COMMAND_INPUT", `Each ${kind} needs a printable value`);
      if (kind === "email" && !/^[^\s@]+@[^\s@]+$/u.test(value)) throw contractError("INVALID_COMMAND_INPUT", "Email addresses need the form name@host");
      if (kind === "phone" && digits(value).length < 3) throw contractError("INVALID_COMMAND_INPUT", "Phone numbers need at least three digits");
      return { value, ...(item.label ? { label: text(item.label, 64) } : {}) };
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
    const labelled = (list, what, max, key) => list?.map(item => {
      const value = String(item.value).trim();
      if (!value || value.length > max || CONTROL.test(what === "address" ? value.replaceAll("\n", "") : value)) throw contractError("INVALID_COMMAND_INPUT", `Each ${what} needs a printable value`);
      return { [key]: value, label: text(item.label || "other", 64) };
    });
    const addresses = labelled(input.addresses, "address", 500, "address");
    const websites = labelled(input.websites, "website", 500, "value");
    if (input.birthday && !/^(?:\d{4}|-)-\d{2}-\d{2}$/u.test(input.birthday)) throw contractError("INVALID_COMMAND_INPUT", "The birthday needs the form YYYY-MM-DD, or --MM-DD without the year");
    return { ...(addresses ? { addresses } : {}), ...(websites ? { websites } : {}), ...(input.birthday !== undefined ? { birthday: input.birthday } : {}), ...(name !== undefined ? { displayName: name } : {}), ...(phones ? { phones } : {}), ...(emails ? { emails } : {}), ...(organizations ? { organizations } : {}), ...(notes ? { notes } : {}) };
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
    const notes = Array.isArray(contact.notes) ? contact.notes.map(n => (typeof n === "string" ? n : n?.text || "")).join("\n") : String(contact.notes ?? "");
    return {
      id: text(contact.id, 128), displayName: text(contact.displayName, 128), starred: contact.starred === true || contact.starred === 1,
      phones: (contact.phones || []).slice(0, 50).map(p => ({ label: text(p.label, 64), value: text(p.value, 64) })),
      emails: (contact.emails || []).slice(0, 50).map(e => ({ label: text(e.label, 64), value: text(e.value, 254) })),
      organization: { name: text(contact.organizations?.[0]?.name, 128), title: text(contact.organizations?.[0]?.title, 128) },
      notes: text(notes, 8192), ...(notes.length > 8192 ? { notesCut: true } : {}),
      addresses: (contact.addresses || []).slice(0, 50).map(a => ({ label: text(a.label, 64), value: text(a.address, 500) })),
      websites: (contact.websites || []).slice(0, 50).map(w => ({ label: text(w.label, 64), value: text(w.value, 500) })),
      birthday: contact.birthday || null, hasPicture: Boolean(contact.photoUrl),
      ...this.changeOf(contact),
      // The entries this contact is joined from, as Linked Accounts shows them; contacts.contact.split takes one out.
      entries: (contact.sources || []).slice(0, 32).map(source => ({ rawContactId: text(source.rawContactId, 128), account: text(source.sourceName, 128), name: text(source.name, 128), takesChanges: source.takesChanges === true })),
      lists: (contact.lists || []).slice(0, 64).map(list => ({ id: text(list.id, 128), name: text(list.name, 128) }))
    };
  }

  // ---- read-only detail -------------------------------------------------------------------------------------------------------
  async readContact({ contactId }) {
    this.live();
    return this.summary(await this.requireContact(contactId));
  }

  // ---- reaching a person --------------------------------------------------------------------------------------------------------
  /** The number or address to use: the one named, which the contact has to have, else the first or preferred one. */
  valueOf(contact, list, wanted) {
    const have = contact[list] || [];
    const found = wanted === undefined ? have.find(item => item.isPrimary) || have[0] : have.find(item => item.value === wanted);
    if (!found?.value) throw contractError("TARGET_NOT_FOUND", wanted === undefined ? "This contact has nothing to use for that" : "This contact doesn't have that number or address");
    return found.value;
  }

  async openFor(contactId, list, way, wanted) {
    this.live();
    const value = this.valueOf(await this.requireContact(contactId), list, wanted);
    if (!await openLink((method, params) => this.rpc(method, params), reachUrl(way, value))) throw contractError("CONTROL_NOT_ACTIONABLE", "This can't be opened");
    return { contactId, value, opened: true };
  }

  /** As the buttons of the contact do: the other app opens with it filled in, and the person calls or sends there. */
  async reach({ contactId, way, value }) { return { ...await this.openFor(contactId, way === "email" ? "emails" : "phones", way, value), way, calledOrSent: false }; }

  openWebsite({ contactId, address }) { return this.openFor(contactId, "websites", "website", address); }

  async copyContact({ contactId, value }) {
    this.live();
    const contact = await this.requireContact(contactId);
    const values = [...(contact.phones || []), ...(contact.emails || []), ...(contact.websites || [])].map(item => item.value).concat((contact.addresses || []).map(item => item.address));
    if (value !== undefined && !values.includes(value)) throw contractError("TARGET_NOT_FOUND", "This contact doesn't have that number or address");
    const copied = value ?? contactText(contact);
    try { await navigator.clipboard.writeText(copied); }
    catch {
      const done = await this.rpc("ClipboardRpc.write", { text: copied }).catch(() => null);
      if (done?.ok !== true) throw contractError("CLIPBOARD_FAILED", "The clipboard did not take it");
    }
    return { contactId, copied: true };
  }

  // ---- list view --------------------------------------------------------------------------------------------------------------
  async setSearch({ query }) {
    const store = this.live();
    if (CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Search text must be printable");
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

  setSelection({ multiSelect, contactIds, allVisible, change = "replace" }) {
    const store = this.live();
    if (multiSelect === undefined && contactIds === undefined && allVisible === undefined) throw contractError("INVALID_COMMAND_INPUT", "Provide multiSelect, contactIds or allVisible");
    if (allVisible !== undefined && contactIds !== undefined) throw contractError("INVALID_COMMAND_INPUT", "Provide contactIds or allVisible, not both");
    const visible = new Set(store.state.contacts.map(item => item.id));
    if (allVisible !== undefined) {
      store.setSelected(allVisible ? [...visible] : [], multiSelect ?? (allVisible || store.state.isMultiSelectMode));
      return { selectedCount: store.state.selectedContactIds.size, multiSelect: store.state.isMultiSelectMode };
    }
    if (contactIds !== undefined) {
      const unique = [...new Set(contactIds)];
      const selected = store.state.selectedContactIds;
      if (unique.some(id => !visible.has(id) && !selected.has(id))) throw contractError("TARGET_NOT_FOUND", "A selected contact is not in the visible list");
      const ids = change === "add" ? [...new Set([...selected, ...unique])] : change === "remove" ? [...selected].filter(id => !unique.includes(id)) : unique;
      store.setSelected(ids, multiSelect ?? (ids.length > 0 || store.state.isMultiSelectMode));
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

  /** The picture of a file in the person's home, made small; "" takes the one chosen here out. */
  async pictureOf(picture) {
    if (picture === undefined) return {};
    if (picture === "") return { photo: "" };
    try { return { photo: await this.readPicture(picture) }; }
    catch (error) {
      this.store.log?.warn?.("A contact's picture could not be read", { error: error?.message });
      throw contractError("INVALID_COMMAND_INPUT", "This file can't be opened as a picture");
    }
  }

  async createContact(input) {
    const store = this.live();
    const payload = this.payload(input, { creating: true });
    const photo = await this.pictureOf(input.picture);
    if (input.sourceId !== undefined && !store.state.sources.some(source => source.id === input.sourceId && source.writable)) throw contractError("TARGET_NOT_FOUND", "New contacts can't be saved there");
    const created = await this.rpc("ContactsRpc.createContact", { ...payload, ...photo, ...(input.sourceId ? { sourceId: input.sourceId } : {}) });
    if (!created?.id) throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no contact id");
    await store.refreshContacts(false);
    return { contactId: created.id, expected: payload, ...(created.savedIn ? { savedIn: created.savedIn } : {}), ...this.changeOf(created) };
  }

  async updateContact({ contactId, ...fields }) {
    const store = this.live();
    const contact = await this.requireContact(contactId);
    const payload = this.payload(fields, { creating: false });
    // One organization is edited; the contact's others stay (the service takes the whole list).
    if (payload.organizations) payload.organizations = [...payload.organizations, ...(contact.organizations || []).slice(1).map(({ name, title }) => ({ name, title }))];
    const photo = await this.pictureOf(fields.picture);
    if (!Object.keys({ ...payload, ...photo }).length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one field to change");
    const updated = await this.rpc("ContactsRpc.updateContact", { contactId, ...payload, ...photo });
    await store.refreshContacts(false);
    return { contactId: updated?.id || contactId, expected: payload, ...this.changeOf(updated) };
  }

  async decideChange({ contactId, choice }) {
    const store = this.live();
    const contact = await this.requireContact(contactId);
    if (!contact.change?.choices.includes(choice)) throw contractError("CONTROL_NOT_ACTIONABLE", "This contact has nothing to decide like that");
    await this.rpc("ContactsRpc.decideChange", { contactId, choice });
    await store.refreshContacts(false);
    return { contactId, choice };
  }

  /** What an account asks as a whole, in the words the window shows. */
  questionsOf(sourceId) {
    const source = this.state.sources.find(item => item.id === sourceId);
    return (source?.questions || []).map(({ count, text: words, choices }) => {
      const params = { account: source.displayName || source.id, count };
      return { count, choices: [...choices], text: this.store.appClient?.t?.(words, params) ?? words.replace(/\{(\w+)\}/gu, (_all, name) => params[name]) };
    });
  }

  async decideSource({ sourceId, choice }) {
    const store = this.live();
    await store.refreshSources();
    if (!this.questionsOf(sourceId).some(question => question.choices.includes(choice))) throw contractError("CONTROL_NOT_ACTIONABLE", "This account has nothing to decide like that");
    const { count } = await this.rpc("ContactsRpc.decideSource", { sourceId, choice });
    await Promise.all([store.refreshSources(), store.refreshContacts(false)]);
    return { sourceId, choice, count };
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
      if ((contact.organizations?.[0]?.name ?? "") !== wantedName || (contact.organizations?.[0]?.title ?? "") !== (expected.organizations[0]?.title ?? "")) return false;
    }
    if (expected.notes !== undefined) {
      const flat = Array.isArray(contact.notes) ? contact.notes.map(n => (typeof n === "string" ? n : n?.text || "")).join("\n") : String(contact.notes ?? "");
      if (flat.trim() !== (expected.notes[0] ?? "")) return false;
    }
    const all = (list, wanted, key) => wanted === undefined || (wanted.length === (list || []).length && wanted.every(item => list.some(have => place(have[key]) === place(item[key]))));
    return all(contact.addresses, expected.addresses, "address") && all(contact.websites, expected.websites, "value")
      && (expected.birthday === undefined || (contact.birthday || "") === expected.birthday);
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

  /** Contacts that may be the same person twice, as the service finds them now. */
  async duplicates() {
    this.live();
    const { total, groups } = await this.rpc("ContactsRpc.findDuplicates", {});
    return { total, groups };
  }

  duplicateSummary({ total, groups }) {
    return { total, groups: groups.map(({ reason, contacts }) => ({ reason, contacts: contacts.map(contact => ({ id: text(contact.id, 128), displayName: text(contact.displayName, 128),
      phones: (contact.phones || []).slice(0, 3).map(p => text(p.value, 64)), emails: (contact.emails || []).slice(0, 3).map(e => text(e.value, 254)), accounts: [...new Set((contact.sources || []).map(source => text(source.sourceName, 128)))] })) })) };
  }

  /** The window for a command that opens a dialog; a dialog the person is typing in isn't taken away. */
  dialogFree(store = this.live()) {
    if (store.dialogBusy) throw contractError("DIALOG_OPEN", "The person has a dialog open in Contacts; it has to be finished or closed first");
    return store;
  }

  openEditor() {
    this.dialogFree(this.store).openEditorModal(null);   // a contact can be typed while the list still loads
    return { opened: true, created: false };
  }

  async openDuplicates() {
    const store = this.dialogFree();
    const found = await this.duplicates();
    if (!store.openDuplicatesModal(found.groups)) this.dialogFree();
    return { opened: true, total: found.total };
  }

  async keepApart({ contactIds }) {
    const store = this.live();
    if (new Set(contactIds).size < 2) throw contractError("INVALID_COMMAND_INPUT", "At least two contacts are needed");
    for (const id of contactIds) await this.requireContact(id);
    await this.rpc("ContactsRpc.keepApart", { contactIds });
    if (store.state.activeModal === "duplicates") store.openDuplicatesModal((await this.duplicates()).groups);
    return { contactIds };
  }

  /** Runs what a file is needed for; the dialog and the caller get the reason in plain words when it fails. */
  async withFile(data, otherwise, run) {
    const store = this.live();
    try { return await run(store); }
    catch (error) {
      if (error?.code === "DIALOG_OPEN") throw error;
      store.log?.warn?.("A contacts file could not be used", { code: error?.code, error: error?.message });
      const problem = FILE_PROBLEMS[error?.code] || otherwise;
      store.openFileModal({ ...data, problem });
      throw contractError("CONTROL_NOT_ACTIONABLE", problem);
    }
  }

  async openFile({ file }) {
    this.dialogFree();
    return this.withFile({ file }, "The file couldn't be read.", async (store) => {
      const found = await this.rpc("ContactsRpc.readVcardFile", { filePath: file });
      if (!store.openFileModal({ file, found })) this.dialogFree();
      return { opened: true, imported: false, new: found.new, known: found.known, unread: found.unread };
    });
  }

  importFile({ file, sourceId }) {
    return this.withFile({ file }, "The contacts couldn't be imported. Try again.", async (store) => {
      if (sourceId !== undefined && sourceId !== "source_local" && !store.state.sources.some(source => source.id === sourceId && source.writable)) throw contractError("CONTACT_SOURCE_WRITE_UNSUPPORTED", "New contacts can't be saved there");
      const result = await this.rpc("ContactsRpc.importVcardFile", { filePath: file, ...(sourceId ? { sourceId } : {}) });
      await store.refreshContacts(false);
      store.openFileModal({ file, result });
      return result;
    });
  }

  exportFile({ file, contactIds, selected, listId, replace }) {
    return this.withFile({ file, saving: true }, "The contacts couldn't be saved. Choose another place and try again.", async (store) => {
      const ids = selected ? [...store.state.selectedContactIds] : contactIds;
      const saved = await this.rpc("ContactsRpc.exportVcardFile", { filePath: file, ...(ids ? { contactIds: ids } : {}), ...(listId ? { listId } : {}), ...(replace ? { replace } : {}) });
      store.openFileModal({ file, saved });
      return saved;
    });
  }

  async splitContact({ contactId, rawContactId }) {
    const store = this.live();
    const contact = await this.requireContact(contactId);
    if ((contact.sources || []).length < 2 || !contact.sources.some(source => source.rawContactId === rawContactId)) throw contractError("CONTROL_NOT_ACTIONABLE", "That contact has no such entry to separate");
    const result = await this.rpc("ContactsRpc.splitContact", { contactId: contact.id, rawContactId });
    await store.refreshContacts(false);
    return { contactId: contact.id, rawContactId, separatedId: result?.separatedId ?? null };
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
    const present = new Set((await this.store.readAllContacts({ listId })).map(item => item.id));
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
