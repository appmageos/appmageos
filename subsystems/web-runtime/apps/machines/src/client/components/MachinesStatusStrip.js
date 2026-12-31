
import { escapeHtml } from "@appmage/app-sdk";
import { operationWords, refusalWords } from "../MachinesWords.js";
/**
 * MachinesStatusStrip — Ongoing operations status bar at bottom of Machines shell (UX Correction #19)
 * One that fails, or whose end the engine never told, stays with a plain sentence until it is closed. One that runs can be
 * cancelled here, unless it can't be stopped halfway.
 * Follows the agent-app modular pattern: (host, callbacks) + mount(parentEl) + render(state).
 */
export class MachinesStatusStrip {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.activeOperations = [];
    this.failedOperations = [];
    this.openedAt = Date.now();
    this.closed = new Set(); // failures the person has read
    this.unread = []; // collections that could not be read: a list may be shorter than it is
  }

  mount(parentEl) {
    this.container = document.createElement("footer");
    this.container.className = "machines-status-strip";
    parentEl.appendChild(this.container);
    this.render();
  }

  setOperations(ops) {
    this.activeOperations = (ops || []).filter(o => o.status === "running" || o.status === "pending");
    this.failedOperations = (ops || []).filter(o => ["failed", "unknown"].includes(o.status) && Date.parse(o.completedAt) >= this.openedAt && !this.closed.has(o.id));
    this.render();
  }

  setUnread(kinds) {
    if (kinds.join() === this.unread.join()) return;
    this.unread = kinds;
    this.render();
  }

  unreadHtml() {
    return `
      <i class="bi bi-exclamation-triangle" style="color:var(--os-danger);" aria-hidden="true"></i>
      <div class="machines-status-msg" role="alert">${escapeHtml(this.host.t("Not everything could be read, so something may be missing here."))}</div>
      <button type="button" class="machines-btn machines-btn-ghost action-read-again">${escapeHtml(this.host.t("Try again"))}</button>
    `;
  }

  render() {
    if (!this.container) return;

    const op = this.activeOperations[0] || this.failedOperations[0];
    this.container.style.display = op || this.unread.length ? "flex" : "none";
    this.container.innerHTML = !op ? (this.unread.length ? this.unreadHtml() : "") : ["failed", "unknown"].includes(op.status) ? this.failedHtml(op) : this.runningHtml(op);
    this.container.querySelector(".action-close")?.addEventListener("click", () => {
      this.closed.add(op.id);
      this.failedOperations = this.failedOperations.filter(item => item !== op);
      this.render();
    });
    const again = this.container.querySelector(".action-read-again");
    again?.addEventListener("click", async () => {
      again.disabled = true;
      await this.host.machineReload([...this.unread]);
      again.disabled = false;
    });
    const cancel = this.container.querySelector(".action-cancel");
    cancel?.addEventListener("click", async () => {
      cancel.disabled = true;
      if (!await this.host.cancelOperation(op.id)) cancel.disabled = false;
    });
  }

  runningHtml(op) {
    const t = (text, values) => this.host.t(text, values);
    const progress = Math.max(0, Math.min(100, Math.round(op.progress || 0)));
    const more = this.activeOperations.length - 1;
    const whole = op.metadata?.cancellable === false; // it ends by itself, and nobody knows how far it is
    return `
      <div class="machines-status-spinner"></div>
      <div class="machines-status-msg" role="status">${escapeHtml(operationWords(op, t))}${whole ? "" : ` (${progress}%)`}</div>
      ${whole ? "" : `<div class="machines-status-bar-bg"><div class="machines-status-bar-fill" style="width: ${progress}%"></div></div>`}
      ${more ? `<span class="machines-status-more">${escapeHtml(t("{count} more", { count: more }))}</span>` : ""}
      ${whole ? "" : `<button type="button" class="machines-btn machines-btn-ghost action-cancel">${escapeHtml(t("Cancel"))}</button>`}
    `;
  }

  endWords(op, t) {
    if (op.status === "unknown") return t("{work}: it isn't known how this ended. Look at it before you try again.", { work: operationWords(op, t) });
    if (op.type === "image.pull" && op.metadata?.reference && op.errorCode !== "NO_SPACE") return t("The image {name} could not be downloaded. Check its name and your connection, then pull it again.", { name: op.metadata.reference });
    return `${operationWords(op, t)}: ${refusalWords({ code: op.errorCode, message: op.error }, t)}`;
  }

  failedHtml(op) {
    const t = (text, values) => this.host.t(text, values);
    return `
      <i class="bi bi-exclamation-triangle" style="color:var(--os-danger);"></i>
      <div class="machines-status-msg" role="alert">${escapeHtml(this.endWords(op, t))}</div>
      <button type="button" class="machines-btn machines-btn-ghost action-close">${escapeHtml(t("Dismiss"))}</button>
    `;
  }
}
