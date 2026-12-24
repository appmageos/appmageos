import { escapeHtml } from "@appmage/app-sdk";
import { BackgroundSelector } from "./helpers/BackgroundSelector.js";

export default class LoginScreenPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("LoginScreenPanel") : (window.Logger ? new window.Logger("LoginScreenPanel") : console));
  }

  static id = "greeter";
  static label = "Login Screen";
  static icon = "bi bi-shield-lock-fill";
  static position = 110;
  static adminOnly = true;
  static immediate = false;

  constructor() {
    this.bgSelector = new BackgroundSelector({ target: "login" });
    this.loginUsers = [];
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      shell.settings.greeter = await shell.rpc("OSConfigurationRpc.getGreeterSettings") || {};
    } catch (err) {
      this.log.warn("Failed to query greeter settings:", err);
      shell.settings.greeter = {};
    }

    try {
      const wallpapers = await shell.rpc("WallpaperRpc.getWallpapers");
      if (wallpapers?.loginConfig) {
        shell.settings.loginBackground = wallpapers.loginConfig;
      }
    } catch (e) {
      this.log.warn("Failed to query wallpaper config:", e);
    }

    // The login screen can show only pictures that come with the system (themes spec §4).
    try {
      this.wallpaperSets = ((await shell.rpc("ThemeRpc.listWallpaperSets"))?.sets || []).filter((set) => set.bundled);
    } catch (e) {
      this.log.warn("Failed to list the bundled wallpapers:", e);
      this.wallpaperSets = [];
    }

    try {
      let rawUsers = await shell.rpc("OSConfigurationRpc.getLoginUserRecords").catch(() => []);
      if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
        rawUsers = await shell.rpc("OSConfigurationRpc.getLoginUsers").catch(() => []);
      }
      this.loginUsers = (Array.isArray(rawUsers) ? rawUsers : []).map(u => {
        if (typeof u === "string") return { username: u, displayName: u };
        return { username: u.username, displayName: u.displayName || u.realName || u.username };
      }).filter(u => u.username !== "root");
      if (!this.loginUsers.length) {
        this.loginUsers = [{ username: "user", displayName: this.t("User") }];
      }
    } catch {
      this.loginUsers = [{ username: "user", displayName: this.t("User") }];
    }

    const greeter = shell.settings.greeter || {};
    const defaultUser = greeter.defaultUser || (this.loginUsers[0]?.username || "appmage");
    const autologinEnabled = Boolean(greeter.autologinEnabled || greeter.autologin?.enabled);
    const autologinUser = greeter.autologinUser || greeter.autologin?.user || defaultUser;

    if (!shell.settings.loginBackground) {
      shell.settings.loginBackground = greeter.wallpaperConfig || (greeter.wallpaper ? { type: "image", value: greeter.wallpaper } : { type: "image", value: "/assets/wallpaper.jpg" });
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Automatic Login">${shell.t("Automatic Login")}</h3>
        <span data-i18n="Automatically bypass the login screen on system boot" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 8px;">${shell.t("Automatically bypass the login screen on system boot")}</span>

        <div class="settings-row">
          <span data-i18n="Enable Automatic Login">${shell.t("Enable Automatic Login")}</span>
          <label class="settings-switch">
            <input type="checkbox" id="greeter-autologin-toggle" ${autologinEnabled ? "checked" : ""}>
            <span></span>
          </label>
        </div>

        <div class="settings-row" id="autologin-user-row" style="display: ${autologinEnabled ? 'flex' : 'none'};">
          <span data-i18n="Automatic Login User">${shell.t("Automatic Login User")}</span>
          <select class="settings-select form-select" id="greeter-autologin-user" style="max-width: 240px;">
            ${this.loginUsers.map(u => `<option value="${escapeHtml(u.username)}" ${u.username === autologinUser ? "selected" : ""}>${shell.escapeHtml(u.displayName || u.username)} (${escapeHtml(u.username)})</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Login Screen Wallpaper">${shell.t("Login Screen Wallpaper")}</h3>
        <div id="login-bg-selector-mount"></div>
      </div>
    `;

    const bgMount = container.querySelector("#login-bg-selector-mount");
    if (bgMount) {
      this.bgSelector.render(shell, bgMount, shell.settings.loginBackground, { sets: this.wallpaperSets || [] });
    }

    this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    const autologinToggle = container.querySelector("#greeter-autologin-toggle");
    const autologinUserRow = container.querySelector("#autologin-user-row");
    if (autologinToggle && autologinUserRow) {
      autologinToggle.addEventListener("change", (e) => {
        autologinUserRow.style.display = e.target.checked ? "flex" : "none";
      });
    }
  }

  async save(shell) {
    await shell.ensureElevated();
    const container = typeof document !== "undefined" ? document.querySelector(".os-settings-shell .settings-content") : null;

    const autologinEnabled = Boolean(container?.querySelector("#greeter-autologin-toggle")?.checked);
    const autologinUser = container?.querySelector("#greeter-autologin-user")?.value || shell.settings.greeter?.autologinUser || shell.settings.greeter?.defaultUser || "appmage";

    const bgConfig = shell.settings.loginBackground || { type: "image", value: "/assets/wallpaper.jpg" };
    const wallpaperValue = bgConfig.type === "dynamic" 
      ? "/assets/current-login-wallpaper.jpg" 
      : (bgConfig.value || bgConfig.resolved || "/assets/wallpaper.jpg");

    const greeterSettings = {
      theme: shell.settings.greeter?.theme || (typeof document !== "undefined" ? document.documentElement?.getAttribute("data-bs-theme") : null) || "dark",
      defaultUser: shell.settings.greeter?.defaultUser || "appmage",
      wallpaper: wallpaperValue,
      wallpaperConfig: bgConfig,
      autologinEnabled,
      autologinUser
    };

    await shell.rpc("OSConfigurationRpc.saveGreeterSettings", { settings: greeterSettings });

    if (shell.settings.loginBackground) {
      // A refusal reaches the person: the save bar never says Saved for a picture that was not.
      await shell.rpc("WallpaperRpc.saveBackgroundSettings", { target: "login", config: shell.settings.loginBackground });
      await shell.rpc("SystemRpc.reloadTarget", { target: "login" }).catch(() => {});
    }

    try {
      if (autologinEnabled) {
        await shell.rpc("SystemRpc.enableAutologin", { username: autologinUser });
      } else {
        await shell.rpc("SystemRpc.disableAutologin");
      }
    } catch (err) {
      this.log.warn("Failed to update autologin state:", err);
    }

    return { success: true };
  }
}
