import { isoLocalDate, shiftMonth } from "../dates.js";
import { esc, safeUrl, safeColor } from "../escape.js";
/**
 * CalendarSidebar
 * Left navigation panel for AppMageOS Unified Calendar.
 * Displays smart views, connected accounts (Google, Local), calendar checklists,
 * mini month navigator, and quick sync action.
 */
export class CalendarSidebar {
  constructor(store, onNewEvent = null, onAddCalendar = null) {
    this.store = store;
    this.onNewEvent = onNewEvent;
    this.onAddCalendar = onAddCalendar;
    this.container = null;
    this.isCollapsed = false;
    this._lastSidebarKey = "";
  }
  t(key, params) {
    if (this.store?.t) return this.store.t(key, params);
    if (typeof window !== "undefined" && window.appClient?.t) return window.appClient.t(key, params);
    return key;
  }
  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }
  onLanguageChanged(language, dir) {
    this._lastSidebarKey = "";
    if (this.container && this.store?.state) {
      this.render(this.store.state);
    }
  }
  render(state) {
    if (!this.container) return;
    const { calendars, visibleCalendarIds, currentDate, isSyncing, lastSyncAt, firstDayOfWeek } = state;
    const sidebarKey = `${calendars.length}_${Array.from(visibleCalendarIds).sort().join(",")}_${currentDate.toISOString().slice(0, 10)}_${isSyncing}_${this.isCollapsed}_${lastSyncAt}_${this.store?.appClient?.tx?.currentLanguage || ""}`;
    if (this._lastSidebarKey === sidebarKey) {
      return;
    }
    this._lastSidebarKey = sidebarKey;
    // Group calendars by provider/account
    const googleCalendars = calendars.filter(c => c.providerType === "google" || c.accountId?.includes("google"));
    const localCalendars = calendars.filter(c => c.providerType === "local" || (!googleCalendars.includes(c) && c.providerType !== "google"));
    this.container.innerHTML = `
      <div class="calendar-sidebar-inner">
        <!-- Sidebar Brand & Sync Header -->
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px; padding:0 4px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <div style="width:28px; height:28px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-calendar-event-fill" style="font-size:var(--os-text-base);"></i>
            </div>
            <span data-i18n="Calendar" style="font-size:calc(var(--os-text-base) * 1.071); font-weight:700; letter-spacing:-0.2px;">${this.t("Calendar")}</span>
          </div>
          <button class="icon-btn-sm ${isSyncing ? 'spinning' : ''}" id="btn-sidebar-sync-now" data-i18n-title="Sync Now" title="${this.t("Sync Now")}" style="opacity:0.8;">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5">
              <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path>
            </svg>
          </button>
        </div>
        <!-- New Event CTA -->
        <button class="btn btn-primary calendar-new-event-btn" id="btn-sidebar-new-event">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5">
            <line x1="12" y1="5" x2="12" y2="19"></line>
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
          <span data-i18n="New Event">${this.t("New Event")}</span>
        </button>
        <!-- Mini Month Navigator -->
        <div class="calendar-mini-month-widget" id="mini-month-widget">
          ${this._renderMiniMonth(currentDate, firstDayOfWeek)}
        </div>
        <!-- Google Calendars Section -->
        ${googleCalendars.length > 0 ? `
          <div class="calendar-sidebar-section">
            <div class="calendar-sidebar-section-header" style="display:flex; align-items:center; justify-content:space-between;">
              <span style="display:flex; align-items:center; gap:6px;">
                <i class="bi bi-google text-danger" style="font-size:var(--os-text-sm);"></i>
                <span data-i18n="Google Calendar">${this.t("Google Calendar")}</span>
              </span>
              ${isSyncing ? `<span class="badge" data-i18n="Syncing" style="font-size:calc(var(--os-text-base) * 0.643); font-weight:600; padding:2px 6px; border-radius:var(--os-radius-xs); background:color-mix(in srgb, var(--os-accent) 15%, transparent); color:var(--os-accent);">${this.t("Syncing")}</span>` : ""}
            </div>
            <div class="calendar-list-items">
              ${googleCalendars.map(cal => this._renderCalendarItem(cal, visibleCalendarIds)).join("")}
            </div>
          </div>
        ` : ""}
        <!-- Local Calendars Section -->
        <div class="calendar-sidebar-section">
          <div class="calendar-sidebar-section-header">
            <span style="display:flex; align-items:center; gap:6px;">
              <i class="bi bi-hdd-fill" style="font-size:var(--os-text-xs); opacity:0.75;"></i>
              <span data-i18n="My Calendars">${this.t("My Calendars")}</span>
            </span>
            <button class="icon-btn-sm" id="btn-add-calendar" data-i18n-title="Add Calendar" title="${this.t("Add Calendar")}">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
          </div>
          <div class="calendar-list-items">
            ${localCalendars.map(cal => this._renderCalendarItem(cal, visibleCalendarIds)).join("")}
          </div>
        </div>
        <!-- Sync Status Footer -->
        <div class="calendar-sidebar-footer">
          <div class="calendar-sync-pill ${isSyncing ? "syncing" : ""}">
            <svg class="sync-spinner-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path>
            </svg>
            <span>${isSyncing ? this.t("Syncing with cloud...") : (lastSyncAt ? this.t("Synced {time}", { time: new Date(lastSyncAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) }) : this.t("Ready"))}</span>
          </div>
        </div>
      </div>
    `;
    this._bindEvents();
  }
  _renderCalendarItem(cal, visibleCalendarIds) {
    const isChecked = visibleCalendarIds.has(cal.id);
    const color = safeColor(cal.color, cal.providerType === "google" ? "#ea4335" : "#3b82f6");
    return `
      <label class="calendar-list-item" data-cal-id="${esc(cal.id)}">
        <input type="checkbox" class="calendar-visibility-checkbox" data-cal-id="${esc(cal.id)}" ${isChecked ? "checked" : ""}>
        <span class="calendar-color-badge" style="background-color: ${esc(color)};"></span>
        <span class="calendar-name-label" title="${esc(cal.name)}">${esc(cal.name)}</span>
        ${cal.providerType === "google" ? `<i class="bi bi-cloud-check" style="font-size:var(--os-text-xs); color:var(--os-text-muted, #94a3b8); margin-inline-start:auto;" title="Google Calendar Sync" data-i18n-title="Google Calendar Sync"></i>` : ""}
      </label>
    `;
  }
  _renderMiniMonth(currentDate, firstDayOfWeek = 1) {
    const curr = new Date(currentDate);
    const year = curr.getFullYear();
    const month = curr.getMonth();
    const lang = this.store?.appClient?.tx?.currentLanguage || document.documentElement.lang || "en";
    const monthName = curr.toLocaleDateString(lang, { month: "long", year: "numeric" });
    const firstDay = new Date(year, month, 1);
    const dayOffset = (firstDay.getDay() - firstDayOfWeek + 7) % 7;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const weekdays = firstDayOfWeek === 1
      ? ["M", "T", "W", "T", "F", "S", "S"]
      : ["S", "M", "T", "W", "T", "F", "S"];
    let dayCells = "";
    for (let i = 0; i < dayOffset; i++) {
      dayCells += `<span class="mini-day other-month"></span>`;
    }
    const today = new Date();
    for (let day = 1; day <= daysInMonth; day++) {
      const isToday = today.getFullYear() === year && today.getMonth() === month && today.getDate() === day;
      const isSelected = curr.getFullYear() === year && curr.getMonth() === month && curr.getDate() === day;
      const classes = ["mini-day", isToday ? "today" : "", isSelected ? "selected" : ""].filter(Boolean).join(" ");
      dayCells += `<button class="${classes}" data-day="${day}">${day}</button>`;
    }
    return `
      <div class="mini-month-header">
        <span class="mini-month-title">${monthName}</span>
        <div class="mini-month-nav">
          <button class="mini-nav-btn" id="mini-prev">◀</button>
          <button class="mini-nav-btn" id="mini-next">▶</button>
        </div>
      </div>
      <div class="mini-weekdays-row">
        ${weekdays.map(w => `<span>${w}</span>`).join("")}
      </div>
      <div class="mini-days-grid">
        ${dayCells}
      </div>
    `;
  }
  _bindEvents() {
    const newBtn = this.container.querySelector("#btn-sidebar-new-event");
    if (newBtn && this.onNewEvent) {
      newBtn.onclick = () => this.onNewEvent();
    }
    const syncBtn = this.container.querySelector("#btn-sidebar-sync-now");
    if (syncBtn) {
      syncBtn.onclick = () => {
        this.store.run("calendar.sync.now");
      };
    }
    const addCalBtn = this.container.querySelector("#btn-add-calendar");
    if (addCalBtn && this.onAddCalendar) {
      addCalBtn.onclick = () => this.onAddCalendar();
    }
    // Visibility toggles
    this.container.querySelectorAll(".calendar-visibility-checkbox").forEach(cb => {
      cb.onchange = (e) => {
        const calId = e.target.getAttribute("data-cal-id");
        this.store.run("calendar.visibility.set", { calendarId: calId, visible: e.target.checked });
      };
    });
    // Mini month date click
    this.container.querySelectorAll(".mini-day[data-day]").forEach(btn => {
      btn.onclick = () => {
        const day = parseInt(btn.getAttribute("data-day"), 10);
        const curr = new Date(this.store.state.currentDate);
        curr.setDate(day);
        this.store.run("calendar.date.set", { date: isoLocalDate(curr) });
      };
    });
    // Mini month navigation
    const prevBtn = this.container.querySelector("#mini-prev");
    if (prevBtn) {
      prevBtn.onclick = () => {
        this.store.run("calendar.date.set", { date: isoLocalDate(shiftMonth(this.store.state.currentDate, -1)) });
      };
    }
    const nextBtn = this.container.querySelector("#mini-next");
    if (nextBtn) {
      nextBtn.onclick = () => {
        this.store.run("calendar.date.set", { date: isoLocalDate(shiftMonth(this.store.state.currentDate, 1)) });
      };
    }
  }
}
