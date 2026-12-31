import { PersonError } from "../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";
import { BackgroundSelector, saveBackground } from "./helpers/BackgroundSelector.js";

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
    this.wallpaperSets = ((await shell.rpc("ThemeRpc.listWallpaperSets"))?.sets || []).filter((set) => set.bundled);

    try {
      let rawUsers = await shell.rpc("OSConfigurationRpc.getLoginUserRecords").catch(() => []);
      if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
        rawUsers = await shell.rpc("OSConfigurationRpc.getLoginUsers").catch(() => []);
      }
      this.loginUsers = (Array.isArray(rawUsers) ? rawUsers : []).map(u => {
        if (typeof u === "string") return { username: u, displayName: u };
        return { username: u.username, displayName: u.displayName || u.realName || u.username, homeStorage: u.homeStorage };
      }).filter(u => u.username !== "root");
    } catch (error) {
      this.log.warn("The accounts could not be read", { error: error?.message });
      this.loginUsers = [];
    }

    const greeter = shell.settings.greeter || {};
    // A home folder of systemd-homed opens only with the password, and nobody types one at startup. Root refuses those too.
    const canLogIn = this.loginUsers.filter(u => !u.homeStorage || u.homeStorage === "classic");
    const defaultUser = greeter.defaultUser || (this.loginUsers[0]?.username || "appmage");
    const autologinEnabled = Boolean(greeter.autologinEnabled || greeter.autologin?.enabled);
    const autologinUser = greeter.autologinUser || greeter.autologin?.user || defaultUser;
    // On for an account it can't work for (saved earlier, or the account is gone). It can be turned off here, and saving
    // the page leaves it alone. Not said when the accounts could not be read.
    this.notWorking = autologinEnabled && this.loginUsers.length > 0 && !canLogIn.some(u => u.username === autologinUser);
    this.autologin = { autologinEnabled, autologinUser };
    const notWorkingName = this.loginUsers.find(u => u.username === autologinUser)?.displayName || autologinUser;

    if (!shell.settings.loginBackground) {
      shell.settings.loginBackground = greeter.wallpaperConfig || (greeter.wallpaper ? { type: "image", value: greeter.wallpaper } : { type: "image", value: "/assets/wallpaper.jpg" });
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Automatic Login">${shell.t("Automatic Login")}</h3>
        <span data-i18n="Automatically bypass the login screen on system boot" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 8px;">${shell.t("Automatically bypass the login screen on system boot")}</span>

        ${this.notWorking ? `<div class="settings-row" id="greeter-autologin-not-working">
          <span role="status">${shell.t("Automatic login is on for {name}, but it doesn't work for this account.", { name: escapeHtml(notWorkingName) })}</span>
          <button type="button" class="settings-btn" id="greeter-autologin-off"><span data-i18n="Turn off">${shell.t("Turn off")}</span></button>
        </div>` : `<div class="settings-row">
          <span data-i18n="Enable Automatic Login">${shell.t("Enable Automatic Login")}</span>
          <label class="settings-switch">
            <input type="checkbox" id="greeter-autologin-toggle" ${autologinEnabled ? "checked" : ""} ${canLogIn.length || autologinEnabled ? "" : "disabled"}>
            <span></span>
          </label>
        </div>`}
        ${canLogIn.length ? "" : `<small id="greeter-autologin-none" role="note" data-i18n="No account on this computer can log in automatically: their home folders open only with the password.">${shell.t("No account on this computer can log in automatically: their home folders open only with the password.")}</small>`}

        <div class="settings-row" id="autologin-user-row" style="display: ${autologinEnabled && canLogIn.length && !this.notWorking ? 'flex' : 'none'};">
          <span data-i18n="Automatic Login User">${shell.t("Automatic Login User")}</span>
          <select class="settings-select form-select" id="greeter-autologin-user" style="max-width: 240px;">
            ${canLogIn.map(u => `<option value="${escapeHtml(u.username)}" ${u.username === autologinUser ? "selected" : ""} data-i18n-skip>${shell.escapeHtml(u.displayName || u.username)} (${escapeHtml(u.username)})</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Lock Screen">${shell.t("Lock Screen")}</h3>
        <label class="settings-row">
          <span><span data-i18n="Sign out, restart and shut down from the lock screen">${shell.t("Sign out, restart and shut down from the lock screen")}</span><br>
          <small data-i18n="For everybody at this computer, and only when nothing is unsaved or running.">${shell.t("For everybody at this computer, and only when nothing is unsaved or running.")}</small></span>
          <span class="settings-switch">
            <input type="checkbox" id="greeter-lock-actions-toggle" ${greeter.lockScreenActions !== false ? "checked" : ""}>
            <span></span>
          </span>
        </label>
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
  }

  /** Draws the page again with its controls bound. render() only draws: the shell binds what it draws. */
  async redraw(shell, container) {
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    const turnOff = this.notWorking && container.querySelector("#greeter-autologin-off");
    if (turnOff) turnOff.addEventListener("click", () => this.turnOffAutologin(shell, container, turnOff));
    const autologinToggle = container.querySelector("#greeter-autologin-toggle");
    const autologinUserRow = container.querySelector("#autologin-user-row");
    if (autologinToggle && autologinUserRow) {
      autologinToggle.addEventListener("change", (e) => {
        autologinUserRow.style.display = e.target.checked && !container.querySelector("#greeter-autologin-none") ? "flex" : "none";
      });
    }
  }

  async turnOffAutologin(shell, container, button) {
    button.disabled = true;
    try {
      await shell.ensureElevated();
      await shell.rpc("SystemRpc.disableAutologin");
      await shell.rpc("OSConfigurationRpc.saveGreeterSettings", { settings: { autologinEnabled: false } });
      shell.showStatus?.(shell.t("Automatic login is off."), "success");
      await this.redraw(shell, container);
    } catch (error) {
      this.log.warn("Automatic login was not turned off", { error: error?.message });
      shell.showStatus?.(shell.t("Automatic login was not changed."), "error");
    } finally {
      button.disabled = false;
    }
  }

  async save(shell) {
    await shell.ensureElevated();
    const container = typeof document !== "undefined" ? document.querySelector(".os-settings-shell .settings-content") : null;

    const kept = this.notWorking ? this.autologin : null;
    const autologinEnabled = kept ? kept.autologinEnabled : Boolean(container?.querySelector("#greeter-autologin-toggle")?.checked);
    const autologinUser = kept ? kept.autologinUser : container?.querySelector("#greeter-autologin-user")?.value || shell.settings.greeter?.autologinUser || shell.settings.greeter?.defaultUser || "appmage";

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
      autologinUser,
      lockScreenActions: container?.querySelector("#greeter-lock-actions-toggle")?.checked ?? shell.settings.greeter?.lockScreenActions !== false
    };

    // First, so that a refused automatic login is not shown as on afterwards. Not caught: "Saved" for one that was
    // refused is found out at the next start.
    // "Off" is always sent: this page reads the login screen's copy, and root's own record can still be on.
    const unchanged = autologinEnabled && this.autologin?.autologinEnabled && this.autologin.autologinUser === autologinUser;
    if (!unchanged) try {
      if (autologinEnabled) await shell.rpc("SystemRpc.enableAutologin", { username: autologinUser });
      else await shell.rpc("SystemRpc.disableAutologin");
      this.autologin = { autologinEnabled, autologinUser }; // now, because saving the rest can still fail
    } catch (err) {
      this.log.warn("Failed to update autologin state:", err);
      if (err?.code === "AUTOLOGIN_NEEDS_PASSWORD") throw new PersonError(shell.t("This account can't log in automatically: its home folder opens only with the password."));
      if (err?.code === "AUTOLOGIN_NOT_ALLOWED") throw new PersonError(shell.t("This account isn't allowed to sign in, so it can't log in automatically."));
      throw new PersonError(shell.t("Automatic login was not changed."));
    }

    await shell.rpc("OSConfigurationRpc.saveGreeterSettings", { settings: greeterSettings });

    if (shell.settings.loginBackground) {
      // A refusal reaches the person: the save bar never says Saved for a picture that was not.
      await saveBackground(shell, "login", shell.settings.loginBackground);
      await shell.rpc("SystemRpc.reloadTarget", { target: "login" }).catch((error) => this.log.warn("The login screen was not reloaded", { error: error?.message }));
    }

    return { success: true };
  }
}
