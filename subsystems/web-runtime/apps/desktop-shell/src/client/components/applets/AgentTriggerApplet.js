import { DesktopComponentBase, command, state } from "@appmage/app-sdk/component";
import { fullscreenCovers } from "../../FullscreenWindows.js";
import { ISLAND_ANCHOR_KEY, ISLAND_REQUEST_KEY, ISLAND_STATE_KEY, LONG_PRESS_MS, OrbPress, VOICE_PILL_EVENT, onIsland, readIsland, writeIsland } from "@appmage/app-sdk/voice";
import { shellSurfaceId } from "../../ShellSurface.js";

/**
 * AgentTriggerApplet -- the Assistant's orb in the panel (design: mini-mode-and-one-assistant-surface.md §2).
 *
 * One click talks: voice starts at once and the orb grows a pill out of the panel (drawn by the Assistant's
 * AssistantVoiceOverlay in the system overlay, under this slot). A second click within 500 ms makes it a double
 * click: the voice that just started is taken back quietly and the Assistant window opens. A click while the
 * Assistant is active stops it. Right-click, a long press on a touch screen or the menu key opens the
 * Assistant popover (AgentTriggerOverlay). The hotkey (Super+A) opens the Assistant window.
 *
 * The applet opts in to the panel's full height (its panelSlot field; OsDesktopPanel sets data-panel-slot): no
 * vertical margins, so the orb can be as large as the panel allows. The pill sits beside the panel (a spacing
 * token's gap, never on it), parallel to its edge and centred on this slot's column. The two agree over the
 * localStorage bus (ISLAND_*_KEY) and, always as well, through the server (RealtimeAiRpc.openVoiceCard with the press's
 * id and the orb's place, relayVoicePill for state and place): the bus is one frame faster, the server works when page
 * storage does not (2026-12-10: WebKit localStorage stopped persisting writes and a click opened the window instead).
 *
 * Idle, the orb is a still sphere (no animation, no timers: no frames are drawn); it moves only while the
 * Assistant is active, from the voice level the server sends then.
 */
const AGENT_APP_ID = "org.appmage.Agent";
const HOTKEY_NAME = "agent-open-chat";
const HOTKEY_DEFAULT = { key: "a", metaKey: true };
/** No answer from the pill this long after a press: the orb stops showing "connecting" (it never opens the window). */
const CONNECT_TIMEOUT_MS = 6000;

const ORB_STYLES = `
  .os-orb-applet { --isl-bg: var(--os-island-bg); --orb-level: 0; --orb-d: 28px;
    position: relative; display: flex; align-items: stretch; justify-content: center; inline-size: calc(var(--panel-height, 48px) - 8px); flex: none; }
  .os-panel[data-orientation="vertical"] .os-orb-applet { inline-size: auto; block-size: calc(var(--panel-height, 48px) - 8px); }
  .os-panel-orb { position: relative; display: grid; place-items: center; inline-size: 100%; block-size: 100%; padding: 0; margin: 0; border: 0; border-radius: 0; background: transparent; cursor: pointer;
    pointer-events: auto !important; outline: none !important; -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
  /* The sphere centres on the panel's content box (the other applets' centre), not over the hairline it covers. */
  .os-orb-applet[data-edge="top"] .os-panel-orb { padding-block-end: var(--os-border-width, 1px); }
  .os-orb-applet[data-edge="bottom"] .os-panel-orb { padding-block-start: var(--os-border-width, 1px); }
  /* At rest the sphere is small, a little muted and still: a control, not a light. Active (data-active) it grows,
     brightens and glows, and the ring around it says which state it is in, so the two can never be mistaken. */
  .os-panel-orb > * { grid-area: 1 / 1; }
  .os-orb-disc { inline-size: var(--orb-d); block-size: var(--orb-d); border-radius: 50%; position: relative;
    background: var(--os-island-orb); filter: saturate(.72) brightness(.9);
    box-shadow: var(--os-shadow-sm);
    transform: scale(1);
    transition: transform var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard, ease), filter var(--os-motion-duration-base, 200ms), box-shadow var(--os-motion-duration-fast) linear; }
  /* The ring: its own layer around the sphere (not scaled with it), sized to stay inside the panel. */
  .os-orb-ring { position: relative; border-radius: 50%; pointer-events: none; border: 2px solid transparent; opacity: 0;
    --ring: min(calc(var(--orb-d) * 1.32 + 2px), calc(var(--panel-height, 48px) - 6px));
    inline-size: var(--ring); block-size: var(--ring);
    transition: opacity var(--os-motion-duration-fast) linear, inline-size var(--os-motion-duration-fast) linear, block-size var(--os-motion-duration-fast) linear; }
  .os-panel-orb:hover .os-orb-disc { filter: saturate(.95) brightness(1.05); transform: scale(1.06); }
  .os-panel-orb:active .os-orb-disc { transform: scale(.92); }
  /* Keyboard focus and an open menu: the ring in the accent, round and inside the slot (never the button's tall
     box, never clipped by the panel's edge). Never after a click (framework-base.css, data-input-modality). */
  :root:not([data-input-modality="pointer"]) .os-panel-orb:focus-visible .os-orb-ring, .os-orb-applet.is-open .os-orb-ring { opacity: 1; border-color: var(--os-accent); }

  .os-orb-applet[data-active="true"] .os-orb-disc { filter: saturate(1.3) brightness(1.12); transform: scale(1.2);
    box-shadow: 0 0 calc(6px + 14px * var(--orb-level)) calc(1px + 2px * var(--orb-level)) color-mix(in srgb, var(--os-accent) 70%, transparent); }
  .os-orb-applet[data-active="true"] .os-orb-ring { opacity: 1; }
  /* Connecting: a dashed ring turning. */
  .os-orb-applet[data-state="connecting"] .os-orb-ring { border: 2px dashed color-mix(in srgb, var(--os-accent) 80%, var(--os-on-color)); animation: os-orb-spin calc(var(--os-motion-duration-slow) * 5) linear infinite; }
  /* Listening: a level ring that opens with the person's voice. */
  .os-orb-applet[data-state="listening"] .os-orb-ring { border-color: color-mix(in srgb, var(--os-accent) 85%, var(--os-on-color));
    --ring: min(calc(var(--orb-d) * 1.32 + 2px + 10px * var(--orb-level)), calc(var(--panel-height, 48px) - 4px));
    opacity: calc(.55 + .45 * var(--orb-level)); }
  /* Thinking: a comet swirling round the sphere, and the sphere's light turning with it. */
  .os-orb-applet:is([data-state="thinking"], [data-state="preparing"]) .os-orb-ring { border: 0;
    background: conic-gradient(from 0deg, transparent 0 45%, color-mix(in srgb, var(--os-accent) 60%, var(--os-on-color)) 95%, transparent);
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3px), var(--os-scrim-color) calc(100% - 2.5px));
    mask: radial-gradient(farthest-side, transparent calc(100% - 3px), var(--os-scrim-color) calc(100% - 2.5px));
    animation: os-orb-spin calc(var(--os-motion-duration-slow) * 2.5) linear infinite; }
  .os-orb-applet:is([data-state="thinking"], [data-state="preparing"]) .os-orb-disc { animation: os-orb-swirl calc(var(--os-motion-duration-slow) * 5) linear infinite; }
  /* Working on a task: an amber dashed ring, slowly. */
  .os-orb-applet[data-state="working"] .os-orb-ring { border: 2px dashed var(--os-island-warn); animation: os-orb-spin calc(var(--os-motion-duration-slow) * 6) linear infinite; }
  /* Speaking: the sphere pulses with the voice that is playing (its level), in the speaking colour. */
  .os-orb-applet[data-state="speaking"] .os-orb-disc { background: var(--os-island-orb-speaking); transform: scale(calc(1.14 + .16 * var(--orb-level)));
    transition: transform var(--os-motion-duration-fast) linear, filter var(--os-motion-duration-base), box-shadow var(--os-motion-duration-fast) linear; }
  .os-orb-applet[data-state="speaking"] .os-orb-ring { border-color: color-mix(in srgb, var(--os-accent) 45%, var(--os-on-color)); opacity: calc(.25 + .75 * var(--orb-level));
    --ring: min(calc(var(--orb-d) * 1.32 + 2px + 8px * var(--orb-level)), calc(var(--panel-height, 48px) - 4px)); }
  .os-orb-applet[data-state="approval"] .os-orb-disc { background: var(--os-island-orb-approval); }
  /* A colour per state as well as a motion, so the state reads with the pill closed and with reduced motion. */
  .os-orb-applet:is([data-state="thinking"], [data-state="preparing"]) .os-orb-disc { background: var(--os-island-orb-thinking); }
  .os-orb-applet[data-state="working"] .os-orb-disc { background: var(--os-island-orb-approval); }
  .os-orb-applet[data-state="approval"] .os-orb-ring { border-color: var(--os-island-warn); animation: os-orb-beat calc(var(--os-motion-duration-slow) * 4) ease-in-out infinite; }
  .os-orb-applet[data-state="muted"] .os-orb-disc { filter: saturate(.25) brightness(.8); transform: scale(1.12); box-shadow: var(--os-shadow-sm); }
  .os-orb-applet[data-state="muted"] .os-orb-ring { border-color: var(--os-island-dim); border-style: dashed; }
  .os-orb-applet[data-notice="true"] .os-orb-ring { opacity: 1; border-color: var(--os-island-alert); }
  @keyframes os-orb-spin { to { rotate: 360deg; } }
  @keyframes os-orb-swirl { to { filter: saturate(1.3) brightness(1.12) hue-rotate(360deg); } }
  @keyframes os-orb-beat { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .os-orb-applet *, .os-orb-applet { animation: none !important; transition: none !important; } }
  :root[data-reduced-motion="true"] .os-orb-applet, :root[data-reduced-motion="true"] .os-orb-applet * { animation: none !important; transition: none !important; }
`;

export class AgentTriggerApplet extends DesktopComponentBase {
  /** Generic panel opt-in (OsDesktopPanel reads it): this applet spans the panel's whole thickness, no vertical margins.
   * An instance field, so it reads through the component manager's proxy. */
  panelSlot = "full-height";

  orbState = state({
    id: "desktop.agent.orb.state",
    description: "The panel's Assistant orb: the Assistant's state as the orb shows it (idle, connecting, listening, thinking, working, speaking, approval, muted), whether its pill is out and attached to the panel, and the orb slot's rectangle in panel coordinates.",
    inputSchema: { type: "object", additionalProperties: false }
  }, () => this.snapshot());

  talk = command({
    id: "desktop.agent.orb.talk", risk: "local-write",
    description: "One click on the panel's Assistant orb: start talking (voice starts and the pill grows out of the panel), or stop the Assistant when it is already active.",
    intents: ["click the assistant orb", "talk to the assistant from the panel"],
    inputSchema: { type: "object", additionalProperties: false },
  }, async () => {
    this._press.reset();
    await this._single(this.islandOpen ? "stop" : "talk");
    return this.snapshot();
  });

  openChat = command({
    id: "desktop.agent.orb.open", risk: "local-write",
    description: "Double click on the panel's Assistant orb: open the Assistant window (a voice call the first click started is taken back).",
    intents: ["open the assistant window from the panel", "double click the assistant orb"],
    inputSchema: { type: "object", additionalProperties: false },
  }, async () => {
    await this._openChat();
    return this.snapshot();
  });

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.panelContext = config.panelContext || null;
    this._unregisterHotkey = null;
    this._press = new OrbPress();
    this.island = { open: false, state: "idle" };
    this._fullscreen = false;
  }

  get islandOpen() { return Boolean(this.island?.open); }

  snapshot() {
    const rect = this.element?.getBoundingClientRect?.();
    return {
      state: this.island?.state || "idle", open: this.islandOpen, attached: Boolean(this.island?.attached), edge: this._edge(),
      slot: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
    };
  }

  async render() {
    this.applyStyles?.("AgentOrbApplet-style", ORB_STYLES);
    const root = this.element = this.el("div", "os-panel-agent-trigger-applet os-orb-applet");
    root.dataset.state = "idle";
    root.dataset.active = "false";
    const button = this.orbButton = this.el("button", "os-panel-orb");
    button.type = "button";
    button.setAttribute("data-action", "agent-trigger");
    button.setAttribute("aria-haspopup", "menu");
    button.innerHTML = `<span class="os-orb-ring" aria-hidden="true"></span><span class="os-orb-disc" aria-hidden="true"></span>`;
    this._label();
    button.addEventListener("click", (event) => {
      event.stopPropagation?.();
      if (this._longPressed) { this._longPressed = false; return; }
      void this._onClick(event);
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      this._openMenu();
    });
    // Touch: a long press is the menu (the click that follows it is swallowed).
    button.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") return;
      clearTimeout(this._longTimer);
      this._longTimer = setTimeout(() => { this._longPressed = true; this._openMenu(); }, LONG_PRESS_MS);
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) button.addEventListener(type, () => clearTimeout(this._longTimer));
    root.appendChild(button);

    this._registerHotkey();
    this._offState = onIsland(ISLAND_STATE_KEY, (value) => this._takeIsland(value));
    this._onPillRelay = (event) => { if (event?.kind === "state") this._takeIsland(event.value); };
    this.socket?.on?.(VOICE_PILL_EVENT, this._onPillRelay);
    this._applyIsland(readIsland(ISLAND_STATE_KEY));
    this._onResize = () => this._publishAnchor();
    window.addEventListener?.("resize", this._onResize);
    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver(() => this._publishAnchor());
      this._ro.observe(root);
    }
    // A fullscreen app covers the panel: the pill then comes out detached (with its own orb).
    this._onWindows = (states) => {
      const full = fullscreenCovers(states);
      if (full !== this._fullscreen) { this._fullscreen = full; this._publishAnchor(); }
    };
    this.socket?.on?.("desktop-window-state-changed", this._onWindows);
    // The slot moves when its neighbours change width: watch its section and the panel too, once mounted.
    requestAnimationFrame?.(() => {
      for (const el of [root.parentElement, root.closest?.(".os-panel")]) if (el && this._ro) this._ro.observe(el);
      this._publishAnchor();
    });
    button.addEventListener("pointerenter", () => this._publishAnchor());
    return root;
  }

  onLanguageChanged() { this._label(); }

  _label() {
    if (!this.orbButton) return;
    const label = this.islandOpen ? this.t("Assistant: click to stop, double-click to open") : this.t("Assistant: click to talk, double-click to open");
    this.orbButton.setAttribute("aria-label", label);
    this.orbButton.title = `${label}\n${this.t("Right-click for the menu")}`;
    this.orbButton.setAttribute("aria-pressed", String(this.islandOpen));
  }

  _edge() {
    const panelEl = this.element?.closest?.(".os-panel");
    return panelEl?.dataset?.panelPosition || this.panelContext?.position || "top";
  }

  /** The panel moved or changed (OsDesktopPanel.applyPanelSettings, e.g. a desktop style moving it from the top
   *  to the bottom at the same size): take its new context and place the pill again, now and once the layer
   *  surface has been re-anchored and laid out. */
  onPanelContextChanged(context) {
    if (context) this.panelContext = context;
    this._publishAnchor();
    globalThis.requestAnimationFrame?.(() => this._publishAnchor());
  }

  /** Where the slot is, for the pill (overlay coordinates share the panel's x for full-width panels). */
  _publishAnchor() {
    const el = this.element;
    if (!el?.getBoundingClientRect || !el.isConnected) return null;
    const rect = el.getBoundingClientRect();
    const panelEl = el.closest?.(".os-panel");
    const thickness = Math.round(panelEl?.offsetHeight || rect.height);
    const edge = this._edge();
    // The sphere at rest: about half the panel's thickness, an even number of pixels so it sits on whole pixels
    // (active, it scales up by a fifth).
    const d = Math.max(14, Math.round((thickness * 0.5) / 2) * 2);
    el.style.setProperty("--orb-d", `${d}px`);
    el.dataset.edge = edge === "bottom" ? "bottom" : "top";
    const autoHidden = globalThis.document?.documentElement?.classList?.contains?.("panel-autohide") && !panelEl?.matches?.(":hover");
    const anchor = { x: rect.x, width: rect.width, edge, thickness, visible: !this._fullscreen && !autoHidden && rect.width > 0, at: Date.now() };
    const key = `${anchor.x}|${anchor.width}|${edge}|${thickness}|${anchor.visible}`;
    this._anchor = anchor;
    if (key === this._anchorKey) return anchor;
    this._anchorKey = key;
    writeIsland(ISLAND_ANCHOR_KEY, anchor);
    // While the pill is out, a moved orb (a look, theme, layout or scale change) moves it: through the server too.
    if (this.islandOpen) this.rpc?.("RealtimeAiRpc.relayVoicePill", { kind: "anchor", value: anchor })?.catch?.(() => {});
    return anchor;
  }

  _registerHotkey() {
    const hotkeys = this.appClient?.hotkeys;
    if (!hotkeys) return;
    this._unregisterHotkey = hotkeys.register(HOTKEY_NAME, HOTKEY_DEFAULT, this.t("Open Assistant"), () => this._openChat());
  }

  /** A press: the first acts at once; a second one close to it is a double click (the window). */
  async _onClick(event = {}) {
    const result = this._press.press({ x: event.clientX || 0, y: event.clientY || 0, time: Date.now(), active: this.islandOpen });
    if (result.kind === "double") {
      if (result.undo === "talk") this._request("cancel");
      return this._openChat({ fromDouble: true });
    }
    return this._single(result.action);
  }

  async _single(action) {
    if (action === "stop") { this._request("close"); return; }
    // Optimistic: the orb turns active at once; the pill follows as soon as the overlay has the press.
    this._showActive(true);
    const id = this._request("open");
    clearTimeout(this._fallbackTimer);
    // No answer at all (the overlay is not running): the orb stops spinning. A press never opens the window.
    this._fallbackTimer = setTimeout(() => {
      if (this.islandOpen || this._lastRequestId !== id) return;
      this.log?.warn?.("The Assistant's pill did not answer the orb", { operation: "openVoice", afterMs: CONNECT_TIMEOUT_MS });
      this._showActive(false);
    }, CONNECT_TIMEOUT_MS);
  }

  /** A press, with the orb's place measured now: over the local bus and through the server (acted on once, by id). */
  _request(action) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this._lastRequestId = id;
    const anchor = this._publishAnchor() || this._anchor || null;
    const at = Date.now();
    const surface = shellSurfaceId();
    writeIsland(ISLAND_REQUEST_KEY, { action, source: "panel", id, at, anchor, surface });
    this.rpc?.("RealtimeAiRpc.openVoiceCard", { action, view: "panel", source: "panel", surface, requestId: id, ...(anchor ? { anchor } : {}) })
      ?.catch?.((e) => this.log?.warn?.("The orb's press did not reach the pill", { operation: action, error: e?.message }));
    return id;
  }

  /** The pill's state, from the bus or the server relay: the newer one wins. */
  _takeIsland(value) {
    if (!value || typeof value !== "object") return;
    if (Number(value.at) && Number(this.island?.at) && Number(value.at) < Number(this.island.at)) return;
    this._applyIsland(value);
  }

  async _openChat({ fromDouble = false } = {}) {
    clearTimeout(this._fallbackTimer);
    if (fromDouble) this._showActive(this.islandOpen);
    try {
      await this.rpc("DesktopAppRegistryRpc.launchApp", { id: AGENT_APP_ID });
    } catch (e) {
      this.log?.warn?.("Failed to open Assistant app", { operation: "openChat", error: e?.message });
    }
  }

  _openMenu() {
    clearTimeout(this._longTimer);
    this.panel?.openShellOverlay?.("agent");
  }

  _showActive(on) {
    if (!this.element) return;
    this.element.dataset.active = String(Boolean(on));
    if (on && (this.element.dataset.state || "idle") === "idle") this.element.dataset.state = "connecting";
    if (!on) this.element.dataset.state = "idle";
  }

  /** What the pill shows (from the overlay): the orb's state and the voice level. */
  _applyIsland(value) {
    const v = value && typeof value === "object" ? value : { open: false, state: "idle" };
    this.island = v;
    const el = this.element;
    if (!el) return;
    el.dataset.state = v.open ? (v.state || "listening") : "idle";
    el.dataset.active = String(Boolean(v.open));
    el.dataset.notice = String(Boolean(v.notice));
    if (v.open) clearTimeout(this._fallbackTimer);
    this._listenLevel(Boolean(v.open && v.voice));
    if (!v.open) el.style.setProperty("--orb-level", "0");
    this._label();
  }

  /** The voice level moves the orb only while the Assistant is active (no listener at rest). */
  _listenLevel(on) {
    const socket = this.socket;
    if (!socket?.on) return;
    if (on && !this._levelHandler) {
      this._levelHandler = (data) => {
        // Listening follows the microphone, speaking the voice that plays: the other source is ignored.
        const want = this.element?.dataset.state === "speaking" ? "playback" : "capture";
        if (data?.source && data.source !== want && data.source !== "idle") return;
        this._level = Math.min(1, Math.max(0, (Number(data?.rms) || 0) * 6));
        if (this._levelFrame) return;
        this._levelFrame = requestAnimationFrame(() => { this._levelFrame = null; this.element?.style.setProperty("--orb-level", this._level.toFixed(3)); });
      };
      socket.on("agent:voice-level", this._levelHandler);
    } else if (!on && this._levelHandler) {
      socket.off?.("agent:voice-level", this._levelHandler);
      this._levelHandler = null;
    }
  }

  destroy() {
    clearTimeout(this._longTimer);
    clearTimeout(this._fallbackTimer);
    this._offState?.();
    this.socket?.off?.(VOICE_PILL_EVENT, this._onPillRelay);
    this._ro?.disconnect?.();
    window.removeEventListener?.("resize", this._onResize);
    this.socket?.off?.("desktop-window-state-changed", this._onWindows);
    this._listenLevel(false);
    if (this._unregisterHotkey) { this._unregisterHotkey(); this._unregisterHotkey = null; }
    super.destroy();
  }
}
