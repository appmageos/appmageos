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
      activeModal: null, // "editor" | "merge" | "list" | "confirm" | null
      modalData: null,
      error: null
    };
    this.subscribers = new Set();
    this._searchDebounceTimer = null;
    this._initSocket();
  }

  _initSocket() {
    const socket = this.appClient?.socket || 
      (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._socket = socket;
      this._onContactsChanged = () => { this.refreshContacts(false); };
      this._onAccountsChanged = () => { this.refreshSources(); };
      socket.on("contacts-changed", this._onContactsChanged);
      socket.on("accounts-changed", this._onAccountsChanged);
    }
  }

  /** Release the socket listeners and timers this store owns; the window calls this from destroy(). */
  dispose() {
    this._socket?.off?.("contacts-changed", this._onContactsChanged);
    this._socket?.off?.("accounts-changed", this._onAccountsChanged);
    clearTimeout(this._searchDebounceTimer);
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

  /** Fire-and-forget form for event handlers: failures are logged and recorded, never thrown into the DOM event. */
  run(commandId, input = {}) {
    return this.execute(commandId, input).catch(err => {
      this.log.warn("Contacts command failed", { commandId, code: err.code, message: err.message });
      this.setState({ error: String(err.message || err).slice(0, 200), errorAt: Date.now() });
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
        this.rpc("ContactsRpc.listContacts", { countOnly: true }).catch(() => ({ total: 0 })),
        this.rpc("ContactsRpc.listContacts", { starred: true, countOnly: true }).catch(() => ({ total: 0 }))
      ]);
      this.setState({
        totalAllCount: allRes?.total || this.state.totalAllCount,
        totalStarredCount: starRes?.total || this.state.totalStarredCount
      });
    } catch {}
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

  async refreshContacts(setInitialSelection = false) {
    try {
      const res = await this.rpc("ContactsRpc.listContacts", this.currentFilterOptions());
      const contacts = res?.contacts || [];
      const totalCount = res?.total || contacts.length;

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

      this.setState({
        contacts,
        totalCount,
        totalAllCount: totalAllCount || totalCount,
        selectedContactId,
        selectedContact,
        lastRefresh: { at: Date.now(), ok: true, error: null }
      });
    } catch (err) {
      this.log.warn("listContacts failed:", err.message);
      // Keep the previous list: an RPC failure must not look like "no contacts match".
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
  }

  toggleFilterOption(key) {
    const activeFilter = { ...this.state.activeFilter, [key]: !this.state.activeFilter[key] };
    this.setActiveFilter(activeFilter);
  }

  setSearchQuery(query) {
    this.setState({ searchQuery: query });
    clearTimeout(this._searchDebounceTimer);
    this._searchDebounceTimer = setTimeout(() => {
      this.refreshContacts(true);
    }, 150);
  }

  setActiveFilter(filterPartial) {
    const activeFilter = { ...this.state.activeFilter, ...filterPartial };
    this.setState({ activeFilter });
    return this.refreshContacts(true);
  }

  toggleFilter(key) {
    const activeFilter = {
      ...this.state.activeFilter,
      [key]: !this.state.activeFilter[key]
    };
    this.setState({ activeFilter });
    this.refreshContacts(true);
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

  toggleSelectContactId(contactId) {
    const selectedContactIds = new Set(this.state.selectedContactIds);
    if (selectedContactIds.has(contactId)) {
      selectedContactIds.delete(contactId);
    } else {
      selectedContactIds.add(contactId);
    }
    this.setState({
      selectedContactIds,
      isMultiSelectMode: selectedContactIds.size > 0 || this.state.isMultiSelectMode
    });
  }

  selectAllContacts() {
    const selectedContactIds = new Set(this.state.contacts.map(c => c.id));
    this.setState({
      selectedContactIds,
      isMultiSelectMode: true
    });
  }

  clearSelection() {
    this.setState({
      selectedContactIds: new Set(),
      isMultiSelectMode: false
    });
  }

  toggleMultiSelectMode() {
    const isMultiSelectMode = !this.state.isMultiSelectMode;
    this.setState({
      isMultiSelectMode,
      selectedContactIds: isMultiSelectMode ? this.state.selectedContactIds : new Set()
    });
  }

  async toggleStar(contactId) {
    const target = this.state.contacts.find(c => c.id === contactId) || this.state.selectedContact;
    if (!target) return;
    const newStarred = !target.starred;

    // Optimistic UI update
    const contacts = this.state.contacts.map(c => c.id === contactId ? { ...c, starred: newStarred } : c);
    let selectedContact = this.state.selectedContact;
    if (selectedContact && selectedContact.id === contactId) {
      selectedContact = { ...selectedContact, starred: newStarred };
    }
    this.setState({ contacts, selectedContact });

    try {
      await this.rpc("ContactsRpc.setFavorite", { id: contactId, starred: newStarred });
    } catch (err) {
      this.log.warn("setStarred error:", err.message);
      this.refreshContacts(false);
    }
  }

  async saveContact(contactData) {
    try {
      if (!contactData || typeof contactData !== "object") {
        throw Object.assign(new Error("A contact payload is required"), { code: "CONTACT_PAYLOAD_INVALID" });
      }
      if (contactData.sourceId && contactData.sourceId !== "source_local") {
        throw Object.assign(new Error("This editor can save only to the local address book"), { code: "CONTACT_SOURCE_WRITE_UNSUPPORTED" });
      }
      const notes = typeof contactData.notes === "string"
        ? (contactData.notes.trim() ? [contactData.notes.trim()] : [])
        : (Array.isArray(contactData.notes) ? contactData.notes : []);
      const payload = {
        displayName: contactData.displayName,
        phones: contactData.phones,
        emails: contactData.emails,
        organizations: contactData.organizations,
        notes,
        ...(contactData.photoBlobId ? { photoBlobId: contactData.photoBlobId } : {}),
        ...(Array.isArray(contactData.listIds) ? { listIds: contactData.listIds } : {})
      };
      const contactId = contactData.id || contactData.contactId;
      const res = contactId
        ? await this.rpc("ContactsRpc.updateContact", { contactId, ...payload })
        : await this.rpc("ContactsRpc.createContact", payload);
      if (!res?.id) throw Object.assign(new Error("Contact save returned no aggregate ID"), { code: "CONTACT_SAVE_UNVERIFIED" });
      await this.refreshContacts(false);
      this.selectContact(res.id);
      this.closeModal();
      return res;
    } catch (err) {
      this.log.error("saveContact error:", err);
      throw err;
    }
  }

  async deleteContact(contactId) {
    try {
      await this.rpc("ContactsRpc.deleteContact", { id: contactId });
      const selectedContactIds = new Set(this.state.selectedContactIds);
      selectedContactIds.delete(contactId);
      this.setState({ selectedContactIds });
      await this.refreshContacts(true);
    } catch (err) {
      this.log.error("deleteContact error:", err);
      throw err;
    }
  }

  async deleteSelectedContacts() {
    const ids = Array.from(this.state.selectedContactIds);
    if (ids.length === 0) return;
    try {
      await Promise.all(ids.map(id => this.rpc("ContactsRpc.deleteContact", { id }).catch(() => {})));
      this.clearSelection();
      await this.refreshContacts(true);
    } catch (err) {
      this.log.error("deleteSelectedContacts error:", err);
      throw err;
    }
  }

  async mergeContacts(targetContactId, sourceContactIds) {
    try {
      const res = await this.rpc("ContactsRpc.mergeContacts", {
        targetContactId,
        sourceContactIds
      });
      this.clearSelection();
      this.closeModal();
      await this.refreshContacts(false);
      if (res?.id) {
        this.selectContact(res.id);
      }
      return res;
    } catch (err) {
      this.log.error("mergeContacts error:", err);
      throw err;
    }
  }

  async createList(name, color = "#0d6efd", icon = "bi-tag-fill") {
    try {
      const res = await this.rpc("ContactsRpc.createList", { name, color, icon });
      await this.refreshLists();
      this.closeModal();
      return res;
    } catch (err) {
      this.log.error("createList error:", err);
      throw err;
    }
  }

  async deleteList(listId) {
    try {
      await this.rpc("ContactsRpc.deleteList", { listId });
      if (this.state.activeFilter.listId === listId) {
        this.setActiveFilter({ listId: "all" });
      }
      await this.refreshLists();
    } catch (err) {
      this.log.error("deleteList error:", err);
      throw err;
    }
  }

  async addContactsToList(contactIds, listId) {
    try {
      await this.rpc("ContactsRpc.batchSetListMembership", { contactIds, listId, isMember: true });
      this.clearSelection();
      this.closeModal();
      await this.refreshContacts(false);
    } catch (err) {
      this.log.error("addContactsToList error:", err);
      throw err;
    }
  }

  async syncNow() {
    this.setState({ isSyncing: true });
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
      this.setState({ error: String(err.message || err).slice(0, 200) });
      throw err;
    } finally {
      this.setState({ isSyncing: false });
    }
  }

  openEditorModal(contact = null) {
    this.setState({
      activeModal: "editor",
      modalData: contact ? JSON.parse(JSON.stringify(contact)) : null
    });
  }

  openMergeModal(candidateIds = []) {
    this.setState({
      activeModal: "merge",
      modalData: { candidateIds }
    });
  }

  openListModal(list = null) {
    this.setState({
      activeModal: "list",
      modalData: list ? JSON.parse(JSON.stringify(list)) : null
    });
  }

  openConfirmModal(options) {
    this.setState({
      activeModal: "confirm",
      modalData: options
    });
  }

  closeModal() {
    this.setState({
      activeModal: null,
      modalData: null
    });
  }
}
