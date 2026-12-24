import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { ContactsStateStore } from "../ContactsStateStore.js";
import { ContactsSidebar } from "./ContactsSidebar.js";
import { ContactsListPane } from "./ContactsListPane.js";
import { ContactsDetailPane } from "./ContactsDetailPane.js";
import { ContactEditorModal } from "./ContactEditorModal.js";
import { ContactMergeModal } from "./ContactMergeModal.js";
import { ContactListModal } from "./ContactListModal.js";
import { ContactsModel } from "../ContactsModel.js";
import { readPaneWidth, writePaneWidth } from "../paneWidths.js";

/**
 * OsContactsApp
 * Modular Web-Native Contacts application for AppMageOS.
 * Provides instant startup, multi-component architecture, 1,500+ contact chunked rendering,
 * and unified communication channel routing.
 */
// Longer than the slowest contract command, so a settling command can never cause a failed human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;

const empty = { type: "object", additionalProperties: false };
const id = { type: "string", maxLength: 128 };
const contactIds10 = { type: "array", maxItems: 10, items: id };
const contactIds50 = { type: "array", maxItems: 50, items: id };
const contactIds200 = { type: "array", maxItems: 200, items: id };
const channel = { type: "object", properties: { value: { type: "string", maxLength: 254 }, label: { type: "string", maxLength: 16 } }, required: ["value"], additionalProperties: false };
const fields = {
  displayName: { type: "string", maxLength: 128 },
  phones: { type: "array", maxItems: 10, items: channel },
  emails: { type: "array", maxItems: 10, items: channel },
  organization: { type: "object", properties: { name: { type: "string", maxLength: 128 }, title: { type: "string", maxLength: 128 } }, additionalProperties: false },
  notes: { type: "string", maxLength: 2048 }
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
    id: "contacts.search.set", risk: "local-write",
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
    id: "contacts.filter.set", risk: "local-write",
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
    id: "contacts.select", risk: "local-write",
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
    id: "contacts.selection.set", risk: "local-write",
    description: "Set multi-select mode and/or the selection: exact contactIds (in the visible list; at most 200) or allVisible true/false to select or clear every visible contact.",
    inputSchema: { type: "object", properties: { multiSelect: { type: "boolean" }, contactIds: contactIds200, allVisible: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input, result) => {
          const ids = [...this.model.state.selectedContactIds];
          const visible = this.model.state.contacts.length;
          const exact = input.contactIds === undefined || (input.contactIds.every(contactId => ids.includes(contactId)) && ids.length === new Set(input.contactIds).size);
          const all = input.allVisible === undefined || (input.allVisible ? ids.length === visible : ids.length === 0);
          return { passed: ids.length === result.selectedCount && exact && all, selectedCount: ids.length };
        }
  }, input => this.model.setSelection(input));

  readContact = command({
    id: "contacts.contact.read", risk: "read",
    description: "Read one contact's bounded detail (name, phones, emails, organization, notes up to 1024 characters) by exact id from the owning service.",
    inputSchema: { type: "object", properties: { contactId: id }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input, result) => ({ passed: result.id === input.contactId })
  }, input => this.model.readContact(input));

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
    id: "contacts.contact.create", destinations: { notes: "none" }, risk: "local-write",
    description: "Create a local contact (displayName required; up to 10 phones and 10 emails; optional organization and notes). Confirmed by reading the new record back.",
    inputSchema: { type: "object", properties: fields, required: ["displayName"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetch(result.contactId), result.expected), contactId: result.contactId })
  }, input => this.model.createContact(input));

  updateContact = command({
    id: "contacts.contact.update", destinations: { notes: "none" }, risk: "local-write",
    description: "Change fields of one contact by exact id; only the fields given change. Writes the local record only. Confirmed by readback.",
    inputSchema: { type: "object", properties: { contactId: id, ...fields }, required: ["contactId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetch(result.contactId), result.expected), contactId: result.contactId })
  }, input => this.model.updateContact(input));

  deleteContacts = command({
    id: "contacts.contact.delete", risk: "destructive",
    description: "DESTRUCTIVE. Delete up to 50 contacts by exact id, on this computer only: a synced contact stays in its account (say so), and sync does not bring it back here. Confirmed by the service no longer returning them.",
    inputSchema: { type: "object", properties: { contactIds: { ...contactIds50 } }, required: ["contactIds"], additionalProperties: false },
    enabled: () => this.model.ready && this.model.state.contacts.length > 0,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const gone = await Promise.all(result.contactIds.map(async contactId => !(await this.model.fetch(contactId))?.id));
          return { passed: gone.every(Boolean), deleted: gone.filter(Boolean).length };
        }
  }, input => this.model.deleteContacts(input));

  mergeContacts = command({
    id: "contacts.contact.merge", risk: "destructive",
    description: "DESTRUCTIVE. Merge 1-10 sources into an exact target; verify survivor identity, combined phone/email data and source redirects.",
    inputSchema: { type: "object", properties: { targetContactId: id, sourceContactIds: { ...contactIds10 } }, required: ["targetContactId", "sourceContactIds"], additionalProperties: false },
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
    enabled: () => this.model.ready && this.model.state.lists.length > 0,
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
    enabled: () => this.model.ready && this.model.state.lists.length > 0,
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
  }, () => { this.store.openEditorModal(null); return { opened: true, created: false }; });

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
      font-size: var(--os-text-sm, 13px); z-index: 50; box-shadow: 0 6px 20px rgba(0,0,0,0.3);
    }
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
          { label: "Sync Contacts", shortcut: "F5", commandId: "contacts.sync.now" },
          { separator: true },
          { label: "Close Window", action: () => window.AppMageWindow?.control("close") || window.close?.() }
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
          { label: "Filter: All", commandId: "contacts.filter.set", commandInput: { sourceId: "all", listId: "all", starred: false } }
        ]
      }
    ]);

    // Workspace Container
    const workspace = this.el("div", "osa-contacts-host");
    this.workspaceHost.appendChild(workspace);

    // Child components share the store created above.
    this.sidebar = new ContactsSidebar(this.store);
    this.listPane = await this.initializeChild(new ContactsListPane(this.store));
    this.detailPane = new ContactsDetailPane(this.store);
    this.editorModal = new ContactEditorModal(this.store, this.appClient);
    this.mergeModal = new ContactMergeModal(this.store);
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
        if (data?.appId === "org.appmage.Contacts" && data?.contactId) {
          this.store.run("contacts.select", { contactId: data.contactId });
        }
      };
      socket.on("app:open-tab", this._openTabHandler);
    }

    const initialContactId = this.launchParameter("contactId");

    // Async Background Data Loading (Zero Startup Lag!)
    this.store.loadInitialData().then(() => {
      if (initialContactId) {
        this.store.run("contacts.select", { contactId: initialContactId });
      }
    });
  }

  /** The notice text for a state: a failed list load first, then a fresh failed action; "" when there is nothing to report. */
  static noticeText(state, t, { freshError }) {
    if (state.lastRefresh?.ok === false) return t("Contacts could not be loaded: {reason}", { reason: state.lastRefresh.error || "" });
    if (freshError && state.error) return t("Something went wrong: {reason}", { reason: state.error });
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
    this.detailPane?.destroy?.();
    this.editorModal?.destroy?.();
    this.mergeModal?.destroy?.();
    this.listModal?.destroy?.();
    this.model?.dispose();
    this.store?.dispose();
    super.destroy();
  }
}
