import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
import { fileNameOf, isMuted, mutedUntil, photoOf, said, tr } from "../words.js";

/**
 * ChatInfoPanel
 * Right-side inspector panel for contact and conversation details:
 * - Shared Media, Files, and Links tabs
 * - Notification mute controls & Disappearing messages
 * - Encryption & security posture
 * - The members of a WhatsApp group (docs/usage.md G1-G4)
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

    const isGroup = /@g\.us$/u.test(conv.providerConversationId || "");
    if (isGroup && state.group?.conversationId !== conv.id) { void this.store.loadGroupMembers(conv.id); return; } // it shows this again, with the group
    const scrolled = this.container.querySelector(".info-members")?.scrollTop || 0;

    this.container.style.display = "flex";
    const source = state.sources.find(item => item.id === conv.sourceId);
    const providerColor = source?.providerType === "whatsapp" ? "#25d366" : "#3b82f6";
    const avatarInitials = escapeHtml((conv.title || "U").slice(0, 2).toUpperCase());
    const parts = state.activeMessages.flatMap(message => (message.parts || []).map(part => ({ ...part, message })));
    const mediaParts = parts.filter(part => ["image", "video", "sticker"].includes(part.kind));
    const fileParts = parts.filter(part => ["file", "document", "audio", "voice", "voice_note"].includes(part.kind));
    const avatarUrl = photoOf(conv), onWhatsApp = source?.providerType === "whatsapp";
    // WhatsApp's own address of a person or group is not a phone number to show, when it isn't one.
    const phone = onWhatsApp ? /^(\d+)(?::\d+)?@s\.whatsapp\.net$/u.exec(conv.providerConversationId || "")?.[1] : null;
    const avatar = avatarUrl
      ? `<img class="info-avatar-large" src="${escapeHtml(avatarUrl)}" alt="" />`
      : `<div class="info-avatar-large" style="background-color: ${providerColor};" data-i18n-skip>${avatarInitials}</div>`;

    this.container.innerHTML = `
      <div class="chat-info-panel-inner">
        <!-- Header -->
        <div class="info-panel-header">
          <div class="info-panel-title" >${escapeHtml(tr(isGroup ? "Group Info" : "Contact Info"))}</div>
          <button class="info-close-btn" id="btn-close-info" aria-label="${escapeHtml(tr("Close"))}">✕</button>
        </div>

        <!-- Contact Profile Card -->
        <div class="info-profile-card">
          ${avatar}
          <div class="info-profile-name" data-i18n-skip>${escapeHtml(conv.title || tr("(Untitled Chat)"))}</div>
          <div class="info-profile-phone"><bdi>${phone ? `+${escapeHtml(phone)}` : ""}</bdi></div>
          <div class="info-security-badge">
            <i class="bi ${onWhatsApp ? "bi-shield-lock-fill" : "bi-pc-display"}"></i>
            <span>${escapeHtml(tr(onWhatsApp ? "End-to-End Encrypted" : "Only on this computer"))}</span>
          </div>
        </div>

        <!-- Mute / Notifications Switch -->
        <div class="info-settings-list">
          <div class="info-setting-item">
            <div class="setting-item-left">
              <i class="bi bi-bell-fill"></i>
              <span data-i18n="Mute Notifications">Mute Notifications</span>
              ${mutedUntil(conv) ? `<span class="info-setting-note">${escapeHtml(mutedUntil(conv))}</span>` : ""}
            </div>
            <label class="switch">
              <input type="checkbox" id="toggle-mute-conv" ${isMuted(conv) ? 'checked' : ''} />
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

        ${isGroup ? this._members(state.group) : ""}

        <!-- Shared Media Tabs -->
        <div class="info-tabs-bar">
          <button class="info-tab-btn ${this.activeTab === 'media' ? 'active' : ''}" data-tab="media" data-i18n="Media">Media</button>
          <button class="info-tab-btn ${this.activeTab === 'files' ? 'active' : ''}" data-tab="files" data-i18n="Files">Files</button>
        </div>

        <div class="info-tab-content">
          ${this.activeTab === 'media' ? `
            <div class="info-media-grid">
              ${mediaParts.length ? mediaParts.map(part => this._fileLink(part, state, "media-grid-item", `<i class="bi bi-${part.kind === 'video' ? 'play-btn' : 'image'}"></i>`)).join("") : `<div class="info-empty" data-i18n="No shared media loaded">No shared media loaded</div>`}
            </div>
          ` : `
            <div class="info-files-list">
              ${fileParts.length ? fileParts.map(part => this._fileLink(part, state, "info-file-item", `<i class="bi bi-file-earmark-fill"></i><div class="file-item-info"><div class="file-item-title" data-i18n-skip>${escapeHtml(fileNameOf(part))}</div><div class="file-item-size">${part.metadata?.size ? `${Math.ceil(part.metadata.size / 1024)} KB` : ''}</div></div>`)).join("") : `<div class="info-empty" data-i18n="No shared files loaded">No shared files loaded</div>`}
            </div>
          `}
        </div>

        <!-- Actions -->
        <div class="info-actions-section">
          <button class="info-action" id="btn-unread-conv">
            <i class="bi bi-envelope-fill"></i>
            <span>${escapeHtml(tr("Mark as Unread"))}</span>
          </button>
          <button class="info-action-danger" id="btn-archive-conv">
            <i class="bi bi-archive-fill"></i>
            <span>${escapeHtml(tr(conv.isArchived ? "Unarchive Chat" : "Archive Chat"))}</span>
          </button>
          ${isGroup && state.group.members ? `<button class="info-action-danger" id="btn-leave-group"><i class="bi bi-box-arrow-right"></i><span>${escapeHtml(tr("Leave Group"))}</span></button>` : ""}
          <button class="info-action-danger" id="btn-clear-conv"><i class="bi bi-eraser-fill"></i><span>${escapeHtml(tr("Clear Chat"))}</span></button>
          <button class="info-action-danger" id="btn-delete-conv"><i class="bi bi-trash-fill"></i><span>${escapeHtml(tr("Delete Chat"))}</span></button>
          ${conv.kind === 'direct' ? `<button class="info-action-danger" id="btn-block-conv"><i class="bi bi-slash-circle-fill"></i><span>${escapeHtml(tr(conv.isBlocked ? "Unblock Contact" : "Block Contact"))}</span></button>` : ''}
        </div>
      </div>
    `;

    this._bindEvents();
    const list = this.container.querySelector(".info-members");
    if (list) list.scrollTop = scrolled;
  }

  /** A file of a message: saved when it is here, else fetched when it is pressed (docs/usage.md M1, M2). */
  _fileLink(part, state, className, inner) {
    const name = escapeHtml(fileNameOf(part));
    if (part.blobId) return `<a class="${className}" href="/api/blobs/${escapeHtml(part.blobId)}" download="${name}" aria-label="${name}">${inner}</a>`;
    const fetch = state.mediaFetches?.get(part.message.id);
    const note = fetch ? (fetch.busy ? tr("Loading…") : fetch.error) : "";
    return `<button type="button" class="${className} info-fetch" data-msg-id="${escapeHtml(part.message.id)}" title="${escapeHtml(note || tr("Download"))}" aria-label="${name}">${inner}${note ? `<span class="media-hint" role="status">${escapeHtml(note)}</span>` : ""}</button>`;
  }

  _members({ members, isAdmin, loading, error }) {
    const name = (m) => (m.isSelf ? tr("You") : m.name || m.phone || tr("Unknown"));
    return `<section class="info-members-section" aria-label="${escapeHtml(tr("Members"))}">
      <div class="info-members-head"><span>${escapeHtml(members ? tr("Members ({count})", { count: members.length }) : tr("Members"))}</span>
        ${members ? `<button class="btn btn-secondary btn-sm" id="btn-add-members"><i class="bi bi-person-plus-fill"></i> ${escapeHtml(tr("Add"))}</button>` : ""}</div>
      ${error ? `<div class="info-empty" role="alert">${escapeHtml(error)}</div><button class="btn btn-secondary btn-sm" id="btn-members-again">${escapeHtml(tr("Try again"))}</button>` : ""}
      ${loading && !members ? `<div class="info-empty" role="status">${escapeHtml(tr("Loading…"))}</div>` : ""}
      ${members ? `<ul class="info-members">${members.map((m, i) => `<li class="info-member">
        <span class="info-member-name"><bdi>${escapeHtml(name(m))}</bdi>${m.name && m.phone && !m.isSelf ? `<small><bdi>${escapeHtml(m.phone)}</bdi></small>` : ""}</span>
        ${m.admin ? `<span class="info-member-role">${escapeHtml(tr("Admin"))}</span>` : ""}
        ${isAdmin && !m.isSelf ? `<button class="info-member-remove" data-member="${i}" title="${escapeHtml(tr("Remove"))}" aria-label="${escapeHtml(tr("Remove {name}", { name: name(m) }))}"><i class="bi bi-person-dash-fill"></i></button>` : ""}</li>`).join("")}</ul>` : ""}
    </section>`;
  }

  /** The buttons of a group. What WhatsApp refuses is said in a dialog, in its own reason. */
  _bindGroup() {
    const conv = this.store.getActiveConversation(), members = this.store.state?.group?.members;
    this.container.querySelector("#btn-members-again")?.addEventListener("click", () => void this.store.loadGroupMembers(conv.id));
    this.container.querySelector("#btn-add-members")?.addEventListener("click", () => this.callbacks.onAddMembers?.(conv));
    this.container.querySelectorAll(".info-member-remove").forEach((button) => button.addEventListener("click", async () => {
      const member = members[Number(button.getAttribute("data-member"))], name = [member.name, member.phone].filter(Boolean).join(" · ") || tr("Unknown");
      const ok = await appDialogs.destructive("Remove {name} from {group}? Everyone in the group sees it.", { title: "Remove", vars: { name, group: conv.title }, labels: { primary: "Remove", secondary: "Cancel" } });
      if (ok) await said(this.store.removeGroupMember(conv.id, member));
    }));
    this.container.querySelector("#btn-leave-group")?.addEventListener("click", async () => {
      const ok = await appDialogs.destructive("Leave {group}? Everyone in the group sees it, and only its members can add you again. The chat stays here.", { title: "Leave Group", vars: { group: conv.title }, labels: { primary: "Leave Group", secondary: "Cancel" } });
      if (ok) await said(this.store.leaveGroup(conv.id));
    });
  }

  /** Muting asks for how long; cancelled, nothing changes. */
  async _mute(conv) {
    if (isMuted(conv)) return said(this.store.setMuted(conv.id, null));
    const length = await appDialogs.show("choice", "Mute {name} for how long?", {
      title: "Mute Notifications", vars: { name: conv.title || tr("(Untitled Chat)") },
      actions: [["cancel", "Cancel"], ["8h", "8 hours"], ["1w", "1 week"], ["always", "Always"]].map(([id, label]) => ({ id, value: id, label: tr(label), ...(id === "8h" ? { primary: true } : {}) }))
    });
    return ["8h", "1w", "always"].includes(length) ? said(this.store.setMuted(conv.id, length)) : null;
  }

  _bindEvents() {
    this._bindGroup();
    this.container.querySelectorAll(".info-fetch").forEach((button) => button.addEventListener("click", () => void this.store.requestMessageMedia(button.getAttribute("data-msg-id"))));
    this.container.querySelector("#btn-close-info")?.addEventListener("click", () => {
      this.store.closeRightPanel();
    });

    this.container.querySelector("#toggle-mute-conv")?.addEventListener("change", (e) => {
      const conv = this.store.getActiveConversation();
      if (conv) void this._mute(conv).then(() => this.render(this.store.state));
    });

    this.container.querySelector("#toggle-pin-conv")?.addEventListener("change", (e) => {
      const conv = this.store.getActiveConversation();
      if (conv) void said(this.store.togglePin(conv.id)).then(() => this.render(this.store.state));
    });

    this.container.querySelector("#btn-unread-conv")?.addEventListener("click", () => {
      const conv = this.store.getActiveConversation();
      if (conv) void said(this.store.markUnread(conv.id));
    });

    this.container.querySelector("#btn-archive-conv")?.addEventListener("click", () => {
      const conv = this.store.getActiveConversation();
      if (conv) void said(this.store.toggleArchive(conv.id)).then(() => this.render(this.store.state));
    });

    this.container.querySelector("#btn-clear-conv")?.addEventListener("click", async () => {
      const conv = this.store.getActiveConversation();
      if (conv && await appDialogs.destructive("Delete all messages with {name}? They go here and on your phone. The others keep theirs. This can't be undone.", { title: "Clear Chat", vars: { name: conv.title || tr("(Untitled Chat)") }, labels: { primary: "Clear Chat", secondary: "Cancel" } })) await said(this.store.clearConversation(conv.id));
    });

    this.container.querySelector("#btn-delete-conv")?.addEventListener("click", async () => {
      const conv = this.store.getActiveConversation();
      if (conv && await appDialogs.destructive("Delete the chat with {name}? Its messages and what you have half-written go here and on your phone. The others keep theirs. This can't be undone.", { title: "Delete Chat", vars: { name: conv.title || tr("(Untitled Chat)") }, labels: { primary: "Delete Chat", secondary: "Cancel" } })) await said(this.store.deleteConversation(conv.id));
    });

    this.container.querySelector("#btn-block-conv")?.addEventListener("click", async () => {
      const conv = this.store.getActiveConversation();
      if (!conv) return;
      const ok = conv.isBlocked
        ? await appDialogs.confirm("Unblock {name}?", { title: "Unblock", vars: { name: conv.title }, labels: { primary: "Unblock", secondary: "Cancel" } })
        : await appDialogs.destructive("Block {name}?", { title: "Block", vars: { name: conv.title }, labels: { primary: "Block", secondary: "Cancel" } });
      if (ok) void said(this.store.toggleBlock(conv.id)).then(() => this.render(this.store.state));
    });

    this.container.querySelectorAll(".info-tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.getAttribute("data-tab");
        this.render(this.store.state);
      });
    });
  }
}
