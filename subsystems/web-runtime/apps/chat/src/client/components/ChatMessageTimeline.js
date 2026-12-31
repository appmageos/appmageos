import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
import { ChatStateStore } from "../ChatStateStore.js";
import { clock, day, fileNameOf, kindLabel, kindName, ownText, pressWithKeys, said, tr } from "../words.js";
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

/** What the mark next to the time says (docs/usage.md S3): icon, words, and a class of its own. */
const DELIVERY = {
  waiting: ["bi-clock", "Waiting to be sent", ""],
  sending: ["bi-clock", "Sending…", ""],
  failed: ["bi-exclamation-circle-fill", "Not sent", "error"],
  uncertain: ["bi-question-circle-fill", "May have arrived", "error"],
  local: ["bi-pc-display", "Only on this computer", ""],
  sent: ["bi-check2", "Sent", ""],
  delivered: ["bi-check2-all", "Delivered", "delivered"],
  read: ["bi-check2-all", "Read", "read"]
};
const voiceSeconds = (part) => part.metadata?.duration || Math.round((part.metadata?.durationMs || 0) / 1000);
const AS_STATE = { queued: "waiting", server_acknowledged: "sent", received: "sent", played: "read" };

export function deliveryMark(msg) {
  const state = msg.outbox?.status || AS_STATE[msg.localState] || msg.localState;
  const [icon, words, kind] = DELIVERY[state] || DELIVERY.sent;
  return `<i class="bi ${icon} status-tick ${kind}" role="img" title="${escapeHtml(tr(words))}" aria-label="${escapeHtml(tr(words))}"></i>`;
}

/** Why a message is not sent, and what the person can do about it. */
export function unsentCard(msg) {
  const { outbox } = msg;
  if (!outbox || outbox.status === "sending" || (outbox.status === "waiting" && outbox.reason.code === "WAITING")) return "";
  const button = (action, label) => `<button class="unsent-btn" data-outbox-action="${action}" data-msg-id="${escapeHtml(msg.id)}">${escapeHtml(tr(label))}</button>`;
  const again = outbox.reason.code === "EARLIER_FILES" ? "" : button("send", outbox.status === "waiting" ? "Try now" : "Send again");
  return `
    <div class="chat-unsent ${escapeHtml(outbox.status)}" role="status">
      <div class="unsent-reason">${escapeHtml(tr(outbox.reason.text, outbox.reason.values))}</div>
      <div class="unsent-actions">${again}${outbox.status === "uncertain" ? button("sent", "It was sent") : ""}${button("delete", "Delete")}</div>
    </div>`;
}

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
    if (typeof next === "string" && next !== current && next.trim()) await this._done(this.store.editMessage(msgId, next.trim()));
  }

  /** What could not be done is said, in the words the answer gives. */
  _done(work) { return said(work); }

  /** The buttons of a message that is not sent. What may have arrived is sent again only after the person said so. */
  async outboxAction(action, msgId) {
    const msg = this.store.state.activeMessages.find(m => m.id === msgId);
    if (action === "send") {
      const doubt = msg?.outbox?.status === "uncertain";
      if (doubt && !(await appDialogs.confirm(tr("This message may have arrived already. Send it again?"), { title: tr("Send again"), labels: { primary: tr("Send again"), secondary: tr("Cancel") } }))) return null;
      return this._done(this.store.retryMessage(msgId, { sendAgain: doubt }));
    }
    if (action === "sent") return this._done(this.store.markMessageSent(msgId));
    if (action === "delete") return this._deleteMessage(msgId);
    return null;
  }

  /** Deleting cannot be undone: the OS dialog, awaited. One's own message goes for everyone or only for oneself. */
  async _deleteMessage(msgId) {
    const msg = this.store.state.activeMessages.find(m => m.id === msgId);
    if (msg?.outbox) {
      // Nobody has it yet: it is taken back.
      if (await appDialogs.destructive(tr("Do not send this message? It is deleted."), { title: tr("Delete message"), labels: { primary: tr("Delete"), secondary: tr("Cancel") } })) await this._done(this.store.deleteMessage(msgId));
      return;
    }
    if (!msg?.isFromSelf || msg.deletedAt) {
      // WhatsApp isn't told who wrote it, which it needs in a group: whether the phone follows is its decision.
      const inGroup = this._activeIsGroup && !msg?.isFromSelf;
      if (await appDialogs.destructive(inGroup ? "Delete this message for you? It goes from this computer, but your phone may still show it. The others keep it." : "Delete this message for you? It goes here and on your phone. The others keep it.", { title: "Delete message", labels: { primary: "Delete for me", secondary: "Cancel" } })) await this._done(this.store.deleteMessage(msgId, { onlyForMe: true }));
      return;
    }
    const answer = await appDialogs.show("choice", "Delete this message? For you it goes here and on your phone, and the others keep it. This can't be undone.", {
      title: "Delete message", isDestructive: true,
      actions: [
        { id: "cancel", value: "cancel", label: tr("Cancel"), primary: true },
        { id: "me", value: "me", label: tr("Delete for me"), tone: "danger" },
        { id: "everyone", value: "everyone", label: tr("Delete for everyone"), tone: "danger" }
      ]
    });
    if (answer === "me" || answer === "everyone") await this._done(this.store.deleteMessage(msgId, { onlyForMe: answer === "me" }));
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
    pressWithKeys(this.container);
    this.render(this.store.state);
  }

  destroy() {
    this._closeMediaViewer();
  }

  async copyText(msgId) {
    const text = ChatStateStore.forwardable(this.store.state.activeMessages.find(m => m.id === msgId))?.text;
    const wrote = text ? await this.store.rpc("ClipboardRpc.write", { text }) : null;
    return { success: Boolean(wrote) && wrote.ok !== false, error: "The text could not be copied." };
  }

  _onClick(e) {
    const el = e.target.closest("[data-msg-id], #btn-pinned-banner, .reaction-pill");
    if (!el) return;
    const msgId = el.getAttribute("data-msg-id");
    if (el.id === "btn-pinned-banner") {
      void this._done(this.store.openMessage(this.store.state.activeConversationId, msgId));
      return;
    }
    if (el.dataset?.outboxAction) {
      el.disabled = true;
      void this.outboxAction(el.dataset.outboxAction, msgId).finally(() => { el.disabled = false; });
      return;
    }
    if (el.classList.contains("reaction-pill")) {
      const emoji = el.getAttribute("data-emoji");
      if (msgId && emoji) void this._done(this.store.toggleReaction(msgId, emoji));
      return;
    }
    if (el.classList.contains("btn-quick-react")) { e.stopPropagation(); if (msgId) void this._done(this.store.toggleReaction(msgId, "❤️")); return; }
    if (el.classList.contains("btn-copy-msg")) { void this._done(this.copyText(msgId)); return; }
    if (el.classList.contains("btn-forward-msg")) { void this._done(this.store.startForward(msgId)); return; }
    if (el.classList.contains("btn-reply-msg")) {
      e.stopPropagation();
      const m = this.store.state.activeMessages.find(x => x.id === msgId);
      if (m) this.store.setReplyingTo(m);
      return;
    }
    if (el.classList.contains("btn-pin-msg")) {
      e.stopPropagation();
      const isPinned = el.getAttribute("data-pinned") === "1";
      if (msgId) void this._done(isPinned ? this.store.unpinMessage(msgId) : this.store.pinMessage(msgId));
      return;
    }
    if (el.classList.contains("btn-edit-msg")) {
      const m = this.store.state.activeMessages.find(x => x.id === msgId);
      this._editMessage(msgId, ownText(m));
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
    if (other && msgId && !(other.tagName === "A")) this.store.requestMessageMedia(msgId);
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
    if (this._mediaFetch(items[cur].msgId)?.error) this.store.state.mediaFetches.delete(items[cur].msgId); // opening it again tries again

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
    const arrived = part && (part.blobId || part.mediaState === "available");
    if (this._viewer.pending && (arrived || this._mediaFetch(it.msgId)?.error !== this._viewer.error)) {
      this._viewer.items[this._viewer.cur] = { ...it, msg: fresh || it.msg, part: part || it.part };
      this._viewerRender();
    }
  }

  _mediaFetch(msgId) {
    return this.store.state.mediaFetches?.get(msgId);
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
    const error = v.error = v.pending ? this._mediaFetch(it.msgId)?.error : undefined;
    if (error) {
      stage.innerHTML = `<div class="cmv-loading" role="alert">${src ? `<img src="${escapeHtml(src)}" class="cmv-media cmv-lowres" />` : ""}
        <span>${escapeHtml(error)}</span><button class="btn btn-sm cmv-retry">${escapeHtml(tr("Try again"))}</button></div>`;
      stage.querySelector(".cmv-retry").addEventListener("click", () => this.store.requestMessageMedia(it.msgId));
    } else if (!src) {
      stage.innerHTML = `<div class="cmv-loading">${escapeHtml(tr(part.kind === "sticker" ? "This file is not available any more. Ask for it to be sent again." : "Loading…"))}</div>`;
    } else if (part.kind === "video") {
      stage.innerHTML = full
        ? `<video src="${escapeHtml(src)}" controls autoplay class="cmv-media"></video>`
        : `<div class="cmv-loading"><img src="${escapeHtml(src)}" class="cmv-media cmv-lowres" /><span data-i18n="Fetching video…">Fetching video…</span></div>`;
    } else {
      stage.innerHTML = `<img src="${escapeHtml(src)}" class="cmv-media ${full ? "" : "cmv-lowres"}" />`;
    }
    v.overlay.querySelector(".cmv-meta").textContent =
      `${kindName(it.kind)} · ${v.cur + 1}/${v.items.length}`;
    v.overlay.querySelector(".cmv-download").hidden = !full;
    v.overlay.querySelector(".cmv-prev").hidden = v.items.length < 2;
    v.overlay.querySelector(".cmv-next").hidden = v.items.length < 2;
    if (v.pending && !this._mediaFetch(it.msgId)) this.store.requestMessageMedia(it.msgId);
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
    a.download = fileNameOf(part);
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
    const open = this.store.getActiveConversation?.() ?? state.conversations?.find(c => c.id === activeConversationId);
    this._activeIsGroup = open?.kind === "group";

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

    if (activeMessages.length === 0 && state.messagesError) {
      this.container.innerHTML = `
        <div class="chat-timeline-placeholder" role="alert">
          <div class="placeholder-subtext">${escapeHtml(state.messagesError)}</div>
          <button class="btn btn-secondary btn-sm" id="btn-reload-messages">${escapeHtml(tr("Try again"))}</button>
        </div>
      `;
      this.container.querySelector("#btn-reload-messages")?.addEventListener("click", () => void this.store.selectConversation(activeConversationId));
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
      const emptyText = !open?.lastActivityAt ? "No messages yet. Send a message to start the conversation!"
        : state.waitingForHistory ? "Loading messages…" : "The messages of this chat are not on this computer. New ones appear here.";
      this.container.innerHTML = `
        <div class="chat-timeline-empty">
          <div class="empty-bubble">${escapeHtml(tr(emptyText))}</div>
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
    const pinnedHeaderHtml = this._renderedPins = this._pinnedBanner(pinnedList, messagesById);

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
    const wentTo = this._goTo(state);
    if (wentTo) {
      this._pendingOlderLoad = false;
    } else if (this._pendingOlderLoad) {
      this._pendingOlderLoad = false;
      this.container.scrollTop = this.container.scrollHeight - prevScrollHeight + prevScrollTop;
    } else if (conversationChanged || this._isAutoScrolling) {
      requestAnimationFrame(() => requestAnimationFrame(() => this.scrollToBottom()));
      this.container.querySelectorAll("img").forEach((image) => {
        if (!image.complete) image.addEventListener("load", () => this.scrollToBottom(), { once: true });
      });
    }
    if (conversationChanged) this._isAutoScrolling = !wentTo;
  }

  /** Brings the message the person opened into view, once, and marks it for a moment. */
  _goTo(state) {
    const row = state.goTo && this.container.querySelector(`#msg-${state.goTo}`);
    if (!row) return false;
    state.goTo = null;
    this._isAutoScrolling = false;
    row.scrollIntoView({ block: "center" });
    row.classList.add("highlight-pulse");
    setTimeout(() => row.classList.remove("highlight-pulse"), 2000);
    return true;
  }

  /** The language or the formats changed: everything is written anew. */
  redraw() {
    this._renderedConversationId = null;
    this.render(this.store.state);
  }

  _messageSignature(m, pinnedList = []) {
    const isPinned = pinnedList.some(p => p.messageId === m.id) ? 1 : 0;
    const rx = (m.reactions || []).map(r => r.reaction).join(",");
    const fetch = this._mediaFetch(m.id);
    return `${fetch?.busy ? "busy" : fetch?.error || ""}|${m.localState || ""}|${m.outbox?.status || ""}|${m.outbox?.reason?.code || ""}|${m.editedAt || ""}|${m.deletedAt || ""}|${isPinned}|${rx}|${(m.parts || []).map(p => `${p.kind}:${p.blobId || ""}:${p.mediaState || ""}:${p.metadata?.thumbnailBlobId || ""}:${m.outbox ? p.textContent || "" : (p.textContent || "").length}`).join(";")}`;
  }

  /** The newest pinned message, above the messages; "" when nothing is pinned. */
  _pinnedBanner(pinnedList, messagesById) {
    if (!pinnedList.length) return "";
    const topPin = pinnedList[0];
    const pinMsg = messagesById.get(topPin.messageId);
    const pinPreview = pinMsg ? this._quotedSnippetText(pinMsg) : "";
    return `
      <div class="chat-pinned-banner" id="btn-pinned-banner" role="button" tabindex="0" data-msg-id="${escapeHtml(topPin.messageId)}">
        <div class="pinned-banner-icon"><i class="bi bi-pin-angle-fill"></i></div>
        <div class="pinned-banner-content">
          <span class="pinned-banner-title">${escapeHtml(tr("Pinned"))} (${pinnedList.length})</span>
          <span class="pinned-banner-preview" data-i18n-skip>${this._escapeHtml(pinPreview)}</span>
        </div>
      </div>
    `;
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

    const banner = this._pinnedBanner(pinnedList, messagesById);
    if (banner !== this._renderedPins) {
      this.container.querySelector("#btn-pinned-banner")?.remove();
      inner.insertAdjacentHTML("beforebegin", banner);
      this._renderedPins = banner;
    }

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

    if (this._goTo(state)) return;
    if (this._pendingOlderLoad) {
      this._pendingOlderLoad = false;
      this.container.scrollTop = this.container.scrollHeight - prevScrollHeight + prevScrollTop;
    } else if (isTailAppend && (nearBottom || this._isAutoScrolling)) {
      this.scrollToBottom();
    }
  }

  _quotedSnippetText(quoted) {
    const text = (quoted.parts || []).find(p => p.textContent)?.textContent;
    return text ? text.slice(0, 120) : kindLabel(quoted.parts?.[0]?.kind);
  }

  _renderMessageBubble(msg, isConsecutive, messagesById = new Map(), pinnedList = []) {
    const isOut = msg.isFromSelf;
    const timeStr = clock(msg.sentAt);
    const isPinned = pinnedList.some(p => p.messageId === msg.id);

    // Status icon
    const statusIcon = isOut ? deliveryMark(msg) : "";
    // Nobody has it yet, so there is nothing to react to, answer or pin.
    const unsent = Boolean(msg.outbox);
    const editable = isOut && !msg.deletedAt && (!unsent || msg.outbox.status === "failed" || msg.outbox.status === "waiting");

    const quoted = msg.replyToMessageId ? messagesById.get(msg.replyToMessageId) : null;
    const quotedHtml = quoted ? `
      <div class="chat-bubble-quoted" data-i18n-skip>
        <span class="chat-bubble-quoted-sender">${this._escapeHtml(quoted.isFromSelf ? tr("You") : (quoted.senderName || tr("Contact")))}</span>
        <span class="chat-bubble-quoted-text">${escapeHtml(this._quotedSnippetText(quoted))}</span>
      </div>
    ` : "";

    const partsHtml = msg.deletedAt
      ? `<div class="part-text chat-message-deleted"><i class="bi bi-ban"></i> ${escapeHtml(tr("This message was deleted"))}</div>`
      : (msg.parts || []).map(p => this._renderMessagePart(p, msg.id)).join("");

    let reactionsHtml = "";
    if (msg.reactions && msg.reactions.length > 0) {
      const counts = {}, mine = msg.reactions.find(r => r.identityId === "me")?.reaction;
      for (const r of msg.reactions) {
        counts[r.reaction] = (counts[r.reaction] || 0) + 1;
      }
      reactionsHtml = `
        <div class="chat-bubble-reactions">
          ${Object.entries(counts).map(([emoji, count]) => `
            <button class="reaction-pill ${emoji === mine ? "mine" : ""}" aria-pressed="${emoji === mine}" data-msg-id="${escapeHtml(msg.id)}" data-emoji="${this._escapeHtml(emoji)}">
              <span>${this._escapeHtml(emoji)}</span>
              ${count > 1 ? `<span class="reaction-count">${count}</span>` : ''}
            </button>
          `).join("")}
        </div>
      `;
    }

    return `
      <div class="chat-message-row ${isOut ? 'outgoing' : 'incoming'} ${isConsecutive ? 'consecutive' : ''}" data-msg-id="${escapeHtml(msg.id)}" id="msg-${escapeHtml(msg.id)}">
        <div tabindex="-1" class="chat-bubble ${isOut ? 'outgoing' : 'incoming'} ${isPinned ? 'is-pinned' : ''}">
          ${this._activeIsGroup && !isOut && !isConsecutive && msg.senderName && !/^\+?[\d•\s]+$/.test(msg.senderName) ? `<div class="chat-bubble-sender" data-i18n-skip>${this._escapeHtml(msg.senderName)}</div>` : ''}
          ${isPinned ? `<div class="chat-bubble-pin-badge"><i class="bi bi-pin-angle-fill"></i> ${escapeHtml(tr("Pinned"))}</div>` : ''}

          <div class="chat-bubble-content">
            ${quotedHtml}
            ${partsHtml}
          </div>

          <div class="chat-bubble-meta">
            <span class="chat-bubble-time">${timeStr}</span>
            ${msg.editedAt ? `<span class="chat-bubble-edited" data-i18n="edited">edited</span>` : ''}
            ${statusIcon}
          </div>
          ${isOut ? unsentCard(msg) : ""}

          <!-- Quick Actions Trigger on Hover -->
          <div class="chat-bubble-hover-actions">
            ${ChatStateStore.forwardable(msg)?.text ? `<button class="hover-action-btn btn-copy-msg" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("Copy"))}" aria-label="${escapeHtml(tr("Copy"))}"><i class="bi bi-copy"></i></button>` : ""}
            ${!unsent && ChatStateStore.forwardable(msg) ? `<button class="hover-action-btn btn-forward-msg" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("Forward"))}" aria-label="${escapeHtml(tr("Forward"))}"><i class="bi bi-forward"></i></button>` : ""}
            ${unsent ? "" : `<button class="hover-action-btn btn-quick-react" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("React"))}" aria-label="${escapeHtml(tr("React"))}">😊</button>
            <button class="hover-action-btn btn-reply-msg" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("Reply"))}" aria-label="${escapeHtml(tr("Reply"))}">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="9 17 4 12 9 7"></polyline>
                <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
              </svg>
            </button>
            <button class="hover-action-btn btn-pin-msg" data-msg-id="${escapeHtml(msg.id)}" data-pinned="${isPinned ? '1' : '0'}" title="${escapeHtml(tr(isPinned ? "Unpin" : "Pin"))}" aria-label="${escapeHtml(tr(isPinned ? "Unpin" : "Pin"))}">
              <i class="bi ${isPinned ? 'bi-pin-fill' : 'bi-pin-angle'}"></i>
            </button>`}
            ${editable ? `<button class="hover-action-btn btn-edit-msg" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("Edit"))}" aria-label="${escapeHtml(tr("Edit"))}"><i class="bi bi-pencil"></i></button>` : ""}${msg.outbox?.status !== "sending" ? `<button class="hover-action-btn btn-delete-msg" data-msg-id="${escapeHtml(msg.id)}" title="${escapeHtml(tr("Delete"))}" aria-label="${escapeHtml(tr("Delete"))}"><i class="bi bi-trash"></i></button>` : ''}
          </div>

          ${reactionsHtml}
        </div>
      </div>
    `;
  }

  _renderMessagePart(part, msgId = null) {
    if (part.kind === "text") {
      return `<div class="part-text os-own-text" data-i18n-skip>${this._formatText(part.textContent || "")}</div>`;
    }

    if (part.kind === "unsupported" || part.mediaState === "unsupported") {
      return `<div class="part-unsupported"><i class="bi bi-question-circle"></i> ${this._escapeHtml(part.textContent || tr("This message can't be shown here."))}</div>`;
    }

    const mediaFilename = part.metadata?.mediaPath ? part.metadata.mediaPath.split("/").pop() : null;
    const mediaSrc = part.blobId ? `/api/blobs/${part.blobId}` : (mediaFilename && part.mediaState === "available" ? `/api/chat/media/${encodeURIComponent(mediaFilename)}` : null);
    const thumbSrc = part.metadata?.thumbnailBlobId ? `/api/blobs/${part.metadata.thumbnailBlobId}` : null;
    const expired = part.mediaState === "expired" || part.mediaState === "permanent_failure";
    const downloadable = !mediaSrc && !expired && MEDIA_KINDS.has(part.kind);

    const fetch = this._mediaFetch(msgId);
    const dlHint = !mediaSrc && fetch
      ? `<span class="media-hint" role="status">${escapeHtml(fetch.busy ? tr("Loading…") : fetch.error)}</span>`
      : expired
      ? `<span class="media-hint" data-i18n="Media expired">Media expired</span>`
      : (downloadable ? `<span class="media-hint" data-i18n="Tap to download">Tap to download</span>` : "");

    if (part.kind === "image") {
      return `
        <div class="part-image-card" role="button" tabindex="0" data-msg-thumb="${downloadable ? '1' : ''}">
          ${mediaSrc ? `
            <img class="timeline-media-img" src="${escapeHtml(mediaSrc)}" alt="${escapeHtml(kindName("image"))}" data-img-fallback="next" />
          ` : (thumbSrc ? `
            <div class="timeline-media-thumbwrap">
              <img class="timeline-media-img" src="${escapeHtml(thumbSrc)}" alt="${escapeHtml(kindName("image"))}" />
              <div class="media-dl-badge"><i class="bi bi-download"></i></div>
            </div>
          ` : '')}
          <div class="part-image-placeholder" ${(mediaSrc || thumbSrc) ? 'style="display:none;"' : ''}>
            <i class="bi bi-image"></i>
            <span${part.metadata?.originalFilename ? " data-i18n-skip" : ""}>${this._escapeHtml(part.metadata?.originalFilename || kindName("image"))}</span>
            ${dlHint}
          </div>
          ${part.textContent ? `<div class="part-caption" data-i18n-skip>${this._formatText(part.textContent)}</div>` : ''}
        </div>
      `;
    }

    if (part.kind === "video") {
      return `
        <div class="part-video-card" role="button" tabindex="0" data-msg-thumb="${downloadable ? '1' : ''}">
          ${mediaSrc ? `
            <video class="timeline-media-video" controls preload="metadata" src="${escapeHtml(mediaSrc)}"></video>
          ` : (thumbSrc ? `
            <div class="timeline-media-thumbwrap">
              <img class="timeline-media-img" src="${escapeHtml(thumbSrc)}" alt="${escapeHtml(kindName("video"))}" />
              <div class="media-dl-badge"><i class="bi bi-play-fill"></i></div>
            </div>
          ` : `
            <div class="part-video-placeholder">
              <i class="bi bi-play-circle-fill"></i>
              <span${part.metadata?.originalFilename ? " data-i18n-skip" : ""}>${this._escapeHtml(part.metadata?.originalFilename || kindName("video"))}</span>
              ${dlHint}
            </div>
          `)}
          ${part.textContent ? `<div class="part-caption" data-i18n-skip>${this._formatText(part.textContent)}</div>` : ''}
        </div>
      `;
    }

    if (part.kind === "audio" || part.kind === "voice_note" || part.kind === "voice") {
      return `
        <div class="part-audio-card">
          ${mediaSrc ? `<audio class="timeline-audio" controls preload="none" src="${escapeHtml(mediaSrc)}"></audio>`
            : `<div class="part-audio-placeholder" role="button" tabindex="0"><i class="bi bi-mic-fill"></i><span>${escapeHtml(kindName(part.kind))}</span>${dlHint}</div>`}
          <span class="audio-duration">${voiceSeconds(part) ? `${Math.floor(voiceSeconds(part) / 60)}:${String(Math.floor(voiceSeconds(part) % 60)).padStart(2, '0')}` : ''}</span>
        </div>
      `;
    }

    if (part.kind === "file" || part.kind === "document") {
      return `
        <div class="part-file-card" ${mediaSrc ? "" : 'role="button" tabindex="0"'}>
          <div class="file-icon"><i class="bi bi-file-earmark-text-fill"></i></div>
          <div class="file-info">
            <div class="file-name" data-i18n-skip>${this._escapeHtml(fileNameOf(part))}</div>
            <div class="file-size">${this._formatSize(part.metadata?.size || part.metadata?.fileLength || part.metadata?.fileSize || 0)}${dlHint ? ` · ${dlHint}` : ""}</div>
          </div>
          ${mediaSrc ? `<a href="${escapeHtml(mediaSrc)}" download="${escapeHtml(fileNameOf(part))}" class="file-download-btn" title="Download" data-i18n-title="Download"><i class="bi bi-download"></i></a>` : `<i class="bi bi-download file-download-btn"></i>`}
        </div>
      `;
    }

    if (part.kind === "sticker") {
      return `
        <div class="part-sticker-card">
          ${mediaSrc ? `<img class="timeline-sticker-img" src="${escapeHtml(mediaSrc)}" alt="${escapeHtml(kindName("sticker"))}" />` : `<div class="sticker-fallback">${escapeHtml(kindLabel("sticker"))} ${dlHint}</div>`}
        </div>
      `;
    }

    if (part.kind === "location") {
      const lat = Number(part.metadata?.degreesLatitude);
      const lng = Number(part.metadata?.degreesLongitude);
      const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
      const maps = hasCoords ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}` : null;
      return `
        <div class="part-location-card">
          <div class="location-row">
            <div class="location-icon"><i class="bi bi-geo-alt-fill"></i></div>
            <div class="location-info">
              <div class="location-title" data-i18n-skip>${this._escapeHtml(part.metadata?.name || kindName("location"))}${part.metadata?.isLive ? ` · ${escapeHtml(tr("Live"))}` : ""}</div>
              <div class="location-address" data-i18n-skip>${this._escapeHtml(part.metadata?.address || (hasCoords ? `${lat.toFixed(5)}, ${lng.toFixed(5)}` : ""))}</div>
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
            <div class="contact-name" data-i18n-skip>${this._escapeHtml(part.metadata?.displayName || kindName("contact"))}</div>
            <div class="contact-vcard" data-i18n-skip>${this._escapeHtml(part.metadata?.vcard || '')}</div>
          </div>
        </div>
      `;
    }

    return `<div class="part-unsupported">${escapeHtml(tr("This message can't be shown here."))}</div>`;
  }

  _formatDateSeparator(date) {
    return day(date, { weekday: "long", month: "long", day: "numeric" });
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
}
