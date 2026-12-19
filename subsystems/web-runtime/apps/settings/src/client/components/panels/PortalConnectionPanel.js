/**
 * OSPortal connection settings panel.
 *
 * Configures the single portal URL every OSPortal-dependent feature derives
 * from: enrollment, the mesh, the App Center's curated catalogs, and
 * subsystem downloads. Kept separate from the AppMage Account panel so it's clear this is
 * infrastructure config, not part of the enrollment action itself — and so
 * it can be locked independently while a device is enrolled.
 */
import { accountStateText, leaveAccount } from './helpers/machineAccountAdmin.js';

export default class PortalConnectionPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("PortalConnectionPanel") : (window.Logger ? new window.Logger("PortalConnectionPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = 'portal-connection';
  static label = 'Portal Connection';
  static icon = 'bi bi-diagram-3-fill';
  static position = 196;
  static adminOnly = true;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    const status = await this.fetchStatus(shell);
    this._render(shell, container, status);
  }

  async fetchStatus(shell) {
    let status;
    try {
      status = await shell.rpc('SupernetRpc.getStatus');
    } catch (err) {
      this.log.warn('Status fetch failed:', err);
      status = { enrolled: false, portalUrl: '', isDefaultUrl: true };
    }
    // Joined to which account, and signed in or out (one wording with Online Accounts).
    try {
      const state = await shell.rpc('AppMageAccountRpc.accountState');
      if (state?.ok !== false) status.accountState = state;
    } catch (err) {
      this.log.warn('Account state fetch failed:', err?.message || err);
    }
    return status;
  }

  _render(shell, container, status) {
    container.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'settings-device-panel portal-connection-panel';
    const locked = !!status.enrolled;

    root.innerHTML = `
      <div class="settings-group glass">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <i class="bi bi-diagram-3-fill" style="font-size: calc(var(--os-text-base) * 1.429); color: var(--os-accent, var(--bs-primary));"></i>
            <h3 class="group-title" data-i18n="Portal Connection">${this.t("Portal Connection")}</h3>
          </div>
          <span class="pa-badge ${status.isDefaultUrl ? 'pa-badge-disabled' : 'pa-badge-connected'}">
            <span></span>${status.isDefaultUrl ? this.t("Default") : this.t("Custom")}
          </span>
        </div>

        <p class="settings-help" data-i18n="The AppMage Account server address this machine uses for enrollment, the mesh, App Center catalogs, and subsystem downloads. Self-hosted deployments can override it here; official builds already know the correct default.">
          ${this.t("The AppMage Account server address this machine uses for enrollment, the mesh, App Center catalogs, and subsystem downloads. Self-hosted deployments can override it here; official builds already know the correct default.")}
        </p>

        <div style="display: flex; flex-direction: column; gap: 6px; margin-top: 10px;">
          <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color));" for="pc-portal-url" data-i18n="Portal URL">${this.t("Portal URL")}</label>
          <input id="pc-portal-url" class="settings-input theme-input" type="url"
            placeholder="https://os.appmage.online"
            value="${this._escape(status.portalUrl || '')}"
            ${locked ? 'disabled' : ''} style="width: 100%;">
        </div>

        ${status.accountState ? `<p data-testid="pc-account-state" class="settings-help" style="margin: 8px 0 0;">${this._escape(accountStateText(shell, status.accountState))}</p>` : ''}
        ${locked ? `<div data-testid="pc-locked" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 8px 0 0;">
          <span style="color: var(--bs-warning, #ffc107); font-size: var(--os-text-sm); display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0;">
            <i class="bi bi-lock-fill" aria-hidden="true"></i>
            <span>${this.t("Leave the account first to change the portal.")}</span>
          </span>
          <button id="pc-leave-btn" data-human-only class="settings-btn settings-btn-danger" style="height: 34px; font-size: var(--os-text-sm);">
            <i class="bi bi-box-arrow-right" aria-hidden="true"></i> ${this.t("Leave the account")}
          </button>
        </div>` : ''}
        ${status.portalLeavePending ? `<p data-testid="pc-leave-pending" class="settings-help" style="margin: 8px 0 0;">${this.t("This computer left its account while the portal was unreachable. It tells the portal by itself when it can.")}</p>` : ''}
        <div id="pc-notice" role="status" style="font-size: var(--os-text-sm); margin-top: 6px;" class="hidden"></div>

        <div id="pc-error" style="color: var(--bs-danger); font-size: var(--os-text-xs); font-weight: 600; margin-top: 4px;" class="hidden"></div>

        <div style="display: flex; gap: 10px; justify-content: flex-start; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--os-border-color, var(--bs-border-color));">
          <button id="pc-save-btn" data-human-only class="settings-btn settings-btn-primary" ${locked ? 'disabled' : ''} data-i18n="Save" style="height: 34px; font-size: var(--os-text-sm);">
            <i class="bi bi-check2"></i> ${this.t("Save")}
          </button>
          <button id="pc-reset-btn" data-human-only class="settings-btn" ${locked || status.isDefaultUrl ? 'disabled' : ''} data-i18n="Reset to default" style="height: 34px; font-size: var(--os-text-sm);">
            <i class="bi bi-arrow-counterclockwise"></i> ${this.t("Reset to default")}
          </button>
        </div>
      </div>`;

    const errDiv = root.querySelector('#pc-error');

    if (locked) {
      // Leaving is right here: the portal can change once the computer is in no account.
      root.querySelector('#pc-leave-btn')?.addEventListener('click', event => this.leave(shell, root, event.currentTarget));
      container.appendChild(root);
      return;
    }

    const urlInput = root.querySelector('#pc-portal-url');

    root.querySelector('#pc-save-btn')?.addEventListener('click', async event => {
      const url = urlInput.value.trim();
      errDiv.classList.add('hidden');
      errDiv.textContent = '';
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        errDiv.textContent = this.t("Please enter a valid portal URL.");
        errDiv.classList.remove('hidden');
        return;
      }
      await shell.runPanelOperation({
        button: event.currentTarget,
        loadingText: this.t('Saving...'),
        successText: this.t('Portal URL saved.'),
        errorPrefix: this.t('Save failed')
      }, async () => {
        await shell.rpc('SupernetRpc.setPortalUrl', { url });
        await this.render(shell, root.parentElement);
      }).catch(err => {
        errDiv.textContent = err.message || this.t('Save failed.');
        errDiv.classList.remove('hidden');
      });
    });

    root.querySelector('#pc-reset-btn')?.addEventListener('click', async event => {
      await shell.runPanelOperation({
        button: event.currentTarget,
        loadingText: this.t('Resetting...'),
        successText: this.t('Portal URL reset to default.'),
        errorPrefix: this.t('Reset failed')
      }, async () => {
        await shell.rpc('SupernetRpc.setPortalUrl', { url: null });
        await this.render(shell, root.parentElement);
      }).catch(err => {
        errDiv.textContent = err.message || this.t('Reset failed.');
        errDiv.classList.remove('hidden');
      });
    });

    container.appendChild(root);
  }

  /** Leave the account (signed in or not; the panel is unlocked, so the approval goes along). */
  async leave(shell, root, button) {
    const errDiv = root.querySelector('#pc-error');
    const notice = root.querySelector('#pc-notice');
    errDiv?.classList.add('hidden');
    if (button) button.disabled = true;
    let out;
    try {
      out = await leaveAccount(shell, this.log);
    } finally {
      if (button) button.disabled = false;
    }
    if (out.cancelled) return out;
    if (!out.ok) {
      if (errDiv) { errDiv.textContent = out.error; errDiv.classList.remove('hidden'); }
      return out;
    }
    const container = root.parentElement;
    if (container) await this.render(shell, container);
    const fresh = container?.querySelector?.('#pc-notice') || notice;
    if (fresh) { fresh.textContent = out.text; fresh.classList.remove('hidden'); }
    return out;
  }

  _escape(value) {
    return String(value ?? '').replace(/[&<>\"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
  }

  async save() {
    return { success: true };
  }
}
