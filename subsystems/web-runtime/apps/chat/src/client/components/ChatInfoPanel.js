import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
/**
 * ChatInfoPanel
 * Right-side inspector panel for contact and conversation details:
 * - Shared Media, Files, and Links tabs
 * - Notification mute controls & Disappearing messages
 * - Encryption & security posture
 * - Archive and Leave actions
 */
export class ChatInfoPanel {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this.activeTab = "media"; // "media" | "files" | "settings"
  }

  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const { isRightPanelOpen, rightPanelMode } = state;
    const conv = this.store.getActiveConversation();

    if (!isRightPanelOpen || rightPanelMode !== "info" || !conv) {
      this.container.innerHTML = "";
      this.container.style.display = "none";
      return;
    }

    this.container.style.display = "flex";
    const source = state.sources.find(item => item.id === conv.sourceId);
    const providerColor = source?.providerType === "whatsapp" ? "#25d366" : "#3b82f6";
    const avatarInitials = escapeHtml((conv.title || "U").slice(0, 2).toUpperCase());
    const parts = state.activeMessages.flatMap(message => (message.parts || []).map(part => ({ ...part, message })));
    const mediaParts = parts.filter(part => ["image", "video", "sticker"].includes(part.kind));
    const fileParts = parts.filter(part => ["file", "document", "audio"].includes(part.kind));
    const avatarUrl = conv.photoUrl || conv.avatarUrl || conv.avatarBlobId;
    const avatar = avatarUrl
      ? `<img class="info-avatar-large" src="${escapeHtml(avatarUrl)}" alt="" />`
      : `<div class="info-avatar-large" style="background-color: ${providerColor};">${avatarInitials}</div>`;

    this.container.innerHTML = `
      <div class="chat-info-panel-inner">
        <!-- Header -->
        <div class="info-panel-header">
          <div class="info-panel-title" data-i18n="Contact Info">Contact Info</div>
          <button class="info-close-btn" id="btn-close-info">✕</button>
        </div>

        <!-- Contact Profile Card -->
        <div class="info-profile-card">
          ${avatar}
          <div class="info-profile-name">${escapeHtml(conv.title || '(Untitled)')}</div>
          <div class="info-profile-phone">${escapeHtml(conv.providerConversationId || '')}</div>
          <div class="info-security-badge">
            <i class="bi bi-shield-lock-fill"></i>
            <span data-i18n="End-to-End Encrypted">End-to-End Encrypted</span>
          </div>
        </div>

        <!-- Mute / Notifications Switch -->
        <div class="info-settings-list">
          <div class="info-setting-item">
            <div class="setting-item-left">
              <i class="bi bi-bell-fill"></i>
              <span data-i18n="Mute Notifications">Mute Notifications</span>
            </div>
            <label class="switch">
              <input type="checkbox" id="toggle-mute-conv" ${conv.isMuted ? 'checked' : ''} />
              <span class="slider round"></span>
            </label>
          </div>

          <div class="info-setting-item">
            <div class="setting-item-left">
              <i class="bi bi-pin-angle-fill"></i>
              <span data-i18n="Pin Conversation">Pin Conversation</span>
            </div>
            <label class="switch">
              <input type="checkbox" id="toggle-pin-conv" ${conv.isPinned ? 'checked' : ''} />
              <span class="slider round"></span>
            </label>
          </div>
        </div>

        <!-- Shared Media Tabs -->
        <div class="info-tabs-bar">
          <button class="info-tab-btn ${this.activeTab === 'media' ? 'active' : ''}" data-tab="media" data-i18n="Media">Media</button>
          <button class="info-tab-btn ${this.activeTab === 'files' ? 'active' : ''}" data-tab="files" data-i18n="Files">Files</button>
        </div>

        <div class="info-tab-content">
          ${this.activeTab === 'media' ? `
            <div class="info-media-grid">
              ${mediaParts.length ? mediaParts.map(part => `<a class="media-grid-item" ${part.blobId ? `href="/api/blobs/${escapeHtml(part.blobId)}" download` : `href="#"`}><i class="bi bi-${part.kind === 'video' ? 'play-btn' : 'image'}"></i></a>`).join("") : `<div class="info-empty" data-i18n="No shared media loaded">No shared media loaded</div>`}
            </div>
          ` : `
            <div class="info-files-list">
              ${fileParts.length ? fileParts.map(part => `<a class="info-file-item" ${part.blobId ? `href="/api/blobs/${escapeHtml(part.blobId)}" download` : `href="#"`}><i class="bi bi-file-earmark-fill"></i><div class="file-item-info"><div class="file-item-title">${escapeHtml(part.metadata?.filename || part.kind)}</div><div class="file-item-size">${part.metadata?.size ? `${Math.ceil(part.metadata.size / 1024)} KB` : ''}</div></div></a>`).join("") : `<div class="info-empty" data-i18n="No shared files loaded">No shared files loaded</div>`}
            </div>
          `}
        </div>

        <!-- Actions -->
        <div class="info-actions-section">
          <button class="info-action-danger" id="btn-archive-conv">
            <i class="bi bi-archive-fill"></i>
            <span>${conv.isArchived ? 'Unarchive Chat' : 'Archive Chat'}</span>
          </button>
          ${conv.kind === 'direct' ? `<button class="info-action-danger" id="btn-block-conv"><i class="bi bi-slash-circle-fill"></i><span>${conv.isBlocked ? 'Unblock Contact' : 'Block Contact'}</span></button>` : ''}
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("#btn-close-info")?.addEventListener("click", () => {
      this.store.closeRightPanel();
    });

    this.container.querySelector("#toggle-mute-conv")?.addEventListener("change", (e) => {
      const conv = this.store.getActiveConversation();
      if (conv) this.store.toggleMute(conv.id);
    });

    this.container.querySelector("#toggle-pin-conv")?.addEventListener("change", (e) => {
      const conv = this.store.getActiveConversation();
      if (conv) this.store.togglePin(conv.id);
    });

    this.container.querySelector("#btn-archive-conv")?.addEventListener("click", () => {
      const conv = this.store.getActiveConversation();
      if (conv) this.store.toggleArchive(conv.id);
    });

    this.container.querySelector("#btn-block-conv")?.addEventListener("click", async () => {
      const conv = this.store.getActiveConversation();
      if (!conv) return;
      const ok = conv.isBlocked
        ? await appDialogs.confirm("Unblock {name}?", { title: "Unblock", vars: { name: conv.title }, labels: { primary: "Unblock", secondary: "Cancel" } })
        : await appDialogs.destructive("Block {name}?", { title: "Block", vars: { name: conv.title }, labels: { primary: "Block", secondary: "Cancel" } });
      if (ok) this.store.toggleBlock(conv.id);
    });

    this.container.querySelectorAll(".info-tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.getAttribute("data-tab");
        this.render(this.store.state);
      });
    });
  }
}
