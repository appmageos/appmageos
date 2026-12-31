import { failureWords, syncFailureWords } from "./failureWords.js";

/**
 * ContactsStateStore
 * Central reactive state store for the AppMageOS Contacts application.
 * Manages contacts aggregation, filtering, search, multi-selection, lists, sources,
 * and RPC interactions.
 */

export class ContactsStateStore {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} }); }
  constructor(appClient) {
    this.appClient = appClient;
    this.state = {
      contacts: [],
      totalCount: 0,
      totalAllCount: 0,
      totalStarredCount: 0,
      selectedContactId: null,
      selectedContact: null,
      selectedContactIds: new Set(),
      sources: [],
      lists: [],
      activeFilter: {
        sourceId: "all",
        listId: "all",
        starred: false,
        hasPhone: false,
        hasEmail: false
      },
      searchQuery: "",
      isMultiSelectMode: false,
      isLoading: false,
      isSyncing: false,
      loaded: false,
      // Outcome of the last owning-RPC list refresh. An RPC failure is recorded here instead of being shown as an empty list.
      lastRefresh: { at: null, ok: null, error: null },
      lastSync: null,
      activeModal: null, // "editor" | "merge" | "duplicates" | "vcard" | "list" | "confirm" | null
      modalData: null,
      error: null
    };
    this.subscribers = new Set();
    this._initSocket();
  }

  _initSocket() {
    const socket = this.appClient?.socket || 
      (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._socket = socket;
      this._onContactsChanged = () => { this.refreshContacts(false); this.refreshSources(); this.refreshLists(); };
      this._onAccountsChanged = () => { this.refreshSources(); };
      socket.on("contacts-changed", this._onContactsChanged);
      socket.on("online-accounts-changed", this._onAccountsChanged);
    }
  }

  /** Release the socket listeners and timers this store owns; the window calls this from destroy(). */
  dispose() {
    this._socket?.off?.("contacts-changed", this._onContactsChanged);
    this._socket?.off?.("online-accounts-changed", this._onAccountsChanged);
    this.subscribers.clear();
    this.disposed = true;
  }

  /** The exact ContactsRpc.listContacts filter the visible list is built from. */
  currentFilterOptions() {
    const filterOptions = { search: this.state.searchQuery, sort: "name" };
    const { starred, hasPhone, hasEmail, listId, sourceId } = this.state.activeFilter;
    if (starred) filterOptions.starred = true;
    if (hasPhone) filterOptions.hasPhone = true;
    if (hasEmail) filterOptions.hasEmail = true;
    if (listId && listId !== "all") filterOptions.listId = listId;
    if (sourceId && sourceId !== "all") filterOptions.sourceId = sourceId;
    return filterOptions;
  }

  /** The window injects its shared command executor; every pane runs user actions through it. */
  setExecutor(execute) { this._execute = execute; }

  execute(commandId, input = {}) {
    if (typeof this._execute !== "function") return Promise.reject(Object.assign(new Error("Contacts commands are not attached"), { code: "TARGET_NOT_READY" }));
    return this._execute(commandId, input);
  }

  t(key, params) { return this.appClient?.t?.(key, params) ?? key.replace(/\{(\w+)\}/gu, (whole, name) => params?.[name] ?? whole); }

  /** The window's notice for something that failed, in words a person can use. */
  showFailure(words) { this.setState({ error: words, errorAt: Date.now() }); }

  /** The sentence for a failed command. */
  wordsFor(commandId, error) { return commandId === "contacts.sync.now" && error?.code !== "COMMAND_BUSY" ? syncFailureWords(this.state, (key, params) => this.t(key, params)) : this.t(failureWords(error)); }

  /** Fire-and-forget form for event handlers: failures are logged and recorded, never thrown into the DOM event. */
  run(commandId, input = {}) {
    return this.execute(commandId, input).catch(err => {
      this.log.warn("Contacts command failed", { commandId, code: err.code, message: err.message });
      this.showFailure(this.wordsFor(commandId, err));
      return null;
    });
  }

  subscribe(callback) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  notify() {
    for (const sub of this.subscribers) {
      try {
        sub(this.state);
      } catch (err) {
        this.log.error("Subscriber error:", err);
      }
    }
  }

  setState(partial) {
    this.state = { ...this.state, ...partial };
    this.notify();
  }

  getState() {
    return this.state;
  }

  rpc(method, args = {}) {
    if (typeof this.appClient?.rpc === "function") {
      return this.appClient.rpc(method, args);
    }
    if (typeof this.appClient?.rpcClient?.call === "function") {
      return this.appClient.rpcClient.call(method, args);
    }
    if (typeof this.appClient?.callRpc === "function") {
      return this.appClient.callRpc(method, args);
    }
    throw new Error(`RPC client not available for ${method}`);
  }

  /**
   * Loads initial data asynchronously without blocking window rendering.
   */
  async loadInitialData() {
    this.setState({ isLoading: true });
    try {
      await Promise.all([
        this.refreshSources(),
        this.refreshLists(),
        this.refreshCounts(),
        this.refreshContacts(true)
      ]);
    } catch (err) {
      this.log.warn("loadInitialData warning:", err.message);
    } finally {
      this.setState({ isLoading: false, loaded: true });
    }
  }

  async refreshCounts() {
    try {
      const [allRes, starRes] = await Promise.all([
        this.rpc("ContactsRpc.listContacts", { countOnly: true }),
        this.rpc("ContactsRpc.listContacts", { starred: true, countOnly: true })
      ]);
      this.setState({ totalAllCount: allRes?.total ?? this.state.totalAllCount, totalStarredCount: starRes?.total ?? this.state.totalStarredCount });
    } catch (err) {
      this.log.warn("Contacts could not be counted", { message: err.message });   // the last known numbers stay
    }
  }

  async refreshSources() {
    try {
      // A failed read keeps what the sidebar showed instead of emptying it (docs/usage.md, Reading the address book).
      const res = await this.rpc("ContactsRpc.listSources", {});
      if (Array.isArray(res)) this.setState({ sources: res });
    } catch (err) {
      this.log.warn("listSources failed:", err.message);
    }
  }

  async refreshLists() {
    try {
      const res = await this.rpc("ContactsRpc.listLists", {});
      if (Array.isArray(res)) this.setState({ lists: res });
    } catch (err) {
      this.log.warn("listLists failed:", err.message);
    }
  }

  /** Every contact of the current filter: the service answers a page at a time. */
  async readAllContacts(options) {
    const byId = new Map();
    for (let offset = 0, total = 1; offset < total;) {
      const page = await this.rpc("ContactsRpc.listContacts", offset ? { ...options, offset } : options);
      const contacts = page?.contacts || [];
      for (const contact of contacts) byId.set(contact.id, contact);
      if (!contacts.length) break;
      offset += contacts.length;
      total = Number(page.total) || 0;
    }
    return [...byId.values()];
  }

  async refreshContacts(setInitialSelection = false) {
    const turn = this._refreshTurn = (this._refreshTurn || 0) + 1;
    try {
      const contacts = await this.readAllContacts(this.currentFilterOptions());
      if (turn !== this._refreshTurn) return;   // a later search or filter has its own answer
      const totalCount = contacts.length;

      let selectedContactId = this.state.selectedContactId;
      let selectedContact = this.state.selectedContact;

      if (setInitialSelection || !selectedContactId || !contacts.some(c => c.id === selectedContactId)) {
        if (contacts.length > 0) {
          selectedContactId = contacts[0].id;
          selectedContact = contacts[0];
        } else {
          selectedContactId = null;
          selectedContact = null;
        }
      } else {
        selectedContact = contacts.find(c => c.id === selectedContactId) || selectedContact;
      }

      const isNoFilter = !this.state.searchQuery &&
        this.state.activeFilter.sourceId === "all" &&
        this.state.activeFilter.listId === "all" &&
        !this.state.activeFilter.starred &&
        !this.state.activeFilter.hasPhone &&
        !this.state.activeFilter.hasEmail;

      const totalAllCount = isNoFilter ? totalCount : this.state.totalAllCount;
      // The whole address book was read: who isn't in it any more isn't selected any more either.
      const everybody = isNoFilter && new Set(contacts.map(contact => contact.id));
      const selectedContactIds = everybody ? new Set([...this.state.selectedContactIds].filter(id => everybody.has(id))) : this.state.selectedContactIds;

      this.setState({
        contacts,
        totalCount,
        totalAllCount,
        selectedContactId,
        selectedContact,
        selectedContactIds,
        lastRefresh: { at: Date.now(), ok: true, error: null }
      });
      // Not a new search or filter but a change of the address book: how many there are may have changed too.
      if (!setInitialSelection) await this.refreshCounts();
    } catch (err) {
      if (turn !== this._refreshTurn) return;
      this.log.warn("listContacts failed:", err.message);
      // Keep the previous list: an RPC failure must not look like "no contacts match".
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
  }

  /** The records of these contacts, also of selected ones that the current search hides. */
  contactsOf(ids) {
    const shown = new Map(this.state.contacts.map(contact => [contact.id, contact]));
    return ids.map(id => shown.get(id) || this._selected?.get(id) || { id });
  }

  /** Selects exactly these contacts. Their records are kept: a search for the next person hides the ones selected before. */
  setSelected(ids, isMultiSelectMode) {
    this._selected = new Map(this.contactsOf(ids).map(contact => [contact.id, contact]));
    this.setState({ selectedContactIds: new Set(ids), isMultiSelectMode });
  }

  setActiveFilter(filterPartial) {
    const activeFilter = { ...this.state.activeFilter, ...filterPartial };
    this.setState({ activeFilter });
    return this.refreshContacts(true);
  }

  selectContact(contactId) {
    if (this.state.selectedContactId === contactId && this.state.selectedContact) {
      return Promise.resolve();
    }
    const contact = this.state.contacts.find(c => c.id === contactId) || null;
    this.setState({
      selectedContactId: contactId,
      selectedContact: contact
    });

    // Fetch the full record; callers that need to know it arrived (the contract command) await the returned promise.
    if (!contactId) return Promise.resolve();
    return this.rpc("ContactsRpc.getContact", { contactId }).then(fullContact => {
      if (fullContact && this.state.selectedContactId === contactId) {
        this.setState({ selectedContact: fullContact });
      }
    }).catch(err => { this.log.warn("getContact failed:", err.message); });
  }

  clearSelection() {
    this.setState({
      selectedContactIds: new Set(),
      isMultiSelectMode: false
    });
  }

  async syncNow() {
    this.setState({ isSyncing: true, lastSync: null });
    try {
      const result = await this.rpc("ContactsRpc.syncNow", {});
      // Per-source outcomes from the service are kept (bounded) instead of being reduced to one boolean.
      const results = (Array.isArray(result?.results) ? result.results : []).slice(0, 32).map(item => ({
        sourceId: String(item?.sourceId ?? "").slice(0, 128), success: item?.success === true, coalesced: item?.coalesced === true, throttled: item?.throttled === true,
        error: item?.error ? String(item.error).slice(0, 200) : (item?.message ? String(item.message).slice(0, 200) : null)
      }));
      this.setState({ lastSync: { success: result?.success === true, results } });
      // Sources that did synchronize may have changed the local book even when another one failed, so re-read before reporting.
      await Promise.all([this.refreshSources(), this.refreshLists(), this.refreshContacts(false)]);
      if (result?.success !== true) {
        const failed = results.filter(item => !item.success);
        // The aggregate may carry no text for a provider that failed inside its own sync; the source record keeps the last error.
        const reason = item => item.error || String(this.state.sources?.find?.(source => source.id === item.sourceId)?.lastError ?? "").slice(0, 200) || "failed";
        const detail = failed.length ? failed.map(item => `${item.sourceId}: ${reason(item)}`).join("; ") : String(result?.reason || result?.message || "no result from the service");
        throw Object.assign(new Error(`Contacts synchronization failed (${detail})`.slice(0, 300)), { code: "SYNC_FAILED" });
      }
    } catch (err) {
      this.log.warn("syncNow error:", err.message);
      throw err;
    } finally {
      this.setState({ isSyncing: false });
    }
  }

  /** A person is typing in the open dialog, or was asked something: nothing else takes its place. */
  get dialogBusy() { return ["editor", "list", "confirm"].includes(this.state.activeModal); }

  /** Opens a dialog unless that would throw away what is being typed; says whether it did. */
  openModal(activeModal, modalData) {
    if (this.dialogBusy) return false;
    this._dialog = {};
    this.setState({ activeModal, modalData });
    return true;
  }

  openEditorModal(contact = null) { return this.openModal("editor", contact ? JSON.parse(JSON.stringify(contact)) : null); }

  /** `candidates`: the contacts themselves, when the list may not show them; `thenDuplicates`: go back to the duplicates afterwards. */
  openMergeModal(candidateIds = [], { candidates = null, thenDuplicates = false } = {}) {
    return this.openModal("merge", { candidateIds, candidates, thenDuplicates });
  }

  openFileModal(data) { return this.openModal("vcard", data); }

  openDuplicatesModal(groups) {
    return this.openModal("duplicates", { groups });
  }

  openListModal(list = null) {
    return this.openModal("list", list ? JSON.parse(JSON.stringify(list)) : null);
  }

  openConfirmModal(options) {
    return this.openModal("confirm", options);
  }

  /** The dialog that is open now. Work begun in it closes only this one when it ends: closeModal(dialog). */
  get dialog() { return this._dialog; }

  /** @returns {boolean} false when it isn't open any more: the person closed it, and may be typing in another */
  closeModal(dialog = this._dialog) {
    if (dialog !== this._dialog) return false;
    this._dialog = null;
    this.setState({
      activeModal: null,
      modalData: null
    });
    return true;
  }
}
