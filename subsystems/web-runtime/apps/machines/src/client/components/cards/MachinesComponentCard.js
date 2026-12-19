function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesComponentCard — Component card displaying intent, status, IP, metrics, and actions (UX Correction #5, #13)
 * Follows the agent-app modular pattern: (host, callbacks) + mount(parentEl) + render(state).
 */
export class MachinesComponentCard {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks; // { onOpenConsole, onOpenTerminal, onStart, onStop, onDelete }
    this.container = null;
    this.component = null;
  }

  setComponent(component) {
    this.component = component;
    this.render();
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-card";
    parentEl.appendChild(this.container);
    this.render();
  }

  render() {
    if (!this.container || !this.component) return;
    this.container.innerHTML = "";

    const isRunning = this.component.live?.health === "running";
    const isVm = this.component.runtimeType === "incus-vm";
    const isSystemContainer = this.component.runtimeType === "incus-container";
    const isGui = isVm && (this.component.hardware?.gpu?.type === "virgl" || this.component.profile === "gui");

    let intentLabel = "App Container";
    let intentIcon = "bi-box";
    if (isVm) {
      intentLabel = isGui ? "VM (GUI Desktop)" : "VM (Console)";
      intentIcon = isGui ? "bi-display" : "bi-terminal";
    } else if (isSystemContainer) {
      intentLabel = "System Container";
      intentIcon = "bi-box-seam";
    }

    // Header
    const header = document.createElement("div");
    header.className = "machines-card-header";
    header.innerHTML = `
      <div>
        <div class="machines-card-title">
          <i class="bi ${intentIcon}" style="color:${isGui ? "var(--os-accent, #6366f1)" : "var(--machines-primary, #3b82f6)"}; margin-inline-end:6px;"></i>
          ${escapeHtml(this.component.name)}
        </div>
        <div class="machines-card-subtitle">${escapeHtml(this.host.t(intentLabel))}</div>
      </div>
      <span class="machines-state-pill ${isRunning ? "running" : "stopped"}">
        <span class="env-dot ${isRunning ? "running" : ""}"></span>
        ${escapeHtml(this.host.t(isRunning ? "Running" : "Stopped"))}
      </span>
    `;
    this.container.appendChild(header);

    // IP and specifications
    const specsRow = document.createElement("div");
    specsRow.className = "machines-card-components";
    const ip = this.component.live?.ipv4 || this.component.live?.ip || "—";
    const os = this.component.source?.reference || this.component.source?.alias || this.component.source?.type || "Linux";
    specsRow.innerHTML = `
      <span class="comp-chip"><i class="bi bi-hdd-network"></i> ${escapeHtml(ip)}</span>
      <span class="comp-chip"><i class="bi bi-disc"></i> ${escapeHtml(os)}</span>
    `;
    this.container.appendChild(specsRow);

    // Metrics
    const metricsRow = document.createElement("div");
    metricsRow.className = "machines-card-metrics";
    const cpuStr = this.component.live?.cpuPercent != null ? `${this.component.live.cpuPercent}%` : "—";
    const ramStr = this.component.live?.memoryUsedMb != null ? `${Math.round(this.component.live.memoryUsedMb)} MB` : "—";
    metricsRow.innerHTML = `
      <span><i class="bi bi-cpu"></i> ${cpuStr}</span>
      <span><i class="bi bi-memory"></i> ${ramStr}</span>
    `;
    this.container.appendChild(metricsRow);

    // Footer actions
    const footer = document.createElement("div");
    footer.className = "machines-card-footer";

    // Primary interaction: Open Desktop (for GUI VM) or Open Terminal (for Console VM / Container)
    if (isVm && isGui) {
      const consoleBtn = document.createElement("button");
      consoleBtn.type = "button";
      consoleBtn.className = "machines-btn machines-btn-secondary";
      consoleBtn.innerHTML = `<i class="bi bi-display"></i> ${escapeHtml(this.host.t("Open Desktop"))}`;
      consoleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onOpenConsole?.();
      });
      footer.appendChild(consoleBtn);
    } else {
      const terminalBtn = document.createElement("button");
      terminalBtn.type = "button";
      terminalBtn.className = "machines-btn machines-btn-secondary";
      terminalBtn.innerHTML = `<i class="bi bi-terminal"></i> ${escapeHtml(this.host.t("Open Terminal"))}`;
      terminalBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.callbacks.onOpenTerminal?.();
      });
      footer.appendChild(terminalBtn);
    }

    // Start / Stop lifecycle button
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
    footer.appendChild(actionBtn);

    // Logs button
    const logsBtn = document.createElement("button");
    logsBtn.type = "button";
    logsBtn.className = "machines-btn machines-btn-ghost";
    logsBtn.title = this.host.t("Live Logs");
    logsBtn.innerHTML = `<i class="bi bi-file-text"></i>`;
    logsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onOpenLogs?.();
    });
    footer.appendChild(logsBtn);

    // Metrics button
    const metricsBtn = document.createElement("button");
    metricsBtn.type = "button";
    metricsBtn.className = "machines-btn machines-btn-ghost";
    metricsBtn.title = this.host.t("Metrics & Performance");
    metricsBtn.innerHTML = `<i class="bi bi-speedometer2"></i>`;
    metricsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onOpenMetrics?.();
    });
    footer.appendChild(metricsBtn);

    // Delete button
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "machines-btn machines-btn-ghost text-danger";
    deleteBtn.title = this.host.t("Delete Component");
    deleteBtn.innerHTML = `<i class="bi bi-trash"></i>`;
    deleteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onDelete?.();
    });
    footer.appendChild(deleteBtn);

    this.container.appendChild(footer);

    // Right-click context menu
    this.container.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const menuItems = [
        { label: this.host.t("Open Overview in New Tab"), icon: "bi-box-arrow-up-right", action: () => this.callbacks.onOpenInNewTab?.("overview") },
        isVm ? { label: this.host.t("Open Display in New Tab"), icon: "bi-display", action: () => this.callbacks.onOpenInNewTab?.("display") } : null,
        { label: this.host.t("Open Terminal in New Tab"), icon: "bi-terminal", action: () => this.callbacks.onOpenInNewTab?.("terminal") },
        { label: this.host.t("Open Logs in New Tab"), icon: "bi-file-text", action: () => this.callbacks.onOpenInNewTab?.("logs") },
        { label: this.host.t("Open Metrics in New Tab"), icon: "bi-speedometer2", action: () => this.callbacks.onOpenInNewTab?.("metrics") },
        { type: "divider" },
        isRunning ? { label: this.host.t("Stop"), icon: "bi-stop-fill", action: () => this.callbacks.onStop?.() } : { label: this.host.t("Start"), icon: "bi-play-fill", action: () => this.callbacks.onStart?.() },
        { label: this.host.t("Restart"), icon: "bi-arrow-clockwise", action: () => this.callbacks.onRestart?.() },
        { type: "divider" },
        { label: this.host.t("Delete"), icon: "bi-trash", textClass: "text-danger", action: () => this.callbacks.onDelete?.() }
      ].filter(Boolean);

      this.host.showContextMenu?.(e.clientX, e.clientY, menuItems);
    });
  }

  destroy() {
    this.container?.remove();
  }
}
