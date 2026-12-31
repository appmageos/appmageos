import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { ContactsStateStore } from "../ContactsStateStore.js";
import { ContactsSidebar } from "./ContactsSidebar.js";
import { ContactsListPane } from "./ContactsListPane.js";
import { ContactsQuestions } from "./ContactsQuestions.js";
import { ContactsDetailPane } from "./ContactsDetailPane.js";
import { ContactEditorModal } from "./ContactEditorModal.js";
import { ContactMergeModal } from "./ContactMergeModal.js";
import { ContactDuplicatesModal } from "./ContactDuplicatesModal.js";
import { ContactFileModal } from "./ContactFileModal.js";
import { ContactListModal } from "./ContactListModal.js";
import { ContactsModel } from "../ContactsModel.js";
import { readPaneWidth, writePaneWidth } from "../paneWidths.js";

/**
 * OsContactsApp
 * Modular Web-Native Contacts application for AppMageOS.
 * Provides instant startup, multi-component architecture, 1,500+ contact chunked rendering,
 * and unified communication channel routing.
 */
// Longer than the slowest contract command (a sync or a file, 30 s), so a settling command can never cause a failed human action.
const HUMAN_COMMAND_WAIT_MS = 35_000;

const VCARD_FILES = [".vcf", ".vcard"];

const empty = { type: "object", additionalProperties: false };
const id = { type: "string", maxLength: 128 };
const contactIds50 = { type: "array", maxItems: 50, items: id };
const contactIds200 = { type: "array", maxItems: 200, items: id };
const channel = { type: "object", properties: { value: { type: "string", maxLength: 254 }, label: { type: "string", maxLength: 64 } }, required: ["value"], additionalProperties: false };
const line = { type: "object", properties: { value: { type: "string", maxLength: 500 }, label: { type: "string", maxLength: 64 } }, required: ["value"], additionalProperties: false };
const fields = {
  displayName: { type: "string", maxLength: 128 },
  phones: { type: "array", maxItems: 50, items: channel },
  emails: { type: "array", maxItems: 50, items: channel },
  organization: { type: "object", properties: { name: { type: "string", maxLength: 128 }, title: { type: "string", maxLength: 128 } }, additionalProperties: false },
  notes: { type: "string", maxLength: 20000 },
  addresses: { type: "array", maxItems: 50, items: line },
  websites: { type: "array", maxItems: 50, items: line },
  birthday: { type: "string", maxLength: 10 },
  picture: { type: "string", maxLength: 4096 }
};

export class OsContactsApp extends OsAppShellBase {
  readContactsState = state({
    id: "contacts.state",
    description: "Read the bounded Contacts state: filters, counts, selection, refresh outcome, sources and lists. Never includes contact names, numbers or notes.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  readVisibleContacts = state({
    id: "contacts.list",
    description: "Read a bounded page (at most 50) of the visible, already filtered contact list: id, name, favorite, organization, whether it has a phone or email.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 }, offset: { type: "integer", minimum: 0, maximum: 100000 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.list(input));

  searchContacts = command({
    id: "contacts.search.set", risk: "local-write", everyday: true,
    description: "Search contacts by text (up to 128 printable characters; empty clears). Verified against an independent ContactsRpc count.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 } }, required: ["query"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input, result) => {
          const total = await this.model.independentTotal();
          return { passed: this.model.state.searchQuery === input.query && total === this.model.state.totalCount && result.total === total, total };
        }
  }, input => this.model.setSearch(input));

  filterContacts = command({
    id: "contacts.filter.set", risk: "local-write", everyday: true,
    description: "Change the visible filter: sourceId or listId (exact id, or 'all'), favorites, has-phone, has-email. Only the keys given change.",
    inputSchema: { type: "object", properties: { sourceId: id, listId: id, starred: { type: "boolean" }, hasPhone: { type: "boolean" }, hasEmail: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
          const filter = this.model.state.activeFilter;
          const applied = Object.entries(input).every(([key, value]) => filter[key] === value);
          const total = await this.model.independentTotal();
          return { passed: applied && total === this.model.state.totalCount, total };
        }
  }, input => this.model.setFilter(input));

  selectContact = command({
    id: "contacts.select", intents: ["show me someone in contacts", "open the contact", "show this contact"], risk: "local-write", everyday: true,
    description: "Open one contact in the detail pane by exact id (it must exist).",
    inputSchema: { type: "object", properties: { contactId: id }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
          const record = await this.model.fetch(input.contactId);
          return { passed: this.model.state.selectedContactId === input.contactId && record?.id === input.contactId };
        }
  }, input => this.model.select(input));

  selectContacts = command({
    id: "contacts.selection.set", risk: "local-write", everyday: true,
    description: "Set multi-select mode and/or the selection: exact contactIds (visible or selected already; at most 200) or allVisible true/false to select every visible contact or clear the selection. change says what happens with contactIds: replace (the default) selects exactly these, add and remove leave the others as they are, also those a search hides now.",
    inputSchema: { type: "object", properties: { multiSelect: { type: "boolean" }, contactIds: contactIds200, change: { type: "string", enum: ["replace", "add", "remove"] }, allVisible: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input, result) => {
          const ids = [...this.model.state.selectedContactIds];
          const visible = this.model.state.contacts.length;
          const wanted = input.contactIds || [];
          const exact = input.change === "remove" ? !wanted.some(contactId => ids.includes(contactId))
            : wanted.every(contactId => ids.includes(contactId)) && (input.contactIds === undefined || input.change === "add" || ids.length === new Set(wanted).size);
          const all = input.allVisible === undefined || (input.allVisible ? ids.length === visible : ids.length === 0);
          return { passed: ids.length === result.selectedCount && exact && all, selectedCount: ids.length };
        }
  }, input => this.model.setSelection(input));

  readContact = command({
    id: "contacts.contact.read", risk: "read",
    description: "Read one contact's bounded detail (name, phones, emails, organization, addresses, websites, birthday, notes; notesCut says that they go on after 8192 characters, so do not write them back), its lists, and entries: the entries of the accounts it is joined from, with the rawContactId that contacts.contact.split takes. By exact id, from the owning service.",
    inputSchema: { type: "object", properties: { contactId: id }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input, result) => ({ passed: result.id === input.contactId })
  }, input => this.model.readContact(input));

  reachContact = command({
    id: "contacts.contact.reach", risk: "local-write", intents: ["open a WhatsApp chat with a contact", "dial a contact's number", "start an email to a contact"],
    description: "Do what a contact's Call, WhatsApp and Send Email buttons do: open the Phone app's dial pad, a WhatsApp chat or a new email with one of the contact's numbers or addresses filled in. value is one the contact has; without it, the preferred or first one. Nothing is called or sent: the person does that there.",
    inputSchema: { type: "object", properties: { contactId: id, way: { type: "string", enum: ["call", "whatsapp", "email"] }, value: { type: "string", maxLength: 254 } }, required: ["contactId", "way"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.opened === true })
  }, input => this.model.reach(input));

  openWebsite = command({
    id: "contacts.website.open", risk: "local-write", destinations: { address: "fetch" }, intents: ["open a contact's website"],
    description: "Open a website of a contact in the Browser, as pressing it does. address is one of the websites in contacts.contact.read, exactly as it is written there.",
    inputSchema: { type: "object", properties: { contactId: id, address: { type: "string", maxLength: 500 } }, required: ["contactId", "address"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.opened === true })
  }, input => this.model.openWebsite(input));

  copyContact = command({
    id: "contacts.contact.copy", risk: "local-write", everyday: true, returns: "own", destinations: { value: "none" }, intents: ["copy a contact's phone number", "copy a contact's details"],
    description: "Copy a contact to the clipboard as text, as Copy Info does, or only one of its numbers, addresses or websites (value, exactly as in contacts.contact.read).",
    inputSchema: { type: "object", properties: { contactId: id, value: { type: "string", maxLength: 500 } }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.copied === true })
  }, input => this.model.copyContact(input));

  setFavorite = command({
    id: "contacts.favorite.set", risk: "local-write",
    description: "Star or unstar one contact; confirmed by reading the record back, not from the optimistic list.",
    inputSchema: { type: "object", properties: { contactId: id, starred: { type: "boolean" } }, required: ["contactId", "starred"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
          const record = await this.model.fetch(input.contactId);
          return { passed: Boolean(record) && (record.starred === true || record.starred === 1) === input.starred };
        }
  }, input => this.model.setFavorite(input));

  createContact = command({
    id: "contacts.contact.create", paths: { picture: "read" }, destinations: { notes: "none", "addresses[].value": "none", "websites[].value": "none" }, risk: "local-write",
    description: "Create a contact (displayName required; up to 50 phones and 50 emails; optional organization, notes, addresses, websites, birthday (YYYY-MM-DD, or --MM-DD without the year) and picture (path of a picture file in the home folder; it stays on this computer)). sourceId says where it is saved: one of `contacts sources` that is writable; without it, the one marked isDefault. savedIn in the answer says where it went, accountChange in the answer says that the account doesn't have it yet. Confirmed by reading the new record back.",
    inputSchema: { type: "object", properties: { ...fields, sourceId: id }, required: ["displayName"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetch(result.contactId), result.expected), contactId: result.contactId })
  }, input => this.model.createContact(input));

  updateContact = command({
    id: "contacts.contact.update", paths: { picture: "read" }, destinations: { notes: "none", "addresses[].value": "none", "websites[].value": "none" }, risk: "local-write",
    description: "Change fields of one contact by exact id; only the fields given change; a list given replaces the whole list. birthday is YYYY-MM-DD, or --MM-DD without the year; picture is the path of a picture file in the home folder and stays on this computer; empty takes either out. The contact changes in its account too when that takes changes (takesChanges in entries of contacts.contact.read: Google, CardDAV, Nextcloud); accountChange in the answer says that the account doesn't have it yet. In other accounts nothing changes. Confirmed by readback.",
    inputSchema: { type: "object", properties: { contactId: id, ...fields }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetch(result.contactId), result.expected), contactId: result.contactId })
  }, input => this.model.updateContact(input));

  deleteContacts = command({
    id: "contacts.contact.delete", risk: "destructive",
    description: "DESTRUCTIVE. Delete up to 50 contacts by exact id, in their accounts too when those take changes (takesChanges in entries of contacts.contact.read). In other accounts a contact stays and is only hidden here (say so); sync does not bring it back. Confirmed by the service no longer returning them.",
    inputSchema: { type: "object", properties: { contactIds: { ...contactIds50 } }, required: ["contactIds"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const gone = await Promise.all(result.contactIds.map(async contactId => !(await this.model.fetch(contactId))?.id));
          return { passed: gone.every(Boolean), deleted: gone.filter(Boolean).length };
        }
  }, input => this.model.deleteContacts(input));

  decideChange = command({
    id: "contacts.change.decide", risk: "destructive",
    description: "Answer for one contact whose change its account refused, or that was deleted in the account and changed here (accountChange in contacts.contact.read, with its choices). retry: send it again. keep: leave it as it is on this computer. restore: put it back into the account. delete: delete it here too.",
    inputSchema: { type: "object", properties: { contactId: id, choice: { type: "string", enum: ["retry", "keep", "restore", "delete"] } }, required: ["contactId", "choice"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
          const contact = await this.model.fetch(input.contactId);
          return { passed: input.choice === "delete" ? !contact?.id : Boolean(contact?.id) || input.choice === "retry", status: contact?.change?.status ?? null };
        }
  }, input => this.model.decideChange(input));

  decideSource = command({
    id: "contacts.source.decide", risk: "destructive",
    description: "Answer what an account asks about many contacts at once (questions in contacts sources). Many gone in the account: keep-here (they stay on this computer) or delete-here. Many deleted here: restore (bring them back), keep-there (only hidden here) or delete-there (delete them in the account too). Ask the person first.",
    inputSchema: { type: "object", properties: { sourceId: id, choice: { type: "string", enum: ["keep-here", "delete-here", "restore", "keep-there", "delete-there"] } }, required: ["sourceId", "choice"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => ({ passed: !this.model.questionsOf(input.sourceId).some(question => question.choices.includes(input.choice)) })
  }, input => this.model.decideSource(input));

  mergeContacts = command({
    id: "contacts.contact.merge", risk: "destructive",
    description: "DESTRUCTIVE. Merge 1-49 sources into an exact target; verify survivor identity, combined phone/email data and source redirects.", intents: ["merge these contacts", "these two contacts are the same person"],
    inputSchema: { type: "object", properties: { targetContactId: id, sourceContactIds: { ...contactIds50, maxItems: 49 } }, required: ["targetContactId", "sourceContactIds"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const target = await this.model.fetch(result.targetContactId);
          const phones = new Set((target?.phones || []).map(phone => phone.valueNormalized || phone.value));
          const emails = new Set((target?.emails || []).map(email => email.valueNormalized || String(email.value).toLowerCase()));
          const redirected = await Promise.all(result.sourceContactIds.map(id => this.model.fetch(id)));
          return { passed: target?.id === result.targetContactId && result.resultId === result.targetContactId
            && result.expectedPhones.every(phone => phones.has(phone)) && result.expectedEmails.every(email => emails.has(email))
            && redirected.every(contact => contact === null || contact?.id === result.targetContactId), contactId: target?.id ?? null };
        }
  }, input => this.model.mergeContacts(input));

  readDuplicates = command({
    id: "contacts.duplicates.read", risk: "read",
    description: "Contacts that may be the same person twice, in groups, with the reason (the same name, or one phone number or email address under names that go together). Nothing changes; join a group with contacts.contact.merge after the person agreed.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: Array.isArray(result.groups) })
  }, async () => this.model.duplicateSummary(await this.model.duplicates()));

  openDuplicates = command({
    id: "contacts.duplicates.open", risk: "local-write", intents: ["show duplicate contacts"],
    description: "Show the contacts that may be the same person twice, as File, Find Duplicates does. Nothing is joined until the person says so.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.store.getState().activeModal === "duplicates" })
  }, () => this.model.openDuplicates());

  keepApart = command({
    id: "contacts.duplicates.dismiss", risk: "local-write",
    description: "Remember that these contacts (two or more) are different people, as the person said: they are not suggested as duplicates again and a sync doesn't join them.",
    inputSchema: { type: "object", properties: { contactIds: contactIds50 }, required: ["contactIds"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
      const { groups } = await this.model.duplicates();
      return { passed: !groups.some(({ contacts }) => contacts.filter(contact => input.contactIds.includes(contact.id)).length > 1) };
    }
  }, input => this.model.keepApart(input));

  openContactsFile = command({
    id: "contacts.file.open", paths: { file: "read" }, risk: "local-write",
    description: "Open a .vcf (vCard) file, as File, Import Contacts does: the window shows how many contacts in it are new, known already or can't be read, and where they would be saved. Nothing is added until the person says so.",
    inputSchema: { type: "object", properties: { file: { type: "string", maxLength: 4096 } }, required: ["file"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.store.getState().activeModal === "vcard" })
  }, input => this.model.openFile(input));

  importContactsFile = command({
    id: "contacts.file.import", paths: { file: "read" }, risk: "local-write",
    description: "Add the contacts of a .vcf (vCard) file that aren't in Contacts yet. sourceId says where they are saved (source_local: only this computer); without it where new contacts go, which can be an online account. The answer says how many were added, were known already or can't be read, and savedIn.",
    inputSchema: { type: "object", properties: { file: { type: "string", maxLength: 4096 }, sourceId: id }, required: ["file"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input, result) => {
      const left = await this.model.rpc("ContactsRpc.readVcardFile", { filePath: input.file });
      return { passed: left.new === 0, added: result.added };
    }
  }, input => this.model.importFile(input));

  exportContactsFile = command({
    id: "contacts.file.export", loses: { replace: true }, paths: { file: "write" }, risk: "local-write",
    description: "Save contacts to a .vcf (vCard) file that other address books can read: contactIds, the selected ones (selected), those of a list (listId), else all. A file that is there already is only replaced with replace.",
    inputSchema: { type: "object", properties: { file: { type: "string", maxLength: 4096 }, contactIds: contactIds200, selected: { type: "boolean" }, listId: id, replace: { type: "boolean" } }, required: ["file"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input, result) => {
      const written = await this.model.rpc("ContactsRpc.readVcardFile", { filePath: input.file });
      return { passed: written.found === result.count, count: result.count };
    }
  }, input => this.model.exportFile(input));

  splitContact = command({
    id: "contacts.contact.split", risk: "local-write", intents: ["separate the merged contacts"],
    description: "Undo a wrong merge: take one entry (a rawContactId of entries in contacts.contact.read) out of a joined contact, so that it is a contact of its own again. Nothing is deleted.",
    inputSchema: { type: "object", properties: { contactId: id, rawContactId: id }, required: ["contactId", "rawContactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input, result) => {
      const [rest, separated] = await Promise.all([this.model.fetch(result.contactId), this.model.fetch(result.separatedId)]);
      const has = contact => (contact?.sources || []).some(source => source.rawContactId === input.rawContactId);
      return { passed: Boolean(separated) && has(separated) && !has(rest), separatedId: result.separatedId };
    }
  }, input => this.model.splitContact(input));

  createList = command({
    id: "contacts.list.create", risk: "local-write",
    description: "Create a custom contact list (name 1-64 printable characters, optional #rrggbb color and bootstrap icon).",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 64 }, color: { type: "string", maxLength: 7 }, icon: { type: "string", maxLength: 48 } }, required: ["name"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const lists = await this.model.rpc("ContactsRpc.listLists", {});
          return { passed: (Array.isArray(lists) ? lists : []).some(list => list.id === result.listId && list.name === result.name), listId: result.listId };
        }
  }, input => this.model.createList(input));

  deleteList = command({
    id: "contacts.list.delete", risk: "destructive",
    description: "Delete one custom list by exact id; contacts stay in the address book.",
    inputSchema: { type: "object", properties: { listId: id }, required: ["listId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const lists = await this.model.rpc("ContactsRpc.listLists", {});
          return { passed: !(Array.isArray(lists) ? lists : []).some(list => list.id === result.listId) };
        }
  }, input => this.model.deleteList(input));

  setListMembership = command({
    id: "contacts.list.membership.set", risk: "local-write",
    description: "Add or remove up to 50 contacts from one custom list by exact ids. Confirmed by listing the list's members.",
    inputSchema: { type: "object", properties: { listId: id, contactIds: { ...contactIds50 }, isMember: { type: "boolean" } }, required: ["listId", "contactIds", "isMember"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const present = await this.model.memberIds(result.listId, result.contactIds);
          return { passed: result.isMember ? present.length === result.contactIds.length : present.length === 0, members: present.length };
        }
  }, input => this.model.setMembership(input));

  syncContacts = command({
    id: "contacts.sync.now", risk: "outward",
    description: "Ask the service to synchronize connected address books, then re-list. Reports the per-source outcome (success, coalesced, throttled, error) and fails with SYNC_FAILED naming each failing source; a coalesced or throttled source did not actually synchronize. Remote freshness is NOT proven: it confirms only that the local aggregate was re-read.",
    inputSchema: empty,
    enabled: () => this.model.ready && !this.model.state.isSyncing,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.listRefreshOk === true && this.model.state.isSyncing === false, remoteFreshnessProven: false })
  }, () => this.model.syncNow());

  // The title bar's New contact button; the editor saves only through contacts.contact.create.
  openContactEditor = command({
    id: "contacts.editor.open", risk: "local-write",
    description: "Open the New contact editor, as the title bar's New contact button does. Creates nothing until the person saves (use contacts.contact.create to create directly).",
    inputSchema: empty,
    enabled: () => Boolean(this.store),
    verify: () => ({ passed: this.store.getState().activeModal === "editor" })
  }, () => this.model.openEditor());

  titlebarSpec() {
    const state = () => this.store?.getState?.() || {};
    return {
      title: { text: () => "Contacts" },
      center: { id: "contacts.search.set", kind: "search", command: "contacts.search.set", param: "query", placeholder: "Search people...", shortcut: "Ctrl+F",
        priority: 90, minWidth: 140, maxWidth: 320, debounceMs: 150, value: () => state().searchQuery || "" },
      trailing: [
        { id: "contacts.sync.now", kind: "button", command: "contacts.sync.now", icon: () => (state().isSyncing ? "arrow-repeat" : "arrow-clockwise"), label: "Sync Contacts", priority: 60 },
        { id: "contacts.editor.open", kind: "button", command: "contacts.editor.open", icon: "person-plus", label: "New Contact", showLabel: true, priority: 92 }
      ]
    };
  }

  /** A title-bar click waits its turn like every other human action here. */
  titlebarCommand(id, input = {}) { return this.executeCommand(id, input).then(outcome => outcome?.result ?? outcome); }

  static styles = `${OsAppShellBase.styles}
    .osa-contacts-host {
      display: flex;
      flex-direction: row;
      inline-size: 100%;
      block-size: 100%;
      background: var(--os-surface-0, var(--bs-body-bg, #141418));
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-family: var(--os-font-family, var(--app-font-ui, system-ui, -apple-system, sans-serif));
      overflow: hidden;
      position: relative;
    }

    /* Left Sidebar */
    .contacts-sidebar {
      inline-size: var(--os-sidebar-width);
      min-inline-size: var(--os-sidebar-width);
      max-inline-size: var(--os-sidebar-width);
      border-inline-end: 1px solid var(--os-border-color, var(--bs-border-color, rgba(255, 255, 255, 0.08)));
      display: flex;
      flex-direction: column;
      gap: 14px;
      overflow-y: auto;
      flex-shrink: 0;
    }

    /* Middle List Pane */
    .contacts-list-pane {
      inline-size: 340px;
      min-inline-size: 300px;
      max-inline-size: 420px;
      background: var(--os-surface-1, var(--bs-body-bg, #1c1c24));
      border-inline-end: 1px solid var(--os-border-color, var(--bs-border-color, rgba(255, 255, 255, 0.08)));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      position: relative;
      flex-shrink: 0;
    }

    /* Right Detail Pane */
    .contacts-detail-pane {
      flex: 1 1 0%;
      min-inline-size: 0;
      background: var(--os-surface-0, var(--bs-body-bg, #141418));
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }

    /* Pane Resizer */
    .pane-resizer {
      width: 4px;
      background: transparent;
      cursor: col-resize;
      transition: background var(--os-motion-duration-base);
      z-index: 50;
      position: relative;
      flex-shrink: 0;
    }
    .pane-resizer:hover,
    .pane-resizer.resizing {
      background: var(--os-accent, #6366f1);
    }

    /* Navigation & List Buttons */
    .nav-badge {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
      color: var(--os-text-secondary, #94a3b8);
    }
    .nav-item-btn.active .nav-badge {
      background: var(--os-accent, #6366f1);
      color: var(--os-on-color);
    }

    /* Contact Item Cards */
    .contact-item-card {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.04));
      border-inline-start: 3px solid transparent;
      color: var(--os-text-primary, #ffffff);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      box-sizing: border-box;
    }
    .contact-item-card:hover {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
    }
    .contact-item-card.selected {
      background: color-mix(in srgb, var(--os-accent, #6366f1) 18%, transparent);
      border-inline-start-color: var(--os-accent, #6366f1);
    }

    /* Modals & Overlays */
    .osa-modal-backdrop {
      position: fixed;
      inset: 0;
      background: color-mix(in srgb, var(--os-scrim-color) 65%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      backdrop-filter: blur(12px);
      padding: 20px;
    }

    .spin-animation {
      animation: spin 1s linear infinite;
    }
    /* A failed load or action is shown, never only logged (docs/usage.md, Expected behaviour). */
    .contacts-notice {
      position: absolute; inset-block-end: 16px; inset-inline: 0; margin-inline: auto; inline-size: fit-content; max-inline-size: calc(100% - 32px);
      padding: 8px 14px; border-radius: var(--os-radius-sm, 8px); background: var(--os-surface-overlay, #181822); color: var(--os-text-primary, #fff);
      border: 1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-inline-start: 3px solid var(--os-danger, #c42b1c);
      font-size: var(--os-text-sm, 13px); z-index: 10000; box-shadow: var(--os-shadow-lg, 0 6px 20px rgba(0,0,0,0.3));
    }
    .contacts-question {
      padding: 10px 14px; background: color-mix(in srgb, var(--os-warning, #f59e0b) 14%, var(--os-surface-1, #1c1c24));
      border-block-end: 1px solid var(--os-border-color, rgba(255,255,255,0.08)); font-size: var(--os-text-sm, 13px); line-height: 1.4;
    }
    .contacts-question-choices { display: flex; flex-wrap: wrap; gap: 6px; margin-block-start: 8px; }
    .contacts-question-choices button {
      padding: 5px 10px; border-radius: var(--os-radius-sm, 8px); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15));
      background: var(--os-surface-2, rgba(255,255,255,0.08)); color: var(--os-text-primary, #fff); font-size: var(--os-text-xs, 12px); cursor: pointer;
    }
    .contacts-question-choices button:hover { background: color-mix(in srgb, var(--os-accent, #6366f1) 24%, var(--os-surface-2, transparent)); }
    .contacts-question-choices button:active { transform: scale(0.98); }
    .contacts-question-choices button:disabled { opacity: 0.5; }
    .contacts-duplicate { padding: 12px 14px; border: 1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius: var(--os-radius-sm, 8px); background: var(--os-surface-2, rgba(255,255,255,0.04)); }
    .contacts-duplicate-person { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-block-start: 6px; font-size: var(--os-text-sm, 13px); overflow-wrap: anywhere; }
    .contacts-duplicate-person span { color: var(--os-text-secondary, #94a3b8); }
    .contacts-notice[hidden] { display: none; }
    @keyframes spin {
      100% { transform: rotate(360deg); }
    }
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Contacts",
      title: "Contacts",
      tabsEnabled: false,
      titlebar: (app) => app.titlebarSpec(),
      menuEnabled: true,
      ...config
    });
    this.store = config.store || new ContactsStateStore(this.appClient);
    this.model = new ContactsModel({ store: this.store, isLive: () => !this.destroyed });
    this.store.setExecutor((id, input) => this.executeCommand(id, input));
    this.sidebar = null;
    this.listPane = null;
    this.detailPane = null;
    this.editorModal = null;
    this.mergeModal = null;
    this.duplicatesModal = null;
    this.fileModal = null;
    this.listModal = null;
    this.destroyed = false;
    this.applyStyles("OsContactsApp-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Contacts"));

    // Base lifecycle mounted the component's helpers before panes and menus.
    this.commands = this.applicationContract;

    this.setMenuModel([
      {
        label: "File",
        items: [
          { label: "New Contact", shortcut: "Ctrl+N", action: () => this.store?.openEditorModal(null) },
          { label: "Find Duplicates", commandId: "contacts.duplicates.open" },
          { separator: true },
          { label: "Import Contacts...", action: () => this.chooseImport() },
          { label: "Export Contacts...", action: () => this.chooseExport() },
          { separator: true },
          { label: "Sync Contacts", shortcut: "F5", commandId: "contacts.sync.now" },
          { separator: true },
          { label: "Close Window", action: () => this.closeWindow() }
        ]
      },
      {
        label: "Edit",
        items: [
          { label: "Select All", shortcut: "Ctrl+A", commandId: "contacts.selection.set", commandInput: { multiSelect: true, allVisible: true } },
          { label: "Clear Selection", commandId: "contacts.selection.set", commandInput: { multiSelect: false, allVisible: false } }
        ]
      },
      {
        label: "View",
        items: [
          { label: "Filter: Favorites", commandId: "contacts.filter.set", commandInput: { starred: true } },
          { label: "Filter: All", commandId: "contacts.filter.set", commandInput: { sourceId: "all", listId: "all", starred: false, hasPhone: false, hasEmail: false } }
        ]
      }
    ]);

    // Workspace Container
    const workspace = this.el("div", "osa-contacts-host");
    this.workspaceHost.appendChild(workspace);

    // Child components share the store created above.
    this.sidebar = new ContactsSidebar(this.store);
    this.listPane = await this.initializeChild(new ContactsListPane(this.store));
    this.questions = new ContactsQuestions(this.store, (key, params) => this.t(key, params));
    this.listPane.container.prepend(this.questions.container);
    this.detailPane = new ContactsDetailPane(this.store);
    this.editorModal = new ContactEditorModal(this.store, this.appClient, { choosePicture: () => this.showFileSelectorDialog("open-file", [".png", ".jpg", ".jpeg", ".webp"], { title: this.t("Choose Picture") }) });
    this.mergeModal = new ContactMergeModal(this.store);
    this.duplicatesModal = new ContactDuplicatesModal(this.store, (key, params) => this.t(key, params));
    this.fileModal = new ContactFileModal(this.store, (key, params) => this.t(key, params));
    this.listModal = new ContactListModal(this.store);

    // Saved widths from localStorage
    const savedSidebarWidth = readPaneWidth(globalThis.localStorage, "appmage.contacts.sidebarWidth", 240, 180, 320);
    const savedListWidth = readPaneWidth(globalThis.localStorage, "appmage.contacts.listWidth", 340, 260, 500);

    this.sidebar.container.style.width = `${savedSidebarWidth}px`;
    this.sidebar.container.style.flex = `0 0 ${savedSidebarWidth}px`;

    this.listPane.container.style.width = `${savedListWidth}px`;
    this.listPane.container.style.flex = `0 0 ${savedListWidth}px`;

    this.detailPane.container.style.flex = "1 1 0%";

    // Pane Resizers
    const resizer1 = this.el("div", "pane-resizer");
    resizer1.setAttribute("data-resizer", "sidebar");

    const resizer2 = this.el("div", "pane-resizer");
    resizer2.setAttribute("data-resizer", "list");
    // On a phone the groups become a drawer and the list and the contact show one at a time.
    resizer1.setAttribute("data-os-adaptive", "splitter");
    resizer2.setAttribute("data-os-adaptive", "splitter");
    this.listPane.container.setAttribute("data-os-adaptive", "list");
    this.listPane.container.setAttribute("data-os-open-items", ".contact-item-card");
    this.detailPane.container.setAttribute("data-os-adaptive", "detail");

    this._setupResizer(resizer1, this.sidebar.container, "appmage.contacts.sidebarWidth", 180, 320);
    this._setupResizer(resizer2, this.listPane.container, "appmage.contacts.listWidth", 260, 500);

    workspace.appendChild(this.sidebar.container);
    workspace.appendChild(resizer1);
    workspace.appendChild(this.listPane.container);
    workspace.appendChild(resizer2);
    workspace.appendChild(this.detailPane.container);

    // Mount Modals
    workspace.appendChild(this.editorModal.container);
    workspace.appendChild(this.mergeModal.container);
    workspace.appendChild(this.duplicatesModal.container);
    workspace.appendChild(this.fileModal.container);
    workspace.appendChild(this.listModal.container);

    // One notice for load failures (kept until the next good load) and failed actions (a few seconds).
    this.noticeEl = this.el("div", "contacts-notice");
    this.noticeEl.setAttribute("role", "alert");
    this.noticeEl.setAttribute("data-i18n-skip", "");
    this.noticeEl.hidden = true;
    workspace.appendChild(this.noticeEl);
    this._unsubscribeNotice = this.store.subscribe(state => this._renderNotice(state));

    // Immediately dismiss the GTK "Opening application..." shell loader overlay
    try {
      window.webkit?.messageHandlers?.loader?.postMessage(JSON.stringify({ action: "hide" }));
    } catch {}

    // Keyboard Shortcuts
    this._bindShortcuts();

    // Support deep-linking via app:open-tab socket events or initial URL parameters
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openTabSocket = socket;
      this._openTabHandler = (data) => {
        if (data?.appId !== "org.appmage.Contacts") return;
        if (data.contactId) this.store.run("contacts.select", { contactId: data.contactId });
        if (data.filePath) void this.openFile(data.filePath);
      };
      socket.on("app:open-tab", this._openTabHandler);
    }

    const initialContactId = this.launchParameter("contactId");

    // Async Background Data Loading (Zero Startup Lag!)
    this.store.loadInitialData().then(() => {
      if (initialContactId) {
        this.store.run("contacts.select", { contactId: initialContactId });
      }
      if (this.launchIntent.file) void this.openFile(this.launchIntent.file);
    });
  }

  /** The dialog says what went wrong, so nothing is thrown at the person here. */
  async openFile(file) {
    const { activeModal, modalData } = this.store.getState();
    if (activeModal === "vcard" && modalData.file === file && modalData.found) return;   // a fresh window can be told twice
    await this.executeCommand("contacts.file.open", { file }).catch(error => { if (error?.code === "DIALOG_OPEN") this.store.showFailure(this.store.wordsFor(null, error)); });
  }

  async chooseImport() {
    const file = await this.showFileSelectorDialog("open-file", VCARD_FILES, { title: this.t("Import Contacts") });
    if (file) await this.openFile(file);
  }

  /** The selected contacts, or all of them. */
  async chooseExport() {
    const selected = this.store.getState().selectedContactIds.size > 0;
    const file = await this.showFileSelectorDialog("save-file", VCARD_FILES, { suggestedName: `${this.t("Contacts")}.vcf`, defaultExtension: ".vcf", title: this.t("Export Contacts") });
    if (file) await this.executeCommand("contacts.file.export", { file, replace: true, ...(selected ? { selected } : {}) }).catch(() => {});   // the file picker asked before replacing
  }

  /** The notice text for a state: a failed list load first, then a fresh failed action; "" when there is nothing to report. */
  static noticeText(state, t, { freshError }) {
    if (state.lastRefresh?.ok === false) return t("Contacts could not be loaded. Try again in a moment.");
    if (freshError && state.error) return state.error;
    return "";
  }

  _renderNotice(state) {
    if (!this.noticeEl) return;
    if (state.error && state.errorAt && state.errorAt !== this._shownErrorAt) {
      this._shownErrorAt = state.errorAt;
      this._errorVisibleUntil = Date.now() + 6000;
      clearTimeout(this._noticeTimer);
      this._noticeTimer = setTimeout(() => { if (!this.destroyed) this._renderNotice(this.store.state); }, 6100);
    }
    const text = OsContactsApp.noticeText(state, (key, vars) => this.t(key, vars), { freshError: Date.now() < (this._errorVisibleUntil || 0) });
    this.noticeEl.textContent = text;
    this.noticeEl.hidden = !text;
  }

  _setupResizer(resizerEl, paneEl, storageKey, minWidth, maxWidth) {
    let startX = 0;
    let startWidth = 0;

    const onMouseMove = (e) => {
      const dx = e.clientX - startX;
      const newWidth = Math.max(minWidth, Math.min(maxWidth, startWidth + dx));
      paneEl.style.width = `${newWidth}px`;
      paneEl.style.flex = `0 0 ${newWidth}px`;
      writePaneWidth(globalThis.localStorage, storageKey, newWidth);
    };

    const onMouseUp = () => {
      resizerEl.classList.remove("resizing");
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };

    resizerEl.addEventListener("mousedown", (e) => {
      startX = e.clientX;
      startWidth = paneEl.offsetWidth;
      resizerEl.classList.add("resizing");
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    });
  }

  /**
   * Run one contract command for a human action. Human actions are serialized in arrival order: the contract runs one
   * command at a time and a long one (contacts.sync.now) keeps it busy, so a click that lands meanwhile waits its turn instead of
   * failing after a short retry window. Real failures are still rethrown to the caller; a failure does not block the ones behind it.
   */
  executeCommand(id, input = {}) {
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.executeCommandNow(id, input));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  async executeCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) throw Object.assign(new Error("The Contacts window was closed"), { code: "STALE_TARGET" });
      try { return await (this.applicationContract || this.commands).execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        throw error;
      }
    }
  }

  _bindShortcuts() {
    this._keydownHandler = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        this.store?.openEditorModal(null);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        this.titlebar?.openSearch();
      } else if (e.key === "F5") {
        e.preventDefault();
        this.store?.run("contacts.sync.now");
      } else if (e.key === "Escape") {
        this.store?.closeModal();
      }
    };
    window.addEventListener("keydown", this._keydownHandler);
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this._noticeTimer);
    this._unsubscribeNotice?.();
    if (this._keydownHandler) window.removeEventListener("keydown", this._keydownHandler);
    if (this._openTabSocket && this._openTabHandler) this._openTabSocket.off?.("app:open-tab", this._openTabHandler);
    this.sidebar?.destroy?.();
    // The shared parent lifecycle owns the managed list pane.
    this.questions?.destroy();
    this.detailPane?.destroy?.();
    this.editorModal?.destroy?.();
    this.mergeModal?.destroy?.();
    this.duplicatesModal?.destroy();
    this.fileModal?.destroy();
    this.listModal?.destroy?.();
    this.model?.dispose();
    this.store?.dispose();
    super.destroy();
  }
}
