import { Logger } from "@appmage/app-sdk";
import { ComposeStates } from "./ComposeStates.js";
import { ASK_AGAIN_MS, waitsToOpen } from "@appmage/app-sdk/waiting-to-open";
import { tr } from "./words.js";

/**
 * ChatStateStore
 * Reactive State Store for AppMageOS Unified Chat.
 * Manages conversation lists, active message streams, smart views, drafts,
 * presence, reactions, and responsive navigation state.
 */
export class ChatStateStore {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(appClient) {
    this.appClient = appClient;
    this.listeners = new Set();
    this._disposed = false;
    this._socketCleanups = [];

    this.state = {
      conversations: [],
      activeConversationId: null,
      activeMessages: [],
      activeThreadRootId: null,
      threadMessages: [],
      sources: [],
      activeFilter: "all",    // "all" | "unread" | "read" | "pinned" | "muted" | "archived" | "direct" | "group"
      activeSourceId: null,
      activeSort: "recent",   // "recent" | "unread_first" | "alphabetical"
      searchQuery: "",
      searchResults: [],
      isSearching: false,
      presenceMap: new Map(),
      typingMap: new Map(),
      isRightPanelOpen: false,
      rightPanelMode: "info", // "info" | "thread"
      mobileView: "list",     // "list" | "chat" | "info" | "thread"
      isSyncing: false,
      isConversationLoading: false,
      waiting: null,           // why the chats can't be opened yet (usage.md U3)
      listError: null,         // why the conversations, the found messages or the open conversation can't be shown
      searchError: null,
      messagesError: null,
      forwarding: null,        // { text, files } of the message a conversation is being chosen for
      goTo: null,              // the message to bring into view with the next render
      waitingForHistory: false, // the phone was asked for the messages of an empty conversation
      mediaFetches: new Map(), // message id -> { busy } or { error }: a file being fetched, or why it was not
      hasMoreConversations: false,
      pinnedMessagesMap: new Map() // conversationId -> PinnedMessage[]
    };
    this._cutOffSince = new Map(); // source id -> since when it is known here that it isn't connected
    this._conversationsOffset = 0;
    this._messageCache = new Map(); // conversationId -> { messages, hasOlder, lastAccessedAt }

    this._selectionGeneration = 0;
    this._conversationsRefreshGeneration = 0;

    /** What is being written, for each conversation. Its last save also goes through while the view closes. */
    this.compose = new ComposeStates({ rpc: (method, params) => this.finalRpc(method, params), changed: () => this.notify() });

    this._setupSocketListeners();
    this._watchFront();
  }

  _cacheConversationMessages(conversationId, messages, hasOlder = true) {
    if (!conversationId) return;
    if (this._messageCache.has(conversationId)) {
      const entry = this._messageCache.get(conversationId);
      entry.messages = messages;
      entry.hasOlder = hasOlder;
      entry.lastAccessedAt = Date.now();
      this._messageCache.delete(conversationId);
      this._messageCache.set(conversationId, entry);
    } else {
      if (this._messageCache.size >= 30) {
        const oldestKey = this._messageCache.keys().next().value;
        this._messageCache.delete(oldestKey);
      }
      this._messageCache.set(conversationId, {
        messages: messages.slice(-100),
        hasOlder,
        lastAccessedAt: Date.now()
      });
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Coalesce bursts of state changes (history-sync ingest, media updates,
  // reactions) into a single render per frame. Without this the timeline
  // tears down and rebuilds its DOM dozens of times a second -> visible
  // flicker and scroll jank.
  notify() {
    if (this._disposed || this._notifyScheduled) return;
    this._notifyScheduled = true;
    const flush = () => {
      this._notifyScheduled = false;
      this._notifyFrame = null;
      if (this._disposed) return;
      for (const listener of this.listeners) {
        try {
          listener(this.state);
        } catch (err) {
          this.log.error("Listener error:", err);
        }
      }
    };
    if (typeof requestAnimationFrame === "function") this._notifyFrame = requestAnimationFrame(flush);
    else Promise.resolve().then(flush);
  }

  // Force a synchronous notify (used where the caller needs the DOM updated
  // before it reads layout, e.g. scroll restoration).
  notifyNow() {
    if (this._disposed) return;
    if (this._notifyFrame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this._notifyFrame);
    this._notifyFrame = null;
    this._notifyScheduled = false;
    for (const listener of this.listeners) {
      try { listener(this.state); } catch (err) { this.log.error("Listener error:", err); }
    }
  }

  _debouncedRefreshConversations(delay = 400) {
    if (this._disposed) return;
    clearTimeout(this._refreshConvDebounce);
    this._refreshConvDebounce = setTimeout(() => this.refreshConversations(), delay);
  }

  async rpc(method, params = {}) {
    if (this._disposed) throw Object.assign(new Error("Chat view closed"), { code: "CONTRACT_CLOSED" });
    return this.finalRpc(method, params);
  }

  async finalRpc(method, params = {}) {
    if (typeof this.appClient?.rpcClient?.call === "function") {
      return this.appClient.rpcClient.call(method, params);
    }
    if (typeof this.appClient?.rpc === "function") {
      return this.appClient.rpc(method, params);
    }
    if (typeof this.appClient?.callRpc === "function") {
      return this.appClient.callRpc(method, params);
    }
    if (typeof window !== "undefined") {
      const client = window.appClient || window.__AB_SESSION__?.appClient;
      if (typeof client?.rpcClient?.call === "function") return client.rpcClient.call(method, params);
      if (typeof client?.rpc === "function") return client.rpc(method, params);
      if (typeof client?.callRpc === "function") return client.callRpc(method, params);
    }
    const [serviceName, methodName] = method.split(".");
    const res = await fetch(`/api/rpc/${serviceName}/${methodName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params)
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || data.error);
    return data.result;
  }

  async refreshSources() {
    try {
      this.state.sources = (await this.rpc("ChatRpc.getSources")) || [];
      this.notify();
    } catch (err) {
      this.log.warn("Error refreshing sources:", err.message);
    }
  }

  /** The answer about chats deleted on the phone (usage.md D4). */
  async answerDeletedChats(sourceId, remove) {
    try {
      await this.rpc("ChatRpc.answerDeletedChats", { sourceId, remove });
    } catch (error) {
      this.log.warn("The answer about deleted chats was not taken", { error: error?.message });
    }
    await this.refreshSources(); // still asks when it was not taken
  }

  /**
   * The account a person should know about (usage.md A4): one that was unlinked, else one that isn't connected and has not
   * been for a moment, as each start begins that way.
   */
  accountNotice() {
    const lost = (this.state.sources || []).filter((s) => s.connection === "logged_out" || s.connection === "disconnected");
    const cutOff = new Set(lost.map((s) => s.id));
    for (const id of this._cutOffSince.keys()) if (!cutOff.has(id)) this._cutOffSince.delete(id);
    for (const id of cutOff) if (!this._cutOffSince.has(id)) this._cutOffSince.set(id, Date.now());
    const unlinked = lost.find((s) => s.connection === "logged_out");
    if (unlinked) return { source: unlinked, unlinked: true };
    const waits = lost.map((source) => ({ source, left: this._cutOffSince.get(source.id) + ChatStateStore.CUT_OFF_MS - Date.now() }));
    const shown = waits.find((w) => w.left <= 0);
    if (shown) return { source: shown.source, unlinked: false };
    clearTimeout(this._noticeTimer);
    if (waits.length) {
      this._noticeTimer = setTimeout(() => this.notify(), Math.min(...waits.map((w) => w.left)) + 20);
      this._noticeTimer.unref?.();
    }
    return null;
  }

  async resyncSourceFromStart(sourceId) {
    this.state.isSyncing = true;
    this.notify();
    try {
      const result = await this.rpc("ChatRpc.resyncSourceFromStart", { sourceId });
      this.state.activeConversationId = null;
      this.state.activeMessages = [];
      await Promise.all([this.refreshSources(), this.refreshConversations()]);
      return result;
    } finally {
      this.state.isSyncing = false;
      this.notify();
    }
  }

  /** The chats can't be opened yet: say why, and look again until they are open (the server tries by itself). */
  _waitToOpen(waiting) {
    if (this._disposed) return;
    this.state.waiting = waiting;
    this.state.listError = null;
    clearTimeout(this._askAgain);
    this._askAgain = setTimeout(() => { void this.refreshConversations(); }, this.askAgainMs ?? ASK_AGAIN_MS);
    this.notify();
  }

  _isOpen() {
    this.state.waiting = null;
    clearTimeout(this._askAgain); this._askAgain = null;
    void this.refreshSources();
    for (const resolve of (this._whenOpen || []).splice(0)) resolve();
  }

  /** Resolves once the chats can be used: at once, unless Chat waits for free space. */
  async opened() {
    if (this.state.waiting) await new Promise((resolve) => { (this._whenOpen ||= []).push(resolve); });
  }

  /** After a failed start: the accounts too, not only the conversations. */
  reload() { return this.init(); }

  async init() {
    await Promise.all([
      this.refreshSources(),
      this.refreshConversations()
    ]);
    // Nothing is opened on its own: opening a conversation marks it read and shows it, so only the person
    // (or a launch that names one, e.g. a notification) opens it. The list shows "Select a conversation".
  }

  _setupSocketListeners() {
    if (typeof window === "undefined") return;

    const io = window.__AB_IO__ || window.io;
    const socket = this.appClient?.socket || (io ? io() : null);
    if (!socket) return;
    this._ownedSocket = this.appClient?.socket ? null : socket;
    const listen = (event, callback) => { socket.on(event, callback); this._socketCleanups.push(() => socket.off(event, callback)); };

    listen("chat-message-added", (msg) => {
      this._handleIncomingMessage(msg);
    });

    listen("chat-message-updated", (msg) => {
      this._handleUpdatedMessage(msg);
    });

    listen("chat-message-removed", ({ id, conversationId } = {}) => {
      this._handleRemovedMessage(id, conversationId);
    });

    listen("chat-reaction-added", ({ messageId, reactionText, identityId }) => {
      this._handleReactionAdded(messageId, reactionText, identityId);
    });

    listen("chat-reaction-removed", ({ messageId, reactionText, identityId }) => {
      this._handleReactionRemoved(messageId, reactionText, identityId);
    });

    listen("chat-presence-updated", (data) => {
      if (!this.state.presences) this.state.presences = {};
      this.state.presences[data.conversationId] = data;
      this.notify();
    });

    listen("chat-pin-updated", ({ conversationId, messageId, pinned }) => {
      this._handlePinUpdated(conversationId, messageId, pinned);
    });

    listen("chat-conversation-created", () => {
      this._debouncedRefreshConversations();
    });

    listen("chat-conversations-refresh", () => {
      this._debouncedRefreshConversations();
    });

    listen("chat-conversation-updated", (conv) => {
      if (conv?.id) {
        const existing = this.state.conversations.find(c => c.id === conv.id);
        if (existing) {
          const moved = ["isArchived", "isBlocked"].some((key) => key in conv && Boolean(conv[key]) !== Boolean(existing[key]));
          Object.assign(existing, conv);
          this._applyLocalSort();
          this.notify();
          if (moved) this._debouncedRefreshConversations(); // it belongs to another list now
          return;
        }
        if (this._opened?.id === conv.id) { Object.assign(this._opened, conv); this.notify(); }
      }
      this._debouncedRefreshConversations();
    });

    // An account connected, was cut off or was unlinked.
    listen("chat-source-updated", () => {
      clearTimeout(this._refreshSourcesDebounce);
      this._refreshSourcesDebounce = setTimeout(() => void this.refreshSources(), 300);
    });

    listen("chat-draft-changed", (change) => {
      if (change?.conversationId) this.compose.received(change);
    });

    listen("chat-conversation-cleared", ({ conversationId } = {}) => this._emptied(conversationId));

    listen("chat-conversation-deleted", ({ conversationId, mergedInto } = {}) => {
      if (conversationId && mergedInto) {
        // The same person under one conversation now: the person stays with them, and so does what they were writing.
        this.compose.merge(conversationId, mergedInto);
        if (this.state.activeConversationId === conversationId) void this.selectConversation(mergedInto, { byPerson: this._openedForPerson !== conversationId });
      }
      if (conversationId) {
        this.state.conversations = this.state.conversations.filter(c => c.id !== conversationId);
        if (this.state.activeConversationId === conversationId) {
          this.state.activeConversationId = null;
          this.state.activeMessages = [];
        }
        this.notify();
      }
      this._debouncedRefreshConversations();
    });

    listen("chat-group-participants-changed", ({ conversationId } = {}) => {
      const shown = this.state.isRightPanelOpen && this.state.rightPanelMode === "info" ? this.getActiveConversation() : null;
      if (shown && shown.providerConversationId === conversationId) void this.loadGroupMembers(shown.id);
      else if (this.state.group) this.state.group = null; // asked for again when it is opened
    });

    listen("chat-blocklist-updated", () => {
      this._debouncedRefreshConversations();
    });
  }

  destroy() {
    if (this._disposed) return;
    void this.compose.flush();
    this._disposed = true;
    this._selectionGeneration++; this._conversationsRefreshGeneration++;
    clearTimeout(this._refreshConvDebounce); clearTimeout(this._refreshSourcesDebounce); clearTimeout(this._noticeTimer); clearTimeout(this._markReadDebounce); clearTimeout(this._historyTimer); clearTimeout(this._askAgain);
    this._refreshConvDebounce = null; this._markReadDebounce = null;
    if (this._notifyFrame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this._notifyFrame);
    this._notifyFrame = null; this._notifyScheduled = false;
    for (const cleanup of this._socketCleanups.splice(0)) cleanup();
    this._ownedSocket?.disconnect?.(); this._ownedSocket = null;
    this.listeners.clear(); this._messageCache.clear();
  }

  async sendTypingPresence(conversationId, isTyping) {
    if (!conversationId) return;
    try {
      await this.rpc("ChatRpc.sendPresence", { conversationId, presence: isTyping ? "composing" : "paused" });
    } catch {}
  }

  /** Whether a person can see the open chat: Chat's window is in front, and on a narrow one the chat isn't behind the list. */
  _inFront() {
    const doc = globalThis.document;
    if (this.state.mobileView === "list" && globalThis.window?.innerWidth < 768) return false;
    return doc?.visibilityState !== "hidden" && doc?.hasFocus?.() !== false;
  }

  /**
   * Marks the open chat read, which the other people see (blue ticks), so only what the person could see (usage.md R1).
   * Behind another window it is read once they come back to it; one the Assistant opened, once they use it.
   */
  _markRead(conversationId, { seen = this._inFront() } = {}) {
    if (this._disposed || conversationId !== this.state.activeConversationId || this._openedForPerson === conversationId) return;
    this._unseen = seen ? null : conversationId;
    if (!seen) return;
    this.rpc("ChatRpc.markConversationRead", { conversationId }).catch(() => {});
    const conv = this.state.conversations.find((c) => c.id === conversationId);
    if (conv) { conv.unreadCount = 0; conv.markedUnread = false; }
    this.notify();
  }

  /** The window came to the front, or a person used it (their own key or press says so even where the focus isn't told). */
  _watchFront() {
    const back = () => { if (this._unseen) this._markRead(this._unseen); };
    const used = (event) => { if (this._unseen && event.isTrusted && !(this.state.mobileView === "list" && globalThis.window?.innerWidth < 768)) this._markRead(this._unseen, { seen: true }); };
    for (const [target, type, listener] of [[globalThis.window, "focus", back], [globalThis.document, "visibilitychange", back], [globalThis.document, "pointerdown", used], [globalThis.document, "keydown", used]]) {
      if (!target?.addEventListener) continue;
      target.addEventListener(type, listener, true);
      this._socketCleanups.push(() => target.removeEventListener?.(type, listener, true));
    }
  }

  _handleIncomingMessage(msg) {
    if (msg.conversationId === this.state.activeConversationId) {
      const existingIdx = this.state.activeMessages.findIndex(m => m.id === msg.id);
      if (existingIdx !== -1) {
        this.state.activeMessages[existingIdx] = msg;
      } else {
        const msgTime = new Date(msg.sentAt).getTime();
        const insertAt = this.state.activeMessages.findIndex(m => new Date(m.sentAt).getTime() > msgTime);
        if (insertAt === -1) {
          this.state.activeMessages.push(msg);
        } else {
          this.state.activeMessages.splice(insertAt, 0, msg);
        }
      }
      this.notify();
      // Read when it is open and in front (debounced -- a history burst
      // must not fire hundreds of mark-read RPCs).
      clearTimeout(this._markReadDebounce);
      this._markReadDebounce = setTimeout(() => {
        this._markRead(msg.conversationId);
      }, 800);
    }

    // Update bounded message cache
    if (this._messageCache.has(msg.conversationId)) {
      const entry = this._messageCache.get(msg.conversationId);
      if (!entry.messages.some(m => m.id === msg.id)) {
        entry.messages.push(msg);
        if (entry.messages.length > 100) entry.messages.shift();
      }
    }

    if (this.state.activeThreadRootId && msg.threadRootMessageId === this.state.activeThreadRootId) {
      this.state.threadMessages.push(msg);
    }

    // Granular in-place conversation item update to prevent broad RPC refresh storms
    const conv = this.state.conversations.find(c => c.id === msg.conversationId);
    if (conv) {
      conv.lastActivityAt = msg.sentAt;
      conv.lastMessagePreview = msg.parts?.[0]?.textContent || (msg.parts?.[0]?.kind ? `[${msg.parts[0].kind}]` : "Message");
      if (msg.conversationId !== this.state.activeConversationId && !msg.isFromSelf) {
        conv.unreadCount = (conv.unreadCount || 0) + 1;
        conv.markedUnread = false;
      }
      this._applyLocalSort();
      this.notify();
    } else {
      this._debouncedRefreshConversations();
    }
  }

  _handleUpdatedMessage(msg) {
    if (msg.conversationId === this.state.activeConversationId) {
      const idx = this.state.activeMessages.findIndex(m => m.id === msg.id);
      if (idx !== -1) {
        this.state.activeMessages[idx] = msg;
        this.notify();
      }
    }
    if (this._messageCache.has(msg.conversationId)) {
      const entry = this._messageCache.get(msg.conversationId);
      const cIdx = entry.messages.findIndex(m => m.id === msg.id);
      if (cIdx !== -1) entry.messages[cIdx] = msg;
    }
  }

  // Delete for me on another device (Chat usage.md, Behaviour > Deletes and edits made elsewhere): no placeholder.
  _handleRemovedMessage(id, conversationId) {
    if (!id) return;
    const before = this.state.activeMessages.length;
    this.state.activeMessages = this.state.activeMessages.filter(m => m.id !== id);
    if (Array.isArray(this.state.threadMessages)) this.state.threadMessages = this.state.threadMessages.filter(m => m.id !== id);
    const entry = this._messageCache.get(conversationId);
    if (entry) entry.messages = entry.messages.filter(m => m.id !== id);
    if (this.state.activeMessages.length !== before) this.notify();
  }

  _handlePinUpdated(conversationId, messageId, pinned) {
    if (!this.state.pinnedMessagesMap) this.state.pinnedMessagesMap = new Map();
    let pins = this.state.pinnedMessagesMap.get(conversationId) || [];
    if (pinned) {
      if (!pins.some(p => p.messageId === messageId)) {
        pins = [{ conversationId, messageId, pinnedAt: new Date().toISOString() }, ...pins]; // the newest first, as the server gives them
      }
    } else {
      pins = pins.filter(p => p.messageId !== messageId);
    }
    this.state.pinnedMessagesMap.set(conversationId, pins);
    this.notify();
  }

  _handleReactionAdded(messageId, reaction, identityId) {
    const msg = this.state.activeMessages.find(m => m.id === messageId);
    if (msg) {
      msg.reactions = (msg.reactions || []).filter(r => !identityId || r.identityId !== identityId); // one for each person
      msg.reactions.push({ messageId, reaction, identityId });
      this.notify();
    }
  }

  _handleReactionRemoved(messageId, reaction, identityId) {
    const msg = this.state.activeMessages.find(m => m.id === messageId);
    if (msg && msg.reactions) {
      msg.reactions = msg.reactions.filter(r => !(r.reaction === reaction && r.identityId === identityId));
      this.notify();
    }
  }

  // --- ACTIONS ---

  // Guarded the same way selectConversation() already is (see
  // _selectionGeneration below): this fires on every incoming message with
  // no await between callers, so overlapping getConversations round-trips
  // are routine during WhatsApp history-sync bursts. Without a generation
  // check, an older response arriving after a newer one silently
  // overwrote state.conversations with stale data -- confirmed live
  // 2026-08-27 as the root cause of "data shown is not based on the most
  // recent message."
  static CONVERSATIONS_PAGE_SIZE = 50;
  /** How long an empty conversation says it is loading before it says the messages are not here. */
  static HISTORY_WAIT_MS = 20_000;
  static CUT_OFF_MS = 10_000;

  _buildConversationsFilter() {
    const filter = { limit: ChatStateStore.CONVERSATIONS_PAGE_SIZE };
    if (this.state.activeFilter === "archived") {
      filter.isArchived = true;
    } else {
      filter.isArchived = false;
    }
    if (this.state.activeFilter === "blocked") {
      filter.isBlocked = true;
    } else {
      filter.isBlocked = false;
    }
    if (this.state.activeFilter === "unread") {
      filter.unreadOnly = true;
    } else if (this.state.activeFilter === "read") {
      filter.readOnly = true;
    } else if (this.state.activeFilter === "pinned") {
      filter.isPinned = true;
    } else if (this.state.activeFilter === "muted") {
      filter.isMuted = true;
    } else if (this.state.activeFilter === "direct") {
      filter.kind = "direct";
    } else if (this.state.activeFilter === "group") {
      filter.kind = "group";
    }
    if (this.state.activeSourceId) {
      filter.sourceId = this.state.activeSourceId;
    }
    if (this.state.activeSort) {
      filter.sortOrder = this.state.activeSort;
    }
    return filter;
  }

  // Confirmed live 2026-08-27 ("client is not listing all the threads"):
  // this always fetched a single hard-capped page (limit 50) with no way
  // to see anything past it -- a real account easily has hundreds of
  // non-archived conversations. This resets to page 1; loadMoreConversations
  // below appends subsequent pages via the same filter + an offset.
  async refreshConversations() {
    const generation = ++this._conversationsRefreshGeneration;
    try {
      const filter = this._buildConversationsFilter();
      // As many as the person has scrolled through: the list doesn't get shorter under them.
      filter.limit = Math.max(filter.limit, this._conversationsOffset);
      const convs = await this.rpc("ChatRpc.getConversations", filter);
      if (generation !== this._conversationsRefreshGeneration) return;
      this.state.conversations = convs || [];
      this.state.listError = null;
      if (this.state.waiting) this._isOpen();
      this._conversationsOffset = (convs || []).length;
      this.state.hasMoreConversations = (convs || []).length >= filter.limit;
      this._applyLocalSort();
      this.notify();
    } catch (err) {
      if (generation !== this._conversationsRefreshGeneration) return;
      const waiting = waitsToOpen(err);
      if (waiting) { this._waitToOpen(waiting); return; }
      this.state.waiting = null;
      this.log.error("The conversations could not be loaded", { error: err?.message });
      this.state.listError = tr("Your chats could not be loaded. Try again.");
      this.notify();
    }
  }

  async loadMoreConversations() {
    if (this._loadingMoreConversations || !this.state.hasMoreConversations) return;
    this._loadingMoreConversations = true;
    const generation = this._conversationsRefreshGeneration;
    try {
      const filter = this._buildConversationsFilter();
      filter.offset = this._conversationsOffset || 0;
      const convs = await this.rpc("ChatRpc.getConversations", filter);
      if (generation !== this._conversationsRefreshGeneration) return;
      const existingIds = new Set(this.state.conversations.map(c => c.id));
      const fresh = (convs || []).filter(c => !existingIds.has(c.id));
      this.state.conversations = [...this.state.conversations, ...fresh];
      this._conversationsOffset += (convs || []).length;
      this.state.hasMoreConversations = (convs || []).length >= ChatStateStore.CONVERSATIONS_PAGE_SIZE;
      this._applyLocalSort();
      this.notify();
    } catch (err) {
      this.log.error("loadMoreConversations error:", err);
    } finally {
      this._loadingMoreConversations = false;
    }
  }

  // Confirmed live 2026-08-27: the toolbar's "Sync" button has always
  // called this method, but it never existed on this class at all -- the
  // button was a complete no-op. Now runs the non-destructive metadata
  // repair (see repairConversationMetadata's own comment) for every
  // WhatsApp source, then refetches so corrected names/ordering show up
  // immediately.
  // Answers whether it worked; pressed again meanwhile, it is the same refresh.
  syncMessages() {
    return (this._syncing ||= this._syncMessages().finally(() => { this._syncing = null; }));
  }

  async _syncMessages() {
    this.state.isSyncing = true;
    this.notify();
    const failed = [];
    try {
      const sources = this.state.sources.length ? this.state.sources : (await this.rpc("ChatRpc.getSources")) || [];
      for (const source of sources) {
        if (source.providerType !== "whatsapp") continue;
        await this.rpc("ChatRpc.repairConversationMetadata", { sourceId: source.id }).catch((error) => {
          this.log.warn("The chats of an account were not refreshed", { error: error?.message });
          failed.push(source.displayName || "WhatsApp");
        });
      }
      await this.refreshConversations();
    } catch (error) {
      this.log.warn("The chats were not refreshed", { error: error?.message });
      this.state.listError ||= tr("Your chats could not be loaded. Try again.");
    } finally {
      this.state.isSyncing = false;
      this.notify();
    }
    if (this.state.listError) return { success: false, error: this.state.listError };
    return failed.length ? { success: false, error: tr("The chats of {account} could not be refreshed. Try again when it is connected.", { account: failed.join(", ") }) } : { success: true };
  }

  /** Opens the conversation at one message: a search result, the pinned message (docs/usage.md F2). */
  async openMessage(conversationId, messageId, { byPerson = true } = {}) {
    if (this.state.activeConversationId === conversationId && this.state.activeMessages.some(m => m.id === messageId)) {
      this.state.goTo = messageId;
      this.state.mobileView = "chat";
      this.notify();
      return { success: true };
    }
    await this.selectConversation(conversationId, { fromMessageId: messageId, byPerson });
    if (this.state.activeConversationId !== conversationId || this.state.messagesError || this.state.activeMessages.some(m => m.id === messageId)) return { success: true };
    return { success: false, error: "This message is too far back to be shown here. The chat is open at its newest messages." };
  }

  /** The person clicked, typed or scrolled in the open chat: now it is read. */
  personIsHere() {
    const id = this._openedForPerson;
    if (!id) return;
    this._openedForPerson = null;
    this._markRead(id, { seen: true });
  }

  /** `byPerson: false`: the Assistant opened it, so it stays unread until the person uses it. */
  async selectConversation(id, { fromMessageId = null, byPerson = true } = {}) {
    if (!id) return;
    const generation = ++this._selectionGeneration;
    // One the person already reads stays theirs when the Assistant opens it again.
    if (byPerson) this._openedForPerson = null;
    else if (id !== this.state.activeConversationId) this._openedForPerson = id;
    this.state.activeConversationId = id;
    this.state.activeThreadRootId = null;
    this.state.threadMessages = [];
    this.state.mobileView = "chat";
    this.state.messagesError = null; this.state.waitingForHistory = false; clearTimeout(this._historyTimer);
    void this.compose.open(id);
    void this._rememberOpened(id);

    // Instant Local-First cache render with zero loading spinner
    const cached = this._messageCache.get(id);
    if (!fromMessageId && cached && cached.messages && cached.messages.length > 0) {
      cached.lastAccessedAt = Date.now();
      this.state.activeMessages = [...cached.messages];
      this.state.hasMoreMessages = cached.hasOlder !== false;
      this.state.isConversationLoading = false;
      this.notify();
    } else {
      this.state.activeMessages = [];
      this.state.isConversationLoading = true;
      this.state.hasMoreMessages = true;
      this.notify();
    }

    try {
      const newest = () => this.rpc("ChatRpc.getMessages", { conversationId: id, limit: 50 });
      const [messages, pinned] = await Promise.all([
        fromMessageId ? this.rpc("ChatRpc.getMessages", { conversationId: id, fromMessageId }).then((found) => (found?.length ? found : newest())) : newest(),
        this.rpc("ChatRpc.getPinnedMessages", { conversationId: id }).catch(() => [])
      ]);
      if (generation !== this._selectionGeneration || this.state.activeConversationId !== id) return;

      const freshMessages = messages || [];
      this.state.activeMessages = freshMessages;
      this.state.goTo = freshMessages.some(m => m.id === fromMessageId) ? fromMessageId : null;
      this.state.isConversationLoading = false;
      this.state.hasMoreMessages = freshMessages.length >= 50;
      this._cacheConversationMessages(id, freshMessages, this.state.hasMoreMessages);

      if (pinned && Array.isArray(pinned)) {
        if (!this.state.pinnedMessagesMap) this.state.pinnedMessagesMap = new Map();
        this.state.pinnedMessagesMap.set(id, pinned);
      }

      if (freshMessages.length === 0) {
        this.rpc("ChatRpc.requestConversationBackfill", { conversationId: id }).catch(() => {});
        this.state.waitingForHistory = true;
        this._historyTimer = setTimeout(() => { this.state.waitingForHistory = false; this.notify(); }, ChatStateStore.HISTORY_WAIT_MS);
      }
      // Resolve a missing avatar / placeholder name on open (bounded, one query each).
      const openedConv = this.state.conversations.find(c => c.id === id);
      if (openedConv && !openedConv.avatarBlobId) {
        this.rpc("ChatRpc.requestConversationAvatar", { conversationId: id }).catch(() => {});
      }
      const t = openedConv?.title || "";
      if (!t || t.startsWith("+") || /^\+?[\d\s()-]+$/.test(t) || ["WhatsApp Business Account", "WhatsApp Contact", "WhatsApp Group", "New Chat"].includes(t)) {
        this.rpc("ChatRpc.resolveConversationName", { conversationId: id }).catch(() => {});
      }
      this.notify();

      this._markRead(id);
    } catch (err) {
      if (generation === this._selectionGeneration) {
        this.state.isConversationLoading = false;
        this.state.messagesError = tr("The messages could not be loaded. Try again.");
        this.notify();
      }
      this.log.error("The messages could not be loaded", { error: err?.message });
    }
  }

  /** An open chat that isn't in the shown list (archived, another filter, further down) is asked for by itself. */
  async _rememberOpened(id) {
    if (this.getActiveConversation()) return;
    const conv = await this.rpc("ChatRpc.getConversation", { conversationId: id }).catch(() => null);
    if (conv?.id !== id || this.state.activeConversationId !== id) return;
    this._opened = conv;
    this.notify();
  }

  async loadOlderMessages() {
    if (!this.state.activeConversationId || this.state.activeMessages.length === 0) return 0;
    const conversationId = this.state.activeConversationId;
    const oldest = this.state.activeMessages[0];
    try {
      const older = await this.rpc("ChatRpc.getMessages", {
        conversationId,
        beforeTimestamp: oldest.sentAt,
        limit: 50
      });
      // A conversation switch mid-request must not splice a stale page
      // into whatever's now actually loaded.
      if (this.state.activeConversationId !== conversationId) return 0;
      this.state.hasMoreMessages = (older || []).length >= 50;
      const existingIds = new Set(this.state.activeMessages.map(m => m.id));
      const fresh = (older || []).filter(m => !existingIds.has(m.id));
      if (fresh.length > 0) {
        this.state.activeMessages = [...fresh, ...this.state.activeMessages];
        this.notify();
        return fresh.length;
      }
      // Local SQLite has nothing further -- see requestOlderHistory's own
      // comment (UnifiedChatService.js): confirmed live 2026-08-27 against
      // real WhatsApp Web that genuinely older history can still exist
      // upstream even when our local copy is exhausted, since "load
      // older" previously never actually asked WhatsApp for more. Fire
      // and forget: Baileys delivers the result asynchronously through
      // the normal live-message pipeline (see _handleIncomingMessage's
      // chronological insert, not a blind append, for exactly this case),
      // not as a return value here.
      if (oldest.providerMessageId) {
        this.rpc("ChatRpc.requestOlderHistory", {
          conversationId,
          oldestProviderMessageId: oldest.providerMessageId,
          oldestSentAt: oldest.sentAt
        }).catch(() => {});
      }
    } catch (err) {
      this.log.error("loadOlderMessages error:", err);
    }
    return 0;
  }

  /** Sends what is written in this conversation (docs/usage.md S8). */
  sendComposed(conversationId) {
    return this.compose.send(conversationId);
  }

  /** Sends one text to exactly the conversation, and thread, named. */
  async sendMessage({ conversationId, text, threadRootMessageId, sendKey }) {
    return this.rpc("ChatRpc.sendMessage", { conversationId, text, threadRootMessageId, sendKey });
  }

  /** Fetches the file of a message, once at a time; why it could not be fetched stays with the message until it is tried again. */
  async requestMessageMedia(messageId) {
    const fetches = this.state.mediaFetches;
    if (fetches.get(messageId)?.busy) return;
    fetches.set(messageId, { busy: true });
    this.notify();
    let error = null;
    try {
      const res = await this.rpc("ChatRpc.requestMessageMedia", { messageId });
      if (res?.code) error = tr(res.error);
    } catch { error = tr("The file could not be fetched. Try again."); }
    if (error) fetches.set(messageId, { error });
    else fetches.delete(messageId);
    this.notify();
  }

  /** Opens the conversation with a person, made when there is none. Null when it is open, else the reason in words. */
  async openDirect(params, { text = "" } = {}) {
    try {
      const conv = await this.rpc("ChatRpc.createDirectConversation", params);
      if (!conv?.id) return tr(conv?.error || "The chat could not be started. Try again.", conv?.values);
      await this.refreshConversations();
      if (text) await this._putInBox(conv.id, { text, files: [] }, { once: true });
      void this.selectConversation(conv.id);
      return null;
    } catch (err) {
      this.log.warn("A chat could not be started", { error: err?.message });
      return tr("The chat could not be started. Try again.");
    }
  }

  /**
   * A WhatsApp link (docs/usage.md N5): the chat with its number, or without one the list to choose a chat from, with
   * the link's text in the message box. Sends nothing. Null when done, else the reason in words.
   */
  async openFromLink({ phone = null, text = "" } = {}) {
    if (!phone && !text) return null;
    const source = this.state.sources.find((s) => s.providerType === "whatsapp");
    if (!source) return tr("Add your WhatsApp account in Settings, then open the link again.");
    if (phone) return this.openDirect({ phone, sourceId: source.id }, { text });
    this.state.forwarding = { text, files: [] };
    this.state.mobileView = "list";
    this.notify();
    return null;
  }

  /** Makes a WhatsApp group and opens it. Null when it is there, else the reason in words. */
  async createGroup(params) {
    try {
      const conv = await this.rpc("ChatRpc.createGroup", params);
      if (!conv?.id) return tr(conv?.error || "The group could not be made. Try again.", conv?.values);
      await this.refreshConversations();
      void this.selectConversation(conv.id);
      return null;
    } catch (err) {
      this.log.warn("A group could not be made", { error: err?.message });
      return tr("The group could not be made. Try again.");
    }
  }

  /** The members of the group that is open in the details, as WhatsApp says now. */
  async loadGroupMembers(conversationId) {
    const before = this.state.group?.conversationId === conversationId ? this.state.group : null;
    const group = this.state.group = { conversationId, members: before?.members || null, isAdmin: before?.isAdmin || false, loading: true, error: null };
    this.notify();
    const res = await this.rpc("ChatRpc.getGroupMembers", { conversationId }).catch((err) => { this.log.warn("The members of a group were not loaded", { error: err?.message }); return null; });
    if (this.state.group !== group) return;
    this.state.group = res?.success ? { conversationId, members: res.members, isAdmin: res.isAdmin, loading: false, error: null }
      : { conversationId, members: null, isAdmin: false, loading: false, error: tr(res?.error || "The members could not be loaded. Try again.", res?.values) };
    this.notify();
  }

  /** What changes a group: the answer, with a reason in words when WhatsApp did not take it. The list is asked for again either way. */
  async _changeGroup(method, params) {
    const res = await this.rpc(`ChatRpc.${method}`, params).catch((err) => {
      this.log.warn("A group was not changed", { method, error: err?.message });
      return { success: false, error: "WhatsApp did not confirm this. Look at the members of the group before you try again." };
    });
    if (this.state.group?.conversationId === params.conversationId) void this.loadGroupMembers(params.conversationId);
    return res;
  }
  /** `text` says why someone was not added (null when everyone was), `added` who was. */
  async addGroupMembers(conversationId, phones) {
    const res = await this._changeGroup("addGroupMembers", { conversationId, phones });
    if (res?.success) return { text: null, added: phones };
    const refused = (res?.results || []).filter((r) => !r.success);
    return { text: refused.length ? refused.map((r) => tr(r.error, r.values)).join("\n") : tr(res?.error || "That did not work. Try again.", res?.values), added: (res?.results || []).filter((r) => r.success).map((r) => r.phone) };
  }
  removeGroupMember(conversationId, member) { return this._changeGroup("removeGroupMember", { conversationId, memberId: member.id, name: member.phone || member.id }); }
  leaveGroup(conversationId) { return this._changeGroup("leaveGroup", { conversationId }); }

  async editMessage(messageId, newText) {
    return this.rpc("ChatRpc.editMessage", { messageId, newText });
  }

  async deleteMessage(messageId, { onlyForMe = false } = {}) {
    return this.rpc("ChatRpc.deleteMessage", { messageId, ...(onlyForMe ? { onlyForMe } : {}) });
  }

  /** Sends a message that did not go again; one that may have arrived goes only with sendAgain. */
  async retryMessage(messageId, { sendAgain = false } = {}) {
    return this.rpc("ChatRpc.retryMessage", { messageId, sendAgain });
  }

  async markMessageSent(messageId) {
    return this.rpc("ChatRpc.markMessageSent", { messageId });
  }

  async addReaction(messageId, reaction) {
    return this.rpc("ChatRpc.addReaction", { messageId, reaction });
  }

  /** Pressing the reaction the person already gave takes it back. */
  async toggleReaction(messageId, reaction) {
    const mine = this.state.activeMessages.find(m => m.id === messageId)?.reactions?.some(r => r.identityId === "me" && r.reaction === reaction);
    return mine ? this.removeReaction(messageId, reaction) : this.addReaction(messageId, reaction);
  }

  /** What of a message can be forwarded: its text and its files, or null. */
  static forwardable(message) {
    const parts = message?.deletedAt ? [] : message?.parts || [];
    const text = parts.map(p => p.textContent).filter(Boolean).join("\n");
    const files = parts.filter(p => ["image", "video", "audio", "voice", "voice_note", "document", "file"].includes(p.kind));
    return text || files.length ? { text, files } : null;
  }

  /** The next conversation chosen in the list gets this message in its composer (docs/usage.md C3). Sends nothing. */
  startForward(messageId) {
    const what = ChatStateStore.forwardable(this.state.activeMessages.find(m => m.id === messageId));
    if (!what) return { success: false, error: "This message can't be forwarded." };
    if (what.files.some(p => !p.blobId)) return { success: false, error: "Open this file first, then it can be forwarded." };
    this.state.forwarding = { text: what.text, files: what.files.map(p => ({ blobId: p.blobId, name: p.metadata?.originalFilename || p.metadata?.filename || p.metadata?.fileName || p.kind, mimeType: p.metadata?.mimeType || p.metadata?.mimetype || null })) };
    this.state.mobileView = "list";
    this.notify();
    return { success: true };
  }

  cancelForward() { this.state.forwarding = null; this.notify(); }

  async forwardTo(conversationId, { byPerson = true } = {}) {
    const what = this.state.forwarding;
    if (!what) return { success: false, error: "This message can't be forwarded." };
    this.state.forwarding = null;
    await this._putInBox(conversationId, what);
    await this.selectConversation(conversationId, { byPerson });
    return { success: true };
  }

  /** After what is half-written there. `once`: a link opened twice does not write its text twice. */
  async _putInBox(conversationId, what, { once = false } = {}) {
    await this.compose.open(conversationId); // what is half-written there stays
    const { text } = this.compose.of(conversationId);
    if (what.text && !(once && `\n${text}`.endsWith(`\n${what.text}`))) this.compose.setText(conversationId, [text, what.text].filter(Boolean).join("\n"));
    if (what.files.length) this.compose.addFiles(conversationId, what.files);
  }

  async removeReaction(messageId, reaction) {
    return this.rpc("ChatRpc.removeReaction", { messageId, reaction });
  }

  async pinMessage(messageId, duration = 604800) {
    if (!this.state.activeConversationId) return;
    return this.rpc("ChatRpc.pinMessage", {
      conversationId: this.state.activeConversationId,
      messageId,
      duration
    });
  }

  async unpinMessage(messageId) {
    if (!this.state.activeConversationId) return;
    return this.rpc("ChatRpc.unpinMessage", {
      conversationId: this.state.activeConversationId,
      messageId
    });
  }

  setReplyingTo(message) {
    if (message?.conversationId || this.state.activeConversationId) this.compose.setReply(message?.conversationId || this.state.activeConversationId, message);
  }

  clearReplyingTo(conversationId = this.state.activeConversationId) {
    if (conversationId) this.compose.setReply(conversationId, null);
  }

  /** Another list: it begins at its top. */
  async setFilter(filter) {
    this.state.activeFilter = filter;
    this._conversationsOffset = 0;
    await this.refreshConversations();
  }

  async setSourceFilter(sourceId) {
    this.state.activeSourceId = this.state.activeSourceId === sourceId ? null : sourceId;
    this._conversationsOffset = 0;
    await this.refreshConversations();
  }

  async setSort(sort) {
    this.state.activeSort = sort;
    this._conversationsOffset = 0;
    await this.refreshConversations(); // only the first ones are here: the first of another order are others
  }

  async clearAllFilters() {
    this.state.activeFilter = "all";
    this.state.activeSourceId = null;
    this.state.activeSort = "recent";
    this.state.searchQuery = "";
    this.state.isSearching = false;
    this.state.searchResults = [];
    this.state.searchError = null;
    this._conversationsOffset = 0;
    await this.refreshConversations();
  }

  /** A chat of the list, or the open one. */
  _conversation(id) {
    return this.state.conversations.find(c => c.id === id) || (this._opened?.id === id ? this._opened : null);
  }

  async togglePin(conversationId) {
    const conv = this._conversation(conversationId);
    if (!conv) return;
    const isPinned = !conv.isPinned;
    const res = await this.rpc("ChatRpc.setConversationPinned", { conversationId, isPinned });
    if (res?.success === false) return res;
    conv.isPinned = isPinned;
    await this.refreshConversations();
  }

  async toggleArchive(conversationId) {
    const conv = this._conversation(conversationId);
    if (!conv) return;
    const isArchived = !conv.isArchived;
    const res = await this.rpc("ChatRpc.setConversationArchived", { conversationId, isArchived });
    if (res?.success === false) return res;
    conv.isArchived = isArchived;
    await this.refreshConversations();
  }

  /** Leaves the open chat for the list. */
  closeConversation() {
    this._selectionGeneration++;
    clearTimeout(this._markReadDebounce); clearTimeout(this._historyTimer);
    Object.assign(this.state, { activeConversationId: null, activeMessages: [], activeThreadRootId: null, threadMessages: [], messagesError: null, isConversationLoading: false, waitingForHistory: false, isRightPanelOpen: false, mobileView: "list" });
    this._unseen = null; this._openedForPerson = null;
    this.notify();
  }

  /** Its messages are gone (docs/usage.md D5). */
  _emptied(conversationId) {
    this._messageCache.delete(conversationId);
    this.state.pinnedMessagesMap?.delete(conversationId);
    if (this.state.activeConversationId !== conversationId) return;
    this._selectionGeneration++; // a load under way would bring them back
    clearTimeout(this._historyTimer);
    Object.assign(this.state, { activeMessages: [], threadMessages: [], activeThreadRootId: null, hasMoreMessages: false, waitingForHistory: false, isConversationLoading: false });
    this.notify();
  }

  async clearConversation(conversationId) {
    const res = await this.rpc("ChatRpc.clearConversation", { conversationId });
    if (res?.success) { this._emptied(conversationId); await this.refreshConversations(); }
    return res;
  }

  async deleteConversation(conversationId) {
    await this.compose.settle(conversationId); // or a save under way would bring the draft back
    const res = await this.rpc("ChatRpc.deleteConversation", { conversationId });
    if (!res?.success) return res;
    this._emptied(conversationId);
    this.compose.forget(conversationId);
    this.state.conversations = this.state.conversations.filter(c => c.id !== conversationId);
    if (this.state.activeConversationId === conversationId) this.closeConversation();
    else this.notify();
    return res;
  }

  /** Marked as unread the chat is closed, or it would be read again with the next look at it (docs/usage.md R2). */
  async markUnread(conversationId) {
    const res = await this.rpc("ChatRpc.markConversationUnread", { conversationId });
    if (res?.success === false) return res;
    const conv = this.state.conversations.find(c => c.id === conversationId);
    if (conv) Object.assign(conv, res?.conversation);
    if (this.state.activeConversationId === conversationId) this.closeConversation();
    else this.notify();
    return res;
  }

  /** @param {"8h"|"1w"|"always"|null} muteFor null: not muted any more */
  async setMuted(conversationId, muteFor) {
    const isMuted = Boolean(muteFor);
    const res = await this.rpc("ChatRpc.setConversationMuted", { conversationId, isMuted, ...(isMuted ? { muteFor } : {}) });
    const conv = this._conversation(conversationId);
    if (conv && res?.success !== false) Object.assign(conv, { isMuted, muteUntil: res?.muteUntil || null });
    this.notify();
    return res;
  }

  async toggleBlock(conversationId) {
    const conv = this._conversation(conversationId);
    if (!conv || conv.kind !== "direct") return;
    const isBlocked = !conv.isBlocked;
    const updated = await this.rpc("ChatRpc.setConversationBlocked", { conversationId, isBlocked });
    if (updated?.success === false) return updated;
    Object.assign(conv, updated || { isBlocked });
    this.notify();
  }

  async search(query) {
    this.state.searchQuery = query;
    if (!query.trim()) {
      this.state.isSearching = false;
      this.state.searchResults = [];
      this.state.searchError = null;
      this.notify();
      return;
    }

    this.state.isSearching = true;
    this.state.searchError = null;
    this.notify();

    try {
      const results = await this.rpc("ChatRpc.searchChat", { query: query.trim(), limit: 30 });
      if (this.state.searchQuery !== query) return; // more was typed meanwhile
      this.state.searchResults = results || [];
      this.notify();
    } catch (err) {
      this.log.error("The search failed", { error: err?.message });
      if (this.state.searchQuery !== query) return;
      this.state.searchResults = [];
      this.state.searchError = tr("The search did not work. Try again.");
      this.notify();
    }
  }

  async openThread(rootMessageId) {
    this.state.activeThreadRootId = rootMessageId;
    this.state.rightPanelMode = "thread";
    this.state.isRightPanelOpen = true;
    this.state.mobileView = "thread";

    try {
      const threadMsgs = await this.rpc("ChatRpc.getMessages", {
        conversationId: this.state.activeConversationId,
        threadRootMessageId: rootMessageId
      });
      if (this.state.activeThreadRootId !== rootMessageId) return; // another one was opened meanwhile
      this.state.threadMessages = threadMsgs || [];
      this.notify();
    } catch (err) {
      this.log.error("openThread error:", err);
    }
  }

  closeRightPanel() {
    this.state.isRightPanelOpen = false;
    this.state.activeThreadRootId = null;
    this.state.threadMessages = [];
    if (this.state.mobileView === "thread" || this.state.mobileView === "info") {
      this.state.mobileView = "chat";
    }
    this.notify();
  }

  toggleInfoPanel() {
    if (this.state.isRightPanelOpen && this.state.rightPanelMode === "info") {
      this.closeRightPanel();
    } else {
      this.state.rightPanelMode = "info";
      this.state.isRightPanelOpen = true;
      this.state.group = null; // its members are asked for each time
      this.state.mobileView = "info";
      this.notify();
    }
  }

  setMobileView(view) {
    this.state.mobileView = view;
    this.notify();
  }

  _applyLocalSort() {
    if (!Array.isArray(this.state.conversations)) return;
    const sort = this.state.activeSort || "recent";
    this.state.conversations.sort((a, b) => {
      // Pinned ones come first in every order, as the server gives them.
      if (Boolean(a.isPinned) !== Boolean(b.isPinned)) return a.isPinned ? -1 : 1;
      if (a.isPinned && (a.pinnedRank || 0) !== (b.pinnedRank || 0)) return (b.pinnedRank || 0) - (a.pinnedRank || 0);
      if (sort === "unread_first") {
        const uA = a.unreadCount || Number(Boolean(a.markedUnread));
        const uB = b.unreadCount || Number(Boolean(b.markedUnread));
        if (uA !== uB) return uB - uA;
      } else if (sort === "alphabetical") {
        return (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" });
      }

      const tA = a.lastActivityAt ? new Date(a.lastActivityAt).getTime() : 0;
      const tB = b.lastActivityAt ? new Date(b.lastActivityAt).getTime() : 0;
      if (tA !== tB) return tB - tA;

      return String(a.id || "").localeCompare(String(b.id || ""));
    });
  }

  /** The open chat, also when the shown list doesn't have it. */
  getActiveConversation() {
    const id = this.state.activeConversationId, conv = id ? this._conversation(id) : null;
    if (conv) this._opened = conv;
    return conv;
  }
}
