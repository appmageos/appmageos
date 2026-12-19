import { savePageCopy } from "../core/savePageCopy.js";
import { DesktopComponentBase } from "./DesktopComponentBase.js";

export class OSThemeSelector extends DesktopComponentBase {
  async initialize() {
    // Every app layout mounts this first, and layout components mount one after
    // another, so waiting here for the appearance settings held every app's own mount for a
    // round trip (about 100 ms of a cold open). The page already wears the saved theme
    // (data-bs-theme from localStorage, set at client start); the settings revalidate it after.
    this.revalidated = this.applyTheme().catch(error => this.log?.warn?.("Theme revalidation failed", { error: error?.message }));

    // 1. Listen to real-time configuration changes via Socket.io
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this.settingsChangedHandler = (data) => {
        if (data.name === "appearance" && data.settings) {
          this.applyAppearance(data.settings);
        }
      };
      socket.on("SETTINGS_CHANGED", this.settingsChangedHandler);
    }

    // 2. Listen to storage events as a robust instant local sync fallback
    this.storageHandler = (e) => {
      if (e.key === "theme") {
        const newTheme = e.newValue || "dark";
        this.handleThemeUpdate(newTheme);
      }
    };
    window.addEventListener("storage", this.storageHandler);

    // 3. Listen to focus and visibilitychange to re-sync theme when window is restored/unhidden
    this.focusHandler = () => {
      this.applyTheme();
    };
    window.addEventListener("focus", this.focusHandler);
    document.addEventListener("visibilitychange", this.focusHandler);

    await super.initialize();
  }

  async applyTheme() {
    let appearance = null;
    try {
      // Attempt to retrieve true user settings from OS configuration service
      appearance = await this.rpc("OSConfigurationRpc.getSettings", { name: "appearance" });
    } catch (err) {
      try {
        // If unauthenticated (public role/login screen), fetch securely from getGreeterSettings
        const greeter = await this.rpc("OSConfigurationRpc.getGreeterSettings");
        appearance = { theme: greeter?.theme };
      } catch (gErr) {
        // Ignore
      }
    }

    this.applyAppearance({ theme: localStorage.getItem("theme") || "dark", ...(appearance || {}) });
  }

  applyAppearance(settings = {}) {
    const root = document.documentElement;
    const normalized = this.appClient.appearance?.apply(settings) || settings;
    this.handleThemeUpdate(normalized.theme || root.getAttribute("data-bs-theme") || "dark");
  }

  handleThemeUpdate(newTheme) {
    const currentTheme = document.documentElement.getAttribute("data-bs-theme");
    if (newTheme !== currentTheme) {
      document.documentElement.setAttribute("data-bs-theme", newTheme);
      savePageCopy("theme", newTheme);
      // Dispatch standard framework event to notify other local components on this page
      window.dispatchEvent(new CustomEvent("themeChanged", { detail: { theme: newTheme } }));
    }
  }

  async render() {
    this.container = document.createElement("div");
    this.container.style.display = "none";
    this.container.id = "os-theme-selector-node";
    return this.container;
  }

  destroy() {
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this.settingsChangedHandler) {
      socket.off("SETTINGS_CHANGED", this.settingsChangedHandler);
    }
    if (this.storageHandler) {
      window.removeEventListener("storage", this.storageHandler);
    }
    if (this.focusHandler) {
      window.removeEventListener("focus", this.focusHandler);
      document.removeEventListener("visibilitychange", this.focusHandler);
    }
    super.destroy();
  }
}
