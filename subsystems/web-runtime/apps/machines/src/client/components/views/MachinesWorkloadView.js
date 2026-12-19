import { MachinesComponentCard } from "../cards/MachinesComponentCard.js";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesWorkloadView — Workspace view for an individual Workload and its components (UX Correction #2, #13)
 * Follows the agent-app modular pattern: (host, callbacks) + mount(parentEl) + render(state).
 */
export class MachinesWorkloadView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.workload = null;
    this.components = [];
    this.cardInstances = [];
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-workload-view";
    parentEl.appendChild(this.container);
    this.render();
  }

  setWorkloadData(workload, components) {
    this.workload = workload;
    this.components = components || [];
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    if (!this.workload) {
      this.container.innerHTML = `
        <div class="machines-empty-state">
          <i class="bi bi-layers machines-empty-icon"></i>
          <div class="machines-empty-title">${escapeHtml(this.host.t("No Workload Selected"))}</div>
        </div>
      `;
      return;
    }

    const isRunning = this.workload.live?.health === "running" || this.components.some(c => c.live?.health === "running");

    // Header
    const header = document.createElement("div");
    header.className = "machines-env-header";
    header.innerHTML = `
      <div class="machines-env-info">
        <div class="machines-env-title-row">
          <h2 class="machines-env-title">${escapeHtml(this.workload.name)}</h2>
          <span class="machines-state-pill ${isRunning ? "running" : "stopped"}">
            <span class="env-dot ${isRunning ? "running" : ""}"></span>
            ${escapeHtml(this.host.t(isRunning ? "Running" : "Stopped"))}
          </span>
        </div>
        <p class="machines-env-desc">${escapeHtml(this.workload.description || this.host.t("Workload"))}</p>
      </div>
      <div style="display:flex; gap:10px; align-items:center;">
        <button class="machines-btn ${isRunning ? "machines-btn-secondary" : "machines-btn-primary"} action-toggle-workload">
          <i class="bi ${isRunning ? "bi-stop-fill" : "bi-play-fill"}"></i>
          ${escapeHtml(this.host.t(isRunning ? "Stop Workload" : "Start Workload"))}
        </button>
        <button class="machines-btn machines-btn-secondary action-add-comp">
          <i class="bi bi-plus-lg"></i> ${escapeHtml(this.host.t("Add Component"))}
        </button>
      </div>
    `;

    header.querySelector(".action-toggle-workload").addEventListener("click", () => {
      if (isRunning) this.host.stopWorkload(this.workload.id);
      else this.host.startWorkload(this.workload.id);
    });

    header.querySelector(".action-add-comp").addEventListener("click", () => {
      this.host.showCreateComponentDialog(this.workload.id, this.workload.environmentId);
    });

    this.container.appendChild(header);

    // Section title
    const sectionTitle = document.createElement("div");
    sectionTitle.className = "os-sidebar-heading machines-nav-section-title";
    sectionTitle.textContent = this.host.t("Components");
    this.container.appendChild(sectionTitle);

    // Components grid
    const grid = document.createElement("div");
    grid.className = "machines-card-grid";

    this.cardInstances = [];
    if (this.components.length === 0) {
      grid.innerHTML = `
        <div class="machines-empty-state" style="grid-column: 1 / -1;">
          <i class="bi bi-cpu machines-empty-icon"></i>
          <div class="machines-empty-title">${escapeHtml(this.host.t("No components in this workload"))}</div>
          <div class="machines-empty-sub">${escapeHtml(this.host.t("Add a Virtual Machine or Container to this workload."))}</div>
        </div>
      `;
    } else {
      for (const comp of this.components) {
        const card = new MachinesComponentCard(this.host, {
          onOpenConsole: () => this.host.openComponentConsole(comp),
          onOpenTerminal: () => this.host.openComponentTerminal(comp),
          onOpenLogs: () => this.host.openComponentLogs?.(comp),
          onOpenMetrics: () => this.host.openComponentMetrics?.(comp),
          onStart: () => this.host.startComponent(comp.id),
          onStop: () => this.host.stopComponent(comp.id),
          onRestart: () => this.host.restartComponent?.(comp.id),
          onDelete: () => this.host.deleteComponent(comp.id),
          onOpenInNewTab: (subView) => this.host.openComponentInNewTab?.(comp, subView)
        });
        card.setComponent(comp);
        card.mount(grid);
        this.cardInstances.push(card);
      }
    }

    this.container.appendChild(grid);
  }

  destroy() {
    for (const card of this.cardInstances) {
      card.destroy?.();
    }
    this.cardInstances = [];
    this.container?.remove();
  }
}
