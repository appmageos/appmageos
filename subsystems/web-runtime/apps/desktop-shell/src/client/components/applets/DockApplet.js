import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { getEffectiveDockSettings } from "@appmage/app-sdk/presets";

export class DockApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.panelContext = config.panelContext || this.panel?.panelContext;
    this.dockComponent = null;
    this.isMounting = false;
    this._lastDockStyle = null;
  }

  async render() {
    this.element = this.el("div", "os-panel-center-dock-container");
    this.element.style.display = "flex";
    this.element.style.alignItems = "center";
    this.element.style.height = "100%";

    // Listen for dock settings changes so we can remount/unmount reactively
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._settingsChangedHandler = (data) => {
        if (data.name === "dock") this._onDockSettingsChanged(data.settings);
      };
      socket.on("SETTINGS_CHANGED", this._settingsChangedHandler);
    }

    // Also listen to localStorage (cross-window sync)
    this._storageHandler = (e) => {
      if (e.key === "appmage.dock.settings") {
        try {
          this._onDockSettingsChanged(JSON.parse(e.newValue || "{}"));
        } catch {}
      }
    };
    window.addEventListener("storage", this._storageHandler);

    this.mountDock();
    return this.element;
  }

  _onDockSettingsChanged(dockSettings) {
    const presetMode = this.panel?.panelSettings?.presetMode === "custom"
      ? "custom"
      : (this.panel?.panelSettings?.presetMode || document.documentElement.dataset.preset || "classic");
    const effective = getEffectiveDockSettings(dockSettings || {}, presetMode);
    const newStyle = effective.style || "nested";

    if (newStyle === this._lastDockStyle) return; // no change
    this.log.info(`Dock style changed: ${this._lastDockStyle} → ${newStyle}`);

    this.destroyDock();
    this.element.style.display = "flex";
    this.mountDock(effective);
  }

  mountDock(knownSettings) {
    if (this.dockComponent || this.isMounting) return;
    this.isMounting = true;

    const doMount = (dockSettings) => {
      const presetMode = this.panel?.panelSettings?.presetMode === "custom"
        ? "custom"
        : (this.panel?.panelSettings?.presetMode || document.documentElement.dataset.preset || "classic");
      const effectiveDock = getEffectiveDockSettings(dockSettings || {}, presetMode);
      this._lastDockStyle = effectiveDock.style || "nested";

      this.element.style.display = "flex";
      this.element.innerHTML = "";
      this.element.append(this.appsButton());
      const tDock = Date.now();
      this.createManagedComponent("OsDesktopDock", this.element, {
        name: "dock",
        type: "OsDesktopDock",
        panelContext: this.panelContext,
        panel: this.panel,
        appletId: this.config.appletId,
        nested: true
      }).then((comp) => {
        this.dockComponent = comp;
        this.isMounting = false;
        this.log.info(`OsDesktopDock mounted in ${Date.now() - tDock}ms`);
      }).catch(err => {
        this.isMounting = false;
        this.log.error("Failed to mount nested dock in panel center:", err);
      });
    };

    if (knownSettings) {
      doMount(knownSettings);
    } else {
      this.rpc("OSConfigurationRpc.getSettings", { name: "dock" }).then(doMount).catch(err => {
        this.isMounting = false;
        this.log.warn("Failed to get dock settings in panel", err);
      });
    }
  }

  /**
   * The apps button that sits in the dock's own row (a Start button before the icons, or a
   * show-apps button after them). Hidden unless the theme asks for it (data-dock-apps-button,
   * theme-ux.css); then the panel's separate launcher button steps aside.
   */
  appsButton() {
    const t = (text) => globalThis.translationManager?.t(text) ?? text;
    const button = this.el("button", "os-panel-button os-dock-apps");
    button.type = "button";
    button.dataset.action = "launcher";
    button.setAttribute("aria-label", t("Show apps"));
    button.title = t("Show Applications");
    button.innerHTML = `<i class="bi bi-grid-3x3-gap-fill"></i>`;
    button.addEventListener("click", () => this.panel?.openShellOverlay?.("launcher"));
    return button;
  }

  destroyDock() {
    if (this.dockComponent) {
      this.dockComponent.destroy();
      this.dockComponent = null;
    }
    this.element.innerHTML = "";
    this._lastDockStyle = null;
  }

  destroy() {
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this._settingsChangedHandler) {
      socket.off("SETTINGS_CHANGED", this._settingsChangedHandler);
    }
    if (this._storageHandler) {
      window.removeEventListener("storage", this._storageHandler);
    }
    this.destroyDock();
    super.destroy();
  }
}
