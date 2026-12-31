import { DesktopComponentBase, peerLabel } from "@appmage/app-sdk/component";

const ACTIVE_STATES = new Set(["OUTGOING", "DIALING", "RINGING", "EARLY_MEDIA", "INCOMING", "ESTABLISHED", "HELD", "TRANSFERRING", "ENDING"]);

export class CallIndicatorApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.call = null;
    this.startedAt = 0;
    this.timer = null;
    this.sequence = -1;
    this.epoch = null;
    this._onState = state => this.applyState(state);
    this._onConnect = () => this.recover();
  }

  async render() {
    this.element = this.el("button", "os-panel-button hidden");
    this.element.id = "panel-call-indicator";
    this.element.setAttribute("aria-label", this.t("Open active call"));
    this.element.addEventListener("click", () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Phone" }).catch(() => {}));
    const socket = this.socket;
    socket?.on?.("voip-state-changed", this._onState);
    socket?.on?.("connect", this._onConnect);
    // Fire-and-forget: VoipService may still be mid-load (it can take
    // several seconds on first use), and awaiting it here blocks this
    // applet's render() -- which blocks the panel's reconcileApplets()
    // from completing -- for that whole duration. The hidden button state
    // is a safe default; applyState() paints once the real state arrives.
    this.recover();
    return this.element;
  }

  applyState(state, recovery = false) {
    if (!state || (!recovery && state.epoch === this.epoch && Number(state.sequence) <= this.sequence)) return;
    this.epoch = state.epoch || null;
    this.sequence = Number(state.sequence);
    const calls = state.calls || [];
    this.call = calls.find(call => ACTIVE_STATES.has(call.state)) || null;
    if (!this.element) return;
    this.element.classList.toggle("hidden", !this.call);
    if (!this.call) { this._stopTimer(); return; }
    this.startedAt = Date.parse(this.call.establishedAt || this.call.createdAt || Date.now());
    this._paint();
    if (!this.timer) this.timer = setInterval(() => this._paint(), 1000);
  }

  async recover() { const state = await this.rpc("VoipRpc.getUiState").catch(() => null); if (state) this.applyState(state, true); }

  _paint() {
    if (!this.call || !this.element) return;
    const seconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    const duration = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
    const ownerIcon = this.call.mediaOwner === "agent" ? "robot" : "telephone-fill";
    this.element.innerHTML = `<i class="bi bi-${ownerIcon}"></i><span>${this.call.state === "INCOMING" ? this.t("Incoming") : duration}</span>`;
    this.element.title = `${peerLabel(this.call.displayName || this.call.peerUri)} · ${this.call.state}`;
  }

  _stopTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  destroy() {
    this._stopTimer();
    const socket = this.socket;
    socket?.off?.("voip-state-changed", this._onState);
    socket?.off?.("connect", this._onConnect);
    super.destroy();
  }
}
