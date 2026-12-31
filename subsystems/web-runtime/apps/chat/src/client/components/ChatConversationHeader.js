import { escapeHtml } from "@appmage/app-sdk";
import { clock, day, photoOf, tr } from "../words.js";
/**
 * ChatConversationHeader
 * Top bar of the active conversation:
 * - Mobile Back button (for small form factors)
 * - Contact/Group Avatar & QuickContactCard trigger
 * - Live presence & typing status
 * - Provider / Route badge
 * - Calling capabilities gating (Voice/Video call button active for WebRTC/SIP, disabled for WhatsApp)
 * - Info panel toggle action
 */
export class ChatConversationHeader {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
  }

  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const conv = this.store.getActiveConversation();
    if (!conv) {
      this.container.innerHTML = "";
      return;
    }

    const isWa = conv.sourceId?.includes("whatsapp") || conv.sourceId?.startsWith("wa_") || conv.providerType === "whatsapp";
    const isGroup = conv.kind === "group" || conv.providerConversationId?.includes("@g.us");
    const providerIcon = isWa ? "bi-whatsapp" : (isGroup ? "bi-people-fill" : "bi-chat-fill");
    const providerColor = isWa ? (isGroup ? "#128c7e" : "#25d366") : "#3b82f6";
    const avatarContent = isGroup ? '<i class="bi bi-people-fill" style="font-size: var(--os-text-md);"></i>' : escapeHtml((conv.title || "U").slice(0, 2).toUpperCase());
    const photoUrl = photoOf(conv);

    const presenceInfo = state.presences?.[conv.id] || (conv.providerConversationId ? state.presences?.[conv.providerConversationId] : null);
    let subtext = "";
    let isTyping = false;
    if (isGroup) {
      subtext = tr("Group Chat");
    } else if (presenceInfo?.presence === "composing") {
      subtext = tr("typing…");
      isTyping = true;
    } else if (presenceInfo?.presence === "recording") {
      subtext = tr("recording audio…");
      isTyping = true;
    } else if (presenceInfo?.presence === "available" || presenceInfo?.presence === "online") {
      subtext = tr("Online");
    } else if (presenceInfo?.lastSeen) {
      const seen = new Date(presenceInfo.lastSeen);
      const today = seen.toDateString() === new Date().toDateString();
      if (!isNaN(seen)) subtext = tr("Last seen {time}", { time: today ? clock(seen) : `${day(seen, { month: "short", day: "numeric" })} ${clock(seen)}` });
    } else if (conv.phone || (conv.providerConversationId && !conv.providerConversationId.endsWith("@lid"))) {
      const num = conv.phone || conv.providerConversationId.split("@")[0].split(":")[0];
      if (/^\+?\d[\d ().-]*$/u.test(num)) subtext = num.startsWith("+") ? num : `+${num}`; // an address or a name is no phone number
    }

    this.container.innerHTML = `
      <div class="chat-header-bar">
        <div class="chat-header-left">
          <!-- Mobile Back Button -->
          <button class="chat-header-back-btn" id="btn-header-back" title="Back to chats" data-i18n-title="Back to chats">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5">
              <line x1="19" y1="12" x2="5" y2="12"></line>
              <polyline points="12 19 5 12 12 5"></polyline>
            </svg>
          </button>

          <!-- Avatar & Contact Info -->
          <div class="chat-header-avatar" id="btn-header-avatar" style="background-color: ${providerColor};" title="View details" data-i18n-title="View details">
            ${photoUrl ? `
              <img class="chat-header-avatar-img" src="${escapeHtml(photoUrl)}" alt="${escapeHtml(conv.title || '')}" data-img-fallback="next" data-img-fallback-display="inline-flex" />
              <span class="chat-header-avatar-fallback" style="display:none;" data-i18n-skip>${avatarContent}</span>
            ` : `<span data-i18n-skip>${avatarContent}</span>`}
          </div>

          <div class="chat-header-meta">
            <div class="chat-header-title-row">
              <span class="chat-header-title" data-i18n-skip>${escapeHtml(conv.title || tr(isGroup ? "WhatsApp Group" : "(Untitled Chat)"))}</span>
              <div class="chat-header-route-badge">
                <i class="bi ${providerIcon}" style="color:${providerColor};"></i>
                <span>${isWa ? "WhatsApp" : escapeHtml(tr("Only on this computer"))}</span>
              </div>
            </div>
            <div class="chat-header-subtext ${isTyping ? 'text-primary' : ''}">
              <span class="presence-indicator ${isTyping ? 'typing' : 'online'}"></span>
              <span>${escapeHtml(subtext)}</span>
            </div>
          </div>
        </div>

        <!-- Header Actions -->
        <div class="chat-header-actions">
          <button class="chat-action-btn ${state.isRightPanelOpen && state.rightPanelMode === 'info' ? 'active' : ''}" id="btn-header-info" title="Chat Details" data-i18n-title="Chat Details">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="16" x2="12" y2="12"></line>
              <line x1="12" y1="8" x2="12.01" y2="8"></line>
            </svg>
          </button>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("#btn-header-back")?.addEventListener("click", () => {
      this.store.setMobileView("list");
    });

    this.container.querySelector("#btn-header-avatar")?.addEventListener("click", () => {
      this.store.toggleInfoPanel();
    });

    this.container.querySelector("#btn-header-info")?.addEventListener("click", () => {
      this.store.toggleInfoPanel();
    });
  }
}
