function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesStatusStrip — Ongoing operations status bar at bottom of Machines shell (UX Correction #19)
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
  }

  mount(parentEl) {
    this.container = document.createElement("footer");
    this.container.className = "machines-status-strip";
    parentEl.appendChild(this.container);
    this.render();
  }

  setOperations(ops) {
    this.activeOperations = (ops || []).filter(o => o.status === "running" || o.status === "pending");
    this.render();
  }

  render() {
    if (!this.container) return;

    if (this.activeOperations.length === 0) {
      this.container.style.display = "none";
      this.container.innerHTML = "";
      return;
    }

    this.container.style.display = "flex";
    const op = this.activeOperations[0];
    const progress = Math.max(0, Math.min(100, Math.round(op.progress || 0)));
    const msg = op.message || op.type || "In progress...";

    this.container.innerHTML = `
      <div class="machines-status-spinner"></div>
      <div class="machines-status-msg">
        <strong>${escapeHtml(op.targetName || "Operation")}</strong>: ${escapeHtml(msg)} (${progress}%)
      </div>
      <div class="machines-status-bar-bg">
        <div class="machines-status-bar-fill" style="width: ${progress}%"></div>
      </div>
      ${this.activeOperations.length > 1 ? `<span class="machines-status-more">+${this.activeOperations.length - 1} more</span>` : ""}
    `;
  }
}
