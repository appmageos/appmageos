import { DesktopComponentBase, escapeHtml as esc, peerLabel } from "@appmage/app-sdk/component";
import { registerOverlayRegion, clearOverlayRegion } from "./OverlayInteractionRegionManager.js";

const ACTIVE = new Set(["OUTGOING", "DIALING", "RINGING", "EARLY_MEDIA", "INCOMING", "ESTABLISHED", "HELD", "TRANSFERRING", "ENDING"]);
const DIALER_APP_ID = "org.appmage.Phone";

export function getDialerWindowState(windows = []) {
  const dialerWindows = windows.filter(windowState => windowState?.appId === DIALER_APP_ID && windowState.running !== false);
  return {
    open: dialerWindows.length > 0,
    active: dialerWindows.some(windowState => windowState.active === true && windowState.minimized !== true)
  };
}

export class CallSurfaceOverlay extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.state = { sequence: -1, calls: [], foregroundCallId: null, capabilities: {} };
    this.tick = null;
    this.windows = [];
    this.routedIncomingCallIds = new Set();
    this.dialerRaisePending = false;
    this.dialerRaiseFallback = null;
    this._dragOffset = this._loadDragOffset();
    this._onState = state => this.applyState(state);
    this._onWindowState = windows => {
      this.windows = Array.isArray(windows) ? windows : [];
      if (getDialerWindowState(this.windows).active) this._clearDialerRaisePending();
      this.paint();
    };
    this._onConnect = () => this.recover();
    // The native window can briefly report 0x0 (innerWidth/innerHeight) right
    // after appmage-desktop-shell restarts, before the compositor assigns it
    // real geometry -- if a call state lands during that window, the card's
    // calc(100vw - Npx) sizing computes against zero and the card renders
    // invisible/collapsed. CSS alone doesn't self-correct here once the
    // window resizes, so force a full repaint (not just the hit-region
    // recalculation) whenever the window's size actually changes.
    this._onResize = () => this.paint(); // paint() itself re-registers the hit region
  }

  _loadDragOffset() {
    try {
      const saved = JSON.parse(localStorage.getItem("appmage.callSurface.offset") || "null");
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return saved;
    } catch {}
    return { x: 0, y: 0 };
  }

  async render() {
    this.element = this.el("section", "os-call-surface");
    this.element.setAttribute("aria-live", "assertive");
    this.element.hidden = true;
    this.element.addEventListener("click", event => this._handleClick(event));
    this.element.addEventListener("pointerdown", event => this._handleDragStart(event));
    this.socket?.on?.("voip-state-changed", this._onState);
    this.socket?.on?.("desktop-window-state-changed", this._onWindowState);
    this.socket?.on?.("connect", this._onConnect);
    window.addEventListener("resize", this._onResize);
    await this.recover();
    return this.element;
  }

  _handleDragStart(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const header = event.target.closest(".os-call-card > header");
    if (!header || event.target.closest("button")) return;
    // .container-calls (the fixed-positioned parent) has transform:none!important --
    // a stylesheet !important always wins over an inline style, so the drag transform
    // has to live on the card itself, not the container.
    const card = this.element.querySelector(".os-call-card");
    if (!card) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startOffset = { ...this._dragOffset };
    let moved = false;
    const onMove = moveEvent => {
      moved = true;
      this._dragOffset = { x: startOffset.x + (moveEvent.clientX - startX), y: startOffset.y + (moveEvent.clientY - startY) };
      card.style.transform = `translate(${this._dragOffset.x}px, ${this._dragOffset.y}px)`;
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      if (moved) {
        localStorage.setItem("appmage.callSurface.offset", JSON.stringify(this._dragOffset));
        requestAnimationFrame(() => this._registerInteractionRegion());
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp, { once: true });
  }

  async recover() {
    const [state, windows] = await Promise.all([
      this.rpc("VoipRpc.getUiState").catch(() => null),
      this.rpc("DesktopWindowRpc.listWindows").catch(() => [])
    ]);
    this.windows = Array.isArray(windows) ? windows : [];
    if (state) this.applyState(state, true);
  }

  applyState(state, recovery = false) {
    if (!state) return;
    const sameEpoch = state.epoch && state.epoch === this.state.epoch;
    if (!recovery && sameEpoch && Number(state.sequence) <= Number(this.state.sequence)) return;
    this.state = state;
    const active = (state.calls || []).some(call => ACTIVE.has(call.state));
    if (this.element?.parentElement) {
      // .overlay-container (shared by every panel this window hosts) defaults to
      // opacity:0/pointer-events:none in themes.css; only .active reveals it.
      // Every other panel gets that toggled by activateCachedComponent/closeActiveSurface,
      // but the call surface is state-driven, not opened through that flow, so it must
      // toggle its own container's "active" class here -- display:block alone left it
      // laid out correctly but permanently invisible and click-through.
      this.element.parentElement.style.display = active ? "block" : "none";
      this.element.parentElement.classList.toggle("active", active);
    }
    this._routeIncomingCalls(state.calls || []);
    this.paint();
  }

  _routeIncomingCalls(calls) {
    const incomingIds = new Set(calls.filter(call => call.state === "INCOMING").map(call => call.callId));
    for (const callId of this.routedIncomingCallIds) {
      if (!incomingIds.has(callId)) this.routedIncomingCallIds.delete(callId);
    }
    if (!incomingIds.size) {
      this._clearDialerRaisePending();
      return;
    }
    const dialer = getDialerWindowState(this.windows);
    if (!dialer.open || dialer.active) return;
    const unrouted = [...incomingIds].filter(callId => !this.routedIncomingCallIds.has(callId));
    if (!unrouted.length) return;
    unrouted.forEach(callId => this.routedIncomingCallIds.add(callId));
    this.dialerRaisePending = true;
    clearTimeout(this.dialerRaiseFallback);
    this.dialerRaiseFallback = setTimeout(() => {
      this.dialerRaisePending = false;
      this.dialerRaiseFallback = null;
      this.paint();
    }, 1500);
    // Dialer is a singleton. Relaunching invokes the existing compositor
    // focus/raise path instead of creating another window.
    this.rpc("DesktopAppRegistryRpc.launchApp", { id: DIALER_APP_ID }).catch(() => {
      unrouted.forEach(callId => this.routedIncomingCallIds.delete(callId));
      this._clearDialerRaisePending();
      this.paint();
    });
  }

  _clearDialerRaisePending() {
    this.dialerRaisePending = false;
    clearTimeout(this.dialerRaiseFallback);
    this.dialerRaiseFallback = null;
  }

  paint() {
    const calls = (this.state.calls || []).filter(call => ACTIVE.has(call.state));
    const dialerOwnsSurface = getDialerWindowState(this.windows).active || this.dialerRaisePending;
    this.element.hidden = calls.length === 0 || dialerOwnsSurface;
    if (!calls.length || dialerOwnsSurface) {
      this._stopTick();
      this.element.replaceChildren();
      clearOverlayRegion("call-surface");
      if (this.element?.parentElement) {
        this.element.parentElement.style.display = "none";
        this.element.parentElement.classList.remove("active");
      }
      return;
    }
    // A window-state transition can return ownership here without a new VoIP
    // event (for example, Dialer closes or is minimized mid-call). Restore the
    // shared overlay container as part of the same repaint.
    if (this.element?.parentElement) {
      this.element.parentElement.style.display = "block";
      this.element.parentElement.classList.add("active");
    }
    const foreground = calls.find(call => call.callId === this.state.foregroundCallId) || calls[0];
    const incoming = calls.filter(call => call.state === "INCOMING");
    const waiting = incoming.find(call => call.callId !== foreground.callId);
    const elapsed = foreground.establishedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(foreground.establishedAt)) / 1000)) : 0;
    const duration = `${String(Math.floor(elapsed / 60)).padStart(2, "0")}:${String(elapsed % 60).padStart(2, "0")}`;
    const ending = foreground.state === "ENDING";
    const agentOwned = foreground.mediaOwner === "agent" || foreground.mediaOwner === "assist";
    this.element.innerHTML = `<div class="os-call-card ${incoming.length ? "incoming" : "active"}">
      <header><span class="os-call-kicker">${esc(agentOwned ? this.t("Agent handling call") : foreground.state === "INCOMING" ? this.t("Incoming call") : foreground.state === "HELD" ? this.t("On hold") : ending ? this.t("Ending call") : this.t("Call in progress"))}</span><button data-call-ui="expand" title="${esc(this.t("Open Dialer"))}"><i class="bi bi-arrows-angle-expand"></i></button></header>
      <div class="os-call-person"><div class="os-call-avatar">${foreground.avatarUrl ? `<img src="${esc(foreground.avatarUrl)}" alt="" style="width:100%;height:100%;border-radius:inherit;object-fit:cover">` : `<i class="bi bi-person-fill"></i>`}</div><div><strong data-i18n-skip>${esc(peerLabel(foreground.displayName || foreground.peerUri))}</strong><span>${esc(ending ? this.t("Ending…") : foreground.state === "ESTABLISHED" ? duration : peerLabel(foreground.peerUri))}</span></div></div>
      ${[foreground.muted && this.t("Microphone off"), foreground.microphoneUnknown && this.t("Not sure whether the other side hears you. Try Mute again."), foreground.soundOff && this.t("Sound is off")].filter(Boolean).map(text => `<div class="os-call-switch">${esc(text)}</div>`).join("")}
      ${waiting ? `<div class="os-call-waiting"><span>${esc(this.t("Call waiting"))}: <span data-i18n-skip>${esc(peerLabel(waiting.displayName || waiting.peerUri))}</span></span><div><button data-call-action="reject" data-call-id="${esc(waiting.callId)}">${esc(this.t("Decline"))}</button><button data-call-action="holdAndAnswer" data-call-id="${esc(waiting.callId)}" data-active-id="${esc(foreground.callId)}">${esc(this.t("Hold & answer"))}</button><button data-call-action="endAndAnswer" data-call-id="${esc(waiting.callId)}" data-active-id="${esc(foreground.callId)}">${esc(this.t("End & answer"))}</button></div></div>` : ""}
      ${ending ? "" : `<div class="os-call-actions">${foreground.state === "INCOMING"
        ? `<button class="answer" data-call-action="answer" data-call-id="${esc(foreground.callId)}"><i class="bi bi-telephone-fill"></i><span>${esc(this.t("Answer"))}</span></button><button class="danger" data-call-action="reject" data-call-id="${esc(foreground.callId)}"><i class="bi bi-telephone-x-fill"></i><span>${esc(this.t("Decline"))}</span></button>`
        // A held call has no live audio path -- muting it is meaningless
        // (the server now rejects it outright), so don't offer the control.
        : agentOwned ? `<button class="answer" data-call-action="detachAgent" data-call-id="${esc(foreground.callId)}"><i class="bi bi-person-fill"></i><span>${esc(this.t("Take over"))}</span></button><button class="danger" data-call-action="hangup" data-call-id="${esc(foreground.callId)}"><i class="bi bi-telephone-x-fill"></i><span>${esc(this.t("End"))}</span></button>`
        : `${foreground.state === "ESTABLISHED" ? `<button class="${foreground.muted ? "selected" : ""}" aria-pressed="${Boolean(foreground.muted)}" data-call-action="mute" data-call-id="${esc(foreground.callId)}"><i class="bi bi-mic-${foreground.muted ? "mute-" : ""}fill"></i><span>${esc(this.t(foreground.muted ? "Unmute" : "Mute"))}</span></button>` : ""}<button class="${foreground.held ? "selected" : ""}" data-call-action="${foreground.held ? "resume" : "hold"}" data-call-id="${esc(foreground.callId)}"><i class="bi bi-${foreground.held ? "play" : "pause"}-fill"></i><span>${esc(this.t(foreground.held ? "Resume" : "Hold"))}</span></button><button data-call-ui="keypad"><i class="bi bi-grid-3x3-gap-fill"></i><span>${esc(this.t("Keypad"))}</span></button><button data-call-ui="audio"><i class="bi bi-volume-up-fill"></i><span>${esc(this.t("Audio"))}</span></button><button class="danger" data-call-action="hangup" data-call-id="${esc(foreground.callId)}"><i class="bi bi-telephone-x-fill"></i><span>${esc(this.t("End"))}</span></button>`}
      </div>`}${calls.length > 1 ? `<footer>${calls.map(call => `<button class="${call.callId === foreground.callId ? "selected" : ""}" data-call-action="foreground" data-call-id="${esc(call.callId)}"><span data-i18n-skip>${esc(peerLabel(call.displayName || call.peerUri))}</span> · ${esc(call.state)}</button>`).join("")}</footer>` : ""}
    </div>`;
    const card = this.element.querySelector(".os-call-card");
    if (card && (this._dragOffset.x || this._dragOffset.y)) card.style.transform = `translate(${this._dragOffset.x}px, ${this._dragOffset.y}px)`;
    if (foreground.state === "ESTABLISHED") this._startTick(); else this._stopTick();
    requestAnimationFrame(() => this._registerInteractionRegion());
  }

  _registerInteractionRegion() {
    if (!this.element || this.element.hidden) return clearOverlayRegion("call-surface");
    // Dragging moves .os-call-card via transform, which doesn't affect this.element's
    // own layout box -- measure the card itself so the hit region tracks the drag.
    const target = this.element.querySelector(".os-call-card") || this.element;
    const rect = target.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) registerOverlayRegion("call-surface", { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
  }

  async _handleClick(event) {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.callUi === "expand") return void this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Phone" }).catch(() => {});
    if (button.dataset.callUi === "keypad") {
      const digits = await this.promptDialog("DTMF digits", { title: this.t("Keypad"), labels: { primary: this.t("Send"), secondary: this.t("Cancel") } }).catch((error) => { this.log.warn("Keypad dialog failed:", error?.message || error); return null; });
      if (typeof digits === "string" && digits.trim()) await this.rpc("VoipRpc.sendDtmf", { callId: this.state.foregroundCallId, digits }).catch(() => {});
      return;
    }
    if (button.dataset.callUi === "audio") return void this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", url: "settings://sound" }).catch(() => {});
    const action = button.dataset.callAction;
    const callId = button.dataset.callId;
    if (!action || !callId) return;
    const call = this.state.calls.find(item => item.callId === callId);
    const map = { mute: ["setMuted", { callId, muted: !call?.muted }], detachAgent: ["detachAgent", { callId }], foreground: ["setForegroundCall", { callId }], holdAndAnswer: ["holdAndAnswer", { activeCallId: button.dataset.activeId, incomingCallId: callId }], endAndAnswer: ["endAndAnswer", { activeCallId: button.dataset.activeId, incomingCallId: callId }] };
    const [method, payload] = map[action] || [action, { callId }];
    await this.rpc(`VoipRpc.${method}`, payload).catch(() => this.recover());
  }

  _startTick() { if (!this.tick) this.tick = setInterval(() => this.paint(), 1000); }
  _stopTick() { if (this.tick) clearInterval(this.tick); this.tick = null; }
  destroy() { this._stopTick(); this._clearDialerRaisePending(); clearOverlayRegion("call-surface"); window.removeEventListener("resize", this._onResize); this.socket?.off?.("voip-state-changed", this._onState); this.socket?.off?.("desktop-window-state-changed", this._onWindowState); this.socket?.off?.("connect", this._onConnect); super.destroy?.(); }
}
