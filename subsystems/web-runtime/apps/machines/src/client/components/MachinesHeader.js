function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesHeader — Unified Context Bar
 * Features Scope Combobox, Quick Switcher, Universal Dropdowns, and New Resource Triggers.
 */
export class MachinesHeader {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;

    this.environments = [];
    this.workloads = [];
    this.components = [];
    this.currentScope = { type: "environment", id: null };
    this.activeComponent = null;
    this.activeSubView = "terminal";

    this.scopeMenuEl = null;
    this.switchMenuEl = null;

    this.onWindowClick = this.handleWindowClick.bind(this);
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-header";
    this.container.style.cssText = `
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 42px;
      min-height: 42px;
      padding: 0 14px;
      background: var(--machines-sidebar-bg, var(--os-surface-1));
      border-bottom: 1px solid var(--machines-border);
      color: var(--os-text-primary);
      z-index: 100;
      user-select: none;
    `;
    parentEl.appendChild(this.container);

    this.leftNavEl = document.createElement("div");
    this.leftNavEl.className = "machines-header-left";
    this.leftNavEl.style.cssText = "display: flex; align-items: center; gap: 8px;";
    this.container.appendChild(this.leftNavEl);

    this.centerEl = document.createElement("div");
    this.centerEl.className = "machines-header-center";
    this.centerEl.style.cssText = "display: flex; align-items: center; gap: 8px;";
    this.container.appendChild(this.centerEl);

    this.rightControlsEl = document.createElement("div");
    this.rightControlsEl.className = "machines-header-right";
    this.rightControlsEl.style.cssText = "display: flex; align-items: center; gap: 8px;";
    this.container.appendChild(this.rightControlsEl);

    this.render();
    window.addEventListener("click", this.onWindowClick);
  }

  handleWindowClick(e) {
    if (this.scopeMenuEl && !this.scopeMenuEl.contains(e.target) && !e.target.closest(".machines-scope-btn")) {
      this.scopeMenuEl.style.display = "none";
    }
    if (this.switchMenuEl && !this.switchMenuEl.contains(e.target) && !e.target.closest(".machines-switch-btn")) {
      this.switchMenuEl.style.display = "none";
    }
    const newMenu = this.container?.querySelector(".new-menu-popup");
    if (newMenu && !newMenu.contains(e.target) && !e.target.closest(".action-new-main")) {
      newMenu.style.display = "none";
    }
  }

  setScope(currentScope, environments) {
    if (currentScope) this.currentScope = currentScope;
    if (environments) this.environments = environments;
    this.render();
  }

  setContext(activeComponent, activeSubView) {
    this.activeComponent = activeComponent;
    this.activeSubView = activeSubView;
    this.render();
  }

  updateState({ environments, workloads, components, currentScope, activeComponent, activeSubView }) {
    if (environments) this.environments = environments;
    if (workloads) this.workloads = workloads;
    if (components) this.components = components;
    if (currentScope) this.currentScope = currentScope;
    if (activeComponent !== undefined) this.activeComponent = activeComponent;
    if (activeSubView !== undefined) this.activeSubView = activeSubView;
    this.render();
  }

  render() {
    if (!this.container) return;
    this.leftNavEl.innerHTML = "";
    this.centerEl.innerHTML = "";
    this.rightControlsEl.innerHTML = "";

    // 1. Scope Combobox
    const scopeWrap = document.createElement("div");
    scopeWrap.style.cssText = "position:relative; display:inline-block;";

    let scopeLabel = "Launchpad";
    let scopeIcon = "bi-compass";
    let statusDot = "";

    if (this.currentScope.type === "launchpad") {
      scopeLabel = "Launchpad (Hub)";
      scopeIcon = "bi-compass";
    } else if (this.currentScope.type === "environment") {
      const env = this.environments.find(e => e.id === this.currentScope.id) || this.environments[0];
      if (env) {
        scopeLabel = env.name;
        const isRunning = env.live?.health === "running";
        statusDot = `<span class="env-dot ${isRunning ? "running" : ""}" style="margin-inline-end:6px;"></span>`;
      }
    } else if (this.currentScope.type === "blueprints") {
      scopeLabel = "Blueprints";
      scopeIcon = "bi-boxes";
    } else if (this.currentScope.type === "images") {
      scopeLabel = "Images";
      scopeIcon = "bi-disc";
    }

    const scopeBtn = document.createElement("button");
    scopeBtn.type = "button";
    scopeBtn.className = "machines-scope-btn";
    scopeBtn.style.cssText = `
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      background: var(--os-surface-2, #f1f5f9);
      border: 1px solid var(--machines-border);
      border-radius: var(--os-radius-md, 8px);
      color: var(--os-text-primary);
      font-size: 0.8125rem;
      font-weight: 650;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    `;
    scopeBtn.innerHTML = `
      ${statusDot ? statusDot : `<i class="bi ${scopeIcon}" style="color:var(--os-accent, #6366f1);"></i>`}
      <span>${escapeHtml(scopeLabel)}</span>
      <i class="bi bi-chevron-down" style="font-size:0.6875rem; color:var(--machines-muted);"></i>
    `;

    scopeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleScopeMenu();
    });

    this.scopeMenuEl = document.createElement("div");
    this.scopeMenuEl.className = "machines-scope-menu";
    this.scopeMenuEl.style.cssText = `
      position: absolute;
      top: calc(100% + 6px);
      left: 0;
      min-width: 230px;
      background: var(--machines-card-bg, var(--os-surface-1));
      border: 1px solid var(--machines-border);
      border-radius: var(--os-radius-md, 10px);
      box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.18));
      backdrop-filter: var(--os-surface-overlay-blur, blur(24px));
      padding: 6px;
      display: none;
      flex-direction: column;
      gap: 2px;
      z-index: 100000;
    `;

    scopeWrap.appendChild(scopeBtn);
    scopeWrap.appendChild(this.scopeMenuEl);
    this.leftNavEl.appendChild(scopeWrap);

    // 2. Dedicated Tab Quick-Switcher
    if (this.activeComponent) {
      const switchWrap = document.createElement("div");
      switchWrap.style.cssText = "position:relative; display:inline-block;";

      const isVm = this.activeComponent.runtimeType?.includes("vm");
      const compIcon = isVm ? "bi-display" : "bi-box-seam";

      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "machines-switch-btn machines-scope-btn";
      switchBtn.style.cssText = `
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        background: var(--os-surface-2, #f1f5f9);
        border: 1px solid var(--machines-border);
        border-radius: var(--os-radius-md, 8px);
        color: var(--os-text-primary);
        font-size: 0.8125rem;
        cursor: pointer;
      `;
      switchBtn.innerHTML = `
        <i class="bi ${compIcon}" style="color:var(--os-accent, #6366f1);"></i>
        <span>${escapeHtml(this.activeComponent.name)} (${escapeHtml(this.activeSubView || "terminal")})</span>
        <i class="bi bi-chevron-down" style="font-size:0.625rem; color:var(--machines-muted); margin-inline-start:4px;"></i>
      `;

      switchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleSwitchMenu();
      });

      this.switchMenuEl = document.createElement("div");
      this.switchMenuEl.className = "machines-scope-menu";
      this.switchMenuEl.style.cssText = `
        position: absolute;
        top: calc(100% + 6px);
        left: 0;
        min-width: 210px;
        background: var(--machines-card-bg, var(--os-surface-1));
        border: 1px solid var(--machines-border);
        border-radius: var(--os-radius-md, 10px);
        box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.18));
        backdrop-filter: var(--os-surface-overlay-blur, blur(24px));
        padding: 6px;
        display: none;
        flex-direction: column;
        gap: 2px;
        z-index: 100000;
      `;

      switchWrap.appendChild(switchBtn);
      switchWrap.appendChild(this.switchMenuEl);
      this.leftNavEl.appendChild(switchWrap);
    }

    // 3. Right Controls: + New Dropdown
    const newWrap = document.createElement("div");
    newWrap.style.cssText = "position:relative; display:inline-block;";

    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "machines-btn machines-btn-primary action-new-main";
    newBtn.style.cssText = "padding:4px 12px; font-size:0.8125rem;";
    newBtn.innerHTML = `<i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.host.t("New"))}</span> <i class="bi bi-chevron-down" style="font-size:0.625rem; margin-inline-start:2px;"></i>`;

    const newMenu = document.createElement("div");
    newMenu.className = "machines-scope-menu new-menu-popup";
    newMenu.style.cssText = `
      position: absolute;
      top: calc(100% + 6px);
      right: 0;
      min-width: 230px;
      background: var(--machines-card-bg, var(--os-surface-1));
      border: 1px solid var(--machines-border);
      border-radius: var(--os-radius-md, 10px);
      box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.18));
      backdrop-filter: var(--os-surface-overlay-blur, blur(24px));
      padding: 6px;
      display: none;
      flex-direction: column;
      gap: 2px;
      z-index: 100000;
    `;

    newMenu.innerHTML = `
      <div class="machines-scope-menu-item action-menu-vm">
        <i class="bi bi-display" style="color:var(--os-accent, #6366f1);"></i>
        <span>${escapeHtml(this.host.t("Virtual Machine"))}</span>
      </div>
      <div class="machines-scope-menu-item action-menu-container">
        <i class="bi bi-box" style="color:var(--os-info);"></i>
        <span>${escapeHtml(this.host.t("Application Container"))}</span>
      </div>
      <div class="machines-scope-menu-item action-menu-system-container">
        <i class="bi bi-box-seam" style="color:var(--os-success);"></i>
        <span>${escapeHtml(this.host.t("System Container"))}</span>
      </div>
      <div style="height:1px; background:var(--machines-border); margin:4px 0;"></div>
      <div class="machines-scope-menu-item action-menu-env">
        <i class="bi bi-folder-plus" style="color:var(--os-warning);"></i>
        <span>${escapeHtml(this.host.t("Environment / Workspace"))}</span>
      </div>
    `;

    newMenu.querySelector(".action-menu-vm")?.addEventListener("click", () => {
      this.callbacks.onNewVm?.();
      newMenu.style.display = "none";
    });
    newMenu.querySelector(".action-menu-container")?.addEventListener("click", () => {
      this.callbacks.onNewContainer?.();
      newMenu.style.display = "none";
    });
    newMenu.querySelector(".action-menu-system-container")?.addEventListener("click", () => {
      this.callbacks.onNewSystemContainer?.();
      newMenu.style.display = "none";
    });
    newMenu.querySelector(".action-menu-env")?.addEventListener("click", () => {
      this.callbacks.onNewEnv?.();
      newMenu.style.display = "none";
    });

    newBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      newMenu.style.display = newMenu.style.display === "flex" ? "none" : "flex";
    });

    newWrap.appendChild(newBtn);
    newWrap.appendChild(newMenu);
    this.rightControlsEl.appendChild(newWrap);
  }

  toggleScopeMenu() {
    if (!this.scopeMenuEl) return;
    const isVisible = this.scopeMenuEl.style.display === "flex";
    if (isVisible) {
      this.scopeMenuEl.style.display = "none";
      return;
    }

    this.scopeMenuEl.innerHTML = `
      <div class="machines-scope-menu-item ${this.currentScope.type === "launchpad" ? "active" : ""}" data-type="launchpad">
        <i class="bi bi-compass" style="color:var(--os-accent, #6366f1);"></i>
        <span>${escapeHtml(this.host.t("Launchpad (Hub)"))}</span>
      </div>

      <div style="height:1px; background:var(--machines-border); margin:4px 0;"></div>
      <div style="font-size:0.6875rem; color:var(--machines-muted); font-weight:700; text-transform:uppercase; padding:4px 8px;">
        ${escapeHtml(this.host.t("Compute Environments"))}
      </div>
    `;

    for (const env of this.environments) {
      const isSelected = this.currentScope.type === "environment" && this.currentScope.id === env.id;
      const isRunning = env.live?.health === "running";

      const item = document.createElement("div");
      item.className = `machines-scope-menu-item ${isSelected ? "active" : ""}`;
      item.dataset.type = "environment";
      item.dataset.id = env.id;

      item.innerHTML = `
        <span class="env-dot ${isRunning ? "running" : ""}"></span>
        <span style="flex:1;">${escapeHtml(env.name)}</span>
        ${env.isDefault ? `<span class="machines-env-badge" style="font-size:0.625rem;">${escapeHtml(this.host.t("Default"))}</span>` : `
          <button type="button" class="machines-mini-btn action-del-env" title="Delete Environment" data-i18n-title="Delete Environment" style="width:20px; height:20px; opacity:0.6;">
            <i class="bi bi-trash" style="font-size:0.6875rem;"></i>
          </button>
        `}
      `;

      item.querySelector(".action-del-env")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        const confirmed = await this.host.confirmDestructive(`Delete environment "${env.name}"?`, { title: "Delete Environment", isDestructive: true });
        if (confirmed) {
          this.host.deleteEnvironment?.(env.id);
          this.scopeMenuEl.style.display = "none";
        }
      });

      this.scopeMenuEl.appendChild(item);
    }

    const newEnvItem = document.createElement("div");
    newEnvItem.className = "machines-scope-menu-item action-new-env-scope";
    newEnvItem.style.cssText = "color:var(--os-accent, #6366f1); font-weight:600;";
    newEnvItem.innerHTML = `
      <i class="bi bi-plus-lg"></i>
      <span>${escapeHtml(this.host.t("New Environment..."))}</span>
    `;
    newEnvItem.addEventListener("click", () => {
      this.callbacks.onNewEnv?.();
      this.scopeMenuEl.style.display = "none";
    });
    this.scopeMenuEl.appendChild(newEnvItem);

    // Global Catalogs (Blueprints and Images)
    const catDivider = document.createElement("div");
    catDivider.style.cssText = "height:1px; background:var(--machines-border); margin:4px 0;";
    this.scopeMenuEl.appendChild(catDivider);

    const catalogs = [
      { type: "blueprints", icon: "bi-boxes", label: this.host.t("Blueprints Catalog") },
      { type: "images", icon: "bi-disc", label: this.host.t("Images Catalog") }
    ];

    for (const cat of catalogs) {
      const isSelected = this.currentScope.type === cat.type;
      const item = document.createElement("div");
      item.className = `machines-scope-menu-item ${isSelected ? "active" : ""}`;
      item.dataset.type = cat.type;
      item.innerHTML = `
        <i class="bi ${cat.icon}" style="color:var(--os-accent, #6366f1);"></i>
        <span>${escapeHtml(cat.label)}</span>
      `;
      this.scopeMenuEl.appendChild(item);
    }

    this.scopeMenuEl.querySelectorAll(".machines-scope-menu-item[data-type]").forEach(el => {
      el.addEventListener("click", () => {
        const type = el.dataset.type;
        const id = el.dataset.id || null;
        this.callbacks.onSelectScope?.({ type, id });
        this.scopeMenuEl.style.display = "none";
      });
    });

    this.scopeMenuEl.style.display = "flex";
  }

  toggleSwitchMenu() {
    if (!this.switchMenuEl) return;
    const isVisible = this.switchMenuEl.style.display === "flex";
    if (isVisible) {
      this.switchMenuEl.style.display = "none";
      return;
    }

    const views = [
      { id: "terminal", icon: "bi-terminal", label: "Interactive Terminal" },
      { id: "logs", icon: "bi-file-text", label: "Live Container Logs" },
      { id: "metrics", icon: "bi-speedometer2", label: "Live Telemetry & Metrics" },
      { id: "display", icon: "bi-display", label: "SPICE / VirGL Display" }
    ];

    this.switchMenuEl.innerHTML = `
      <div style="font-size:0.6875rem; color:var(--machines-muted); font-weight:700; text-transform:uppercase; padding:4px 8px;">
        ${escapeHtml(this.host.t("Switch Surface View"))}
      </div>
    `;

    for (const v of views) {
      const item = document.createElement("div");
      item.className = `machines-scope-menu-item ${this.activeSubView === v.id ? "active" : ""}`;
      item.innerHTML = `
        <i class="bi ${v.icon}"></i>
        <span>${escapeHtml(this.host.t(v.label))}</span>
      `;
      item.addEventListener("click", () => {
        this.callbacks.onSelectSubView?.(v.id);
        this.switchMenuEl.style.display = "none";
      });
      this.switchMenuEl.appendChild(item);
    }

    this.switchMenuEl.style.display = "flex";
  }

  destroy() {
    window.removeEventListener("click", this.onWindowClick);
    this.container?.remove();
  }
}
