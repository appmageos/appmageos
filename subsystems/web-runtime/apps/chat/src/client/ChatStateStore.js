import { Logger } from "@appmage/app-sdk";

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
      drafts: new Map(),
      presenceMap: new Map(),
      typingMap: new Map(),
      isRightPanelOpen: false,
      rightPanelMode: "info", // "info" | "thread"
      mobileView: "list",     // "list" | "chat" | "info" | "thread"
      isSyncing: false,
      replyingToMessage: null,
      isConversationLoading: false,
      hasMoreConversations: false,
      pinnedMessagesMap: new Map() // conversationId -> PinnedMessage[]
    };
    this._conversationsOffset = 0;
    this._messageCache = new Map(); // conversationId -> { messages, hasOlder, lastAccessedAt }

    this._selectionGeneration = 0;
    this._conversationsRefreshGeneration = 0;

    this._setupSocketListeners();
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
          Object.assign(existing, conv);
          this._applyLocalSort();
          this.notify();
          return;
        }
      }
      this._debouncedRefreshConversations();
    });

    listen("chat-conversation-deleted", ({ conversationId } = {}) => {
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

    listen("chat-blocklist-updated", () => {
      this._debouncedRefreshConversations();
    });
  }

  destroy() {
    if (this._disposed) return;
    this._disposed = true;
    this._selectionGeneration++; this._conversationsRefreshGeneration++;
    clearTimeout(this._refreshConvDebounce); clearTimeout(this._markReadDebounce);
    this._refreshConvDebounce = null; this._markReadDebounce = null;
    if (this._notifyFrame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this._notifyFrame);
    this._notifyFrame = null; this._notifyScheduled = false;
    for (const cleanup of this._socketCleanups.splice(0)) cleanup();
    this._ownedSocket?.disconnect?.(); this._ownedSocket = null;
    this.listeners.clear(); this._messageCache.clear();
  }

  async sendTypingPresence(isTyping) {
    if (!this.state.activeConversationId) return;
    try {
      await this.rpc("ChatRpc.sendPresence", {
        conversationId: this.state.activeConversationId,
        presence: isTyping ? "composing" : "paused"
      });
    } catch {}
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
      // Auto mark read if conversation is open (debounced -- a history burst
      // must not fire hundreds of mark-read RPCs).
      clearTimeout(this._markReadDebounce);
      this._markReadDebounce = setTimeout(() => {
        this.rpc("ChatRpc.markConversationRead", { conversationId: msg.conversationId }).catch(() => {});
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
        pins.push({ conversationId, messageId, pinnedAt: new Date().toISOString() });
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
      msg.reactions = msg.reactions || [];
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
      const convs = await this.rpc("ChatRpc.getConversations", filter);
      if (generation !== this._conversationsRefreshGeneration) return;
      this.state.conversations = convs || [];
      this._conversationsOffset = (convs || []).length;
      this.state.hasMoreConversations = (convs || []).length >= ChatStateStore.CONVERSATIONS_PAGE_SIZE;
      this._applyLocalSort();
      this.notify();
    } catch (err) {
      this.log.error("refreshConversations error:", err);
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
  async syncMessages() {
    if (this.state.isSyncing) return;
    this.state.isSyncing = true;
    this.notify();
    try {
      const sources = this.state.sources.length ? this.state.sources : await this.rpc("ChatRpc.getSources");
      for (const source of sources) {
        if (source.providerType !== "whatsapp") continue;
        await this.rpc("ChatRpc.repairConversationMetadata", { sourceId: source.id }).catch(() => {});
      }
      await this.refreshConversations();
    } finally {
      this.state.isSyncing = false;
      this.notify();
    }
  }

  async selectConversation(id) {
    if (!id) return;
    const generation = ++this._selectionGeneration;
    this.state.activeConversationId = id;
    this.state.activeThreadRootId = null;
    this.state.threadMessages = [];
    this.state.replyingToMessage = null;
    this.state.mobileView = "chat";

    // Instant Local-First cache render with zero loading spinner
    const cached = this._messageCache.get(id);
    if (cached && cached.messages && cached.messages.length > 0) {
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
      const [messages, draft, pinned] = await Promise.all([
        this.rpc("ChatRpc.getMessages", { conversationId: id, limit: 50 }),
        this.rpc("ChatRpc.getDraft", { conversationId: id }).catch(() => null),
        this.rpc("ChatRpc.getPinnedMessages", { conversationId: id }).catch(() => [])
      ]);
      if (generation !== this._selectionGeneration || this.state.activeConversationId !== id) return;

      const freshMessages = messages || [];
      this.state.activeMessages = freshMessages;
      this.state.isConversationLoading = false;
      this.state.hasMoreMessages = freshMessages.length >= 50;
      this._cacheConversationMessages(id, freshMessages, this.state.hasMoreMessages);

      if (pinned && Array.isArray(pinned)) {
        if (!this.state.pinnedMessagesMap) this.state.pinnedMessagesMap = new Map();
        this.state.pinnedMessagesMap.set(id, pinned);
      }

      if (freshMessages.length === 0) {
        this.rpc("ChatRpc.requestConversationBackfill", { conversationId: id }).catch(() => {});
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
      if (draft) this.state.drafts.set(id, draft);
      this.notify();

      this.rpc("ChatRpc.markConversationRead", { conversationId: id }).catch(() => {});
      const conv = this.state.conversations.find(c => c.id === id);
      if (conv) conv.unreadCount = 0;
      this.notify();
    } catch (err) {
      if (generation === this._selectionGeneration) {
        this.state.isConversationLoading = false;
        this.notify();
      }
      this.log.error("selectConversation error:", err);
    }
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

  async sendMessage(text, media = []) {
    if (!this.state.activeConversationId) return;

    const payload = {
      conversationId: this.state.activeConversationId,
      text: text || ""
    };
    if (Array.isArray(media) && media.length > 0) payload.media = media;
    if (this.state.replyingToMessage?.id) payload.replyToId = this.state.replyingToMessage.id;
    if (this.state.activeThreadRootId) payload.threadRootMessageId = this.state.activeThreadRootId;

    this.state.replyingToMessage = null;
    this.notify();

    return this.rpc("ChatRpc.sendMessage", payload).catch(err => {
      this.log.error("sendMessage failed:", err?.message || err);
      throw err;
    });
  }

  async editMessage(messageId, newText) {
    return this.rpc("ChatRpc.editMessage", { messageId, newText });
  }

  async deleteMessage(messageId) {
    return this.rpc("ChatRpc.deleteMessage", { messageId });
  }

  async addReaction(messageId, reaction) {
    return this.rpc("ChatRpc.addReaction", { messageId, reaction });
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
    this.state.replyingToMessage = message;
    this.notify();
  }

  clearReplyingTo() {
    this.state.replyingToMessage = null;
    this.notify();
  }

  async setFilter(filter) {
    this.state.activeFilter = filter;
    await this.refreshConversations();
  }

  async setSourceFilter(sourceId) {
    this.state.activeSourceId = this.state.activeSourceId === sourceId ? null : sourceId;
    await this.refreshConversations();
  }

  async setSort(sort) {
    this.state.activeSort = sort;
    this._applyLocalSort();
    this.notify();
  }

  async clearAllFilters() {
    this.state.activeFilter = "all";
    this.state.activeSourceId = null;
    this.state.activeSort = "recent";
    this.state.searchQuery = "";
    this.state.isSearching = false;
    this.state.searchResults = [];
    await this.refreshConversations();
  }

  async togglePin(conversationId) {
    const conv = this.state.conversations.find(c => c.id === conversationId);
    if (!conv) return;
    const isPinned = !conv.isPinned;
    await this.rpc("ChatRpc.setConversationPinned", { conversationId, isPinned });
    conv.isPinned = isPinned;
    await this.refreshConversations();
  }

  async toggleArchive(conversationId) {
    const conv = this.state.conversations.find(c => c.id === conversationId);
    if (!conv) return;
    const isArchived = !conv.isArchived;
    await this.rpc("ChatRpc.setConversationArchived", { conversationId, isArchived });
    conv.isArchived = isArchived;
    await this.refreshConversations();
  }

  async toggleMute(conversationId) {
    const conv = this.state.conversations.find(c => c.id === conversationId);
    if (!conv) return;
    const isMuted = !conv.isMuted;
    await this.rpc("ChatRpc.setConversationMuted", { conversationId, isMuted });
    conv.isMuted = isMuted;
    this.notify();
  }

  async toggleBlock(conversationId) {
    const conv = this.state.conversations.find(c => c.id === conversationId);
    if (!conv || conv.kind !== "direct") return;
    const isBlocked = !conv.isBlocked;
    const updated = await this.rpc("ChatRpc.setConversationBlocked", { conversationId, isBlocked });
    Object.assign(conv, updated || { isBlocked });
    this.notify();
  }

  async search(query) {
    this.state.searchQuery = query;
    if (!query.trim()) {
      this.state.isSearching = false;
      this.state.searchResults = [];
      this.notify();
      return;
    }

    this.state.isSearching = true;
    this.notify();

    try {
      const results = await this.rpc("ChatRpc.searchChat", { query: query.trim(), limit: 30 });
      this.state.searchResults = results || [];
      this.notify();
    } catch (err) {
      this.log.error("search error:", err);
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
      if (sort === "unread_first") {
        const uA = a.unreadCount || 0;
        const uB = b.unreadCount || 0;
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

  getActiveConversation() {
    return this.state.conversations.find(c => c.id === this.state.activeConversationId) || null;
  }
}
