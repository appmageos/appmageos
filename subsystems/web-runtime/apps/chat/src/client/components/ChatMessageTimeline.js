import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
/**
 * ChatMessageTimeline
 * High-performance WhatsApp-style message timeline:
 * - Date separators & sticky dates
 * - Message clustering (grouped sender bubbles)
 * - Multi-part rendering (Text, Images, Audio, Files, Location, Contacts)
 * - Quoted replies, emoji reaction picker & badges
 * - Delivery status checkmarks
 * - Scroll anchoring for infinite scroll
 */
const MEDIA_KINDS = new Set(["image", "video", "audio", "voice", "voice_note", "sticker", "document", "file"]);

export class ChatMessageTimeline {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this._isAutoScrolling = true;
    this._renderedConversationId = null;
  }

  /** Edit a sent message in the OS dialog (never WebKit's stock prompt). */
  async _editMessage(msgId, current) {
    const next = await appDialogs.prompt("Edit message", { title: "Edit message", defaultValue: current, labels: { primary: "Save", secondary: "Cancel" } });
    if (typeof next === "string" && next !== current && next.trim()) this.store.editMessage(msgId, next.trim());
  }

  /** Deleting for everyone cannot be undone: the destructive OS dialog, awaited. */
  async _deleteMessage(msgId) {
    if (await appDialogs.destructive("Delete this message for everyone? This cannot be undone.", { title: "Delete message", labels: { primary: "Delete", secondary: "Cancel" } })) {
      this.store.deleteMessage(msgId);
    }
  }

  mount(parentEl) {
    this.container = parentEl;
    this.container.addEventListener("scroll", () => {
      const { scrollTop, scrollHeight, clientHeight } = this.container;
      this._isAutoScrolling = scrollHeight - (scrollTop + clientHeight) < 120;
      if (scrollTop < 150 && !this._loadingOlder && this.store.state.hasMoreMessages !== false) {
        this._loadingOlder = true;
        this._pendingOlderLoad = true;
        this.store.loadOlderMessages().then((n) => {
          // If nothing was prepended, no render will consume the pending flag.
          if (!n) this._pendingOlderLoad = false;
        }).finally(() => { this._loadingOlder = false; });
      }
    });
    // Single delegated click handler -- survives incremental DOM patches and
    // never double-binds (the old per-render _bindEvents would stack
    // listeners on every unchanged row during a history-sync burst).
    this.container.addEventListener("click", (e) => this._onClick(e));
    this.render(this.store.state);
  }

  destroy() {
    this._closeMediaViewer();
  }

  _onClick(e) {
    const el = e.target.closest("[data-msg-id], #btn-pinned-banner, .reaction-pill");
    if (!el) return;
    const msgId = el.getAttribute("data-msg-id");
    if (el.id === "btn-pinned-banner") {
      const t = this.container.querySelector(`#msg-${msgId}`);
      if (t) { t.scrollIntoView({ behavior: "smooth", block: "center" }); t.classList.add("highlight-pulse"); setTimeout(() => t.classList.remove("highlight-pulse"), 2000); }
      return;
    }
    if (el.classList.contains("reaction-pill")) {
      const emoji = el.getAttribute("data-emoji");
      if (msgId && emoji) this.store.addReaction(msgId, emoji);
      return;
    }
    if (el.classList.contains("btn-quick-react")) { e.stopPropagation(); if (msgId) this.store.addReaction(msgId, "❤️"); return; }
    if (el.classList.contains("btn-reply-msg")) {
      e.stopPropagation();
      const m = this.store.state.activeMessages.find(x => x.id === msgId);
      if (m) this.store.setReplyingTo(m);
      return;
    }
    if (el.classList.contains("btn-pin-msg")) {
      e.stopPropagation();
      const isPinned = el.getAttribute("data-pinned") === "1";
      if (msgId) (isPinned ? this.store.unpinMessage(msgId) : this.store.pinMessage(msgId));
      return;
    }
    if (el.classList.contains("btn-edit-msg")) {
      const m = this.store.state.activeMessages.find(x => x.id === msgId);
      const current = m?.parts?.find(p => p.kind === "text")?.textContent || "";
      this._editMessage(msgId, current);
      return;
    }
    if (el.classList.contains("btn-delete-msg")) {
      if (msgId) this._deleteMessage(msgId);
      return;
    }
    // Image / video -> open the in-app media viewer (fetches full-res on
    // demand, supports ‹ › browsing across the conversation, download button).
    const visual = e.target.closest(".part-image-card, .part-video-card, .part-sticker-card");
    if (visual && msgId) {
      const card = e.target.closest(".chat-bubble-content")?.querySelectorAll(".part-image-card, .part-video-card, .part-sticker-card");
      const partIdx = card ? Array.prototype.indexOf.call(card, visual) : 0;
      this._openMediaViewer(msgId, Math.max(0, partIdx));
      return;
    }
    // Audio / document placeholder -> fetch bytes on demand.
    const other = e.target.closest(".part-audio-placeholder, .part-file-card");
    if (other && msgId && !(other.tagName === "A")) this.store.requestMessageMedia?.(msgId);
  }

  // --- In-app media viewer (lightbox) ---------------------------------------

  _collectViewerItems() {
    const items = [];
    for (const m of this.store.state.activeMessages) {
      (m.parts || []).forEach((p, idx) => {
        if (p.kind === "image" || p.kind === "video" || p.kind === "sticker") {
          items.push({ msgId: m.id, partId: p.id, partIndex: idx, kind: p.kind, msg: m, part: p });
        }
      });
    }
    return items;
  }

  _mediaSrcFor(part) {
    if (part.blobId) return { src: `/api/blobs/${part.blobId}`, full: true };
    const f = part.metadata?.mediaPath ? part.metadata.mediaPath.split("/").pop() : null;
    if (f && part.mediaState === "available") return { src: `/api/chat/media/${encodeURIComponent(f)}`, full: true };
    if (part.metadata?.thumbnailBlobId) return { src: `/api/blobs/${part.metadata.thumbnailBlobId}`, full: false };
    return { src: null, full: false };
  }

  _openMediaViewer(msgId, partIndex) {
    const items = this._collectViewerItems();
    let cur = items.findIndex(it => it.msgId === msgId && it.partIndex === partIndex);
    if (cur < 0) cur = items.findIndex(it => it.msgId === msgId);
    if (cur < 0) return;

    if (this._viewer) this._closeMediaViewer();
    const overlay = document.createElement("div");
    overlay.className = "chat-media-viewer";
    overlay.innerHTML = `
      <button class="cmv-close" aria-label="Close" data-i18n-aria-label="Close">&times;</button>
      <button class="cmv-nav cmv-prev" aria-label="Previous" data-i18n-aria-label="Previous">&#8249;</button>
      <div class="cmv-stage"></div>
      <button class="cmv-nav cmv-next" aria-label="Next" data-i18n-aria-label="Next">&#8250;</button>
      <div class="cmv-bar">
        <span class="cmv-meta"></span>
        <button class="cmv-download" data-i18n="Download">Download</button>
      </div>`;
    document.body.appendChild(overlay);
    this._viewer = { overlay, items, cur };

    const close = () => this._closeMediaViewer();
    overlay.querySelector(".cmv-close").addEventListener("click", close);
    overlay.addEventListener("click", (ev) => { if (ev.target === overlay) close(); });
    overlay.querySelector(".cmv-prev").addEventListener("click", () => this._viewerGo(-1));
    overlay.querySelector(".cmv-next").addEventListener("click", () => this._viewerGo(1));
    overlay.querySelector(".cmv-download").addEventListener("click", () => this._viewerDownload());
    this._viewerKeyHandler = (ev) => {
      if (ev.key === "Escape") close();
      else if (ev.key === "ArrowLeft") this._viewerGo(-1);
      else if (ev.key === "ArrowRight") this._viewerGo(1);
    };
    document.addEventListener("keydown", this._viewerKeyHandler);

    // Re-render the current frame whenever a message updates (media arrives).
    this._viewerStoreUnsub = this.store.subscribe(() => this._viewerRefreshIfPending());
    this._viewerRender();
  }

  _viewerGo(delta) {
    if (!this._viewer) return;
    const n = this._viewer.items.length;
    this._viewer.cur = (this._viewer.cur + delta + n) % n;
    this._viewerRender();
  }

  _viewerRefreshIfPending() {
    if (!this._viewer) return;
    const it = this._viewer.items[this._viewer.cur];
    const fresh = this.store.state.activeMessages.find(m => m.id === it.msgId);
    const part = fresh?.parts?.[it.partIndex];
    if (part && (part.blobId || part.mediaState === "available") && this._viewer.pending) {
      this._viewer.items[this._viewer.cur] = { ...it, msg: fresh, part };
      this._viewerRender();
    }
  }

  _viewerRender() {
    const v = this._viewer;
    if (!v) return;
    const it = v.items[v.cur];
    const fresh = this.store.state.activeMessages.find(m => m.id === it.msgId);
    const part = fresh?.parts?.[it.partIndex] || it.part;
    const { src, full } = this._mediaSrcFor(part);
    const stage = v.overlay.querySelector(".cmv-stage");
    v.pending = !full && (part.kind !== "sticker");
    if (!src) {
      stage.innerHTML = `<div class="cmv-loading" data-i18n="Loading…">Loading…</div>`;
    } else if (part.kind === "video") {
      stage.innerHTML = full
        ? `<video src="${escapeHtml(src)}" controls autoplay class="cmv-media"></video>`
        : `<div class="cmv-loading"><img src="${escapeHtml(src)}" class="cmv-media cmv-lowres" /><span data-i18n="Fetching video…">Fetching video…</span></div>`;
    } else {
      stage.innerHTML = `<img src="${escapeHtml(src)}" class="cmv-media ${full ? "" : "cmv-lowres"}" />`;
    }
    v.overlay.querySelector(".cmv-meta").textContent =
      `${it.kind === "sticker" ? "Sticker" : it.kind[0].toUpperCase() + it.kind.slice(1)} · ${v.cur + 1}/${v.items.length}`;
    v.overlay.querySelector(".cmv-download").hidden = !full;
    v.overlay.querySelector(".cmv-prev").hidden = v.items.length < 2;
    v.overlay.querySelector(".cmv-next").hidden = v.items.length < 2;
    if (!full && part.kind !== "sticker") this.store.requestMessageMedia?.(it.msgId);
  }

  _viewerDownload() {
    const v = this._viewer;
    if (!v) return;
    const it = v.items[v.cur];
    const fresh = this.store.state.activeMessages.find(m => m.id === it.msgId);
    const part = fresh?.parts?.[it.partIndex] || it.part;
    const { src, full } = this._mediaSrcFor(part);
    if (!src || !full) return;
    const a = document.createElement("a");
    a.href = src;
    a.download = part.metadata?.originalFilename || part.metadata?.fileName || `${it.kind}-${it.msgId}`;
    document.body.appendChild(a); a.click(); a.remove();
  }

  _closeMediaViewer() {
    if (!this._viewer) return;
    this._viewer.overlay.remove();
    document.removeEventListener("keydown", this._viewerKeyHandler);
    this._viewerStoreUnsub?.();
    this._viewer = null;
    this._viewerStoreUnsub = null;
  }

  render(state) {
    if (!this.container) return;
    const { activeMessages, activeConversationId, isConversationLoading } = state;
    // Sender labels only make sense in group chats.
    this._activeIsGroup = state.conversations?.find(c => c.id === activeConversationId)?.kind === "group";

    // Fast path: same conversation, already rendered a non-empty timeline ->
    // patch incrementally instead of tearing the whole DOM down. This is what
    // stops the flicker and keeps scroll position stable during history-sync
    // bursts and media updates.
    if (activeConversationId
        && this._renderedConversationId === activeConversationId
        && this._renderedInner
        && !isConversationLoading
        && Array.isArray(activeMessages) && activeMessages.length > 0) {
      this._patchTimeline(state);
      return;
    }

    if (!activeConversationId) {
      this.container.innerHTML = `
        <div class="chat-timeline-placeholder">
          <div class="placeholder-icon"><i class="bi bi-chat-heart-fill"></i></div>
          <div class="placeholder-title" data-i18n="AppMageOS Unified Chat">AppMageOS Unified Chat</div>
          <div class="placeholder-subtext" data-i18n="Select a conversation or start a new message to begin.">Select a conversation or start a new message to begin.</div>
        </div>
      `;
      return;
    }

    if (isConversationLoading) {
      this.container.innerHTML = `
        <div class="chat-timeline-placeholder chat-timeline-loading" role="status" aria-live="polite">
          <div class="os-loading"></div>
          <div class="placeholder-subtext" data-i18n="Loading messages…">Loading messages…</div>
        </div>
      `;
      return;
    }

    if (activeMessages.length === 0) {
      // Confirmed live 2026-08-27, user's own words: "threads cannot exist
      // without messages exchanged." A conversation that already has real
      // provider history (lastActivityAt set from WhatsApp's own chat-list
      // sync, even before its actual message content backfills -- see
      // requestConversationBackfill) is NOT the same as a conversation
      // that's genuinely brand new (started fresh via New Message, nothing
      // sent yet). The old copy claimed the former was the latter.
      const conv = state.conversations.find(c => c.id === activeConversationId);
      const emptyText = conv?.lastActivityAt
        ? "Loading messages…"
        : "No messages yet. Send a message to start the conversation!";
      this.container.innerHTML = `
        <div class="chat-timeline-empty">
          <div class="empty-bubble">${emptyText}</div>
        </div>
      `;
      return;
    }

    // Group messages by date
    let lastDateStr = "";
    let lastSenderId = null;
    const itemsHtml = [];
    // replyToMessageId now arrives populated (fixed 2026-08-27 -- it used
    // to be dropped entirely during ingest), but nothing rendered it: a
    // reply looked like an ordinary standalone message, no quoted-message
    // context above it, unlike every other chat client. The quoted
    // message is almost always already in this same loaded page, so this
    // is a pure client-side lookup, no extra RPC needed.
    const messagesById = new Map(activeMessages.map(m => [m.id, m]));
    const pinnedList = state.pinnedMessagesMap?.get(activeConversationId) || [];
    let pinnedHeaderHtml = "";
    if (pinnedList.length > 0) {
      const topPin = pinnedList[0];
      const pinMsg = messagesById.get(topPin.messageId);
      const pinPreview = pinMsg?.parts?.[0]?.textContent || "Pinned message";
      pinnedHeaderHtml = `
        <div class="chat-pinned-banner" id="btn-pinned-banner" data-msg-id="${escapeHtml(topPin.messageId)}">
          <div class="pinned-banner-icon"><i class="bi bi-pin-angle-fill"></i></div>
          <div class="pinned-banner-content">
            <span class="pinned-banner-title">Pinned Message (${pinnedList.length})</span>
            <span class="pinned-banner-preview">${this._escapeHtml(pinPreview)}</span>
          </div>
        </div>
      `;
    }

    for (let i = 0; i < activeMessages.length; i++) {
      const msg = activeMessages[i];
      const msgDate = new Date(msg.sentAt || msg.createdAt);
      const dateStr = msgDate.toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" });

      if (dateStr !== lastDateStr) {
        itemsHtml.push(`
          <div class="chat-date-separator">
            <span>${this._formatDateSeparator(msgDate)}</span>
          </div>
        `);
        lastDateStr = dateStr;
        lastSenderId = null;
      }

      const isConsecutive = msg.senderIdentityId === lastSenderId;
      lastSenderId = msg.senderIdentityId;

      itemsHtml.push(this._renderMessageBubble(msg, isConsecutive, messagesById, pinnedList));
    }

    const prevScrollHeight = this.container.scrollHeight;
    const prevScrollTop = this.container.scrollTop;

    this.container.innerHTML = `
      ${pinnedHeaderHtml}
      <div class="chat-timeline-inner" id="chat-timeline-inner">
        ${itemsHtml.join("")}
      </div>
    `;

    /* events are delegated in mount() */

    // Confirmed live 2026-08-27 ("loading older messages when scrolling up
    // is not working, it just scrolls to the bottom again"): _isAutoScrolling
    // was set true once in the constructor and never touched again, so
    // EVERY render (a new message anywhere, a presence update, anything)
    // force-scrolled to the bottom regardless of where the user had
    // scrolled to -- prevScrollHeight/prevScrollTop above were captured
    // but never actually used to restore position. Now: loading older
    // messages restores the exact prior view (same message stays under
    // the viewport), and ordinary new-message renders only auto-scroll if
    // the user was already at/near the bottom (real scroll tracking, see
    // _bindEvents' scroll listener below).
    const conversationChanged = this._renderedConversationId !== activeConversationId;
    if (conversationChanged) this._closeMediaViewer();
    this._renderedConversationId = activeConversationId;
    this._renderedInner = this.container.querySelector("#chat-timeline-inner");
    this._renderedSig = new Map(activeMessages.map(m => [m.id, this._messageSignature(m, pinnedList)]));
    if (this._pendingOlderLoad) {
      this._pendingOlderLoad = false;
      this.container.scrollTop = this.container.scrollHeight - prevScrollHeight + prevScrollTop;
    } else if (conversationChanged || this._isAutoScrolling) {
      requestAnimationFrame(() => requestAnimationFrame(() => this.scrollToBottom()));
      this.container.querySelectorAll("img").forEach((image) => {
        if (!image.complete) image.addEventListener("load", () => this.scrollToBottom(), { once: true });
      });
    }
    if (conversationChanged) this._isAutoScrolling = true;
  }

  _messageSignature(m, pinnedList = []) {
    const isPinned = pinnedList.some(p => p.messageId === m.id) ? 1 : 0;
    const rx = (m.reactions || []).map(r => r.reaction).join(",");
    return `${m.localState || ""}|${m.editedAt || ""}|${m.deletedAt || ""}|${isPinned}|${rx}|${(m.parts || []).map(p => `${p.kind}:${p.blobId || ""}:${p.mediaState || ""}:${p.metadata?.thumbnailBlobId || ""}:${(p.textContent || "").length}`).join(";")}`;
  }

  // Incremental patch for the common cases (tail append of new messages,
  // head prepend of an older page, in-place status/reaction/media updates).
  // Anything more complex (reordering, mid-list insert) falls back to a full
  // render. Either way the whole-DOM teardown on every notify() is gone.
  _patchTimeline(state) {
    const { activeMessages, activeConversationId } = state;
    const inner = this._renderedInner;
    if (!inner || !inner.isConnected) { this._renderedConversationId = null; return this.render(state); }

    const pinnedList = state.pinnedMessagesMap?.get(activeConversationId) || [];
    const messagesById = new Map(activeMessages.map(m => [m.id, m]));
    const prevSig = this._renderedSig || new Map();
    const newSig = new Map(activeMessages.map(m => [m.id, this._messageSignature(m, pinnedList)]));
    const prevIds = [...prevSig.keys()];
    const newIds = activeMessages.map(m => m.id);

    // Determine the shape of the change.
    const prevSet = new Set(prevIds);
    const newSet = new Set(newIds);
    const added = newIds.filter(id => !prevSet.has(id));
    const removed = prevIds.filter(id => !newSet.has(id));
    const kept = newIds.filter(id => prevSet.has(id));
    // kept ids must stay in the same relative order for a safe patch
    const keptPrevOrder = prevIds.filter(id => newSet.has(id));
    const orderStable = kept.length === keptPrevOrder.length && kept.every((id, i) => id === keptPrevOrder[i]);
    const isTailAppend = removed.length === 0 && added.length > 0 && added.every(id => newIds.indexOf(id) >= kept.length);
    const isHeadPrepend = removed.length === 0 && added.length > 0 && added.every(id => newIds.indexOf(id) < added.length);

    if (!orderStable || (added.length > 0 && !isTailAppend && !isHeadPrepend) || removed.length > 3) {
      // Structural change we don't special-case -> safe full re-render.
      this._renderedConversationId = null;
      return this.render(state);
    }

    const nearBottom = this.container.scrollHeight - (this.container.scrollTop + this.container.clientHeight) < 120;
    const prevScrollHeight = this.container.scrollHeight;
    const prevScrollTop = this.container.scrollTop;

    // In-place updates for kept rows whose signature changed.
    for (const id of kept) {
      if (prevSig.get(id) === newSig.get(id)) continue;
      const row = inner.querySelector(`.chat-message-row[data-msg-id="${id}"]`);
      if (!row) continue;
      const idx = newIds.indexOf(id);
      const prevMsg = idx > 0 ? messagesById.get(newIds[idx - 1]) : null;
      const isConsecutive = prevMsg && prevMsg.senderIdentityId === messagesById.get(id).senderIdentityId
        && new Date(prevMsg.sentAt).toDateString() === new Date(messagesById.get(id).sentAt).toDateString();
      const tmp = document.createElement("template");
      tmp.innerHTML = this._renderMessageBubble(messagesById.get(id), Boolean(isConsecutive), messagesById, pinnedList);
      row.replaceWith(tmp.content.firstElementChild);
    }

    // Removals (rare, bounded to <=3 by the guard above).
    for (const id of removed) {
      const row = inner.querySelector(`.chat-message-row[data-msg-id="${id}"]`);
      const sep = row?.previousElementSibling;
      row?.remove();
      if (sep?.classList.contains("chat-date-separator") && !sep.nextElementSibling) sep.remove();
    }

    const buildRow = (id) => {
      const idx = newIds.indexOf(id);
      const msg = messagesById.get(id);
      const prevMsg = idx > 0 ? messagesById.get(newIds[idx - 1]) : null;
      const sameDay = prevMsg && new Date(prevMsg.sentAt).toDateString() === new Date(msg.sentAt).toDateString();
      const isConsecutive = sameDay && prevMsg.senderIdentityId === msg.senderIdentityId;
      const tmp = document.createElement("template");
      tmp.innerHTML = (!sameDay ? `<div class="chat-date-separator"><span>${this._formatDateSeparator(new Date(msg.sentAt))}</span></div>` : "")
        + this._renderMessageBubble(msg, isConsecutive, messagesById, pinnedList);
      return [...tmp.content.childNodes];
    };

    if (isTailAppend) {
      for (const id of added) for (const n of buildRow(id)) inner.appendChild(n);
    } else if (isHeadPrepend) {
      const first = inner.firstChild;
      for (const id of added) for (const n of buildRow(id)) inner.insertBefore(n, first);
    }

    this._renderedSig = newSig;

    if (this._pendingOlderLoad) {
      this._pendingOlderLoad = false;
      this.container.scrollTop = this.container.scrollHeight - prevScrollHeight + prevScrollTop;
    } else if (isTailAppend && (nearBottom || this._isAutoScrolling)) {
      this.scrollToBottom();
    }
  }

  _quotedSnippetText(quoted) {
    const textPart = (quoted.parts || []).find(p => p.kind === "text");
    if (textPart?.textContent) return this._escapeHtml(textPart.textContent.slice(0, 120));
    const first = (quoted.parts || [])[0];
    if (!first) return "";
    const labels = { image: "📷 Photo", video: "🎥 Video", audio: "🎤 Audio", voice: "🎤 Voice message", document: "📄 Document", sticker: "💟 Sticker", location: "📍 Location", contact: "👤 Contact" };
    return labels[first.kind] || `[${first.kind}]`;
  }

  _renderMessageBubble(msg, isConsecutive, messagesById = new Map(), pinnedList = []) {
    const isOut = msg.isFromSelf;
    const timeStr = new Date(msg.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
    const isPinned = pinnedList.some(p => p.messageId === msg.id);

    // Status icon
    let statusIcon = "";
    if (isOut) {
      if (msg.localState === "sending" || msg.localState === "queued") {
        statusIcon = `<i class="bi bi-clock status-tick" title="Sending…" data-i18n-title="Sending…"></i>`;
      } else if (msg.localState === "read") {
        statusIcon = `<i class="bi bi-check2-all status-tick read" title="Read" data-i18n-title="Read"></i>`;
      } else if (msg.localState === "delivered" || msg.localState === "server_acknowledged") {
        statusIcon = `<i class="bi bi-check2-all status-tick delivered" title="Delivered" data-i18n-title="Delivered"></i>`;
      } else if (msg.localState === "failed") {
        statusIcon = `<i class="bi bi-exclamation-circle-fill status-tick error" title="Failed to send" data-i18n-title="Failed to send"></i>`;
      } else {
        statusIcon = `<i class="bi bi-check2 status-tick" title="Sent" data-i18n-title="Sent"></i>`;
      }
    }

    const quoted = msg.replyToMessageId ? messagesById.get(msg.replyToMessageId) : null;
    const quotedHtml = quoted ? `
      <div class="chat-bubble-quoted">
        <span class="chat-bubble-quoted-sender">${this._escapeHtml(quoted.isFromSelf ? "You" : (quoted.senderName || "Contact"))}</span>
        <span class="chat-bubble-quoted-text">${escapeHtml(this._quotedSnippetText(quoted))}</span>
      </div>
    ` : "";

    const partsHtml = msg.deletedAt
      ? `<div class="part-text chat-message-deleted"><i class="bi bi-ban"></i> This message was deleted</div>`
      : (msg.parts || []).map(p => this._renderMessagePart(p)).join("");

    let reactionsHtml = "";
    if (msg.reactions && msg.reactions.length > 0) {
      const counts = {};
      for (const r of msg.reactions) {
        counts[r.reaction] = (counts[r.reaction] || 0) + 1;
      }
      reactionsHtml = `
        <div class="chat-bubble-reactions">
          ${Object.entries(counts).map(([emoji, count]) => `
            <span class="reaction-pill" data-msg-id="${escapeHtml(msg.id)}" data-emoji="${this._escapeHtml(emoji)}">
              <span>${this._escapeHtml(emoji)}</span>
              ${count > 1 ? `<span class="reaction-count">${count}</span>` : ''}
            </span>
          `).join("")}
        </div>
      `;
    }

    return `
      <div class="chat-message-row ${isOut ? 'outgoing' : 'incoming'} ${isConsecutive ? 'consecutive' : ''}" data-msg-id="${escapeHtml(msg.id)}" id="msg-${escapeHtml(msg.id)}">
        <div class="chat-bubble ${isOut ? 'outgoing' : 'incoming'} ${isPinned ? 'is-pinned' : ''}">
          ${this._activeIsGroup && !isOut && !isConsecutive && msg.senderName && !/^\+?[\d•\s]+$/.test(msg.senderName) ? `<div class="chat-bubble-sender">${this._escapeHtml(msg.senderName)}</div>` : ''}
          ${isPinned ? `<div class="chat-bubble-pin-badge"><i class="bi bi-pin-angle-fill"></i> Pinned</div>` : ''}

          <div class="chat-bubble-content">
            ${quotedHtml}
            ${partsHtml}
          </div>

          <div class="chat-bubble-meta">
            <span class="chat-bubble-time">${timeStr}</span>
            ${msg.editedAt ? `<span class="chat-bubble-edited" data-i18n="edited">edited</span>` : ''}
            ${statusIcon}
          </div>

          <!-- Quick Actions Trigger on Hover -->
          <div class="chat-bubble-hover-actions">
            <button class="hover-action-btn btn-quick-react" data-msg-id="${escapeHtml(msg.id)}" title="React" data-i18n-title="React">😊</button>
            <button class="hover-action-btn btn-reply-msg" data-msg-id="${escapeHtml(msg.id)}" title="Reply" data-i18n-title="Reply">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="9 17 4 12 9 7"></polyline>
                <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
              </svg>
            </button>
            <button class="hover-action-btn btn-pin-msg" data-msg-id="${escapeHtml(msg.id)}" data-pinned="${isPinned ? '1' : '0'}" title="${isPinned ? 'Unpin' : 'Pin'}">
              <i class="bi ${isPinned ? 'bi-pin-fill' : 'bi-pin-angle'}"></i>
            </button>
            ${isOut && !msg.deletedAt ? `<button class="hover-action-btn btn-edit-msg" data-msg-id="${escapeHtml(msg.id)}" title="Edit" data-i18n-title="Edit"><i class="bi bi-pencil"></i></button><button class="hover-action-btn btn-delete-msg" data-msg-id="${escapeHtml(msg.id)}" title="Delete" data-i18n-title="Delete"><i class="bi bi-trash"></i></button>` : ''}
          </div>

          ${reactionsHtml}
        </div>
      </div>
    `;
  }

  _renderMessagePart(part) {
    if (part.kind === "text") {
      return `<div class="part-text">${this._formatText(part.textContent || "")}</div>`;
    }

    if (part.kind === "unsupported" || part.mediaState === "unsupported") {
      return `<div class="part-unsupported"><i class="bi bi-question-circle"></i> ${this._escapeHtml(part.textContent || "Unsupported message")}</div>`;
    }

    const mediaFilename = part.metadata?.mediaPath ? part.metadata.mediaPath.split("/").pop() : null;
    const mediaSrc = part.blobId ? `/api/blobs/${part.blobId}` : (mediaFilename && part.mediaState === "available" ? `/api/chat/media/${encodeURIComponent(mediaFilename)}` : null);
    const thumbSrc = part.metadata?.thumbnailBlobId ? `/api/blobs/${part.metadata.thumbnailBlobId}` : null;
    const expired = part.mediaState === "expired" || part.mediaState === "permanent_failure";
    const downloadable = !mediaSrc && !expired && MEDIA_KINDS.has(part.kind);

    const dlHint = expired
      ? `<span class="media-hint" data-i18n="Media expired">Media expired</span>`
      : (downloadable ? `<span class="media-hint" data-i18n="Tap to download">Tap to download</span>` : "");

    if (part.kind === "image") {
      return `
        <div class="part-image-card" data-msg-thumb="${downloadable ? '1' : ''}">
          ${mediaSrc ? `
            <img class="timeline-media-img" src="${escapeHtml(mediaSrc)}" alt="Photo" data-img-fallback="next" />
          ` : (thumbSrc ? `
            <div class="timeline-media-thumbwrap">
              <img class="timeline-media-img" src="${escapeHtml(thumbSrc)}" alt="Photo preview" />
              <div class="media-dl-badge"><i class="bi bi-download"></i></div>
            </div>
          ` : '')}
          <div class="part-image-placeholder" ${(mediaSrc || thumbSrc) ? 'style="display:none;"' : ''}>
            <i class="bi bi-image"></i>
            <span>${this._escapeHtml(part.metadata?.originalFilename || "Photo")}</span>
            ${dlHint}
          </div>
          ${part.textContent ? `<div class="part-caption">${this._formatText(part.textContent)}</div>` : ''}
        </div>
      `;
    }

    if (part.kind === "video") {
      return `
        <div class="part-video-card" data-msg-thumb="${downloadable ? '1' : ''}">
          ${mediaSrc ? `
            <video class="timeline-media-video" controls preload="metadata" src="${escapeHtml(mediaSrc)}"></video>
          ` : (thumbSrc ? `
            <div class="timeline-media-thumbwrap">
              <img class="timeline-media-img" src="${escapeHtml(thumbSrc)}" alt="Video preview" />
              <div class="media-dl-badge"><i class="bi bi-play-fill"></i></div>
            </div>
          ` : `
            <div class="part-video-placeholder">
              <i class="bi bi-play-circle-fill"></i>
              <span>${this._escapeHtml(part.metadata?.originalFilename || "Video")}</span>
              ${dlHint}
            </div>
          `)}
          ${part.textContent ? `<div class="part-caption">${this._formatText(part.textContent)}</div>` : ''}
        </div>
      `;
    }

    if (part.kind === "audio" || part.kind === "voice_note" || part.kind === "voice") {
      return `
        <div class="part-audio-card">
          ${mediaSrc ? `<audio class="timeline-audio" controls preload="none" src="${escapeHtml(mediaSrc)}"></audio>`
            : `<div class="part-audio-placeholder"><i class="bi bi-mic-fill"></i><span>${part.kind === "audio" ? "Audio" : "Voice message"}</span>${dlHint}</div>`}
          <span class="audio-duration">${part.metadata?.duration ? `${Math.floor(part.metadata.duration / 60)}:${String(Math.floor(part.metadata.duration % 60)).padStart(2, '0')}` : ''}</span>
        </div>
      `;
    }

    if (part.kind === "file" || part.kind === "document") {
      return `
        <div class="part-file-card">
          <div class="file-icon"><i class="bi bi-file-earmark-text-fill"></i></div>
          <div class="file-info">
            <div class="file-name">${this._escapeHtml(part.metadata?.originalFilename || part.metadata?.fileName || "Document")}</div>
            <div class="file-size">${this._formatSize(part.metadata?.size || part.metadata?.fileLength || part.metadata?.fileSize || 0)}${dlHint ? ` · ${expired ? "expired" : "tap to download"}` : ""}</div>
          </div>
          ${mediaSrc ? `<a href="${escapeHtml(mediaSrc)}" download class="file-download-btn" title="Download" data-i18n-title="Download"><i class="bi bi-download"></i></a>` : `<i class="bi bi-download file-download-btn"></i>`}
        </div>
      `;
    }

    if (part.kind === "sticker") {
      return `
        <div class="part-sticker-card">
          ${mediaSrc ? `<img class="timeline-sticker-img" src="${escapeHtml(mediaSrc)}" alt="Sticker" />` : `<div class="sticker-fallback">💟 Sticker ${dlHint}</div>`}
        </div>
      `;
    }

    if (part.kind === "location") {
      const lat = Number(part.metadata?.degreesLatitude);
      const lng = Number(part.metadata?.degreesLongitude);
      const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
      const maps = hasCoords ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}` : null;
      const staticImg = hasCoords ? `https://staticmap.openstreetmap.de/staticmap.php?center=${lat},${lng}&zoom=15&size=280x140&markers=${lat},${lng},red-pushpin` : null;
      return `
        <div class="part-location-card">
          ${staticImg ? `<img class="location-static-map" src="${staticImg}" alt="Map" data-img-fallback="remove" />` : ""}
          <div class="location-row">
            <div class="location-icon"><i class="bi bi-geo-alt-fill"></i></div>
            <div class="location-info">
              <div class="location-title">${this._escapeHtml(part.metadata?.name || "Location")}${part.metadata?.isLive ? " · Live" : ""}</div>
              <div class="location-address">${this._escapeHtml(part.metadata?.address || (hasCoords ? `${lat.toFixed(5)}, ${lng.toFixed(5)}` : ""))}</div>
              ${maps ? `<a class="location-open" href="${maps}" target="_blank" rel="noopener" data-i18n="Open in Maps">Open in Maps</a>` : ""}
            </div>
          </div>
        </div>
      `;
    }

    if (part.kind === "contact") {
      return `
        <div class="part-contact-card">
          <div class="contact-icon"><i class="bi bi-person-badge-fill text-primary"></i></div>
          <div class="contact-info">
            <div class="contact-name">${this._escapeHtml(part.metadata?.displayName || "Contact Card")}</div>
            <div class="contact-vcard">${this._escapeHtml(part.metadata?.vcard || '')}</div>
          </div>
        </div>
      `;
    }

    return `<div class="part-unsupported">Message (${escapeHtml(part.kind)})</div>`;
  }

  _formatDateSeparator(date) {
    const now = new Date();
    if (date.toDateString() === now.toDateString()) return "Today";
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
    return date.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  }

  _formatSize(bytes) {
    if (!bytes) return "0 KB";
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  _escapeHtml(str) { return escapeHtml(str); }

  // Turn URLs in already-escaped text into links. Operates on escaped input,
  // so it only ever matches http(s):// … up to whitespace.
  _linkify(escaped) {
    return String(escaped).replace(/(https?:\/\/[^\s<]+)/g, (url) => {
      const clean = url.replace(/[.,!?)]+$/, "");
      return `<a href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${url.slice(clean.length)}`; // html-ok: the text was escaped by _formatText
    });
  }

  // Render WhatsApp-style inline formatting: *bold*, _italic_, ~strike~,
  // ```block```, `mono`, plus URL links and newlines. Input is raw text.
  _formatText(raw) {
    let s = this._escapeHtml(raw || "");
    const stash = [];
    const hold = (html) => { stash.push(html); return `@@C${stash.length - 1}@@`; };
    s = s.replace(/```([\s\S]+?)```/g, (_m, c) => hold(`<code class="chat-code-block">${c}</code>`));
    s = s.replace(/`([^`\n]+?)`/g, (_m, c) => hold(`<code class="chat-code-inline">${c}</code>`));
    s = this._linkify(s);
    s = s.replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=$|[\s).,!?])/g, "$1<strong>$2</strong>");
    s = s.replace(/(^|[\s(])_(\S(?:[^_\n]*\S)?)_(?=$|[\s).,!?])/g, "$1<em>$2</em>");
    s = s.replace(/(^|[\s(])~(\S(?:[^~\n]*\S)?)~(?=$|[\s).,!?])/g, "$1<s>$2</s>");
    s = s.replace(/\n/g, "<br>");
    s = s.replace(/@@C(\d+)@@/g, (_m, i) => stash[Number(i)] ?? ""); // html-ok: code held back from the escaped text above
    return s;
  }

  scrollToBottom() {
    if (this.container) {
      this.container.scrollTop = this.container.scrollHeight;
    }
  }

  _bindEvents() {
    // Quick react button click
    this.container.querySelectorAll(".btn-quick-react").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const msgId = btn.getAttribute("data-msg-id");
        if (msgId) {
          this.store.addReaction(msgId, "❤️");
        }
      });
    });

    // Reply button click
    this.container.querySelectorAll(".btn-reply-msg").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const msgId = btn.getAttribute("data-msg-id");
        const msg = this.store.state.activeMessages.find(m => m.id === msgId);
        if (msg) {
          this.store.setReplyingTo(msg);
        }
      });
    });

    // Reaction pill click
    this.container.querySelectorAll(".reaction-pill").forEach(pill => {
      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        const msgId = pill.getAttribute("data-msg-id");
        const emoji = pill.getAttribute("data-emoji");
        if (msgId && emoji) {
          this.store.addReaction(msgId, emoji);
        }
      });
    });

    this.container.querySelectorAll(".btn-edit-msg").forEach(btn => {
      btn.addEventListener("click", () => {
        const msgId = btn.getAttribute("data-msg-id");
        const msg = this.store.state.activeMessages.find(item => item.id === msgId);
        const current = msg?.parts?.find(part => part.kind === "text")?.textContent || "";
        this._editMessage(msgId, current);
      });
    });

    // Pinned banner click (scroll to message)
    this.container.querySelector("#btn-pinned-banner")?.addEventListener("click", (e) => {
      const msgId = e.currentTarget.getAttribute("data-msg-id");
      const targetEl = this.container.querySelector(`#msg-${msgId}`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
        targetEl.classList.add("highlight-pulse");
        setTimeout(() => targetEl.classList.remove("highlight-pulse"), 2000);
      }
    });

    // Pin / Unpin message button click
    this.container.querySelectorAll(".btn-pin-msg").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const msgId = btn.getAttribute("data-msg-id");
        const isPinned = btn.getAttribute("data-pinned") === "1";
        if (msgId) {
          if (isPinned) {
            this.store.unpinMessage(msgId);
          } else {
            this.store.pinMessage(msgId);
          }
        }
      });
    });

    this.container.querySelectorAll(".btn-delete-msg").forEach(btn => {
      btn.addEventListener("click", () => {
        const msgId = btn.getAttribute("data-msg-id");
        if (msgId) this._deleteMessage(msgId);
      });
    });
  }
}
