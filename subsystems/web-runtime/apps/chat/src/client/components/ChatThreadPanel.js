import { escapeHtml } from "@appmage/app-sdk";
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

    this.container.style.display = "flex";
    const rootMsg = activeMessages.find(m => m.id === activeThreadRootId);

    this.container.innerHTML = `
      <div class="chat-thread-panel-inner">
        <!-- Thread Header -->
        <div class="thread-header">
          <div class="thread-header-title" data-i18n="Thread">Thread</div>
          <button class="thread-close-btn" id="btn-close-thread">✕</button>
        </div>

        <!-- Thread Root Message -->
        ${rootMsg ? `
          <div class="thread-root-box">
            <div class="thread-root-sender">${escapeHtml(rootMsg.senderName || 'Contact')}</div>
            <div class="thread-root-content">${escapeHtml(rootMsg.parts?.[0]?.textContent || '[Attachment]')}</div>
          </div>
        ` : ''}

        <!-- Thread Replies Stream -->
        <div class="thread-replies-stream">
          ${threadMessages.length === 0 ? `
            <div class="thread-replies-empty" data-i18n="No replies yet. Start the thread!">No replies yet. Start the thread!</div>
          ` : threadMessages.map(m => `
            <div class="thread-reply-bubble">
              <div class="thread-reply-sender">${escapeHtml(m.senderName || 'Contact')}</div>
              <div class="thread-reply-text">${escapeHtml(m.parts?.[0]?.textContent || '')}</div>
              <div class="thread-reply-time">${new Date(m.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</div>
            </div>
          `).join("")}
        </div>

        <!-- Thread Composer -->
        <div class="thread-composer-box">
          <input type="text" id="thread-composer-input" placeholder="Reply in thread…" data-i18n-placeholder="Reply in thread…" autocomplete="off" />
          <button class="btn btn-primary thread-send-btn" id="btn-send-thread" data-i18n="Reply">Reply</button>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("#btn-close-thread")?.addEventListener("click", () => {
      this.store.closeRightPanel();
    });

    const sendBtn = this.container.querySelector("#btn-send-thread");
    const input = this.container.querySelector("#thread-composer-input");

    const sendThread = async () => {
      const text = input?.value?.trim();
      if (!text) return;
      if (input) input.value = "";
      await this.store.sendMessage(text, []);
    };

    sendBtn?.addEventListener("click", sendThread);
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        sendThread();
      }
    });
  }
}
