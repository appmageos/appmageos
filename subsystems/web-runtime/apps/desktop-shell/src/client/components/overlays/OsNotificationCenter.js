import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsCalendarPanel } from "./OsCalendarPanel.js";
import { transientTargetSchema, createTransientTargetGuard } from "../../DesktopTransientTarget.js";
import { command, state } from "@appmage/app-sdk/component";
import { OverlayKeyboardNav } from "./overlayKeyboardNav.js";
import { relativeTime } from "../../RelativeTime.js";

function notificationIdentity(item) {
  const value = item.id;
  const id = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
  const valid = Boolean(id && id.length <= 256 && !/[\u0000-\u001f]/u.test(id));
  const actionIds = (Array.isArray(item.actions) ? item.actions : []).slice(0, 16).map(action => action.id)
    .filter(value => typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/u.test(value));
  return { notificationId: valid ? id : null, dismissible: valid && item.category !== "incoming-call", identityCoverage: valid ? "observed" : "not-detected",
    actionIds, actionCoverage: new Set(actionIds).size === actionIds.length ? "observed" : "ambiguous", replySupported: Boolean(item.replyTarget) };
}

/** How many notifications OSNotificationService keeps. */
const NOTIFICATIONS_KEPT = 50;

export class OsNotificationCenter extends DesktopComponentBase {
  _notificationTarget = createTransientTargetGuard(this, () => this.root, "Notifications");

  notificationState = state({
    id: "desktop.notifications.state", description: "Notifications readiness, popup identity, DND and bounded record IDs only; no private content."
  }, function () {
    return { active: this._notificationTarget.ready(), target: this._notificationTarget.current(), dndEnabled: this.dndEnabled, notificationCount: this.notifications.length,
      notifications: this.notifications.slice(0, 50).map(notificationIdentity), truncated: this.notifications.length > 50 };
  });

  calendarState = state({
    id: "desktop.calendar.panel.state", description: "The panel calendar: today, the month shown, the selected day, the time zone and whether the month's events are known; no event contents."
  }, function () { return this.calendarPanel?.readAgentState?.() || { active: false, coverage: "not-detected" }; });

  clearSnapshot = command({
    id: "desktop.notifications.clear", risk: "destructive", description: "Clear the backend notification snapshot and verify removed identities are absent; retain later arrivals. Deletes all notifications present at dispatch.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "notificationIds"], properties: { target: transientTargetSchema, notificationIds: { type: "array", maxItems: 50, items: { type: "string", maxLength: 256 } } } },
    enabled() { return this._notificationTarget.ready(); },
    async verify({ target }, result, { signal } = {}) {
      this._notificationTarget.assert(target, signal);
      const list = await this.rpc("NotificationRpc.list");
      this._notificationTarget.assert(target, signal);
      return { passed: Array.isArray(list) && Array.isArray(result?.removedIds) && !list.some(item => result.removedIds.includes(String(item.id))) && !this.notifications.some(item => result.removedIds.includes(String(item.id))), scope: "notification-cleared-snapshot-absence" };
    }
  }, async function ({ target, notificationIds }, { signal }) {
    this._notificationTarget.assert(target, signal);
    const result = await this.clearNotifications(notificationIds);
    this._notificationTarget.assert(target, signal);
    return result;
  });

  dismissRecord = command({
    id: "desktop.notifications.dismiss", risk: "local-write", description: "Dismiss one exact non-call notification and verify backend absence; never clear unrelated records.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "notificationId"], properties: { target: transientTargetSchema, notificationId: { type: "string", maxLength: 256 } } },
    enabled() { return this._notificationTarget.ready(); },
    async verify({ target, notificationId }, _result, { signal } = {}) {
      this._notificationTarget.assert(target, signal);
      const list = await this.rpc("NotificationRpc.list");
      this._notificationTarget.assert(target, signal);
      return { passed: Array.isArray(list) && !list.some(item => String(item.id) === notificationId) && !this.notifications.some(item => String(item.id) === notificationId), scope: "notification-backend-absence" };
    }
  }, async function ({ target, notificationId }, { signal }) {
    this._notificationTarget.assert(target, signal);
    const result = await this.dismissNotification(notificationId);
    this._notificationTarget.assert(target, signal);
    return result;
  });

  setDoNotDisturb = command({
    id: "desktop.notifications.dnd.set", risk: "local-write", description: "Persist DND for an exact popup and verify backend state; no capture or notification deletion.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "enabled"], properties: { target: transientTargetSchema, enabled: { type: "boolean" } } },
    enabled() { return this._notificationTarget.ready(); },
    async verify({ target, enabled }, _result, { signal } = {}) {
      this._notificationTarget.assert(target, signal);
      const observed = await this.rpc("NotificationRpc.getDndState");
      this._notificationTarget.assert(target, signal);
      return { passed: observed?.enabled === enabled && this.dndEnabled === enabled, scope: "notification-backend-readback" };
    }
  }, async function ({ target, enabled }, { signal }) {
    this._notificationTarget.assert(target, signal);
    await this.setDndEnabled(enabled);
    this._notificationTarget.assert(target, signal);
    return { enabled };
  });

  constructor(config = {}) {
    super(config);
    this.notifications = [];
    this.dndEnabled = localStorage.getItem("appmage.dnd_enabled") === "true";
    this.calendarPanel = null;
  }

  onLanguageChanged(language, dir) {
    if (!this.root) return;
    const tx = this.tx || this.appClient?.tx || window.translationManager;
    if (tx) {
      tx.applyTranslations(this.root);
    }
    this.updateNotificationCards(this.root);
    if (this.calendarPanel && typeof this.calendarPanel.onLanguageChanged === "function") {
      this.calendarPanel.onLanguageChanged(language, dir);
    }
  }

  activate() {
    this.active = true;
    this.applyStyles();
    this.registerActiveListeners();
    this.updateNotificationCards(this.root);
    this.scheduleOverview(OsNotificationCenter.OVERVIEW_OPEN_DELAY_MS);
    if (this.calendarPanel && typeof this.calendarPanel.activate === "function") {
      this.calendarPanel.activate();
    }
    // Opened from a toast's Reply: straight into that notification's reply box.
    // Otherwise, opened from the keyboard (Super+N): start on the first control.
    const focusReply = this.config?.readTransientProps?.()?.focusReply;
    requestAnimationFrame(() => {
      if (!this.active) return;
      const input = focusReply ? [...(this.root?.querySelectorAll(".notif-reply") || [])].find((f) => f.dataset.notificationId === String(focusReply))?.querySelector("input") : null;
      if (input) { input.scrollIntoView?.({ block: "nearest" }); input.focus(); } else this.keyboardNav?.focusFirst();
    });
  }

  async initialize() {
    await super.initialize();
  }

  deactivate() {
    this.active = false;
    clearTimeout(this._overviewTimer);
    this.unregisterActiveListeners();
    if (this.calendarPanel && typeof this.calendarPanel.deactivate === "function") {
      this.calendarPanel.deactivate();
    }
  }

  registerActiveListeners() {
    this.requestClose = () => {
      window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
    };
  }

  unregisterActiveListeners() {
    this.requestClose = null;
  }

  async render() {
    this.applyStyles();

    try {
      this.notifications = (await this.rpc("NotificationRpc.list")) || [];
    } catch (err) {
      this.log.error("Failed to load notifications:", err);
      this.notifications = [];
    }

    try {
      // Settings > Notifications "Group by app": theme (default), on or off.
      const settings = await this.rpc("OSConfigurationRpc.getSettings", { name: "notifications" });
      this.groupByAppSetting = settings?.groupByApp || "theme";
      // Summaries can be turned off in Settings > Notifications.
      this.aiSummaries = settings?.aiSummaries !== false;
    } catch (err) {
      this.groupByAppSetting = "theme";
    }

    try {
      const { enabled } = await this.rpc("NotificationRpc.getDndState");
      this.dndEnabled = Boolean(enabled);
      localStorage.setItem("appmage.dnd_enabled", this.dndEnabled ? "true" : "false");
    } catch (err) {
      this.log.error("Failed to load canonical DND state; using cached local value:", err);
    }

    const root = this.el("section", "os-notifications glass");
    this.root = root;
    // Arrow keys move between notifications and their buttons; Enter/Space press them.
    this.keyboardNav?.detach();
    this.keyboardNav = new OverlayKeyboardNav(root).attach();
    root.addEventListener("click", (e) => {
      if (e.target === root) {
        if (this.requestClose) this.requestClose();
      }
    });

    const isDnd = this.dndEnabled;
    root.innerHTML = `
      <div class="os-notification-list">
        <div class="notif-header">
          <button id="dnd-toggle-btn" class="dnd-toggle-btn ${isDnd ? "active" : ""}" type="button" aria-pressed="${isDnd ? "true" : "false"}" title="${this.t("Do Not Disturb")}">
            <svg class="dnd-icon" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>
            <span data-i18n="Do Not Disturb">${this.t("Do Not Disturb")}</span>
          </button>
          <button id="clear-all-notif" class="clear-btn" type="button" style="${this.notifications.length === 0 ? "display:none;" : ""}" data-i18n="Clear All">${this.t("Clear All")}</button>
        </div>
        <div class="notif-operation-error" role="alert" hidden></div>
        <div class="notif-cards-container ${isDnd ? "dnd-muted" : ""}"></div>
      </div>
      <div id="calendar-panel-host" class="calendar-host"></div>
    `;

    // Initialize managed calendar component ONCE
    const calendarHost = root.querySelector("#calendar-panel-host");
    if (calendarHost) {
      try {
        if (!this.calendarPanel) {
          this.calendarPanel = new OsCalendarPanel({ appClient: this.appClient, onStateChanged: () => this.applicationContract?.notify("desktop.calendar.panel.state") });
          await this.initializeChild(this.calendarPanel);
        }
        const calEl = await this.calendarPanel.render();
        calendarHost.appendChild(calEl);
      } catch (err) {
        this.log.error("Failed to initialize OsCalendarPanel:", err);
      }
    }

    // Bind DND toggle
    const dndBtn = root.querySelector("#dnd-toggle-btn");
    if (dndBtn) {
      if (this.applicationContract) this.bindCommand(dndBtn, { commandId: "desktop.notifications.dnd.set", input: () => ({ target: this.config.readTransientTarget(), enabled: !this.dndEnabled }), onError: (error) => this.showNotificationOperationError(root, error) });
      else dndBtn.addEventListener("click", async () => {
        const nextState = !this.dndEnabled;
        try { await this.setDndEnabled(nextState); } catch (err) {
          this.showNotificationOperationError(root, err);
        }
      });
    }

    // Bind Clear All button
    const clearBtn = root.querySelector("#clear-all-notif");
    if (clearBtn) {
      if (this.applicationContract) this.bindCommand(clearBtn, { commandId: "desktop.notifications.clear", input: () => ({ target: this.config.readTransientTarget(), notificationIds: this.notifications.map(item => String(item.id)) }), onError: (error) => this.showNotificationOperationError(root, error) });
      else clearBtn.addEventListener("click", async () => {
        try { await this.clearNotifications(); } catch (error) { this.showNotificationOperationError(root, error); }
      });
    }

    // Socket listeners
    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._onNotificationReceived = (notif) => {
        // Chat notification for the conversation that's already open + focused:
        // record it silently (mark read) rather than surfacing it.
        if (notif?.category === "chat" && notif?.data?.conversationId) {
          try {
            const store = window.__AB_CHAT_STORE__;
            if (store?.state?.activeConversationId === notif.data.conversationId
                && (typeof document === "undefined" || document.hasFocus())) {
              this.rpc("NotificationRpc.dismiss", { id: notif.id }).catch(() => {});
              return;
            }
          } catch {}
        }
        if (notif.id != null) this.notifications = this.notifications.filter(n => String(n.id) !== String(notif.id));
        this.notifications.unshift(notif);
        // The service keeps NOTIFICATIONS_KEPT and says which one goes ("notification-dismissed"): not always the oldest.
        this.updateNotificationCards(root);
        this.scheduleOverview();
      };
      socket.on("notification-received", this._onNotificationReceived);

      this._onNotificationDismissed = ({ id } = {}) => {
        this.notifications = this.notifications.filter(item => String(item.id) !== String(id));
        this.updateNotificationCards(root);
        this.scheduleOverview();
      };
      socket.on("notification-dismissed", this._onNotificationDismissed);

      this._onDndStateChanged = ({ enabled } = {}) => {
        this.dndEnabled = Boolean(enabled);
        localStorage.setItem("appmage.dnd_enabled", this.dndEnabled ? "true" : "false");
        if (dndBtn) {
          dndBtn.classList.toggle("active", this.dndEnabled);
          dndBtn.setAttribute("aria-pressed", this.dndEnabled ? "true" : "false");
        }
        root.querySelector(".notif-cards-container")?.classList.toggle("dnd-muted", this.dndEnabled);
      };
      socket.on("dnd-state-changed", this._onDndStateChanged);
    }

    this.updateNotificationCards(root);
    return root;
  }

  updateNotificationCards(root = this.root) {
    if (!root) return;
    const cardsContainer = root.querySelector(".notif-cards-container");
    const clearBtn = root.querySelector("#clear-all-notif");
    if (!cardsContainer) return;
    this.releaseCommandBindings(cardsContainer);

    if (clearBtn) {
      clearBtn.style.display = this.notifications.length > 0 ? "" : "none";
    }

    if (this.notifications.length === 0) {
      cardsContainer.innerHTML = `
        <div class="notif-empty-state">
          <svg viewBox="0 0 24 24" width="32" height="32"><path fill="currentColor" d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>
          <p data-i18n="No new notifications">${this.t("No new notifications")}</p>
        </div>
      `;
      this.applicationContract?.notify("desktop.notifications.state");
      return;
    }

    const cardHtml = (raw) => {
      const n = { ...raw, actions: Array.isArray(raw.actions) ? raw.actions : [] };
      return `
      <article class="notif-card" data-id="${this.escapeHtml(n.id)}" tabindex="0">
        <div class="notif-card-header">
          <strong data-i18n-skip>${this.escapeHtml(n.title || "")}</strong>
          <span>${this.escapeHtml(relativeTime(n.time, globalThis.document?.documentElement?.lang || globalThis.navigator?.language, Date.now(), this.t("Just now")))}</span>
          ${n.category === "incoming-call" ? "" : `<button class="notif-dismiss" data-id="${this.escapeHtml(n.id)}" aria-label="${this.t("Dismiss")}"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg></button>`}
        </div>
        <p class="os-own-text" data-i18n-skip>${this.escapeHtml(n.text || "")}</p>
        ${n.actions.some(action => action.id !== "default") ? `<div class="notif-actions">${n.actions.filter(action => action.id !== "default").map(action => `<button data-human-only data-notification-action="${this.escapeHtml(action.id)}" data-notification-id="${this.escapeHtml(n.id)}">${this.escapeHtml(action.label || "")}</button>`).join("")}</div>` : ""}
        ${n.replyTarget ? `
          <form class="notif-reply" data-notification-id="${this.escapeHtml(n.id)}">
            <input type="text" class="notif-reply-input" placeholder="${this.t("Reply")}…" autocomplete="off" maxlength="4000" />
            <button type="submit" class="notif-reply-send" aria-label="${this.t("Send")}">
              <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M2 21l21-9L2 3v7l15 2-15 2z"/></svg>
            </button>
          </form>` : ""}
      </article>
    `; };
    // Grouped by app (the theme's ux.notifications.group, or the person's Settings > Notifications
    // "Group by app"): one heading per app with a count, the app with the newest
    // notification first, newest first inside; each group folds and clears on its own.
    const groups = new Map();
    for (const raw of this.notifications) {
      const name = String(raw?.appName || this.t("System"));
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(raw);
    }
    // An app with a busy stack (SUMMARY_MIN or more) offers a summary written by the
    // Assistant's configured model, only when asked; the summary shows under the app's heading.
    this._summaries ||= new Map();
    // A summary covers the stack it was made from; a new or dismissed notification retires it.
    for (const [name, entry] of this._summaries) if (!entry.busy && groups.get(name)?.length !== entry.count) this._summaries.delete(name);
    const summaryHtml = (name, items) => {
      if (items.length < OsNotificationCenter.SUMMARY_MIN || this.aiSummaries === false) return "";
      const app = this.escapeHtml(name);
      const done = this._summaries.get(name);
      if (done?.text) return `<div class="notif-summary" data-summary-app="${app}"><i class="bi bi-stars"></i><p data-i18n-skip>${this.escapeHtml(done.text)}</p></div>`;
      return `<button type="button" class="notif-summarize" data-summarize="${app}" ${done?.busy ? "disabled" : ""}><i class="bi bi-stars"></i>${done?.busy ? this.t("Summarizing…") : this.t("Summarize")}</button>`;
    };
    const overview = this.overviewHtml();
    if (this.groupsByApp()) {
      this._collapsedGroups ||= new Set();
      cardsContainer.innerHTML = overview + [...groups].map(([name, items]) => {
        const app = this.escapeHtml(name);
        const open = !this._collapsedGroups.has(name);
        const clearable = items.some((item) => item.category !== "incoming-call");
        return `
        <section class="notif-group ${open ? "" : "collapsed"}" data-app="${app}">
          <div class="notif-group-head">
            <button type="button" class="notif-group-title" data-group-toggle="${app}" aria-expanded="${open}">
              <i class="bi bi-chevron-${open ? "down" : "right"}"></i><span>${this.escapeHtml(this.t(name))}</span><span class="notif-group-count">${items.length}</span>
            </button>
            ${items.length >= OsNotificationCenter.SUMMARY_MIN && !this._summaries.get(name)?.text ? summaryHtml(name, items) : ""}
            ${clearable ? `<button type="button" class="notif-group-clear" data-group-clear="${app}" title="${this.t("Clear")} ${app}">${this.t("Clear")}</button>` : ""}
          </div>
          ${this._summaries.get(name)?.text ? summaryHtml(name, items) : ""}
          ${open ? items.map(cardHtml).join("") : ""}
        </section>`;
      }).join("");
      cardsContainer.querySelectorAll("[data-group-toggle]").forEach((btn) => btn.addEventListener("click", () => {
        const name = btn.dataset.groupToggle;
        if (this._collapsedGroups.has(name)) this._collapsedGroups.delete(name); else this._collapsedGroups.add(name);
        this.updateNotificationCards(root);
      }));
      cardsContainer.querySelectorAll("[data-group-clear]").forEach((btn) => btn.addEventListener("click", async () => {
        btn.disabled = true;
        try { await this.clearGroup(btn.dataset.groupClear); } catch (error) { btn.disabled = false; this.showNotificationOperationError(root, error); }
      }));
    } else {
      const busy = [...groups].filter(([, items]) => items.length >= OsNotificationCenter.SUMMARY_MIN);
      cardsContainer.innerHTML = overview + (busy.length ? `<div class="notif-summaries">${busy.map(([name, items]) => `<div class="notif-summary-row"><span><span>${this.escapeHtml(this.t(name))}</span> · ${items.length}</span>${summaryHtml(name, items)}</div>`).join("")}</div>` : "")
        + this.notifications.map(cardHtml).join("");
    }
    if (this.notifications.length >= NOTIFICATIONS_KEPT) cardsContainer.insertAdjacentHTML("beforeend", `<p class="notif-limit">${this.escapeHtml(this.t("Only the newest {count} notifications are kept.", { count: NOTIFICATIONS_KEPT }))}</p>`);
    cardsContainer.querySelectorAll("[data-summarize]").forEach((btn) => btn.addEventListener("click", () => {
      this.summarizeApp(btn.dataset.summarize, root).catch((error) => this.showNotificationOperationError(root, error));
    }));

    // Inline reply submit
    cardsContainer.querySelectorAll(".notif-reply").forEach(form => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const id = form.dataset.notificationId;
        const input = form.querySelector(".notif-reply-input");
        const text = (input?.value || "").trim();
        if (!text) return;
        input.disabled = true;
        try {
          await this.runNotificationOperation("NotificationRpc.submitReply", { id, text }, root);
        } catch (err) {
          input.disabled = false;
          this.showNotificationOperationError(root, err);
        }
      });
    });

    // Dismiss single notification
    cardsContainer.querySelectorAll(".notif-dismiss").forEach(btn => {
      if (this.applicationContract) this.bindCommand(btn, { commandId: "desktop.notifications.dismiss", input: () => ({ target: this.config.readTransientTarget(), notificationId: btn.dataset.id }), onError: (error) => this.showNotificationOperationError(root, error) });
      else btn.addEventListener("click", async (e) => {
        const id = e.currentTarget.dataset.id;
        try { await this.dismissNotification(id); } catch (error) { this.showNotificationOperationError(root, error); }
      });
    });

    // Clicking a card (not its buttons or reply box) opens it: the default action, else its app at
    // the right place (OSNotificationService.activate); the centre closes so the app is in view.
    cardsContainer.querySelectorAll(".notif-card").forEach(card => {
      const open = async () => {
        try {
          await this.runNotificationOperation("NotificationRpc.open", { id: card.dataset.id }, root);
          this.requestClose?.();
        } catch (error) { this.showNotificationOperationError(root, error); }
      };
      card.addEventListener("click", event => {
        if (event.target.closest("button, form, input, a")) return;
        void open();
      });
      // not-a-text-field: acts on the card itself only, never on a reply field in it
      card.addEventListener("keydown", event => {
        if (event.target !== card || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        void open();
      });
    });

    // Invoke action. The buttons are the person's own (data-human-only): one may answer the Assistant's approval.
    cardsContainer.querySelectorAll("[data-notification-action]").forEach(button => {
      button.addEventListener("click", async event => {
        event.stopPropagation();
        const { notificationId: id, notificationAction: actionId } = event.currentTarget.dataset;
        button.disabled = true;
        try { await this.runNotificationOperation("NotificationRpc.invokeAction", { id, actionId }, root); }
        catch (error) { button.disabled = false; this.showNotificationOperationError(root, error); }
      });
    });
    this.applicationContract?.notify("desktop.notifications.state");
  }

  escapeHtml(str) {
    return super.escapeHtml(str);
  }

  async runNotificationOperation(method, input, root = this.root) {
    const target = this.config?.readTransientTarget?.();
    const assertLive = () => {
      const current = this.config?.readTransientTarget?.();
      if (root !== this.root || (target && (current?.requestId !== target.requestId || current?.generation !== target.generation))) {
        throw Object.assign(new Error("Notification popup changed"), { code: "STALE_TARGET" });
      }
    };
    if (!["NotificationRpc.open", "NotificationRpc.invokeAction", "NotificationRpc.submitReply"].includes(method)) throw Object.assign(new Error("Invalid notification operation"), { code: "INVALID_COMMAND_INPUT" });
    assertLive();
    const result = await this.rpc(method, input);
    assertLive();
    if (result === false || result?.ok === false || result?.success === false) throw Object.assign(new Error("Notification operation was rejected"), { code: "ACTION_FAILED" });
    const notifications = await this.rpc("NotificationRpc.list");
    assertLive();
    if (!Array.isArray(notifications)) throw Object.assign(new Error("Notification readback unavailable"), { code: "STATE_UNAVAILABLE" });
    this.notifications = notifications;
    const error = root?.querySelector?.(".notif-operation-error");
    if (error) { error.hidden = true; error.textContent = ""; }
    this.updateNotificationCards(root);
    return result;
  }

  /** Says in the centre that something didn't work: the card or the switch stays as it was. */
  showNotificationOperationError(root, error) {
    if (root !== this.root) return;
    const alert = root?.querySelector?.(".notif-operation-error");
    if (alert) { alert.hidden = false; alert.textContent = this.t("That didn't work. Try again."); }
    this.log.warn("Notification operation failed", { code: error?.code || "ACTION_FAILED" });
  }

  async clearNotifications(expectedIds = this.notifications.map(item => String(item.id))) {
    if (!Array.isArray(expectedIds) || expectedIds.length > 50 || new Set(expectedIds).size !== expectedIds.length || expectedIds.some(id => typeof id !== "string" || !id || id.length > 256 || /[\u0000-\u001f]/u.test(id))) throw Object.assign(new Error("Notification snapshot must contain unique bounded identities"), { code: "INVALID_COMMAND_INPUT" });
    const response = await this.rpc("NotificationRpc.clearAll", { expectedIds });
    if (response?.success !== true || !Array.isArray(response.removedIds) || response.removedIds.some(id => typeof id !== "string")) throw Object.assign(new Error("Notification backend did not confirm clearing"), { code: "CONTROL_FAILED" });
    if (response.removedIds.length !== expectedIds.length || new Set(response.removedIds).size !== response.removedIds.length || response.removedIds.some(id => !expectedIds.includes(id))) throw Object.assign(new Error("Notification backend confirmed a different snapshot"), { code: "READBACK_FAILED" });
    const current = await this.rpc("NotificationRpc.list");
    if (!Array.isArray(current) || current.some(item => response.removedIds.includes(String(item.id)))) throw Object.assign(new Error("Notification clear readback failed"), { code: "READBACK_FAILED" });
    this.notifications = current;
    this.updateNotificationCards(this.root);
    this.applicationContract?.notify("desktop.notifications.state");
    return { removedIds: response.removedIds };
  }

  static SUMMARY_MIN = 4;
  static OVERVIEW_OPEN_DELAY_MS = 600;
  static OVERVIEW_CHANGE_DELAY_MS = 1500;

  /** The ids the overview line was made from (it is retired when they change). */
  overviewKey() {
    return this.notifications.map((n) => String(n?.id)).sort().join("|");
  }

  /**
   * While the centre is open on a busy stack (SUMMARY_MIN or more), ask once, after a
   * short pause, for the one-line overview (NotificationRpc.summarizeAll). Debounced: a burst of
   * new notifications makes one request. The server caches it, so reopening costs nothing.
   */
  scheduleOverview(delay = OsNotificationCenter.OVERVIEW_CHANGE_DELAY_MS) {
    clearTimeout(this._overviewTimer);
    if (!this.active || this.notifications.length < OsNotificationCenter.SUMMARY_MIN) return;
    if (this._overview?.key === this.overviewKey()) return;
    this._overviewTimer = setTimeout(() => { this.loadOverview().catch((error) => this.log.warn("Notification overview failed", { error: error?.message })); }, delay);
  }

  async loadOverview() {
    const key = this.overviewKey();
    if (!this.active || this.notifications.length < OsNotificationCenter.SUMMARY_MIN || this._overview?.key === key) return;
    this._overview = { key, busy: true };
    const result = await this.rpc("NotificationRpc.summarizeAll").catch(() => null);
    if (this.overviewKey() !== key) { this._overview = null; return this.scheduleOverview(); }
    // Summaries off or no model: no line at all. Too slow or failed: the counts per app.
    const show = result?.summary && (result.ai || result.reason === "timeout" || result.reason === "error");
    this._overview = { key, text: show ? String(result.summary) : "", ai: Boolean(result?.ai) };
    this.showOverview();
    this.applicationContract?.notify("desktop.notifications.state");
  }

  /**
   * Puts the overview line above the list. It pushes every card down, so while the pointer is on the
   * list it waits until the pointer has left: a click meant for one card never lands on another.
   */
  showOverview() {
    const cards = this.root?.querySelector(".notif-cards-container");
    if (this._overview?.text && cards?.matches?.(":hover")) {
      cards.addEventListener("pointerleave", () => this.showOverview(), { once: true });
      return;
    }
    if (this.active) this.updateNotificationCards(this.root);
  }

  overviewHtml() {
    const o = this._overview;
    if (!o?.text || o.key !== this.overviewKey()) return "";
    return `<div class="notif-summary notif-overview" data-notif-overview data-ai="${o.ai ? "true" : "false"}"><i class="bi ${o.ai ? "bi-stars" : "bi-list-ul"}"></i><p data-i18n-skip>${this.escapeHtml(o.text)}</p></div>`;
  }

  /** Asks for a summary of one app's stack (NotificationRpc.summarizeApp) and shows it. */
  async summarizeApp(appName, root = this.root) {
    this._summaries ||= new Map();
    const count = this.notifications.filter((n) => String(n?.appName || this.t("System")) === appName).length;
    this._summaries.set(appName, { busy: true, count });
    this.updateNotificationCards(root);
    try {
      const result = await this.rpc("NotificationRpc.summarizeApp", { appName });
      // Not made by a model (summaries off, no model, too slow): say why rather than repeat the count.
      const why = { off: this.t("Summaries are off in Settings > Notifications."), "no-model": this.t("No background model is set up for summaries."),
        timeout: this.t("The summary took too long. Try again later."), nothing: this.t("Nothing here can be summarized.") };
      this._summaries.set(appName, { text: result?.ai ? String(result.summary || "") : (why[result?.reason] || this.t("Could not summarize these notifications.")), count });
    } catch (error) {
      this._summaries.delete(appName);
      throw error;
    } finally {
      this.updateNotificationCards(root);
    }
  }

  /** Group by app: the person's choice (Settings > Notifications) over the theme's. */
  groupsByApp() {
    const own = this.groupByAppSetting;
    if (own === "on") return true;
    if (own === "off") return false;
    return typeof document !== "undefined" && document.documentElement?.dataset?.ncGroup === "app";
  }

  /** Dismiss every notification of one app (not incoming calls), then read the list back. */
  async clearGroup(appName) {
    const ids = this.notifications.filter((item) => String(item?.appName || this.t("System")) === appName && item.category !== "incoming-call").map((item) => String(item.id));
    for (const id of ids) {
      const response = await this.rpc("NotificationRpc.dismiss", { id });
      if (response?.success !== true) throw Object.assign(new Error("Notification backend rejected dismissal"), { code: "CONTROL_FAILED" });
    }
    const current = await this.rpc("NotificationRpc.list");
    if (!Array.isArray(current) || current.some((item) => ids.includes(String(item.id)))) throw Object.assign(new Error("Notification clear readback failed"), { code: "READBACK_FAILED" });
    this.notifications = current;
    this.updateNotificationCards(this.root);
    this.applicationContract?.notify("desktop.notifications.state");
    return { removedIds: ids };
  }

  async dismissNotification(id) {
    if (typeof id !== "string" || !id.length || id.length > 256 || /[\u0000-\u001f]/u.test(id)) throw Object.assign(new Error("Notification ID must be bounded and nonempty"), { code: "INVALID_COMMAND_INPUT" });
    const matches = this.notifications.filter(item => String(item.id) === id);
    if (matches.length > 1) throw Object.assign(new Error("Notification ID is not unique"), { code: "AMBIGUOUS_TARGET" });
    if (!matches.length) throw Object.assign(new Error("Notification is no longer displayed"), { code: "TARGET_NOT_FOUND" });
    if (matches[0].category === "incoming-call") throw Object.assign(new Error("Incoming calls require their structured call actions"), { code: "CONTROL_NOT_ACTIONABLE" });
    const response = await this.rpc("NotificationRpc.dismiss", { id });
    if (response?.success !== true) throw Object.assign(new Error("Notification backend rejected dismissal"), { code: "CONTROL_FAILED" });
    const current = await this.rpc("NotificationRpc.list");
    if (!Array.isArray(current) || current.some(item => String(item.id) === id)) throw Object.assign(new Error("Notification dismissal readback failed"), { code: "READBACK_FAILED" });
    this.notifications = this.notifications.filter(item => String(item.id) !== id);
    this.updateNotificationCards(this.root);
    this.applicationContract?.notify("desktop.notifications.state");
    return { notificationId: id };
  }

  async setDndEnabled(enabled) {
    const result = await this.rpc("NotificationRpc.setDndEnabled", { enabled });
    if (result?.success !== true || result.enabled !== enabled) throw Object.assign(new Error("DND backend did not confirm the requested state"), { code: "CONTROL_FAILED" });
    this.dndEnabled = enabled;
    localStorage.setItem("appmage.dnd_enabled", enabled ? "true" : "false");
    const button = this.root?.querySelector("#dnd-toggle-btn");
    button?.classList.toggle("active", enabled);
    button?.setAttribute("aria-pressed", enabled ? "true" : "false");
    this.root?.querySelector(".notif-cards-container")?.classList.toggle("dnd-muted", enabled);
    this.applicationContract?.notify("desktop.notifications.state");
    return result;
  }

  destroy() {
    this.deactivate();
    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this._onNotificationReceived) {
      socket.off("notification-received", this._onNotificationReceived);
    }
    if (socket && this._onNotificationDismissed) socket.off("notification-dismissed", this._onNotificationDismissed);
    if (socket && this._onDndStateChanged) socket.off("dnd-state-changed", this._onDndStateChanged);
    super.destroy();
  }
  static styles = `
  .os-notifications {
    position: relative;
    width: 100%;
    height: 100%;
    border-radius: var(--os-radius-lg);
    z-index: 30;
    background: var(--os-surface-overlay, #141622) !important;
    border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12)) !important;
    color: var(--os-text-primary);
    display: grid;
    grid-template-columns: 1.15fr 1fr;
    box-shadow: var(--os-shadow-xl);
    overflow: hidden;
    font-family: var(--os-font-ui, inherit); /* UI kit: controls use the UI font */
    animation: osOverlayIn var(--os-motion-duration-open) cubic-bezier(0.16, 1, 0.3, 1);
    transform-origin: top right;
  }

  [data-bs-theme="light"] .os-notifications {
    background: var(--os-surface-overlay) !important;
    border-color: color-mix(in srgb, var(--os-scrim-color) 14%, transparent) !important;
    color: var(--os-text-primary);
    box-shadow: var(--os-shadow-xl);
  }

  @keyframes osOverlayIn {
    from {
      opacity: 0;
      transform: scale(0.97) translateY(-4px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  .os-notification-list {
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    overflow: hidden;
    box-sizing: border-box;
    min-width: 0;
  }

  [data-bs-theme="light"] .os-notification-list {
    border-right-color: color-mix(in srgb, var(--os-scrim-color) 10%, transparent);
  }

  .notif-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
  }

  .dnd-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 14%, transparent);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 80%, transparent);
    font-size: var(--os-text-xs);
    font-weight: 500;
    padding: 5px 12px;
    border-radius: var(--os-radius-pill);
    cursor: pointer;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    outline: none;
  }

  [data-bs-theme="light"] .dnd-toggle-btn {
    background: color-mix(in srgb, var(--os-scrim-color) 6%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-secondary);
  }

  .dnd-toggle-btn:hover {
    background: color-mix(in srgb, var(--os-text-primary) 14%, transparent);
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .dnd-toggle-btn:hover {
    background: color-mix(in srgb, var(--os-scrim-color) 10%, transparent);
    color: var(--os-text-primary);
  }

  .dnd-toggle-btn.active {
    background: var(--os-accent, #6366f1) !important;
    color: var(--os-on-color) !important;
    border-color: var(--os-accent, #6366f1) !important;
    font-weight: 600;
    box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
  }

  .clear-btn {
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    background: transparent;
    color: color-mix(in srgb, var(--os-text-primary) 75%, transparent);
    font-size: var(--os-text-xs);
    font-weight: 500;
    cursor: pointer;
    padding: 5px 10px;
    border-radius: var(--os-radius-pill);
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    outline: none;
  }

  [data-bs-theme="light"] .clear-btn {
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-secondary);
  }

  .clear-btn:hover {
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .clear-btn:hover {
    background: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
    color: var(--os-text-primary);
  }

  .notif-cards-container {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-inline-end: 2px;
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
    flex: 1 1 auto;
    min-height: 0;
    scrollbar-width: thin;
  }

  .notif-cards-container.dnd-muted {
    opacity: 0.45;
  }

  .notif-card {
    background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    border-radius: var(--os-card-radius);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    cursor: pointer;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .notif-card:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
  .notif-card:active { transform: scale(.99); }
  .notif-card:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 2px; }

  [data-bs-theme="light"] .notif-card {
    background: color-mix(in srgb, var(--os-scrim-color) 3%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
  }

  .notif-card-header {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .notif-card-header strong {
    font-size: var(--os-text-sm);
    font-weight: 600;
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .notif-card-header strong {
    color: var(--os-text-primary);
  }

  .notif-card-header span {
    font-size: var(--os-text-2xs);
    color: color-mix(in srgb, var(--os-text-primary) 55%, transparent);
    margin-inline-end: auto;
  }

  [data-bs-theme="light"] .notif-card-header span {
    color: var(--os-text-secondary);
  }

  .notif-dismiss {
    border: none;
    background: transparent;
    color: color-mix(in srgb, var(--os-text-primary) 60%, transparent);
    cursor: pointer;
    padding: 0;
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .notif-dismiss:hover {
    background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .notif-dismiss:hover {
    background: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
    color: var(--os-text-primary);
  }

  .notif-card p {
    margin: 0;
    font-size: var(--os-text-xs);
    line-height: 1.4;
    color: color-mix(in srgb, var(--os-text-primary) 85%, transparent);
  }

  [data-bs-theme="light"] .notif-card p {
    color: var(--os-text-primary);
  }

  .notif-actions {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }

  .notif-summarize { display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--os-border-color); background: transparent;
    color: inherit; border-radius: var(--os-radius-pill, 999px); padding: 2px 10px; font-size: var(--os-text-2xs, 11px); cursor: pointer; transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-instant) var(--os-motion-easing-standard); }
  .notif-summarize:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
  .notif-summarize:active { transform: scale(.96); }
  .notif-summarize:disabled { opacity: .6; cursor: progress; }
  .notif-summary { display: flex; gap: 8px; align-items: flex-start; padding: 8px 10px; margin: 4px 0 8px; border-radius: var(--os-radius-lg, 10px);
    background: color-mix(in srgb, var(--os-text-primary) 6%, transparent); font-size: var(--os-text-xs, 12px); line-height: 1.4; }
  .notif-summary p { margin: 0; }
  .notif-summaries { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
  .notif-summary-row { display: flex; flex-direction: column; gap: 4px; font-size: var(--os-text-xs, 12px); }
  .notif-reply {
    display: flex;
    gap: 6px;
    margin-top: 8px;
    align-items: center;
  }
  .notif-reply-input {
    flex: 1;
    min-width: 0;
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    border-radius: var(--os-field-radius);
    padding: 6px 12px;
    color: var(--os-text-primary);
    font-size: var(--os-text-xs);
    outline: none;
  }
  [data-bs-theme="light"] .notif-reply-input {
    background: color-mix(in srgb, var(--os-scrim-color) 5%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-primary);
  }
  .notif-reply-input:focus { border-color: var(--os-accent, #3b82f6); }
  .notif-reply-send {
    flex-shrink: 0;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 50%;
    background: var(--os-accent, #3b82f6);
    color: var(--os-on-color);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .notif-reply-send:hover { background: var(--os-accent); }

  .notif-actions button {
    flex: 1;
    border: 0;
    border-radius: var(--os-radius-sm);
    padding: 6px 10px;
    background: var(--os-accent, #6366f1);
    color: var(--os-on-color);
    cursor: pointer;
    font-weight: 600;
    font-size: var(--os-text-xs);
    transition: filter var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .notif-actions button:hover {
    filter: brightness(1.1);
  }

  .notif-actions button:active {
    transform: scale(0.98);
  }

  .notif-empty-state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: color-mix(in srgb, var(--os-text-primary) 50%, transparent);
    font-size: calc(var(--os-text-base) * 0.964);
    gap: 8px;
    height: 100%;
  }

  [data-bs-theme="light"] .notif-empty-state {
    color: var(--os-text-secondary);
  }

  .notif-empty-state svg {
    opacity: 0.5;
  }

  .notif-empty-state p {
    margin: 0;
  }

  .notif-group { display: flex; flex-direction: column; gap: 8px; }
  .notif-group + .notif-group { margin-block-start: 6px; }
  .notif-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .notif-group-clear {
    border: 0; background: transparent; color: var(--os-text-secondary, var(--bs-secondary-color));
    font-size: var(--os-text-xs); padding: 2px 8px; border-radius: var(--os-radius-pill, 999px); cursor: pointer;
    opacity: 0; transition: opacity var(--os-motion-duration-fast), background var(--os-motion-duration-fast);
  }
  .notif-group:hover .notif-group-clear, .notif-group-clear:focus-visible { opacity: 1; }
  @media (hover: none) { .notif-group-clear { opacity: 1; } }
  .notif-group-clear:hover { background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); color: var(--os-text-primary); }
  .notif-group-title {
    border: 0; background: transparent; padding: 2px 0; cursor: pointer; text-align: start;
    display: flex; align-items: center; gap: 6px; margin: 0;
    font-size: var(--os-text-xs); font-weight: var(--os-weight-semibold, 600);
    color: var(--os-text-secondary, var(--bs-secondary-color));
  }
  .notif-group-count {
    min-inline-size: 18px; padding: 0 5px; border-radius: var(--os-radius-pill, 999px); text-align: center;
    background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); font-weight: 500;
  }

  .notif-limit { margin: 8px 0 0; text-align: center; font-size: var(--os-text-xs); color: var(--os-text-secondary); }

  .calendar-host {
    overflow: hidden;
    min-width: 0;
    height: 100%;
  }
`;
}
