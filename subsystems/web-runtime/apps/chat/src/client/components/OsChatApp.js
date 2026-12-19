import { OsAppShellBase, command, state } from "@appmage/app-sdk";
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
 * - Multi-provider messaging (WhatsApp, Telegram, Teams, Local)
 */
export class OsChatApp extends OsAppShellBase {
  chatState = state({
    id: "chat.state", description: "Read the actual Chat view, selection, filter and source counts without conversation titles or message contents.",
    subscribe(notify) { this._chatObservers.add(notify); return () => this._chatObservers.delete(notify); }
  }, function () {
    const value = this.store?.state || {};
    return { phase: this._chatLoaded ? "ready" : "loading", filter: value.activeFilter || null,
      sourceId: value.activeSourceId || null, sort: value.activeSort || null,
      conversationCount: value.conversations?.length || 0, sourceCount: value.sources?.length || 0,
      activeConversationId: value.activeConversationId || null, activeThreadRootId: value.activeThreadRootId || null,
      messageCount: value.activeMessages?.length || 0, loading: Boolean(value.isConversationLoading),
      rightPanel: value.isRightPanelOpen ? value.rightPanelMode : null, mobileView: value.mobileView || null,
      dataVerification: "view-state-only" };
  });

  selectChatFilter = command({
    id: "chat.filter.set", risk: "local-write", description: "Select the same conversation-list filter as the human status menu. Does not change message flags or provider configuration.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["all", "unread", "read", "pinned", "muted", "archived", "blocked", "direct", "group"] } }, required: ["filter"], additionalProperties: false },
    enabled() { return Boolean(this._chatLoaded && this.store); },
    verify(input) { return { passed: this.store.state.activeFilter === input.filter, scope: "view-filter-only" }; }
  }, async function ({ filter }) { await this.store.setFilter(filter); return { filter, messagesChanged: false }; });

  // The title bar's search, Sync and New Message are these commands.
  searchChat = command({
    id: "chat.search.set", risk: "local-write", description: "Search messages and people across chats, as typing in the title bar's search does. An empty query shows the conversation list again.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 256 } }, required: ["query"], additionalProperties: false },
    enabled() { return Boolean(this._chatLoaded && this.store); },
    verify(input) { return { passed: (this.store.state.searchQuery || "") === input.query, scope: "view-search-only" }; }
  }, async function ({ query }) { await this.store.search(query); return { query, searching: Boolean(query.trim()) }; });

  syncChat = command({
    id: "chat.sync.now", risk: "outward", evidence: "result", description: "Refresh conversations from every chat account now, as the title bar's Sync button does; resolves once the refresh has finished. Sends no message.",
    inputSchema: { type: "object", additionalProperties: false },
    timeoutMs: 30_000,
    enabled() { return Boolean(this._chatLoaded && this.store); }
  }, async function () { await this.store.syncMessages(); return { synced: true, sent: false }; });

  composeChat = command({
    id: "chat.compose.open", risk: "local-write", description: "Open the New Message dialog to start a chat, as the title bar's New Message button does. Sends nothing.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this._chatLoaded && this.store); },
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

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Chat"));

    this.setMenuModel([
      {
        label: "File",
        items: [
          { id: "chat.compose.open", label: "New Message", shortcut: "Ctrl+N", action: () => this._openNewChatModal() },
          { id: "chat.refresh", label: "Sync Messages", shortcut: "F5", action: () => this.titlebarCommand("chat.sync.now", {}).catch(() => null) },
          { separator: true },
          { label: "Close Window", action: () => window.AppMageWindow?.control("close") || window.close?.() }
        ]
      }
    ]);

    this.store = new ChatStateStore(this.appClient);
    // Exposed so the OS notification center can tell whether an incoming
    // chat's conversation is already open+focused (to suppress its toast).
    try { window.__AB_CHAT_STORE__ = this.store; } catch {}

    // Only the inner .chat-app-root carries the id; two elements with one id break aria references.
    this.workspace = this.el("div", "chat-app-root");
    this.workspaceHost.appendChild(this.workspace);
    const workspace = this.workspace;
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
      onFilter: filter => this.selectChatFilterFromHuman(filter)
    });
    this.conversationList.mount(listPane);

    this.conversationHeader = new ChatConversationHeader(this.store, {
      onStartCall: () => {
        const conv = this.store.getActiveConversation();
        this.rpc("DesktopAppRegistryRpc.launchApp", {
          id: "org.appmage.Browser",
          url: `https://meet.google.com/new`
        }).catch(() => {});
      }
    });
    this.conversationHeader.mount(headerPane);

    this.timeline = new ChatMessageTimeline(this.store);
    this.timeline.mount(timelinePane);

    this.composer = new ChatComposer(this.store, {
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

    this.threadPanel = new ChatThreadPanel(this.store);
    this.threadPanel.mount(rightPanel);

    this.infoPanel = new ChatInfoPanel(this.store);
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
    });

    await this.store.init();
    this._chatLoaded = true;
    for (const notify of this._chatObservers) notify();

    // Check startup intent (e.g. contactId, conversationId, or shareMedia)
    const startupData = this.startupData || this.options || {};
    if (startupData.conversationId) {
      this.store.selectConversation(startupData.conversationId);
    } else if (startupData.contactId) {
      this.store.rpc("ChatRpc.createDirectConversation", {
        contactId: startupData.contactId,
        title: startupData.title || "Contact"
      }).then(conv => {
        if (conv) this.store.selectConversation(conv.id);
      }).catch(() => {});
    }

    // Support window reuse via app:open-tab
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openChatTab = (data) => {
        const windowId = new URLSearchParams(window.location.search).get("windowInstanceId");
        if (data?.appId === "org.appmage.Chat" && data.windowInstanceId === windowId) {
          if (data.conversationId) {
            this.store.selectConversation(data.conversationId);
          } else if (data.contactId) {
            this.store.rpc("ChatRpc.createDirectConversation", {
              contactId: data.contactId,
              title: data.title || "Contact"
            }).then(conv => {
              if (conv) this.store.selectConversation(conv.id);
            }).catch(() => {});
          }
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

  _updateNoAccountsOverlay(state) {
    const root = this.workspace;
    if (!root) return;

    let overlay = root.querySelector("#chat-no-accounts-overlay");
    const externalSources = (state.sources || []).filter(s => s.providerType !== "local");
    const hasAccountsOrConvs = externalSources.length > 0 || (state.conversations && state.conversations.length > 0);

    if (!hasAccountsOrConvs) {
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "chat-no-accounts-overlay";
        overlay.className = "chat-no-accounts-fullscreen-overlay";
        root.appendChild(overlay);
      }
      overlay.style.display = "flex";
      overlay.innerHTML = `
        <div class="chat-no-accounts-modal-card">
          <div class="chat-no-acc-icon-badge">
            <i class="bi bi-chat-dots-fill"></i>
          </div>

          <h2 class="chat-no-acc-title">${this.t("No Chat Accounts Connected")}</h2>
          <p class="chat-no-acc-desc">
            ${this.t("Connect your WhatsApp or online messaging accounts to synchronize conversations, contacts, and messages seamlessly in AppMageOS.")}
          </p>

          <div class="chat-providers-grid">
            <div class="chat-provider-chip">
              <i class="bi bi-whatsapp" style="color:#25d366;"></i>
              <span data-i18n="WhatsApp">WhatsApp</span>
            </div>
            <div class="chat-provider-chip">
              <i class="bi bi-telegram" style="color:#0088cc;"></i>
              <span data-i18n="Telegram">Telegram</span>
            </div>
            <div class="chat-provider-chip">
              <i class="bi bi-microsoft" style="color:#00a4ef;"></i>
              <span data-i18n="MS Teams">MS Teams</span>
            </div>
            <div class="chat-provider-chip">
              <i class="bi bi-hdd-fill" style="color:#3b82f6;"></i>
              <span data-i18n="Local Mesh">Local Mesh</span>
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
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch(err => {
          this.log.error("Failed to launch Settings:", err);
        });
      });

      overlay.querySelector("#btn-start-local-chat")?.addEventListener("click", () => {
        this._openNewChatModal();
      });
    } else if (overlay) {
      overlay.style.display = "none";
    }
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
    this._chatSubscription?.(); this._chatObservers.clear();
    this._chatSocket?.off("app:open-tab", this._openChatTab);
    for (const child of [this.conversationList, this.timeline, this.composer]) child?.destroy?.();
    if (typeof window !== "undefined" && window.__AB_CHAT_STORE__ === this.store) delete window.__AB_CHAT_STORE__;
    this.store?.destroy();
    super.destroy();
  }
}
