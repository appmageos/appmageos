import { escapeHtml } from "@appmage/app-sdk";
import { Logger } from "@appmage/app-sdk";

/**
 * ChatComposer
 * Bottom input bar for sending messages:
 * - Persistent DOM textarea (never destroyed across store subscriptions)
 * - Capability-aware auto-growing text area
 * - Focus, selection, and IME composition state preservation
 * - Draft autosaving (~500ms debounce)
 * - Reactive quoted reply banner & attachment chips
 * - Instant optimistic send
 */
export class ChatComposer {
  static EMOJIS = [
    "😀","😁","😂","🤣","😊","😍","😘","😗","😎","🤩","🥳","🤔","🤨","😐","😴","😮","😢","😭","😤","😡",
    "👍","👎","👏","🙏","💪","🙌","👌","✌️","🤝","👋","❤️","🧡","💛","💚","💙","💜","🖤","💯","🔥","✨",
    "🎉","🎊","🎁","💐","🌹","⭐","🌟","💫","☀️","🌈","✅","❌","⚠️","❓","❗","💬","📎","📷","🎥","🎤"
  ];

  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this.attachedFiles = [];          // the files of the conversation on screen
    this._filesByConversation = new Map();
    this._draftDebounce = null;
    this._pendingDraft = null;        // { conversationId, text } that the draft timer will store
    this._typedSinceShown = false;
    this._currentConversationId = null;
    this._replyingToMessage = null;
  }

  mount(parentEl) {
    this.container = parentEl;
    this._buildPersistentDom();
    this._bindEvents();
    this.render(this.store.state);
  }

  destroy() {
    this._storePendingDraft(); clearTimeout(this._typingTimer);
    this._draftDebounce = null; this._typingTimer = null;
    if (this._boundDocumentClick) document.removeEventListener("click", this._boundDocumentClick);
    this._boundDocumentClick = null;
  }

  _buildPersistentDom() {
    this.container.innerHTML = `
      <div class="chat-composer-box" id="chat-composer-box">
        <!-- Quoted Reply Banner Container -->
        <div id="chat-reply-banner-container"></div>

        <!-- Attachment Chips Container -->
        <div id="chat-attachment-chips-container"></div>

        <!-- Emoji Picker Panel -->
        <div id="chat-emoji-panel" class="chat-emoji-panel" hidden></div>

        <!-- Main Composer Row -->
        <div class="chat-composer-row">
          <!-- Attachment Menu Trigger -->
          <div class="composer-action-group">
            <button class="composer-icon-btn" id="btn-attach" title="Attach file or media" data-i18n-title="Attach file or media">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
            <input type="file" id="composer-file-input" style="display:none;" multiple />
          </div>

          <!-- Auto-growing Persistent Textarea -->
          <div class="composer-input-wrapper">
            <textarea id="chat-composer-input" rows="1" placeholder="Type a message…" data-i18n-placeholder="Type a message…" autocomplete="off"></textarea>
          </div>

          <!-- Emoji Picker Trigger -->
          <button class="composer-icon-btn" id="btn-emoji" title="Insert Emoji" data-i18n-title="Insert Emoji">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <path d="M8 14s1.5 2 4 2 4-2 4-2"></path>
              <line x1="9" y1="9" x2="9.01" y2="9"></line>
              <line x1="15" y1="9" x2="15.01" y2="9"></line>
            </svg>
          </button>

          <!-- Voice Note / Send Button -->
          <button class="composer-send-btn" id="btn-send-message" title="Send message" data-i18n-title="Send message">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    `;
  }

  render(state) {
    if (!this.container) return;
    const { activeConversationId, replyingToMessage } = state || {};

    const composerBox = this.container.querySelector("#chat-composer-box");
    if (!activeConversationId) {
      if (composerBox) composerBox.style.display = "none";
      return;
    }
    // Vertical stack: [reply banner][chips][row]. (Was `display:flex` with no
    // direction -> the banner/chips/row laid out side-by-side and squashed
    // the input.)
    if (composerBox) composerBox.style.display = "block";

    const input = this.container.querySelector("#chat-composer-input");

    // Only switch text content if active conversation actually changed
    const draft = this.store.state.drafts?.get(activeConversationId);
    if (activeConversationId !== this._currentConversationId) {
      this._storePendingDraft();
      this._currentConversationId = activeConversationId;
      this._typedSinceShown = false;
      this.attachedFiles = this._filesOf(activeConversationId);
      if (input) {
        input.value = draft?.text || "";
        this._autoResizeTextarea(input);
      }
    } else if (input && draft?.text && !input.value && !this._typedSinceShown) {
      // The stored draft arrives after the conversation is shown.
      input.value = draft.text;
      this._autoResizeTextarea(input);
    }

    // Update Reply Banner reactively without touching textarea
    if (replyingToMessage !== this._replyingToMessage) {
      this._replyingToMessage = replyingToMessage;
      this._updateReplyBanner(replyingToMessage);
    }

    // Update Attachment Chips reactively
    this._updateAttachmentChips();
  }

  /** The files waiting in one conversation. They stay there when another one is opened. */
  _filesOf(conversationId) {
    if (!this._filesByConversation.has(conversationId)) this._filesByConversation.set(conversationId, []);
    return this._filesByConversation.get(conversationId);
  }

  /** Keeps what was typed for the conversation it was typed in, whichever is open when it is stored. */
  _keepDraft(conversationId, text) {
    if (!conversationId) return;
    const drafts = this.store.state.drafts;
    drafts?.set(conversationId, { ...drafts.get(conversationId), conversationId, text });
    this._typedSinceShown = true;
    clearTimeout(this._draftDebounce);
    this._pendingDraft = { conversationId, text };
    this._draftDebounce = setTimeout(() => this._storePendingDraft(), 500);
  }

  _storePendingDraft() {
    clearTimeout(this._draftDebounce);
    const pending = this._pendingDraft;
    this._draftDebounce = null; this._pendingDraft = null;
    if (!pending) return;
    this.store.rpc("ChatRpc.saveDraft", pending)
      .catch((error) => this.log.warn("A draft was not stored", { error: error?.message }));
  }

  _updateReplyBanner(replyingToMessage) {
    const bannerContainer = this.container.querySelector("#chat-reply-banner-container");
    if (!bannerContainer) return;

    if (!replyingToMessage) {
      bannerContainer.innerHTML = "";
      return;
    }

    bannerContainer.innerHTML = `
      <div class="chat-reply-banner">
        <div class="reply-banner-left">
          <i class="bi bi-reply-fill"></i>
          <div class="reply-banner-text">
            <span class="reply-banner-sender">${escapeHtml(replyingToMessage.senderName || 'Contact')}</span>
            <span class="reply-banner-preview">${escapeHtml(replyingToMessage.parts?.[0]?.textContent || '[Attachment]')}</span>
          </div>
        </div>
        <button class="reply-banner-close" id="btn-cancel-reply">✕</button>
      </div>
    `;

    bannerContainer.querySelector("#btn-cancel-reply")?.addEventListener("click", () => {
      this.store.clearReplyingTo();
    });
  }

  _updateAttachmentChips() {
    const chipsContainer = this.container.querySelector("#chat-attachment-chips-container");
    if (!chipsContainer) return;

    if (this.attachedFiles.length === 0) {
      chipsContainer.innerHTML = "";
      return;
    }

    chipsContainer.innerHTML = `
      <div class="chat-attachment-chips">
        ${this.attachedFiles.map((f, idx) => `
          <div class="attachment-chip">
            <i class="bi bi-file-earmark-fill"></i>
            <span class="chip-name">${escapeHtml(f.name)}</span>
            <button class="chip-remove" data-idx="${idx}">✕</button>
          </div>
        `).join("")}
      </div>
    `;

    chipsContainer.querySelectorAll(".chip-remove").forEach(btn => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.getAttribute("data-idx"), 10);
        if (!isNaN(idx)) {
          this.attachedFiles.splice(idx, 1);
          this._updateAttachmentChips();
        }
      });
    });
  }

  _bindEvents() {
    const input = this.container.querySelector("#chat-composer-input");
    const fileInput = this.container.querySelector("#composer-file-input");

    // Auto-grow textarea & debounced draft saving
    input?.addEventListener("input", (e) => {
      this._autoResizeTextarea(input);
      const text = e.target.value;

      // Dispatch live typing presence to WhatsApp/remote partner
      if (this.store.sendTypingPresence) {
        this.store.sendTypingPresence(true);
        if (this._typingTimer) clearTimeout(this._typingTimer);
        this._typingTimer = setTimeout(() => {
          this.store.sendTypingPresence(false);
        }, 1500);
      }

      this._keepDraft(this._currentConversationId, text);
    });

    // Enter to send (Shift+Enter for newline)
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this._handleSend();
      }
    });

    // Attach button click (Native OS File Chooser)
    this.container.querySelector("#btn-attach")?.addEventListener("click", async () => {
      if (typeof this.callbacks.onPickFiles === "function") {
        // Another conversation may be open when the person has chosen.
        const conversationId = this._currentConversationId;
        try {
          const result = await this.callbacks.onPickFiles();
          if (result) {
            const paths = Array.isArray(result) ? result : [result];
            for (const filePath of paths) {
              if (!filePath) continue;
              const name = filePath.split("/").pop() || "file";
              this._filesOf(conversationId).push({
                name,
                filePath,
                mimeType: this._guessMimeType(name)
              });
            }
            this._updateAttachmentChips();
          }
        } catch (err) {
          this.log.warn("onPickFiles failed:", err);
        }
      } else {
        fileInput?.click();
      }
    });

    // Web File input fallback
    fileInput?.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      const conversationId = this._currentConversationId;
      for (const file of files) {
        const dataUrl = await this._readFileAsDataUrl(file);
        this._filesOf(conversationId).push({
          name: file.name,
          size: file.size,
          mimeType: file.type || this._guessMimeType(file.name),
          dataUrl
        });
      }
      this._updateAttachmentChips();
    });

    // Emoji picker
    const panel = this.container.querySelector("#chat-emoji-panel");
    const insertEmoji = (emoji) => {
      if (!input) return;
      const pos = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, pos) + emoji + input.value.slice(input.selectionEnd ?? pos);
      input.focus();
      const np = pos + emoji.length;
      input.setSelectionRange(np, np);
      this._autoResizeTextarea(input);
      input.dispatchEvent(new Event("input"));
    };
    this.container.querySelector("#btn-emoji")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!panel) return;
      if (panel.hidden) {
        if (!panel.dataset.built) {
          panel.innerHTML = ChatComposer.EMOJIS.map(em => `<button type="button" class="emoji-cell">${escapeHtml(em)}</button>`).join("");
          panel.dataset.built = "1";
          panel.addEventListener("click", (ev) => {
            const b = ev.target.closest(".emoji-cell");
            if (b) { insertEmoji(b.textContent); }
          });
        }
        panel.hidden = false;
      } else {
        panel.hidden = true;
      }
    });
    this._boundDocumentClick = (e) => {
      if (panel && !panel.hidden && !panel.contains(e.target) && e.target.id !== "btn-emoji" && !e.target.closest("#btn-emoji")) {
        panel.hidden = true;
      }
    };
    document.addEventListener("click", this._boundDocumentClick);

    // Send button click
    this.container.querySelector("#btn-send-message")?.addEventListener("click", () => {
      this._handleSend();
    });
  }

  _autoResizeTextarea(el) {
    if (!el) return;
    el.style.height = "auto";
    // 20px line-height + 14px vertical padding = 34px for one line; cap at
    // ~6 lines (matches the CSS max-height).
    const next = Math.min(Math.max(el.scrollHeight, 34), 120);
    el.style.height = `${next}px`;
  }

  _readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Unable to read attachment"));
      reader.readAsDataURL(file);
    });
  }

  _guessMimeType(filename = "") {
    const ext = filename.split(".").pop()?.toLowerCase();
    switch (ext) {
      case "png": return "image/png";
      case "jpg": case "jpeg": return "image/jpeg";
      case "gif": return "image/gif";
      case "webp": return "image/webp";
      case "svg": return "image/svg+xml";
      case "mp4": return "video/mp4";
      case "webm": return "video/webm";
      case "mp3": return "audio/mpeg";
      case "ogg": case "opus": return "audio/ogg";
      case "wav": return "audio/wav";
      case "pdf": return "application/pdf";
      case "txt": return "text/plain";
      case "json": return "application/json";
      case "md": return "text/markdown";
      case "zip": return "application/zip";
      default: return "application/octet-stream";
    }
  }

  async _handleSend() {
    const input = this.container.querySelector("#chat-composer-input");
    const text = input?.value?.trim() || "";

    if (!text && this.attachedFiles.length === 0) return;

    const mediaList = [];
    for (const f of this.attachedFiles) {
      mediaList.push({
        filename: f.name,
        filePath: f.filePath || null,
        dataUrl: f.dataUrl || null,
        size: f.size || 0,
        mimeType: f.mimeType || this._guessMimeType(f.name),
        kind: (f.mimeType || "").startsWith("image/") ? "image" : ((f.mimeType || "").startsWith("video/") ? "video" : ((f.mimeType || "").startsWith("audio/") ? "audio" : "document"))
      });
    }

    if (input) {
      input.value = "";
      this._autoResizeTextarea(input);
    }
    // Sending ends the draft; the service removes the stored one with the message.
    const conversationId = this._currentConversationId;
    clearTimeout(this._draftDebounce);
    this._draftDebounce = null; this._pendingDraft = null; this._typedSinceShown = true;
    this.store.state.drafts?.delete(conversationId);
    this._filesByConversation.delete(conversationId);
    this.attachedFiles = this._filesOf(conversationId);
    this._updateAttachmentChips();

    await this.store.sendMessage(text, mediaList);
  }
}
