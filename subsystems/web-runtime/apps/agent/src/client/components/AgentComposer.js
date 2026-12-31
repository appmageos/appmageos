import { droppedFilePaths } from "@appmage/app-sdk/component";
import { escapeHtml } from "@appmage/app-sdk";
import { fileName, messageWith } from "./attachments.js";

// AgentComposer
// Auto-growing composer for the AI Agent app: Enter-to-send / Shift+Enter-for-newline,
// disabled/loading states while a turn is in flight, and a mic button that records
// audio (MediaRecorder), sends it to AiAgentRpc.transcribeAudio, and fills the composer
// with the transcript. Mic is hidden entirely if the browser has no MediaRecorder/
// getUserMedia support, and disabled (with a tooltip) if the backend reports
// transcription isn't available for the configured provider.
export class AgentComposer {
  constructor(host, callbacks = {}) {
    this.host = host; // OsAgentApp instance
    this.callbacks = callbacks; // { onSend, onTranscribe, onToggleVoiceMode }
    this.container = null;
    this.textarea = null;
    this.sendBtn = null;
    this.micBtn = null;
    this.voiceModeBtn = null;
    this._recording = false;
    this._mediaRecorder = null;
    this._chunks = [];
    this._disabled = false;
    this._sttAvailable = true;
    this._sttRealtimeAvailable = true;
    this._disposed = false;
    this.files = []; // attached, by path
    this.place = null; // the conversation it is written in
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "aga-composer";

    const inner = document.createElement("div");
    inner.className = "aga-composer-container";

    // Full-duplex voice mode, sharing AppBuilder's WebAudioClient and realtime
    // VoiceEngine pipeline with the avatar loop.
    this.voiceModeBtn = document.createElement("button");
    this.voiceModeBtn.type = "button";
    this.voiceModeBtn.className = "aga-voicemode-btn";
    this.voiceModeBtn.title = this.host.t("Start voice conversation");
    this.voiceModeBtn.innerHTML = `<i class="bi bi-soundwave"></i>`;
    this.voiceModeBtn.addEventListener("click", () => this.callbacks.onToggleVoiceMode?.());

    this.micBtn = document.createElement("button");
    this.micBtn.type = "button";
    this.micBtn.className = "aga-mic-btn";
    this.micBtn.title = this.host.t("Voice input");
    this.micBtn.innerHTML = `<i class="bi bi-mic-fill"></i>`;
    this.micBtn.addEventListener("click", () => this._toggleRecording());

    this.textarea = document.createElement("textarea");
    this.textarea.className = "aga-input";
    this.textarea.rows = 1;
    this.textarea.placeholder = this.host.t("Message the assistant…");
    this.textarea.ariaLabel = this.host.t("Message the assistant");
    this.textarea.addEventListener("input", () => { this._autoGrow(); this._syncSendButton(); this._written(); });
    this.textarea.addEventListener("paste", (event) => void this._paste(event));
    this.textarea.addEventListener("keydown", (e) => {
      if (e.isComposing) return; // the key belongs to the word being composed (Tamil, Hindi, Japanese...)
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this._submit();
      } else if (e.key === "Escape") {
        if (this._sending && !this._recording) {
          // Escape stops the running turn (the queue is kept).
          e.preventDefault();
          this.callbacks.onStop?.();
        } else if (this._recording) {
          e.preventDefault();
          this._mediaRecorder?.stop();
        } else if (this.host.voiceModeEnabled) {
          e.preventDefault();
          this.callbacks.onToggleVoiceMode?.();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "v" || e.key === "V")) {
        e.preventDefault();
        this.callbacks.onToggleVoiceMode?.();
      }
    });

    // Local file path attachment (carries paths on local system, uses native OS file picker)
    this.attachBtn = document.createElement("button");
    this.attachBtn.type = "button";
    this.attachBtn.className = "aga-attach-btn";
    this.attachBtn.title = this.host.t("Attach files");
    this.attachBtn.innerHTML = `<i class="bi bi-paperclip"></i>`;

    this.attachBtn.addEventListener("click", async () => {
      const place = this.place;
      this._addTo(place, { files: await this.callbacks.onOpenFileSelector?.() || [] });
    });

    // Drag and drop local file support
    inner.addEventListener("dragover", (e) => {
      e.preventDefault();
      inner.classList.add("drag-over");
    });
    inner.addEventListener("dragleave", () => {
      inner.classList.remove("drag-over");
    });
    inner.addEventListener("drop", (e) => {
      e.preventDefault();
      inner.classList.remove("drag-over");
      // By reference: the agent reads the file where it is (see droppedFilePaths.js).
      const paths = droppedFilePaths(e.dataTransfer);
      if (!paths.length && (e.dataTransfer?.files?.length || 0) > 0) {
        this.callbacks.onNotice?.(this.host.t("Drop files from Files or the desktop to attach them by path."));
        return;
      }
      this._addTo(this.place, { files: paths });
    });

    this.sendBtn = document.createElement("button");
    this.sendBtn.type = "button";
    this.sendBtn.className = "aga-send-btn";
    this.sendBtn.innerHTML = `<i class="bi bi-send-fill"></i>`;
    this.sendBtn.title = this.host.t("Send");
    this.sendBtn.addEventListener("click", () => {
      if (this.sendBtn.classList.contains("stop")) this.callbacks.onStop?.();
      else this._submit();
    });

    // The message box takes the card's full width; its actions sit on a row below
    // (attach at the start; voice, mic, stop all and send at the end).
    this.filesRow = document.createElement("div");
    this.filesRow.className = "aga-files";
    this.filesRow.hidden = true;
    this.filesRow.addEventListener("click", (event) => {
      const path = event.target?.closest?.("[data-remove]")?.dataset.remove;
      if (path === undefined) return;
      this.files = this.files.filter((file) => file !== path);
      this._drawFiles();
      this._written();
      this.textarea.focus?.();
    });
    inner.appendChild(this.filesRow);
    inner.appendChild(this.textarea);
    this.note = document.createElement("div");
    this.note.className = "aga-composer-note";
    this.note.setAttribute?.("role", "status");
    this.note.hidden = true;
    inner.appendChild(this.note);
    const actions = document.createElement("div");
    actions.className = "aga-composer-actions";
    const actionsEnd = document.createElement("div");
    actionsEnd.className = "aga-composer-actions-end";
    actions.appendChild(this.attachBtn);
    actions.appendChild(actionsEnd);
    // The app puts the control box and the context meter between attach and the end buttons.
    this.actionsRow = actions;
    this.actionsEnd = actionsEnd;
    // Stop all -- stop the turn, drop what is queued, stop its sub-agents and jobs.
    this.stopAllBtn = document.createElement("button");
    this.stopAllBtn.type = "button";
    this.stopAllBtn.className = "aga-stop-all-btn";
    this.stopAllBtn.title = this.host.t("Stop all: this turn, queued messages, sub-agents and background jobs");
    this.stopAllBtn.innerHTML = `<i class="bi bi-x-octagon"></i>`;
    this.stopAllBtn.hidden = true;
    this.stopAllBtn.addEventListener("click", () => this.callbacks.onStopAll?.());

    actionsEnd.appendChild(this.voiceModeBtn);
    actionsEnd.appendChild(this.micBtn);
    actionsEnd.appendChild(this.stopAllBtn);
    actionsEnd.appendChild(this.sendBtn);
    inner.appendChild(actions);
    this.container.appendChild(inner);
    parentEl.appendChild(this.container);
  }

  /** What is written in the open conversation (AgentDrafts); `place` is that conversation. */
  setDraft({ place, text, files, notSaved = false }) {
    this.place = place;
    if (this.textarea.value !== text) { this.textarea.value = text; this._autoGrow(); }
    if (this.files.join("\n") !== files.join("\n")) { this.files = [...files]; this._drawFiles(); }
    this._notSaved = notSaved;
    this._drawNote();
    this._syncSendButton();
  }

  /** One plain line under the text: what is written isn't stored, or the settings could not be read. */
  _drawNote() {
    const note = this._notSaved ? "Not saved yet. The Assistant keeps trying."
      : this._settingsProblem ? "The Assistant's settings couldn't be read. Trying again…" : "";
    this.note.hidden = !note;
    this.note.textContent = note ? this.host.t(note) : "";
  }

  _written() { this.callbacks.onWrite?.({ text: this.textarea.value, files: this.files }); }

  /** Adds files or words to the conversation they were chosen, pasted or spoken for, also when another one is open by now. */
  _addTo(place, { text = "", files = [] }) {
    if (this._disposed || (!text && !files.length)) return;
    if (place !== this.place) { this.callbacks.onWriteElsewhere?.(place, { text, files }); return; }
    if (text) this.textarea.value = this.textarea.value ? `${this.textarea.value} ${text}` : text;
    this.files = [...new Set([...this.files, ...files])];
    this._drawFiles();
    this._autoGrow();
    this._syncSendButton();
    this._written();
    this.textarea.focus?.();
  }

  _drawFiles() {
    this.filesRow.hidden = !this.files.length;
    this.filesRow.innerHTML = this.files.map((path) => {
      const name = escapeHtml(fileName(path)), remove = escapeHtml(this.host.t("Remove {{name}}", { name: fileName(path) }));
      return `<span class="aga-file" title="${escapeHtml(path)}"><i class="bi bi-paperclip" aria-hidden="true"></i><span dir="auto" data-i18n-skip>${name}</span><button type="button" data-remove="${escapeHtml(path)}" title="${remove}" aria-label="${remove}"><i class="bi bi-x-lg" aria-hidden="true"></i></button></span>`;
    }).join("");
  }

  /** A pasted picture or copied files are attached. Text is pasted by the box itself. */
  async _paste(event) {
    const data = event.clipboardData, place = this.place;
    const files = [...(data?.types || [])].some((type) => type === "Files" || type.startsWith("image/"));
    if (!files || data.getData("text/plain")) return;
    event.preventDefault();
    const paths = await this.callbacks.onPasteFiles?.() || [];
    if (paths.length) this._addTo(place, { files: paths });
    else this.callbacks.onNotice?.(this.host.t("The picture could not be pasted. Try attaching the file."));
  }

  _voiceSupported() {
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  }

  /** Grows the box with its text up to its CSS max-block-size; only past that does it scroll.
   * The box is border-box, so it needs scrollHeight (content + padding) plus its block borders:
   * the theme's textarea rule gives it a 1px border, and without it every wrapped line was 2px
   * short (clipped, and scrollable). The cap comes from CSS (about six lines). */
  _autoGrow() {
    const box = this.textarea;
    if (!box) return;
    box.style.height = "auto";
    const cs = getComputedStyle(box);
    const cap = parseFloat(cs.maxBlockSize) || 220;
    const borders = (parseFloat(cs.borderBlockStartWidth) || 0) + (parseFloat(cs.borderBlockEndWidth) || 0);
    const needed = box.scrollHeight + borders;
    box.style.height = `${Math.min(cap, Math.max(24, needed))}px`;
    box.style.overflowY = needed > cap + 1 ? "auto" : "hidden";
  }

  /** Enter or the send button. While a turn runs, text joins it (steering) and an
   * empty box does nothing: Enter never stops a turn by accident. */
  _submit() {
    if (this._disabled || this._modelInitializing) return;
    const val = messageWith(String(this.textarea?.value || ""), this.files);
    if (!val) return;
    this.textarea.value = "";
    this.files = [];
    this._drawFiles();
    this._autoGrow();
    this._syncSendButton();
    this._written();
    this.callbacks.onSend?.(val);
  }

  /** While a turn runs the button is Stop when the box is empty and Send (steer) otherwise. */
  _syncSendButton() {
    if (!this.sendBtn) return;
    const stop = !!this._sending && !this.files.length && !String(this.textarea?.value || "").trim();
    this.sendBtn.classList.toggle("stop", stop);
    this.sendBtn.innerHTML = stop ? `<i class="bi bi-stop-fill"></i>` : `<i class="bi bi-send-fill"></i>`;
    this.sendBtn.title = stop ? this.host.t("Stop") : this._sending ? this.host.t("Send: joins the running turn") : this.host.t("Send");
  }

  render(state) {
    this._disabled = !!state.disabled;
    this._settingsProblem = Boolean(state.settingsProblem);
    this._drawNote();
    this._sttAvailable = state.sttAvailable !== false && !this._disabled;
    const voiceMode = state.voiceMode || {
      available: state.sttRealtimeAvailable !== false && !this._disabled,
      missing: state.sttRealtimeAvailable === false ? ["stt-realtime"] : [],
    };
    this._voiceModeAvailable = Boolean(voiceMode.available && state.sttRealtimeAvailable !== false && !this._disabled);
    this._sttRealtimeAvailable = this._voiceModeAvailable;

    // Explicit request: while a local model is genuinely downloading/loading for the turn the
    // user just started, the composer must BLOCK further typing/sending (not silently queue a
    // second message behind it) -- distinct from `disabled` (agent not configured at all) and
    // from ordinary in-flight generation, where queuing a follow-up while typing is intentional
    // and stays unchanged. The Stop button (if a turn is already streaming) still works.
    this._modelInitializing = !!state.modelInitializing;
    this.textarea.disabled = this._disabled || this._modelInitializing;
    if (!this._defaultPlaceholder) this._defaultPlaceholder = this.textarea.placeholder;
    this.textarea.placeholder = this._modelInitializing
      ? this.host.t("Starting the local model…")
      : state.readinessNotice ? this.host.t(state.readinessNotice) // Offline, unreachable
      : this._defaultPlaceholder;
    this.sendBtn.disabled = this._disabled || (this._modelInitializing && !state.sending);
    this._sending = !!state.sending;
    this._syncSendButton();
    if (this.stopAllBtn) this.stopAllBtn.hidden = !this._sending;

    // A voice button that can't work yet stays pressable: pressing it says what voice needs and offers it.
    if (this.micBtn && !this._recording) {
      this.micBtn.disabled = this._disabled || this._transcribing;
      this.micBtn.title = this.host.t(this._sttAvailable ? "Voice input" : "Voice input isn't ready yet. Press to see what it needs.");
      this.micBtn.classList.toggle("not-ready", !this._sttAvailable);
    }

    if (this.voiceModeBtn) {
      this.voiceModeBtn.disabled = this._disabled;
      this.voiceModeBtn.classList.toggle("active", !!state.voiceModeEnabled);
      this.voiceModeBtn.classList.toggle("not-ready", !this._voiceModeAvailable);
      this.voiceModeBtn.title = this.host.t(state.voiceModeEnabled ? "Voice conversation active -- click to end"
        : this._voiceModeAvailable ? "Start voice conversation" : "Voice isn't ready yet. Press to see what it needs.");
    }
  }

  focus() {
    this.textarea?.focus();
  }

  async _toggleRecording() {
    if (this._disposed) return;
    if (this._sttAvailable === false) {
      await this.callbacks.onVoiceNotReady?.();
      return;
    }
    if (this._recording) {
      this._mediaRecorder?.stop();
      return;
    }
    if (this._screenLocked) return;
    const locks = this._locks;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Closed, or the screen was locked while the microphone was opening (also when it is unlocked again by now).
      if (this._disposed || this._locks !== locks) { stream.getTracks().forEach(track => track.stop()); return; }
      this._recordingStream = stream;
      this._chunks = [];
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      this._mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      this._mediaRecorder.addEventListener("dataavailable", (e) => {
        if (e.data && e.data.size > 0) this._chunks.push(e.data);
      });
      this._mediaRecorder.addEventListener("stop", () => {
        stream.getTracks().forEach(t => t.stop());
        this._recordingStream = null;
        if (this._disposed) return;
        this._recording = false;
        this.micBtn.classList.remove("recording");
        this._finishRecording();
      });
      this._mediaRecorder.start();
      this._recordedIn = this.place;
      this._recording = true;
      this.micBtn.classList.add("recording");
      this.micBtn.title = this.host.t("Stop recording");
    } catch (err) {
      this.host.log?.warn?.("Microphone access failed", err);
      this.host.notify?.(this.host.t("Microphone access was denied or unavailable."));
    }
  }

  /** The lock screen: a dictation stops there, and what was said before is written down after unlocking. */
  onSessionLock(locked) {
    if (locked && !this._screenLocked) this._locks = (this._locks || 0) + 1;
    this._screenLocked = Boolean(locked);
    if (!locked) { this._unlocked?.(); this._unlocked = null; this._behindLock = null; return; }
    if (!this._recording) return;
    this._behindLock ||= new Promise((resolve) => { this._unlocked = resolve; });
    this._mediaRecorder?.stop();
  }

  async _finishRecording() {
    if (this._behindLock) await this._behindLock;
    if (this._disposed) return;
    this.micBtn.title = this.host.t("Voice input");
    if (this._chunks.length === 0) return;
    const place = this._recordedIn ?? this.place;
    const blob = new Blob(this._chunks, { type: this._chunks[0]?.type || "audio/webm" });
    this._chunks = [];
    this._transcribing = true;
    this.micBtn.disabled = true;
    this.micBtn.innerHTML = `<i class="bi bi-hourglass-split"></i>`;
    try {
      const transcript = await this.callbacks.onTranscribe?.(blob);
      if (transcript) this._addTo(place, { text: transcript });
    } finally {
      this._transcribing = false;
      this.micBtn.innerHTML = `<i class="bi bi-mic-fill"></i>`;
      this.micBtn.disabled = this._disabled;
    }
  }

  destroy() {
    this._disposed = true;
    if (this._mediaRecorder?.state !== "inactive") { try { this._mediaRecorder?.stop?.(); } catch {} }
    this._recordingStream?.getTracks().forEach(track => track.stop()); this._recordingStream = null;
    this.container?.remove();
  }
}
