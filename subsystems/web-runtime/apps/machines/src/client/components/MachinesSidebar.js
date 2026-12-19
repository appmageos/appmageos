function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesSidebar — Environment-Scoped Contextual Navigation
 *
 * Rendered ONLY when an Environment overview is active.
 * Provides fast sub-navigation (Workloads vs All Machines) and live resource telemetry.
 */
export class MachinesSidebar {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks; // { onSubNav }
    this.container = null;
    this.environments = [];
    this.currentEnvId = null;
    this.currentSubNav = "workloads"; // "workloads" | "all-machines"
    this.envTitleEl = null;
    this.envSubtitleEl = null;
    this.subNavEl = null;
    this.cpuValueEl = null;
    this.ramValueEl = null;
  }

  mount(parentEl) {
    this.container = document.createElement("aside");
    this.container.className = "machines-sidebar";
    this.container.setAttribute("data-os-adaptive", "sidebar");

    // 1. Environment Info Header
    const envHeader = document.createElement("div");
    envHeader.className = "machines-sidebar-env-header";
    envHeader.style.cssText = `
      padding: 16px 14px 12px 14px;
      border-bottom: 1px solid var(--machines-border);
      margin-bottom: 8px;
    `;

    this.envTitleEl = document.createElement("div");
    this.envTitleEl.style.cssText = "font-size:0.9375rem; font-weight:700; color:var(--os-text-primary, #fff); display:flex; align-items:center; gap:8px;";
    this.envTitleEl.innerHTML = `<span class="env-dot"></span> <span data-i18n="Environment">Environment</span>`;

    this.envSubtitleEl = document.createElement("div");
    this.envSubtitleEl.style.cssText = "font-size:0.75rem; color:var(--os-text-muted, #94a3b8); margin-top:4px;";
    this.envSubtitleEl.textContent = (globalThis.translationManager?.t("Isolated compute workspace") ?? "Isolated compute workspace");

    envHeader.append(this.envTitleEl, this.envSubtitleEl);
    this.container.appendChild(envHeader);

    // 2. Contextual Sub-Navigation
    this.subNavEl = document.createElement("nav");
    this.subNavEl.className = "os-sidebar-section machines-sidebar-subnav";
    this.subNavEl.style.cssText = "display:flex; flex-direction:column; padding:0 var(--os-sidebar-padding); flex:1; min-inline-size:0;";
    this.container.appendChild(this.subNavEl);
    this.renderSubNav();

    // 3. Resource Strip at Bottom
    const resourceStrip = document.createElement("div");
    resourceStrip.className = "machines-sidebar-resources";
    resourceStrip.style.cssText = `
      margin-top: auto;
      padding: 12px 14px;
      border-top: 1px solid var(--machines-border);
      display: flex;
      justify-content: space-between;
      font-size: 0.75rem;
      color: var(--os-text-muted, #94a3b8);
    `;

    resourceStrip.innerHTML = `
      <div style="display:flex; align-items:center; gap:6px;">
        <i class="bi bi-cpu" style="color:var(--os-accent, #6366f1);"></i>
        <span>CPU <strong class="val-cpu" style="color:var(--os-text-primary, #fff);">—</strong></span>
      </div>
      <div style="display:flex; align-items:center; gap:6px;">
        <i class="bi bi-memory" style="color:var(--os-accent, #6366f1);"></i>
        <span>RAM <strong class="val-ram" style="color:var(--os-text-primary, #fff);">—</strong></span>
      </div>
    `;

    this.cpuValueEl = resourceStrip.querySelector(".val-cpu");
    this.ramValueEl = resourceStrip.querySelector(".val-ram");
    this.container.appendChild(resourceStrip);

    parentEl.appendChild(this.container);
  }

  setEnvironments(environments, activeEnvId = null) {
    this.environments = Array.isArray(environments) ? environments : [];
    this.currentEnvId = activeEnvId || this.environments[0]?.id || null;
    this.updateEnvInfo();
  }

  setScope(scope) {
    if (scope?.type === "environment") {
      this.currentEnvId = scope.id;
      this.updateEnvInfo();
    }
  }

  updateEnvInfo() {
    const env = this.environments.find(e => e.id === this.currentEnvId) || this.environments[0];
    if (!env || !this.envTitleEl) return;

    const isRunning = env.live?.health === "running";
    this.envTitleEl.innerHTML = `
      <span class="env-dot ${isRunning ? "running" : ""}"></span>
      <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(env.name)}</span>
    `;

    if (this.envSubtitleEl) {
      this.envSubtitleEl.textContent = env.description || this.host.t("Active compute environment");
    }
  }

  renderSubNav() {
    if (!this.subNavEl) return;
    this.subNavEl.innerHTML = "";

    const items = [
      { id: "workloads", label: "Workloads", icon: "bi-layers" },
      { id: "all-machines", label: "All Machines & Containers", icon: "bi-grid" }
    ];

    for (const item of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = this.currentSubNav === item.id;
      btn.className = `os-sidebar-item machines-nav-item ${isSelected ? "active" : ""}`; // UI kit: look from --os-sidebar-* tokens
      btn.title = this.host.t(item.label);

      btn.innerHTML = `
        <i class="bi ${item.icon}"></i>
        <span>${escapeHtml(this.host.t(item.label))}</span>
      `;

      btn.addEventListener("click", () => {
        this.currentSubNav = item.id;
        this.renderSubNav();
        this.callbacks.onSubNav?.(item.id);
      });

      this.subNavEl.appendChild(btn);
    }
  }

  updateMetrics(cpuPercent, ramMb) {
    if (this.cpuValueEl) {
      this.cpuValueEl.textContent = cpuPercent != null ? `${cpuPercent}%` : "—";
    }
    if (this.ramValueEl) {
      this.ramValueEl.textContent = ramMb != null ? `${Math.round(ramMb)} MB` : "—";
    }
  }
}
