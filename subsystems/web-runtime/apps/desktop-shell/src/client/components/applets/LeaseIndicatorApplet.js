import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { leaseRemaining, remainingText, warningDue, panelMessage } from "./leaseModel.js";

// A machine with a lease (cloud-try-compute-pool.md §14.4: a trial, or any profile that ends a
// machine at a set time) always shows it in the panel: its label and the time left. Clicking opens a
// panel with what is turned off and that the machine is wiped at the end. Five minutes before the
// end that panel opens by itself, once. A refused action (machine-policy-refused, sent by the RPC
// router for any MACHINE_POLICY refusal) opens it too, with the refusal's own words first. Hidden on
// a machine without a lease.
const REFUSAL_REPEAT_MS = 20_000;

export class LeaseIndicatorApplet extends DesktopComponentBase {
  // Logical properties only, so Arabic (RTL) mirrors the label and the time; the time itself is an
  // isolated LTR run with tabular digits ("05:00" never reorders or jitters). Every panel: horizontal
  // bar or floating, top or bottom, shows icon + label + time; a vertical panel (left/right) is too
  // narrow for the label, so it shows the icon over the time. The last five minutes are a warning:
  // the warning colour, a tinted pill and a soft pulse on the icon (still with reduced motion: no pulse).
  static styles = `
.os-panel-lease {
  gap: 6px;
  white-space: nowrap;
  font-weight: 600;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent) !important;
  background: color-mix(in srgb, currentColor 8%, transparent) !important;
  border-radius: var(--os-radius-pill, 999px) !important;
  padding-inline: 10px !important;
  margin-inline-end: 4px;
}
.os-panel-lease.hidden { display: none !important; }
.os-panel-lease i { flex: none; }
.os-panel-lease-label {
  min-inline-size: 0;
  max-inline-size: 10em;
  overflow: hidden;
  text-overflow: ellipsis;
}
.os-panel-lease-time {
  direction: ltr;
  unicode-bidi: isolate;
  font-variant-numeric: tabular-nums;
  min-inline-size: 4ch;
  text-align: center;
}
.os-panel-lease.warning {
  color: var(--os-warning, #f59e0b) !important;
  background: color-mix(in srgb, var(--os-warning, #f59e0b) 18%, transparent) !important;
  border-color: color-mix(in srgb, var(--os-warning, #f59e0b) 55%, transparent) !important;
}
.os-panel-lease.warning i { animation: os-lease-pulse 1.2s ease-in-out infinite alternate; }
@keyframes os-lease-pulse { from { opacity: .55; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .os-panel-lease.warning i { animation: none; } }
.os-panel[data-orientation="vertical"] .os-panel-lease {
  flex-direction: column;
  gap: 2px;
  block-size: auto !important;
  padding: 4px 2px !important;
  margin-inline-end: 0;
  margin-block-end: 4px;
  font-size: 0.72em;
}
.os-panel[data-orientation="vertical"] .os-panel-lease-label { display: none; }`;

  constructor(config = {}) {
    super(config);
    this.lease = null;
    this.off = [];
    this.timer = null;
    this.warned = false;
    this.lastRefusalAt = 0;
    this.open = false;
    this._onRefused = (event) => this.onRefused(event);
    this._onConnect = () => this.refresh();
  }

  async render() {
    this.applyStyles("LeaseIndicatorApplet-style", this.constructor.styles);
    this.element = this.el("button", "os-panel-button os-panel-lease hidden");
    this.element.id = "panel-lease-indicator";
    this.element.setAttribute("aria-haspopup", "dialog");
    this.labelEl = this.el("span", "os-panel-lease-label");
    this.timeEl = this.el("span", "os-panel-lease-time");
    this.timeEl.setAttribute("role", "timer");
    const icon = this.el("i", "bi bi-hourglass-split");
    icon.setAttribute("aria-hidden", "true");
    this.element.append(icon, this.labelEl, this.timeEl);
    this.element.addEventListener("click", () => this.showPanel());
    this.socket?.on?.("machine-policy-refused", this._onRefused);
    this.socket?.on?.("connect", this._onConnect);
    // Fire-and-forget, like the other system applets: the panel never waits on it.
    this.refresh();
    return this.element;
  }

  async refresh() {
    const state = await this.rpc("MachinePolicyRpc.getRestrictions").catch(() => null);
    this.apply(state);
  }

  apply(state) {
    this.lease = state?.lease || null;
    this.off = Array.isArray(state?.off) ? state.off : [];
    if (!this.element) return;
    const shown = leaseRemaining(this.lease) !== null;
    this.element.classList.toggle("hidden", !shown);
    if (!shown) { this._stop(); return; }
    this.labelEl.textContent = this.t(this.lease.label || "Time left");
    this.paint();
    if (!this.timer) this.timer = setInterval(() => this.paint(), 1000);
  }

  paint(now = Date.now()) {
    const left = leaseRemaining(this.lease, now);
    if (left === null || !this.element) return;
    const text = remainingText(left);
    this.timeEl.textContent = text;
    this.element.title = this.t("Time left: {time}. Click to see what is turned off.", { time: text });
    this.element.setAttribute("aria-label", this.element.title);
    this.element.classList.toggle("warning", left <= 5 * 60_000);
    if (warningDue(this.lease, now, this.warned)) {
      this.warned = true;
      this.showPanel({ warning: true });
    }
  }

  onRefused(event) {
    if (leaseRemaining(this.lease) === null && !this.off.length) return;
    const now = Date.now();
    if (now - this.lastRefusalAt < REFUSAL_REPEAT_MS) return;
    this.lastRefusalAt = now;
    this.showPanel({ refused: String(event?.words || "") || null });
  }

  /** The panel: the OS dialog with what is off and that the machine is wiped (one at a time). */
  async showPanel({ warning = false, refused = null } = {}) {
    if (this.open) return;
    this.open = true;
    try {
      const message = panelMessage({ lease: this.lease, off: this.off, t: (k, replacements) => this.t(k, replacements), refused, warning });
      await this.alertDialog(message, { title: this.t(this.lease?.label || "This computer's limits") });
    } catch (error) {
      this.log.warn("Lease panel could not open", { error: error?.message || String(error) });
    } finally {
      this.open = false;
    }
  }

  _stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  destroy() {
    this._stop();
    this.socket?.off?.("machine-policy-refused", this._onRefused);
    this.socket?.off?.("connect", this._onConnect);
    super.destroy();
  }
}
