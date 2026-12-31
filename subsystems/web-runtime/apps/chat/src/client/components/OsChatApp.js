import { tr } from "../words.js";
import { watchSessionFormats } from "@appmage/app-sdk/region-formats";
import { OsAppShellBase, command, escapeHtml, state } from "@appmage/app-sdk";
import { waitingToOpenText } from "@appmage/app-sdk/waiting-to-open";
import { ChatStateStore } from "../ChatStateStore.js";
import { ChatSidebar } from "./ChatSidebar.js";
import { ChatConversationList } from "./ChatConversationList.js";
import { ChatConversationHeader } from "./ChatConversationHeader.js";
import { ChatMessageTimeline } from "./ChatMessageTimeline.js";
import { ChatComposer } from "./ChatComposer.js";
import { ChatThreadPanel } from "./ChatThreadPanel.js";
import { ChatInfoPanel } from "./ChatInfoPanel.js";
import { NewChatModal } from "./NewChatModal.js";

/**
 * OsChatApp
 * Built-in AppMageOS Unified Chat desktop application:
 * - 3-pane adaptive desktop interface (Sidebar -> Conversation List -> Message Feed + Composer)
 * - Full responsive mobile flow (<768px single pane sliding view)
 * - Multi-provider messaging (WhatsApp, and chats that exist only on this computer)
 */
export class OsChatApp extends OsAppShellBase {
  chatState = state({
    id: "chat.state", description: "Read the actual Chat view, selection, filter and source counts without conversation titles or message contents.",
    subscribe(notify) { this._chatObservers.add(notify); return () => this._chatObservers.delete(notify); }
  }, function () {
    const value = this.store?.state || {};
    const { reason = null, neededBytes = null, freeBytes = null } = value.waiting || {};
    return { phase: !this._chatLoaded ? "loading" : value.waiting ? "waiting" : "ready", waiting: value.waiting ? { reason, neededBytes, freeBytes } : null, filter: value.activeFilter || null,
      sourceId: value.activeSourceId || null, sort: value.activeSort || null,
      conversationCount: value.conversations?.length || 0, sourceCount: value.sources?.length || 0,
      activeConversationId: value.activeConversationId || null, activeThreadRootId: value.activeThreadRootId || null,
      messageCount: value.activeMessages?.length || 0, loading: Boolean(value.isConversationLoading),
      rightPanel: value.isRightPanelOpen ? value.rightPanelMode : null, mobileView: value.mobileView || null,
      dataVerification: "view-state-only" };
  });

  selectChatFilter = command({
    id: "chat.filter.set", risk: "local-write", everyday: true, description: "Select the same conversation-list filter as the human status menu. Does not change message flags or provider configuration.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["all", "unread", "read", "pinned", "muted", "archived", "blocked", "direct", "group"] } }, required: ["filter"], additionalProperties: false },
    enabled() { return this.chatIsOpen(); },
    verify(input) { return { passed: this.store.state.activeFilter === input.filter && !this.store.state.listError, scope: "view-filter-only" }; }
  }, async function ({ filter }) { await this.store.setFilter(filter); return { filter, messagesChanged: false }; });

  // The other two menus above the list, and its Reset.
  arrangeChatList = command({
    id: "chat.list.arrange", risk: "local-write", intents: ["show unread chats first", "sort my chats by name", "show only the chats of this account", "reset the chat filters"],
    description: "Order the conversation list (sort) and show one account's chats only (sourceId, empty for all), as the menus above the list do. reset: true first shows everything again, without filter and search. Changes no chat.",
    inputSchema: { type: "object", properties: { sort: { type: "string", enum: ["recent", "unread_first", "alphabetical"] }, sourceId: { type: "string" }, reset: { type: "boolean" } }, additionalProperties: false },
    enabled() { return this.chatIsOpen(); },
    verify(input) {
      const { activeSort, activeSourceId, listError } = this.store.state;
      return { passed: !listError && (!input.sort || activeSort === input.sort) && (input.sourceId === undefined || (activeSourceId || "") === input.sourceId), scope: "view-only" };
    }
  }, async function ({ sort, sourceId, reset }) {
    if (sourceId && !this.store.state.sources.some((source) => source.id === sourceId)) return { success: false, error: "This account is not in Chat." };
    if (reset) await this.store.clearAllFilters();
    if (sourceId !== undefined && (this.store.state.activeSourceId || "") !== sourceId) await this.store.setSourceFilter(sourceId || null);
    if (sort) await this.store.setSort(sort);
    return { sort: this.store.state.activeSort, sourceId: this.store.state.activeSourceId || null };
  });

  openChat = command({
    id: "chat.conversation.open", risk: "local-write", evidence: "result", intents: ["open the chat with her", "show me this chat", "show who is in this group", "show the chat's details"],
    description: "Open a conversation (conversationId, from ChatRpc.getConversations), as clicking it in the list does. details: true also shows its details and members, false closes them. It stays unread until the person uses it.",
    sameAction: { "ChatRpc.markConversationRead": "Opened this way it stays unread; only the person's own click or key in the chat marks it read." },
    inputSchema: { type: "object", properties: { conversationId: { type: "string" }, details: { type: "boolean" } }, required: ["conversationId"], additionalProperties: false },
    enabled() { return this.chatIsOpen(); }
  }, async function ({ conversationId, details }) {
    const conv = await this.store.rpc("ChatRpc.getConversation", { conversationId });
    if (!conv?.id) return { success: false, error: "This chat is not here any more." };
    if (this.store.state.activeConversationId !== conv.id || this.store.state.messagesError) await this.store.selectConversation(conv.id, { byPerson: false });
    if (this.store.state.messagesError) return { success: false, error: this.store.state.messagesError };
    const shown = this.store.state.isRightPanelOpen && this.store.state.rightPanelMode === "info";
    if (details !== undefined && details !== shown) this.store.toggleInfoPanel();
    return { success: true, conversationId: conv.id, details: details ?? shown };
  });

  // The title bar's search, Sync and New Message are these commands.
  searchChat = command({
    id: "chat.search.set", risk: "local-write", everyday: true, description: "Search messages and people across chats, as typing in the title bar's search does. An empty query shows the conversation list again.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 256 } }, required: ["query"], additionalProperties: false },
    enabled() { return this.chatIsOpen(); },
    verify(input) { return { passed: (this.store.state.searchQuery || "") === input.query && !this.store.state.searchError, scope: "view-search-only" }; }
  }, async function ({ query }) { await this.store.search(query); return { query, searching: Boolean(query.trim()) }; });

  openChatMessage = command({
    id: "chat.message.open", risk: "local-write", evidence: "result", intents: ["open the chat at that message", "jump to this message in the chat"], description: "Open a conversation at one message and bring it into view, as clicking a search result does. Give the conversationId and messageId of a search result. The conversation stays unread until the person uses it.",
    sameAction: { "ChatRpc.markConversationRead": "Opened this way it stays unread; only the person's own click or key in the chat marks it read." },
    inputSchema: { type: "object", properties: { conversationId: { type: "string" }, messageId: { type: "string" } }, required: ["conversationId", "messageId"], additionalProperties: false },
    enabled() { return this.chatIsOpen(); }
  }, async function ({ conversationId, messageId }) {
    const conv = await this.store.rpc("ChatRpc.getConversation", { conversationId });
    if (!conv?.id) return { success: false, error: "This chat is not here any more." };
    const opened = await this.store.openMessage(conv.id, messageId, { byPerson: false });
    return this.store.state.messagesError ? { success: false, error: this.store.state.messagesError } : opened;
  });

  forwardChatMessage = command({
    id: "chat.message.forward", risk: "local-write", intents: ["forward this message", "send this message on to someone else"],
    evidence: "result", description: "Put a message of the open conversation (messageId) into the composer of another one (toConversationId) and open it, as Forward does. Sends nothing: the person presses Send, or ChatRpc.sendMessage sends it.",
    inputSchema: { type: "object", properties: { messageId: { type: "string" }, toConversationId: { type: "string" } }, required: ["messageId", "toConversationId"], additionalProperties: false },
    enabled() { return this.chatIsOpen(); }
  }, async function ({ messageId, toConversationId }) {
    const begun = this.store.startForward(messageId);
    return begun.success ? this.store.forwardTo(toConversationId, { byPerson: false }) : begun;
  });

  recordVoiceMessage = command({
    id: "chat.voice.record", risk: "outward", intents: ["record a voice message", "send a voice note"],
    sameAction: { "ChatRpc.discardVoiceNote": "Only drops the pieces kept while recording, once the draft holds the whole recording." }, evidence: "result", description: "Turn on the microphone and record a voice message in the open conversation, as the microphone button does. chat.voice.stop ends it. Sends nothing.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.chatIsOpen() && this.composer); }
  }, async function () { return this.composer.recordVoice(); });

  stopVoiceMessage = command({
    id: "chat.voice.stop", risk: "local-write", intents: ["stop recording the voice message"],
    sameAction: { "ChatRpc.discardVoiceNote": "Only drops the pieces kept while recording, once the draft holds the whole recording." }, evidence: "result", description: "Stop recording and leave the voice message in the message box of its conversation, where it can be listened to. Sends nothing.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.composer && this.composer.voice.status !== "idle"); }
  }, async function () { return this.composer.voice.finish(); });

  discardVoiceMessage = command({
    id: "chat.voice.discard", risk: "destructive", intents: ["throw the voice message away"], evidence: "result", description: "Throw away the voice message being recorded, or the ones waiting in the open conversation's message box.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.chatIsOpen() && this.composer); }
  }, async function () {
    if (this.composer.voice.status !== "idle") { this.composer.voice.discard(); return { success: true }; }
    const id = this.store.state.activeConversationId, waiting = id ? this.store.compose.of(id).files.filter((f) => f.kind === "voice") : [];
    for (const file of waiting) await this.store.compose.discardVoice(id, file);
    return waiting.length ? { success: true } : { success: false, error: "There is no voice message to throw away." };
  });

  syncChat = command({
    id: "chat.sync.now", risk: "outward", evidence: "result", intents: ["check my chats for new messages", "get my new messages now"], description: "Refresh conversations from every chat account now, as the title bar's Sync button does; resolves once the refresh has finished. Sends no message.",
    inputSchema: { type: "object", additionalProperties: false },
    timeoutMs: 30_000,
    enabled() { return this.chatIsOpen(); }
  }, async function () { const done = await this.store.syncMessages(); return { ...done, synced: done.success, sent: false }; });

  composeChat = command({
    id: "chat.compose.open", risk: "local-write",
    sameAction: { "ChatRpc.createGroup": "Only opens the dialog; the group is made when the person presses its button.",
      "ChatRpc.markConversationRead": "Only opens the dialog; a chat opens, and is read, when the person chooses one there." }, description: "Open the New Message dialog to start a chat, as the title bar's New Message button does. Sends nothing.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.chatIsOpen(); },
    verify() { return { passed: Boolean(document.querySelector(".new-chat-modal-backdrop")), scope: "dialog-open" }; }
  }, function () { this._openNewChatModal(); return { opened: true, sent: false }; });

  titlebarSpec() {
    const state = () => this.store?.state || {};
    return {
      title: { text: () => "Chat" },
      center: { id: "chat.search.set", kind: "search", command: "chat.search.set", param: "query", placeholder: "Search messages & people…", shortcut: "Ctrl+F",
        priority: 90, minWidth: 140, maxWidth: 320, value: () => state().searchQuery || "" },
      trailing: [
        { id: "chat.sync.now", kind: "button", command: "chat.sync.now", icon: () => (state().isSyncing ? "arrow-repeat" : "arrow-clockwise"), label: "Sync Messages", priority: 60 },
        { id: "chat.compose.open", kind: "button", command: "chat.compose.open", icon: "pencil-square", label: "New Message", showLabel: true, priority: 92 }
      ]
    };
  }

  /** Loaded, and the chats can be used: not while Chat waits for free space. */
  chatIsOpen() { return Boolean(this._chatLoaded && this.store && !this.store.state.waiting); }

  selectChatFilterFromHuman(filter) {
    return this.selectChatFilter({ filter }).catch(error => this.log.warn("Chat filter operation failed", { code: error.code, message: error.message }));
  }

  constructor(config = {}) {
    super({
      appId: "org.appmage.Chat",
      title: "Chat",
      tabsEnabled: false,
      titlebar: (app) => app.titlebarSpec(),
      menuEnabled: true,
      ...config
    });

    this.store = null;
    this.sidebar = null;
    this.conversationList = null;
    this.conversationHeader = null;
    this.timeline = null;
    this.composer = null;
    this.threadPanel = null;
    this.infoPanel = null;
    this._chatObservers = new Set();
    this._chatLoaded = false;
    this._chatAbort = new AbortController();
  }

  _menu() {
    return [
      {
        label: "File",
        items: [
          { id: "chat.compose.open", label: "New Message", shortcut: "Ctrl+N", action: () => this._openNewChatModal() },
          { label: "Sync Messages", shortcut: "F5", commandId: "chat.sync.now" },
          { separator: true },
          { label: "Close Window", action: () => this.closeWindow() }
        ]
      }
    ];
  }

  /** A new message that is being started stays as it is. */
  menuKeysPaused() { return Boolean(document.querySelector(".new-chat-modal-backdrop")); }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Chat"));

    this.setMenuModel(this._menu());

    this.store = new ChatStateStore(this.appClient);
    // Exposed so the OS notification center can tell whether an incoming
    // chat's conversation is already open+focused (to suppress its toast).
    try { window.__AB_CHAT_STORE__ = this.store; } catch {}

    // Only the inner .chat-app-root carries the id; two elements with one id break aria references.
    this.workspace = this.el("div", "chat-app-root");
    this.workspaceHost.appendChild(this.workspace);
    const workspace = this.workspace;
    // Only what the person does themselves: a click or key a program makes has isTrusted false.
    for (const type of ["pointerdown", "keydown", "wheel"]) workspace.addEventListener(type, (event) => { if (event.isTrusted && event.target?.closest?.("#chat-main-area")) this.store?.personIsHere(); }, { capture: true, passive: true });
    workspace.innerHTML = `
      <div class="chat-app-root" id="chat-app-root">
        <!-- 1. Left Conversations & Channels Column (340px). On a phone the list and the
             conversation show one at a time; the inspector steps out. -->
        <div class="chat-list-container" id="chat-list-container" data-os-adaptive="list" data-os-open-items=".chat-list-card"></div>

        <!-- 2. Right Main Chat Area -->
        <div class="chat-main-area" id="chat-main-area" data-os-adaptive="detail">
          <div class="chat-header-pane" id="chat-header-pane"></div>
          <div class="chat-timeline-pane" id="chat-timeline-pane"></div>
          <div class="chat-composer-pane" id="chat-composer-pane"></div>
        </div>

        <!-- 3. Optional Right Inspector / Thread Panel -->
        <div class="chat-right-panel" id="chat-right-panel" data-os-adaptive="aside"></div>
      </div>
    `;

    const listPane = workspace.querySelector("#chat-list-container");
    const headerPane = workspace.querySelector("#chat-header-pane");
    const timelinePane = workspace.querySelector("#chat-timeline-pane");
    const composerPane = workspace.querySelector("#chat-composer-pane");
    const rightPanel = workspace.querySelector("#chat-right-panel");

    // Initialize Sub-components
    this.conversationList = new ChatConversationList(this.store, {
      onNewChat: () => this._openNewChatModal(),
      onFilter: filter => this.selectChatFilterFromHuman(filter),
      onAccounts: () => this._openAccounts()
    });
    this.conversationList.mount(listPane);

    this.conversationHeader = new ChatConversationHeader(this.store);
    this.conversationHeader.mount(headerPane);

    this.timeline = new ChatMessageTimeline(this.store);
    this.timeline.mount(timelinePane);

    this.composer = new ChatComposer(this.store, {
      onVoice: () => this.unsavedWorkChanged(),
      onPickFiles: async (filters = []) => {
        try {
          const res = await this.showFileSelectorDialog("open-file", filters);
          return res;
        } catch (err) {
          this.log.warn("File picker error:", err);
          return null;
        }
      }
    });
    this.composer.mount(composerPane);
    this.composer.acceptDrops(timelinePane);
    this.threadPanel = new ChatThreadPanel(this.store);
    this.threadPanel.mount(rightPanel);

    this.infoPanel = new ChatInfoPanel(this.store, {
      onAddMembers: (conv) => NewChatModal.show(this.store, null, { signal: this._chatAbort.signal, addTo: conv })
    });
    this.infoPanel.mount(rightPanel);

    // Subscribe to store updates
    this._chatSubscription = this.store.subscribe((state) => {
      this.conversationList?.render(state);
      this.conversationHeader?.render(state);
      this.timeline?.render(state);
      this.composer?.render(state);
      this.threadPanel?.render(state);
      this.infoPanel?.render(state);

      this._updateResponsiveLayout(state);
      this._updateNoAccountsOverlay(state);
      for (const notify of this._chatObservers) notify();
      this.unsavedWorkChanged();
    });

    await this.store.init();
    this._chatLoaded = true;
    for (const notify of this._chatObservers) notify();

    // What a window that just opened is for: a link, a conversation or a contact.
    const { chat, title } = this.launchIntent;
    void this._openGiven({ chat, title, conversationId: this.launchParameter("conversationId"), contactId: this.launchParameter("contactId") });

    // Support window reuse via app:open-tab
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    // Times, dates and the words written by Chat itself follow Settings > Language & Region.
    this._redraw = () => { this.timeline?.redraw(); this.store.notify(); };
    this._offFormats = watchSessionFormats({ rpc: (method, params) => this.rpc(method, params), socket, onChange: this._redraw });
    window.addEventListener("languageChanged", this._redraw);
    if (socket) {
      this._openChatTab = (data) => {
        const windowId = new URLSearchParams(window.location.search).get("windowInstanceId");
        if (data?.appId === "org.appmage.Chat" && data.windowInstanceId === windowId) {
          void this._openGiven(data);
        }
      };
      this._chatSocket = socket;
      socket.on("app:open-tab", this._openChatTab);
    }

    // Dismiss GTK shell loading overlay
    try {
      window.webkit?.messageHandlers?.loader?.postMessage(JSON.stringify({ action: "hide" }));
    } catch {}
  }

  // Closing waits until what is half-written is stored (the shared close guard); only when it can't be is the person asked.
  unsavedWork() {
    const titles = new Map((this.store?.state?.conversations || []).map((conv) => [conv.id, conv.title]));
    // A recording ends with the window: it is stored with its chat first, like text.
    const recorded = this.composer?.voice?.conversationId;
    return [...new Set([...(recorded ? [recorded] : []), ...(this.store?.compose?.unstored() || [])])].map((id) => ({ id, title: titles.get(id) || this.t("Chat") }));
  }
  async settleUnsavedWork() { await this.saveUnsavedWork(); }
  async saveUnsavedWork() { return (await this.composer?.voice?.flush() ?? true) && this.store.compose.flush(); }

  /** The link, conversation or contact Chat was opened for; while Chat waits for free space, as soon as it is open. */
  async _openGiven(data) {
    if (!data.chat && !data.conversationId && !data.contactId) return;
    await this.store.opened();
    if (data.chat) await this._openLinked(data.chat);
    else if (data.conversationId) void this.store.selectConversation(data.conversationId);
    else await this._openContact(data);
  }

  /** Another app asked for a chat with this contact. When there can't be one the person is told why. */
  async _openContact({ contactId, title }) { await this._tell(await this.store.openDirect({ contactId, title })); }

  /** A WhatsApp link, cleaned by client/core/LinkTargets.js. A window that just opened can get it twice. */
  async _openLinked({ phone, text, linkId }) {
    if (linkId && this._linkOpened === linkId) return;
    this._linkOpened = linkId;
    await this._tell(await this.store.openFromLink({ phone, text }));
  }

  async _tell(reason) {
    if (reason) await window.AppMageDialog?.request({ kind: "alert", title: tr("Chat"), message: reason, confirmText: tr("OK") });
  }

  _updateNoAccountsOverlay(state) {
    const root = this.workspace;
    if (!root) return;

    let overlay = root.querySelector("#chat-no-accounts-overlay");
    const externalSources = (state.sources || []).filter(s => s.providerType !== "local");
    const hasAccountsOrConvs = externalSources.length > 0 || (state.conversations && state.conversations.length > 0);

    if (state.waiting || (!hasAccountsOrConvs && !state.listError)) {
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "chat-no-accounts-overlay";
        overlay.className = "chat-no-accounts-fullscreen-overlay";
        root.appendChild(overlay);
      }
      overlay.style.display = "flex";
      if (state.waiting) {
        const { title, lines } = waitingToOpenText(state.waiting, tr);
        overlay.innerHTML = `
        <div class="chat-no-accounts-modal-card" role="status">
          <h2 class="chat-no-acc-title">${escapeHtml(title)}</h2>
          ${lines.map((line) => `<p class="chat-no-acc-desc">${escapeHtml(line)}</p>`).join("")}
        </div>`;
        return;
      }
      overlay.innerHTML = `
        <div class="chat-no-accounts-modal-card">
          <div class="chat-no-acc-icon-badge">
            <i class="bi bi-chat-dots-fill"></i>
          </div>

          <h2 class="chat-no-acc-title">${this.t("No Chat Accounts Connected")}</h2>
          <p class="chat-no-acc-desc">
            ${this.t("Connect your WhatsApp account to see your chats and send messages here.")}
          </p>

          <div class="chat-providers-grid">
            <div class="chat-provider-chip">
              <i class="bi bi-whatsapp" style="color:#25d366;"></i>
              <span data-i18n="WhatsApp">WhatsApp</span>
            </div>
          </div>

          <div class="chat-no-acc-actions">
            <button class="btn btn-primary chat-cta-btn primary" id="btn-add-chat-account">
              <i class="bi bi-person-plus-fill"></i>
              <span>${this.t("Add Messaging Account")}</span>
            </button>
            <button class="btn btn-secondary chat-cta-btn secondary" id="btn-start-local-chat">
              <i class="bi bi-pencil-square"></i>
              <span>${this.t("Start Local Chat")}</span>
            </button>
          </div>
        </div>
      `;

      overlay.querySelector("#btn-add-chat-account")?.addEventListener("click", () => {
        this._openAccounts();
      });

      overlay.querySelector("#btn-start-local-chat")?.addEventListener("click", () => {
        this._openNewChatModal();
      });
    } else if (overlay) {
      overlay.style.display = "none";
    }
  }

  _openAccounts() {
    this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch((error) => {
      this.log.error("Settings could not be opened", { error: error?.message });
    });
  }

  _updateResponsiveLayout(state) {
    const root = this.workspace;
    if (!root) return;

    const isMobile = window.innerWidth < 768;
    root.classList.toggle("mobile-mode", isMobile);

    if (isMobile) {
      root.setAttribute("data-mobile-view", state.mobileView || "list");
    } else {
      root.removeAttribute("data-mobile-view");
    }
  }

  _openNewChatModal() {
    return NewChatModal.show(this.store, (conv) => {
      if (conv) this.store.selectConversation(conv.id);
    }, { signal: this._chatAbort.signal });
  }

  destroy() {
    this._chatLoaded = false;
    this._chatAbort.abort();
    this._offFormats?.();
    if (this._redraw) window.removeEventListener("languageChanged", this._redraw);
    this._chatSubscription?.(); this._chatObservers.clear();
    this._chatSocket?.off("app:open-tab", this._openChatTab);
    for (const child of [this.conversationList, this.timeline, this.composer]) child?.destroy?.();
    if (typeof window !== "undefined" && window.__AB_CHAT_STORE__ === this.store) delete window.__AB_CHAT_STORE__;
    this.store?.destroy();
    super.destroy();
  }
}
