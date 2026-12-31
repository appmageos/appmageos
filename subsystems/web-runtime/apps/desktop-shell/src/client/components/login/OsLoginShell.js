import { loginSignLine } from "../applets/remoteSignLine.js";
import { DesktopComponentBase, KeyboardLayoutButton, controlOwnsKey, fieldOwnsKey, joinWifi, readWifi, WIFI_UNREAD_WORDS } from "@appmage/app-sdk/component";
import { installUiController, savePageCopy } from "@appmage/app-sdk/hosting";
import { openRecoveryKeyEntry, looksLikeRecoveryKey } from "@appmage/app-sdk/recovery-key";
import { loadLoginUsers } from "./login-users.js";
import { HIDE_WEBKIT_CAPS_LOCK_SIGN } from "../../OneCapsLockSign.js";
import { showPhoto } from "../../PersonPhoto.js";
import { wallpaperBackground } from "../../DesktopWallpaperBackground.js";
import { OutputBackdrops } from "../../OutputBackdrops.js";
import { focusIsAbove, keepTabInside } from "../../TabRing.js";
import { LoginAttempt, loginFailureText, passwordResetFailureText, PASSWORD_RESET_WAIT_MS, signingInText, slowSignInText, firstBootFailure, firstBootFailureText } from "../../LoginOutcome.js";

export class OsLoginShell extends DesktopComponentBase {
  /** The Wi-Fi switch of the network list: one press at a time, and a press that fails says so. */
  async switchWifi(toggle, list, refresh) {
    toggle.disabled = true;
    try {
      await this.rpc("SystemRpc.setWifiPower", { enabled: !toggle.classList.contains("active") });
      await refresh();
    } catch (error) {
      this.log.warn("Wi-Fi not switched", { error: error?.message });
      list.textContent = this.t("That didn't work. Try again.");
    } finally {
      toggle.disabled = false;
    }
  }

  async render() {
    installUiController(this.appClient);
    this.applyStyles();

    // Initialize Translation Manager (AppClient exposes translation manager on this.appClient.tx)
    const tx = this.appClient?.tx || this.appClient?.translationManager || window.desktopApp?.translationManager || window.translationManager;
    if (tx && !tx.isInitialized) {
      try {
        await tx.initialize();
      } catch (err) {
        this.log.warn("TranslationManager init warning:", err);
      }
    }

    const [localeSettings, datetimeSettings] = await Promise.all([
      this.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).catch(() => ({})),
      this.rpc("OSConfigurationRpc.getSettings", { name: "datetime" }).catch(() => ({}))
    ]);

    // Initialize Theme (default: dark)
    const savedTheme = localStorage.getItem("theme");
    const initialTheme = savedTheme || "dark";
    document.documentElement.setAttribute("data-bs-theme", initialTheme);

    const root = this.el("section", "os-login-shell");

    // Disable contextmenu on background
    root.addEventListener("contextmenu", (e) => e.preventDefault());

    // 5 Supported Language Locales: en, es, ar, ta, hi
    const availableLangs = tx?.getAvailableLanguages?.() || [
      { code: "en", name: "English (US)", dir: "ltr" },
      { code: "es", name: "Español", dir: "ltr" },
      { code: "ar", name: "العربية", dir: "rtl" },
      { code: "ta", name: "தமிழ்", dir: "ltr" },
      { code: "hi", name: "हिन्दी", dir: "ltr" }
    ];

    const currentLang = localStorage.getItem("userLanguage") || tx?.currentLanguage || localeSettings?.language || "en";
    const initialLangInfo = availableLangs.find(l => l.code === currentLang) || { code: currentLang, dir: "ltr" };
    document.documentElement.setAttribute("lang", currentLang);
    document.documentElement.setAttribute("dir", initialLangInfo.dir || "ltr");

    // Ensure translations for active language are loaded into memory
    if (tx) {
      try {
        await tx.loadTranslations(currentLang);
      } catch {}
    }

    const cachedUser = localStorage.getItem("appmage.lastLoggedInUser") || "";
    const initialUsername = cachedUser;
    const initialDisplayName = cachedUser || this.t("Sign In");
    const initialAvatar = cachedUser ? this.escapeHtml(cachedUser.charAt(0).toUpperCase()) : `<svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>`;
    const initialSelectedName = cachedUser || this.t("Select User");

    root.innerHTML = `
      <div class="os-login-background-overlay"></div>
      <div class="os-login-top-bar">
        <div class="os-top-left-controls">
          <button class="theme-toggle-btn action-btn" type="button" aria-label="${this.t("Toggle Theme")}" data-i18n-title="Toggle Theme" title="${this.t("Toggle Theme")}" tabindex="1">
            <svg class="theme-icon-sun" viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12 7c-2.76 0-5 2.24-5 5s2.24 5 5 5 5-2.24 5-5-2.24-5-5-5zM2 13h2c.55 0 1-.45 1-1s-.45-1-1-1H2c-.55 0-1 .45-1 1s.45 1 1 1zm18 0h2c.55 0 1-.45 1-1s-.45-1-1-1h-2c-.55 0-1 .45-1 1s.45 1 1 1zM11 2v2c0 .55.45 1 1 1s1-.45 1-1V2c0-.55-.45-1-1-1s-1 .45-1 1zm0 18v2c0 .55.45 1 1 1s1-.45 1-1v-2c0-.55-.45-1-1-1s-1 .45-1 1zM5.99 4.58c-.39-.39-1.03-.39-1.41 0s-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41L5.99 4.58zm12.37 12.37c-.39-.39-1.03-.39-1.41 0s-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41l-1.06-1.06zm1.06-12.37c-.39-.39-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06c.39-.38.39-1.03 0-1.41zm-12.37 12.37c-.39-.39-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06c.39-.38.39-1.03 0-1.41z"/></svg>
            <svg class="theme-icon-moon" viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12.3 22h-.1c-5.5 0-10-4.5-10-10 0-4.8 3.5-8.9 8.2-9.8.6-.1 1.2.3 1.3.9.1.6-.2 1.2-.8 1.4-3.5 1.3-5.8 4.7-5.8 8.5 0 4.4 3.6 8 8 8 3.8 0 7.2-2.3 8.5-5.8.2-.6.8-.9 1.4-.8.6.1 1 .7.9 1.3-.9 4.7-5 8.2-9.8 8.3z"/></svg>
          </button>

          <div class="lang-menu-container">
            <button class="lang-toggle-btn action-btn" id="lang-btn" type="button" aria-label="${this.t("Select Language")}" data-i18n-title="Select Language" title="${this.t("Select Language")}" aria-haspopup="menu" aria-expanded="false" tabindex="2">
              <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12.87 15.07l-2.54-2.51.03-.08c1.74-1.94 2.98-4.17 3.71-6.49H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/></svg>
              <span class="lang-code-badge" id="lang-code-badge">${this.escapeHtml(currentLang.substring(0, 2).toUpperCase())}</span>
            </button>
            <div class="lang-dropdown glass hidden" id="lang-dropdown" role="menu"></div>
          </div>
        </div>

        <div class="os-top-clock glass" tabindex="3" aria-label="${this.t("System Clock")}" data-i18n-aria-label="System Clock">
          <div class="os-top-time-wrapper">
            <span class="os-top-time" id="clock-time"></span>
            <span class="os-time-ampm hidden" id="clock-ampm"></span>
          </div>
          <span class="os-top-date" id="clock-date"></span>
        </div>
      </div>

      <div class="os-login-center-container">
        <form class="os-login-card glass" id="login-form" autocomplete="off">
          <div class="os-user-profile">
            <div class="os-user-avatar" id="avatar-container">
              <span class="os-avatar-initial">${initialAvatar}</span>
            </div>
            <div class="os-username-display" id="username-display" data-i18n="${this.escapeHtml(initialDisplayName)}">${this.escapeHtml(initialDisplayName)}</div>

            <!-- Custom Themed User Selector with Search and Full Keyboard Support -->
            <div class="os-custom-user-select-container">
              <button class="os-custom-user-select-trigger" id="user-select-btn" type="button" aria-haspopup="listbox" aria-expanded="false" tabindex="4" data-i18n-title="Click or use Up/Down arrows to switch user" title="${this.t("Click or use Up/Down arrows to switch user")}">
                <span class="selected-user-text" id="selected-user-name">${this.escapeHtml(initialSelectedName)}</span>
                <svg class="dropdown-chevron" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
              </button>
              <div class="os-user-dropdown-menu glass hidden" id="user-dropdown-menu" role="listbox" aria-label="${this.t("Select User")}">
                <div class="os-user-search-wrapper hidden" id="user-search-wrapper">
                  <svg class="search-icon" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
                  <input class="os-user-search-input" id="user-search-input" type="text" placeholder="${this.t("Search users…")}" data-i18n-placeholder="Search users…" autocomplete="off">
                </div>
                <div class="os-user-items-list" id="user-items-list"></div>
              </div>
            </div>
          </div>

          <div class="os-login-inputs">
            <input class="os-input" name="username" id="login-username-input" type="hidden" value="${this.escapeHtml(initialUsername)}">
            <div class="os-input-wrapper">
              <input class="os-input" name="password" id="login-password-input" type="password" autocomplete="current-password" placeholder="${this.t("Password")}" data-i18n-placeholder="Password" aria-label="${this.t("Password")}" required autofocus tabindex="5">
              <button class="password-toggle-btn action-icon-btn" id="password-toggle-btn" type="button" aria-label="${this.t("Show password")}" data-i18n-title="Show password" title="${this.t("Show password")}" tabindex="6">
                <svg class="eye-show-icon" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
                <svg class="eye-hide-icon hidden" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.44-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/></svg>
              </button>
              <div class="caps-lock-indicator hidden" data-i18n-title="Caps Lock is ON" title="${this.t("Caps Lock is ON")}">
                <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 2L4 10h5v8h6v-8h5L12 2zm-3 18h6v2H9v-2z"/></svg>
              </div>
            </div>
            <button class="os-primary-btn" type="submit" tabindex="7">
              <span data-i18n="Sign In">${this.t("Sign In")}</span>
              <svg class="arrow-icon" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z"/></svg>
            </button>
          </div>

          <div class="os-login-message" role="status"></div>
          <div class="os-login-firstboot hidden" id="login-firstboot" role="alert">
            <p id="login-firstboot-text"></p>
            <button type="button" class="os-secondary-btn" id="login-firstboot-retry" data-i18n="Restart and try again">${this.t("Restart and try again")}</button>
          </div>
          <button class="os-login-forgot hidden" id="login-forgot-btn" type="button" tabindex="8" data-human-only>
            <span data-i18n="Forgot password? Use this computer's recovery key">${this.t("Forgot password? Use this computer's recovery key")}</span>
          </button>
        </form>
      </div>

      <div class="os-login-bottom-bar">
        <div class="os-login-actions">
          <div class="network-menu-container">
            <button class="action-btn" id="network-btn" type="button" data-i18n-title="Network Settings" title="${this.t("Network Settings")}" aria-expanded="false" tabindex="8">
              <svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12 3c-4.97 0-9 4.03-9 9 0 2.12.74 4.07 1.97 5.61L4.35 19.4c-.39.39-.39 1.02 0 1.41.39.39 1.02.39 1.41 0l1.9-1.9C9.93 20.26 10.94 21 12 21c4.97 0 9-4.03 9-9s-4.03-9-9-9zm0 15c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6zm-1-8h2v2h-2v-2zm0 4h2v2h-2v-2z"/></svg>
            </button>
            <div class="network-dropdown glass hidden" id="network-dropdown" role="dialog" aria-label="${this.t("Network settings")}">
              <div class="network-heading"><strong data-i18n="Network">${this.t("Network")}</strong><button type="button" id="wifi-toggle" class="network-toggle" data-i18n="Wi-Fi">${this.t("Wi-Fi")}</button></div>
              <div id="network-list" class="network-list" data-i18n="Loading…">${this.t("Loading…")}</div>
            </div>
          </div>
          <div class="power-menu-container">
            <button class="action-btn" id="power-btn" type="button" data-i18n-title="Power Options" title="${this.t("Power Options")}" aria-expanded="false" tabindex="9">
              <svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83z"/></svg>
            </button>
            <div class="power-dropdown glass hidden" id="power-dropdown" role="menu">
              <button type="button" class="dropdown-item" id="btn-reboot" data-i18n="Restart">${this.t("Restart")}</button>
              <button type="button" class="dropdown-item" id="btn-suspend" data-i18n="Suspend" hidden>${this.t("Suspend")}</button>
              <button type="button" class="dropdown-item" id="btn-poweroff" data-i18n="Shut Down">${this.t("Shut Down")}</button>
            </div>
          </div>
        </div>
      </div>

      <!-- In-Page Confirmation Modal Dialog -->
      <div class="os-login-modal-backdrop hidden" id="login-modal-backdrop" role="dialog" aria-modal="true">
        <div class="os-login-modal-dialog glass">
          <h3 class="modal-title" id="modal-title"></h3>
          <p class="modal-body" id="modal-body"></p>
          <div class="modal-actions">
            <button type="button" class="os-secondary-btn" id="modal-cancel-btn" data-i18n="Cancel" tabindex="101">${this.t("Cancel")}</button>
            <button type="button" class="os-primary-btn modal-confirm-btn" id="modal-confirm-btn" data-i18n="Confirm" tabindex="102">${this.t("Confirm")}</button>
          </div>
        </div>
      </div>
    `;

    const form = root.querySelector("#login-form");
    const passwordInput = form.querySelector("input[name='password']");
    const usernameInput = root.querySelector("#login-username-input");
    const avatarInitial = root.querySelector(".os-avatar-initial");
    const usernameDisplay = root.querySelector("#username-display");
    const userSelectBtn = root.querySelector("#user-select-btn");
    const selectedUserName = root.querySelector("#selected-user-name");
    const userDropdownMenu = root.querySelector("#user-dropdown-menu");
    const userSearchWrapper = root.querySelector("#user-search-wrapper");
    const userSearchInput = root.querySelector("#user-search-input");
    const userItemsList = root.querySelector("#user-items-list");
    const capsLockIndicator = form.querySelector(".caps-lock-indicator");
    const passwordToggleBtn = root.querySelector("#password-toggle-btn");
    const powerBtn = root.querySelector("#power-btn");
    const powerDropdown = root.querySelector("#power-dropdown");
    const langBtn = root.querySelector("#lang-btn");
    const langDropdown = root.querySelector("#lang-dropdown");
    const langCodeBadge = root.querySelector("#lang-code-badge");
    const loginMsg = root.querySelector(".os-login-message");
    const timeEl = root.querySelector("#clock-time");
    const ampmEl = root.querySelector("#clock-ampm");
    const dateEl = root.querySelector("#clock-date");
    const networkBtn = root.querySelector("#network-btn");
    const networkDropdown = root.querySelector("#network-dropdown");
    const networkList = root.querySelector("#network-list");
    const wifiToggle = root.querySelector("#wifi-toggle");

    // Modal elements
    const modalBackdrop = root.querySelector("#login-modal-backdrop");
    const modalTitle = root.querySelector("#modal-title");
    const modalBody = root.querySelector("#modal-body");
    const modalCancelBtn = root.querySelector("#modal-cancel-btn");
    const modalConfirmBtn = root.querySelector("#modal-confirm-btn");
    let pendingAction = null;

    const showModalDialog = (action, title, message) => {
      pendingAction = action;
      modalTitle.textContent = title;
      modalBody.textContent = message;
      modalConfirmBtn.disabled = false;
      modalConfirmBtn.textContent = this.t("Confirm");
      modalBackdrop.classList.remove("hidden");
      modalCancelBtn.focus();
    };

    const hideModalDialog = () => {
      pendingAction = null;
      modalBackdrop.classList.add("hidden");
      passwordInput?.focus();
    };

    modalCancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      hideModalDialog();
    });

    modalConfirmBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!pendingAction) return;
      const action = pendingAction;
      modalConfirmBtn.disabled = true;
      modalConfirmBtn.textContent = this.t("Please wait…");
      try {
        await this.rpc("DesktopSessionRpc.requestAction", { action });
      } catch (err) {
        this.log.warn(`Action ${action} failed:`, err);
        // The question stays, says what happened, and can be answered again.
        if (pendingAction !== action) return;
        modalBody.textContent = this.t("That didn't work. Try again.");
        modalConfirmBtn.disabled = false;
        modalConfirmBtn.textContent = this.t("Try again");
        modalConfirmBtn.focus();
      }
    });

    // Caps Lock indicator logic
    this._keyboardButton = new KeyboardLayoutButton({ appClient: this.appClient, inField: true, addsLayouts: true, tabIndex: 6, returnFocus: () => passwordInput.focus() });
    passwordInput.before(this._keyboardButton.render());

    const checkCapsLock = (e) => {
      if (capsLockIndicator) {
        if (e.getModifierState && e.getModifierState("CapsLock")) {
          capsLockIndicator.classList.remove("hidden");
        } else {
          capsLockIndicator.classList.add("hidden");
        }
      }
    };
    passwordInput.addEventListener("keydown", checkCapsLock);
    passwordInput.addEventListener("keyup", checkCapsLock);
    passwordInput.addEventListener("focus", checkCapsLock);
    passwordInput.addEventListener("blur", () => {
      capsLockIndicator?.classList.add("hidden");
    });
    passwordInput.addEventListener("input", () => {
      if (loginMsg.classList.contains("error")) {
        loginMsg.className = "os-login-message";
        loginMsg.textContent = "";
      }
    });

    // Password visibility reveal toggle
    if (passwordToggleBtn && passwordInput) {
      const eyeShow = passwordToggleBtn.querySelector(".eye-show-icon");
      const eyeHide = passwordToggleBtn.querySelector(".eye-hide-icon");
      passwordToggleBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isPassword = passwordInput.type === "password";
        passwordInput.type = isPassword ? "text" : "password";
        if (eyeShow && eyeHide) {
          eyeShow.classList.toggle("hidden", isPassword);
          eyeHide.classList.toggle("hidden", !isPassword);
        }
        passwordToggleBtn.setAttribute("title", isPassword ? this.t("Hide password") : this.t("Show password"));
        passwordInput.focus();
      });
    }

    // Timezone and Clock formatting (Consolidated from locale & datetime settings)
    let currentTimezone = localeSettings.timezone || datetimeSettings.timezone || undefined;
    let currentUse24h = localeSettings.use24h !== undefined ? localeSettings.use24h : (datetimeSettings.use24h !== undefined ? datetimeSettings.use24h : true);

    const updateTime = () => {
      const now = new Date();
      const timeZone = currentTimezone;

      if (currentUse24h) {
        // 24-hour mode: e.g. 14:05:32
        const timeStr = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone });
        if (timeEl) timeEl.textContent = timeStr;
        if (ampmEl) ampmEl.classList.add("hidden");
      } else {
        // 12-hour mode: explicit clean time + bold AM/PM indicator
        const rawFormatted = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true, timeZone });
        const ampmMatch = rawFormatted.match(/(AM|PM|am|pm|a\.m\.|p\.m\.)/i);
        const ampmStr = ampmMatch ? ampmMatch[0].toUpperCase() : (now.getHours() >= 12 ? "PM" : "AM");
        const cleanTime = rawFormatted.replace(/(AM|PM|am|pm|a\.m\.|p\.m\.)/i, "").trim();

        if (timeEl) timeEl.textContent = cleanTime;
        if (ampmEl) {
          ampmEl.textContent = ampmStr;
          ampmEl.classList.remove("hidden");
        }
      }

      if (dateEl) {
        dateEl.textContent = now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", timeZone });
      }
    };
    updateTime();
    this._timerId = setInterval(updateTime, 1000);

    // ==========================================
    // Users List & UX-Enhanced Custom User Select
    // ==========================================
    let userList = initialUsername ? [{ username: initialUsername, displayName: initialUsername }] : [];
    let filteredUsers = [...userList];
    let highlightedIndex = 0;

    const selectUser = (user) => {
      if (!user) return;
      usernameInput.value = user.username;
      localStorage.setItem("appmage.lastLoggedInUser", user.username);
      this.rpc("OSConfigurationRpc.recordLastLoginUser", { username: user.username }).catch(() => {});

      avatarInitial.textContent = (user.displayName || user.username).charAt(0).toUpperCase(); avatarInitial.dataset.i18nSkip = "";
      showPhoto(avatarInitial.parentElement, user.photo);
      usernameDisplay.textContent = user.displayName || user.username; usernameDisplay.dataset.i18nSkip = "";
      selectedUserName.textContent = user.displayName && user.displayName !== user.username
        ? `${user.displayName} (${user.username})`
        : user.username; selectedUserName.dataset.i18nSkip = "";

      userItemsList.querySelectorAll(".os-user-item").forEach(item => {
        const isMatch = item.dataset.username === user.username;
        item.classList.toggle("active", isMatch);
        item.classList.toggle("highlighted", isMatch);
        item.setAttribute("aria-selected", String(isMatch));
      });

      // Only an administrator on an encrypted computer can reset their password with this
      // computer's recovery key (disk-encryption-and-home-storage.md Q5).
      root.querySelector("#login-forgot-btn")?.classList.toggle("hidden", user.canResetWithRecoveryKey !== true);

      userDropdownMenu.classList.add("hidden");
      userSelectBtn.setAttribute("aria-expanded", "false");
      if (userSearchInput) userSearchInput.value = "";
      passwordInput.value = "";
      passwordInput.focus();
    };

    const highlightNextUser = (direction) => {
      const items = Array.from(userItemsList.querySelectorAll(".os-user-item"));
      if (!items.length) return;
      highlightedIndex = (highlightedIndex + direction + items.length) % items.length;
      items.forEach((item, idx) => {
        item.classList.toggle("highlighted", idx === highlightedIndex);
      });
      items[highlightedIndex]?.scrollIntoView({ block: "nearest" });
      items[highlightedIndex]?.focus();
    };

    const selectHighlightedUser = () => {
      const items = Array.from(userItemsList.querySelectorAll(".os-user-item"));
      const targetItem = items[highlightedIndex] || userItemsList.querySelector(".os-user-item.active") || items[0];
      if (targetItem) {
        const match = userList.find(u => u.username === targetItem.dataset.username);
        if (match) selectUser(match);
      }
    };

    const cycleUser = (direction) => {
      if (!userList.length) return;
      const currentIndex = userList.findIndex(u => u.username === usernameInput.value);
      let nextIndex = currentIndex + direction;
      if (nextIndex >= userList.length) nextIndex = 0;
      if (nextIndex < 0) nextIndex = userList.length - 1;
      selectUser(userList[nextIndex]);
    };

    const renderUserItems = (list) => {
      if (!list.length) {
        userItemsList.innerHTML = `<div class="os-user-no-match" data-i18n="No matching users">${this.t("No matching users")}</div>`;
        return;
      }

      userItemsList.innerHTML = list.map((user, idx) => {
        const initial = (user.displayName || user.username).charAt(0).toUpperCase();
        const isActive = user.username === usernameInput.value;
        return `
          <div class="os-user-item ${isActive ? "active highlighted" : ""}" data-username="${this.escapeHtml(user.username)}" role="option" aria-selected="${isActive}" tabindex="0">
            <div class="user-item-avatar" data-i18n-skip>${this.escapeHtml(initial)}</div>
            <div class="user-item-info">
              <span class="user-item-name" data-i18n-skip>${this.escapeHtml(user.displayName || user.username)}</span>
              <span class="user-item-uname" data-i18n-skip>${this.escapeHtml(user.username)}</span>
            </div>
            <svg class="user-item-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
          </div>
        `;
      }).join("");
      [...userItemsList.querySelectorAll(".user-item-avatar")].forEach((avatar, index) => showPhoto(avatar, list[index].photo));

      const activeIdx = list.findIndex(u => u.username === usernameInput.value);
      highlightedIndex = activeIdx >= 0 ? activeIdx : 0;
    };

    // Event delegation on userItemsList so clicks/pointer events always register reliably
    userItemsList.addEventListener("click", (e) => {
      const item = e.target.closest(".os-user-item");
      if (!item) return;
      e.stopPropagation();
      const match = userList.find(u => u.username === item.dataset.username);
      if (match) selectUser(match);
    });

    const setupUserSelector = () => {
      filteredUsers = [...userList];
      if (userList.length > 4) {
        userSearchWrapper.classList.remove("hidden");
      } else {
        userSearchWrapper.classList.add("hidden");
      }
      renderUserItems(filteredUsers);
    };

    // User search input handler
    userSearchInput.addEventListener("input", (e) => {
      const q = e.target.value.trim().toLowerCase();
      filteredUsers = userList.filter(u =>
        u.username.toLowerCase().includes(q) ||
        (u.displayName && u.displayName.toLowerCase().includes(q))
      );
      renderUserItems(filteredUsers);
    });

    // Keyboard navigation inside user dropdown container
    userDropdownMenu.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        highlightNextUser(e.key === "ArrowDown" ? 1 : -1);
      } else if (e.key === "Enter" || e.key === " ") {
        if (document.activeElement !== userSearchInput || userSearchInput.value === "") {
          e.preventDefault();
          e.stopPropagation();
          selectHighlightedUser();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          selectHighlightedUser();
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAllDropdowns();
        passwordInput.focus();
      }
    });

    userSelectBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = userDropdownMenu.classList.contains("hidden");
      closeAllDropdowns();
      userDropdownMenu.classList.toggle("hidden", !opening);
      userSelectBtn.setAttribute("aria-expanded", String(opening));
      if (opening) {
        if (userList.length > 4) {
          userSearchInput?.focus();
        } else {
          highlightedIndex = Math.max(0, filteredUsers.findIndex(u => u.username === usernameInput.value));
          const activeItem = userItemsList.querySelector(".os-user-item.active") || userItemsList.querySelector(".os-user-item");
          activeItem?.focus();
        }
      }
    });

    userSelectBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const isOpen = !userDropdownMenu.classList.contains("hidden");
        if (!isOpen) {
          userDropdownMenu.classList.remove("hidden");
          userSelectBtn.setAttribute("aria-expanded", "true");
        }
        highlightNextUser(e.key === "ArrowDown" ? 1 : -1);
      }
    });

    // Password input keyboard user switching (ArrowUp / ArrowDown seamlessly switches users)
    passwordInput.addEventListener("keydown", (e) => {
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.metaKey) {
        if (passwordInput.value === "" || e.altKey) {
          e.preventDefault();
          cycleUser(e.key === "ArrowDown" ? 1 : -1);
        }
      }
    });

    // Theme Toggle Handler
    const themeToggleBtn = root.querySelector(".theme-toggle-btn");
    themeToggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const currentTheme = document.documentElement.getAttribute("data-bs-theme");
      const newTheme = currentTheme === "dark" ? "light" : "dark";
      this.appClient.appearance?.apply({ theme: newTheme });
      document.documentElement.setAttribute("data-bs-theme", newTheme);
      savePageCopy("theme", newTheme);
      this.rpc("OSConfigurationRpc.saveGreeterSettings", { settings: { theme: newTheme } }).catch(() => {});
      window.dispatchEvent(new CustomEvent("themeChanged", { detail: { theme: newTheme } }));
    });

    // ==========================================
    // Language Dropdown Setup & Translations
    // ==========================================
    const renderLanguageDropdown = () => {
      const activeLangCode = (localStorage.getItem("userLanguage") || tx?.currentLanguage || "en").toLowerCase();
      langDropdown.innerHTML = availableLangs.map(l => {
        const isActive = l.code.toLowerCase() === activeLangCode || activeLangCode.startsWith(l.code.toLowerCase());
        return `
          <button type="button" class="lang-item ${isActive ? "active" : ""}" data-lang="${this.escapeHtml(l.code)}" role="menuitem" tabindex="0">
            <span class="lang-item-name" data-i18n-skip>${this.escapeHtml(l.name || l.code)}</span>
            <span class="lang-item-code">${this.escapeHtml(l.code.toUpperCase())}</span>
          </button>
        `;
      }).join("");
    };
    renderLanguageDropdown();

    const applyLanguage = async (lang) => {
      if (!lang) return;
      const matched = availableLangs.find(l => l.code === lang) || { code: lang, dir: "ltr" };
      langCodeBadge.textContent = lang.substring(0, 2).toUpperCase();
      localStorage.setItem("userLanguage", lang);
      document.documentElement.setAttribute("lang", lang);
      document.documentElement.setAttribute("dir", matched.dir || "ltr");
      closeAllDropdowns();

      try {
        const activeTx = this.appClient?.tx || this.appClient?.translationManager || window.desktopApp?.translationManager || window.translationManager;
        if (activeTx) {
          if (!activeTx.isInitialized) {
            await activeTx.initialize();
          }
          await activeTx.setLanguage(lang);
          activeTx.applyTranslations(root);
        }
      } catch (err) {
        this.log.warn("Language change error:", err);
      }

      renderLanguageDropdown();
      passwordInput.focus();
    };

    // Prevent mousedown/pointerdown from bubbling and causing focus loss
    langDropdown.addEventListener("mousedown", (e) => e.stopPropagation());
    langDropdown.addEventListener("pointerdown", (e) => e.stopPropagation());

    // Event delegation on langDropdown for reliable click and touch selection
    langDropdown.addEventListener("click", async (e) => {
      const item = e.target.closest(".lang-item");
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      const lang = item.dataset.lang;
      await applyLanguage(lang);
    });

    langDropdown.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return;
      const items = Array.from(langDropdown.querySelectorAll(".lang-item"));
      const currentIndex = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const next = items[(currentIndex + 1) % items.length] || items[0];
        next?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const prev = items[(currentIndex - 1 + items.length) % items.length] || items[items.length - 1];
        prev?.focus();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        const currentItem = document.activeElement?.closest(".lang-item");
        if (currentItem) {
          applyLanguage(currentItem.dataset.lang);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAllDropdowns();
        passwordInput.focus();
      }
    });

    langBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const opening = langDropdown.classList.contains("hidden");
      closeAllDropdowns();
      langDropdown.classList.toggle("hidden", !opening);
      langBtn.setAttribute("aria-expanded", String(opening));
      if (opening) {
        const activeItem = langDropdown.querySelector(".lang-item.active") || langDropdown.querySelector(".lang-item");
        activeItem?.focus();
      }
    });

    langBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        langDropdown.classList.remove("hidden");
        langBtn.setAttribute("aria-expanded", "true");
        const activeItem = langDropdown.querySelector(".lang-item.active") || langDropdown.querySelector(".lang-item");
        activeItem?.focus();
      }
    });

    // Wi-Fi / Network handling
    const refreshNetworks = async () => {
      networkList.textContent = this.t("Scanning…");
      try {
        const { status, networks, unread } = await readWifi({ rpc: (method, params) => this.rpc(method, params) });
        wifiToggle.classList.toggle("active", Boolean(status?.enabled));
        wifiToggle.textContent = status?.enabled ? this.t("Wi-Fi On") : this.t("Wi-Fi Off");
        networkList.innerHTML = "";
        for (const network of networks || []) {
          const button = this.button("network-item", `${this.escapeHtml(network.ssid || this.t("Hidden network"))}<span>${this.escapeHtml(network.signal ?? "")}${network.signal != null ? "%" : ""}</span>`, async (e) => {
            e.stopPropagation();
            // The shared join (WifiJoin.js): a saved network joins without asking, and a wrong
            // password is said in the password dialog, which stays open for another try.
            if (!network.secured || network.known) networkList.textContent = this.t("Connecting to {ssid}…", { ssid: network.ssid });
            const outcome = await joinWifi({
              rpc: (method, params) => this.rpc(method, params), t: (key, values) => this.t(key, values), network,
              prompt: (message, options) => this.promptDialog(message, { ...options, originLabel: this.t("AppMageOS Login") })
            });
            if (outcome.result === "joined") await refreshNetworks();
            else if (outcome.result === "failed") networkList.textContent = outcome.words || this.t("Connection failed");
          });
          networkList.appendChild(button);
        }
        if (!networkList.children.length) networkList.textContent = unread ? this.t(WIFI_UNREAD_WORDS) : status?.enabled ? this.t("No networks found") : this.t("Wi-Fi is off");
      } catch (error) {
        this.log.warn("Networks not shown", { error: error?.message });
        networkList.textContent = this.t("Network status unavailable");
      }
    };

    networkBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const opening = networkDropdown.classList.contains("hidden");
      closeAllDropdowns();
      networkDropdown.classList.toggle("hidden", !opening);
      networkBtn.setAttribute("aria-expanded", String(opening));
      if (opening) await refreshNetworks();
    });

    wifiToggle.addEventListener("click", async (event) => {
      event.stopPropagation();
      await this.switchWifi(wifiToggle, networkList, refreshNetworks);
    });

    // Power Dropdown & Actions
    powerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = powerDropdown.classList.contains("hidden");
      closeAllDropdowns();
      powerDropdown.classList.toggle("hidden", !opening);
      powerBtn.setAttribute("aria-expanded", String(opening));
    });

    root.querySelector("#btn-reboot")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAllDropdowns();
      showModalDialog("reboot", this.t("Restart System"), this.t("Are you sure you want to restart AppMageOS?"));
    });

    // Suspend only where it can be done (DesktopSessionService.suspendAvailability: logind,
    // the caller's role and Settings > Power); a login screen that cannot suspend does not offer it.
    this.rpc("DesktopSessionRpc.getSessionState").then((state) => {
      const suspend = root.querySelector("#btn-suspend");
      if (suspend) suspend.hidden = state?.canSuspend !== true;
    }).catch((error) => this.log.warn("Session state not read; Suspend stays hidden", { error: error?.message }));

    root.querySelector("#btn-suspend")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAllDropdowns();
      showModalDialog("suspend", this.t("Suspend Session"), this.t("Are you sure you want to suspend this machine?"));
    });

    root.querySelector("#btn-poweroff")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAllDropdowns();
      showModalDialog("poweroff", this.t("Shut Down System"), this.t("Are you sure you want to shut down AppMageOS?"));
    });

    const closeAllDropdowns = () => {
      powerDropdown.classList.add("hidden");
      networkDropdown.classList.add("hidden");
      langDropdown.classList.add("hidden");
      userDropdownMenu.classList.add("hidden");
      powerBtn.setAttribute("aria-expanded", "false");
      networkBtn.setAttribute("aria-expanded", "false");
      langBtn.setAttribute("aria-expanded", "false");
      userSelectBtn.setAttribute("aria-expanded", "false");
    };

    document.addEventListener("click", () => {
      closeAllDropdowns();
    });

    this._stopTab?.();
    this._stopTab = keepTabInside(document, root);

    // Global Keybindings & Focus Management
    document.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return;
      if (e.key === "Escape") {
        if (!modalBackdrop.classList.contains("hidden")) {
          hideModalDialog();
          return;
        }
        closeAllDropdowns();
        passwordInput.focus();
      }

      // Hotkey Alt+U to immediately open user selector
      if (e.altKey && (e.key === "u" || e.key === "U")) {
        e.preventDefault();
        userSelectBtn.click();
        return;
      }

      // If user types alphanumeric characters and no modal/dropdown is active, focus password input
      if (!modalBackdrop.classList.contains("hidden") || focusIsAbove(document, root)) return;
      const isDropdownOpen = !powerDropdown.classList.contains("hidden") ||
                             !networkDropdown.classList.contains("hidden") ||
                             !langDropdown.classList.contains("hidden") ||
                             !userDropdownMenu.classList.contains("hidden");
      // Enter and Space press the focused button.
      if (controlOwnsKey(e)) return;
      if (!isDropdownOpen && e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (document.activeElement !== passwordInput) {
          passwordInput.focus();
        }
      }
    });

    // Forgot password, administrators only (disk-encryption-and-home-storage.md Q5): this computer's
    // recovery key proves they may set a new password (Root1 checks it against the drive); then they
    // sign in with that password. The key and passwords are typed in the closed recovery-key dialog,
    // never in this page's DOM; a failure is told by its code, in the person's language.
    root.querySelector("#login-forgot-btn")?.addEventListener("click", async () => {
      const username = usernameInput.value;
      if (!username) return;
      let newPassword = "";
      const done = await openRecoveryKeyEntry({ humanOnly: true,
        t: (k, r) => this.t(k, r),
        title: this.t("Enter this computer's recovery key"),
        intro: this.t("Only administrators can reset their password with this computer's recovery key. The key is 64 letters and numbers in 8 groups."),
        submitLabel: this.t("Reset password and sign in"),
        fields: [
          { name: "recoveryKey", label: this.t("Recovery key"), type: "password", help: this.t("Eight groups of letters. Upper or lower case, with or without dashes."),
            validate: v => looksLikeRecoveryKey(v) ? null : this.t("That isn't a recovery key.") },
          { name: "newPassword", label: this.t("New password"), type: "password", autocomplete: "new-password",
            validate: v => v ? null : this.t("Choose a new password.") },
          { name: "confirmPassword", label: this.t("Confirm new password"), type: "password", autocomplete: "new-password",
            validate: (v, all) => v === all.newPassword ? null : this.t("New passwords do not match.") },
        ],
        onSubmit: async values => {
          try {
            await this.rpc("SystemRpc.resetPasswordWithRecoveryKey", { username, recoveryKey: values.recoveryKey, newPassword: values.newPassword }, { timeoutMs: PASSWORD_RESET_WAIT_MS });
          } catch (error) {
            return { error: passwordResetFailureText(error?.code, (k, r) => this.t(k, r)) };
          }
          newPassword = values.newPassword;
        },
      });
      if (!done || !newPassword) { form.password.focus(); return; }
      loginMsg.className = "os-login-message";
      loginMsg.textContent = this.t("Password changed. Signing in…");
      form.password.value = newPassword;
      newPassword = "";
      form.requestSubmit();
    });

    // Sign-in outcome. The native greeter (shell/src/login.rs) closes this window on
    // success and calls window.__appmageLoginFailed(<greetd error>) on failure; nothing else
    // reports the result. So the page waits, says what is happening, and shows the real reason.
    const submitBtn = form.querySelector("button[type='submit']");
    const setSigningIn = (busy) => {
      if (submitBtn) submitBtn.disabled = busy;
      passwordInput.readOnly = busy;
      form.setAttribute("aria-busy", busy ? "true" : "false");
    };
    const loginAttempt = new LoginAttempt({
      onSlow: () => {
        setSigningIn(false);
        loginMsg.className = "os-login-message";
        loginMsg.textContent = slowSignInText((k, r) => this.t(k, r));
      },
      onFailed: (reason) => {
        setSigningIn(false);
        loginMsg.className = "os-login-message error";
        loginMsg.textContent = loginFailureText(reason.code, (k, r) => this.t(k, r));
        if (reason.wrongPassword) {
          const card = root.querySelector(".os-login-card");
          card?.classList.add("shake");
          form.password.value = "";
          setTimeout(() => card?.classList.remove("shake"), 500);
        }
        form.password.focus();
      },
    });
    this._loginAttempt = loginAttempt;
    window.__appmageLoginFailed = (message) => {
      this.log.warn("login.failed", { message: String(message ?? "").slice(0, 200) });
      loginAttempt.fail(message);
    };

    // A failed first-boot setup (appmage-firstboot / provisioning) is shown here with its reason;
    // the setup runs again at the next start, so the action is a restart.
    const firstBootBox = root.querySelector("#login-firstboot");
    root.querySelector("#login-firstboot-retry")?.addEventListener("click", (e) => {
      e.stopPropagation();
      showModalDialog("reboot", this.t("Restart System"), this.t("Setup runs again when the computer starts. Restart now?"));
    });
    this.rpc("OSConfigurationRpc.getFirstBootStatus").then((status) => {
      const failure = firstBootFailure(status);
      if (!failure || !firstBootBox) return;
      this.log.warn("login.firstboot.failed", failure);
      root.querySelector("#login-firstboot-text").textContent = firstBootFailureText(failure, (k, r) => this.t(k, r));
      firstBootBox.classList.remove("hidden");
    }).catch((err) => this.log.warn("First-boot status unavailable:", err));

    // Authentication Form Submit
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (loginAttempt.pending && submitBtn?.disabled) return;
      loginMsg.className = "os-login-message";
      loginMsg.textContent = signingInText((k, r) => this.t(k, r));

      const username = usernameInput.value;
      const password = form.password.value;
      localStorage.setItem("appmage.lastLoggedInUser", username);
      this.rpc("OSConfigurationRpc.recordLastLoginUser", { username }).catch(() => {});

      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.greeter) {
          setSigningIn(true);
          loginAttempt.start();
          window.webkit.messageHandlers.greeter.postMessage(JSON.stringify({ username, password }));
        } else {
          this.log.info("Mock session transition: greeter message handler not found.");
          setTimeout(() => this.appClient.layoutEngine.navigate("/desktop"), 1000);
        }
      } catch (err) {
        loginAttempt.cancel();
        setSigningIn(false);
        this.log.warn("login.submit.failed", err);
        loginMsg.className = "os-login-message error";
        loginMsg.textContent = loginFailureText("sign-in-failed", (k, r) => this.t(k, r));
      }
    });

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);

    let currentAppliedWallpaper = null;
    // The same picture on every other monitor.
    const backdrops = new OutputBackdrops({ shade: 0.15 });

    const setWallpaper = (bg, forceBust = false) => {
      if (!bg) return;
      const gradient = "rgba(0, 0, 0, 0.15)";

      let rawUrl = "";
      if (typeof bg === "string") {
        rawUrl = bg;
      } else if (bg.type === "color" || bg.type === "gradient") {
        root.style.setProperty("background", `${bg.value}`, "important");
        backdrops.show(bg.value);
        currentAppliedWallpaper = bg.value;
        return;
      } else {
        rawUrl = bg.resolved || bg.resolvedUrl || (bg.type === "dynamic" ? "/assets/current-login-wallpaper.jpg" : bg.value) || "/assets/current-login-wallpaper.jpg";
      }

      if (rawUrl.startsWith("#") || rawUrl.startsWith("rgb") || rawUrl.startsWith("linear-gradient")) {
        root.style.setProperty("background", `${rawUrl}`, "important");
        backdrops.show(rawUrl);
        currentAppliedWallpaper = rawUrl;
        return;
      }

      if (!forceBust && currentAppliedWallpaper === rawUrl) {
        return;
      }
      currentAppliedWallpaper = rawUrl;

      const finalUrl = (forceBust && rawUrl.includes("current-")) ? `${rawUrl}?t=${Date.now()}` : rawUrl;
      root.style.setProperty("background", `linear-gradient(${gradient}, ${gradient}), url('${finalUrl}') center/cover no-repeat`, "important");
      backdrops.show(wallpaperBackground(finalUrl));
    };

    const fetchAndApplyWallpaper = async () => {
      let wp = null;
      try {
        const wallpapers = await this.rpc("WallpaperRpc.getWallpapers");
        if (wallpapers) {
          if (wallpapers.loginConfig?.type === "dynamic") {
            wp = {
              ...wallpapers.loginConfig,
              resolved: wallpapers.login
            };
          } else if (wallpapers.login) {
            wp = wallpapers.login;
          }
        }
      } catch (e) {
        this.log.warn("Failed to fetch login wallpaper from WallpaperRpc:", e);
      }

      if (!wp) {
        try {
          const greeter = await this.rpc("OSConfigurationRpc.getGreeterSettings");
          if (greeter?.wallpaperConfig) {
            wp = greeter.wallpaperConfig;
          } else if (greeter?.wallpaper) {
            wp = greeter.wallpaper;
          }
        } catch (e) {
          this.log.warn("Failed to fetch greeter wallpaper:", e);
        }
      }

      if (wp) {
        setWallpaper(wp);
      }
      return wp;
    };

    if (socket) {
      socket.on("SETTINGS_CHANGED", (data) => {
        if (data?.name === "greeter") {
          if (data.settings?.theme) {
            this.appClient.appearance?.apply({ theme: data.settings.theme });
            document.documentElement.setAttribute("data-bs-theme", data.settings.theme);
            savePageCopy("theme", data.settings.theme);
          }
          if (data.settings?.wallpaperConfig) {
            setWallpaper(data.settings.wallpaperConfig);
          } else if (data.settings?.wallpaper) {
            setWallpaper(data.settings.wallpaper);
          }
        } else if (data?.name === "locale" || data?.name === "datetime") {
          if (data.settings?.timezone) currentTimezone = data.settings.timezone;
          if (data.settings?.use24h !== undefined) currentUse24h = data.settings.use24h;
          updateTime();
        }
      });
      socket.on("reload-login", () => {
        window.location.reload();
      });
      socket.on("login-wallpaper-changed", (data) => {
        if (data?.wallpapers?.loginConfig?.type === "dynamic") {
          setWallpaper({ ...data.wallpapers.loginConfig, resolved: data.url || data.wallpapers.login }, true);
        } else if (data?.url) {
          setWallpaper(data.url, true);
        }
      });
      socket.on("wallpaper-changed", (data) => {
        if (data?.loginConfig?.type === "dynamic") {
          setWallpaper({ ...data.loginConfig, resolved: data.login }, true);
        } else if (data?.login) {
          setWallpaper(data.login, true);
        }
      });
      socket.on("connect", () => {
        fetchAndApplyWallpaper().catch(() => {});
      });
    }

    let greeterSettings = null;
    try {
      greeterSettings = await this.rpc("OSConfigurationRpc.getGreeterSettings");
      if (greeterSettings && greeterSettings.theme) {
        document.documentElement.setAttribute("data-bs-theme", greeterSettings.theme);
        savePageCopy("theme", greeterSettings.theme);
      }
    } catch (e) {
      this.log.warn("Failed to fetch initial greeter settings:", e);
    }

    const appliedWp = await fetchAndApplyWallpaper();
    if (!appliedWp || appliedWp === "/assets/wallpaper.jpg" || (typeof appliedWp === "object" && appliedWp.resolved === "/assets/wallpaper.jpg")) {
      setTimeout(() => fetchAndApplyWallpaper().catch(() => {}), 1000);
      setTimeout(() => fetchAndApplyWallpaper().catch(() => {}), 3000);
    }

    // Load users list and pre-select last logged in user
    try {
      const rawUsers = await loadLoginUsers((method) => this.rpc(method));
      userList = rawUsers.map(u => {
        if (typeof u === "string") return { username: u, displayName: u };
        return { username: u.username, displayName: u.displayName || u.realName || u.username, photo: u.photo || null, canResetWithRecoveryKey: u.canResetWithRecoveryKey === true };
      }).filter(u => u.username !== "root");

      if (!userList.length) {
        userList = cachedUser ? [{ username: cachedUser, displayName: cachedUser }] : [{ username: "user", displayName: this.t("User") }];
      }

      setupUserSelector();

      const lastLoggedInUser = localStorage.getItem("appmage.lastLoggedInUser");
      const defaultUser = lastLoggedInUser || greeterSettings?.lastUser || (userList[0] ? userList[0].username : "");
      const selectedUser = userList.find(u => u.username === defaultUser) || userList[0];
      if (selectedUser) {
        selectUser(selectedUser);
      }
    } catch (e) {
      this.log.warn("Failed to fetch login users:", e);
    }

    // Tells the native shell (login.rs) it can now quit Plymouth's boot splash
    // -- previously that happened the moment the Wayland compositor's socket
    // existed, well before this page (or the bootloader spinner shown before
    // it) had rendered anything, potentially exposing the compositor's own
    // background or that spinner. Double-rAF is the standard idiom for "the
    // browser has actually painted the current DOM state" (the callback only
    // runs after a real frame), not just "this script finished running" --
    // good enough to close a multi-second gap even though it isn't a
    // guarantee this exact element was already inserted at that moment (the
    // caller appends the return value of this async function to the DOM,
    // outside this function's own control).
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (window.webkit?.messageHandlers?.greeter) {
          window.webkit.messageHandlers.greeter.postMessage(JSON.stringify({ action: "login-page-ready" }));
        }
      });
    });

    root.append(loginSignLine(this));
    return root;
  }

  destroy() {
    if (this._timerId) {
      clearInterval(this._timerId);
    }
    this._loginAttempt?.cancel();
    this._stopTab?.();
    this._keyboardButton?.destroy();
    super.destroy();
  }
}

OsLoginShell.styles = `
  /* The screen never scrolls: the top and bottom bars stay on it, and only the middle scrolls when the card
     is taller than the room left (sign-in-screen-scale.md, "The page's height"). */
  .os-login-shell {
    position: relative;
    height: 100vh;
    width: 100vw;
    display: grid;
    grid-template-rows: 80px minmax(0, 1fr) 80px;
    color: var(--os-text-primary, #ffffff);
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    overflow: hidden;
    transition: color var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    outline: none;
    user-select: none;
    -webkit-user-select: none;
  }
  .os-login-background-overlay {
    position: absolute;
    inset: 0;
    background: transparent !important;
    pointer-events: none;
    z-index: 1;
  }
  .os-login-top-bar {
    z-index: 50;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0 40px;
  }
  .os-top-left-controls {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .lang-menu-container {
    position: relative;
  }
  .lang-code-badge {
    font-size: var(--os-text-2xs);
    font-weight: 700;
    margin-inline-start: 2px;
    letter-spacing: 0.5px;
  }
  .lang-dropdown {
    position: absolute;
    top: 52px;
    left: 0;
    width: 200px;
    max-height: 320px;
    overflow-y: auto;
    border-radius: var(--os-radius-md, 14px);
    background-color: var(--os-surface-2, rgba(25, 25, 35, 0.96));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.15));
    box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0,0,0,0.45));
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    z-index: 100;
  }
  .lang-item {
    background: transparent;
    border: none;
    color: var(--os-text-primary, #ffffff);
    padding: 8px 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-radius: var(--os-radius-sm, 8px);
    font-size: var(--os-text-sm);
    font-weight: 500;
    cursor: pointer;
    width: 100%;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    user-select: none;
  }
  .lang-item:hover, .lang-item:focus-visible {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.12));
    color: var(--os-accent, #6366f1) !important;
    outline: none;
  }
  .lang-item.active {
    background: color-mix(in srgb, var(--os-accent, #6366f1) 22%, transparent);
    color: var(--os-accent, #6366f1);
    font-weight: 600;
  }
  .lang-item-name {
    flex: 1;
    text-align: start;
    pointer-events: none;
  }
  .lang-item-code {
    font-size: var(--os-text-2xs);
    font-weight: 700;
    opacity: 0.6;
    pointer-events: none;
  }
  .os-top-clock {
    text-align: end;
    outline: none;
    border-radius: var(--os-radius-md, 14px);
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    padding: 8px 18px;
    background-color: var(--os-surface-2, rgba(25, 25, 35, 0.85));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12));
    box-shadow: var(--os-shadow-sm, 0 4px 12px rgba(0, 0, 0, 0.2));
    transition: background-color var(--os-motion-duration-base) var(--os-motion-easing-standard), border-color var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }
  .os-top-clock:focus-visible {
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
  }
  .os-top-time-wrapper {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .os-top-time {
    display: inline-block;
    font-size: calc(var(--os-text-base) * 1.857);
    font-weight: 700;
    letter-spacing: -0.5px;
    font-variant-numeric: tabular-nums;
    color: var(--os-text-primary, #ffffff);
  }
  .os-time-ampm {
    font-size: var(--os-text-sm);
    font-weight: 800;
    color: var(--os-accent, #6366f1);
    letter-spacing: 0.5px;
  }
  .os-top-date {
    display: block;
    font-size: calc(var(--os-text-base) * 0.893);
    color: var(--os-text-secondary, rgba(255, 255, 255, 0.7));
    margin-top: 1px;
  }
  .os-login-center-container {
    z-index: 10;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
  }
  /* auto margins centre the card and, unlike place-items, keep its top reachable when it overflows */
  .os-login-center-container > .os-login-card {
    margin: auto;
  }
  .glass {
    background: var(--os-surface-overlay, rgba(20, 20, 30, 0.75));
    backdrop-filter: var(--os-surface-overlay-blur, blur(24px));
    -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(24px));
    border-width: var(--os-border-width, 1px);
    border-style: var(--os-border-style, solid);
    border-color: var(--os-border-color, rgba(255, 255, 255, 0.12));
  }
  .os-login-card {
    width: 380px;
    padding: 36px 40px;
    border-radius: var(--os-radius-lg, 24px);
    border-width: var(--os-border-width, 1px);
    border-style: var(--os-border-style, solid);
    border-color: var(--os-border-color, rgba(255, 255, 255, 0.12));
    background-color: var(--os-surface-2, rgba(25, 25, 35, 0.85));
    box-shadow: var(--os-shadow-lg, 0 16px 40px rgba(0,0,0,0.4));
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 24px;
    transition: transform var(--os-motion-duration-base, var(--os-motion-duration-base)) var(--os-motion-easing-spring, ease),
                background-color var(--os-motion-duration-base, 0.25s) ease,
                border-color var(--os-motion-duration-base, 0.25s) ease;
  }
  .os-login-card.shake {
    animation: shake var(--os-motion-duration-slow) cubic-bezier(.36,.07,.19,.97) both;
    transform: translate3d(0, 0, 0);
  }
  @keyframes shake {
    10%, 90% { transform: translate3d(-6px, 0, 0); }
    20%, 80% { transform: translate3d(8px, 0, 0); }
    30%, 50%, 70% { transform: translate3d(-10px, 0, 0); }
    40%, 60% { transform: translate3d(10px, 0, 0); }
  }
  .os-user-profile {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    width: 100%;
  }
  .os-user-avatar {
    width: 92px;
    height: 92px;
    border-radius: var(--os-radius-full, 50%);
    background: linear-gradient(135deg, var(--os-accent, #6366f1) 0%, color-mix(in srgb, var(--os-accent, #6366f1), var(--os-on-color) 30%) 100%);
    display: grid;
    place-items: center;
    box-shadow: var(--os-shadow-glow, 0 8px 24px rgba(99, 102, 241, 0.35));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.2));
    transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }
  .os-user-avatar:hover {
    transform: rotate(4deg) scale(1.04);
  }
  .os-avatar-initial {
    font-size: calc(var(--os-text-base) * 2.714);
    font-weight: 700;
    color: var(--os-on-color);
    text-shadow: 0 2px 4px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
  }
  .os-username-display {
    font-family: var(--os-font-display, inherit);
    font-size: calc(var(--os-text-base) * 1.5);
    font-weight: var(--os-font-heading-weight, 700);
    color: var(--os-text-primary, #ffffff);
    text-align: center;
  }

  /* Custom Themed User Selector */
  .os-custom-user-select-container {
    position: relative;
    width: 100%;
  }
  .os-custom-user-select-trigger {
    width: 100%;
    background: var(--os-surface-3, rgba(40, 40, 55, 0.8));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12));
    color: var(--os-text-primary, #ffffff);
    padding: 8px 16px;
    border-radius: var(--os-radius-pill, 9999px);
    font-size: calc(var(--os-text-base) * 0.964);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    cursor: pointer;
    outline: none;
    box-shadow: var(--os-shadow-sm, 0 2px 4px rgba(0,0,0,0.1));
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-custom-user-select-trigger:hover, .os-custom-user-select-trigger:focus-visible {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.12));
    border-color: var(--os-accent, #6366f1);
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
  }
  .selected-user-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 260px;
  }
  .os-user-dropdown-menu {
    position: absolute;
    top: 44px;
    left: 0;
    right: 0;
    max-height: 280px;
    border-radius: var(--os-radius-md, 14px);
    background-color: var(--os-surface-2, rgba(25, 25, 35, 0.96));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.15));
    box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0,0,0,0.45));
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    z-index: 50;
  }
  .os-user-search-wrapper {
    position: relative;
    width: 100%;
    margin-bottom: 2px;
  }
  .os-user-search-wrapper .search-icon {
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--os-text-muted, rgba(255, 255, 255, 0.5));
    pointer-events: none;
  }
  .os-user-search-input {
    width: 100%;
    height: 34px;
    background: var(--os-surface-3, rgba(255, 255, 255, 0.08));
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    border-radius: var(--os-radius-sm, 8px);
    padding: 0 10px 0 32px;
    font-size: calc(var(--os-text-base) * 0.893);
    color: var(--os-text-primary, #ffffff);
    outline: none;
    user-select: text;
    -webkit-user-select: text;
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-user-search-input:focus {
    border-color: var(--os-accent, #6366f1);
    background: var(--os-surface-3, rgba(255, 255, 255, 0.14));
  }
  .os-user-items-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: 220px;
    overflow-y: auto;
  }
  .os-user-no-match {
    padding: 16px;
    font-size: var(--os-text-sm);
    color: var(--os-text-muted, rgba(255, 255, 255, 0.5));
    text-align: center;
  }
  .os-user-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: var(--os-radius-sm, 8px);
    background: transparent;
    cursor: pointer;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    outline: none;
    user-select: none;
  }
  .os-user-item:hover, .os-user-item:focus-visible, .os-user-item.highlighted {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.12));
    outline: none;
  }
  .os-user-item.active {
    background: color-mix(in srgb, var(--os-accent, #6366f1) 22%, transparent);
  }
  .user-item-avatar {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: var(--os-accent, #6366f1);
    color: var(--os-on-color);
    display: grid;
    place-items: center;
    font-size: var(--os-text-sm);
    font-weight: 700;
    flex-shrink: 0;
    pointer-events: none;
  }
  .user-item-info {
    display: flex;
    flex-direction: column;
    flex: 1;
    overflow: hidden;
    pointer-events: none;
  }
  .user-item-name {
    font-size: var(--os-text-sm);
    font-weight: 600;
    color: var(--os-text-primary, #ffffff);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .user-item-uname {
    font-size: var(--os-text-2xs);
    color: var(--os-text-secondary, rgba(255, 255, 255, 0.6));
  }
  .user-item-check {
    color: var(--os-accent, #6366f1);
    opacity: 0;
    flex-shrink: 0;
    pointer-events: none;
  }
  .os-user-item.active .user-item-check {
    opacity: 1;
  }

  /* Password input & controls */
  .os-login-inputs {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .os-input-wrapper {
    position: relative;
    width: 100%;
    display: flex;
    align-items: center;
  }
  .action-icon-btn {
    position: absolute;
    inset-block-start: 50%;
    inset-inline-end: 12px;
    transform: translateY(-50%);
    background: transparent;
    border: none;
    color: var(--os-text-muted, rgba(255, 255, 255, 0.45));
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
    border-radius: var(--os-radius-sm, 6px);
    transition: color var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    z-index: 2;
  }
  .action-icon-btn:hover, .action-icon-btn:focus-visible {
    color: var(--os-text-primary, #ffffff);
    background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    outline: none;
  }
  .caps-lock-indicator {
    position: absolute;
    inset-block-start: 50%;
    inset-inline-end: 42px;
    transform: translateY(-50%);
    color: var(--os-warning);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    width: 18px;
    height: 18px;
    z-index: 2;
    transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-input {
    width: 100%;
    height: 48px;
    background: var(--os-surface-3, rgba(40, 40, 55, 0.8));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12));
    border-radius: var(--os-radius-sm, 10px);
    color: var(--os-text-primary, #ffffff);
    padding: 0 68px;
    font-size: calc(var(--os-text-base) * 1.071);
    outline: none;
    text-align: center;
    user-select: text;
    -webkit-user-select: text;
    box-shadow: var(--os-shadow-sm, 0 2px 4px rgba(0,0,0,0.1));
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-input:focus {
    border-color: var(--os-accent, #6366f1);
    background: var(--os-surface-2, rgba(25, 25, 35, 0.9));
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
  }

  /* One caps lock sign and one reveal button: ours */
${HIDE_WEBKIT_CAPS_LOCK_SIGN}  input[type="password"]::-ms-reveal,
  input[type="password"]::-ms-clear {
    display: none !important;
  }

  .os-primary-btn {
    width: 100%;
    height: 48px;
    background: var(--os-accent, #6366f1);
    border: none;
    border-radius: var(--os-radius-sm, 10px);
    color: var(--os-on-color) !important;
    font-size: calc(var(--os-text-base) * 1.071);
    font-weight: 600;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    box-shadow: var(--os-shadow-glow, 0 4px 14px rgba(99, 102, 241, 0.35));
    transition: background var(--os-motion-duration-base) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    outline: none;
  }
  .os-primary-btn:hover, .os-primary-btn:focus-visible {
    background: color-mix(in srgb, var(--os-accent, #6366f1), var(--os-scrim-color) 10%);
    transform: translateY(-1px);
    box-shadow: var(--os-shadow-glow, 0 6px 20px rgba(99, 102, 241, 0.45));
    outline: none;
  }
  .os-primary-btn:active {
    transform: scale(0.97);
  }
  .os-secondary-btn {
    height: 44px;
    padding: 0 20px;
    background: var(--os-surface-3, rgba(255, 255, 255, 0.1));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.15));
    border-radius: var(--os-radius-sm, 10px);
    color: var(--os-text-primary, #ffffff);
    font-size: var(--os-text-base);
    font-weight: 600;
    cursor: pointer;
    outline: none;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-secondary-btn:hover, .os-secondary-btn:focus-visible {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.18));
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
  }
  .os-login-message {
    min-height: 20px;
    font-size: var(--os-text-sm);
    color: var(--os-text-secondary, rgba(255, 255, 255, 0.7));
    text-align: center;
    transition: color var(--os-motion-duration-base);
  }
  .os-login-firstboot {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border-radius: var(--os-radius-md, 10px);
    background: var(--os-danger-subtle, rgba(220, 53, 69, 0.15));
    text-align: center;
    font-size: var(--os-text-sm);
  }
  .os-login-firstboot p { margin: 0; }
  .os-login-forgot {
    align-self: center;
    background: none;
    border: 0;
    color: inherit;
    opacity: .85;
    text-decoration: underline;
    cursor: pointer;
    font: inherit;
    font-size: var(--os-text-sm, 14px);
    padding: 4px 8px;
    border-radius: var(--os-radius-sm, 6px);
    transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-login-forgot:hover, .os-login-forgot:focus-visible {
    opacity: 1;
    outline: none;
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
  }
  .os-login-message.error {
    color: var(--os-danger);
    font-weight: 600;
  }
  .os-login-message.success {
    color: var(--os-success);
    font-weight: 600;
  }
  .os-login-bottom-bar {
    z-index: 50;
    display: flex;
    justify-content: flex-end;
    align-items: center;
    padding: 0 40px;
  }
  .os-login-actions {
    display: flex;
    gap: 14px;
    align-items: center;
  }
  .action-btn {
    background: var(--os-surface-3, rgba(40, 40, 55, 0.8));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12));
    color: var(--os-text-primary, #ffffff);
    height: 44px;
    min-width: 44px;
    padding: 0 12px;
    border-radius: var(--os-radius-full, 9999px);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    box-shadow: var(--os-shadow-sm, 0 2px 4px rgba(0,0,0,0.1));
    outline: none;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .action-btn:hover, .action-btn:focus-visible {
    background: color-mix(in srgb, var(--os-accent, #6366f1) 22%, var(--os-surface-3, rgba(40, 40, 55, 0.8)));
    border-color: var(--os-accent, #6366f1);
    box-shadow: var(--ab-focus-ring, 0 0 0 2px var(--os-accent, #6366f1));
    transform: translateY(-1px);
  }
  .action-btn:active {
    transform: scale(0.94);
  }
  .power-menu-container, .network-menu-container {
    position: relative;
  }
  .network-dropdown {
    position: absolute;
    bottom: 54px;
    right: 0;
    width: min(320px, calc(100vw - 32px));
    max-height: 360px;
    overflow: auto;
    border-radius: var(--os-radius-md, 14px);
    padding: 12px;
    z-index: 100;
  }
  .network-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
  }
  .network-toggle, .network-item {
    color: var(--os-text-primary, #ffffff);
    border: 0;
    cursor: pointer;
  }
  .network-toggle {
    background: var(--os-surface-3, rgba(255, 255, 255, 0.1));
    border-radius: var(--os-radius-pill, 9999px);
    padding: 6px 12px;
    font-size: var(--os-text-xs);
  }
  .network-toggle.active {
    background: var(--os-accent, #6366f1);
    color: var(--os-on-color);
  }
  .network-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: var(--os-text-secondary, rgba(255, 255, 255, 0.7));
  }
  .network-item {
    width: 100%;
    display: flex;
    justify-content: space-between;
    background: transparent;
    padding: 9px 10px;
    border-radius: var(--os-radius-sm, 6px);
    text-align: start;
  }
  .network-item:hover, .network-item:focus-visible {
    background: color-mix(in srgb, var(--os-accent, #6366f1) 20%, transparent);
    outline: none;
  }
  .power-dropdown {
    position: absolute;
    bottom: 54px;
    right: 0;
    width: 160px;
    border-radius: var(--os-radius-md, 14px);
    background-color: var(--os-surface-2, rgba(25, 25, 35, 0.95));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.15));
    box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0,0,0,0.4));
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    z-index: 100;
  }
  .dropdown-item {
    background: transparent;
    border: none;
    color: var(--os-text-primary, #ffffff);
    padding: 10px 14px;
    text-align: start;
    border-radius: var(--os-radius-sm, 6px);
    font-size: var(--os-text-sm);
    font-weight: 500;
    cursor: pointer;
    width: 100%;
    outline: none;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .dropdown-item:hover, .dropdown-item:focus-visible {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.1));
    color: var(--os-accent, #6366f1) !important;
  }

  /* In-Page Confirmation Modal Dialog */
  .os-login-modal-backdrop {
    position: fixed;
    inset: 0;
    background: color-mix(in srgb, var(--os-scrim-color) 65%, transparent);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    display: grid;
    place-items: center;
    z-index: 1000;
  }
  .os-login-modal-dialog {
    width: min(420px, calc(100vw - 32px));
    padding: 28px;
    border-radius: var(--os-radius-lg, 20px);
    background-color: var(--os-surface-2, rgba(30, 30, 42, 0.92));
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.15));
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
    display: flex;
    flex-direction: column;
    gap: 16px;
    text-align: center;
  }
  .modal-title {
    font-size: calc(var(--os-text-base) * 1.357);
    font-weight: 700;
    margin: 0;
    color: var(--os-text-primary, #ffffff);
  }
  .modal-body {
    font-size: var(--os-text-base);
    color: var(--os-text-secondary, rgba(255, 255, 255, 0.75));
    margin: 0;
    line-height: 1.5;
  }
  .modal-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    margin-top: 8px;
  }
  .modal-confirm-btn {
    height: 44px;
  }

  .hidden {
    display: none !important;
  }

  /* Theme Icon Toggling */
  [data-bs-theme="dark"] .theme-icon-sun { display: block; }
  [data-bs-theme="dark"] .theme-icon-moon { display: none; }
  [data-bs-theme="light"] .theme-icon-sun { display: none; }
  [data-bs-theme="light"] .theme-icon-moon { display: block; }

  /* Light mode token adjustments */
  [data-bs-theme="light"] .os-login-card,
  [data-bs-theme="light"] .os-user-dropdown-menu,
  [data-bs-theme="light"] .lang-dropdown,
  [data-bs-theme="light"] .power-dropdown,
  [data-bs-theme="light"] .os-top-clock,
  [data-bs-theme="light"] .os-login-modal-dialog {
    background-color: var(--os-surface-overlay);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-primary);
    box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 12%, transparent);
  }
  [data-bs-theme="light"] .os-top-time {
    color: var(--os-text-primary);
  }
  [data-bs-theme="light"] .os-top-date {
    color: var(--os-text-secondary);
  }
  [data-bs-theme="light"] .os-input,
  [data-bs-theme="light"] .os-user-search-input,
  [data-bs-theme="light"] .os-custom-user-select-trigger,
  [data-bs-theme="light"] .action-btn {
    background: rgba(240, 243, 249, 0.9);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-primary);
  }
  [data-bs-theme="light"] .os-username-display,
  [data-bs-theme="light"] .modal-title,
  [data-bs-theme="light"] .user-item-name,
  [data-bs-theme="light"] .lang-item-name {
    color: var(--os-text-primary);
  }
  [data-bs-theme="light"] .dropdown-item,
  [data-bs-theme="light"] .lang-item {
    color: var(--os-text-primary);
  }
  [data-bs-theme="light"] .os-secondary-btn {
    background: color-mix(in srgb, var(--os-scrim-color) 6%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-primary);
  }

  /* Short screens (sign-in-screen-scale.md, "The page's height"): below 720 logical pixels the bars and the
     card get tighter, so 1920 x 1080 at 200 % (960 x 540) shows everything at once. 720 and taller keep the
     normal layout. Buttons and the password field stay at least 44 px high. */
  @media (max-height: 719.98px) {
    .os-login-shell {
      grid-template-rows: 60px minmax(0, 1fr) 60px;
    }
    .os-top-clock {
      padding: 4px 14px;
    }
    .os-top-time {
      font-size: calc(var(--os-text-base) * 1.5);
    }
    .os-login-card {
      padding: 20px 32px;
      gap: 12px;
    }
    .os-user-profile {
      gap: 8px;
    }
    .os-user-avatar {
      width: 60px;
      height: 60px;
    }
    .os-avatar-initial {
      font-size: calc(var(--os-text-base) * 1.857);
    }
    .os-username-display {
      font-size: calc(var(--os-text-base) * 1.286);
    }
    .os-custom-user-select-trigger {
      padding: 6px 16px;
    }
    .os-user-dropdown-menu {
      max-height: 200px;
    }
    .os-user-items-list {
      max-height: 140px;
    }
    .os-login-inputs {
      gap: 10px;
    }
    .os-input, .os-primary-btn {
      height: 44px;
    }
    .os-login-forgot {
      padding: 2px 8px;
    }
    .lang-dropdown {
      max-height: calc(100vh - 80px);
    }
    .network-dropdown {
      max-height: calc(100vh - 80px);
    }
  }

  /* Responsive Adjustments */
  @media (max-width: 480px) {
    .os-login-card {
      width: 90%;
      padding: 24px;
    }
    .os-login-top-bar, .os-login-bottom-bar {
      padding: 0 16px;
    }
  }
`;
