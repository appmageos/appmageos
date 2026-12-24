import { escapeHtml as esc } from "@appmage/app-sdk";
import { accountHealthBadge, accountsNetworkNote, connectionTestWords } from "./helpers/accountHealth.js";

// Account labels, user names and display names come from the person or the remote provider: text, never markup
// (settings-app.md, "Rendering names from devices, networks, accounts and apps").

export default class OnlineAccountsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("OnlineAccountsPanel") : (window.Logger ? new window.Logger("OnlineAccountsPanel") : console));
  }

  async save() { return null; }
  static id = "online-accounts";
  static label = "Online Accounts";
  static icon = "bi bi-person-badge-fill";
  static position = 105;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.accounts = [];
    this.catalog = { categories: [], providers: [] };
    this.shell = null;
    this.selectedAccount = null;
  }

  /** A failed account action: the error's own text goes to the log, the person reads a translated
   *  sentence that says what went wrong and what to do (first-run spec §4: no raw errors). */
  async accountProblem(error, sentence, title) {
    this.log.warn("online-accounts.action-failed", { code: error?.code, error: error?.message || String(error || "") });
    await this.shell.alertDialog(sentence, { title, severity: "error", icon: "error", labels: { primary: this.t("Close") } });
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container, options = {}) {
    this.shell = shell;
    this.container = container;
    // The one connectivity signal. The badges and the note follow it, and the page is
    // redrawn once when it changes (the accounts reconnect by themselves; no button to press).
    this.connectivityState = await shell.connectivity?.().catch?.(() => null) ?? null;
    if (!this._unsubscribeConnectivity && typeof shell.onConnectivity === "function") {
      this._unsubscribeConnectivity = shell.onConnectivity((connectivity) => this._connectivityChanged(connectivity));
    }
    try {
      [this.accounts, this.catalog] = await Promise.all([
        shell.rpc("AccountRpc.listAccounts").catch(() => []),
        shell.rpc("AccountRpc.getProviderCatalog").catch(() => ({ categories: [], providers: [] }))
      ]);
    } catch (err) {
      this.log.warn("Failed to fetch data:", err);
      this.accounts = [];
    }

    container.innerHTML = `
      <style>
        .oa-card {
          background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-md);
          padding: 16px 20px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
          gap: 16px;
        }
        .oa-card:hover {
          border-color: var(--os-accent, var(--bs-primary));
          box-shadow: 0 4px 16px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
        }
        .oa-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          padding: 3px 8px;
          border-radius: var(--os-radius-sm);
          font-size: var(--os-text-xs, 12px);
          font-weight: 600;
          background: var(--os-surface-3, rgba(255, 255, 255, 0.08));
          color: var(--os-text-secondary, var(--bs-secondary-color));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
        }
        .oa-chip.active {
          background: color-mix(in srgb, var(--os-accent) 15%, transparent);
          color: var(--os-accent, var(--bs-primary));
          border-color: color-mix(in srgb, var(--os-accent) 30%, transparent);
        }
        .oa-badge-status {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 4px 10px;
          border-radius: var(--os-radius-lg);
          font-size: var(--os-text-xs, 12px);
          font-weight: 600;
        }
        .oa-badge-connected {
          background: rgba(25, 135, 84, 0.15);
          color: #20c997;
          border: 1px solid rgba(25, 135, 84, 0.3);
        }
        .oa-badge-paused {
          background: color-mix(in srgb, var(--os-warning) 15%, transparent);
          color: var(--os-warning);
          border: 1px solid color-mix(in srgb, var(--os-warning) 35%, transparent);
        }
        .oa-badge-action {
          background: color-mix(in srgb, var(--os-danger) 15%, transparent);
          color: #ff6b6b;
          border: 1px solid color-mix(in srgb, var(--os-danger) 35%, transparent);
        }
        .oa-badge-offline {
          background: rgba(108, 117, 125, 0.15);
          color: #adb5bd;
          border: 1px solid rgba(108, 117, 125, 0.3);
        }
        .oa-provider-item {
          background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-sm);
          padding: 14px;
          cursor: pointer;
          transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .oa-provider-item:hover {
          background: var(--os-surface-3, rgba(255, 255, 255, 0.08));
          border-color: var(--os-accent, var(--bs-primary));
          transform: translateY(-2px);
        }
        .oa-advanced-details {
          background: var(--os-surface-2, rgba(255, 255, 255, 0.03));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-md);
          margin-top: 14px;
          margin-bottom: 16px;
          overflow: hidden;
          transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
        }
        .oa-advanced-details[open] {
          border-color: color-mix(in srgb, var(--os-accent) 40%, transparent);
          background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
        }
        .oa-advanced-summary {
          padding: 12px 16px;
          font-size: var(--os-text-sm, 13px);
          font-weight: 600;
          cursor: pointer;
          user-select: none;
          display: flex;
          align-items: center;
          justify-content: space-between;
          color: var(--os-text-primary, var(--bs-body-color));
        }
        .oa-advanced-summary:hover {
          color: var(--os-accent, var(--bs-primary));
        }
        .oa-advanced-content {
          padding: 16px;
          border-top: 1px solid var(--os-border-color, var(--bs-border-color));
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .oa-group-card {
          background: var(--os-surface-3, rgba(255, 255, 255, 0.04));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-card-radius);
          padding: 14px;
        }
        .oa-group-title {
          font-size: var(--os-text-xs, 12px);
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.5px;
          color: var(--os-accent, var(--bs-primary));
          margin: 0 0 12px 0;
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .oa-grid-2 {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 12px;
        }
        @media (max-width: 600px) {
          .oa-grid-2 {
            grid-template-columns: 1fr;
          }
        }
        .oa-preset-picker {
          background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-md);
          padding: 14px;
          margin-bottom: 16px;
        }
        .oa-preset-pills {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          margin-top: 8px;
        }
        .oa-preset-pill {
          padding: 6px 12px;
          border-radius: var(--os-radius-sm);
          font-size: var(--os-text-xs, 12px);
          font-weight: 600;
          cursor: pointer;
          background: var(--os-surface-3, rgba(255, 255, 255, 0.06));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          color: var(--os-text-secondary, var(--bs-secondary-color));
          transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .oa-preset-pill:hover, .oa-preset-pill.active {
          background: color-mix(in srgb, var(--os-accent) 15%, transparent);
          color: var(--os-accent, var(--bs-primary));
          border-color: color-mix(in srgb, var(--os-accent) 40%, transparent);
        }
        .oa-guide-banner {
          background: color-mix(in srgb, var(--os-accent) 8%, transparent);
          border: 1px solid color-mix(in srgb, var(--os-accent) 25%, transparent);
          border-radius: var(--os-radius-sm);
          padding: 10px 14px;
          font-size: var(--os-text-xs, 12px);
          color: var(--os-text-secondary, var(--bs-secondary-color));
          line-height: 1.5;
          margin-top: 10px;
          display: flex;
          align-items: flex-start;
          gap: 10px;
        }
      </style>

      <section class="settings-device-panel" data-testid="online-accounts-panel">
        <header class="settings-device-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div>
            <h2 data-i18n="Online Accounts" style="margin:0; font-size:var(--os-text-xl, 20px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${this.t("Online Accounts")}
            </h2>
            <p data-i18n="Connect your Google, Microsoft, Nextcloud, WhatsApp, Signal, Telegram, and Email accounts to unify Mail, Calendar, Contacts, and Chat in AppMageOS." style="margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              ${this.t("Connect your Google, Microsoft, Nextcloud, WhatsApp, Signal, Telegram, and Email accounts to unify Mail, Calendar, Contacts, and Chat in AppMageOS.")}
            </p>
          </div>
          <button class="settings-btn settings-btn-primary" id="btn-add-online-account" style="display:flex; align-items:center; gap:8px; font-weight:600; font-size:var(--os-text-sm, 13px); height:36px; padding:0 16px;">
            <i class="bi bi-plus-lg"></i> <span data-i18n="Add Account">${this.t("Add Account")}</span>
          </button>
        </header>

        ${this._networkNoteHtml()}

        <!-- Connected Accounts List -->
        <div class="settings-device-list" style="display:flex; flex-direction:column; gap:12px;">
          ${this.accounts.length === 0 ? `
            <div class="settings-group glass" style="padding:40px 20px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); border-radius:var(--os-radius-md);">
              <i class="bi bi-person-badge" style="font-size:calc(var(--os-text-base) * 3.429); opacity:0.6; display:block; margin-bottom:14px; color:var(--os-accent, var(--bs-primary));"></i>
              <p style="margin:0 0 16px; font-size:var(--os-text-base, 14px); font-weight:600;" data-i18n="No accounts connected yet.">
                ${this.t("No accounts connected yet.")}
              </p>
              <p style="margin:0 auto 20px; max-width:480px; font-size:var(--os-text-sm, 13px); opacity:0.8;" data-i18n="Add your email, cloud, or messaging accounts to view all your inboxes, schedules, and conversations in one unified desktop experience.">
                ${this.t("Add your email, cloud, or messaging accounts to view all your inboxes, schedules, and conversations in one unified desktop experience.")}
              </p>
              <button class="settings-btn settings-btn-primary" id="btn-add-first-account" style="padding:8px 20px; font-weight:600; font-size:var(--os-text-sm, 13px);">
                <i class="bi bi-plus-circle me-1"></i> <span data-i18n="Connect Your First Account">${this.t("Connect Your First Account")}</span>
              </button>
            </div>
          ` : this.accounts.map(acc => this._renderAccountCard(acc)).join("")}
        </div>

        <!-- Security & Storage Notice -->
        <div style="margin-top:28px; padding:14px 18px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); display:flex; align-items:center; gap:12px;">
          <i class="bi bi-shield-lock-fill text-success" style="font-size:calc(var(--os-text-base) * 1.429);"></i>
          <div style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); line-height:1.5;">
            <strong style="color:var(--os-text-primary, var(--bs-body-color));" data-i18n="Privacy & Keyring Protection:">${this.t("Privacy & Keyring Protection:")}</strong>
            <span data-i18n="All authentication tokens, refresh tokens, and passwords are encrypted in your local OS Keyring. No credentials sit unencrypted on disk.">${this.t("All authentication tokens, refresh tokens, and passwords are encrypted in your local OS Keyring. No credentials sit unencrypted on disk.")}</span>
          </div>
        </div>
      </section>

      <!-- Add Account Modal Placeholder -->
      <div id="oa-modal-container"></div>
    `;

    this._bindEvents(container);
    this._bindNetworkNote();
    const targetCategory = options?.category || (typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search).get("category") : null);
    const targetProvider = options?.provider || options?.section || (typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search).get("provider") : null);

    if (targetProvider) {
      const existingAcc = this.accounts.find(a => a.provider === targetProvider);
      if (existingAcc) {
        setTimeout(() => this._openAccountConfigModal(existingAcc), 50);
      } else {
        const providerObj = (this.catalog.providers || []).find(p => p.id === targetProvider);
        if (providerObj) {
          setTimeout(() => {
            this._openAddAccountModal();
            const modalBody = this.container?.querySelector("#oa-modal-body") || document.querySelector("#oa-modal-body");
            if (modalBody) this._openProviderSetupModal(providerObj, modalBody);
          }, 80);
        } else {
          setTimeout(() => this._openAddAccountModal(targetCategory), 50);
        }
      }
    } else if (targetCategory) {
      setTimeout(() => this._openAddAccountModal(targetCategory), 50);
    }
  }

  /** The note above the list while offline or behind a network sign-in page (spec §4), else "". */
  _networkNoteHtml() {
    const words = accountsNetworkNote(this.connectivityState);
    if (!words) return "";
    const signIn = this.connectivityState?.state === "blocked";
    return `<div class="settings-group glass oa-network-note" role="status" data-testid="online-accounts-network" style="display:flex; align-items:center; gap:12px; padding:12px 16px; margin-bottom:12px; border-radius:var(--os-radius-md);">
      <i class="bi ${signIn ? "bi-wifi-off" : "bi-cloud-slash"}" style="color:var(--os-text-secondary, var(--bs-secondary-color));"></i>
      <span style="flex:1; font-size:var(--os-text-sm, 13px);">${esc(this.t(words))}</span>
      ${signIn ? `<button class="settings-btn" data-oa-network-sign-in>${esc(this.t("Sign in to this network"))}</button>` : ""}
    </div>`;
  }

  /** A change of the signal: redraw once (not while a dialog is open; then at its close). */
  _connectivityChanged(connectivity) {
    const before = this.connectivityState?.state;
    this.connectivityState = connectivity;
    if (!this.container || before === connectivity?.state) return;
    // A dialog is open: change the badges and the note in place instead of redrawing under it.
    if (this.container.querySelector?.("#oa-modal-container")?.childElementCount) { this._patchNetworkState(); return; }
    this.render(this.shell, this.container).catch((err) => this.log.warn("Online Accounts redraw failed:", err?.message || err));
  }

  _patchNetworkState() {
    for (const acc of this.accounts || []) {
      const card = [...this.container.querySelectorAll(".oa-card[data-account-id]")].find((el) => el.dataset.accountId === acc.id);
      const badgeEl = card?.querySelector(".oa-badge-status");
      if (!badgeEl) continue;
      const badge = accountHealthBadge(acc, this.connectivityState);
      badgeEl.className = `oa-badge-status ${OnlineAccountsPanel.BADGE_CLASS[badge.kind]}`;
      badgeEl.innerHTML = `<i class="bi ${badge.icon}"></i> ${esc(this.t(badge.label))}`;
    }
    const note = this.container.querySelector(".oa-network-note");
    const html = this._networkNoteHtml();
    if (note) note.outerHTML = html;
    else if (html) this.container.querySelector(".settings-device-list")?.insertAdjacentHTML("beforebegin", html);
    this._bindNetworkNote();
  }

  _bindNetworkNote() {
    this.container?.querySelector("[data-oa-network-sign-in]")?.addEventListener("click", () => {
      this.shell.rpc("PlatformRpc.openNetworkSignIn", {}).catch((err) => this.log.warn("Network sign-in failed:", err?.message || err));
    });
  }

  static BADGE_CLASS = Object.freeze({ paused: "oa-badge-paused", connected: "oa-badge-connected", offline: "oa-badge-offline", action: "oa-badge-action", unknown: "oa-badge-paused" });

  destroy() {
    this._unsubscribeConnectivity?.();
    this._unsubscribeConnectivity = null;
    this.container = null;
  }

  _renderAccountCard(acc) {
    // "Action Required" only when the provider rejected the account; offline and a
    // network sign-in page say so instead (helpers/accountHealth.js).
    const badge = accountHealthBadge(acc, this.connectivityState);
    const statusClass = OnlineAccountsPanel.BADGE_CLASS[badge.kind];
    const statusIcon = badge.icon;
    const statusText = this.t(badge.label);
    const isPaused = badge.kind === "paused";

    const services = acc.services || {};
    const serviceChips = [
      { key: "mail", icon: "bi-envelope-fill", label: "Mail" },
      { key: "calendar", icon: "bi-calendar-event-fill", label: "Calendar" },
      { key: "contacts", icon: "bi-people-fill", label: "Contacts" },
      { key: "chat", icon: "bi-chat-dots-fill", label: "Chat" },
      { key: "voip", icon: "bi-telephone-fill", label: "VoIP" },
      { key: "files", icon: "bi-folder-fill", label: "Files" }
    ];

    return `
      <div class="oa-card" data-account-id="${esc(acc.id)}">
        <div style="display:flex; align-items:center; gap:16px; min-width:0;">
          <div style="width:44px; height:44px; border-radius:var(--os-radius-sm); background:var(--os-surface-3, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:center; font-size:calc(var(--os-text-base) * 1.571); color:var(--os-accent, var(--bs-primary)); flex-shrink:0;">
            <i class="${esc(acc.providerIcon || 'bi-person-badge')}"></i>
          </div>
          <div style="min-width:0;">
            <div style="display:flex; align-items:center; gap:10px;">
              <h4 style="margin:0; font-size:var(--os-text-base, 14px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color)); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                ${esc(acc.label || acc.displayName || acc.username)}
              </h4>
              <span class="oa-badge-status ${esc(statusClass)}">
                <i class="bi ${statusIcon}"></i> ${statusText}
              </span>
            </div>
            <p style="margin:3px 0 8px; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
              ${acc.username ? `${esc(acc.username)} &bull; ` : ''}${esc(acc.providerName)}
            </p>
            <div style="display:flex; flex-wrap:wrap; gap:6px;">
              ${serviceChips.map(sc => {
                const isEnabled = services[sc.key]?.enabled;
                if (services[sc.key] === undefined) return '';
                return `
                  <span class="oa-chip ${isEnabled && !isPaused ? 'active' : ''}">
                    <i class="bi ${sc.icon}"></i> ${this.t(sc.label)}
                  </span>
                `;
              }).join("")}
            </div>
          </div>
        </div>

        <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
          <button class="settings-btn btn-toggle-pause" data-id="${esc(acc.id)}" data-paused="${isPaused}" title="${isPaused ? this.t('Resume Sync') : this.t('Pause Sync')}" style="padding:6px 12px; font-size:var(--os-text-xs, 12px);">
            <i class="bi ${isPaused ? 'bi-play-fill text-success' : 'bi-pause-fill text-warning'}"></i> <span>${isPaused ? this.t("Resume") : this.t("Pause")}</span>
          </button>
          <button class="settings-btn btn-sync-account" data-id="${esc(acc.id)}" title="${this.t('Sync Now')}" style="padding:6px 12px; font-size:var(--os-text-xs, 12px);" ${isPaused ? 'disabled' : ''}>
            <i class="bi bi-arrow-repeat"></i> <span data-i18n="Sync">${this.t("Sync")}</span>
          </button>
          <button class="settings-btn btn-configure-account" data-id="${esc(acc.id)}" style="padding:6px 12px; font-size:var(--os-text-xs, 12px);">
            <i class="bi bi-gear-fill"></i> <span data-i18n="Configure">${this.t("Configure")}</span>
          </button>
          <button class="settings-btn btn-card-delete-account" data-id="${esc(acc.id)}" style="padding:6px 12px; font-size:var(--os-text-xs, 12px); color:#ff6b6b; border-color:color-mix(in srgb, var(--os-danger) 35%, transparent); background:color-mix(in srgb, var(--os-danger) 8%, transparent);" title="${this.t('Remove Account')}">
            <i class="bi bi-trash-fill"></i> <span>${this.t("Remove")}</span>
          </button>
        </div>
      </div>
    `;
  }

  _bindEvents(container) {
    container.querySelectorAll("#btn-add-online-account, #btn-add-first-account").forEach(btn => {
      btn.addEventListener("click", () => this._openAddAccountModal());
    });

    container.querySelectorAll(".btn-toggle-pause").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        const id = e.currentTarget.dataset.id;
        const isPaused = e.currentTarget.dataset.paused === "true";
        btn.disabled = true;
        try {
          if (isPaused) {
            await this.shell.rpc("AccountRpc.resumeAccount", { accountId: id });
          } else {
            await this.shell.rpc("AccountRpc.pauseAccount", { accountId: id });
          }
        } catch (err) {
          this.log.error("Failed to toggle pause:", err);
        } finally {
          this.render(this.shell, container);
        }
      });
    });

    container.querySelectorAll(".btn-card-delete-account").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        const id = e.currentTarget.dataset.id;
        if (await this.shell.destructiveDialog(this.t("Its sign-in is deleted from this computer, and apps stop using it. You can add it again later."),{title:this.t("Remove this account?"),labels:{primary:this.t("Remove"),secondary:this.t("Cancel")}})) {
          btn.disabled = true;
          try {
            await this.shell.rpc("AccountRpc.removeAccount", { accountId: id });
          } catch (err) {
            await this.accountProblem(err, this.t("This account couldn't be removed. Try again."), this.t("Account not removed"));
          } finally {
            this.render(this.shell, container);
          }
        }
      });
    });

    container.querySelectorAll(".btn-sync-account").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        const id = e.currentTarget.dataset.id;
        btn.disabled = true;
        const icon = btn.querySelector("i");
        if (icon) icon.classList.add("spin");
        try {
          await this.shell.rpc("AccountRpc.syncNow", { accountId: id });
        } catch (err) {
          this.log.error("Sync failed:", err);
        } finally {
          setTimeout(() => this.render(this.shell, container), 600);
        }
      });
    });

    container.querySelectorAll(".btn-configure-account").forEach(btn => {
      btn.addEventListener("click", (e) => {
        const id = e.currentTarget.dataset.id;
        const acc = this.accounts.find(a => a.id === id);
        if (acc) this._openAccountConfigModal(acc);
      });
    });
  }

  _openAddAccountModal(targetCategory = null) {
    const modalContainer = this.container?.querySelector("#oa-modal-container") || document.querySelector("#oa-modal-container");
    if (!modalContainer) return;

    const categories = this.catalog.categories || [];
    const providers = this.catalog.providers || [];

    modalContainer.innerHTML = `
      <div class="glass-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(6px);">
        <div class="glass-modal" style="background:var(--os-surface-1, #1e1e24); border:1px solid var(--os-border-color, var(--bs-border-color)); border-radius:var(--os-radius-md); width:90%; max-width:700px; max-height:85vh; display:flex; flex-direction:column; box-shadow:0 12px 40px color-mix(in srgb, var(--os-shadow-color) 40%, transparent); overflow:hidden;">
          <div style="padding:18px 24px; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); display:flex; justify-content:space-between; align-items:center;">
            <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:700;" data-i18n="Add Online Account">
              ${this.t("Add Online Account")}
            </h3>
            <button class="btn-close-modal" style="background:none; border:none; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:calc(var(--os-text-base) * 1.429); cursor:pointer;">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>

          <div id="oa-modal-body" style="padding:20px 24px; overflow-y:auto; flex:1;">
            <p style="margin:0 0 16px; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Select a provider to connect your email, calendar, contacts, messaging, or VoIP telephony:">
              ${this.t("Select a provider to connect your email, calendar, contacts, messaging, or VoIP telephony:")}
            </p>

            ${categories.map(cat => {
              const catProviders = providers.filter(p => p.category === cat.id);
              if (catProviders.length === 0) return '';
              return `
                <div style="margin-bottom:20px;">
                  <h5 style="margin:0 0 10px; font-size:var(--os-text-xs, 12px); text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, var(--bs-secondary-color));">
                    <i class="${cat.icon} me-1"></i> ${this.t(cat.label)}
                  </h5>
                  <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); gap:10px;">
                    ${catProviders.flatMap(p => {
                      if (p.authSpec?.presets && p.authSpec.presets.length > 0) {
                        return p.authSpec.presets.map(preset => `
                          <div class="oa-provider-item" data-provider-id="${p.id}" data-preset-id="${preset.id}">
                            <i class="${preset.icon || p.icon}" style="font-size:calc(var(--os-text-base) * 1.571); color:var(--os-accent, var(--bs-primary)); flex-shrink:0;"></i>
                            <div style="min-width:0;">
                              <span style="font-size:var(--os-text-sm, 13px); font-weight:600; color:var(--os-text-primary, var(--bs-body-color)); display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                                ${preset.name}
                              </span>
                              <span style="font-size:var(--os-text-2xs); color:var(--os-text-secondary); display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                                ${preset.id === 'custom' ? this.t('Generic PBX') : this.t('VoIP / SIP')}
                              </span>
                            </div>
                          </div>
                        `);
                      }
                      return `
                        <div class="oa-provider-item" data-provider-id="${p.id}">
                          <i class="${p.icon}" style="font-size:calc(var(--os-text-base) * 1.571); color:var(--os-accent, var(--bs-primary)); flex-shrink:0;"></i>
                          <span style="font-size:var(--os-text-sm, 13px); font-weight:600; color:var(--os-text-primary, var(--bs-body-color));">
                            ${p.name}
                          </span>
                        </div>
                      `;
                    }).join("")}
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      </div>
    `;

    modalContainer.querySelector(".btn-close-modal").addEventListener("click", () => {
      modalContainer.innerHTML = "";
    });

    modalContainer.querySelectorAll(".oa-provider-item").forEach(item => {
      item.addEventListener("click", () => {
        const pId = item.dataset.providerId;
        const presetId = item.dataset.presetId || null;
        const provider = providers.find(p => p.id === pId);
        if (provider) this._renderProviderSetupForm(provider, presetId);
      });
    });
  }

  /**
   * sync-p1: an OAuth account (Google, Microsoft) from the person's other computer arrives without
   * a token: "Tap to finish signing in" opens that provider's sign-in, once per computer.
   */
  finishSyncedSignIn(pending) {
    const provider = (this.catalog?.providers || []).find((p) => p.id === pending?.providerId);
    if (!provider) return false;
    this._openAddAccountModal();
    this._renderProviderSetupForm(provider);
    return true;
  }

  _renderProviderSetupForm(provider, initialPresetId = null) {
    const modalBody = this.container?.querySelector("#oa-modal-body") || document.querySelector("#oa-modal-body");
    if (!modalBody) return;

    const authSpec = provider.authSpec || { type: "credentials", fields: [] };
    if (authSpec.type === "cli_session" || authSpec.type === "cli_status" || provider.authMode === "cli_session") {
      this._renderCliOnboardingSetup(provider, authSpec, modalBody);
      return;
    }

    const presets = authSpec.presets || [];
    let activePreset = presets.find(p => p.id === initialPresetId) || presets[0] || null;

    const renderFieldInput = (f, presetValues = {}, presetPlaceholders = {}) => {
      const val = presetValues[f.name] ?? f.default ?? "";
      const placeholder = presetPlaceholders[f.name] ?? f.placeholder ?? "";
      const isFullWidth = f.type === "textarea" || f.fullWidth;
      
      let inputHtml = "";
      if (f.type === "select") {
        inputHtml = `
          <select class="settings-input" id="field-${f.name}" style="width:100%; height:36px; padding:0 10px;">
            ${(f.options || []).map(opt => `<option value="${opt}" ${String(opt).toLowerCase() === String(val).toLowerCase() ? 'selected' : ''}>${opt}</option>`).join("")}
          </select>
        `;
      } else if (f.type === "checkbox") {
        inputHtml = `
          <label style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:var(--os-text-xs, 12px); font-weight:600; height:36px;">
            <input id="field-${f.name}" type="checkbox" ${Boolean(val) ? "checked" : ""} style="width:18px; height:18px; cursor:pointer;">
            <span>${this.t(f.label)}</span>
          </label>
        `;
      } else if (f.type === "textarea") {
        inputHtml = `
          <textarea class="settings-input" id="field-${f.name}" placeholder="${placeholder}" rows="3" style="width:100%; padding:8px 10px; resize:vertical;">${val}</textarea>
        `;
      } else {
        inputHtml = `
          <input class="settings-input" id="field-${f.name}" type="${f.type || 'text'}" placeholder="${placeholder}" value="${val}" style="width:100%; height:36px; padding:0 10px;" ${f.required ? 'required' : ''}>
        `;
      }

      if (f.type === "checkbox") {
        return `<div style="${isFullWidth ? 'grid-column:1/-1;' : ''}">${inputHtml}${f.help ? `<small style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-secondary); margin-top:2px;">${this.t(f.help)}</small>` : ''}</div>`;
      }

      return `
        <div style="${isFullWidth ? 'grid-column:1/-1;' : ''}">
          <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px; color:var(--os-text-primary, var(--bs-body-color));">
            ${this.t(f.label)} ${f.required ? '<span class="text-danger">*</span>' : ''}
          </label>
          ${inputHtml}
          ${f.help ? `<small style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-secondary); margin-top:3px;">${this.t(f.help)}</small>` : ''}
        </div>
      `;
    };

    let authFieldsHtml = "";
    if (authSpec.type === "oauth2") {
      authFieldsHtml = `
        <div style="padding:24px 20px; text-align:center; background:var(--os-surface-2, rgba(255,255,255,0.03)); border-radius:var(--os-radius-sm); margin-bottom:16px;">
          <i class="${provider.icon}" style="font-size:calc(var(--os-text-base) * 3); color:var(--os-accent, var(--bs-primary)); display:block; margin-bottom:12px;"></i>
          <h4 style="margin:0 0 6px; font-size:var(--os-text-base, 14px); font-weight:700;">${provider.name}</h4>
          <p style="margin:0 0 16px; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Click below to open the official sign-in page in a secure browser window.">
            ${this.t("Click below to open the official sign-in page in a secure browser window.")}
          </p>
          <button type="button" class="settings-btn settings-btn-primary" id="btn-trigger-oauth" style="padding:10px 28px; font-weight:600; font-size:var(--os-text-sm, 13px);">
            <i class="bi bi-box-arrow-up-right me-2"></i> <span>${this.t("Sign in with")} ${provider.name.split(" ")[0]}</span>
          </button>
        </div>
      `;
    } else if (authSpec.type === "qr_pairing") {
      authFieldsHtml = `
        <div style="padding:20px; text-align:center; background:var(--os-surface-2, rgba(255,255,255,0.03)); border-radius:var(--os-radius-sm); margin-bottom:16px;">
          <div id="oa-qr-container" style="width:180px; min-height:180px; margin:0 auto 14px; background:var(--os-on-color); border-radius:var(--os-radius-md); display:flex; flex-direction:column; align-items:center; justify-content:center; color:var(--os-scrim-color); box-shadow:0 4px 16px color-mix(in srgb, var(--os-shadow-color) 25%, transparent); padding:12px;">
            <i class="bi bi-qr-code" style="font-size:calc(var(--os-text-base) * 7.857); color:#111;"></i>
            <div id="oa-qr-status" style="font-size:var(--os-text-2xs); font-weight:700; color:#555; margin-top:4px;">
              ${this.t("Ready to pair")}
            </div>
          </div>
          <p style="margin:0 0 6px; font-size:var(--os-text-sm, 13px); font-weight:600;">
            ${authSpec.instructions || this.t("Scan QR Code with your mobile app")}
          </p>
          <p style="margin:0 0 12px; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="End-to-End Encryption session keys will be stored securely in your OS Keyring.">
            ${this.t("End-to-End Encryption session keys will be stored securely in your OS Keyring.")}
          </p>
          <div id="oa-pairing-badge" class="oa-badge-status oa-badge-connected" style="display:inline-flex;">
            <i class="bi bi-shield-check me-1"></i> ${this.t("Sandboxed Out-of-Process Isolation")}
          </div>
        </div>
      `;
    } else {
      const presetValues = activePreset?.defaults || {};
      const presetPlaceholders = activePreset?.placeholders || {};

      let presetPickerHtml = "";
      if (presets.length > 0) {
        presetPickerHtml = `
          <div class="oa-preset-picker">
            <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:700; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:8px; color:var(--os-accent, var(--bs-primary));">
              <i class="bi bi-magic me-1"></i> ${this.t("Provider Preset")}
            </label>
            <div class="oa-preset-pills">
              ${presets.map(p => `
                <button type="button" class="oa-preset-pill ${p.id === activePreset?.id ? 'active' : ''}" data-preset-id="${p.id}">
                  <i class="${p.icon || 'bi bi-hdd-network'}"></i> ${p.name}
                </button>
              `).join("")}
            </div>
            <div class="oa-guide-banner" id="oa-preset-guide" style="${activePreset?.guide ? '' : 'display:none;'}">
              <i class="bi bi-info-circle-fill text-primary" style="font-size:var(--os-text-md); flex-shrink:0; margin-top:2px;"></i>
              <div id="oa-preset-guide-text">${activePreset?.guide || ''}</div>
            </div>
          </div>
        `;
      }

      const primaryFields = (authSpec.fields || []).filter(f => !f.advanced);
      const advancedFlatFields = (authSpec.fields || []).filter(f => f.advanced);
      const advancedGroups = authSpec.advancedGroups || (advancedFlatFields.length > 0 ? [{ id: "advanced_general", title: "Advanced Settings", icon: "bi bi-gear-fill", fields: advancedFlatFields }] : []);

      authFieldsHtml = `
        ${presetPickerHtml}
        
        <div style="margin-bottom:14px;">
          <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px;" data-i18n="Account Label (Optional)">
            ${this.t("Account Label (Optional)")}
          </label>
          <input class="settings-input" id="account-label" type="text" placeholder="${activePreset ? activePreset.name : 'e.g. Work, Personal'}" value="${activePreset && activePreset.id !== 'custom' ? activePreset.name : ''}" style="width:100%; height:36px; padding:0 10px;">
        </div>

        <div class="oa-grid-2" style="margin-bottom:16px;">
          ${primaryFields.map(f => renderFieldInput(f, presetValues, presetPlaceholders)).join("")}
        </div>

        ${advancedGroups.length > 0 ? `
          <details class="oa-advanced-details">
            <summary class="oa-advanced-summary">
              <span><i class="bi bi-sliders2 me-2 text-primary"></i> ${this.t("Advanced Settings & Protocols")}</span>
              <span class="oa-chip">${this.t("Optional")}</span>
            </summary>
            <div class="oa-advanced-content">
              ${advancedGroups.map(group => `
                <div class="oa-group-card">
                  <h6 class="oa-group-title">
                    <i class="${group.icon || 'bi bi-gear-fill'}"></i> ${this.t(group.title)}
                  </h6>
                  <div class="oa-grid-2">
                    ${group.fields.map(f => renderFieldInput(f, presetValues, presetPlaceholders)).join("")}
                  </div>
                </div>
              `).join("")}
            </div>
          </details>
        ` : ''}
      `;
    }

    modalBody.innerHTML = `
      <div style="display:flex; align-items:center; gap:12px; margin-bottom:18px; padding-bottom:12px; border-bottom:1px solid var(--os-border-color, var(--bs-border-color));">
        <button id="btn-back-to-catalog" class="settings-btn" style="padding:4px 8px; font-size:var(--os-text-xs);">
          <i class="bi bi-arrow-left"></i>
        </button>
        <div style="display:flex; align-items:center; gap:10px;">
          <i class="${activePreset?.icon || provider.icon}" id="oa-header-icon" style="font-size:calc(var(--os-text-base) * 1.714); color:var(--os-accent, var(--bs-primary));"></i>
          <h4 id="oa-header-title" style="margin:0; font-size:var(--os-text-base, 14px); font-weight:700;">${activePreset && activePreset.id !== 'custom' ? `${activePreset.name} (${provider.name})` : provider.name}</h4>
        </div>
      </div>

      <form id="oa-setup-form">
        ${authFieldsHtml}

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:20px;">
          <button type="button" class="settings-btn btn-cancel-setup" data-i18n="Cancel">${this.t("Cancel")}</button>
          ${authSpec.type !== "oauth2" ? `
            <button type="submit" class="settings-btn settings-btn-primary" id="btn-submit-account" style="padding:0 20px;">
              <i class="bi bi-check-lg me-1"></i> <span data-i18n="Connect Account">${this.t("Connect Account")}</span>
            </button>
          ` : ''}
        </div>
      </form>
    `;

    // Handle Preset Switching
    if (presets.length > 0) {
      modalBody.querySelectorAll(".oa-preset-pill").forEach(pill => {
        pill.addEventListener("click", () => {
          const presetId = pill.dataset.presetId;
          activePreset = presets.find(p => p.id === presetId);
          if (!activePreset) return;

          modalBody.querySelectorAll(".oa-preset-pill").forEach(p => p.classList.toggle("active", p.dataset.presetId === presetId));
          
          const headerIcon = modalBody.querySelector("#oa-header-icon");
          const headerTitle = modalBody.querySelector("#oa-header-title");
          if (headerIcon) headerIcon.className = activePreset.icon || provider.icon;
          if (headerTitle) headerTitle.textContent = activePreset.id !== 'custom' ? `${activePreset.name} (${provider.name})` : provider.name;

          const guideContainer = modalBody.querySelector("#oa-preset-guide");
          const guideText = modalBody.querySelector("#oa-preset-guide-text");
          if (guideContainer && guideText) {
            guideText.innerHTML = activePreset.guide || "";
            guideContainer.style.display = activePreset.guide ? "" : "none";
          }

          const defaults = activePreset.defaults || {};
          const placeholders = activePreset.placeholders || {};

          Object.entries(defaults).forEach(([k, v]) => {
            const input = modalBody.querySelector(`#field-${k}`);
            if (input) {
              if (input.type === "checkbox") {
                input.checked = Boolean(v);
              } else {
                input.value = v ?? "";
              }
            }
          });

          Object.entries(placeholders).forEach(([k, v]) => {
            const input = modalBody.querySelector(`#field-${k}`);
            if (input && input.placeholder !== undefined) {
              input.placeholder = v || "";
            }
          });

          const labelInput = modalBody.querySelector("#account-label");
          if (labelInput) {
            labelInput.placeholder = activePreset.name;
            if (activePreset.id !== 'custom') {
              labelInput.value = activePreset.name;
            }
          }
        });
      });
    }

    // Initialize WhatsApp bridge pairing on-demand
    if (provider.id === "whatsapp") {
      const qrStatus = modalBody.querySelector("#oa-qr-status");
      const qrContainer = modalBody.querySelector("#oa-qr-container");
      if (qrStatus) qrStatus.innerHTML = `<span class="spinner-border spinner-border-sm me-1"></span> ${this.t("Connecting to WhatsApp...")}`;
      
      const renderQr = (data) => {
        if (!qrContainer) return;
        const imgUrl = data.qrDataUrl || (data.qrCode?.startsWith("data:") ? data.qrCode : null);
        if (imgUrl) {
          qrContainer.innerHTML = `<img src="${esc(imgUrl)}" alt="WhatsApp QR Code" style="width:160px; height:160px; object-fit:contain; border-radius:var(--os-radius-sm);" />`;
          if (qrStatus) qrStatus.innerHTML = `<i class="bi bi-qr-code me-1 text-success"></i> ${this.t("Scan with WhatsApp")}`;
        }
      };

      this.shell.rpc("AccountRpc.startWhatsAppPairing").then(res => {
        if (res?.qrDataUrl || res?.qrCode) renderQr(res);
      }).catch(err => {
        if (qrStatus) {
          qrStatus.innerHTML = `<i class="bi bi-exclamation-triangle-fill text-warning me-1"></i> ${esc(err.message || this.t("Bridge Offline"))}`;
        }
      });

      // Listen on realtime socket events
      const socket = this.shell?.appClient?.socket || window.appClient?.socket || window.__AB_SESSION__?.appClient?.socket;
      if (socket) {
        socket.on("whatsapp-qr-update", renderQr);
        socket.on("whatsapp-connection-state", async (state) => {
          if (state.qrDataUrl || state.qrCode) renderQr(state);
          if (state.status === "connected") {
            const modalEl = document.querySelector("#oa-modal-container");
            if (modalEl) modalEl.innerHTML = "";
            this.shell.showStatus?.(this.t("WhatsApp connected successfully!"), "success");
            const panelContainer = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement || this.container;
            if (panelContainer) await this.render(this.shell, panelContainer);
          }
        });
        socket.on("online-accounts-changed", async () => {
          const panelContainer = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement || this.container;
          if (panelContainer) await this.render(this.shell, panelContainer);
        });
      }
    }

    modalBody.querySelector("#btn-back-to-catalog").addEventListener("click", () => {
      this._openAddAccountModal();
    });

    modalBody.querySelector(".btn-cancel-setup").addEventListener("click", () => {
      document.querySelector("#oa-modal-container").innerHTML = "";
    });

    // Handle OAuth Trigger
    const btnOAuth = modalBody.querySelector("#btn-trigger-oauth");
    if (btnOAuth) {
      btnOAuth.addEventListener("click", async () => {
        btnOAuth.disabled = true;
        btnOAuth.innerHTML = `<i class="bi bi-arrow-repeat spin me-2"></i> ${this.t("Opening Browser...")}`;
        try {
          const oauth = await this.shell.rpc("AccountRpc.startOAuthFlow", {
            providerId: provider.id,
            launchBrowser: true
          });
          await this._openBrowserUrl(oauth.authUrl);
          this._renderOAuthWaitingView(provider, oauth);
        } catch (err) {
          await this.accountProblem(err, this.t("The sign-in page couldn't be opened. Check the internet connection and try again."), this.t("Sign-in didn't start"));
          btnOAuth.disabled = false;
          btnOAuth.innerHTML = `<i class="bi bi-box-arrow-up-right me-2"></i> <span>${this.t("Sign in with")} ${provider.name.split(" ")[0]}</span>`;
        }
      });
    }

    const form = modalBody.querySelector("#oa-setup-form");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btnSubmit = form.querySelector("#btn-submit-account");
        if (btnSubmit) btnSubmit.disabled = true;

        const label = form.querySelector("#account-label")?.value.trim();
        const credentials = {};

        if (authSpec.type === "qr_pairing") {
          credentials.sessionToken = `qr_session_${Date.now()}`;
          credentials.paired = true;
        } else {
          const allFields = [
            ...(authSpec.fields || []),
            ...((authSpec.advancedGroups || []).flatMap(g => g.fields || []))
          ];
          const seen = new Set();
          allFields.forEach(f => {
            if (seen.has(f.name)) return;
            seen.add(f.name);
            const input = form.querySelector(`#field-${f.name}`);
            if (input) {
              if (f.type === "number") {
                credentials[f.name] = input.value !== "" ? Number(input.value) : (f.default ?? undefined);
              } else if (f.type === "checkbox") {
                credentials[f.name] = input.checked;
              } else {
                credentials[f.name] = input.value.trim();
              }
            }
          });

          if (activePreset) {
            credentials.providerPreset = activePreset.id;
          }
        }

        // Non-secret fields (endpoint, bucket, region, server, port…) also belong
        // in the account config so services like Cloud Drives can read them; the
        // server strips any secret-looking keys from config defensively.
        const isSecretField = (f) => f.type === "password" || /key|secret|token|password|credential|passphrase/i.test(f.name || "");
        const config = {};
        [...(authSpec.fields || []), ...((authSpec.advancedGroups || []).flatMap(g => g.fields || []))].forEach(f => {
          if (isSecretField(f)) return;
          const v = credentials[f.name];
          if (v !== undefined && v !== "" && f.name !== "providerPreset") config[f.name] = v;
        });

        try {
          await this.shell.rpc("AccountRpc.addAccount", {
            providerId: provider.id,
            label: label || (activePreset?.name) || provider.name,
            username: credentials.email || credentials.username || credentials.phoneNumber || "user",
            displayName: label || (activePreset?.name) || provider.name,
            credentials,
            ...(Object.keys(config).length ? { config } : {})
          });
          document.querySelector("#oa-modal-container").innerHTML = "";
          const container = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement || this.container;
          if (container) this.render(this.shell, container);
        } catch (err) {
          await this.accountProblem(err, this.t("The account couldn't be added. Check what you entered and the internet connection, then try again."), this.t("Account not added"));
          if (btnSubmit) btnSubmit.disabled = false;
        }
      });
    }
  }

  async _openBrowserUrl(url) {
    try {
      await this.shell.rpc("DesktopAppRegistryRpc.openUrl", { url });
    } catch {
      try {
        await this.shell.rpc("OsBrowserRpc.openTab", { url });
      } catch {
        try {
          await this.shell.rpc("DesktopAppRegistryRpc.launchApp", {
            id: "org.appmage.Browser",
            url,
            startupIntent: "new"
          });
        } catch {
          window.open(url, "_blank");
        }
      }
    }
  }

  onTasksUpdated(tasks) {
    const pending = this.cliInstall;
    if (!pending) return;
    if (!pending.content.isConnected) {
      this.cliInstall = null;
      return;
    }
    const task = tasks.find(item => item.id === pending.id);
    if (!task || !["completed", "failed", "cancelled"].includes(task.status)) return;
    this.cliInstall = null;
    pending.finish(task);
  }

  async _renderCliOnboardingSetup(provider, authSpec, modalBody) {
    modalBody.innerHTML = `
      <div style="display:flex; align-items:center; gap:12px; margin-bottom:18px; padding-bottom:12px; border-bottom:1px solid var(--os-border-color, var(--bs-border-color));">
        <button id="btn-back-to-catalog" class="settings-btn" style="padding:4px 8px; font-size:var(--os-text-xs);">
          <i class="bi bi-arrow-left"></i>
        </button>
        <div style="display:flex; align-items:center; gap:10px;">
          <i class="${provider.icon}" style="font-size:calc(var(--os-text-base) * 1.714); color:var(--os-accent, var(--bs-primary));"></i>
          <h4 style="margin:0; font-size:var(--os-text-base, 14px); font-weight:700;">${provider.name}</h4>
        </div>
      </div>
      ${authSpec.note ? `<p class="oa-cli-note" style="margin:0 0 14px; font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t(authSpec.note)}</p>` : ""}

      <div id="oa-cli-loading" style="padding:30px; text-align:center;">
        <div class="spinner-border text-primary" style="width:28px; height:28px;"></div>
        <p style="font-size:var(--os-text-xs); color:var(--os-text-secondary); margin-top:8px;">${this.t("Checking package installation status...")}</p>
      </div>
      <div id="oa-cli-content" style="display:none;"></div>
    `;

    modalBody.querySelector("#btn-back-to-catalog")?.addEventListener("click", () => {
      this._openAddAccountModal();
    });

    const cliStatus = await this.shell.rpc("AccountRpc.checkCliAppStatus", { providerId: provider.id }).catch(() => ({ installed: false }));
    const content = modalBody.querySelector("#oa-cli-content");
    const loading = modalBody.querySelector("#oa-cli-loading");
    if (loading) loading.style.display = "none";
    if (!content) return;
    content.style.display = "block";

    const renderMainForm = (isInstalled) => {
      content.innerHTML = `
        <div style="margin-bottom:16px;">
          ${isInstalled ? `
            <div style="display:flex; align-items:center; gap:10px; padding:12px 16px; background:color-mix(in srgb, var(--os-success) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-success) 25%, transparent); border-radius:var(--os-radius-sm); margin-bottom:16px;">
              <i class="bi bi-check-circle-fill text-success" style="font-size:calc(var(--os-text-base) * 1.429); flex-shrink:0;"></i>
              <div style="flex:1;">
                <div style="font-size:var(--os-text-sm); font-weight:600;">${this.t("CLI Package Installed")}</div>
                <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary);">${this.t("Ready for sandboxed login")}</div>
              </div>
            </div>
          ` : `
            <div style="padding:16px; background:color-mix(in srgb, var(--os-accent) 8%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 20%, transparent); border-radius:var(--os-radius-sm); margin-bottom:16px;">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
                <i class="bi bi-download text-primary" style="font-size:var(--os-text-lg);"></i>
                <span style="font-size:var(--os-text-sm); font-weight:600;">${this.t("Package Installation Required")}</span>
              </div>
              <p style="margin:0 0 12px; font-size:var(--os-text-xs); color:var(--os-text-secondary);">${provider.name} ${this.t("must be installed from App Center before you can sign in.")}</p>
              <button type="button" id="btn-install-cli-pkg" class="settings-btn settings-btn-primary" style="padding:6px 18px; font-size:var(--os-text-xs);">
                <i class="bi bi-download me-1"></i> ${this.t("Install from App Center")}
              </button>
            </div>
          `}

          <div style="margin-bottom:14px;">
            <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px;">
              ${this.t("Account Label (Optional)")}
            </label>
            <input class="settings-input" id="cli-account-label" type="text" placeholder="e.g. Work, Personal" data-i18n-placeholder="e.g. Work, Personal" value="${provider.name}" style="width:100%; height:36px; padding:0 10px;">
          </div>

          <div style="padding:12px 14px; background:var(--os-surface-2, rgba(255,255,255,0.03)); border-radius:var(--os-radius-sm); margin-bottom:16px; font-size:var(--os-text-xs); color:var(--os-text-secondary);">
            <i class="bi bi-shield-lock-fill text-primary me-1"></i>
            ${this.t("Sessions run in isolated user profile sandboxes. No credentials or tokens are stored in the OS Keyring.")}
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:20px;">
          <button type="button" class="settings-btn btn-cancel-setup">${this.t("Cancel")}</button>
          <button type="button" class="settings-btn settings-btn-primary" id="btn-start-cli-auth" data-human-only ${!isInstalled ? 'disabled' : ''} style="padding:0 20px;">
            <i class="bi bi-box-arrow-in-right me-1"></i> <span>${this.t("Sign In & Connect")}</span>
          </button>
        </div>
      `;

      content.querySelector(".btn-cancel-setup")?.addEventListener("click", () => {
        document.querySelector("#oa-modal-container").innerHTML = "";
      });

      content.querySelector("#btn-install-cli-pkg")?.addEventListener("click", async () => {
        const btn = content.querySelector("#btn-install-cli-pkg");
        if (btn) {
          btn.disabled = true;
          btn.innerHTML = `<i class="bi bi-arrow-repeat spin me-1"></i> ${this.t("Installing...")}`;
        }
        try {
          const { taskId } = await this.shell.rpc("AppCenterRpc.install", { provider: "cli", appId: cliStatus.catalogAppId });
          if (!content.isConnected) return;
          if (!taskId) throw new Error(this.t("Failed to install CLI package"));
          this.cliInstall = { id: taskId, content, finish: async task => {
            try {
              if (task.status === "failed") throw new Error(task.message || this.t("Failed to install CLI package"));
              const check = await this.shell.rpc("AccountRpc.checkCliAppStatus", { providerId: provider.id });
              if (content.isConnected) renderMainForm(check.installed);
            } catch (error) {
              if (!content.isConnected) return;
              renderMainForm(false);
              await this.accountProblem(error, this.t("The tool this account needs couldn't be installed. Check the internet connection and try again."), this.t("Not installed"));
            }
          } };
          // A fast local install can finish before the admission reply arrives.
          this.onTasksUpdated(this.shell.activeTasks || []);
        } catch (err) {
          await this.accountProblem(err, this.t("The tool this account needs couldn't be installed. Check the internet connection and try again."), this.t("Not installed"));
          renderMainForm(false);
        }
      });

      content.querySelector("#btn-start-cli-auth")?.addEventListener("click", async () => {
        const label = content.querySelector("#cli-account-label")?.value.trim() || provider.name;
        startAuthSession(label);
      });
    };

    const startAuthSession = async (label) => {
      content.innerHTML = `
        <div style="padding:32px 20px; text-align:center;">
          <div class="spinner-border text-primary" style="width:36px; height:36px; margin-bottom:14px;"></div>
          <h5 style="margin:0 0 8px; font-size:calc(var(--os-text-base) * 1.071); font-weight:700;">${this.t("Authenticating CLI Session...")}</h5>
          <p style="font-size:var(--os-text-xs); color:var(--os-text-secondary); max-width:440px; margin:0 auto 20px; line-height:1.5;">
            ${this.t("Please complete sign-in in your browser or terminal. AppMageOS is monitoring the session...")}
          </p>
          <div id="oa-cli-status-pill" class="oa-badge-status oa-badge-connected" style="display:inline-flex; margin-bottom:20px;">
            <i class="bi bi-clock-history me-1"></i> ${this.t("Waiting for confirmation")}
          </div>
          <div>
            <button type="button" class="settings-btn" id="btn-abort-cli-auth">${this.t("Cancel")}</button>
          </div>
        </div>
      `;

      let onboardingId = null;
      let pollInterval = null;

      const cleanup = async () => {
        if (pollInterval) clearInterval(pollInterval);
        if (onboardingId) {
          await this.shell.rpc("AccountRpc.cancelCliOnboarding", { onboardingId }).catch(() => {});
        }
        document.querySelector("#oa-modal-container").innerHTML = "";
      };

      content.querySelector("#btn-abort-cli-auth")?.addEventListener("click", cleanup);

      try {
        const startRes = await this.shell.rpc("AccountRpc.startCliOnboarding", { providerId: provider.id, label });
        onboardingId = startRes.onboardingId;

        pollInterval = setInterval(async () => {
          try {
            const check = await this.shell.rpc("AccountRpc.checkCliOnboarding", { onboardingId });
            if (check.status === "ready") {
              clearInterval(pollInterval);
              pollInterval = null;

              content.innerHTML = `
                <div style="padding:32px 20px; text-align:center;">
                  <i class="bi bi-check-circle-fill text-success" style="font-size:calc(var(--os-text-base) * 3); display:block; margin-bottom:12px;"></i>
                  <h5 style="margin:0 0 6px; font-size:calc(var(--os-text-base) * 1.071); font-weight:700;">${this.t("Authentication Verified!")}</h5>
                  <p style="font-size:var(--os-text-xs); color:var(--os-text-secondary); margin:0 0 16px;">${this.t("Adding account to Online Accounts...")}</p>
                </div>
              `;

              await this.shell.rpc("AccountRpc.completeCliOnboarding", { onboardingId, label });
              setTimeout(() => {
                document.querySelector("#oa-modal-container").innerHTML = "";
                const container = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement || this.container;
                if (container) this.render(this.shell, container);
              }, 600);
            }
          } catch (e) {
            // keep polling
          }
        }, 2000);
      } catch (err) {
        await this.accountProblem(err, this.t("The sign-in couldn't start. Try again."), this.t("Sign-in didn't start"));
        renderMainForm(true);
      }
    };

    renderMainForm(cliStatus.installed);
  }

  _renderOAuthWaitingView(provider, oauthSession) {
    const modalBody = document.querySelector("#oa-modal-body");
    if (!modalBody) return;

    modalBody.innerHTML = `
      <div style="text-align:center; padding:28px 16px;">
        <div style="width:64px; height:64px; margin:0 auto 16px; border-radius:50%; background:color-mix(in srgb, var(--os-accent) 12%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 25%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:calc(var(--os-text-base) * 2);">
          <i class="bi bi-arrow-repeat spin"></i>
        </div>

        <h4 style="margin:0 0 8px; font-size:var(--os-text-base, 15px); font-weight:700;">
          ${this.t("Signing into")} ${provider.name.split(" ")[0]}...
        </h4>
        <p style="margin:0 auto 20px; max-width:440px; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); line-height:1.5;" data-i18n="Complete the authorization in your browser window. AppMageOS will automatically detect the sign-in.">
          ${this.t("Complete the authorization in your browser window. AppMageOS will automatically detect the sign-in.")}
        </p>

        <div style="display:flex; justify-content:center; gap:10px; margin-bottom:20px;">
          <button class="settings-btn" id="btn-reopen-oauth-browser" style="font-size:var(--os-text-xs, 12px); padding:8px 16px;">
            <i class="bi bi-box-arrow-up-right me-1"></i> <span data-i18n="Reopen Browser">${this.t("Reopen Browser")}</span>
          </button>
        </div>

        <details style="text-align: start; background:var(--os-surface-2, rgba(255,255,255,0.04)); border:1px solid var(--os-border-color, var(--bs-border-color)); border-radius:var(--os-radius-sm); padding:12px 16px; margin-bottom:20px; font-size:var(--os-text-xs, 12px);">
          <summary style="cursor:pointer; font-weight:600; color:var(--os-text-secondary, var(--bs-secondary-color)); user-select:none;" data-i18n="Having trouble? Paste authorization code or URL manually">
            ${this.t("Having trouble? Paste authorization code or URL manually")}
          </summary>
          <div style="margin-top:12px;">
            <input class="settings-input" id="oauth-code-input" type="text" placeholder="${this.t("Paste authorization code or callback URL here")}" style="width:100%; height:36px; padding:0 10px; margin-bottom:10px;">
            <button class="settings-btn settings-btn-primary" id="btn-submit-oauth-code" data-human-only style="padding:0 16px; height:32px; font-weight:600;">
              <i class="bi bi-check-lg me-1"></i> <span data-i18n="Complete Sign-In">${this.t("Complete Sign-In")}</span>
            </button>
          </div>
        </details>

        <button type="button" class="settings-btn btn-cancel-setup" style="padding:6px 18px;" data-i18n="Cancel">
          ${this.t("Cancel")}
        </button>
      </div>
    `;

    modalBody.querySelector("#btn-reopen-oauth-browser")?.addEventListener("click", () => {
      this._openBrowserUrl(oauthSession.authUrl);
    });

    const cleanupAndRefresh = () => {
      document.querySelector("#oa-modal-container").innerHTML = "";
      const container = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement;
      if (container) this.render(this.shell, container);
    };

    modalBody.querySelector(".btn-cancel-setup")?.addEventListener("click", () => {
      socket?.off?.("account:oauth-completed", onOAuthDone);
      socket?.off?.("online-accounts-changed", onOAuthDone);
      socket?.off?.("account:oauth-failed", onOAuthFailed);
      window.removeEventListener("focus", onFocus);
      document.querySelector("#oa-modal-container").innerHTML = "";
    });

    // Auto-complete only after the backend confirms token exchange and persistence.
    const socket = this.shell?.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    let flowSettled = false;
    const onOAuthDone = (result = {}) => {
      if (result.state && result.state !== oauthSession.state) return;
      if (flowSettled) return;
      flowSettled = true;
      cleanupAndRefresh();
      socket?.off?.("account:oauth-completed", onOAuthDone);
      socket?.off?.("account:oauth-failed", onOAuthFailed);
      window.removeEventListener("focus", onFocus);
    };
    const onOAuthFailed = async (result = {}) => {
      if (result.state && result.state !== oauthSession.state) return;
      if (flowSettled) return;
      flowSettled = true;
      socket?.off?.("account:oauth-completed", onOAuthDone);
      socket?.off?.("account:oauth-failed", onOAuthFailed);
      window.removeEventListener("focus", onFocus);
      await this.accountProblem(result, this.t("The sign-in didn't finish. Try signing in again."), this.t("Sign-in didn't finish"));
      cleanupAndRefresh();
    };
    socket?.on?.("account:oauth-completed", onOAuthDone);
    socket?.on?.("account:oauth-failed", onOAuthFailed);

    const onFocus = async () => {
      try {
        const result = await this.shell.rpc("AccountRpc.checkOAuthFlow", { state: oauthSession.state });
        if (result.status === "completed") onOAuthDone();
        if (result.status === "failed") await onOAuthFailed(result);
      } catch {}
    };
    window.addEventListener("focus", onFocus);

    const submitBtn = modalBody.querySelector("#btn-submit-oauth-code");
    const codeInput = modalBody.querySelector("#oauth-code-input");

    const doComplete = async (rawCode) => {
      if (!rawCode || !rawCode.trim()) {
        await this.shell.alertDialog(this.t("Paste the code, or the whole address, that the sign-in page showed you."),{title:this.t("Code needed"),labels:{primary:this.t("Close")}});
        return;
      }
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<i class="bi bi-arrow-repeat spin me-1"></i> ${this.t("Verifying...")}`;

      let code = rawCode.trim();
      if (code.includes("code=")) {
        try {
          const u = new URL(code);
          code = u.searchParams.get("code") || code;
        } catch {
          const match = code.match(/[?&]code=([^&]+)/);
          if (match) code = decodeURIComponent(match[1]);
        }
      }

      try {
        await this.shell.rpc("AccountRpc.completeOAuthFlow", {
          providerId: provider.id,
          code,
          state: oauthSession.state,
          codeVerifier: oauthSession.codeVerifier
        });
        cleanupAndRefresh();
      } catch (err) {
        await this.accountProblem(err, this.t("The sign-in didn't finish. Try signing in again."), this.t("Sign-in didn't finish"));
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-check-lg me-1"></i> ${this.t("Complete Sign-In")}`;
      }
    };

    submitBtn?.addEventListener("click", () => doComplete(codeInput?.value));
    codeInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doComplete(codeInput?.value);
    });
  }

  _openAccountConfigModal(acc) {
    const modalContainer = this.container?.querySelector("#oa-modal-container") || document.querySelector("#oa-modal-container");
    if (!modalContainer) return;

    const services = acc.services || {};
    const isPaused = Boolean(acc.paused || acc.health === "paused");
    const isSip = acc.providerId === "sip-voip";

    modalContainer.innerHTML = `
      <div class="glass-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(6px);">
        <div class="glass-modal" style="background:var(--os-surface-1, #1e1e24); border:1px solid var(--os-border-color, var(--bs-border-color)); border-radius:var(--os-radius-md); width:90%; max-width:540px; display:flex; flex-direction:column; box-shadow:0 12px 40px color-mix(in srgb, var(--os-shadow-color) 40%, transparent); overflow:hidden;">
          <div style="padding:18px 24px; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); display:flex; justify-content:space-between; align-items:center;">
            <div style="display:flex; align-items:center; gap:10px;">
              <i class="${esc(acc.providerIcon)}" style="font-size:calc(var(--os-text-base) * 1.571); color:var(--os-accent, var(--bs-primary));"></i>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:700;">
                ${esc(acc.label || acc.displayName)}
              </h3>
            </div>
            <button class="btn-close-modal" style="background:none; border:none; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:calc(var(--os-text-base) * 1.429); cursor:pointer;">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>

          <div style="padding:20px 24px; display:flex; flex-direction:column; gap:16px;">
            <div>
              <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px;" data-i18n="Account Display Name">
                ${this.t("Account Display Name")}
              </label>
              <input class="settings-input" id="cfg-label" type="text" value="${esc(acc.label || '')}" style="width:100%; height:36px; padding:0 10px;">
            </div>

            ${isSip ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px;">${this.t("Outbound Caller ID Number")}</label>
                <input class="settings-input" id="cfg-sip-caller-id-number" type="tel" inputmode="tel" placeholder="+12125551234" data-i18n-placeholder="+12125551234" value="${esc(acc.config?.callerIdNumber || '')}" style="width:100%; height:36px; padding:0 10px;">
                <small style="color:var(--os-text-secondary);">${this.t("Use a provider-owned or verified number in E.164 format.")}</small>
              </div>
              <div>
                <label style="display:block; font-size:var(--os-text-xs, 12px); font-weight:600; margin-bottom:4px;">${this.t("Caller ID Display Name")}</label>
                <input class="settings-input" id="cfg-sip-caller-id-name" type="text" value="${esc(acc.config?.callerIdDisplayName || '')}" style="width:100%; height:36px; padding:0 10px;">
              </div>
            </div>` : ''}

            <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 14px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.04)); border:1px solid var(--os-border-color, var(--bs-border-color));">
              <div>
                <h6 style="margin:0 0 2px; font-size:var(--os-text-sm, 13px); font-weight:700;">
                  ${this.t("Account Sync Status")}
                </h6>
                <p style="margin:0; font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">
                  ${this.t("Pause synchronization for this account without removing credentials")}
                </p>
              </div>
              <label style="display:flex; align-items:center; gap:8px; margin:0; cursor:pointer; font-size:var(--os-text-sm, 13px); font-weight:600;">
                <input type="checkbox" id="cfg-account-pause" ${isPaused ? 'checked' : ''} style="width:18px; height:18px; cursor:pointer;">
                <span>${this.t("Pause Account")}</span>
              </label>
            </div>

            <div>
              <h5 style="margin:0 0 10px; font-size:var(--os-text-xs, 12px); text-transform:uppercase; color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Enabled Capabilities & Services">
                ${this.t("Enabled Capabilities & Services")}
              </h5>
              <div style="display:flex; flex-direction:column; gap:8px;">
                ${Object.entries(services).map(([key, val]) => `
                  <label style="display:flex; align-items:center; justify-content:space-between; padding:10px 14px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); cursor:pointer;">
                    <div style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm, 13px); font-weight:600; text-transform:capitalize;">
                      <i class="bi bi-check2-circle text-primary"></i> ${this.t(key)}
                    </div>
                    <input type="checkbox" id="svc-toggle-${key}" ${val.enabled ? 'checked' : ''} style="width:18px; height:18px; cursor:pointer;">
                  </label>
                `).join("")}
              </div>
            </div>

            <div style="display:flex; justify-content:space-between; align-items:center; margin-top:10px; padding-top:14px; border-top:1px solid var(--os-border-color, var(--bs-border-color));">
              <button type="button" id="btn-delete-account" style="background:var(--os-danger); color:var(--os-on-color) !important; font-weight:700; font-size:var(--os-text-sm, 13px); border:none; padding:8px 18px; border-radius:var(--os-radius-sm); display:inline-flex; align-items:center; gap:8px; cursor:pointer; box-shadow:0 2px 8px color-mix(in srgb, var(--os-danger) 35%, transparent);">
                <i class="bi bi-trash-fill" style="color:var(--os-on-color);"></i>
                <span style="color:var(--os-on-color) !important; font-weight:700;">${this.t("Remove Account")}</span>
              </button>
              <div style="display:flex; gap:10px;">
                <button type="button" class="settings-btn btn-test-conn" style="padding:0 14px;">
                  <i class="bi bi-activity me-1"></i> <span data-i18n="Test Connection">${this.t("Test Connection")}</span>
                </button>
                <button type="button" class="settings-btn settings-btn-primary btn-save-config" style="padding:0 20px;">
                  <i class="bi bi-check-lg me-1"></i> <span data-i18n="Save">${this.t("Save")}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    modalContainer.querySelector(".btn-close-modal").addEventListener("click", () => {
      modalContainer.innerHTML = "";
    });

    modalContainer.querySelector(".btn-test-conn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.innerHTML = `<i class="bi bi-arrow-repeat spin me-1"></i> ${this.t("Testing...")}`;
      try {
        const res = await this.shell.rpc(isSip ? "VoipRpc.testAccount" : "AccountRpc.testConnection", { accountId: acc.id });
        const answer = connectionTestWords(res);
        await this.shell.alertDialog(this.t(answer.words),{title:this.t("Connection test"),severity:answer.ok?"info":"error",icon:answer.ok?"info":"error"});
      } catch (err) {
        // Spec §4: no raw error in a dialog; the detail goes to the log.
        this.log.warn("Connection test failed:", err?.message || err);
        await this.shell.alertDialog(this.t(connectionTestWords(null, true).words),{title:this.t("Connection test"),severity:"error",icon:"error"});
      } finally {
        btn.disabled = false;
        btn.innerHTML = `<i class="bi bi-activity me-1"></i> ${this.t("Test Connection")}`;
      }
    });

    modalContainer.querySelector(".btn-save-config").addEventListener("click", async () => {
      const newLabel = modalContainer.querySelector("#cfg-label")?.value;
      const isPausedChecked = modalContainer.querySelector("#cfg-account-pause")?.checked;
      const updatedServices = {};
      Object.keys(services).forEach(key => {
        const chk = modalContainer.querySelector(`#svc-toggle-${key}`);
        if (chk) updatedServices[key] = { enabled: chk.checked };
      });

      try {
        const callerIdNumber = modalContainer.querySelector("#cfg-sip-caller-id-number")?.value.trim();
        if (callerIdNumber && !/^\+[1-9]\d{6,14}$/.test(callerIdNumber)) throw new Error(this.t("Outbound caller ID must use E.164 format, for example +12125551234"));
        await this.shell.rpc("AccountRpc.updateAccount", {
          accountId: acc.id,
          label: newLabel,
          paused: isPausedChecked,
          services: updatedServices,
          ...(isSip ? { config: { callerIdNumber, callerIdDisplayName: modalContainer.querySelector("#cfg-sip-caller-id-name")?.value.trim() || "" } } : {})
        });
        modalContainer.innerHTML = "";
        const container = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement;
        if (container) this.render(this.shell, container);
      } catch (err) {
        await this.accountProblem(err, this.t("Your changes couldn't be saved. Try again."), this.t("Changes not saved"));
      }
    });

    modalContainer.querySelector("#btn-delete-account").addEventListener("click", async () => {
      if (await this.shell.destructiveDialog(this.t("Its sign-in is deleted from this computer, and apps stop using it. You can add it again later."),{title:this.t("Remove this account?"),labels:{primary:this.t("Remove"),secondary:this.t("Cancel")}})) {
        await this.shell.rpc("AccountRpc.removeAccount", { accountId: acc.id });
        modalContainer.innerHTML = "";
        const container = document.querySelector('[data-testid="online-accounts-panel"]')?.parentElement;
        if (container) this.render(this.shell, container);
      }
    });
  }
}
