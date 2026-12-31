import { longTime } from "./sendLater.js";
import { Logger } from "@appmage/app-sdk";
import { ASK_AGAIN_MS, waitsToOpen } from "@appmage/app-sdk/waiting-to-open";
import { whenHere } from "./attachmentUpload.js";
import { esc, safeAttachmentName, textHtml } from "./mailSafety.js";
import { signatureHtml } from "./signature.js";

const MAY_HAVE_ARRIVED = "The connection broke while this mail was being sent, so it may have arrived. Check before you send it again.";

export class MailStateStore {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(appClient) {
    this.appClient = appClient;
    this.state = {
      accounts: [],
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
      actionReport: null, // M7: { action, okCount, total, failed: [{ id, subject, reason }], localOnly }, or { notice, open }
      loadFailed: false, // R9: the list could not be loaded, so it is not an empty folder
      older: null, // R6, asking the servers for older mail: { loading } | { done } | { problems: [{ label, text }] }
      serverSearch: null, // R7: { asking } | { complete, more, problems }
      waiting: null, // why the mails can't be opened yet (OsWaitingToOpen.js)
      isLoading: false,
      isSyncing: false,
      themeMode: "dark", // "dark" | "light"
      outboxMessages: [],
      outboxCount: 0,
      undoSeconds: 10, // W14
      gone: [], // W16: accounts that are not connected any more, [{ accountId, email }]
      offline: false,
      emptiable: null, // M12: what Trash and Spam hold of removed accounts
      notYet: {}, // R14: { microsoft: why it can't be connected }
      composer: {
        isOpen: false,
        mode: "dock", // "dock" | "full"
        draft: null,
        isDirty: false
      }
    };
    this._socketCleanups = [];
    this._disposed = false;
    this._listTurn = 0; // counts what the person asked to see
    this._quietTurn = 0;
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
        this.refreshOutbox();
        if (payload?.action === "outbox") return;
        if (payload?.action === "settings") { this.refreshInboxes(); return; }
        void this.openDraftMayBeGone?.();

        this.refreshInboxes();
        if (payload?.action !== "status") this.refreshMessages({ quiet: true });
      });
      listen("online-accounts-changed", () => {
        this.refreshInboxes();
        this.refreshMessages({ quiet: true });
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
    return this.finalRpc(method, args);
  }

  /** As rpc(), also once the view is closed: for the last save of a draft. */
  finalRpc(method, args = {}) {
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
      if (this.state.waiting) return;
      await this.refreshMessages();
      await this.refreshOutbox();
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
        const waited = this.state.waiting;
        this.setState({
          waiting: null,
          inboxes: res.unified || this.state.inboxes,
          gone: res.gone ?? this.state.gone,
          offline: Boolean(res.offline),
          emptiable: res.emptiable ?? this.state.emptiable,
          notYet: res.notYet ?? this.state.notYet,
          undoSeconds: res.undoSeconds ?? this.state.undoSeconds,
          blockedSenders: res.blocked || [], // M14
          accounts: (res.accounts || []).filter(a => a.syncEnabled !== false)
        });
        // A folder removed somewhere else can't stay open.
        const open = this.state.activeFolder;
        if (open.startsWith("folder_") && !this.state.accounts.some(a => (a.folders || []).some(f => f.id === open))) await this.setFolder("all-inboxes");
        if (waited) { await this.refreshMessages(); await this.refreshOutbox(); this._isOpen(); }
      }
    } catch (err) {
      const waiting = waitsToOpen(err);
      if (waiting) { this._waitToOpen(waiting); return; }
      this.log.warn("getInboxes RPC error:", err);
    }
  }

  /** The mails can't be opened yet: say why, and look again until they are open (the server also says so). */
  _waitToOpen(waiting) {
    if (this._disposed) return;
    this.setState({ waiting });
    clearTimeout(this._askAgain);
    this._askAgain = setTimeout(() => { void this.refreshInboxes(); }, this.askAgainMs ?? ASK_AGAIN_MS);
  }

  _isOpen() {
    clearTimeout(this._askAgain); this._askAgain = null;
    for (const resolve of (this._whenOpen || []).splice(0)) resolve();
  }

  /** Resolves once the mails can be used: at once, unless Mail waits for free space. */
  async opened() {
    if (this.state.waiting) await new Promise((resolve) => { (this._whenOpen ||= []).push(resolve); });
  }

  /** What the list shows, as MailRpc.getMessages and searchMail take it. */
  _listQuery() {
    const { activeAccountId, activeFolder, activeFilter, searchQuery } = this.state;
    return {
      ...(activeAccountId && activeAccountId !== "all" ? { accountId: activeAccountId } : {}),
      ...(activeFolder.startsWith("folder_") ? { folderId: activeFolder } : { virtualFolder: activeFolder }),
      ...(searchQuery?.trim() ? { search: searchQuery.trim() } : {}),
      ...({ unread: { isUnread: true }, starred: { isStarred: true }, attachments: { hasAttachment: true } }[activeFilter] || {})
    };
  }

  /**
   * Loads the list. `quiet`: something changed by itself, so the list keeps its length and the open mail stays open, also
   * when it is not in the list any more (docs/usage.md R10). Only the answer to the last request counts.
   */
  async refreshMessages({ quiet = false } = {}) {
    // The Outbox is a list of its own: its mails are no messages yet.
    if (this.state.activeFolder === "outbox") {
      this._listTurn += 1;
      this.setState({ messages: [], selectedMessageId: null, selectedMessage: null, threadMessages: [], hasMoreMessages: false, isLoading: false, loadFailed: false, older: null, serverSearch: null });
      return this.refreshOutbox();
    }
    const turn = quiet ? this._listTurn : this._listTurn += 1;
    const quietTurn = quiet ? this._quietTurn += 1 : 0;
    const late = () => turn !== this._listTurn || (quiet && quietTurn !== this._quietTurn);
    if (!quiet) { this._foundOnServers = new Set(); this.setState({ isLoading: true, older: null, serverSearch: null }); }
    const query = this._listQuery();
    try {
      const limit = quiet ? Math.max(150, this.state.messages.length) : 150;
      const list = await this.rpc("MailRpc.getMessages", { ...query, limit });
      if (late()) return;
      if (quiet && this.state.messages.length > limit) return this.refreshMessages({ quiet }); // older mail was added meanwhile
      const messages = this._withFound(Array.isArray(list) ? list : []);
      this._showList(messages, { hasMoreMessages: (Array.isArray(list) ? list.length : 0) >= limit, keepOpen: quiet });
      if (this.state.selectedMessage) await this.loadThread(this.state.selectedMessage);
    } catch (err) {
      if (late()) return;
      this.log.error("The mails could not be loaded", { code: err?.code, error: err?.message });
      // What is shown stays when it was only to be renewed; otherwise the list says that it could not be loaded.
      this.setState(quiet ? { isLoading: false } : { messages: [], isLoading: false, loadFailed: true });
      return;
    }
    if (!quiet && query.search) await this._searchServers(turn, query);
  }

  _showList(messages, { hasMoreMessages, keepOpen }) {
    const { selectedMessageId: id, selectedMessage: open } = this.state;
    // A new mail in the open conversation is its row now.
    const row = messages.find(m => m.id === id) || (open && this.state.activeFolder !== "drafts" ? messages.find(m => m.threadId && m.threadId === open.threadId) : null);
    const selectedMessage = row || (keepOpen && open ? open : messages[0] || null);
    this.setState({
      messages, hasMoreMessages, isLoading: false, loadFailed: false, selectedMessage, selectedMessageId: selectedMessage?.id || null,
      ...(selectedMessage ? {} : { threadMessages: [] })
    });
  }

  /** The list with the mails only a server's search found: our own search may read the words differently. */
  _withFound(list) {
    const found = this._foundOnServers;
    if (!found?.size || !this.state.searchQuery?.trim()) return list;
    const here = new Set(list.map(m => m.id));
    return [...list, ...this.state.messages.filter(m => found.has(m.id) && !here.has(m.id))].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  }

  /** R7: after what is on this computer, the mail servers are asked too. */
  async _searchServers(turn, query) {
    this.setState({ serverSearch: { asking: true } });
    try {
      const res = await this.rpc("MailRpc.searchMail", { ...query, limit: 150 });
      if (turn !== this._listTurn) return;
      const messages = Array.isArray(res?.messages) ? res.messages : [];
      const here = new Set(this.state.messages.map(m => m.id));
      this._foundOnServers = new Set(messages.filter(m => !here.has(m.id)).map(m => m.id));
      if (this._foundOnServers.size) this._showList(messages, { hasMoreMessages: messages.length >= 150, keepOpen: true });
      this.setState({ serverSearch: { complete: res?.complete !== false, more: Boolean(res?.more), problems: res?.problems || [] } });
    } catch (err) {
      this.log.warn("The mail servers were not searched", { code: err?.code, error: err?.message });
      if (turn === this._listTurn) this.setState({ serverSearch: { complete: false, more: false, problems: [] } });
      return;
    }
    if (this.state.selectedMessage) await this.loadThread(this.state.selectedMessage);
  }

  /** R6: the next older mails: first those on this computer, then the servers are asked. Returns { added, done, problems }. */
  async loadMoreMessages() {
    if (this.state.older?.loading || this.state.activeFolder === "outbox") return { added: 0, done: false, problems: [] };
    const turn = this._listTurn, query = this._listQuery(), { virtualFolder, folderId, accountId } = query;
    const before = this.state.messages.length;
    const next = async () => {
      const list = await this.rpc("MailRpc.getMessages", { ...query, limit: 50, offset: this.state.messages.length });
      if (turn !== this._listTurn) return true;
      const here = new Set(this.state.messages.map(m => m.id));
      const more = (Array.isArray(list) ? list : []).filter(m => !here.has(m.id));
      if (more.length) this.setState({ messages: [...this.state.messages, ...more] });
      this.setState({ hasMoreMessages: (list?.length || 0) >= 50 });
      return more.length > 0;
    };
    this.setState({ older: { loading: true } });
    let done = false, problems = [];
    try {
      const servers = virtualFolder !== "drafts" && !query.search;
      // What a server sends can belong to conversations that are in the list already: ask on until there are new rows.
      for (let round = 0; !(await next()) && !done && !problems.length && round < 5; round += 1) {
        if (!servers) { done = true; break; }
        const res = await this.rpc("MailRpc.loadOlder", { ...(folderId ? { folderId } : { virtualFolder }), ...(accountId ? { accountId } : {}) });
        done = Boolean(res?.done); problems = res?.problems || [];
        if (done || problems.length) await next();
      }
    } catch (err) {
      this.log.warn("Older mail was not loaded", { code: err?.code, error: err?.message });
      problems = [{ label: "", text: "That did not work. Try again." }];
    }
    const added = Math.max(0, this.state.messages.length - before);
    if (turn === this._listTurn) this.setState({ older: problems.length ? { problems } : done && !this.state.hasMoreMessages ? { done: true } : null });
    return { added, done, problems };
  }

  async selectMessage(messageId) {
    const msg = this.state.messages.find(m => m.id === messageId);
    if (!msg) return;

    let updatedMessages = this.state.messages;
    let selectedMsg = msg;
    if (msg.flags?.unread) {
      selectedMsg = { ...msg, flags: { ...msg.flags, unread: false } };
      updatedMessages = this.state.messages.map(m => m.id === messageId ? selectedMsg : m);
      this.rpc("MailRpc.setFlags", { messageId, flags: { unread: false } }).catch(err => {
        this._changeRefused(messageId, err);
        const back = m => m?.id === messageId ? { ...m, flags: { ...m.flags, unread: true } } : m;
        this.setState({ messages: this.state.messages.map(back), selectedMessage: back(this.state.selectedMessage) });
      });
    }

    this.setState({
      selectedMessageId: messageId,
      selectedMessage: selectedMsg,
      threadMessages: [selectedMsg],
      messages: updatedMessages
    });

    await this.loadThread(selectedMsg);
  }

  /** Opens one mail by its id, also when the open list doesn't show it (a notification, the Assistant). False when it could not be; then it was said. */
  async openMessage(messageId) {
    if (this.state.messages.some(m => m.id === messageId)) { await this.selectMessage(messageId); return true; }
    const mail = await this._wholeMail(messageId);
    if (!mail) return false;
    if (mail.flags?.draft) return this.openDraft(mail.id);
    this.setState({ selectedMessageId: mail.id, selectedMessage: mail, threadMessages: [mail] });
    if (mail.flags?.unread) await this.setFlags(mail.id, { unread: false });
    await this.loadThread(this.state.selectedMessage);
    return true;
  }

  /** One mail with its text, or null when it is gone or could not be read; then that is said. */
  async _wholeMail(messageId) {
    const tr = (key) => globalThis.translationManager?.t(key) ?? key;
    try {
      const mail = await this.rpc("MailRpc.getMessage", { messageId });
      if (mail?.id) return mail;
      this.notice(tr("This mail is no longer here."));
    } catch (err) {
      this.log.warn("A mail could not be read", { code: err?.code, error: err?.message });
      this.notice(tr("The mail could not be opened. Try again."));
    }
    return null;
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

  /** Removes a folder on the mail server; when it was the open one, All Inboxes opens. */
  async deleteFolder(folderId) {
    await this.rpc("MailRpc.deleteFolder", { folderId });
    if (this.state.activeFolder === folderId) await this.setFolder("all-inboxes");
    await this.refreshInboxes();
  }

  /** Empties Trash or Spam of the account the list shows, or of all. What a server did not delete is said. */
  async emptyFolder(folder) {
    const account = this.state.activeAccountId;
    const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
    let result;
    try {
      result = await this.rpc("MailRpc.emptyFolder", { folder, ...(account && account !== "all" ? { accountId: account } : {}) });
    } catch (err) {
      this.log.warn("A folder was not emptied", { folder, code: err?.code, error: err?.message });
      result = { success: false, deleted: 0, problems: [] };
    }
    if (result.problems?.length) this.notice(result.problems.map(p => `${p.label ? `${p.label}: ` : ""}${tr(p.text)}`).join("\n"));
    else if (!result.success) this.notice(tr("That did not work. Try again."));
    await this.refreshMessages();
    await this.refreshInboxes();
    return result;
  }

  async loadThread(message) {
    if (!message) return;
    try {
      const threadId = message.threadId || message.id;
      const thread = await this.rpc("MailRpc.getThread", { threadId });
      if (this.state.selectedMessageId === message.id) {
        const threadMessages = Array.isArray(thread) && thread.length > 0 ? thread : [message];
        const whole = message.bodyOmitted && threadMessages.find(m => m.id === message.id);
        this.setState({ threadMessages, ...(whole ? { selectedMessage: whole } : {}) });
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
      this._changeRefused(messageId, err);
      this.refreshMessages({ quiet: true });
    }
  }

  /** A change to one mail did not work: said above the list, in plain words. */
  _changeRefused(messageId, err) {
    this.log.warn("A change to a mail was refused", { code: err?.code, error: err?.message });
    const row = this.state.messages.find(m => m.id === messageId) || this.state.selectedMessage;
    this.setState({ actionReport: { action: "flags", okCount: 0, total: 1, failed: [{ id: messageId, subject: row?.subject || "", reason: err?.data?.reason || err?.details?.reason || null }], localOnly: 0 } });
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
      result = { failed: rows.map(r => ({ id: r.id, threadId: r.threadId, subject: r.subject || "", reason: null })), localOnly: [] };
    }
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    const localOnly = Array.isArray(result?.localOnly) ? result.localOnly : [];
    await this.refreshMessages({ quiet: true });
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

  /** The mails of a conversation that are in Trash, which is all that Delete Permanently takes. Null, and said, when there are none or it can't be told. */
  async trashedOf(threadId) {
    const tr = (key) => globalThis.translationManager?.t(key) ?? key;
    let ids = null;
    try { ids = (await this.rpc("MailRpc.getThread", { threadId, inTrash: true })).map(m => m.id); } catch (error) { this.log.warn("The mails in Trash could not be read", { code: error?.code, error: error?.message }); }
    if (ids?.length) return ids;
    this.setState({ actionReport: { notice: ids ? tr("This conversation is no longer in Trash, so nothing was deleted.") : tr("That did not work. Try again.") } });
    if (ids) await this.refreshMessages({ quiet: true });
    return null;
  }

  async deleteThread(threadId, permanent = false, messageIds = null) {
    if (!threadId) return null;
    const rowIds = this.state.messages.filter(m => m.threadId === threadId || m.id === threadId).map(m => m.id);
    if (this.state.activeFolder === "drafts" && this.state.selectedMessageId) return this.moveMessages([this.state.selectedMessageId], "trash");
    return this._runListAction("delete", rowIds.length ? rowIds : [threadId], async () => {
      const res = await this.rpc("MailRpc.deleteThread", { threadId, permanent, ...(messageIds ? { messageIds } : {}) });
      return res;
    });
  }

  // A row in Drafts is that draft, not the conversation it answers.
  async moveMessages(messageIds, targetFolderId, { includeThread = this.state.activeFolder !== "drafts" } = {}) {
    const action = targetFolderId === "archive" ? "archive" : targetFolderId === "trash" ? "delete" : targetFolderId === "spam" ? "spam" : "move";
    return this._runListAction(action, messageIds, ids => this.rpc("MailRpc.moveMessages", { messageIds: ids, targetFolderId, includeThread }));
  }

  /** M16: out of the inbox until `until`, or back in it now with null. */
  async snooze(messageIds, until) {
    return this._runListAction(until ? "snooze" : "unsnooze", messageIds, ids => this.rpc("MailRpc.snoozeMails", { messageIds: ids, until }));
  }

  async restoreMessages(messageIds) {
    return this._runListAction("restore", messageIds, ids => this.rpc("MailRpc.restoreMessages", { messageIds: ids, includeThread: true }));
  }

  /** Checks the accounts now. Resolves when the check is over (or goes on behind it), with why an account could not be checked. */
  syncNow(accountId = null) {
    return this._syncing ||= this._syncNow(accountId).finally(() => { this._syncing = null; });
  }

  async _syncNow(accountId) {
    this.setState({ isSyncing: true });
    try {
      const res = await this.rpc("MailRpc.syncNow", accountId ? { accountId } : {});
      if (res?.offline && res.message) this.notice(globalThis.translationManager?.t(res.message) ?? res.message);
      const problems = (res?.accounts || []).filter(a => a.problem).map(a => ({ accountId: a.accountId, label: a.label, ...a.problem }));
      return { success: res?.success !== false, running: res?.status === "running", problems };
    } catch (err) {
      this.log.error("The check for new mail failed", { code: err?.code, error: err?.message });
      this.notice(globalThis.translationManager?.t("That did not work. Try again.") ?? "That did not work. Try again.");
      return { success: false, running: false, problems: [] };
    } finally {
      await this.refreshInboxes();
      await this.refreshMessages({ quiet: !this.state.loadFailed });
      await this.refreshOutbox();
      this.setState({ isSyncing: false });
    }
  }

  /** R8: puts a file of a mail into Downloads; one that is still on the server is fetched first. Returns { path, name }, or null when it did not work (then it is said). */
  async saveAttachment(message, index) {
    const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
    const file = safeAttachmentName(message?.attachments?.[index]?.filename);
    const slow = setTimeout(() => this.notice(tr("Getting {file}…", { file })), 400);
    try {
      const saved = await whenHere(() => this.rpc("MailRpc.saveAttachment", { messageId: message.id, index }));
      this.setState({ actionReport: { notice: tr("{file} is in Downloads.", { file: saved.name }), open: saved.path } });
      return saved;
    } catch (err) {
      this.log.warn("The attached file was not saved", { code: err?.code, error: err?.message });
      this.notice(/^MAIL_/u.test(err?.code || "") ? `${file}: ${tr(err.message)}` : tr("{file} could not be read.", { file }));
      return null;
    } finally { clearTimeout(slow); }
  }

  /** R15: puts the whole mail into Downloads as a file. Returns { path, name }, or null when it did not work (then it is said). */
  async saveMailAsFile(message) {
    const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
    const slow = setTimeout(() => this.notice(tr("Getting the mail…")), 400);
    try {
      const saved = await whenHere(() => this.rpc("MailRpc.saveMail", { messageId: message.id }));
      this.setState({ actionReport: { notice: tr("{file} is in Downloads.", { file: saved.name }) } });
      return saved;
    } catch (err) {
      this.log.warn("The mail was not saved as a file", { code: err?.code, error: err?.message });
      this.notice(tr(/^MAIL_/u.test(err?.code || "") ? err.message : "The mail could not be saved."));
      return null;
    } finally { clearTimeout(slow); }
  }

  async refreshOutbox() {
    try {
      const list = await this.rpc("MailRpc.getOutbox", {});
      const outboxMessages = Array.isArray(list) ? list : [];
      this.setState({ outboxMessages, outboxCount: outboxMessages.length });
      this._followUndo(outboxMessages);
    } catch (err) {
      this.log.warn("refreshOutbox warning:", err.message);
    }
  }

  /** W14: the offer to take a mail back goes when the mail does; one that then could not be sent says why. */
  _followUndo(outboxMessages) {
    const id = this.state.actionReport?.undo;
    if (!id) return;
    const item = outboxMessages.find(o => o.id === id);
    if (["HELD", "LATER"].includes(item?.reason?.code) || item?.status === "sending") return;
    this.dismissActionReport();
    if (item) this.mailLeft({ success: false, reason: item.reason });
    else { this.refreshInboxes(); this.refreshMessages({ quiet: true }); }
  }

  /** Undo after Send: the mail is open again as it was. */
  async undoSend() {
    const id = this.state.actionReport?.undo;
    if (!id) return false;
    this.setState({ actionReport: null });
    return Boolean((await this.editOutbox(id))?.draftId);
  }

  /** Send again: everything that did not go, or one mail. */
  async retryOutbox(id = null, { sendAgain = false } = {}) {
    this.setState({ isSyncing: true });
    try {
      return await this._outboxAction("MailRpc.retryOutbox", { ...(id ? { id } : {}), ...(sendAgain ? { sendAgain } : {}) });
    } finally {
      this.setState({ isSyncing: false });
    }
  }

  /** Takes a mail out of the Outbox and opens it to be corrected. */
  async editOutbox(id) {
    const res = await this._outboxAction("MailRpc.editOutbox", { id });
    if (res?.draftId) await this.openDraft(res.draftId);
    if (res?.mayHaveArrived) this.notice(globalThis.translationManager?.t(MAY_HAVE_ARRIVED) ?? MAY_HAVE_ARRIVED);
    return res;
  }

  discardOutbox(id) { return this._outboxAction("MailRpc.discardOutbox", { id }); }
  markOutboxSent(id) { return this._outboxAction("MailRpc.markOutboxSent", { id }); }

  async _outboxAction(method, args) {
    const tr = (key) => globalThis.translationManager?.t(key) ?? key;
    let res = null;
    try {
      res = await this.rpc(method, args);
      if (res?.success === false && !res.queued) this.notice(tr(res.error));
    } catch (err) {
      this.log.error("An Outbox action failed", { method, code: err?.code, error: err?.message });
      this.notice(tr("That did not work. The mail is still in the Outbox."));
    }
    await this.refreshOutbox();
    this.refreshInboxes();
    if (this.state.activeFolder !== "outbox") this.refreshMessages({ quiet: true });
    return res;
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

  setThemeMode(themeMode) { this.setState({ themeMode }); }
  toggleThemeMode() { this.setThemeMode(this.state.themeMode === "light" ? "dark" : "light"); }

  /** The composer beside the mails ("dock") or over the whole window ("full"). */
  setComposerMode(mode) {
    if (this.state.composer?.isOpen) this.setState({ composer: { ...this.state.composer, mode } });
  }

  /** M11: Report Spam, or Not Spam while Spam is open. */
  async spamMessages(rowIds = this.actionTargets()) {
    return this.moveMessages(rowIds, this.state.activeFolder === "spam" ? "inbox" : "spam");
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

  /** Opens an answer or a forward. `body`: text above the signature and the quoted mail. Sends nothing. */
  openReplyComposer(parentMessage, type = "reply", { body = "" } = {}) {
    if (!parentMessage) return false;
    if (parentMessage.flags?.draft) return this.openDraft(parentMessage.id); // an unfinished mail is continued, not answered
    if (parentMessage.bodyOmitted) return this._wholeMail(parentMessage.id).then(whole => whole ? this.openReplyComposer({ ...whole, bodyOmitted: false }, type, { body }) : false);
    const fromAddr = parentMessage.from?.address || "";
    const fromName = parentMessage.from?.name || fromAddr;
    const person = t => typeof t === "string" ? { name: t, address: t, email: t } : { name: t.name || t.address || t.email, address: t.address || t.email, email: t.address || t.email };
    const people = list => (list || []).map(person).filter(t => t.address);
    const own = new Set(this.state.accounts.map(a => String(a.email || "").toLowerCase()));
    // Answering one's own sent mail goes on to the people it went to; otherwise Reply-To, when the sender asks for it.
    const mine = own.has(fromAddr.toLowerCase()) && people(parentMessage.to).some(t => !own.has(t.address.toLowerCase()));
    const replyTo = people(Array.isArray(parentMessage.replyTo) ? parentMessage.replyTo : [parentMessage.replyTo].filter(Boolean));
    let to = [];
    let cc = [];
    if (type === "reply" || type === "replyAll") to = mine ? people(parentMessage.to) : replyTo.length ? replyTo : people([parentMessage.from].filter(Boolean));
    if (type === "replyAll") {
      const taken = new Set([...own, ...to.map(t => t.address.toLowerCase())]);
      cc = [...(mine ? [] : people(parentMessage.to)), ...people(parentMessage.cc)].filter(t => { const a = t.address.toLowerCase(); return !taken.has(a) && taken.add(a); });
    }

    const prefix = type === "forward" ? "Fwd: " : "Re: ";
    const rawSub = parentMessage.subject || "";
    const subject = rawSub.toLowerCase().startsWith(prefix.toLowerCase()) ? rawSub : `${prefix}${rawSub}`;

    const dateStr = parentMessage.date ? new Date(parentMessage.date).toLocaleString() : "";
    const quoted = { date: dateStr, name: fromName === fromAddr ? fromAddr : `${fromName} <${fromAddr}>` };
    // label-ok: goes into the mail that is sent, not onto the page
    const quotedHeader = `<p></p><hr><p dir="auto"><b>${esc(globalThis.translationManager?.t("On {date}, {name} wrote:", quoted) ?? `On ${quoted.date}, ${quoted.name} wrote:`)}</b></p>`;
    const quotedBody = parentMessage.bodyHtml || `<p>${esc(parentMessage.bodyText || "").replace(/\n/g, "<br>")}</p>`;
    const accountId = parentMessage.accountId || this.state.accounts[0]?.accountId || "default";
    const bodyHtml = `${body ? textHtml(body) : "<p><br></p>"}${signatureHtml(this.signatureOf(accountId))}${quotedHeader}<blockquote>${quotedBody}</blockquote>`;

    const draft = {
      accountId, signed: true,
      to,
      cc,
      bcc: [],
      subject,
      bodyHtml,
      bodyText: "",
      attachments: type === "forward" ? (parentMessage.attachments || []).map((a, index) => ({ ...a, receivedIn: { messageId: parentMessage.id, index } })) : [],
      inReplyTo: parentMessage.messageIdHeader || parentMessage.id,
      references: [parentMessage.references, parentMessage.messageIdHeader || parentMessage.id].filter(Boolean).join(" "),
      threadId: parentMessage.threadId || parentMessage.id,
      isReply: type === "reply" || type === "replyAll",
      isForward: type === "forward"
    };

    return this.openComposer(draft, "dock");
  }

  /** Opens a saved draft where it was left (docs/usage.md W2). */
  async openDraft(draftId) {
    const m = await this.rpc("MailRpc.getMessage", { messageId: draftId });
    if (!m?.flags?.draft) return false;
    return this.openComposer({
      draftId: m.id, revision: m.revision, accountId: m.accountId, to: m.to || [], cc: m.cc || [], bcc: m.bcc || [], subject: m.subject || "",
      // A draft saved without formatting has its plain text in both places.
      bodyHtml: m.bodyHtml === m.bodyText ? "" : (m.bodyHtml || ""), bodyText: m.bodyText || "", attachments: m.attachments || [],
      inReplyTo: m.inReplyTo || undefined, references: m.references || undefined, threadId: m.threadId || undefined
    });
  }

  /** Opens the composer. One already open is saved and closed first; when it can't be saved it stays, and false comes back. */
  openComposer(draft = null, mode = "dock") {
    if (this.state.composer?.isOpen) {
      if (draft?.draftId && this.state.composer.draft?.draftId === draft.draftId) return Promise.resolve(true);
      return this.closeComposer().then(closed => closed && this._showComposer(draft, mode));
    }
    return Promise.resolve(this._showComposer(draft, mode));
  }

  signatureOf(accountId) { return this.state.accounts.find(a => a.accountId === accountId)?.signature || ""; }

  /** All signatures of an account as { name, text }; the first is used by itself. */
  signaturesOf(accountId) {
    const account = this.state.accounts.find(a => a.accountId === accountId);
    return [{ name: "", text: account?.signature || "" }, ...(account?.moreSignatures || [])].filter(({ text }) => text);
  }

  /** W13: a new mail starts with the signature of its account. */
  _signed(draft) {
    const signature = draft.draftId || draft.signed ? "" : this.signatureOf(draft.accountId);
    if (!signature) return draft;
    return draft.bodyText && !draft.bodyHtml ? { ...draft, bodyText: `${draft.bodyText}\n\n-- \n${signature}` } : { ...draft, bodyHtml: `${draft.bodyHtml || "<p><br></p>"}${signatureHtml(signature)}` };
  }

  _showComposer(draft, mode) {
    const empty = { accountId: this.state.accounts[0]?.accountId || "default", to: [], cc: [], bcc: [], subject: "", bodyHtml: "", bodyText: "", attachments: [] };
    this._composerCount = (this._composerCount || 0) + 1;
    this.setState({ composer: { isOpen: true, key: this._composerCount, mode, draft: this._signed({ ...empty, ...draft }), isDirty: false } });
    return true;
  }

  /** Closes the composer once its draft is saved; false when it could not be saved and stays open. */
  async closeComposer({ save = true } = {}) {
    if (!this.state.composer?.isOpen) return true;
    const { key } = this.state.composer;
    if (save && this.saveOpenDraft && !(await this.saveOpenDraft())) return false;
    if (this.state.composer?.key === key) this.setState({ composer: { isOpen: false, mode: "dock", draft: null, isDirty: false } });
    if (save && this.state.activeFolder === "drafts") this.refreshMessages({ quiet: true });
    return true;
  }

  /** One line above the list, in the place of the list actions' report. */
  notice(text) {
    this.setState({ actionReport: { notice: text } });
  }

  /** After Send: what became of the mail. */
  mailLeft(result) {
    const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
    if (result?.undoUntil) this.setState({ actionReport: { notice: tr("The mail is sent in a few seconds."), undo: result.outboxId } });
    else if (result?.sendAt) this.setState({ actionReport: { notice: tr("The mail is sent on {time}, if this computer is on then and you are signed in. It waits in the Outbox.", { time: longTime(result.sendAt) }), undo: result.outboxId } });
    else if (result?.sending) this.notice(tr("The mail is still being sent. It is in the Outbox until the mail server has taken it."));
    else if (!result?.success) this.notice(tr("The mail is not sent yet. It is in the Outbox: {reason}", { reason: tr(result?.reason?.text || "Waiting to be sent.", result?.reason?.values) }));
    this.refreshInboxes();
    this.refreshMessages({ quiet: true });
    this.refreshOutbox();
  }

  destroy() {
    if (this._disposed) return;
    this._disposed = true;
    clearTimeout(this._askAgain); this._askAgain = null;
    for (const cleanup of this._socketCleanups.splice(0)) cleanup();
    this.subscribers.clear();
  }
}
