import { Logger } from "@appmage/app-sdk";

export class MailStateStore {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(appClient) {
    this.appClient = appClient;
    this.state = {
      accounts: [],
      gone: [], // M8: accounts that are not connected any more, [{ accountId, email }]
      inboxes: {
        allInboxesUnread: 0,
        allStarred: 0,
        allDrafts: 0,
        totalMessages: 0
      },
      activeFolder: "all-inboxes",
      activeAccountId: "all",
      activeFilter: "all", // "all" | "unread" | "starred" | "attachments"
      searchQuery: "",
      messages: [],
      selectedMessageId: null,
      selectedMessage: null,
      threadMessages: [],
      selectedMessageIds: new Set(),
      actionReport: null, // M7: { action, okCount, total, failed: [{ id, subject, error }], localOnly }
      isLoading: false,
      isSyncing: false,
      themeMode: "dark", // "dark" | "light"
      outboxMessages: [],
      outboxCount: 0,
      composer: {
        isOpen: false,
        mode: "dock", // "dock" | "full"
        draft: null,
        isDirty: false
      }
    };
    this._syncDebounceTimer = null;
    this._socketCleanups = [];
    this._disposed = false;
    this.subscribers = new Set();
    this._initSocket();
  }

  _initSocket() {
    const socket = this.appClient?.socket ||
      (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      const listen = (event, callback) => { socket.on(event, callback); this._socketCleanups.push(() => socket.off(event, callback)); };
      listen("mail-changed", async (payload) => {
        // If it's a simple flag update, only refresh inboxes counts
        if (payload?.action === "flags") {
          this.refreshInboxes();
          return;
        }

        this.refreshInboxes();
        this.refreshMessages();

        // Real-time inline thread updates: If user has a thread open and a new message arrived in it, refresh thread seamlessly
        const currentThreadId = this.state.selectedMessage?.threadId || this.state.selectedMessageId;
        if (currentThreadId && (!payload?.threadId || payload.threadId === currentThreadId)) {
          try {
            const threadMsgs = await this.rpc("MailRpc.getThread", { threadId: currentThreadId });
            if (Array.isArray(threadMsgs) && threadMsgs.length > 0) {
              const threadMessages = threadMsgs.filter(m => !m.flags?.draft || (m.bodyText || m.bodyHtml));
              this.setState({ threadMessages });
            }
          } catch {}
        }
      });
      listen("accounts-changed", () => {
        this.refreshInboxes();
        this.refreshMessages();
      });
    }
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
    if (this._disposed) return;
    this.state = { ...this.state, ...partial };
    this.notify();
  }

  getState() {
    return this.state;
  }

  rpc(method, args = {}) {
    if (this._disposed) return Promise.reject(Object.assign(new Error("Mail view closed"), { code: "CONTRACT_CLOSED" }));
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

  async loadInitialData() {
    this.setState({ isLoading: true });
    try {
      await this.refreshInboxes();
      await this.refreshMessages();
    } catch (err) {
      this.log.error("Failed to load initial data:", err);
    } finally {
      this.setState({ isLoading: false });
    }
  }

  async refreshInboxes() {
    try {
      const res = await this.rpc("MailRpc.getInboxes", {});
      if (res) {
        this.setState({
          inboxes: res.unified || this.state.inboxes,
          gone: res.gone ?? this.state.gone,
          accounts: (res.accounts || []).filter(a => a.syncEnabled !== false)
        });
      }
    } catch (err) {
      this.log.warn("getInboxes RPC error:", err);
    }
  }

  async refreshMessages() {
    this.setState({ isLoading: true });
    try {
      const query = {
        limit: 150
      };

      if (this.state.activeAccountId && this.state.activeAccountId !== "all") {
        query.accountId = this.state.activeAccountId;
      }

      if (this.state.activeFolder.startsWith("folder_")) {
        query.folderId = this.state.activeFolder;
      } else {
        query.virtualFolder = this.state.activeFolder;
      }

      if (this.state.searchQuery && this.state.searchQuery.trim()) {
        query.search = this.state.searchQuery.trim();
      }

      const list = await this.rpc("MailRpc.getMessages", query);
      let messages = Array.isArray(list) ? list : [];

      // Apply client-side quick filter chips if applicable
      if (this.state.activeFilter === "unread") {
        messages = messages.filter(m => m.flags?.unread);
      } else if (this.state.activeFilter === "starred") {
        messages = messages.filter(m => m.flags?.starred);
      } else if (this.state.activeFilter === "attachments") {
        messages = messages.filter(m => m.hasAttachments || (m.attachments && m.attachments.length > 0));
      }

      let selectedMessage = this.state.selectedMessage;
      let selectedMessageId = this.state.selectedMessageId;

      if (messages.length > 0) {
        if (!selectedMessageId || !messages.some(m => m.id === selectedMessageId)) {
          selectedMessageId = messages[0].id;
          selectedMessage = messages[0];
        } else {
          selectedMessage = messages.find(m => m.id === selectedMessageId) || messages[0];
        }
      } else {
        selectedMessageId = null;
        selectedMessage = null;
      }

      this.setState({
        messages,
        selectedMessageId,
        selectedMessage,
        hasMoreMessages: messages.length >= 100,
        currentOffset: messages.length,
        isLoading: false
      });

      if (selectedMessage) {
        await this.loadThread(selectedMessage);
      } else {
        this.setState({ threadMessages: [] });
      }
    } catch (err) {
      this.log.error("getMessages RPC error:", err);
      this.setState({ messages: [], isLoading: false });
    }
  }

  async loadMoreMessages() {
    if (this.state.isLoadingMore || !this.state.hasMoreMessages) return;
    this.setState({ isLoadingMore: true });

    try {
      const query = {
        limit: 50,
        offset: this.state.messages.length
      };

      if (this.state.activeAccountId && this.state.activeAccountId !== "all") {
        query.accountId = this.state.activeAccountId;
      }
      if (this.state.activeFolder.startsWith("folder_")) {
        query.folderId = this.state.activeFolder;
      } else {
        query.virtualFolder = this.state.activeFolder;
      }
      if (this.state.searchQuery && this.state.searchQuery.trim()) {
        query.search = this.state.searchQuery.trim();
      }

      const list = await this.rpc("MailRpc.getMessages", query);
      const more = Array.isArray(list) ? list : [];

      if (more.length > 0) {
        const existingIds = new Set(this.state.messages.map(m => m.id));
        const uniqueMore = more.filter(m => !existingIds.has(m.id));
        this.setState({
          messages: [...this.state.messages, ...uniqueMore],
          hasMoreMessages: more.length >= 50
        });
      } else {
        this.setState({ hasMoreMessages: false });
      }
    } catch (err) {
      this.log.warn("loadMoreMessages error:", err);
    } finally {
      this.setState({ isLoadingMore: false });
    }
  }

  async selectMessage(messageId) {
    const msg = this.state.messages.find(m => m.id === messageId);
    if (!msg) return;

    let updatedMessages = this.state.messages;
    let selectedMsg = msg;
    if (msg.flags?.unread) {
      selectedMsg = { ...msg, flags: { ...msg.flags, unread: false } };
      updatedMessages = this.state.messages.map(m => m.id === messageId ? selectedMsg : m);
      this.rpc("MailRpc.setFlags", { messageId, flags: { unread: false } }).catch(() => {});
    }

    this.setState({
      selectedMessageId: messageId,
      selectedMessage: selectedMsg,
      threadMessages: [selectedMsg],
      messages: updatedMessages
    });

    await this.loadThread(selectedMsg);
  }

  async toggleUnread(messageId) {
    const targetId = messageId || this.state.selectedMessageId;
    if (!targetId) return;
    const msg = this.state.messages.find(m => m.id === targetId);
    const newUnread = !msg?.flags?.unread;
    await this.setFlags(targetId, { unread: newUnread });
  }

  async createFolder(accountId, name) {
    try {
      const res = await this.rpc("MailRpc.createFolder", { accountId, name });
      await this.refreshInboxes();
      return res;
    } catch (err) {
      this.log.error("createFolder error:", err);
      throw err;
    }
  }

  async loadThread(message) {
    if (!message) return;
    try {
      const threadId = message.threadId || message.id;
      const thread = await this.rpc("MailRpc.getThread", { threadId });
      if (this.state.selectedMessageId === message.id) {
        const threadMessages = Array.isArray(thread) && thread.length > 0 ? thread : [message];
        this.setState({ threadMessages });
      }
    } catch (err) {
      this.log.warn("getThread RPC error:", err);
      if (this.state.selectedMessageId === message.id) {
        this.setState({ threadMessages: [message] });
      }
    }
  }

  async setFolder(folder, accountId = "all") {
    this.setState({
      activeFolder: folder,
      activeAccountId: accountId,
      selectedMessageIds: new Set()
    });
    await this.refreshMessages();
  }

  async setFilter(filter) {
    this.setState({ activeFilter: filter });
    await this.refreshMessages();
  }

  async setSearchQuery(query) {
    this.setState({ searchQuery: query });
    await this.refreshMessages();
  }

  async setFlags(messageId, flags) {
    // Optimistic UI update
    const updatedMessages = this.state.messages.map(m => {
      if (m.id === messageId) {
        return { ...m, flags: { ...m.flags, ...flags } };
      }
      return m;
    });

    let updatedSelected = this.state.selectedMessage;
    if (updatedSelected && updatedSelected.id === messageId) {
      updatedSelected = { ...updatedSelected, flags: { ...updatedSelected.flags, ...flags } };
    }

    this.setState({
      messages: updatedMessages,
      selectedMessage: updatedSelected
    });

    try {
      await this.rpc("MailRpc.setFlags", { messageId, flags });
      this.refreshInboxes();
    } catch (err) {
      this.log.error("setFlags error:", err);
      const row = this.state.messages.find(m => m.id === messageId);
      this.setState({ actionReport: { action: "flags", okCount: 0, failed: [{ id: messageId, subject: row?.subject || "", error: err?.message || String(err) }], localOnly: 0 } });
      this.refreshMessages();
    }
  }

  /**
   * Mail docs/usage.md M1-M7: every list action goes through here. Rows are conversations (includeThread);
   * the backend changes the provider first and reports moved/failed/localOnly. Rows leave the view at once,
   * the list is then reloaded from the backend (no stale rows), and failed conversations come back selected
   * with a report that names them.
   */
  async _runListAction(action, rowIds, call, { removeRows = true } = {}) {
    const ids = [...new Set((rowIds || []).filter(Boolean))];
    if (ids.length === 0) return null;
    const rows = this.state.messages.filter(m => ids.includes(m.id));
    if (removeRows) {
      const idSet = new Set(ids);
      const remaining = this.state.messages.filter(m => !idSet.has(m.id));
      const keepOpen = remaining.some(m => m.id === this.state.selectedMessageId);
      const nextSelected = keepOpen ? this.state.selectedMessage : (remaining[0] || null);
      this.setState({
        messages: remaining,
        selectedMessageIds: new Set(),
        selectedMessageId: nextSelected?.id || null,
        selectedMessage: nextSelected,
        threadMessages: keepOpen ? this.state.threadMessages : (nextSelected ? [nextSelected] : [])
      });
    }
    let result;
    try {
      result = await call(ids);
    } catch (err) {
      this.log.error(`${action} error:`, err);
      result = { failed: rows.map(r => ({ id: r.id, threadId: r.threadId, subject: r.subject || "", error: err?.message || String(err) })), localOnly: [] };
    }
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    const localOnly = Array.isArray(result?.localOnly) ? result.localOnly : [];
    await this.refreshMessages();
    this.refreshInboxes();
    const failedIds = new Set(failed.map(f => f.id));
    const failedThreads = new Set(failed.map(f => f.threadId).filter(Boolean));
    const failedRows = rows.filter(r => failedIds.has(r.id) || (r.threadId && failedThreads.has(r.threadId)));
    const report = { action, okCount: Math.max(0, rows.length - failedRows.length), total: rows.length, failed, localOnly: localOnly.length };
    this.setState({
      actionReport: failed.length || localOnly.length ? report : null,
      selectedMessageIds: new Set(failedRows.map(r => r.id).filter(id => this.state.messages.some(m => m.id === id)))
    });
    return report;
  }

  dismissActionReport() {
    this.setState({ actionReport: null });
  }

  async deleteMessage(messageId, permanent = false) {
    if (!permanent) {
      return this.moveMessages([messageId], "trash", { includeThread: false });
    }
    return this._runListAction("delete", [messageId], ids => this.rpc("MailRpc.batchDeleteMessages", { messageIds: ids, permanent: true }));
  }

  async deleteThread(threadId, permanent = false) {
    if (!threadId) return null;
    const rowIds = this.state.messages.filter(m => m.threadId === threadId || m.id === threadId).map(m => m.id);
    return this._runListAction("delete", rowIds.length ? rowIds : [threadId], async () => {
      const res = await this.rpc("MailRpc.deleteThread", { threadId, permanent });
      return res;
    });
  }

  async moveMessages(messageIds, targetFolderId, { includeThread = true } = {}) {
    const action = targetFolderId === "archive" ? "archive" : targetFolderId === "trash" ? "delete" : "move";
    return this._runListAction(action, messageIds, ids => this.rpc("MailRpc.moveMessages", { messageIds: ids, targetFolderId, includeThread }));
  }

  async restoreMessages(messageIds) {
    return this._runListAction("restore", messageIds, ids => this.rpc("MailRpc.restoreMessages", { messageIds: ids, includeThread: true }));
  }

  async syncNow(accountId = null) {
    if (this.state.isSyncing) return;

    if (this._syncDebounceTimer) clearTimeout(this._syncDebounceTimer);
    this._syncDebounceTimer = setTimeout(async () => {
      this.setState({ isSyncing: true });
      try {
        await this.rpc("MailRpc.syncNow", { accountId });
        await this.refreshInboxes();
        await this.refreshMessages();
        await this.refreshOutbox();
      } catch (err) {
        this.log.error("syncNow error:", err);
      } finally {
        this.setState({ isSyncing: false });
      }
    }, 350);
  }

  async refreshOutbox() {
    try {
      const list = await this.rpc("MailRpc.getOutbox", {});
      this.setState({
        outboxMessages: list || [],
        outboxCount: (list || []).length
      });
    } catch (err) {
      this.log.warn("refreshOutbox warning:", err.message);
    }
  }

  async retryOutbox() {
    this.setState({ isSyncing: true });
    try {
      const list = await this.rpc("MailRpc.retryOutbox", {});
      this.setState({
        outboxMessages: list || [],
        outboxCount: (list || []).length
      });
      await this.refreshInboxes();
      await this.refreshMessages();
    } catch (err) {
      this.log.error("retryOutbox error:", err);
    } finally {
      this.setState({ isSyncing: false });
    }
  }

  /** M5: checked true/false sets the row; without it the row toggles. */
  toggleMessageSelection(messageId, checked) {
    if (!messageId) return;
    const next = new Set(this.state.selectedMessageIds);
    const select = typeof checked === "boolean" ? checked : !next.has(messageId);
    if (select) next.add(messageId); else next.delete(messageId);
    this.setState({ selectedMessageIds: next });
  }

  selectAllMessages() {
    const all = new Set(this.state.messages.map(m => m.id));
    this.setState({ selectedMessageIds: all });
  }

  /** M5: the header checkbox selects every conversation, or clears the selection when all are selected. */
  toggleSelectAll() {
    const total = this.state.messages.length;
    if (total > 0 && this.state.selectedMessageIds.size >= total) this.clearSelection();
    else this.selectAllMessages();
  }

  /** The rows a keyboard or bulk action acts on: the selection, otherwise the open conversation (M6). */
  actionTargets() {
    const ids = Array.from(this.state.selectedMessageIds);
    if (ids.length === 0 && this.state.selectedMessageId) ids.push(this.state.selectedMessageId);
    return ids;
  }

  clearSelection() {
    this.setState({ selectedMessageIds: new Set() });
  }

  toggleThemeMode() {
    const next = this.state.themeMode === "light" ? "dark" : "light";
    this.setState({ themeMode: next });
  }

  toggleMessageFlag(messageId, flagKey, flagValue) {
    return this.setFlags(messageId, { [flagKey]: flagValue });
  }

  moveMessage(messageId, targetFolderId) {
    return this.moveMessages([messageId], targetFolderId);
  }

  async markSelectedAsRead(isRead = true) {
    return this.markRowsRead(this.actionTargets(), isRead);
  }

  /** M1: read/unread on rows acts on their whole conversations. */
  async markRowsRead(rowIds, isRead = true) {
    const ids = [...new Set(rowIds || [])];
    if (ids.length === 0) return null;
    const unread = !isRead;
    // The rows show the new state at once; the reload after the backend answers shows the truth.
    const idSet = new Set(ids);
    this.setState({ messages: this.state.messages.map(m => idSet.has(m.id) ? { ...m, flags: { ...m.flags, unread } } : m) });
    return this._runListAction(isRead ? "read" : "unread", ids,
      rowIds => this.rpc("MailRpc.batchSetFlags", { messageIds: rowIds, flags: { unread }, includeThread: true }), { removeRows: false });
  }

  async archiveSelectedMessages() {
    return this.moveMessages(this.actionTargets(), "archive");
  }

  async trashSelectedMessages() {
    return this.moveMessages(this.actionTargets(), "trash");
  }

  openReplyComposer(parentMessage, type = "reply") {
    if (!parentMessage) return;
    const fromAddr = parentMessage.from?.address || "";
    const fromName = parentMessage.from?.name || fromAddr;
    let to = [];
    let cc = [];

    if (type === "reply") {
      to = fromAddr ? [{ name: fromName, address: fromAddr, email: fromAddr }] : [];
    } else if (type === "replyAll") {
      to = fromAddr ? [{ name: fromName, address: fromAddr, email: fromAddr }] : [];
      const parentTo = parentMessage.to || [];
      const parentCc = parentMessage.cc || [];
      const combined = [...parentTo, ...parentCc];
      const ourAccount = this.state.accounts.find(a => a.accountId === parentMessage.accountId) || this.state.accounts[0];
      const ourEmail = (ourAccount?.email || "").toLowerCase();
      cc = combined
        .map(t => typeof t === "string" ? { name: t, address: t, email: t } : { name: t.name || t.address, address: t.address || t.email, email: t.address || t.email })
        .filter(t => t.address && t.address.toLowerCase() !== ourEmail && t.address.toLowerCase() !== fromAddr.toLowerCase());
    } else if (type === "forward") {
      to = [];
    }

    const prefix = type === "forward" ? "Fwd: " : "Re: ";
    const rawSub = parentMessage.subject || "";
    const subject = rawSub.toLowerCase().startsWith(prefix.toLowerCase()) ? rawSub : `${prefix}${rawSub}`;

    const dateStr = parentMessage.date ? new Date(parentMessage.date).toLocaleString() : "";
    const quotedHeader = `<p></p><hr><p><b>On ${dateStr}, ${fromName} &lt;${fromAddr}&gt; wrote:</b></p>`;
    const quotedBody = parentMessage.bodyHtml || `<p>${(parentMessage.bodyText || "").replace(/\n/g, "<br>")}</p>`;
    const bodyHtml = `<p><br></p>${quotedHeader}<blockquote>${quotedBody}</blockquote>`;

    const draft = {
      accountId: parentMessage.accountId || this.state.accounts[0]?.accountId || "default",
      to,
      cc,
      bcc: [],
      subject,
      bodyHtml,
      bodyText: "",
      attachments: type === "forward" ? (parentMessage.attachments || []) : [],
      inReplyTo: parentMessage.messageIdHeader || parentMessage.id,
      references: [parentMessage.references, parentMessage.messageIdHeader || parentMessage.id].filter(Boolean).join(" "),
      threadId: parentMessage.threadId || parentMessage.id,
      isReply: type === "reply" || type === "replyAll",
      isForward: type === "forward"
    };

    this.openComposer(draft, "dock");
  }

  openComposer(draft = null, mode = "dock") {
    const defaultAccount = this.state.accounts[0];
    const initialDraft = draft || {
      accountId: defaultAccount?.accountId || "default",
      to: [],
      cc: [],
      bcc: [],
      subject: "",
      bodyHtml: "",
      bodyText: "",
      attachments: []
    };

    this.setState({
      composer: {
        isOpen: true,
        mode,
        draft: initialDraft,
        isDirty: false
      }
    });
  }

  destroy() {
    if (this._disposed) return;
    this._disposed = true;
    clearTimeout(this._syncDebounceTimer); this._syncDebounceTimer = null;
    for (const cleanup of this._socketCleanups.splice(0)) cleanup();
    this.subscribers.clear();
  }

  closeComposer() {
    this.setState({
      composer: {
        isOpen: false,
        mode: "dock",
        draft: null,
        isDirty: false
      }
    });
  }
}
