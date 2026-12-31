// AssistantVoiceOverlay -- the Assistant's voice, as the pill its panel orb grows into (design:
// mini-mode-and-one-assistant-surface.md §2). The Assistant app contributes it (app.json contributions, host
// "shell:system_overlay"); OsSystemOverlay mounts it and routes the server's "assistant:voice-overlay"
// requests (wake word, avatar, Super+Shift+A, a voice launch) and the orb's presses (the localStorage bus,
// ISLAND_REQUEST_KEY) to it.
//
// The orb is a panel applet (desktop-shell AgentTriggerApplet) that uses the panel's full height. While the
// Assistant is active this pill sits beside the panel (a spacing token's gap from its edge, never on it),
// parallel to it and centred on the orb's column, and shows the voice state in its own border and glow. The
// panel tells us where the orb is (ISLAND_ANCHOR_KEY); we tell the panel what the pill shows
// (ISLAND_STATE_KEY), so the orb shows the same state. Without a visible panel (auto-hidden, covered by a
// fullscreen app, a side panel) the pill is detached: a whole pill with its own small orb.
//
// Opening and closing is a DOM change in a page that is already running: no window, no WebKit page, no
// compositor work. Voice runs on its own conversation (the Voice thread). Input: the overlay takes the
// pointer only inside the pill's rectangle (`setRegion`) and the keyboard only while the type box is open.
import { DesktopComponentBase, command, state, contractError, painted } from "@appmage/app-sdk/component";
import { ISLAND_ANCHOR_KEY, ISLAND_GAP, ISLAND_GAP_TOKEN, ISLAND_MAX_SHARE, ISLAND_STATE_KEY, ISLAND_TIMING, ISLAND_WIDTHS, islandGeometry, islandRadius, onIsland, readIsland, validAnchor, VOICE_PILL_EVENT, writeIsland } from "@appmage/app-sdk/voice";
import { overlayBus } from "@appmage/app-sdk/hosting";
import { AssistantIsland, ISLAND_STYLES } from "./AssistantIsland.js";
import { VOICE_THREAD_ID } from "./voiceCard.js";
import { AssistantVoiceSession, voiceUnavailableMessage, voiceUnavailableAction, sayVoiceNotice, readinessActionTarget, READINESS_ACTION_LABELS, waitWhileConnecting } from "./voiceSession.js";
import { closesHeldApproval, turnRpcTimedOut } from "./turnRpc.js";

const READINESS_EVENT = "assistant-readiness-changed";

const TYPING_IDLE_MS = 20000;
/** Renews the server's Escape hold (it lets go after 10 minutes without one). */
const ESCAPE_RENEW_MS = 4 * 60 * 1000;
const SETTINGS_TTL_MS = 60000;
const VIEWS = ["hidden", "pill"];

const reducedMotion = () => {
  try { return document.documentElement?.dataset?.reducedMotion === "true" || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches); } catch { return false; }
};

export class AssistantVoiceOverlay extends DesktopComponentBase {
  readVoice = state({
    id: "agent.voice.state",
    description: "The Assistant's voice pill (grown out of the panel orb): whether it shows, whether a voice call is on and its status, muted, typing, an approval or shown item waiting, the caption faded, the notice it shows (why voice did not start or a message did not go), attached to the panel or detached, its rectangle, and the last open/close time in ms. No transcript text.",
    inputSchema: { type: "object", additionalProperties: false }
  }, () => this.snapshot());

  openVoice = command({
    id: "agent.voice.open", risk: "local-write",
    description: "Open the Assistant's voice pill out of the panel orb, on the Voice conversation, with voice on (or only the pill, to type, when voice is false). The same as one click on the orb.",
    intents: ["talk to the assistant", "start voice mode", "open the voice panel", "show the assistant pill"],
    inputSchema: { type: "object", additionalProperties: false, properties: { voice: { type: "boolean" } } },
    verify: (input) => ({ passed: this.view === "pill" && (input?.voice === false || this.session.enabled), view: this.view, voice: this.session.enabled })
  }, async ({ voice = true } = {}) => {
    await this.open({ source: "agent", startVoice: voice !== false });
    return this.snapshot();
  });

  closeVoice = command({
    id: "agent.voice.close", risk: "local-write",
    description: "Close the Assistant's voice pill: ends a running voice call and retracts the pill into the orb.",
    intents: ["close the voice panel", "stop voice mode", "hang up the assistant"],
    inputSchema: { type: "object", additionalProperties: false },
    verify: () => ({ passed: this.view === "hidden", view: this.view })
  }, async () => {
    await this.close();
    return this.snapshot();
  });

  muteVoice = command({
    id: "agent.voice.mute", risk: "local-write",
    description: "Mute or unmute the microphone of the running voice call. A computer microphone that the person switched off stays off: only they switch it on.",
    intents: ["mute the assistant", "turn the microphone off", "unmute"],
    inputSchema: { type: "object", additionalProperties: false, required: ["muted"], properties: { muted: { type: "boolean" } } },
    verify: (input) => ({ passed: this.session.microphoneSilent === Boolean(input?.muted), muted: this.session.microphoneSilent })
  }, async ({ muted }) => {
    if (!this.session.enabled) throw contractError("CONTROL_NOT_ACTIONABLE", "No voice call is running");
    // The person's own button also switches the computer's microphone on; a command never does.
    if (!muted && this.session.microphoneOff) throw contractError("CONTROL_NOT_ACTIONABLE", "The computer's microphone is off. Only the person switches it on, with the microphone button");
    await this.setVoiceMuted(Boolean(muted));
    return this.snapshot();
  });

  interruptVoiceCommand = command({
    id: "agent.voice.interrupt", risk: "local-write",
    description: "Stop the Assistant speaking (the pill's pause button while it speaks); the call keeps listening.",
    intents: ["stop talking", "interrupt the assistant", "be quiet"],
    inputSchema: { type: "object", additionalProperties: false },
    verify: () => ({ passed: this.session.status !== "speaking", status: this.session.status })
  }, async () => {
    if (!this.session.enabled) throw contractError("CONTROL_NOT_ACTIONABLE", "No voice call is running");
    await this.interruptVoice();
    return this.snapshot();
  });

  typeVoice = command({
    id: "agent.voice.type", risk: "local-write",
    description: "Open or close the pill's one-line type box (the microphone pauses while it is open).",
    intents: ["type to the assistant instead", "back to voice"],
    inputSchema: { type: "object", additionalProperties: false, required: ["on"], properties: { on: { type: "boolean" } } },
    verify: (input) => ({ passed: Boolean(this.island?.typing) === Boolean(input?.on), typing: Boolean(this.island?.typing) })
  }, async ({ on }) => {
    if (this.view === "hidden") throw contractError("CONTROL_NOT_ACTIONABLE", "The voice pill is not open");
    this.island.setTyping(Boolean(on));
    return this.snapshot();
  });

  sendVoiceText = command({
    id: "agent.voice.send", risk: "local-write", evidence: "result",
    description: "Send a typed message from the pill to the Voice conversation (joins a running turn, or starts one). The result is the pill's state after the reply (or the pending approval) arrived.",
    inputSchema: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", maxLength: 4000 } } },
  }, async ({ text }) => {
    if (this.view === "hidden") throw contractError("CONTROL_NOT_ACTIONABLE", "The voice pill is not open");
    if (!(await this.send(text))) throw contractError("OPERATION_FAILED", "The message was not sent");
    return this.snapshot();
  });

  dismissShownCommand = command({
    id: "agent.voice.shown.dismiss", risk: "local-write", everyday: true, sameAction: { "RealtimeAiRpc.relayVoicePill": "Only takes away what the card shows; the method carries every order to the voice card." },
    description: "Dismiss what the Assistant put on the pill (a list, table, link or file); it stays in the conversation.",
    inputSchema: { type: "object", additionalProperties: false },
    verify: () => ({ passed: !this.voiceShown })
  }, async () => {
    this.dismissVoiceShown();
    return this.snapshot();
  });

  openTurn = command({
    id: "agent.voice.open-chat", risk: "local-write", evidence: "result",
    description: "Open the Voice conversation in the Assistant window (what tapping the pill's words does); a running call stays in the pill. The result is the pill's state after the window was asked to open.",
    intents: ["show the whole conversation", "open the assistant window"],
    inputSchema: { type: "object", additionalProperties: false },
  }, async () => {
    try { await this.openConversation(); } catch (error) { throw contractError("OPERATION_FAILED", `The Assistant's window did not open: ${error?.message || "no reason given"}`); }
    return this.snapshot();
  });

  constructor(config = {}) {
    super(config);
    this.setRegion = config.setRegion || (() => {});
    this.setKeyboard = config.setKeyboard || (() => {});
    this.view = "hidden";
    this.anchor = null;
    this.geometry = null;
    this.pendingApproval = null;
    this.voiceShown = null;
    this.voiceNotice = null;
    this.voiceNoticeAction = null; // What tapping the notice does (a readiness action)
    this._noticeReadiness = null;
    this.subAgentsPanel = null;
    this.timing = { openMs: null, closeMs: null, receivedMs: null, voiceStartMs: null, cancel: null };
    this._openedAt = 0;
    this._socketHandlers = null;
    this._lastState = null;
    this.session = new AssistantVoiceSession({
      rpc: (method, params) => this.rpc(method, params), socket: this.socket, log: this.log,
      onChange: () => this._sessionChanged(),
      onLevel: (rms) => this._level(rms),
      onError: (msg) => { this.voiceNotice = msg; },
      onEnded: (reason) => this._afterVoiceEnded(reason),
    });
  }

  // ---- what the island reads (AssistantIsland's host) ----
  get voiceModeEnabled() { return this.session.enabled; }
  get voiceStatus() { return this.session.status; }
  get voiceMuted() { return this.session.microphoneSilent; }
  get voiceSoundOff() { return this.session.soundOff; }
  get voiceModelStatus() { return this.session.modelStatus; }
  get voiceStep() { return this.session.step; }
  get voiceSpoken() { return this.session.spoken; }
  get messages() { return this.session.messages; }
  /** Escape closes the pill only when the keyboard is ours for that (never under an open menu). */
  get voiceCardOpen() { return this.view === "pill" && !this._menuOpen(); }

  snapshot() {
    const g = this.geometry;
    return {
      view: this.view, voice: { on: this.session.enabled, status: this.session.status, muted: this.session.microphoneSilent, soundOff: this.session.soundOff },
      typing: Boolean(this.island?.typing), approval: Boolean(this.pendingApproval), shown: Boolean(this.voiceShown), notice: this.voiceNotice || null, faded: Boolean(this.island?.faded),
      attached: Boolean(g?.attached), edge: g?.edge || null, rect: this.view === "pill" && g ? { x: g.x, y: g.y, width: g.width, height: g.height } : null,
      timing: { ...this.timing }, threadId: VOICE_THREAD_ID,
    };
  }

  async render() {
    this.applyStyles("AssistantIsland-style", ISLAND_STYLES);
    this.applyStyles("AssistantVoiceOverlay-style", AssistantVoiceOverlay.styles);
    const root = this.element = this.el("div", "aiv-root");
    root.dataset.view = "hidden";
    // Places are screen coordinates: the layer is laid out left to right; the pill inside follows the
    // language's direction.
    root.dir = "ltr";
    // The orb's place: from the local bus, the server relay (the bus alone froze when WebKit localStorage stopped
    // persisting, 2026-12-10) and each press itself. The newest wins; a press's own place always does.
    this._takeAnchor(readIsland(ISLAND_ANCHOR_KEY));
    this._offAnchor = onIsland(ISLAND_ANCHOR_KEY, (anchor) => this._takeAnchor(anchor));
    this._onPillRelay = (event) => { if (event?.kind === "anchor") this._takeAnchor(event.value); };
    this.socket?.on?.(VOICE_PILL_EVENT, this._onPillRelay);
    // AssistantReadiness as the server pushes it (offline, signed out, unreachable).
    // A new readiness also retires the cached settings copy (its voiceMode was read before the change).
    this._onReadiness = (readiness) => { if (typeof readiness?.reason === "string") { this._readiness = readiness; this._configAt = 0; } };
    this.socket?.on?.(READINESS_EVENT, this._onReadiness);
    // A menu opening or closing gives Escape to the menu, or back to the pill.
    this._offOpenMenu = overlayBus().onOpenMenu(() => this._syncEscape());
    this._onResize = () => { if (this.view === "pill") this._layout(); };
    window.addEventListener("resize", this._onResize);
    this._onKey = (event) => {
      if (event.key === "Escape" && !this.island?.typing && !event.defaultPrevented && this.voiceCardOpen) void this.close();
    };
    document.addEventListener("keydown", this._onKey);
    // Nothing is shown at login; the orb in the panel is the resting state.
    this._publish();
    return root;
  }

  /** A language change relabels the pill in place (never a second render()). */
  onLanguageChanged() { this.island?.mount && this.island.container && this.island.update(); }

  /**
   * From the server or the orb, through OsSystemOverlay: { action: open|toggle|close|cancel, view, source,
   * activationId, requestedAt }. view "orb" (an older caller) means the resting orb: the pill retracts.
   */
  async handleRequest(request = {}) {
    const action = request.action || "open";
    // A press carries where the orb is now: the pill never opens at a remembered place (a look change moves the orb).
    if (request.anchor) this._takeAnchor({ ...request.anchor, at: Number.isFinite(request.anchor.at) ? request.anchor.at : Date.now() }, { force: true });
    if (action === "cancel") return this.close({ quiet: true });
    if (action === "close" || request.view === "orb") return this.close();
    if (action === "toggle" && this.view === "pill") return this.close();
    // The wake word was heard but the Assistant can't answer (offline, no account...):
    // the pill shows why and what to do, and no call starts.
    if (request.notice) {
      await this.open({ source: request.source || "wake-word", activationId: request.activationId, requestedAt: request.requestedAt, startVoice: false });
      this._showNotice(request.notice, request.noticeAction || null, request.readiness || null);
      return this.snapshot();
    }
    return this.open({ source: request.source || "wake-word", activationId: request.activationId, requestedAt: request.requestedAt, startVoice: true });
  }

  /** Shows the pill at once; voice starts right away (the pill says "Connecting"). */
  async open({ source = "wake-word", activationId = null, requestedAt = null, startVoice = true } = {}) {
    const started = Date.now();
    clearTimeout(this._retractTimer);
    clearTimeout(this._fadeTimer);
    this.voiceNotice = null;
    this.voiceNoticeAction = null;
    this._openedAt = started;
    // From the press (or wake word) to this page having the request: the bus or the server's event.
    this.timing.receivedMs = Number.isFinite(requestedAt) && requestedAt <= started ? started - requestedAt : null;
    this._sticky = source === "agent" && !startVoice; // opened to type: stays until closed
    // Voice first: its RPC goes out before the pill's first frame, so the press costs no added latency.
    const newSession = startVoice && !this.session.enabled;
    const voice = newSession ? this.startVoiceMode({ source, activationId }) : null;
    const fresh = this.view === "hidden";
    // A new call starts clean: the earlier turn's cards are not carried over (they stay in the Assistant's
    // conversation, a double click away). A request still waiting for an answer is kept, marked as earlier.
    if (newSession) this._startClean();
    this._show("pill");
    // A new call starts with an empty pill: an earlier turn's last line stays in the chat, not here.
    if (fresh && startVoice) { this.island.setFaded(true); this._layout(); }
    await painted();
    this.timing.openMs = Date.now() - (Number.isFinite(requestedAt) && requestedAt <= started ? requestedAt : started);
    if (this.element) this.element.dataset.openMs = String(this.timing.openMs);
    this.log.info(`Voice pill open (${source}) in ${this.timing.openMs} ms`);
    if (voice) await voice;
    return this.snapshot();
  }

  /** Close: ends the call and retracts the pill. quiet: a double click took the first click back. */
  async close({ quiet = false } = {}) {
    const started = Date.now();
    clearTimeout(this._retractTimer);
    clearTimeout(this._fadeTimer);
    this.island?.setTyping(false);
    if (quiet) this.timing.cancel = { afterMs: started - this._openedAt, voiceWasLive: this.session.status !== "connecting" && this.session.enabled };
    const stopping = (this.session.enabled || this.session._client?.active) ? this.session.stop() : null;
    await this._retract({ instant: quiet });
    this.timing.closeMs = Date.now() - started;
    if (this.element) this.element.dataset.closeMs = String(this.timing.closeMs);
    this.log.info(`Voice pill ${quiet ? "cancelled" : "closed"} in ${this.timing.closeMs} ms`);
    if (stopping) await stopping;
    return this.snapshot();
  }

  // ---- island host actions ----
  dismissVoiceCard() { return this.close(); }
  dismissVoiceShown() { this.voiceShown = null; this.island?.update(); this._layout(); }

  /** A notice in the pill; with an action, tapping it does that (sign in, network settings). */
  _showNotice(notice, action = null, readiness = null) {
    this.voiceNotice = notice;
    this.voiceNoticeAction = action && readinessActionTarget(action, readiness) ? action : null;
    this._noticeReadiness = readiness;
    this.island?.update();
  }

  /** The notice's action label (translation key), or null: the caption then opens the conversation. */
  get voiceNoticeActionLabel() { return this.voiceNotice && this.voiceNoticeAction ? READINESS_ACTION_LABELS[this.voiceNoticeAction] || null : null; }

  async openFull() {
    const target = this.voiceNotice && this.voiceNoticeAction ? readinessActionTarget(this.voiceNoticeAction, this._noticeReadiness) : null;
    try {
      if (!target) return await this.openConversation();
      await this.rpc(target.method, target.params);
      await this.close();
    } catch (error) {
      this.notWorking("Opening it from the pill failed", error);
    }
  }

  /** The reason is for the log; the pill says that it didn't work. */
  notWorking(what, error) {
    this.log.warn(what, { error: error?.message });
    this._showNotice("That didn't work.");
  }

  /** The Voice conversation in the Assistant window; a running call stays in the pill. */
  async openConversation() {
    await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent", threadId: VOICE_THREAD_ID });
    if (!this.session.enabled) await this.close();
  }

  async startVoiceMode({ source = "pill", activationId = null } = {}) {
    const config = await this._agentSettings();
    // Readiness as the server last pushed it (the settings copy is cached): offline or
    // signed out says so. No extra request: voice still starts before the pill's first frame.
    let readiness = this._readiness || config?.readiness || null;
    if (readiness?.connecting) {
      // The AppMage Account is being connected: say so, and start once readiness says voice works
      // (or show where it is after the deadline). Never an error meanwhile.
      this._showNotice(readiness.voiceMessage || readiness.message, null, readiness);
      readiness = await waitWhileConnecting(readiness, (cb) => {
        this.socket?.on?.(READINESS_EVENT, cb);
        return () => this.socket?.off?.(READINESS_EVENT, cb);
      });
      this._readiness = readiness;
      this.voiceNotice = null;
    }
    const unavailable = voiceUnavailableMessage(readiness ? { ...(config || {}), readiness } : config);
    if (unavailable) {
      this._showNotice(unavailable, voiceUnavailableAction(readiness), readiness);
      sayVoiceNotice((method, params) => this.rpc(method, params), readiness, unavailable, this.log);
      return false;
    }
    this.voiceNotice = null;
    try {
      const asked = Date.now();
      const ok = await this.session.start({ threadId: VOICE_THREAD_ID, agentName: config?.name, activationId, source });
      this.timing.voiceStartMs = Date.now() - asked;
      return ok;
    } catch (error) {
      this.log.warn("Voice did not start", { error: error?.message });
      this.voiceNotice = "The voice conversation couldn't be started. Try again.";
      this.island?.update();
      return false;
    }
  }

  setVoiceMuted(muted) { return this.session.setMuted(muted); }
  pauseVoiceForTyping(on) { return this.session.pauseForTyping(on); }
  interruptVoice() { return this.session.interrupt(); }

  /** Typed in the pill: joins a running turn of the Voice conversation, or starts one. Resolves to whether it went. */
  async send(text) {
    const message = String(text || "").trim();
    if (!message) return false;
    let sent = true;
    this._touchTyping();
    this.island?.setFaded(false);
    this._newTurn();
    this.session.messages.push({ id: `typed-${Date.now()}`, role: "user", content: message, timestamp: Date.now() });
    this.island?.update();
    try {
      const reply = await this.rpc("AiAgentRpc.chat", { threadId: VOICE_THREAD_ID, message, steer: true });
      this._applyReply(reply);
    } catch (error) {
      sent = turnRpcTimedOut(error); // a long turn outlives the call: it still runs
      if (!sent) {
        this.log.warn("A typed message was not sent", { error: error?.message });
        this.voiceNotice = "Something went wrong.";
      }
    }
    this._sessionChanged();
    return sent;
  }

  async resolveApproval(approval, approved) {
    if (!approval) return;
    this.pendingApproval = null;
    this.island?.update();
    try {
      const reply = await this.rpc("AiAgentRpc.resumeToolApproval", { threadId: VOICE_THREAD_ID, approvalId: approval.id, approved: Boolean(approved), persist: false });
      this._applyReply(reply);
    } catch (error) {
      if (!turnRpcTimedOut(error)) {
        this.log.warn("The answer to a request did not arrive", { error: error?.message });
        this.voiceNotice = "Something went wrong.";
        this.pendingApproval ||= approval; // nothing was decided: it still waits
      }
    }
    this._sessionChanged();
  }

  /** A new call: the pill's cards from earlier turns go; a still-pending request stays, marked as earlier. */
  _startClean() {
    this._turn = (this._turn || 0) + 1;
    this._said = 0;
    this.voiceShown = null;
    if (this.pendingApproval) this.pendingApproval = { ...this.pendingApproval, earlier: true };
    this.island?.update();
    // The server is the record of what still waits (AgentToolLoop holds a paused turn until it is answered or
    // the person asks something new, which withdraws it: agent:approval-withdrawn).
    this.rpc?.("AiAgentRpc.getActiveTurnStatus", { threadId: VOICE_THREAD_ID })?.then?.((status) => {
      const waiting = status?.status === "pendingApproval" ? status.approval : null;
      const held = this.pendingApproval;
      if (!waiting) { if (held?.earlier) this.pendingApproval = null; }
      else if (!held || held.id !== waiting.id) this.pendingApproval = { ...waiting, earlier: true };
      this._sessionChanged();
    })?.catch?.(() => {});
  }

  /** Whether the person said something on this call after the given turn began (a small margin for ordering). */
  _saidSince(turnStartedAt) {
    const at = Number(turnStartedAt);
    if (!at) return false;
    return (this.session.active?.exchanges || []).some((e) => e?.role === "user" && Number(e.timestamp) > at + 250);
  }

  /** A new turn (the person said or typed something new): the previous turn's cards give way to this turn's. */
  _newTurn() {
    this._turn = (this._turn || 0) + 1;
    if (this.voiceShown && this.voiceShown.turn !== this._turn) this.voiceShown = null;
  }

  _applyReply(reply) {
    if (reply?.type === "pendingApproval") this.pendingApproval = reply.approval || null;
    else if (reply?.type === "message" && reply.message?.content) {
      this.pendingApproval = null;
      this.session.messages.push({ id: `reply-${Date.now()}`, role: "assistant", content: reply.message.content, timestamp: Date.now() });
    }
  }

  onTypingChange(on) {
    clearTimeout(this._typingTimer);
    this.setKeyboard(on && this.view === "pill" ? "exclusive" : "none");
    if (on) this._touchTyping();
    this._syncEscape();
    this._layout();
  }

  /**
   * Escape while the pill is out. The overlay never has the keyboard (layer-shell keyboard mode none, so no app
   * loses focus), so its own keydown never fires; instead the server holds a compositor binding for Escape
   * (RealtimeAiRpc.holdVoiceEscape -> Wayfire IPC) and sends a close with source "escape". Held while the pill is
   * out, not while typing (the type box has the keyboard and its own Escape) and not under a menu (its Escape).
   */
  _syncEscape() {
    const want = this.view === "pill" && !this.island?.typing && !this._menuOpen();
    if (want === this._escapeHeld) return;
    this._escapeHeld = want;
    clearInterval(this._escapeRenew);
    // The server lets go after ESCAPE_HOLD_MAX_MS without renewal (a pill that vanished frees Escape): renew it.
    if (want) this._escapeRenew = setInterval(() => this._holdEscape(true), ESCAPE_RENEW_MS);
    this._holdEscape(want);
  }

  _holdEscape(on) {
    this.rpc?.("RealtimeAiRpc.holdVoiceEscape", { on })?.catch?.((error) => {
      if (this._escapeWarned) return;
      this._escapeWarned = true;
      this.log.warn("Escape for the voice pill is unavailable", { error: error?.message });
    });
  }

  _touchTyping() {
    clearTimeout(this._typingTimer);
    if (!this.island?.typing) return;
    this._typingTimer = setTimeout(() => this.island?.setTyping(false), TYPING_IDLE_MS);
  }

  /** The island's content changed (a line, an approval, shown content): its size follows. */
  onIslandContent() { if (this.view === "pill") this._layout(); }

  // ---- views, geometry and input region ----
  _show(view) {
    if (!VIEWS.includes(view) || !this.element) return;
    if (view === "pill" && !this.island) this._mountIsland();
    const was = this.view;
    this.view = view;
    this.element.dataset.view = view;
    if (this.island?.container) this.island.container.dataset.open = String(view !== "hidden");
    if (view === "hidden") {
      this.setKeyboard("none");
      this._syncEscape();
      this._detachSocket();
      this.setRegion(null);
      this.geometry = null;
      this._publish();
    } else {
      this._attachSocket();
      this.island.update();
      this._layout();
      if (was !== "pill") this._enter();
      this._syncEscape();
      this._sessionChanged();
    }
    if (was !== view) this.log.debug?.("Voice pill view", { from: was, to: view });
  }

  _mountIsland() {
    const host = this.el("div", "aga-host aiv-island");
    host.dir = document.documentElement?.dir || "auto";
    this.element.appendChild(host);
    this.islandHost = host;
    this.island = new AssistantIsland(this);
    this.island.mount(host);
    this.island.input?.addEventListener?.("input", () => this._touchTyping());
    // The pill's height follows its content (a second line, an approval); its rectangle follows the pill.
    if (typeof ResizeObserver === "function" && this.island.container) {
      this._resizeObserver = new ResizeObserver(() => { if (this.view === "pill") this._layout(); });
      this._resizeObserver.observe(this.island.container);
    }
  }

  _viewport() {
    return { width: window.innerWidth || 1280, height: window.innerHeight || 720 };
  }

  /** The pill's size: its width by what it holds, its height measured from its content. */
  _size() {
    const wide = Boolean(this.island?.view?.wide || this.island?.typing);
    const width = wide ? ISLAND_WIDTHS.wide : ISLAND_WIDTHS.compact;
    const pill = this.island?.container;
    let height = 48;
    // Grows to fit its content up to a share of the work area, then scrolls inside (never clips a button).
    const max = this._maxHeight();
    if (pill) {
      pill.style.inlineSize = `${Math.min(width, this._viewport().width - 16)}px`;
      pill.style.setProperty?.("--isl-max-h", `${max}px`);
      pill.style.blockSize = "auto";
      height = Math.ceil(pill.offsetHeight || pill.scrollHeight || 48);
    }
    return { width, height: Math.min(max, Math.max(40, height)) };
  }

  /** The pill's maximum height: ISLAND_MAX_SHARE of the overlay's height (the work area beside the panel). */
  _maxHeight() {
    return Math.max(120, Math.floor(this._viewport().height * ISLAND_MAX_SHARE));
  }

  _layout() {
    if (this.view !== "pill" || !this.island?.container) return;
    const prev = this.geometry;
    const g = this.geometry = islandGeometry({ anchor: this.anchor, size: this._size(), viewport: this._viewport(), gap: this._gap() });
    const pill = this.island.container;
    pill.dataset.attached = String(g.attached);
    pill.dataset.edge = g.edge;
    const to = `translate(${g.x}px, ${g.y}px)`;
    // The panel moved to another edge while the pill is out (a desktop style change): glide it there.
    if (prev && prev.edge !== g.edge && typeof pill.animate === "function" && !reducedMotion()) {
      pill.animate([{ transform: `translate(${prev.x}px, ${prev.y}px)` }, { transform: to }], { duration: ISLAND_TIMING.extend, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    }
    pill.style.transform = to;
    pill.style.inlineSize = `${g.width}px`;
    pill.style.blockSize = `${g.height}px`;
    pill.style.borderRadius = islandRadius(g);
    this.setRegion({ x: g.x, y: g.y, width: g.width, height: g.height });
    this.island.markScroll?.();
    this._publish();
  }

  /** The gap between the panel and the pill: the theme's spacing token (ISLAND_GAP_TOKEN), else ISLAND_GAP. */
  _gap() {
    try {
      const v = parseFloat(globalThis.getComputedStyle?.(document.documentElement)?.getPropertyValue(ISLAND_GAP_TOKEN));
      return Number.isFinite(v) && v >= 0 ? v : ISLAND_GAP;
    } catch { return ISLAND_GAP; }
  }

  /** The pill grows from the orb's column: revealed from a strip of the column's width at its panel-side edge. */
  _enter() {
    const pill = this.island?.container;
    const g = this.geometry;
    if (!pill || !g) return;
    pill.dataset.entering = "true";
    const done = () => { if (pill.dataset) pill.dataset.entering = "false"; };
    if (reducedMotion() || typeof pill.animate !== "function") { done(); return; }
    const from = this._clipAtColumn(g);
    try {
      pill.animate([{ clipPath: from }, { clipPath: `inset(0px 0px 0px 0px round ${g.corners.startFar}px)` }], { duration: ISLAND_TIMING.extend, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    } catch { /* clip-path animation unsupported: shown at once */ }
    clearTimeout(this._enterTimer);
    this._enterTimer = setTimeout(done, ISLAND_TIMING.contentDelay);
  }

  /** inset() leaving only a short strip as wide as the orb's column, at the pill's panel-side edge. */
  _clipAtColumn(g) {
    const col = g.column || { x: g.x + g.width / 2 - 20, width: 40 };
    const left = Math.max(0, col.x - g.x);
    const right = Math.max(0, g.x + g.width - (col.x + col.width));
    const strip = Math.min(g.height, 8);
    const round = Math.floor(Math.min(col.width, strip) / 2);
    if (!g.attached) return `inset(${Math.floor(g.height / 2)}px ${Math.floor(g.width / 2) - 20}px ${Math.ceil(g.height / 2)}px ${Math.floor(g.width / 2) - 20}px round 20px)`;
    return g.edge === "bottom" ? `inset(${g.height - strip}px ${right}px 0px ${left}px round ${round}px)` : `inset(0px ${right}px ${g.height - strip}px ${left}px round ${round}px)`;
  }

  /** Back into the orb: the pill shrinks into the orb's column, then the orb goes back to rest. */
  async _retract({ instant = false } = {}) {
    if (this.view === "hidden") { this._publish(); return; }
    const pill = this.island?.container;
    const g = this.geometry;
    this.setRegion(null);
    if (!instant && pill && g && !reducedMotion() && typeof pill.animate === "function") {
      try {
        const anim = pill.animate([{ clipPath: "inset(0px 0px 0px 0px)" }, { clipPath: this._clipAtColumn(g) }], { duration: ISLAND_TIMING.retract, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" });
        await Promise.race([anim.finished, new Promise((r) => setTimeout(r, ISLAND_TIMING.retract + 80))]);
        anim.cancel?.();
      } catch { /* shown hidden at once */ }
    }
    this.island?.setFaded(false);
    this._show("hidden");
  }

  /** The orb's place, if valid and not older than the one held (force: a press's own, always taken). */
  _takeAnchor(anchor, { force = false } = {}) {
    if (!validAnchor(anchor)) return;
    const at = Number(anchor.at) || 0;
    if (!force && this.anchor && at && at < (Number(this.anchor.at) || 0)) return;
    this.anchor = anchor;
    if (this.view === "pill") this._layout();
  }

  /** Tells the panel what the pill shows and where it is (the orb draws the Assistant's state from it). */
  _publish() {
    const g = this.geometry;
    const open = this.view === "pill";
    const value = {
      open, state: this.island?.view?.state || (this.session.enabled ? this.session.status : "idle"),
      voice: this.session.enabled, muted: this.session.microphoneSilent, notice: Boolean(open && this.voiceNotice),
      attached: Boolean(open && g?.attached), edge: g?.edge || null,
      pill: open && g ? { x: g.x, width: g.width, height: g.height } : null,
    };
    const key = JSON.stringify(value);
    if (key === this._lastState) return;
    this._lastState = key;
    const stamped = { ...value, at: Date.now() };
    writeIsland(ISLAND_STATE_KEY, stamped);
    // And through the server, which every panel hears even when page storage fails.
    this.rpc?.("RealtimeAiRpc.relayVoicePill", { kind: "state", value: stamped })?.catch?.(() => {});
  }

  _menuOpen() {
    return Boolean(overlayBus().openMenu());
  }

  // ---- voice state ----
  _sessionChanged() {
    // A new thing said on the call (a new user exchange) starts a new turn: the previous turn's cards give way.
    const said = (this.session.active?.exchanges || []).filter((e) => e?.role === "user").length;
    if (said > (this._said || 0)) this._newTurn();
    this._said = said;
    if (this.view === "hidden") { this._publish(); return; }
    const before = this.island?.view;
    const v = this.island?.update();
    if (this.session.enabled) clearTimeout(this._retractTimer);
    this._fadeAfterTurn(before, v);
    this._publish();
  }

  /** The words fade a few seconds after a turn (the person's next words bring them back). */
  _fadeAfterTurn(before, v) {
    if (!v || !this.island) return;
    const turnOver = (before?.state === "speaking" || before?.state === "thinking" || before?.state === "working") && (v.state === "listening" || v.state === "idle" || v.state === "muted");
    if (v.state === "speaking" || v.state === "thinking" || v.state === "working" || v.state === "approval" || (v.captionKind === "user" && before?.caption !== v.caption)) {
      clearTimeout(this._fadeTimer);
      this._fadeTimer = null;
      if (this.island.faded) { this.island.setFaded(false); this._layout(); }
      return;
    }
    if (turnOver && !this._fadeTimer) {
      this._fadeTimer = setTimeout(() => {
        this._fadeTimer = null;
        if (this.view !== "pill" || this.pendingApproval || this.voiceNotice) return;
        this.island.setFaded(true);
        this._layout();
        if (!this.session.enabled) this._scheduleRetract(ISLAND_TIMING.lingerAfterVoice);
      }, ISLAND_TIMING.fadeAfterTurn);
    }
  }

  _level(rms) { this.island?.level(rms); }

  /** Voice ended: the pill retracts into the orb once its words have faded, never while an approval waits,
   * the person types, something shown is open, or a notice explains why voice stopped. */
  _afterVoiceEnded(reason = null) {
    if (this.view !== "pill") return;
    // The screen was locked: the pill goes at once. A request that waits for an answer comes back after unlocking.
    if (reason === "session-locked") { void this._retract({ instant: true }); return; }
    const wordsShown = Boolean(this.island?.view?.caption) && !this.island?.faded;
    this._scheduleRetract(wordsShown ? ISLAND_TIMING.fadeAfterTurn : ISLAND_TIMING.lingerAfterVoice);
  }

  _scheduleRetract(ms) {
    clearTimeout(this._retractTimer);
    this._retractTimer = setTimeout(() => {
      if (this.session.enabled || this.view !== "pill" || this.pendingApproval || this.island?.typing || this.voiceShown || this.voiceNotice || this._sticky) return;
      void this._retract();
    }, ms);
  }

  async _agentSettings() {
    if (this._config && Date.now() - this._configAt < SETTINGS_TTL_MS) return this._config;
    try {
      this._config = await this.rpc("AiAgentRpc.getAgentSettings", {});
      this._configAt = Date.now();
    } catch (error) {
      this.log.warn("Assistant settings not read", { error: error?.message });
    }
    return this._config || null;
  }

  /** Conversation events matter only while the pill shows (it stays idle and silent when hidden). */
  _attachSocket() {
    const socket = this.socket;
    if (this._socketHandlers || !socket?.on) return;
    const handlers = this._socketHandlers = {
      "agent:turn-outcome": ({ threadId, outcome } = {}) => {
        if (threadId !== VOICE_THREAD_ID) return;
        if (outcome?.type === "pendingApproval") this.pendingApproval = outcome.approval || null;
        else if (outcome?.type === "message") this.pendingApproval = null;
        this._sessionChanged();
      },
      "agent:approval-resolved": (request) => {
        if (!closesHeldApproval(this.pendingApproval, request)) return;
        this.pendingApproval = null;
        this._sessionChanged();
      },
      "agent:voice-show": (data) => {
        if (!data?.item || data.threadId !== VOICE_THREAD_ID) return;
        // A card from a turn the person has already moved on from stays in the conversation, out of the pill.
        if (this._saidSince(data.turnStartedAt)) { this.log?.info?.("A card from an earlier turn was kept out of the pill", { operation: "voiceShow", id: data.item.id }); return; }
        this.voiceShown = { ...data.item, turn: this._turn || 0 };
        this.island?.update();
        this._layout();
      },
      // The server withdrew a waiting request (the person moved on, or wrote first): it was not done, said so.
      "agent:approval-withdrawn": ({ threadId, approvalId } = {}) => {
        if (threadId !== VOICE_THREAD_ID || !this.pendingApproval || (approvalId && this.pendingApproval.id !== approvalId)) return;
        const what = this.pendingApproval.description || this.pendingApproval.toolName || "";
        this.pendingApproval = null;
        const t = (k) => (typeof this.t === "function" ? this.t(k) : k);
        this.voiceShown = { id: `withdrawn-${approvalId || Date.now()}`, kind: "text", title: t("Not done"), turn: this._turn || 0,
          text: t("You moved on before answering, so this was not done: {what}").replace("{what}", what || t("that step")) };
        this._sessionChanged();
      },
    };
    for (const [event, fn] of Object.entries(handlers)) socket.on(event, fn);
  }

  _detachSocket() {
    const socket = this.socket;
    if (!this._socketHandlers) return;
    for (const [event, fn] of Object.entries(this._socketHandlers)) socket?.off?.(event, fn);
    this._socketHandlers = null;
  }

  destroy() {
    clearTimeout(this._retractTimer);
    clearTimeout(this._fadeTimer);
    clearTimeout(this._typingTimer);
    clearTimeout(this._enterTimer);
    this._offAnchor?.();
    this.socket?.off?.(VOICE_PILL_EVENT, this._onPillRelay);
    this.socket?.off?.(READINESS_EVENT, this._onReadiness);
    this._offOpenMenu?.();
    clearInterval(this._escapeRenew);
    if (this._escapeHeld) { this._escapeHeld = false; this.rpc?.("RealtimeAiRpc.holdVoiceEscape", { on: false }).catch?.(() => {}); }
    this._resizeObserver?.disconnect?.();
    this._detachSocket();
    this.setRegion(null);
    this.setKeyboard("none");
    window.removeEventListener("resize", this._onResize);
    document.removeEventListener?.("keydown", this._onKey);
    writeIsland(ISLAND_STATE_KEY, { open: false, state: "idle", at: Date.now() });
    void this.session.stop();
    super.destroy?.();
  }
}

AssistantVoiceOverlay.styles = `
  .container-assistant-voice { inset: 0 !important; inline-size: auto !important; block-size: auto !important; transform: none !important; opacity: 1 !important; visibility: visible !important; pointer-events: none; z-index: 16000; }
  .aiv-root { position: absolute; inset: 0; pointer-events: none; }
  .aiv-root[data-view="hidden"] { display: none; }
  .aiv-island { position: absolute; inset: 0; pointer-events: none; }
`;
