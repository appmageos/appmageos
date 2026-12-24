import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
/**
 * ChatSidebar
 * Left navigation panel for Unified Chat:
 * - Smart Views: All, Unread, Mentions, Pinned, Archived
 * - Source Filters: WhatsApp, Telegram, Signal, Teams
 * - New Message CTA button
 */
export class ChatSidebar {
  constructor(store, onNewChat = null) {
    this.store = store;
    this.onNewChat = onNewChat;
    this.container = null;
    this._lastSidebarKey = "";
  }

  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const { activeFilter, activeSourceId, conversations, isSyncing } = state;

    const unreadTotal = conversations.reduce((acc, c) => acc + (c.unreadCount || 0), 0);
    const pinnedTotal = conversations.filter(c => c.isPinned).length;
    const sourcesKey = (state.sources || []).map(s => `${s.id}:${s.connectionState}:${s.displayName}`).join("|");

    const sidebarKey = `${activeFilter}_${activeSourceId}_${unreadTotal}_${pinnedTotal}_${isSyncing}_${sourcesKey}`;
    if (this._lastSidebarKey === sidebarKey) return;
    this._lastSidebarKey = sidebarKey;

    this.container.innerHTML = `
      <div class="chat-sidebar-inner">
        <!-- App Header & Brand -->
        <div class="chat-sidebar-header">
          <div class="chat-sidebar-brand">
            <div class="chat-brand-icon">
              <i class="bi bi-chat-dots-fill"></i>
            </div>
            <span class="chat-brand-title" data-i18n="Chat">Chat</span>
          </div>
          <button class="chat-sync-btn" id="btn-chat-sync" title="Sync messages" data-i18n-title="Sync messages">
            <i class="bi bi-arrow-clockwise ${isSyncing ? 'spin-animation' : ''}"></i>
          </button>
        </div>

        <!-- New Chat CTA Button -->
        <button class="btn btn-primary chat-new-btn" id="btn-new-chat">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5">
            <line x1="12" y1="5" x2="12" y2="19"></line>
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
          <span data-i18n="New Message">New Message</span>
        </button>

        <!-- Smart Views Navigation -->
        <div class="os-sidebar-section chat-nav-section">
          <div class="os-sidebar-heading chat-nav-header" data-i18n="INBOX">INBOX</div>
          <div class="chat-nav-items">
            <button class="os-sidebar-item chat-nav-item ${activeFilter === 'all' && !activeSourceId ? 'active' : ''}" data-filter="all">
              <div class="chat-nav-item-left">
                <i class="bi bi-inbox-fill"></i>
                <span data-i18n="All Chats">All Chats</span>
              </div>
              ${conversations.length > 0 ? `<span class="os-sidebar-badge chat-nav-count">${conversations.length}</span>` : ''}
            </button>

            <button class="os-sidebar-item chat-nav-item ${activeFilter === 'unread' ? 'active' : ''}" data-filter="unread">
              <div class="chat-nav-item-left">
                <i class="bi bi-envelope-fill"></i>
                <span data-i18n="Unread">Unread</span>
              </div>
              ${unreadTotal > 0 ? `<span class="os-sidebar-badge chat-nav-badge unread">${escapeHtml(unreadTotal)}</span>` : ''}
            </button>

            <button class="os-sidebar-item chat-nav-item ${activeFilter === 'pinned' ? 'active' : ''}" data-filter="pinned">
              <div class="chat-nav-item-left">
                <i class="bi bi-pin-angle-fill"></i>
                <span data-i18n="Pinned">Pinned</span>
              </div>
              ${pinnedTotal > 0 ? `<span class="os-sidebar-badge chat-nav-count">${pinnedTotal}</span>` : ''}
            </button>

            <button class="os-sidebar-item chat-nav-item ${activeFilter === 'archived' ? 'active' : ''}" data-filter="archived">
              <div class="chat-nav-item-left">
                <i class="bi bi-archive-fill"></i>
                <span data-i18n="Archived">Archived</span>
              </div>
            </button>
          </div>
        </div>

        <!-- Channels / Sources Filter Section -->
        <div class="os-sidebar-section chat-nav-section">
          <div class="os-sidebar-heading chat-nav-header" data-i18n="CHANNELS">CHANNELS</div>
          <div class="chat-nav-items">
            ${(state.sources && state.sources.length > 0) ? state.sources.map(src => {
              const iconClass = src.providerType === 'whatsapp' ? 'bi-whatsapp' : src.providerType === 'telegram' ? 'bi-telegram' : 'bi-hdd-fill';
              const iconColor = src.providerType === 'whatsapp' ? '#25d366' : src.providerType === 'telegram' ? '#0088cc' : '#3b82f6';
              return `
                <button class="os-sidebar-item chat-nav-item ${activeSourceId === src.id ? 'active' : ''}" data-source="${escapeHtml(src.id)}">
                  <div class="chat-nav-item-left">
                    <i class="bi ${iconClass}" style="color:${iconColor};"></i>
                    <span>${escapeHtml(src.displayName || src.providerType)}</span>
                  </div>
                </button>
                ${src.capabilities?.fullResync ? `<button class="chat-source-resync-btn" data-resync-source="${escapeHtml(src.id)}" title="Clear local cache and resync from provider" data-i18n-title="Clear local cache and resync from provider"><i class="bi bi-arrow-repeat"></i></button>` : ''}
              `;
            }).join('') : `
              <button class="os-sidebar-item chat-nav-item ${activeSourceId === 'source_local_default' ? 'active' : ''}" data-source="source_local_default">
                <div class="chat-nav-item-left">
                  <i class="bi bi-hdd-fill" style="color:#3b82f6;"></i>
                  <span data-i18n="Local Messages">Local Messages</span>
                </div>
              </button>
            `}
          </div>
        </div>

        <!-- Footer / Status -->
        <div class="chat-sidebar-footer">
          <div class="chat-status-pill">
            <span class="status-dot online"></span>
            <span data-i18n="Unified Messaging">Unified Messaging</span>
          </div>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("#btn-new-chat")?.addEventListener("click", () => {
      if (this.onNewChat) this.onNewChat();
    });

    this.container.querySelector("#btn-chat-sync")?.addEventListener("click", () => {
      this.store.refreshConversations();
    });

    this.container.querySelectorAll(".chat-nav-item[data-filter]").forEach(btn => {
      btn.addEventListener("click", () => {
        const filter = btn.getAttribute("data-filter");
        this.store.setFilter(filter);
      });
    });

    this.container.querySelectorAll(".chat-nav-item[data-source]").forEach(btn => {
      btn.addEventListener("click", () => {
        const source = btn.getAttribute("data-source");
        this.store.setSourceFilter(source);
      });
    });

    this.container.querySelectorAll("[data-resync-source]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const sourceId = btn.getAttribute("data-resync-source");
        const source = this.store.state.sources.find(item => item.id === sourceId);
        if (!source) return;
        const confirmed = await appDialogs.confirm("Clear only the local {source} chat cache and rebuild it from the provider? Nothing will be deleted remotely.", { title: "Rebuild chat cache", vars: { source: source.displayName }, labels: { primary: "Rebuild", secondary: "Cancel" } });
        if (confirmed) await this.store.resyncSourceFromStart(sourceId);
      });
    });
  }
}
