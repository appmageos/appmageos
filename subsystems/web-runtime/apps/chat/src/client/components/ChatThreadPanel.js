import { escapeHtml } from "@appmage/app-sdk";
import { clock, tr } from "../words.js";
/**
 * ChatThreadPanel
 * Right-side sliding panel for replying in a specific thread
 * without navigating away from the main conversation.
 */
export class ChatThreadPanel {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this._written = new Map(); // thread root id -> what is half-written there
  }

  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const { isRightPanelOpen, rightPanelMode, threadMessages, activeThreadRootId, activeMessages } = state;

    if (!isRightPanelOpen || rightPanelMode !== "thread") {
      this.container.innerHTML = "";
      this.container.style.display = "none";
      return;
    }

    // Every message redraws the panel; the box keeps its text, focus and caret.
    const before = this.container.querySelector("#thread-composer-input");
    const caret = before && typeof document !== "undefined" && document.activeElement === before && this._rootId === activeThreadRootId ? [before.selectionStart, before.selectionEnd] : null;
    this._rootId = activeThreadRootId;
    this._conversationId = rootMsgConversation(state);
    const written = this._written?.get(activeThreadRootId);

    this.container.style.display = "flex";
    const rootMsg = activeMessages.find(m => m.id === activeThreadRootId);

    this.container.innerHTML = `
      <div class="chat-thread-panel-inner">
        <!-- Thread Header -->
        <div class="thread-header">
          <div class="thread-header-title" data-i18n="Thread">Thread</div>
          <button class="thread-close-btn" id="btn-close-thread" aria-label="${escapeHtml(tr("Close"))}">✕</button>
        </div>

        <!-- Thread Root Message -->
        ${rootMsg ? `
          <div class="thread-root-box">
            <div class="thread-root-sender" ${rootMsg.senderName ? "data-i18n-skip" : ""}>${escapeHtml(rootMsg.senderName || 'Contact')}</div>
            <div class="thread-root-content" ${rootMsg.parts?.[0]?.textContent ? "data-i18n-skip" : ""}>${escapeHtml(rootMsg.parts?.[0]?.textContent || '[Attachment]')}</div>
          </div>
        ` : ''}

        <!-- Thread Replies Stream -->
        <div class="thread-replies-stream">
          ${threadMessages.length === 0 ? `
            <div class="thread-replies-empty" data-i18n="No replies yet. Start the thread!">No replies yet. Start the thread!</div>
          ` : threadMessages.map(m => `
            <div class="thread-reply-bubble">
              <div class="thread-reply-sender" data-i18n-skip>${escapeHtml(m.isFromSelf ? tr("You") : m.senderName || tr("Contact"))}</div>
              <div class="thread-reply-text" data-i18n-skip>${escapeHtml(m.parts?.[0]?.textContent || '')}</div>
              <div class="thread-reply-time">${clock(m.sentAt)}</div>
            </div>
          `).join("")}
        </div>

        <!-- Thread Composer -->
        ${written?.notice ? `<div class="chat-composer-notice" role="alert">${escapeHtml(written.notice)}</div>` : ""}
        <div class="thread-composer-box">
          <input type="text" id="thread-composer-input" placeholder="Reply in thread…" data-i18n-placeholder="Reply in thread…" autocomplete="off" />
          <button class="btn btn-primary thread-send-btn" id="btn-send-thread" data-i18n="Reply">Reply</button>
        </div>
      </div>
    `;

    this._bindEvents();
    const input = this.container.querySelector("#thread-composer-input");
    if (input && written?.text) input.value = written.text;
    if (input && caret) { input.focus?.(); input.setSelectionRange?.(...caret); }
  }

  _bindEvents() {
    this.container.querySelector("#btn-close-thread")?.addEventListener("click", () => {
      this.store.closeRightPanel();
    });

    const sendBtn = this.container.querySelector("#btn-send-thread");
    const input = this.container.querySelector("#thread-composer-input");

    const rootId = this._rootId, conversationId = this._conversationId;
    input?.addEventListener("input", () => this._written.set(rootId, { text: input.value }));
    const sendThread = () => this._send({ conversationId, rootId, input });

    sendBtn?.addEventListener("click", sendThread);
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        sendThread();
      }
    });
  }

  /** One reply, to the thread and conversation it was written in. What was not stored stays in the box, with the reason. */
  async _send({ conversationId, rootId, input }) {
    const written = this._written.get(rootId), text = (input?.value || "").trim();
    if (!text || !conversationId) return;
    const sendKey = written?.sendKey || globalThis.crypto.randomUUID();
    if (input) input.value = "";
    this._written.delete(rootId);
    let notice = null;
    try {
      const res = await this.store.sendMessage({ conversationId, text, threadRootMessageId: rootId, sendKey });
      if (res?.success === false && !res.outbox) notice = tr(res.error, res.values);
    } catch {
      notice = tr("There was no answer, so this may not have been sent. Press Send again: it never goes twice.");
    }
    if (!notice) return;
    const since = this._written.get(rootId)?.text;
    this._written.set(rootId, { text: since ? `${text} ${since}` : text, notice, sendKey: since ? null : sendKey });
    this.render(this.store.state);
  }
}

const rootMsgConversation = ({ activeMessages, activeThreadRootId, activeConversationId }) => activeMessages.find(m => m.id === activeThreadRootId)?.conversationId || activeConversationId;
