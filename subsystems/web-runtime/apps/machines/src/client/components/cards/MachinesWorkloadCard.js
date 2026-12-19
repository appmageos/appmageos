function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesWorkloadCard — Clean card displaying components, state, CPU/RAM, and lifecycle actions (UX Correction #12)
 * Follows the agent-app modular pattern: (host, callbacks) + mount(parentEl) + render(state).
 */
export class MachinesWorkloadCard {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks; // { onOpen, onStart, onStop, onDelete, onExportBlueprint }
    this.container = null;
    this.workload = null;
    this.components = [];
    this.menuEl = null;
  }

  setWorkload(workload, components = []) {
    this.workload = workload;
    this.components = components;
    this.render();
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-card";
    parentEl.appendChild(this.container);
    this.render();
  }

  render() {
    if (!this.container || !this.workload) return;
    this.container.innerHTML = "";

    const isRunning = this.workload.live?.health === "running" || this.components.some(c => c.live?.health === "running");

    // Header: title, subtitle, state pill
    const header = document.createElement("div");
    header.className = "machines-card-header";
    header.innerHTML = `
      <div>
        <div class="machines-card-title">${escapeHtml(this.workload.name)}</div>
        <div class="machines-card-subtitle">${escapeHtml(this.workload.description || this.host.t("Workload"))}</div>
      </div>
      <span class="machines-state-pill ${isRunning ? "running" : "stopped"}">
        <span class="env-dot ${isRunning ? "running" : ""}"></span>
        ${escapeHtml(this.host.t(isRunning ? "Running" : "Stopped"))}
      </span>
    `;
    this.container.appendChild(header);

    // Component dots / chips
    const compRow = document.createElement("div");
    compRow.className = "machines-card-components";
    if (this.components.length === 0) {
      compRow.innerHTML = `<span style="font-size:0.75rem; color:var(--machines-muted, #94a3b8);">${escapeHtml(this.host.t("No components"))}</span>`;
    } else {
      for (const comp of this.components) {
        const compRunning = comp.live?.health === "running";
        const dot = document.createElement("span");
        dot.className = `comp-chip ${compRunning ? "running" : ""}`;
        dot.title = `${comp.name} (${comp.runtimeType})`;
        dot.innerHTML = `<span class="env-dot ${compRunning ? "running" : ""}"></span> ${escapeHtml(comp.name)}`;
        compRow.appendChild(dot);
      }
    }
    this.container.appendChild(compRow);

    // Metrics summary
    const metricsRow = document.createElement("div");
    metricsRow.className = "machines-card-metrics";
    const cpuStr = this.workload.live?.cpuPercent != null ? `${this.workload.live.cpuPercent}%` : "—";
    const ramStr = this.workload.live?.memoryUsedMb != null ? `${Math.round(this.workload.live.memoryUsedMb)} MB` : "—";
    metricsRow.innerHTML = `
      <span><i class="bi bi-cpu"></i> ${cpuStr}</span>
      <span><i class="bi bi-memory"></i> ${ramStr}</span>
    `;
    this.container.appendChild(metricsRow);

    // Footer actions
    const footer = document.createElement("div");
    footer.className = "machines-card-footer";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "machines-btn machines-btn-secondary";
    openBtn.innerHTML = `<i class="bi bi-box-arrow-in-up-right"></i> ${escapeHtml(this.host.t("Open"))}`;
    openBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onOpen?.();
    });

    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.className = `machines-btn ${isRunning ? "machines-btn-secondary" : "machines-btn-primary"}`;
    actionBtn.innerHTML = isRunning
      ? `<i class="bi bi-stop-fill"></i> ${escapeHtml(this.host.t("Stop"))}`
      : `<i class="bi bi-play-fill"></i> ${escapeHtml(this.host.t("Start"))}`;
    actionBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isRunning) this.callbacks.onStop?.();
      else this.callbacks.onStart?.();
    });

    // More menu (...)
    const moreWrap = document.createElement("div");
    moreWrap.style.position = "relative";
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "machines-btn machines-btn-ghost";
    moreBtn.innerHTML = `<i class="bi bi-three-dots"></i>`;

    this.menuEl = document.createElement("div");
    this.menuEl.className = "machines-dropdown-menu";
    this.menuEl.style.display = "none";
    this.menuEl.style.right = "0";

    const exportOpt = document.createElement("button");
    exportOpt.type = "button";
    exportOpt.className = "machines-dropdown-item";
    exportOpt.innerHTML = `<i class="bi bi-boxes"></i><span>${escapeHtml(this.host.t("Export Blueprint"))}</span>`;
    exportOpt.addEventListener("click", (e) => {
      e.stopPropagation();
      this.menuEl.style.display = "none";
      this.callbacks.onExportBlueprint?.();
    });

    const deleteOpt = document.createElement("button");
    deleteOpt.type = "button";
    deleteOpt.className = "machines-dropdown-item text-danger";
    deleteOpt.innerHTML = `<i class="bi bi-trash"></i><span>${escapeHtml(this.host.t("Delete Workload"))}</span>`;
    deleteOpt.addEventListener("click", (e) => {
      e.stopPropagation();
      this.menuEl.style.display = "none";
      this.callbacks.onDelete?.();
    });

    this.menuEl.append(exportOpt, deleteOpt);

    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const isOpen = this.menuEl.style.display === "flex";
      this.menuEl.style.display = isOpen ? "none" : "flex";
    });

    document.addEventListener("click", () => {
      if (this.menuEl) this.menuEl.style.display = "none";
    });

    moreWrap.append(moreBtn, this.menuEl);
    footer.append(openBtn, actionBtn, moreWrap);
    this.container.appendChild(footer);

    // Clicking card opens workload
    this.container.addEventListener("click", () => {
      this.callbacks.onOpen?.();
    });
  }

  destroy() {
    this.container?.remove();
  }
}
