import { privateReadWords, workflowReadWords } from "./privateReadWords.js";
import { shownFromActivity, shownItemsHtml } from "./shownItems.js";
import { approveText, denyText, FILES_CHANGED, UNCHECKED_DESCRIPTION } from "./planApproval.js";
import { callOutcomeHtml, normalizeOutcome } from "./callOutcomeCard.js";
import { sourcesFromActivity, sourcesHtml } from "./citations.js";
import { Logger, escapeHtml, fieldOwnsKey, loadUntrustedRenderer, renderUntrusted } from "@appmage/app-sdk";
import { groupCounts, groupState, isSubAgentReport, steersShownInline, traceSegments, wakeOf } from "./toolTrace.js";
import { loadProblemHtml } from "./loadProblem.js";
import { messageHtml } from "./attachments.js";

// AgentMessageTimeline
// Renders the AI Agent app's conversation feed: assistant replies as markdown (always through
// the client core's renderUntrusted), per-message timestamps (shown on hover), copy/regenerate
// affordances on assistant turns, a typing/streaming indicator, pendingApproval cards
// (data contract owned by AIAgentService/AgentToolLoop -- rendering only), an empty
// state, and scroll-to-bottom behavior. Mirrors the mount(parentEl)/render(state)
// component pattern used by chat/ChatMessageTimeline.js.
function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

function loadStylesheet(href) {
  if (document.querySelector(`link[href="${href}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

/** highlight.js (vendored, see vendor/highlight.js's own header comment) -- code
 * syntax highlighting in assistant replies. Same lazy-load-once pattern as
 * the markdown renderer; the theme CSS loads alongside it since it's useless without. */
async function ensureHljs() {
  if (window.hljs) return window.hljs;
  loadStylesheet(new URL("../vendor/highlight-theme.css", import.meta.url).href);
  await loadScript(new URL("../vendor/highlight.js", import.meta.url).href);
  return window.hljs;
}

function formatTime(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

// A conversation opened from scratch draws only its newest rows before the first
// paint; the older rows of the page follow right after, without moving what is on screen.
export const FIRST_PAINT_ROWS = 14;

/**
 * Run fn once the next frame has been painted. A plain setTimeout(0) fires before the
 * next frame, so the older rows were drawn (and laid out, 65-83 ms on the VM) before the newest
 * ones were ever shown. A task queued from a frame callback runs after that frame's paint.
 * Returns { cancel }.
 */
export function afterFirstPaint(fn) {
  let frame = null;
  let timer = null;
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
  if (raf) frame = raf(() => { frame = null; timer = setTimeout(fn, 0); });
  else timer = setTimeout(fn, 0);
  return {
    cancel() {
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      if (timer !== null) clearTimeout(timer);
      frame = timer = null;
    },
  };
}

const TOOL_ICONS = {
  run_shell: "bi-terminal-fill",
  read_file: "bi-file-earmark-text",
  write_file: "bi-file-earmark-code",
  delete_file: "bi-trash3",
  list_directory: "bi-folder2-open",
  search_files: "bi-search",
  system_info: "bi-cpu-fill",
  os_cfg_list_rpc_methods: "bi-sliders",
  os_cfg_get_settings: "bi-gear-fill",
  os_cfg_save_settings: "bi-floppy-fill",
  avatar_control: "bi-person-bounding-box",
  voice_control: "bi-mic-fill",
  app_launch: "bi-grid-fill",
  default: "bi-gear",
};

const TOOL_RISK = { write_file: "local-write", edit_file: "local-write", projects_write: "local-write", delete_file: "destructive", run_privileged: "privileged" };
export function toolRisk(toolName) { return TOOL_RISK[toolName] || null; }

const EMPTY_STARTERS = [
  { icon: "bi-folder2-open", text: "Tidy up my Downloads folder" },
  { icon: "bi-hdd", text: "What is using my disk space?" },
  { icon: "bi-globe2", text: "Read a web page and summarize it for me" },
  { icon: "bi-sliders", text: "Change my wallpaper to something calm" },
];

export const passwordApproval = name => name === "secret_fill" || name === "secret_generate";
export const passwordApprovalHint = host => host.t("For automatic fills, enable “Use saved passwords” in your permission profile and select Auto.");

export class AgentMessageTimeline {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(host, callbacks = {}) {
    this.host = host; // OsAgentApp instance (for this.t/this.log/rpc access)
    this.callbacks = callbacks; // { onRegenerate, onApprove, onDeny, onContinue, onSpeak, onToggleVoiceMode, onSetVoiceMuted, onInterruptVoice }
    this.container = null;
    this.scrollBtn = null;
    this._pinnedToBottom = true;
    this._rendererReady = false;
    this._nodeById = new Map();
    this._signatureById = new Map();
    this._emptyStateNode = null;
    this._emptyStateKind = null;
    this._hljs = null;
    this._expandedTools = new Set();
    this._embeddedVoiceNode = null;
    this._lastState = null;
    loadUntrustedRenderer().then(() => { if (!this._disposed) { this._rendererReady = true; this._rerenderMarkdownAssistantBubbles(); } }).catch(() => { this._rendererReady = false; });
    ensureHljs().then(h => { if (!this._disposed) { this._hljs = h; this._rerenderMarkdownAssistantBubbles(); } }).catch(() => { this._hljs = null; });
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "aga-messages";
    this.container.tabIndex = 0;
    this.container.setAttribute?.("role", "log");
    this.container.setAttribute?.("aria-label", this.host.t("Conversation"));
    parentEl.appendChild(this.container);
    // A link or file the Assistant showed on the voice card opens from here too.
    this.container.addEventListener("click", (e) => {
      const btn = e.target?.closest?.(".aga-shown-open");
      if (!btn) return;
      const target = btn.dataset.target;
      const call = btn.dataset.kind === "link" ? ["DesktopAppRegistryRpc.openUrl", { url: target }] : ["DesktopAppRegistryRpc.openFile", { filePath: target }];
      Promise.resolve(this.host.rpc?.(...call)).catch((err) => this._didNotWork("Opening it failed", err));
    });

    this.scrollBtn = document.createElement("button");
    this.scrollBtn.className = "aga-scroll-bottom";
    this.scrollBtn.type = "button";
    this.scrollBtn.innerHTML = `<i class="bi bi-arrow-down"></i>`;
    this.scrollBtn.style.display = "none";
    this.scrollBtn.addEventListener("click", () => this.scrollToBottom(true));
    parentEl.appendChild(this.scrollBtn);

    this.container.addEventListener("scroll", () => {
      const { scrollTop, scrollHeight, clientHeight } = this.container;
      this._pinnedToBottom = scrollHeight - (scrollTop + clientHeight) < 80;
      this.scrollBtn.style.display = this._pinnedToBottom ? "none" : "flex";
      // Near the top, the next older page loads (the app keeps the view anchored).
      if (scrollTop < 400 && this._lastState?.historyHasMore) this.callbacks.onNeedOlder?.();
    });
  }

  scrollToBottom(force = false) {
    if (!this.container) return;
    if (force || this._pinnedToBottom) {
      this.container.scrollTop = this.container.scrollHeight;
      this._pinnedToBottom = true;
      if (this.scrollBtn) this.scrollBtn.style.display = "none";
    }
  }

  /** Scrolls a specific message into view and briefly highlights it -- used when the
   * sidebar's search overlay jumps to a specific matched message (see OsAgentApp.
   * switchThread's messageIndex handling). */
  highlightMessage(messageId) {
    if (!this._nodeById.has(messageId) && this._restTimer) { this._cancelRest(); this._drawRest(); }
    const node = this._nodeById.get(messageId);
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "center" });
    node.classList.add("aga-row-highlight");
    clearTimeout(node._highlightTimer);
    node._highlightTimer = setTimeout(() => node.classList.remove("aga-row-highlight"), 2000);
  }

  /** Cheap string capturing everything a message's rendered markup depends on --
   * used to skip re-rendering a row whose signature hasn't changed since last time. */
  _signatureFor(msg) {
    if (msg.role === "approval") {
      return `approval|${msg.approval?.toolName}|${msg.approval?.description}|${msg.resolved || ""}`;
    }
    if (msg.role === "voice_session") {
      const exCount = (msg.exchanges || []).length;
      const lastEx = msg.exchanges?.[exCount - 1]?.content || "";
      const lastRole = msg.exchanges?.[exCount - 1]?.role || "";
      const toolSig = (msg.exchanges || []).flatMap(e => (e.toolActivity || []).map(t => (t.kind ? `${t.kind}:${String(t.content || "").length}` : `${t.callId || ""}:${t.outcome || "running"}`))).join(",");
      return `voice_session|${msg.id}|${msg.sessionActive ? 1 : 0}|${exCount}|${lastRole}|${lastEx}|${toolSig}|${msg.timestamp || ""}`;
    }
    const toolSig = (msg.toolActivity || []).map((t) => (t.kind ? `${t.kind}:${String(t.content || "").length}` : `${t.callId || ""}:${t.outcome || "running"}`)).join(",");
    const isLatest = this._isLatestAssistantMessage(msg) ? 1 : 0;
    const modelStatusSig = msg.modelStatus ? `${msg.modelStatus.phase}:${msg.modelStatus.kind}:${msg.modelStatus.percent ?? ""}` : "";
    return `${msg.role}|${msg.content}|${msg.pending ? 1 : 0}|${msg.queued ? 1 : 0}|${msg.steered ? 1 : msg.steering ? 2 : 0}|${msg.timestamp || ""}|${toolSig}|${msg.error ? 1 : 0}|${msg.stopped ? 1 : 0}|${msg.iterationLimitReached ? 1 : 0}|${isLatest}|${modelStatusSig}|${this.callbacks?.isReading?.(msg) ? 1 : 0}`;
  }

  /** The latest assistant reply of the current turn: worked out once per render (it used to
   * scan the whole list for every message -- O(n^2) per streamed token on a long thread). */
  _latestAssistantIdOf(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant") return m.id;
      if ((m.role === "user" && !m.steered && !m.steering) || m.role === "voice_session") return null;
    }
    return null;
  }

  _isLatestAssistantMessage(msg) {
    if (!msg || msg.role !== "assistant") return false;
    if (this._latestAssistantId === undefined) this._latestAssistantId = this._latestAssistantIdOf(this._lastState?.messages || []);
    return msg.id === this._latestAssistantId;
  }

  render(state) {
    if (!this.container) return;
    this._lastState = state;
    const { messages = [], agentName } = state;
    this._latestAssistantId = this._latestAssistantIdOf(messages);
    this._lastAgentName = agentName;

    // A conversation that could not be loaded never looks like an empty or a new one.
    const wantEmptyKind = state.disabled ? "disabled" : messages.length ? null : state.historyProblem ? "problem" : "empty";
    if (wantEmptyKind) {
      if (this._nodeById.size) {
        this.container.innerHTML = "";
        this._nodeById.clear();
        this._signatureById.clear();
      }
      if (this._emptyStateKind !== wantEmptyKind) {
        this._emptyStateNode?.remove();
        this._emptyStateNode = wantEmptyKind === "disabled" ? this._buildDisabledState()
          : wantEmptyKind === "problem" ? this._buildLoadProblem("This conversation couldn't be loaded. It's still saved.", "whole") : this._buildEmptyState(state);
        this._emptyStateKind = wantEmptyKind;
        this.container.appendChild(this._emptyStateNode);
      }
      this._problemRow?.remove(); this._problemRow = null;
      this._renderEmbeddedVoice(state);
      return;
    }
    if (this._emptyStateNode) {
      this._emptyStateNode.remove();
      this._emptyStateNode = null;
      this._emptyStateKind = null;
    }

    // Messages are here, but not the ones before them.
    if (!state.historyProblem) { this._problemRow?.remove(); this._problemRow = null; }
    else if (!this._problemRow) this.container.prepend(this._problemRow = this._buildLoadProblem("Earlier messages couldn't be loaded. They're still saved."));
    const seenIds = new Set();
    let prevNode = this._problemRow || null;
    // A steer already drawn inside its turn's trace is not drawn again on its own.
    const inlineSteers = steersShownInline(messages);
    this._cancelRest();
    let drawn = messages;
    if (!state.keepScroll) {
      const missing = messages.reduce((n, msg) => n + (this._nodeById.has(msg.id) ? 0 : 1), 0);
      if (missing > FIRST_PAINT_ROWS) {
        drawn = messages.slice(-FIRST_PAINT_ROWS);
        this._restTimer = afterFirstPaint(() => this._drawRest());
      }
    }
    for (const msg of drawn) {
      if (inlineSteers.has(msg.id)) continue;
      seenIds.add(msg.id);
      const signature = this._signatureFor(msg);
      let node = this._nodeById.get(msg.id);
      const isApproval = msg.role === "approval";
      const isVoiceSession = msg.role === "voice_session";
      const currentKind = node?.dataset?.kind;
      const targetKind = isApproval ? "approval" : isVoiceSession ? "voice_session" : "message";
      if (!node || currentKind !== targetKind) {
        if (node) node.remove();
        if (isApproval) node = this._renderApprovalCard(msg);
        else if (isVoiceSession) node = this._renderVoiceSession(msg, agentName);
        else node = this._renderMessage(msg, agentName);
        if (node) {
          node.dataset.kind = targetKind;
          this._nodeById.set(msg.id, node);
        }
      } else if (this._signatureById.get(msg.id) !== signature) {
        if (isApproval) this._updateApprovalCard(node, msg);
        else if (isVoiceSession) this._updateVoiceSession(node, msg, agentName);
        else this._updateMessage(node, msg, agentName);
      }
      this._signatureById.set(msg.id, signature);

      const needsMove = prevNode ? node.previousElementSibling !== prevNode : node !== this.container.firstElementChild;
      if (needsMove) {
        this.container.insertBefore(node, prevNode ? prevNode.nextElementSibling : this.container.firstElementChild);
      }
      prevNode = node;
    }

    for (const [id, node] of this._nodeById) {
      if (!seenIds.has(id)) {
        node.remove();
        this._nodeById.delete(id);
        this._signatureById.delete(id);
      }
    }

    this._renderEmbeddedVoice(state);
    if (!state.keepScroll) this.scrollToBottom();
  }

  _cancelRest() {
    this._restTimer?.cancel();
    this._restTimer = null;
  }

  /** The older rows of a just-opened conversation, after its first paint; the rows on
   * screen stay where they are (pinned to the bottom, or at the same distance from it). */
  _drawRest() {
    this._restTimer = null;
    if (!this.container || !this._lastState) return;
    const fromBottom = this.container.scrollHeight - this.container.scrollTop;
    this.render({ ...this._lastState, keepScroll: true });
    if (this._pinnedToBottom) this.scrollToBottom(true);
    else this.container.scrollTop = this.container.scrollHeight - fromBottom;
  }

  _renderEmbeddedVoice(state) {
    if (!state.voiceModeEnabled) {
      if (this._embeddedVoiceNode) {
        this._embeddedVoiceNode.remove();
        this._embeddedVoiceNode = null;
      }
      return;
    }

    if (!this._embeddedVoiceNode) {
      this._embeddedVoiceNode = document.createElement("div");
      this._embeddedVoiceNode.className = "aga-embedded-voice";
      this.container.appendChild(this._embeddedVoiceNode);
    } else if (this._embeddedVoiceNode.parentElement !== this.container) {
      this.container.appendChild(this._embeddedVoiceNode);
    }

    const status = state.voiceStatus || "listening";
    const statusText = status === "connecting" ? this.host.t("Connecting...")
      : status === "speaking" ? this.host.t("Speaking...")
      : status === "processing" ? this.host.t("Thinking...")
      : state.voiceMuted ? this.host.t("Muted")
      : this.host.t("Listening...");

    const icon = status === "speaking" ? "bi-soundwave"
      : status === "processing" ? "bi-cpu-fill"
      : state.voiceMuted ? "bi-mic-mute-fill"
      : "bi-mic-fill";

    const orbClass = `aga-voice-orb-btn ${status}${state.voiceMuted ? " muted" : ""}`;

    // First-time-trigger UX: on a fresh machine, the very first wake word/voice-mode start
    // can trigger a real, multi-minute STT/TTS model download (see CustomRealtimeVoiceEngine's
    // onStatus wiring, forwarded here as state.voiceModelStatus) -- shown in place of the
    // generic "Connecting..." badge instead of a silent wait.
    const modelStatusText = state.voiceModelStatus ? this._formatModelStatus(state.voiceModelStatus) : null;

    this._embeddedVoiceNode.innerHTML = `
      <div class="aga-voice-orb-wrap">
        <div class="aga-voice-orb-ring"></div>
        <button type="button" class="${orbClass}" title="${escapeHtml(this.host.t("Tap to interrupt speech"))}">
          <i class="bi ${icon}"></i>
        </button>
      </div>

      <div class="aga-voice-status-wrap">
        <div class="aga-voice-status-badge">
          <i class="bi ${modelStatusText ? "bi-download" : icon}"></i>
          <span>${escapeHtml(modelStatusText || statusText)}</span>
        </div>
        <div class="aga-voice-hint">${escapeHtml(modelStatusText ? this.host.t("One-time setup -- this will be instant next time") : state.voiceSoundOff ? this.host.t("Sound is off") : this.host.t("Speak naturally or tap interrupt anytime"))}</div>
      </div>

      <div class="aga-voice-waveform">
        <span style="height:6px;"></span>
        <span style="height:12px;"></span>
        <span style="height:18px;"></span>
        <span style="height:10px;"></span>
        <span style="height:5px;"></span>
      </div>

      <div class="aga-voice-actions">
        <button type="button" class="aga-voice-btn aga-voice-mute-btn ${state.voiceMuted ? "active" : ""}" title="${escapeHtml(this.host.t(state.voiceMuted ? "Unmute Microphone" : "Mute Microphone"))}">
          <i class="bi ${state.voiceMuted ? "bi-mic-mute-fill" : "bi-mic-fill"}"></i>
        </button>
        <button type="button" class="aga-voice-btn aga-voice-interrupt-btn" title="${escapeHtml(this.host.t("Interrupt / Pause"))}">
          <i class="bi bi-pause-fill"></i>
        </button>
        <button type="button" class="aga-voice-btn danger aga-voice-end-btn" title="${escapeHtml(this.host.t("End Voice Conversation (Esc)"))}">
          <i class="bi bi-telephone-x-fill"></i>
        </button>
      </div>
    `;

    this._embeddedVoiceNode.querySelector(".aga-voice-orb-btn")?.addEventListener("click", () => this.callbacks.onInterruptVoice?.());
    this._embeddedVoiceNode.querySelector(".aga-voice-mute-btn")?.addEventListener("click", () => this.callbacks.onSetVoiceMuted?.(!state.voiceMuted));
    this._embeddedVoiceNode.querySelector(".aga-voice-interrupt-btn")?.addEventListener("click", () => this.callbacks.onInterruptVoice?.());
    this._embeddedVoiceNode.querySelector(".aga-voice-end-btn")?.addEventListener("click", () => this.callbacks.onToggleVoiceMode?.());
  }

  updateVoiceWaveform(rms) {
    if (!this._embeddedVoiceNode) return;
    const bars = this._embeddedVoiceNode.querySelectorAll(".aga-voice-waveform span");
    if (!bars || !bars.length) return;
    const level = Math.min(1, Math.max(0, Number(rms) || 0));
    const heights = [
      Math.max(4, Math.round(5 + level * 16)),
      Math.max(6, Math.round(8 + level * 26)),
      Math.max(8, Math.round(12 + level * 32)),
      Math.max(5, Math.round(7 + level * 22)),
      Math.max(4, Math.round(4 + level * 14)),
    ];
    bars.forEach((bar, i) => {
      bar.style.height = `${heights[i] || 4}px`;
    });
  }

  _buildDisabledState() {
    const el = document.createElement("div");
    el.className = "aga-empty";
    el.innerHTML = `
      <i class="bi bi-slash-circle" style="color:var(--bs-secondary-color);font-size:calc(var(--os-text-base) * 2.286);"></i>
      <div class="aga-empty-title">${escapeHtml(this.host.t("The AI agent hasn't been set up yet"))}</div>
      <div class="aga-empty-sub">${escapeHtml(this.host.t("Ask an administrator to enable it in Settings → AI → Agent."))}</div>
      <button type="button" class="aga-empty-settings-btn" style="margin-top:12px;padding:6px 14px;border-radius:var(--os-radius-sm);border:1px solid var(--bs-border-color-translucent);background:var(--bs-secondary-bg);color:var(--bs-body-color);font-size:var(--os-text-xs);font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;">
        <i class="bi bi-gear-fill"></i>
        <span>${escapeHtml(this.host.t("Open Settings"))}</span>
      </button>
    `;
    el.querySelector(".aga-empty-settings-btn")?.addEventListener("click", () => {
      this.host?.rpc?.("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "ai-agent" }).catch((err) => this._didNotWork("Settings did not open", err));
    });
    return el;
  }

  /** What could not be loaded, and Try again. */
  _buildLoadProblem(text, extraClass = "") {
    const el = document.createElement("div");
    el.className = `aga-load-problem ${extraClass}`;
    el.setAttribute("role", "alert");
    el.innerHTML = loadProblemHtml(text, (key) => this.host.t(key));
    el.querySelector("button").addEventListener("click", () => this.callbacks.onTryAgain?.());
    return el;
  }

  /** A calm start. The model is chosen in the row under the message box (it can
   * change at any time), so the old engine grid is gone; a few starters fill the
   * message box (never sent on their own). */
  _buildEmptyState(state) {
    const agentName = state?.agentName;
    const t = (text, vars) => this.host.t(text, vars);
    const el = document.createElement("div");
    el.className = "aga-empty";
    const starters = EMPTY_STARTERS.map((s) => `<button type="button" class="aga-starter" data-text="${escapeHtml(t(s.text))}"><i class="bi ${s.icon}" aria-hidden="true"></i><span>${escapeHtml(t(s.text))}</span></button>`).join("");
    el.innerHTML = `
      <i class="bi bi-robot"></i>
      <div class="aga-empty-title">${escapeHtml(t("Say hello to {{agentName}}", { agentName: agentName || t("your assistant") }))}</div>
      <div class="aga-empty-sub">${escapeHtml(t("Ask a question or give it a task. It can work in your apps, files and terminal, and asks before anything risky."))}</div>
      <div class="aga-starters">${starters}</div>
    `;
    el.querySelectorAll(".aga-starter").forEach((button) => {
      button.addEventListener("click", () => this.callbacks.onStarter?.(button.dataset.text));
    });
    return el;
  }

  _rerenderMarkdownAssistantBubbles() {
    if (!this._rendererReady) return;
    // The whole message is drawn again from what is held of it: its words (which may contain any sign), steps and notes.
    for (const msg of this._lastState?.messages || []) {
      const node = this._nodeById.get(msg.id);
      if (node?.querySelector?.(".aga-bubble.assistant")) this._updateMessage(node, msg, this._lastAgentName);
    }
  }

  _highlightCodeBlocks(bubble) {
    bubble.querySelectorAll("pre code").forEach((block) => {
      if (this._hljs) {
        try { this._hljs.highlightElement(block); } catch {}
      }
      const pre = block.parentElement;
      if (!pre || pre.parentElement?.classList?.contains?.("aga-code-wrapper")) return;
      const wrapper = document.createElement("div");
      wrapper.className = "aga-code-wrapper";
      pre.parentNode.insertBefore(wrapper, pre);

      const langMatch = (block.className || "").match(/language-([a-zA-Z0-9_-]+)/);
      const langName = langMatch ? langMatch[1] : "code";

      const header = document.createElement("div");
      header.className = "aga-code-header";
      header.innerHTML = `
        <span>${escapeHtml(langName)}</span>
        <button type="button" class="aga-code-copy" title="${escapeHtml(this.host.t("Copy code"))}">
          <i class="bi bi-clipboard"></i>
          <span>${escapeHtml(this.host.t("Copy"))}</span>
        </button>
      `;

      const copyBtn = header.querySelector(".aga-code-copy");
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(block.textContent || "");
          copyBtn.innerHTML = `<i class="bi bi-check2"></i> <span>${escapeHtml(this.host.t("Copied!"))}</span>`;
          setTimeout(() => {
            copyBtn.innerHTML = `<i class="bi bi-clipboard"></i> <span>${escapeHtml(this.host.t("Copy"))}</span>`;
          }, 1500);
        } catch (err) { this._didNotWork("The code was not copied", err); }
      });

      wrapper.appendChild(header);
      wrapper.appendChild(pre);
    });
  }

  _renderMessage(msg, agentName) {
    if (msg.role === "compaction") return this._renderCompactionMarker(msg);
    if (wakeOf(msg)) return this._renderWakeMarker(msg);
    const isUser = msg.role === "user";
    const row = document.createElement("div");
    row.className = `aga-row ${isUser ? "user" : "assistant"}`;
    row.dataset.msgId = msg.id;

    const col = document.createElement("div");
    col.className = "aga-col";

    const bubble = document.createElement("div");
    bubble.className = "aga-bubble";
    col.appendChild(bubble);

    const meta = document.createElement("div");
    meta.className = "aga-meta";
    col.appendChild(meta);

    // No avatar icons; who spoke is clear from the layout.
    row.append(col);
    this._fillMessageBody(row, bubble, meta, msg);
    return row;
  }

  /** A trigger, monitor or job woke the Assistant: a marker, not a user bubble. */
  _renderWakeMarker(msg) {
    const wake = wakeOf(msg);
    const row = document.createElement("div");
    row.className = "aga-row aga-wake-row";
    row.dataset.msgId = msg.id;
    const time = msg.timestamp ? new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    row.innerHTML = `<div class="aga-wake-marker" role="note">
      <i class="bi bi-lightning-charge-fill" aria-hidden="true"></i>
      <div class="aga-wake-body">
        <div class="aga-wake-head"><span>${escapeHtml(this.host.t("Woke up"))}</span>${wake.reason ? `<span class="aga-wake-reason" data-i18n-skip>${escapeHtml(wake.reason)}</span>` : ""}${time ? `<span class="aga-wake-time">${escapeHtml(time)}</span>` : ""}</div>
        ${wake.instruction ? `<div class="aga-wake-instruction" dir="auto" data-i18n-skip>${escapeHtml(wake.instruction)}</div>` : ""}
      </div>
    </div>`;
    return row;
  }

  /** Where earlier messages were summarized for the model. They stay visible. */
  _renderCompactionMarker(msg) {
    const row = document.createElement("div");
    row.className = "aga-compaction-marker";
    row.dataset.msgId = msg.id;
    const label = document.createElement("span");
    const text = msg.manual
      ? this.host.t("Compacted: {{count}} earlier messages summarized for the model", { count: msg.summarizedCount ?? "?" })
      : this.host.t("Context full: {{count}} earlier messages summarized for the model", { count: msg.summarizedCount ?? "?" });
    label.textContent = text;
    label.title = this.host.t("The messages above stay here; the Assistant now sees a summary of them.");
    row.appendChild(label);
    return row;
  }

  _updateMessage(row, msg, agentName) {
    if (msg.role === "compaction") return;
    const bubble = row.querySelector(".aga-bubble");
    const meta = row.querySelector(".aga-meta");
    const isUser = msg.role === "user";
    row.className = `aga-row ${isUser ? "user" : "assistant"}`;
    this._fillMessageBody(row, bubble, meta, msg);
  }

  _renderVoiceSession(msg, agentName) {
    const row = document.createElement("div");
    row.className = "aga-row voice-session-row";
    row.dataset.msgId = msg.id;
    row.dataset.kind = "voice_session";


    const col = document.createElement("div");
    col.className = "aga-col";
    col.style.width = "100%";

    const card = document.createElement("div");
    card.className = `aga-voice-session-card ${this._expandedVoiceSessions?.has(msg.id) || msg.sessionActive ? "open" : ""}`;

    const header = document.createElement("div");
    header.className = "aga-voice-session-header";
    header.addEventListener("click", () => {
      if (!this._expandedVoiceSessions) this._expandedVoiceSessions = new Set();
      if (card.classList.contains("open")) {
        card.classList.remove("open");
        this._expandedVoiceSessions.delete(msg.id);
      } else {
        card.classList.add("open");
        this._expandedVoiceSessions.add(msg.id);
      }
    });

    const body = document.createElement("div");
    body.className = "aga-voice-session-body";

    card.append(header, body);
    col.appendChild(card);
    row.append(col);

    this._fillVoiceSession(card, header, body, msg, agentName);
    return row;
  }

  _updateVoiceSession(row, msg, agentName) {
    const card = row.querySelector(".aga-voice-session-card");
    const header = row.querySelector(".aga-voice-session-header");
    const body = row.querySelector(".aga-voice-session-body");
    if (!card || !header || !body) return;
    if (msg.sessionActive || this._expandedVoiceSessions?.has(msg.id)) {
      card.classList.add("open");
    }
    this._fillVoiceSession(card, header, body, msg, agentName);
  }

  _fillVoiceSession(card, header, body, msg, agentName) {
    const exchanges = Array.isArray(msg.exchanges) ? msg.exchanges : [];
    const count = exchanges.length;
    const isLive = Boolean(msg.sessionActive);

    header.innerHTML = `
      <div class="aga-voice-session-icon"><i class="bi bi-soundwave"></i></div>
      <div class="aga-voice-session-title">
        <span>${escapeHtml(this.host.t("Voice Conversation"))}</span>
        <span class="aga-voice-session-badge">${count} ${escapeHtml(this.host.t(count === 1 ? "exchange" : "exchanges"))}</span>
        ${isLive ? `<span class="aga-voice-session-live"><span class="aga-voice-session-live-dot"></span> ${escapeHtml(this.host.t("Live"))}</span>` : ""}
      </div>
      <i class="bi bi-chevron-down aga-voice-session-chevron"></i>
    `;

    body.innerHTML = "";
    if (count === 0 && isLive) {
      const emptyHint = document.createElement("div");
      emptyHint.className = "aga-voice-empty-hint";
      emptyHint.innerHTML = `<span class="aga-typing"><span></span><span></span><span></span></span> <span style="font-size:var(--os-text-xs);color:var(--bs-secondary-color);margin-inline-start:6px;">${escapeHtml(this.host.t("Listening to conversation…"))}</span>`;
      body.appendChild(emptyHint);
    } else {
      for (const ex of exchanges) {
        const item = document.createElement("div");
        item.className = `aga-voice-exchange ${ex.role === "user" ? "user" : "assistant"}`;
        const speakerName = ex.role === "user" ? this.host.t("You") : (agentName || this.host.t("Assistant"));
        const speakerIcon = ex.role === "user" ? "bi-person-fill" : "bi-robot";
        const toolHtml = Array.isArray(ex.toolActivity) && ex.toolActivity.length
          ? this._renderToolActivity(ex.toolActivity, `${msg.id}_${ex.id || "tool"}`)
          : "";
        item.innerHTML = `
          <div class="aga-voice-exchange-speaker"><i class="bi ${speakerIcon}"></i> ${escapeHtml(speakerName)}</div>
          ${toolHtml}
          <div class="aga-voice-exchange-text" data-i18n-skip>${escapeHtml(ex.content || "")}</div>
          ${shownItemsHtml(shownFromActivity(ex.toolActivity), (k) => this.host.t(k))}
        `;
        body.appendChild(item);
      }

      this._wireSteps(body, () => this._fillVoiceSession(card, header, body, msg, agentName));
    }
  }

  /** The steps of a reply open and close by a click, or by Enter or Space on their line. `draw` draws them again. */
  _wireSteps(place, draw) {
    const lines = () => [...place.querySelectorAll(".aga-tool-group-header, .aga-tool-row-header")];
    const keyOf = (line) => line.dataset.toolGroupKey || line.dataset.toolKey;
    for (const line of lines()) {
      const key = keyOf(line);
      if (!key) continue;
      const toggle = (event) => {
        event.stopPropagation();
        this._expandedTools ||= new Set();
        if (!this._expandedTools.delete(key)) this._expandedTools.add(key);
        draw();
      };
      line.addEventListener("click", toggle);
      line.addEventListener("keydown", (event) => {
        if (event.target !== line || fieldOwnsKey(event) || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        toggle(event);
        lines().find((next) => keyOf(next) === key)?.focus(); // the line was drawn anew
      });
    }
  }

  _fillMessageBody(row, bubble, meta, msg) {
    const isUser = msg.role === "user";
    const stateClass = msg.error ? " error" : msg.iterationLimitReached ? " iteration-limit" : msg.stopped ? " stopped" : msg.queued ? " queued" : "";
    bubble.className = `aga-bubble ${isUser ? "user" : "assistant"}${msg.pending ? " pending" : ""}${msg.role === "system" ? " system" : ""}${stateClass}`;

    if (msg.queued) {
      row.classList.add("queued-row");
    } else {
      row.classList.remove("queued-row");
    }

    // What a person wrote stays as it is when the language changes; the labels beside it follow.
    const written = isUser && !(msg.queued || msg.steered || msg.steering);
    if (written) bubble.setAttribute("data-i18n-skip", "");
    else bubble.removeAttribute?.("data-i18n-skip");
    const typingDots = `<span class="aga-typing"><span></span><span></span><span></span></span>`;
    if (isUser && msg.queued) {
      bubble.innerHTML = `
        <div class="aga-queued-header">
          <span class="aga-queued-title"><i class="bi bi-clock-history"></i> ${escapeHtml(this.host.t("Queued Follow-up"))}</span>
          <button type="button" class="aga-queued-cancel-btn" title="${escapeHtml(this.host.t("Cancel queued message"))}">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
        <div class="aga-queued-content" data-i18n-skip>${messageHtml(msg.content, (k, v) => this.host.t(k, v))}</div>
      `;
      bubble.querySelector(".aga-queued-cancel-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onCancelQueued?.(msg.id);
      });
    } else if (isUser && (msg.steered || msg.steering)) {
      // A message sent while the Assistant was working joins that turn at its next step.
      const label = msg.steered ? this.host.t("Steered into the running turn") : this.host.t("Sending to the running turn…");
      bubble.innerHTML = `
        <div class="aga-steer-header"><i class="bi bi-signpost-split"></i> ${escapeHtml(label)}</div>
        <div class="aga-steer-content" data-i18n-skip>${messageHtml(msg.content, (k, v) => this.host.t(k, v))}</div>
      `;
    } else if (msg.pending && !(Array.isArray(msg.toolActivity) && msg.toolActivity.length)) {
      bubble.innerHTML = msg.modelStatus
        ? `<div class="aga-model-status">${escapeHtml(this._formatModelStatus(msg.modelStatus))}</div>${typingDots}`
        : typingDots;
    } else if (msg.role === "system" && msg.qualityNote) {
      bubble.innerHTML = `
        <div class="aga-quality-note-text">${escapeHtml(this._qualityNote(msg))}</div>
        <button type="button" class="aga-quality-note-dismiss-btn">${escapeHtml(this.host.t("Don't show again"))}</button>
      `;
      bubble.querySelector(".aga-quality-note-dismiss-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = this.host.t("Won't show again");
        this.callbacks.onDismissQualityWarning?.(msg.qualityNoteActivity || "chat");
      });
    } else if (isUser && /^\[File: /mu.test(msg.content || "")) {
      bubble.innerHTML = messageHtml(msg.content, (k, v) => this.host.t(k, v));
    } else if (isUser || msg.role === "system") {
      bubble.textContent = msg.content || "";
    } else {
      const badge = msg.error
        ? `<div class="aga-state-badge error"><i class="bi bi-exclamation-triangle-fill"></i>${escapeHtml(this.host.t("Something went wrong"))}</div>`
        : msg.iterationLimitReached
        ? `<div class="aga-state-badge limit"><i class="bi bi-hourglass-split"></i>${escapeHtml(this.host.t("Paused: reached the step limit for this turn"))}</div>`
        : msg.stopped
        ? `<div class="aga-state-badge stopped"><i class="bi bi-stop-circle-fill"></i>${escapeHtml(this.host.t("Stopped"))}</div>`
        : "";
      // Answered by another account because the conversation's own is out of credit.
      const notice = msg.providerNotice
        ? `<div class="aga-state-badge stopped aga-provider-notice"><i class="bi bi-arrow-left-right"></i>${escapeHtml(msg.providerNotice)}</div>`
        : "";
      bubble.innerHTML = badge + notice
        + (Array.isArray(msg.toolActivity) && msg.toolActivity.length ? this._renderToolActivity(msg.toolActivity, msg.id) : "")
        + (normalizeOutcome(msg.callOutcome) ? callOutcomeHtml(msg.callOutcome, (k) => this.host.t(k)) + (msg.callNote ? this._renderMarkdown(msg.callNote) : "") : this._renderMarkdown(msg.content || ""))
        + shownItemsHtml(shownFromActivity(msg.toolActivity), (k) => this.host.t(k))
        + (msg.pending ? "" : sourcesHtml(sourcesFromActivity(msg.toolActivity), (k) => this.host.t(k)))
        + (msg.pending ? "" : this._renderSkipped(msg))
        + (msg.pending ? `<div class="aga-still-working">${typingDots}</div>` : "");
      this._highlightCodeBlocks(bubble);
      // A call's suggested follow-up fills the message box; the person sends it (or not).
      bubble.querySelectorAll(".aga-call-followup").forEach((button) => button.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onStarter?.(button.dataset.followup || "");
      }));
      bubble.querySelector(".aga-skipped-do-now")?.addEventListener("click", (e) => {
        e.stopPropagation();
        e.currentTarget.disabled = true;
        this.callbacks.onDoSkipped?.(this._skippedOf(msg));
      });

      this._wireSteps(bubble, () => this._updateMessage(row, msg, this._lastAgentName));
    }

    meta.innerHTML = "";
    const time = formatTime(msg.timestamp);
    if (time) {
      const timeEl = document.createElement("span");
      timeEl.className = "aga-time";
      timeEl.textContent = time;
      meta.appendChild(timeEl);
    }

    if (msg.isVoice) {
      const voiceIcon = document.createElement("span");
      voiceIcon.className = "aga-meta-voice-indicator";
      voiceIcon.title = this.host.t("Voice transcript");
      voiceIcon.innerHTML = `<i class="bi bi-soundwave" style="font-size:var(--os-text-2xs);color:var(--bs-primary);margin-inline-start:4px;"></i>`;
      meta.appendChild(voiceIcon);
    }

    if (!msg.pending && !isUser && msg.role !== "system" && msg.content) {
      const copyBtn = document.createElement("button");
      copyBtn.className = "aga-meta-btn";
      copyBtn.type = "button";
      copyBtn.title = this.host.t("Copy message");
      copyBtn.innerHTML = `<i class="bi bi-clipboard"></i>`;
      copyBtn.addEventListener("click", () => this._copyMessage(msg, copyBtn));
      meta.appendChild(copyBtn);

      const speakBtn = document.createElement("button");
      speakBtn.className = "aga-meta-btn";
      speakBtn.type = "button";
      const reading = Boolean(this.callbacks?.isReading?.(msg));
      speakBtn.title = this.host.t(reading ? "Stop reading aloud" : "Read aloud");
      speakBtn.ariaPressed = String(reading);
      speakBtn.innerHTML = `<i class="bi ${reading ? "bi-stop-fill" : "bi-volume-up"}" aria-hidden="true"></i>`;
      speakBtn.addEventListener("click", () => this.callbacks.onSpeak?.(msg));
      // A read-only timeline (a sub-agent's conversation) passes no handlers.
      if (this.callbacks.onSpeak) meta.appendChild(speakBtn);

      // Only show Retry / Regenerate and Continue on the latest assistant message to avoid breaking conversation consistency
      const isLatest = this._isLatestAssistantMessage(msg);
      if (isLatest && this.callbacks.onRegenerate && this.callbacks.canRegenerate?.(msg) !== false) {
        const regenBtn = document.createElement("button");
        regenBtn.className = msg.error ? "aga-meta-btn aga-retry-btn" : "aga-meta-btn";
        regenBtn.type = "button";
        regenBtn.title = this.host.t(msg.error ? "Retry" : "Regenerate response");
        regenBtn.innerHTML = msg.error
          ? `<i class="bi bi-arrow-repeat"></i> ${escapeHtml(this.host.t("Retry"))}`
          : `<i class="bi bi-arrow-clockwise"></i>`;
        regenBtn.addEventListener("click", () => this.callbacks.onRegenerate?.(msg));
        meta.appendChild(regenBtn);

        if (msg.iterationLimitReached) {
          const continueBtn = document.createElement("button");
          continueBtn.className = "aga-meta-btn aga-continue-btn";
          continueBtn.type = "button";
          continueBtn.title = this.host.t("Continue");
          continueBtn.innerHTML = `<i class="bi bi-play-fill"></i> ${escapeHtml(this.host.t("Continue"))}`;
          continueBtn.addEventListener("click", () => this.callbacks.onContinue?.(msg));
          meta.appendChild(continueBtn);
        }
      }
    }
  }

  /** First-time-trigger UX: a fresh machine's very first turn (or the first turn needing a
   * bigger model than what's already resident) can take a real, multi-minute local model
   * download -- this turns LocalAiOrchestrator's onStatus progress (see AIAgentService.
   * converse's onModelStatus) into a one-line explanation instead of a silent "..." bubble. */
  /** A one-time setup of the on-device AI, in whole sentences. */
  _formatModelStatus({ phase, percent, kind } = {}) {
    const t = (text, vars) => this.host.t(text, vars), voice = kind === "stt" || kind === "tts";
    if (phase === "downloading") {
      return Number.isFinite(percent)
        ? t(voice ? "Downloading the on-device voice, a one-time setup: {{percent}}%" : "Downloading the on-device AI, a one-time setup: {{percent}}%", { percent: Math.round(percent) })
        : t(voice ? "Downloading the on-device voice, a one-time setup…" : "Downloading the on-device AI, a one-time setup…");
    }
    if (phase === "loading_model") return t(voice ? "Starting the on-device voice…" : "Starting the on-device AI…");
    return t("Preparing local AI model…");
  }

  /** Notes stored before they carried the model's name have it at the start of their English text. */
  _qualityNote({ backendName, content = "" }) {
    const name = backendName || /^(.+) is a lightweight on-device model\./u.exec(content)?.[1];
    return name ? this.host.t("{{name}} is a small on-device model, so its answers may be less good than a larger one's. You can choose another in Settings › AI.", { name }) : content;
  }

  /** The turn's trace, rebuilt into tool groups split by the model's in-between
   * text and by steers -- one group per uninterrupted run of tools (see toolTrace.js). */
  _renderToolActivity(toolActivity, msgId) {
    if (!Array.isArray(toolActivity) || !toolActivity.length) return "";
    return traceSegments(toolActivity).map((segment) => {
      if (segment.type === "tools") return this._renderToolGroup(segment.entries, `${msgId}:${segment.key}`);
      if (segment.type === "steer" && isSubAgentReport(segment.content)) {
        return `<div class="aga-steer-inline"><i class="bi bi-people" aria-hidden="true"></i><span class="aga-steer-inline-label">${escapeHtml(this.host.t("Your helpers reported back"))}</span></div>`;
      }
      if (segment.type === "steer") {
        return `<div class="aga-steer-inline"><i class="bi bi-signpost-split" aria-hidden="true"></i><span class="aga-steer-inline-label">${escapeHtml(this.host.t("You, while it worked"))}</span><span class="aga-steer-inline-text" data-i18n-skip>${escapeHtml(segment.content)}</span></div>`;
      }
      return `<div class="aga-trace-text">${this._renderMarkdown(segment.content)}</div>`;
    }).join("");
  }

  _groupSummary(toolActivity, state) {
    const { total, families } = groupCounts(toolActivity);
    const t = (s) => this.host.t(s);
    const count = (n, one, many) => (n === 1 ? t(one) : t(many).replace("{count}", n));
    const head = state === "running" ? t("Working…") : count(total, "Ran 1 step", "Ran {count} steps");
    const phrases = { files: ["1 file", "{count} files"], commands: ["1 command", "{count} commands"], "web pages": ["1 web page", "{count} web pages"] };
    return { head, detail: families.map(([label, n]) => count(n, ...phrases[label])).join(" · ") };
  }

  _renderToolGroup(toolActivity, groupKey) {
    const msgId = groupKey;
    const state = groupState(toolActivity);
    const isGroupOpen = Boolean(this._expandedTools?.has(groupKey));
    const dotCls = state;
    const summary = this._groupSummary(toolActivity, state);

    const rows = toolActivity.map((entry, idx) => {
      const outcome = entry.outcome || "running";
      const key = `${msgId}:${entry.callId || idx}`;
      const isExpanded = Boolean(this._expandedTools?.has(key));
      const icon = TOOL_ICONS[entry.toolName] || TOOL_ICONS.default;
      const use = entry.passwordUse;
      if (use && Number.isSafeInteger(use.time) && use.time > 0 && use.time <= 8640000000000000) {
        const labels = { filled: this.host.t("Filled"), generated: this.host.t("Saved"),
          denied: this.host.t("Declined"), cancelled: this.host.t("Cancelled") };
        const date = new Date(use.time);
        return `<div class="aga-tool-row"><div class="aga-tool-row-header">
          <i class="bi bi-key aga-tool-icon"></i>
          <span class="aga-tool-name">${escapeHtml(use.account)}</span>
          <span class="aga-tool-desc" data-i18n-skip>${escapeHtml(use.origin)}</span>
          <time datetime="${date.toISOString()}">${escapeHtml(date.toLocaleString())}</time>
          <span class="aga-tool-status-badge">${escapeHtml(Object.hasOwn(labels, use.outcome) ? labels[use.outcome] : this.host.t("Failed"))}</span>
        </div></div>`;
      }
      const statusLabel = this._outcomeWord(outcome);
      const statusCls = `aga-tool-status-badge ${outcome}`;

      const argsStr = entry.args ? (typeof entry.args === "object" ? JSON.stringify(entry.args, null, 2) : String(entry.args)) : "";
      const resultStr = entry.resultSummary || entry.reason || (outcome === "running" ? this.host.t("Executing tool...") : "");
      const whyStr = this._permissionWhy(entry.permission);

      return `<div class="aga-tool-row${isExpanded ? " expanded" : ""}">
        <div class="aga-tool-row-header" role="button" tabindex="0" aria-expanded="${isExpanded}" data-tool-key="${escapeHtml(key)}" title="${escapeHtml(entry.description || entry.toolName)}">
          <i class="bi ${icon} aga-tool-icon"></i>
          <span class="aga-tool-name">${escapeHtml(entry.toolName)}</span>
          ${entry.description ? `<span class="aga-tool-desc" data-i18n-skip>${escapeHtml(entry.description)}</span>` : ""}
          ${this._riskTag(entry)}
          <span class="${escapeHtml(statusCls)}">${escapeHtml(statusLabel)}</span>
          <i class="bi bi-chevron-${isExpanded ? "up" : "down"}" style="font-size:calc(var(--os-text-base) * 0.714);margin-inline-start:4px;color:var(--bs-secondary-color);"></i>
        </div>
        <div class="aga-tool-row-detail">
          ${argsStr ? `<div class="aga-tool-detail-section"><span class="aga-tool-detail-label">${escapeHtml(this.host.t("Input / Parameters"))}</span><pre class="aga-tool-detail-body">${escapeHtml(argsStr)}</pre></div>` : ""}
          ${resultStr ? `<div class="aga-tool-detail-section"><span class="aga-tool-detail-label">${escapeHtml(this.host.t("Output / Result"))}</span><pre class="aga-tool-detail-body">${escapeHtml(resultStr)}</pre></div>` : ""}
          ${whyStr ? `<div class="aga-tool-detail-section aga-tool-why"><span class="aga-tool-detail-label">${escapeHtml(this.host.t("Why"))}</span><span>${escapeHtml(whyStr)}</span></div>` : ""}
        </div>
      </div>`;
    }).join("");

    return `<div class="aga-tool-group${isGroupOpen ? " open" : ""}">
      <div class="aga-tool-group-header" role="button" tabindex="0" aria-expanded="${isGroupOpen}" data-tool-group-key="${escapeHtml(groupKey)}">
        <i class="bi bi-chevron-right aga-tool-group-chevron"></i>
        <span class="aga-tool-group-dot ${dotCls}"></span>
        <span class="aga-tool-group-summary">${escapeHtml(summary.head)}${summary.detail ? `<span class="aga-tool-group-detail">${escapeHtml(summary.detail)}</span>` : ""}</span>
      </div>
      <div class="aga-tool-group-body">
        ${rows}
      </div>
    </div>`;
  }

  /** How a step ended, each a literal key for the translation check. */
  _outcomeWord(outcome) {
    const t = (text) => this.host.t(text);
    const words = { running: t("Running"), executed: t("Done"), success: t("Done"), generated: t("Done"), failed: t("Failed"), refused: t("Refused"),
      denied: t("Denied"), blocked: t("Blocked"), skipped: t("Skipped"), interrupted: t("Interrupted"), withdrawn: t("Withdrawn") };
    return Object.hasOwn(words, outcome) ? words[outcome] : outcome;
  }

  _skippedOf(msg) {
    return (Array.isArray(msg.toolActivity) ? msg.toolActivity : []).filter((t) => t.outcome === "skipped");
  }

  /** The end-of-run list of optional actions that expired unanswered. */
  _renderSkipped(msg) {
    const skipped = this._skippedOf(msg);
    if (!skipped.length) return "";
    const t = (text, vars) => this.host.t(text, vars);
    const items = skipped.map((s) => `<li data-i18n-skip>${escapeHtml(s.description || s.toolName)}</li>`).join("");
    return `<div class="aga-skipped" role="group" aria-label="${escapeHtml(t("Skipped actions"))}">
      <div class="aga-skipped-title"><i class="bi bi-hourglass-bottom"></i> ${escapeHtml(skipped.length === 1 ? t("Skipped 1 action: no response in time") : t("Skipped {{count}} actions: no response in time", { count: skipped.length }))}</div>
      <ul>${items}</ul>
      <button type="button" class="aga-skipped-do-now"><i class="bi bi-play-fill"></i> ${escapeHtml(t("Do these now"))}</button>
    </div>`;
  }

  /** One line on why a call ran, asked, was refused or blocked. */
  /** Read / Write / Outward / Destructive / Administrator, from the server's risk
   * class, or from the tool itself when the server had none. Plain reads are not tagged. */
  _riskTag(entry) {
    const risk = entry.permission?.risk || entry.risk || toolRisk(entry.toolName);
    const label = { "local-write": "Write", outward: "Outward", destructive: "Destructive", privileged: "Administrator" }[risk];
    return label ? `<span class="aga-tool-risk ${escapeHtml(risk)}">${escapeHtml(this.host.t(label))}</span>` : "";
  }

  _permissionWhy(permission) {
    if (!permission) return "";
    const t = (text, vars) => this.host.t(text, vars);
    if (permission.rule?.scope === "unsandboxed" && permission.decision === "allow") {
      return t("Ran outside the sandbox, allowed by your profile rule “{{pattern}}”", { pattern: permission.rule.pattern });
    }
    if (permission.source === "unsandboxed") return t("Runs outside the sandbox, so it asks you first");
    if (permission.privateRead) return privateReadWords(permission.privateRead, t);
    if (permission.approves) return workflowReadWords(permission.approves, t);
    if (permission.rule) {
      const vars = { kind: permission.rule.kind, pattern: permission.rule.pattern };
      return permission.decision === "allow" ? t("Allowed by your profile rule {{kind}} “{{pattern}}”", vars)
        : permission.decision === "deny" ? t("Refused by your profile rule {{kind}} “{{pattern}}”", vars)
        : t("Your profile rule {{kind}} “{{pattern}}” asks first", vars);
    }
    if (permission.source === "reviewer") {
      const verdict = permission.decision === "allow" ? t("Auto mode's reviewer allowed it") : permission.decision === "block" ? t("Auto mode's reviewer blocked it") : t("Auto mode's reviewer asked you");
      return permission.reason ? `${verdict}: ${permission.reason}` : verdict;
    }
    if (permission.reason) return t(permission.reason);
    const bySource = { risk: t("Allowed for this kind of operation by your profile"), category: t("Allowed by this conversation's permissions"), scope: t("Inside your home folder"), tool: t("Never needs approval"), "saved-rule": t("Allowed by a saved approval") };
    return permission.decision === "allow" ? bySource[permission.source] || "" : "";
  }

  /** A reply as markup: its <think> parts folded, everything else through the shared renderer. */
  _renderMarkdown(content) {
    const t = (key, values) => this.host.t(key, values);
    return String(content || "").split(/<think>([\s\S]*?)(?:<\/think>|$)/giu).map((part, i) => {
      if (i % 2 === 0) return part.trim() ? `<div class="aga-said" data-i18n-skip>${renderUntrusted(part, { t })}</div>` : "";
      if (!part.trim()) return "";
      return `<details class="aga-thought-fold">
        <summary><i class="bi bi-lightbulb-fill"></i> <span>${escapeHtml(t("Thought Process"))}</span><i class="bi bi-chevron-down fold-chevron"></i></summary>
        <div class="aga-thought-content" data-i18n-skip>${escapeHtml(part.trim()).replace(/\n/g, "<br>")}</div>
      </details>`;
    }).join("") || "<p></p>";
  }

  /** The reason is for the log; the person reads that it didn't work. */
  _didNotWork(what, err) {
    this.host.log?.warn?.(what, { error: err?.message });
    this.host.notify?.(this.host.t("That didn't work."));
  }

  async _copyMessage(msg, btn) {
    try {
      await navigator.clipboard.writeText(msg.content || "");
      const icon = btn.querySelector("i");
      icon.className = "bi bi-check2";
      setTimeout(() => { icon.className = "bi bi-clipboard"; }, 1200);
    } catch (err) {
      this._didNotWork("The reply was not copied", err);
    }
  }

  _renderApprovalCard(msg) {
    const card = document.createElement("div");
    card.className = "aga-approval";
    card.dataset.msgId = msg.id;
    const title = document.createElement("div");
    title.className = "aga-approval-title";
    card.appendChild(title);
    const desc = document.createElement("div");
    desc.className = "aga-approval-desc";
    card.appendChild(desc);
    this._fillApprovalCard(card, title, desc, msg);
    return card;
  }

  _updateApprovalCard(card, msg) {
    const title = card.querySelector(".aga-approval-title");
    const desc = card.querySelector(".aga-approval-desc");
    this._fillApprovalCard(card, title, desc, msg);
  }

  _fillApprovalCard(card, title, desc, msg) {
    const toolName = msg.approval?.toolName || "";
    title.innerHTML = `<i class="bi bi-shield-lock-fill" style="color:var(--os-warning);font-size:var(--os-text-md);"></i> <span>${escapeHtml(this.host.t("Permission Requested"))}</span> <code class="aga-approval-tool-badge">${escapeHtml(toolName)}</code>`;

    let argsHtml = "";
    if (msg.approval?.args && Object.keys(msg.approval.args).length > 0) {
      const argsStr = typeof msg.approval.args === "object" ? JSON.stringify(msg.approval.args, null, 2) : String(msg.approval.args);
      argsHtml = `<div class="aga-tool-detail-section" style="margin-top:6px;"><span class="aga-tool-detail-label">${escapeHtml(this.host.t("Action Parameters"))}</span><pre class="aga-tool-detail-body">${escapeHtml(argsStr)}</pre></div>`;
      // Root work leads with its plain words; what runs is one press away.
      if (toolName === "run_privileged") argsHtml = `${msg.approval.descriptionUnchecked ? `<p class="aga-approval-note is-unchecked" role="alert">${escapeHtml(this.host.t(UNCHECKED_DESCRIPTION))}</p>` : ""}<details${msg.approval.descriptionUnchecked ? " open" : ""}><summary>${escapeHtml(this.host.t("Show script"))}</summary><pre class="aga-tool-detail-body">${escapeHtml(msg.approval.formattedInput || argsStr)}</pre></details>`;
    }

    desc.innerHTML = `<div style="font-size:calc(var(--os-text-base) * 0.893);color:var(--bs-body-color);line-height:1.45;margin-bottom:6px;" data-i18n-skip>${escapeHtml(msg.approval?.description || "")}</div>${msg.approval?.filesChanged ? `<p class="aga-approval-note is-unchecked" role="alert">${escapeHtml(this.host.t(FILES_CHANGED))}</p>` : ""}${argsHtml}`;

    card.querySelector(".aga-approval-resolved, .aga-approval-actions")?.remove();
    if (msg.resolved) {
      const resolved = document.createElement("div");
      resolved.className = "aga-approval-resolved";
      resolved.innerHTML = msg.resolved === "approved"
        ? `<i class="bi bi-check-circle-fill" style="color:var(--bs-success);margin-inline-end:6px;"></i> ${escapeHtml(this.host.t("Approved & Executed."))}`
        : `<i class="bi bi-x-circle-fill" style="color:var(--bs-danger);margin-inline-end:6px;"></i> ${escapeHtml(this.host.t("Denied."))}`;
      card.appendChild(resolved);
    } else {
      const actions = document.createElement("div");
      actions.className = "aga-approval-actions";
      actions.setAttribute("data-human-only", ""); // the person's answer, never the Assistant's
      const approveOnceBtn = document.createElement("button");
      approveOnceBtn.className = "aga-approve";
      approveOnceBtn.type = "button";
      approveOnceBtn.innerHTML = `<i class="bi bi-check-lg"></i> ${escapeHtml(this.host.t(msg.approval?.onceOnly ? approveText(msg.approval) : "Approve Once"))}`;
      approveOnceBtn.addEventListener("click", () => this.callbacks.onApprove?.(msg, { persist: false }));

      actions.append(approveOnceBtn);
      if (passwordApproval(toolName)) {
        desc.innerHTML += `<p class="aga-approval-note">${escapeHtml(passwordApprovalHint(this.host))}</p>`;
      } else if (!msg.approval?.onceOnly) {
        const alwaysAllowBtn = document.createElement("button");
        alwaysAllowBtn.className = "aga-approve";
        alwaysAllowBtn.style.background = "linear-gradient(135deg, var(--os-accent) 0%, var(--os-accent-strong) 100%)";
        alwaysAllowBtn.type = "button";
        alwaysAllowBtn.title = this.host.t("Persist wildcard rule so future actions for this tool run automatically");
        alwaysAllowBtn.innerHTML = `<i class="bi bi-infinity"></i> ${escapeHtml(this.host.t("Always Allow"))}`;
        alwaysAllowBtn.addEventListener("click", () => this.callbacks.onApprove?.(msg, { persist: true, pattern: "*" }));
        actions.append(alwaysAllowBtn);
      }

      const denyBtn = document.createElement("button");
      denyBtn.className = "aga-deny";
      denyBtn.type = "button";
      denyBtn.innerHTML = `<i class="bi bi-x-lg"></i> ${escapeHtml(this.host.t(denyText(msg.approval)))}`;
      denyBtn.addEventListener("click", () => this.callbacks.onDeny?.(msg));
      actions.append(denyBtn);
      card.appendChild(actions);
    }
  }

  destroy() {
    this._cancelRest();
    this._disposed = true;
    for (const node of this._nodeById.values()) clearTimeout(node._highlightTimer);
    this.container?.remove();
    this.scrollBtn?.remove();
    this._embeddedVoiceNode?.remove();
  }
}
