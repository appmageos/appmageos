import { escapeHtml } from "@appmage/app-sdk";
import { signInPhoto } from "../../sign-in-photo.js";
import { ACCOUNT_CHANGE, accountFailureText } from "./helpers/accountRefusal.js";
const AVATAR_PRESETS = [
  { id: "preset-blue", name: "Astronaut Blue", gradient: "linear-gradient(135deg, #3b82f6, #1d4ed8)", icon: "bi bi-person-fill" },
  { id: "preset-purple", name: "Cosmic Purple", gradient: "linear-gradient(135deg, #8b5cf6, #6d28d9)", icon: "bi bi-stars" },
  { id: "preset-emerald", name: "Emerald Cyber", gradient: "linear-gradient(135deg, #10b981, #047857)", icon: "bi bi-shield-check" },
  { id: "preset-amber", name: "Solar Amber", gradient: "linear-gradient(135deg, #f59e0b, #b45309)", icon: "bi bi-lightning-charge-fill" },
  { id: "preset-rose", name: "Neon Rose", gradient: "linear-gradient(135deg, #ec4899, #be185d)", icon: "bi bi-heart-fill" },
  { id: "preset-cyan", name: "Aqua Wave", gradient: "linear-gradient(135deg, #06b6d4, #0e7490)", icon: "bi bi-globe2" }
];

export default class MyAccountPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("MyAccountPanel") : (window.Logger ? new window.Logger("MyAccountPanel") : console));
  }

  static id = "my-account";
  // Does not apply everywhere (the availability resolver; Settings greys it with the reason).
  static requires = ["feature:accountSecurity"];
  static label = "My Account";
  static icon = "bi bi-person-badge-fill";
  static position = 100;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.account = null;
    this.shell = null;
    this.container = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  esc(text) { return escapeHtml(text); }

  /** Throws when it can't be read: a made-up "User" would be shown, and saved, as the person's own. */
  async load() { this.account = await this.shell.rpc("SystemRpc.getMyAccount"); }

  renderAvatarHtml() {
    const acc = this.account || {};
    const displayName = acc.realName || acc.displayName || acc.username || "User";
    const initial = displayName.charAt(0).toUpperCase() || "U";
    const avatarTimestamp = Date.now();

    if (acc.hasAvatar && acc.avatarPath) {
      return `
        <div class="my-account-avatar-img-wrap" style="width: 88px; height: 88px; border-radius: 50%; overflow: hidden; border: 3px solid var(--os-accent, #3b82f6); box-shadow: 0 4px 16px color-mix(in srgb, var(--os-shadow-color) 25%, transparent); background: var(--os-surface-3, #1e293b); flex-shrink: 0; position: relative;">
          <img src="/api/fs/read?path=${encodeURIComponent(acc.avatarPath)}&t=${avatarTimestamp}" alt="${this.esc(displayName)}" style="width: 100%; height: 100%; object-fit: cover;" data-img-fallback="next"><div class="my-account-avatar-fallback" style="display: none;" data-i18n-skip>${escapeHtml(initial)}</div>
        </div>
      `;
    }

    return `
      <div class="my-account-avatar-fallback" style="width: 88px; height: 88px; border-radius: 50%; background: linear-gradient(135deg, var(--os-accent, #3b82f6), #1d4ed8); color: var(--os-on-color); display: grid; place-items: center; font-size: calc(var(--os-text-base) * 2.571); font-weight: 700; flex-shrink: 0; box-shadow: 0 4px 16px color-mix(in srgb, var(--os-accent) 35%, transparent); border: 3px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);" data-i18n-skip>
        ${escapeHtml(initial)}
      </div>
    `;
  }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    await this.load();

    const acc = this.account || {};
    const displayName = acc.realName || acc.displayName || acc.username || "User";
    const username = acc.username || "user";
    const roleLabel = acc.isAdmin ? this.t("Administrator") : this.t("Standard User");
    const roleIcon = acc.isAdmin ? "bi-shield-check" : "bi-person";
    const roleBadgeClass = acc.isAdmin ? "badge-admin" : "badge-standard";

    container.innerHTML = `
      <style>
        .my-account-page {
          max-width: 860px;
          margin: 0 auto;
          width: 100%;
          display: flex;
          flex-direction: column;
          gap: 20px;
          animation: fadeIn var(--os-motion-duration-base) var(--os-motion-easing-standard);
        }
        .my-account-card {
          background: var(--os-surface-2, var(--bs-tertiary-bg));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-card-radius);
          padding: 22px 26px;
          display: flex;
          flex-direction: column;
          gap: 16px;
          box-shadow: 0 2px 10px color-mix(in srgb, var(--os-shadow-color) 6%, transparent);
        }
        .my-account-hero {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 24px;
          padding: 26px 30px;
          border-radius: var(--os-radius-md);
          background: linear-gradient(135deg, color-mix(in srgb, var(--os-accent, #3b82f6) 12%, var(--os-surface-2, #1e293b)), var(--os-surface-2, #1e293b));
          border: 1px solid color-mix(in srgb, var(--os-accent, #3b82f6) 30%, var(--os-border-color, rgba(255,255,255,0.1)));
        }
        .my-account-profile-summary {
          display: flex;
          align-items: center;
          gap: 20px;
        }
        .my-account-hero-titles h2 {
          margin: 0 0 4px 0;
          font-size: calc(var(--os-text-base) * 1.429);
          font-weight: 700;
          color: var(--os-text-primary, var(--bs-heading-color));
          letter-spacing: -0.3px;
        }
        .my-account-username-tag {
          font-size: var(--os-text-sm);
          color: var(--os-text-secondary, var(--bs-secondary-color));
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .badge-admin {
          background: color-mix(in srgb, var(--os-accent, #3b82f6) 20%, transparent);
          color: var(--os-accent, #3b82f6);
          border: 1px solid color-mix(in srgb, var(--os-accent, #3b82f6) 40%, transparent);
          font-size: var(--os-text-2xs);
          font-weight: 600;
          padding: 2px 8px;
          border-radius: var(--os-radius-sm);
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .badge-standard {
          background: var(--os-surface-3, rgba(255,255,255,0.06));
          color: var(--os-text-secondary, #94a3b8);
          border: 1px solid var(--os-border-color, rgba(255,255,255,0.1));
          font-size: var(--os-text-2xs);
          font-weight: 600;
          padding: 2px 8px;
          border-radius: var(--os-radius-sm);
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .my-account-section-title {
          font-size: calc(var(--os-text-base) * 1.071);
          font-weight: 700;
          color: var(--os-text-primary, var(--bs-heading-color));
          display: flex;
          align-items: center;
          gap: 8px;
          margin: 0;
        }
        .my-account-grid-2 {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 16px;
        }
        .my-account-field {
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .my-account-field label {
          font-size: var(--os-text-xs);
          font-weight: 600;
          color: var(--os-text-secondary, var(--bs-secondary-color));
          text-transform: uppercase;
          letter-spacing: 0.4px;
        }
        .my-account-meta-table {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
          gap: 14px;
          background: var(--os-surface-1, rgba(0,0,0,0.15));
          padding: 16px;
          border-radius: var(--os-radius-sm);
          border: 1px solid var(--os-border-color, rgba(255,255,255,0.05));
        }
        .my-account-meta-item {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .my-account-meta-label {
          font-size: var(--os-text-2xs);
          color: var(--os-text-secondary, #94a3b8);
          font-weight: 600;
          text-transform: uppercase;
        }
        .my-account-meta-val {
          font-size: calc(var(--os-text-base) * 0.964);
          font-weight: 600;
          color: var(--os-text-primary, #f8fafc);
          font-family: var(--os-font-mono, monospace);
        }
        .group-pill {
          display: inline-block;
          font-size: var(--os-text-2xs);
          font-family: var(--os-font-mono, monospace);
          background: var(--os-surface-3, rgba(255,255,255,0.08));
          padding: 2px 6px;
          border-radius: var(--os-radius-xs);
          margin: 2px;
          color: var(--os-text-primary, #e2e8f0);
        }
      </style>

      <div class="my-account-page" data-testid="my-account-panel">
        <!-- Hero Header -->
        <div class="my-account-hero glass">
          <div class="my-account-profile-summary">
            ${this.renderAvatarHtml()}
            <div class="my-account-hero-titles">
              <h2 data-i18n-skip>${this.esc(displayName)}</h2>
              <div class="my-account-username-tag">
                <span>@<span data-i18n-skip>${this.esc(username)}</span></span>
                <span class="${roleBadgeClass}"><i class="bi ${roleIcon}"></i> ${roleLabel}</span>
              </div>
            </div>
          </div>
          <div style="display: flex; gap: 8px; flex-wrap: wrap;">
            <button class="settings-btn settings-btn-primary" id="btn-change-avatar" style="height: 36px; font-size: var(--os-text-sm);">
              <i class="bi bi-camera-fill"></i> ${this.t("Change Photo")}
            </button>
            ${acc.hasAvatar ? `
              <button class="settings-btn text-danger" id="btn-remove-avatar" title="${this.t("Remove custom photo")}" style="height: 36px; width: 36px; padding: 0; display: grid; place-items: center;">
                <i class="bi bi-trash"></i>
              </button>
            ` : ''}
          </div>
        </div>

        ${acc.hasAvatar ? `
        <label class="my-account-card settings-row" style="flex-direction: row;">
          <span>${escapeHtml(this.t("Show my photo on the sign-in screen"))}<br><small>${escapeHtml(this.t("Everybody at this computer sees it there."))}</small></span>
          <span class="settings-switch"><input type="checkbox" id="my-sign-in-photo" data-human-only ${acc.signInPhoto ? "checked" : ""}><span></span></span>
        </label>` : ""}

        <!-- Personal Details Form -->
        <div class="my-account-card">
          <div class="my-account-section-title">
            <i class="bi bi-person-lines-fill text-primary"></i> ${this.t("Profile Details")}
          </div>
          <form id="form-my-profile">
            <div class="my-account-grid-2">
              <div class="my-account-field">
                <label for="input-my-realname">${this.t("Full / Real Name")}</label>
                <input class="settings-input theme-input" id="input-my-realname" type="text" value="${this.esc(acc.realName || displayName)}" required maxlength="120" style="width: 100%;">
              </div>
              <div class="my-account-field">
                <label for="select-my-shell">${this.t("Login Shell")}</label>
                <select class="settings-select form-select" id="select-my-shell" style="width: 100%;">
                  <option value="/bin/bash" ${acc.shell === '/bin/bash' ? 'selected' : ''} data-i18n="/bin/bash (Default Bash)">/bin/bash (Default Bash)</option>
                  <option value="/bin/zsh" ${acc.shell === '/bin/zsh' || acc.shell === '/usr/bin/zsh' ? 'selected' : ''} data-i18n="/bin/zsh (Z Shell)">/bin/zsh (Z Shell)</option>
                  <option value="/bin/sh" ${acc.shell === '/bin/sh' ? 'selected' : ''} data-i18n="/bin/sh (POSIX Shell)">/bin/sh (POSIX Shell)</option>
                </select>
              </div>
            </div>
            <div style="display: flex; justify-content: flex-end; margin-top: 16px;">
              <button class="settings-btn settings-btn-primary" type="submit" id="btn-save-my-profile" style="height: 34px; font-size: var(--os-text-sm);">
                <i class="bi bi-check2"></i> ${this.t("Save Profile")}
              </button>
            </div>
          </form>
        </div>

        <!-- Password Change Card -->
        <div class="my-account-card">
          <div class="my-account-section-title">
            <i class="bi bi-shield-lock-fill text-primary"></i> ${this.t("Password & Security")}
          </div>
          <p style="margin: 0; font-size: var(--os-text-sm); color: var(--os-text-secondary, #94a3b8);">
            ${this.t("Update your personal account password. Enter your current password to authorize the change.")}
          </p>
          <form id="form-my-password">
            <div class="my-account-field" style="margin-bottom: 12px;">
              <label for="input-current-password">${this.t("Current Password *")}</label>
              <input class="settings-input theme-input" id="input-current-password" type="password" placeholder="••••••••" data-i18n-placeholder="••••••••" required autocomplete="current-password" style="width: 100%;">
            </div>
            <div class="my-account-grid-2">
              <div class="my-account-field">
                <label for="input-new-password">${this.t("New Password *")}</label>
                <input class="settings-input theme-input" id="input-new-password" type="password" placeholder="${this.t("At least 6 characters")}" required minlength="1" autocomplete="new-password" style="width: 100%;">
              </div>
              <div class="my-account-field">
                <label for="input-confirm-new-password">${this.t("Confirm New Password *")}</label>
                <input class="settings-input theme-input" id="input-confirm-new-password" type="password" placeholder="${this.t("Repeat new password")}" required minlength="1" autocomplete="new-password" style="width: 100%;">
              </div>
            </div>
            <div id="password-change-feedback" style="font-size: calc(var(--os-text-base) * 0.893); font-weight: 600; margin-top: 10px; min-height: 18px;"></div>
            <div style="display: flex; justify-content: flex-end; margin-top: 8px;">
              <button class="settings-btn settings-btn-primary" type="submit" id="btn-submit-change-password" data-human-only style="height: 34px; font-size: var(--os-text-sm);">
                <i class="bi bi-key-fill"></i> ${this.t("Update Password")}
              </button>
            </div>
          </form>
        </div>

        <!-- Account System Info -->
        <div class="my-account-card">
          <div class="my-account-section-title">
            <i class="bi bi-info-circle-fill text-primary"></i> ${this.t("Account Details & Environment")}
          </div>
          <div class="my-account-meta-table">
            <div class="my-account-meta-item">
              <span class="my-account-meta-label" data-i18n="User ID (UID)">User ID (UID)</span>
              <span class="my-account-meta-val">${escapeHtml(acc.uid ?? 1000)}</span>
            </div>
            <div class="my-account-meta-item">
              <span class="my-account-meta-label" data-i18n="Primary Group (GID)">Primary Group (GID)</span>
              <span class="my-account-meta-val">${escapeHtml(acc.gid ?? 1000)}</span>
            </div>
            <div class="my-account-meta-item">
              <span class="my-account-meta-label" data-i18n="Home Directory">Home Directory</span>
              <span class="my-account-meta-val" data-i18n-skip>${this.esc(acc.home || `/home/${username}`)}</span>
            </div>
            <div class="my-account-meta-item">
              <span class="my-account-meta-label" data-i18n="Session Architecture">Session Architecture</span>
              <span class="my-account-meta-val" data-i18n="Wayland Native">Wayland Native</span>
            </div>
          </div>
          ${Array.isArray(acc.groups) && acc.groups.length ? `
            <div style="margin-top: 8px;">
              <span class="my-account-meta-label" style="display: block; margin-bottom: 6px;">${this.t("Group Memberships")}</span>
              <div>${acc.groups.map(g => `<span class="group-pill">${this.esc(g)}</span>`).join("")}</div>
            </div>
          ` : ''}
          <div style="display: flex; gap: 12px; margin-top: 8px; flex-wrap: wrap;">
            <button class="settings-btn" id="btn-goto-online-accounts" style="font-size: calc(var(--os-text-base) * 0.893);">
              <i class="bi bi-cloud-check"></i> ${this.t("Manage Online Accounts")}
            </button>
            <button class="settings-btn" id="btn-goto-cloud-drives" style="font-size: calc(var(--os-text-base) * 0.893);">
              <i class="bi bi-folder-symlink"></i> ${this.t("Manage Cloud Drives")}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  /** Draws the page again with its controls bound. render() only draws: the shell binds what it draws. */
  async redraw(shell, container) {
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  bindEvents(shell, container) {
    // Save Profile
    const formProfile = container.querySelector("#form-my-profile");
    if (formProfile) {
      formProfile.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btnSave = formProfile.querySelector("#btn-save-my-profile");
        const realName = container.querySelector("#input-my-realname")?.value.trim();
        const shellPath = container.querySelector("#select-my-shell")?.value;

        if (/[<>"\p{Cc}]/u.test(realName || "")) { shell.showStatus?.(shell.t("A name can't contain <, >, \" or line breaks."), "error"); return; }
        if (btnSave) btnSave.disabled = true;
        try {
          await shell.rpc("SystemRpc.updateMyProfile", { realName, shell: shellPath }, ACCOUNT_CHANGE);
          shell.showStatus?.(shell.t("Profile updated successfully!"), "success");
          await this.redraw(shell, container);
        } catch (err) {
          shell.showStatus?.(accountFailureText(shell, err, "The profile was not saved"), "error");
          if (btnSave) btnSave.disabled = false;
        }
      });
    }

    // Change Password
    const formPassword = container.querySelector("#form-my-password");
    if (formPassword) {
      formPassword.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btnSubmit = formPassword.querySelector("#btn-submit-change-password");
        const feedback = container.querySelector("#password-change-feedback");
        const currentPassword = container.querySelector("#input-current-password")?.value;
        const newPassword = container.querySelector("#input-new-password")?.value;
        const confirmNewPassword = container.querySelector("#input-confirm-new-password")?.value;

        if (feedback) feedback.textContent = "";

        if (!currentPassword) {
          if (feedback) {
            feedback.style.color = "var(--bs-danger, #ef4444)";
            feedback.textContent = shell.t("Please enter your current password.");
          }
          return;
        }

        if (!newPassword || newPassword !== confirmNewPassword) {
          if (feedback) {
            feedback.style.color = "var(--bs-danger, #ef4444)";
            feedback.textContent = shell.t("New passwords do not match.");
          }
          return;
        }

        if (btnSubmit) btnSubmit.disabled = true;
        try {
          const change = { currentPassword, newPassword };
          await shell.rpc("SystemRpc.changeMyPassword", change, ACCOUNT_CHANGE);
          if (feedback) {
            feedback.style.color = "var(--bs-success, #10b981)";
            feedback.textContent = shell.t("Password changed successfully!");
          }
          formPassword.reset();
          shell.showStatus?.(shell.t("Password changed successfully!"), "success");
          setTimeout(() => {
            if (feedback) feedback.textContent = "";
          }, 5000);
        } catch (err) {
          if (feedback) {
            feedback.style.color = "var(--bs-danger, #ef4444)";
            feedback.textContent = accountFailureText(shell, err, "The password was not changed");
          }
        } finally {
          if (btnSubmit) btnSubmit.disabled = false;
        }
      });
    }


    // Change Avatar Trigger
    const btnChangeAvatar = container.querySelector("#btn-change-avatar");
    if (btnChangeAvatar) {
      btnChangeAvatar.addEventListener("click", () => this.openAvatarModal());
    }

    const signInSwitch = container.querySelector("#my-sign-in-photo");
    signInSwitch?.addEventListener("change", async () => {
      signInSwitch.disabled = true;
      try {
        if (signInSwitch.checked) await this.showOnSignInScreen(this.account.avatarPath);
        else await shell.rpc("SystemRpc.removeSignInPhoto", {});
      } catch (error) {
        this.log.warn("The sign-in photo was not changed", { error: error?.message });
        signInSwitch.checked = !signInSwitch.checked;
        shell.showStatus?.(shell.t("The photo on the sign-in screen couldn't be changed. Try again."), "error");
      } finally { signInSwitch.disabled = false; }
    });

    // Remove Avatar Trigger
    const btnRemoveAvatar = container.querySelector("#btn-remove-avatar");
    if (btnRemoveAvatar) {
      btnRemoveAvatar.addEventListener("click", async () => {
        const confirmed = await shell.confirmDialog(
          shell.t("Your initial is shown in its place. You can choose a picture again any time."),
          { title: shell.t("Remove your picture?"), labels: { primary: shell.t("Remove"), secondary: shell.t("Cancel") } }
        );
        if (!confirmed) return;
        try {
          await shell.rpc("SystemRpc.setMyAvatar", { remove: true });
          shell.showStatus?.(shell.t("Profile picture removed."), "success");
          await this.redraw(shell, container);
        } catch (err) {
          shell.showStatus?.(accountFailureText(shell, err, "The picture was not removed"), "error");
        }
      });
    }

    // Shortcut Buttons
    const btnGotoOnlineAccounts = container.querySelector("#btn-goto-online-accounts");
    if (btnGotoOnlineAccounts) {
      btnGotoOnlineAccounts.addEventListener("click", () => shell.openPanel("online-accounts"));
    }

    const btnGotoCloudDrives = container.querySelector("#btn-goto-cloud-drives");
    if (btnGotoCloudDrives) {
      btnGotoCloudDrives.addEventListener("click", () => shell.openPanel("cloud-drives"));
    }
  }

  /** Gives the sign-in screen a small copy, drawn anew here, so nothing else in the file goes with it. */
  async showOnSignInScreen(file) {
    const png = await signInPhoto(`/api/fs/read?path=${encodeURIComponent(file)}&t=${Date.now()}`);
    await this.shell.rpc("SystemRpc.setMySignInPhoto", { png });
  }

  async openAvatarModal() {
    const existing = document.querySelector("#my-account-avatar-modal");
    if (existing) existing.remove();

    const modalEl = document.createElement("div");
    modalEl.id = "my-account-avatar-modal";
    modalEl.style.cssText = `
      position: fixed; inset: 0; z-index: 99999;
      background: color-mix(in srgb, var(--os-scrim-color) 65%, transparent); backdrop-filter: blur(8px);
      display: grid; place-items: center; padding: 20px;
    `;

    modalEl.innerHTML = `
      <div class="glass" style="max-width: 520px; width: 100%; border-radius: var(--os-radius-md); padding: 24px 28px; background: var(--os-surface-2, #1e293b); border: 1px solid var(--os-border-color, rgba(255,255,255,0.12)); box-shadow: 0 16px 40px color-mix(in srgb, var(--os-shadow-color) 40%, transparent); display: flex; flex-direction: column; gap: 18px; animation: modalPop var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <h3 style="margin: 0; font-size: calc(var(--os-text-base) * 1.214); font-weight: 700; color: var(--os-text-primary, #fff);">
            <i class="bi bi-camera-fill text-primary"></i> ${this.t("Choose Profile Picture")}
          </h3>
          <button aria-label="Close" data-i18n-aria-label="Close" class="win-btn btn-close-modal" style="background: transparent; border: none; font-size: var(--os-text-lg); color: var(--os-text-secondary, #94a3b8); cursor: pointer; border-radius: 50%; width: 32px; height: 32px; display: grid; place-items: center;">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>

        <p style="margin: 0; font-size: var(--os-text-sm); color: var(--os-text-secondary, #94a3b8);">
          ${this.t("Select a file from your system or choose one of the built-in avatar styles.")}
        </p>

        <!-- Custom Image Picker Button -->
        <div style="padding: 16px; border-radius: var(--os-radius-sm); background: var(--os-surface-1, rgba(0,0,0,0.2)); border: 1px dashed var(--os-border-color, rgba(255,255,255,0.15)); display: flex; align-items: center; justify-content: space-between; gap: 16px;">
          <div>
            <div style="font-size: calc(var(--os-text-base) * 0.964); font-weight: 600; color: var(--os-text-primary, #fff);">${this.t("Custom Photo File")}</div>
            <div style="font-size: var(--os-text-xs); color: var(--os-text-secondary, #94a3b8);">${this.t("PNG, JPG, SVG, or WebP image")}</div>
          </div>
          <button class="settings-btn settings-btn-primary" id="btn-browse-photo-file" data-human-only style="height: 34px; font-size: var(--os-text-sm);">
            <i class="bi bi-folder2-open"></i> ${this.t("Browse Files")}
          </button>
        </div>

        <label class="settings-row">
          <span>${escapeHtml(this.t("Show my photo on the sign-in screen"))}<br><small>${escapeHtml(this.t("Everybody at this computer sees it there."))}</small></span>
          <span class="settings-switch"><input type="checkbox" id="new-sign-in-photo" data-human-only checked><span></span></span>
        </label>

        <div style="display: flex; justify-content: flex-end; margin-top: 6px;">
          <button class="settings-btn btn-close-modal" style="height: 34px; font-size: var(--os-text-sm);">
            ${this.t("Close")}
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modalEl);

    const closeModal = () => modalEl.remove();
    modalEl.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", closeModal));
    modalEl.addEventListener("click", (e) => { if (e.target === modalEl) closeModal(); });

    // Browse photo file with OsResourcePicker
    const btnBrowse = modalEl.querySelector("#btn-browse-photo-file");
    if (btnBrowse) {
      btnBrowse.addEventListener("click", async () => {
        const onSignInScreen = modalEl.querySelector("#new-sign-in-photo").checked;
        closeModal();
        try {
          const { openResourcePicker } = await import("@appmage/app-sdk/resource-picker");
          const selected = await openResourcePicker(this.shell, {
            title: this.t("Select Profile Picture"),
            kind: "file",
            fileFilter: [".png", ".jpg", ".jpeg", ".svg", ".webp"],
            startPath: "/home"
          });

          if (selected && selected.path) {
            const { avatarPath } = await this.shell.rpc("SystemRpc.setMyAvatar", { imagePath: selected.path });
            const shown = !onSignInScreen || await this.showOnSignInScreen(avatarPath).then(() => true, (error) => {
              this.log.warn("The sign-in photo was not saved", { error: error?.message });
              return false;
            });
            if (shown) this.shell.showStatus?.(this.t("Profile picture updated!"), "success");
            else this.shell.showStatus?.(this.t("Your photo was changed, but the sign-in screen shows your initial."), "warning");
            if (this.container) await this.redraw(this.shell, this.container);
          }
        } catch (err) {
          this.shell.showStatus?.(accountFailureText(this.shell, err, "The picture was not changed"), "error");
        }
      });
    }
  }

  async save(shell) {
    return true;
  }
}
