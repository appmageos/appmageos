
import { escapeHtml } from "@appmage/app-sdk";
/**
 * MachinesCapabilityBar — Segmented Capability Switcher with VM Controls & Auto-Hiding Fullscreen HUD
 *
 * Sits at the top of any dedicated component view (Display, Terminal, Logs, Metrics).
 * When "3D Display" is active:
 *  - Integrates VM status indicator (running dot + VM name).
 *  - Consolidates VM actions into an "Actions ▾" dropdown menu (Auto-Scale, Send Keys, Screenshot, Reconnect).
 *  - Provides a "Pin" toggle to lock the header visible in fullscreen mode.
 *  - In fullscreen mode, automatically slides off-screen when unpinned, revealing smoothly on top-edge hover.
 */
export class MachinesCapabilityBar {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : console);
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.component = null;
    this.activeSurface = "terminal"; // "display" | "terminal" | "logs" | "metrics"
    this.isFullscreen = false;
    this.isPinned = false;
    this.autoScale = true;
    this.cursorMode = "local";
    this.statusText = "";
    this.isDropdownOpen = false;

    this._mouseMoveHandler = this._onMouseMove.bind(this);
    this._clickOutsideHandler = this._onClickOutside.bind(this);
    this._hudHideTimer = null;
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-capability-bar";
    this.render();
    parentEl.appendChild(this.container);

    document.addEventListener("mousemove", this._mouseMoveHandler);
    document.addEventListener("click", this._clickOutsideHandler);
  }

  setData(component, activeSurface, isFullscreen = false, options = {}) {
    this.component = component;
    this.activeSurface = activeSurface;
    this.isFullscreen = isFullscreen;
    if (options.isPinned !== undefined) this.isPinned = options.isPinned;
    if (options.autoScale !== undefined) this.autoScale = options.autoScale;
    if (options.cursorMode !== undefined) this.cursorMode = options.cursorMode;
    if (options.statusText !== undefined) this.statusText = options.statusText;
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const isVm = this.component?.runtimeType === "incus-vm";
    const isDisplay = this.activeSurface === "display";

    let barClass = "machines-capability-bar";
    if (this.isFullscreen) {
      barClass += " fullscreen-hud";
      if (this.isPinned) {
        barClass += " pinned revealed";
      } else if (this.isDropdownOpen) barClass += " revealed";
    }
    this.container.className = barClass;

    // 1. Left Section: VM Status & Info
    const leftControls = document.createElement("div");
    leftControls.className = "machines-bar-left";
    leftControls.style.cssText = "display:flex; align-items:center; gap:8px;";

    const compName = this.component?.name || this.host.t("Virtual Machine");
    const isRunning = this.component?.live?.health === "running";
    const badgeText = `(${this.host.t({ display: "Display", metrics: "Metrics", terminal: "Terminal", logs: "Live Logs" }[this.activeSurface] || this.activeSurface)})`;

    const vmInfo = document.createElement("div");
    vmInfo.className = "machines-bar-vm-info";
    vmInfo.title = this.statusText || compName;
    vmInfo.innerHTML = `
      <span class="env-dot ${isRunning ? "running" : ""}"></span>
      <span class="machines-bar-vm-name" style="font-weight:700; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(compName)}</span>
      <span style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(badgeText)}</span>
    `;
    leftControls.appendChild(vmInfo);
    this.container.appendChild(leftControls);

    // 2. Right Controls Section
    const rightControls = document.createElement("div");
    rightControls.className = "machines-bar-controls";
    rightControls.style.cssText = "display:flex; align-items:center; gap:8px;";

    // Actions Dropdown & Controls (only for Display)
    if (isDisplay) {

      // Actions Dropdown Trigger
      const dropdownWrap = document.createElement("div");
      dropdownWrap.className = "machines-capability-dropdown-wrap";
      dropdownWrap.style.position = "relative";

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = `machines-btn machines-btn-ghost capability-action-btn ${this.isDropdownOpen ? "active" : ""}`;
      actionBtn.title = this.host.t("Console Actions");
      actionBtn.innerHTML = `
        <i class="bi bi-three-dots-vertical"></i>
        <span>${escapeHtml(this.host.t("Actions"))}</span>
        <i class="bi bi-chevron-down" style="font-size:0.65rem; margin-inline-start:2px;"></i>
      `;
      actionBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.isDropdownOpen = !this.isDropdownOpen;
        this.render();
      });
      dropdownWrap.appendChild(actionBtn);

      // Dropdown Menu Popover
      if (this.isDropdownOpen) {
        const menu = document.createElement("div");
        menu.className = "machines-capability-dropdown";

        // Auto-Scale Option
        const autoscaleItem = document.createElement("div");
        autoscaleItem.className = "machines-dropdown-item action-autoscale";
        autoscaleItem.innerHTML = `
          <i class="bi ${this.autoScale ? "bi-check-lg" : "bi-app"}" style="color:${this.autoScale ? "var(--machines-primary, #6366f1)" : "var(--machines-muted)"};"></i>
          <span>${escapeHtml(this.host.t("Auto-Scale Display"))}</span>
          <span class="machines-dropdown-badge">${escapeHtml(this.host.t(this.autoScale ? "On" : "Off"))}</span>
        `;
        autoscaleItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.autoScale = !this.autoScale;
          this.callbacks.onToggleAutoscale?.(this.autoScale);
          this.render();
        });
        menu.appendChild(autoscaleItem);

        // Divider
        const div1 = document.createElement("div");
        div1.className = "machines-dropdown-divider";
        menu.appendChild(div1);

        // Send Ctrl+Alt+Del
        const cadItem = document.createElement("div");
        cadItem.className = "machines-dropdown-item action-cad";
        cadItem.innerHTML = `
          <i class="bi bi-keyboard"></i>
          <span>${escapeHtml(this.host.t("Send Ctrl+Alt+Del"))}</span>
        `;
        cadItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isDropdownOpen = false;
          this.callbacks.onSendKeyCombo?.("ctrl-alt-del");
          this.render();
        });
        menu.appendChild(cadItem);

        // Send Ctrl+Alt+Backspace
        const cabItem = document.createElement("div");
        cabItem.className = "machines-dropdown-item action-cab";
        cabItem.innerHTML = `
          <i class="bi bi-backspace"></i>
          <span>${escapeHtml(this.host.t("Send Ctrl+Alt+Backspace"))}</span>
        `;
        cabItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isDropdownOpen = false;
          this.callbacks.onSendKeyCombo?.("ctrl-alt-backspace");
          this.render();
        });
        menu.appendChild(cabItem);

        // Release Grab (Ctrl+Esc)
        const ungrabItem = document.createElement("div");
        ungrabItem.className = "machines-dropdown-item action-ungrab";
        ungrabItem.innerHTML = `
          <i class="bi bi-box-arrow-up-right"></i>
          <span>${escapeHtml(this.host.t("Release Grab (Ctrl+Esc)"))}</span>
        `;
        ungrabItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isDropdownOpen = false;
          this.callbacks.onUngrab?.();
          this.render();
        });
        menu.appendChild(ungrabItem);

        // Divider
        const div2 = document.createElement("div");
        div2.className = "machines-dropdown-divider";
        menu.appendChild(div2);

        // Toggle Cursor Mode
        const cursorItem = document.createElement("div");
        cursorItem.className = "machines-dropdown-item action-cursor";
        cursorItem.innerHTML = `
          <i class="bi bi-cursor"></i>
          <span>${escapeHtml(this.host.t("Cursor"))}: <strong>${escapeHtml(this.host.t(this.cursorMode === "local" ? "Moves freely" : "Stays in the machine"))}</strong></span>
        `;
        cursorItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cursorMode = this.cursorMode === "local" ? "captured" : "local";
          this.callbacks.onToggleCursorMode?.(this.cursorMode);
          this.render();
        });
        menu.appendChild(cursorItem);

        // Take Screenshot
        const snapItem = document.createElement("div");
        snapItem.className = "machines-dropdown-item action-screenshot";
        snapItem.innerHTML = `
          <i class="bi bi-camera"></i>
          <span>${escapeHtml(this.host.t("Take Screenshot"))}</span>
        `;
        snapItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isDropdownOpen = false;
          this.callbacks.onTakeScreenshot?.();
          this.render();
        });
        menu.appendChild(snapItem);

        // Reconnect
        const reconnectItem = document.createElement("div");
        reconnectItem.className = "machines-dropdown-item action-reconnect";
        reconnectItem.innerHTML = `
          <i class="bi bi-arrow-clockwise"></i>
          <span>${escapeHtml(this.host.t("Reconnect Console"))}</span>
        `;
        reconnectItem.addEventListener("click", (e) => {
          e.stopPropagation();
          this.isDropdownOpen = false;
          this.callbacks.onReconnect?.();
          this.render();
        });
        menu.appendChild(reconnectItem);

        dropdownWrap.appendChild(menu);
      }

      rightControls.appendChild(dropdownWrap);

      // Pin Header button (in fullscreen or display mode)
      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = `machines-btn machines-btn-ghost capability-pin-btn ${this.isPinned ? "pinned" : ""}`;
      pinBtn.title = this.isPinned
        ? this.host.t("Unpin Header (Auto-hide in Fullscreen)")
        : this.host.t("Pin Header (Keep Visible in Fullscreen)");
      pinBtn.innerHTML = `<i class="bi ${this.isPinned ? "bi-pin-fill" : "bi-pin"}"></i>`;
      pinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.isPinned = !this.isPinned;
        this.callbacks.onTogglePin?.(this.isPinned);
        this.render();
      });
      rightControls.appendChild(pinBtn);
    }

    // Fullscreen toggle button
    const fsBtn = document.createElement("button");
    fsBtn.type = "button";
    fsBtn.className = "machines-btn machines-btn-ghost capability-fs-btn";
    fsBtn.title = this.isFullscreen ? this.host.t("Exit Fullscreen (Esc)") : this.host.t("Fullscreen (F11)");
    fsBtn.innerHTML = this.isFullscreen
      ? `<i class="bi bi-fullscreen-exit"></i> <span>${escapeHtml(this.host.t("Exit Fullscreen"))}</span>`
      : `<i class="bi bi-arrows-fullscreen"></i>`;
    fsBtn.addEventListener("click", () => {
      this.isDropdownOpen = false;
      this.callbacks.onToggleFullscreen?.();
    });
    rightControls.appendChild(fsBtn);

    this.container.appendChild(rightControls);
    this.callbacks.onShown?.();
  }

  _onMouseMove(e) {
    if (!this.isFullscreen || !this.container) return;

    // Pinned or with its menu open it stays; else it comes when the mouse is at the top of the screen.
    if (this.isPinned || this.isDropdownOpen || e.clientY <= 50) this._reveal(true);
    else if (e.clientY > 80) this._reveal(false);
  }

  /** The page hears no mouse over an embedded picture, so the bar goes by itself; an open menu keeps it. */
  _reveal(shown) {
    clearTimeout(this._hudHideTimer);
    if (!this.container || !this.isFullscreen) return;
    if (this.container.classList.contains("revealed") !== shown) {
      this.container.classList.toggle("revealed", shown);
      this.callbacks.onShown?.();
    }
    if (shown && !this.isPinned) this._hudHideTimer = setTimeout(() => this._reveal(this.isDropdownOpen), 3500);
  }

  /** How much of the top of the whole screen the bar takes now. */
  shownHeight() {
    return this.isFullscreen && this.container?.classList.contains("revealed") ? this.container.offsetHeight : 0;
  }

  _onClickOutside(e) {
    if (this.isDropdownOpen && this.container && !this.container.contains(e.target)) {
      this.isDropdownOpen = false;
      this.render();
    }
  }

  destroy() {
    document.removeEventListener("mousemove", this._mouseMoveHandler);
    document.removeEventListener("click", this._clickOutsideHandler);
    clearTimeout(this._hudHideTimer);
    this.container?.remove();
  }
}
