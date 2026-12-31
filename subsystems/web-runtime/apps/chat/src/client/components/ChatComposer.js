import { escapeHtml } from "@appmage/app-sdk";
import { Logger } from "@appmage/app-sdk";
import { droppedFilePaths } from "@appmage/app-sdk/component";
import { VoiceRecorder } from "../VoiceRecorder.js";
import { kindLabel, said, tr } from "../words.js";

/** 65000 -> "1:05" */
const voiceLength = (ms) => { const s = Math.round((ms || 0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/**
 * ChatComposer
 * Bottom input bar for sending messages:
 * - Persistent DOM textarea (never destroyed across store subscriptions)
 * - Capability-aware auto-growing text area
 * - Focus, selection, and IME composition state preservation
 * - Text, files and quoted reply belong to the conversation on screen (ComposeStates, docs/usage.md S8-S10)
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
    this._currentConversationId = null; // the conversation whose text is in the box
    this.voice = new VoiceRecorder(store, () => { this._renderVoice(); this.callbacks.onVoice?.(); });
  }

  mount(parentEl) {
    this.container = parentEl;
    this._buildPersistentDom();
    this._bindEvents();
    this.render(this.store.state);
  }

  destroy() {
    clearTimeout(this._typingTimer); this._typingTimer = null;
    clearInterval(this._voiceClock); this._voiceClock = null;
    this.voice.destroy();
    if (this._boundDocumentClick) document.removeEventListener("click", this._boundDocumentClick);
    this._boundDocumentClick = null;
  }

  _buildPersistentDom() {
    this.container.innerHTML = `
      <div class="chat-composer-box" id="chat-composer-box">
        <!-- Why something was not sent or saved -->
        <div id="chat-composer-notice" class="chat-composer-notice" role="alert" hidden></div>

        <!-- Quoted Reply Banner Container -->
        <div id="chat-reply-banner-container"></div>

        <!-- Attachment Chips Container -->
        <div id="chat-attachment-chips-container"></div>

        <!-- Emoji Picker Panel -->
        <div id="chat-emoji-panel" class="chat-emoji-panel" hidden></div>

        <!-- The voice message being recorded -->
        <div id="chat-voice-bar" class="chat-voice-bar" hidden></div>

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

          <button class="composer-icon-btn" id="btn-voice" title="Record a voice message" data-i18n-title="Record a voice message" aria-label="Record a voice message" data-i18n-aria-label="Record a voice message">
            <i class="bi bi-mic"></i>
          </button>

          <!-- Send Button -->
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
    const { activeConversationId } = state || {};

    const composerBox = this.container.querySelector("#chat-composer-box");
    if (!activeConversationId) {
      this._currentConversationId = null;
      if (composerBox) composerBox.style.display = "none";
      return;
    }
    // Vertical stack: [reply banner][chips][row]. (Was `display:flex` with no
    // direction -> the banner/chips/row laid out side-by-side and squashed
    // the input.)
    if (composerBox) composerBox.style.display = "block";

    this._currentConversationId = activeConversationId;
    // Another chat was opened: the recording stops and waits in the chat it was begun in.
    if (this.voice.status === "recording" && !this._isHere(this.voice.conversationId)) void said(this.voice.finish());
    const { text, files, replyTo, notice } = this.store.compose.of(activeConversationId);
    // Typing keeps the two the same, so the box is touched only when another conversation or another window's text comes.
    const input = this.container.querySelector("#chat-composer-input");
    if (input && input.value !== text) {
      input.value = text;
      this._autoResizeTextarea(input);
    }
    const noticeBox = this.container.querySelector("#chat-composer-notice");
    if (noticeBox) { noticeBox.hidden = !notice; noticeBox.textContent = notice?.text || ""; }
    const quoteAlone = Boolean(replyTo && files.length);
    if (replyTo !== this._shownReply || quoteAlone !== this._quoteAlone) { this._quoteAlone = quoteAlone; this._updateReplyBanner(this._shownReply = replyTo); }
    if (files !== this._shownFiles) this._updateAttachmentChips(this._shownFiles = files);
  }

  _isHere(conversationId) { return this.store.compose.resolve(conversationId) === this.store.compose.resolve(this._currentConversationId); }

  async recordVoice() {
    if (!this._currentConversationId) return { success: false, error: "Open a chat first." };
    return this.voice.start(this._currentConversationId);
  }

  _renderVoice() {
    const bar = this.container?.querySelector("#chat-voice-bar"), button = this.container?.querySelector("#btn-voice");
    if (!bar) return;
    const { status } = this.voice, idle = status === "idle";
    clearInterval(this._voiceClock); this._voiceClock = null;
    bar.hidden = idle;
    if (button) button.disabled = !idle;
    if (idle) { bar.innerHTML = ""; return; }
    const words = { asking: tr("Waiting for the microphone…"), recording: tr("Recording"), saving: tr("Saving…"), unsaved: this.voice.current.problem }[status];
    bar.innerHTML = `
      <span class="voice-dot ${escapeHtml(status)}"></span>
      <span class="voice-words" role="${status === "unsaved" ? "alert" : "status"}">${escapeHtml(words)}</span>
      <span class="voice-time" id="voice-time">${escapeHtml(voiceLength(this.voice.elapsedMs))}</span>
      <button class="btn btn-secondary btn-sm" id="btn-voice-discard" ${status === "saving" ? "disabled" : ""}>${escapeHtml(tr("Throw away"))}</button>
      ${status === "asking" ? "" : `<button class="btn btn-primary btn-sm" id="btn-voice-done" ${status === "saving" ? "disabled" : ""}>${escapeHtml(tr(status === "unsaved" ? "Try again" : "Stop"))}</button>`}`;
    bar.querySelector("#btn-voice-discard")?.addEventListener("click", () => this.voice.discard());
    bar.querySelector("#btn-voice-done")?.addEventListener("click", () => void this.voice.finish().then((res) => { if (this.voice.status === "idle") return said(res); return res; }));
    if (status === "recording") this._voiceClock = setInterval(() => { const time = bar.querySelector("#voice-time"); if (time) time.textContent = voiceLength(this.voice.elapsedMs); }, 500);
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
            <span class="reply-banner-sender" data-i18n-skip>${escapeHtml(replyingToMessage.isFromSelf ? tr("You") : replyingToMessage.senderName || tr("Contact"))}</span>
            <span class="reply-banner-preview" data-i18n-skip>${escapeHtml(replyingToMessage.parts?.find((p) => p.textContent)?.textContent || kindLabel(replyingToMessage.parts?.[0]?.kind))}</span>
            ${this._quoteAlone ? `<span class="reply-banner-hint">${escapeHtml(tr("Only your text answers this message. Files are sent after it, without the quote."))}</span>` : ""}
          </div>
        </div>
        <button class="reply-banner-close" id="btn-cancel-reply" aria-label="${escapeHtml(tr("Cancel"))}">✕</button>
      </div>
    `;

    bannerContainer.querySelector("#btn-cancel-reply")?.addEventListener("click", () => {
      this.store.clearReplyingTo();
    });
  }

  _updateAttachmentChips(files) {
    const chipsContainer = this.container.querySelector("#chat-attachment-chips-container");
    if (!chipsContainer) return;
    if (!files.length) {
      chipsContainer.innerHTML = "";
      return;
    }

    const conversationId = this._currentConversationId;
    chipsContainer.innerHTML = `
      <div class="chat-attachment-chips">
        ${files.map((f, idx) => `
          <div class="attachment-chip">
            ${f.kind === "voice" ? `<i class="bi bi-mic-fill"></i>
            <audio class="voice-draft" controls preload="metadata" src="/api/blobs/${encodeURIComponent(f.blobId)}" aria-label="${escapeHtml(tr("Voice message"))}"></audio>
            <span class="chip-name" data-i18n-skip>${escapeHtml(voiceLength(f.durationMs))}</span>${f.cutOff ? `<span class="chip-note" role="status">${escapeHtml(tr("The recording was cut off here."))}</span>` : ""}` : `<i class="bi bi-file-earmark-fill"></i>
            <span class="chip-name" data-i18n-skip>${escapeHtml(f.name)}</span>`}
            <button class="chip-remove" data-idx="${idx}" aria-label="${escapeHtml(tr("Remove"))}">✕</button>
          </div>
        `).join("")}
      </div>
    `;

    chipsContainer.querySelectorAll(".chip-remove").forEach(btn => {
      btn.addEventListener("click", () => {
        const file = files[parseInt(btn.getAttribute("data-idx"), 10)];
        if (file?.kind === "voice") void this.store.compose.discardVoice(conversationId, file).catch((err) => this.log.warn("A thrown away recording was not deleted", { error: err?.message }));
        else if (file) this.store.compose.removeFile(conversationId, file);
      });
    });
  }

  /** The picker stays open while the person looks elsewhere: the files go to the conversation the button was pressed in. */
  async _attach() {
    const conversationId = this._currentConversationId;
    if (!conversationId || typeof this.callbacks.onPickFiles !== "function") return;
    const picked = await Promise.resolve(this.callbacks.onPickFiles()).catch(err => { this.log.warn("The file picker failed", { error: err?.message }); return null; });
    this._addPaths(conversationId, Array.isArray(picked) ? picked : [picked]);
  }

  _addPaths(conversationId, paths) {
    const files = paths.filter(Boolean).map(filePath => {
      const name = filePath.split("/").pop() || "file";
      return { name, filePath, mimeType: this._guessMimeType(name) };
    });
    if (files.length) this.store.compose.addFiles(conversationId, files);
    return files.length;
  }

  /** A pasted picture or copied files, for the conversation it was pasted in. Text is pasted by the box itself. */
  async _paste(event) {
    const conversationId = this._currentConversationId, data = event.clipboardData;
    const files = [...(data?.types || [])].some((type) => type === "Files" || type.startsWith("image/"));
    if (!conversationId || !files || data.getData("text/plain")) return null;
    event.preventDefault();
    return said(this.store.rpc("ClipboardRpc.read", {}).then((got) => (
      { success: got?.ok !== false && this._addPaths(conversationId, got?.paths || [got?.path]) > 0, error: "The picture could not be pasted. Try attaching the file." })));
  }

  /** Files dropped on this part of the window go to the conversation that was on screen. */
  acceptDrops(element) {
    element.addEventListener("dragover", (event) => {
      if (this._currentConversationId && [...(event.dataTransfer?.types || [])].some((type) => type === "Files" || type === "text/uri-list" || type.startsWith("application/x-appmage-"))) event.preventDefault();
    });
    element.addEventListener("drop", (event) => {
      const conversationId = this._currentConversationId, paths = droppedFilePaths(event.dataTransfer);
      if (!conversationId || (!paths.length && !event.dataTransfer?.files?.length)) return;
      event.preventDefault();
      if (!this._addPaths(conversationId, paths)) void said({ success: false, error: "Drop files from Files or the desktop to attach them." });
    });
  }

  _bindEvents() {
    const input = this.container.querySelector("#chat-composer-input");

    // Auto-grow textarea & debounced draft saving
    input?.addEventListener("input", (e) => {
      this._autoResizeTextarea(input);
      const conversationId = this._currentConversationId;
      if (!conversationId) return;
      this.store.compose.setText(conversationId, e.target.value);

      // Dispatch live typing presence to WhatsApp/remote partner
      this.store.sendTypingPresence(conversationId, true);
      clearTimeout(this._typingTimer);
      this._typingTimer = setTimeout(() => this.store.sendTypingPresence(conversationId, false), 1500);
    });

    input?.addEventListener("paste", (e) => this._paste(e));
    this.acceptDrops(this.container);

    // Enter to send (Shift+Enter for newline)
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this._handleSend();
      }
    });

    // Attach button click (Native OS File Chooser)
    this.container.querySelector("#btn-attach")?.addEventListener("click", () => this._attach());

    this.container.querySelector("#btn-voice")?.addEventListener("click", () => void said(this.recordVoice()));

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

  /** Sends what is in the box to the conversation it was written in: the one on screen, even when another is just being opened. */
  _handleSend() {
    const conversationId = this._currentConversationId;
    if (!conversationId) return null;
    // Send while recording: it stops, and goes with what is written here. Pressed while it is still being saved, it goes after that.
    if (this.voice.status !== "idle" && this._isHere(this.voice.conversationId)) {
      if (!["recording", "saving"].includes(this.voice.status)) return null; // it says itself what it waits for
      return this.voice.finish().then((res) => (res.success ? this.store.sendComposed(conversationId) : this.voice.status === "idle" ? said(res) : res));
    }
    const sending = this.store.sendComposed(conversationId);
    this.render(this.store.state); // the box is empty before a second press can be made
    return sending;
  }
}
