import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { calendarMonthModel, calendarWorldClocks, validCalendarTimezone } from "../../DesktopCalendarModel.js";

export class OsCalendarPanel extends DesktopComponentBase {
  applyLocaleSettings(settings = {}) {
    this.worldClocks = calendarWorldClocks(settings?.worldClocks ?? ["UTC", "Europe/London", "America/New_York", "Asia/Tokyo"]);
    this.systemTimezone = validCalendarTimezone(settings?.timezone) || "";
    this.use24h = settings?.use24h !== false;
  }

  async initialize() {
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this.settingsChangedHandler = (data) => {
        if (data.name === "locale" && data.settings && this.container) {
          this.applyLocaleSettings(data.settings);
          this.rebuildClocksSection();
          this.updateHeaderTime();
        }
      };
      socket.on("SETTINGS_CHANGED", this.settingsChangedHandler);
    }
    await super.initialize();
  }

  async render() {
    this.applyStyles();
    const root = this.el("section", "os-calendar-panel");
    this.container = root;

    let localeConfig = {};
    try {
      localeConfig = await this.rpc("OSConfigurationRpc.getSettings", { name: "locale" });
    } catch (err) {
      this.log.warn("Failed to fetch locale settings:", err);
    }

    this.applyLocaleSettings(localeConfig);

    root.innerHTML = `
      <h2></h2>
      <div class="os-calendar-month"></div>
      <div class="os-calendar-grid"></div>
      <button class="btn-open-full-calendar" type="button">
        ${this.t("Open Calendar")}
      </button>
      <div class="os-world-clocks">
        <strong data-i18n="World Clocks">${this.t("World Clocks")}</strong>
        <div class="clocks-grid">
          <!-- Clocks will be populated here -->
        </div>
      </div>
    `;

    const openCalBtn = root.querySelector(".btn-open-full-calendar");
    if (openCalBtn) {
      openCalBtn.onclick = async () => {
        window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
        try {
          await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calendar" });
        } catch (err) {
          this.log.error("Failed to launch calendar app:", err);
        }
      };
    }

    this.rebuildClocksSection();
    this.updateHeaderTime();
    this.fetchMonthMarkers();
    this.updateClocks();

    return root;
  }

  onLanguageChanged(language, dir) {
    const openCalBtn = this.container?.querySelector(".btn-open-full-calendar");
    if (openCalBtn) openCalBtn.textContent = this.t("Open Calendar");
    this.rebuildClocksSection();
    this.updateHeaderTime();
    this.updateClocks();
  }

  activate() {
    this.active = true;
    this.updateClocks();
    this.fetchMonthMarkers();
    this.scheduleNextMinuteTick();
    this.config?.onStateChanged?.();
  }

  deactivate() {
    this.active = false;
    this._markerGeneration = (this._markerGeneration || 0) + 1;
    if (this._clockTimeout) {
      clearTimeout(this._clockTimeout);
      this._clockTimeout = null;
    }
    if (this._clockInterval) {
      clearInterval(this._clockInterval);
      this._clockInterval = null;
    }
    this.config?.onStateChanged?.();
  }

  scheduleNextMinuteTick() {
    if (this._clockTimeout) clearTimeout(this._clockTimeout);
    if (this._clockInterval) clearInterval(this._clockInterval);
    this._clockTimeout = null;
    this._clockInterval = null;
    if (!this.active) return;
    const now = new Date();
    const delay = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
    this._clockTimeout = setTimeout(() => {
      this._clockTimeout = null;
      if (!this.active) return;
      this.updateClocks();
      this._clockInterval = setInterval(() => {
        if (!this.active) {
          if (this._clockInterval) clearInterval(this._clockInterval);
          this._clockInterval = null;
          return;
        }
        this.updateClocks();
      }, 60_000);
    }, delay);
  }

  updateClocks() {
    if (!this.container) return;
    const d = new Date();
    const currentLang = this.appClient?.tx?.currentLanguage || document.documentElement.lang || "en";
    const formatTime = (tz) => {
      try {
        return d.toLocaleTimeString(currentLang, { hour: '2-digit', minute: '2-digit', timeZone: tz, hour12: !this.use24h });
      } catch (e) {
        return "--:--";
      }
    };

    this.worldClocks.forEach((tz) => {
      const id = "clock-" + tz.replace(/[^a-zA-Z0-9]/g, "-");
      const el = this.container.querySelector(`#${id}`);
      if (el) el.textContent = formatTime(tz);
    });

    this.updateHeaderTime();
  }


  async fetchMonthMarkers() {
    if (!this.active || !this.container?.isConnected) return;
    const container = this.container;
    const generation = this._markerGeneration = (this._markerGeneration || 0) + 1;
    this._markerPhase = "loading";
    try {
      const model = calendarMonthModel(new Date(), this.systemTimezone);
      const markers = await this.rpc("CalendarRpc.getMonthMarkers", {
        year: model.year,
        month: model.month
      });
      if (!this.active || this.container !== container || !container.isConnected || generation !== this._markerGeneration || this._calendarMonth?.monthKey !== model.monthKey) return;
      if (!markers || typeof markers !== "object" || Array.isArray(markers) || Object.entries(markers).some(([date, value]) => !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isSafeInteger(value?.count) || value.count < 0)) throw new Error("Invalid calendar marker response");
      this._calendarMarkers = { monthKey: model.monthKey, markers };
      this._markerPhase = "observed";
      this.applyMonthMarkers();
    } catch (err) {
      if (this.active && this.container === container && generation === this._markerGeneration) {
        this._markerPhase = "unavailable";
        this.config?.onStateChanged?.();
      }
    }
  }

  updateHeaderTime() {
    if (!this.container) return;
    const now = new Date();
    const currentLang = this.appClient?.tx?.currentLanguage || document.documentElement.lang || "en";
    const h2 = this.container.querySelector("h2");
    const month = this.container.querySelector(".os-calendar-month");
    const grid = this.container.querySelector(".os-calendar-grid");
    const storedWeekStart = localStorage.getItem("appmage.calendar.firstDayOfWeek");
    const firstDayOfWeek = ["0", "1"].includes(storedWeekStart) ? Number(storedWeekStart) : 1;
    const model = calendarMonthModel(now, this.systemTimezone, firstDayOfWeek);
    const previousMonth = this._calendarMonth?.monthKey;
    this._calendarMonth = model;
    
    const dateOpts1 = { weekday: "long", calendar: "gregory" };
    const dateOpts2 = { month: "long", day: "numeric", year: "numeric", calendar: "gregory" };
    const dateOpts3 = { month: "long", calendar: "gregory" };
    
    if (this.systemTimezone) {
      dateOpts1.timeZone = this.systemTimezone;
      dateOpts2.timeZone = this.systemTimezone;
      dateOpts3.timeZone = this.systemTimezone;
    }
    
    if (h2) {
      h2.innerHTML = `${now.toLocaleDateString(currentLang, dateOpts1)}<br><strong>${now.toLocaleDateString(currentLang, dateOpts2)}</strong>`;
    }
    if (month) {
      month.textContent = now.toLocaleDateString(currentLang, dateOpts3);
    }
    
    if (grid) {
      const key = `${model.date}:${firstDayOfWeek}:${currentLang}`;
      if (grid !== this._calendarGrid || key !== this._calendarGridKey) {
        const numbers = new Intl.NumberFormat(currentLang);
        grid.innerHTML = model.cells.map(cell => cell ? `<span data-calendar-date="${escapeHtml(cell.date)}" class="${cell.today ? "today" : ""}">${escapeHtml(numbers.format(cell.day))}</span>` : '<span aria-hidden="true"></span>').join("");
        this._calendarGridKey = key;
        this._calendarGrid = grid;
        this.applyMonthMarkers();
      }
    }
    if (this.active && previousMonth && previousMonth !== model.monthKey) this.fetchMonthMarkers();
  }

  applyMonthMarkers() {
    const snapshot = this._calendarMarkers;
    const grid = this.container?.querySelector(".os-calendar-grid");
    if (!grid) return;
    grid.querySelectorAll("[data-calendar-date]").forEach(span => {
      const count = snapshot?.monthKey === this._calendarMonth?.monthKey ? snapshot.markers?.[span.dataset.calendarDate]?.count : 0;
      const present = Number.isSafeInteger(count) && count > 0;
      span.classList.toggle("has-events", present);
      if (present) span.title = `${count} event(s)`;
      else span.removeAttribute("title");
    });
    this.config?.onStateChanged?.();
  }

  readAgentState() {
    const model = this._calendarMonth;
    const observed = this._markerPhase === "observed" && this._calendarMarkers?.monthKey === model?.monthKey;
    return { active: Boolean(this.active && this.container?.isConnected), view: "current-month", interactiveDays: false,
      calendarSystem: "gregory", date: model?.date || null, month: model?.monthKey || null,
      days: model?.days ?? null, firstDayOfWeek: model?.firstDayOfWeek ?? null, timeZone: model?.timeZone || null,
      markers: observed ? "observed" : this._markerPhase || "not-detected",
      todayEventCount: observed ? this._calendarMarkers.markers[model.date]?.count || 0 : null };
  }

  rebuildClocksSection() {
    if (!this.container) return;
    const grid = this.container.querySelector(".clocks-grid");
    if (!grid) return;

    grid.innerHTML = this.worldClocks.map((tz) => {
      const parts = tz.split("/");
      const rawLabel = parts[parts.length - 1].replace(/_/g, " ");
      const id = "clock-" + tz.replace(/[^a-zA-Z0-9]/g, "-");
      return `
        <div class="clock-item">
          <span data-i18n="${this.escapeHtml(rawLabel)}">${this.escapeHtml(this.t(rawLabel))}</span>
          <strong id="${escapeHtml(id)}">00:00:00</strong>
        </div>
      `;
    }).join("");
  }

  destroy() {
    this.deactivate();
    if (this._clockInterval) {
      clearInterval(this._clockInterval);
    }
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this.settingsChangedHandler) {
      socket.off("SETTINGS_CHANGED", this.settingsChangedHandler);
    }
    super.destroy();
  }
}

OsCalendarPanel.styles = `
  .os-calendar-panel {
    padding: 16px 18px;
    color: var(--os-text-primary);
    display: flex;
    flex-direction: column;
    height: 100%;
    box-sizing: border-box;
    overflow: hidden;
  }

  [data-bs-theme="light"] .os-calendar-panel {
    color: var(--os-text-primary);
  }

  .os-calendar-panel h2 {
    font-size: var(--os-text-base);
    line-height: 1.35;
    font-weight: 400;
    color: color-mix(in srgb, var(--os-text-primary) 70%, transparent);
    margin: 0 0 4px 0;
  }

  [data-bs-theme="light"] .os-calendar-panel h2 {
    color: var(--os-text-secondary);
  }

  .os-calendar-panel h2 strong {
    font-size: var(--os-text-md);
    font-weight: 700;
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .os-calendar-panel h2 strong {
    color: var(--os-text-primary);
  }

  .os-calendar-month {
    text-align: center;
    font-weight: 700;
    font-size: calc(var(--os-text-base) * 0.964);
    margin: 8px 0 6px 0;
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .os-calendar-month {
    color: var(--os-text-primary);
  }

  .os-calendar-grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 4px;
    text-align: center;
    margin-bottom: 8px;
  }

  .os-calendar-grid span {
    height: 25px;
    font-size: var(--os-text-xs);
    display: grid;
    place-items: center;
    border-radius: var(--os-radius-pill);
    position: relative;
    cursor: pointer;
    color: color-mix(in srgb, var(--os-text-primary) 85%, transparent);
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  [data-bs-theme="light"] .os-calendar-grid span {
    color: var(--os-text-primary);
  }

  .os-calendar-grid span:hover:not(:empty) {
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
  }

  [data-bs-theme="light"] .os-calendar-grid span:hover:not(:empty) {
    background: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
  }

  .os-calendar-grid .today {
    background: var(--os-accent, #6366f1) !important;
    color: var(--os-on-accent, var(--os-on-color)) !important;
    font-weight: 600;
    box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
  }

  .os-calendar-grid span.has-events::after {
    content: "";
    position: absolute;
    bottom: 2px;
    left: 50%;
    transform: translateX(-50%);
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--os-accent, #38bdf8);
  }

  .os-calendar-grid .today.has-events::after {
    background: var(--os-on-color);
  }

  .btn-open-full-calendar {
    width: 100%;
    border-radius: var(--os-radius-sm);
    font-weight: 600;
    font-size: calc(var(--os-text-base) * 0.893);
    padding: 7px 12px;
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 14%, transparent);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: var(--os-text-primary);
    cursor: pointer;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    margin-bottom: 10px;
    outline: none;
  }

  [data-bs-theme="light"] .btn-open-full-calendar {
    background: color-mix(in srgb, var(--os-scrim-color) 6%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-primary);
  }

  .btn-open-full-calendar:hover {
    background: color-mix(in srgb, var(--os-text-primary) 16%, transparent);
    transform: translateY(-1px);
  }

  [data-bs-theme="light"] .btn-open-full-calendar:hover {
    background: color-mix(in srgb, var(--os-scrim-color) 10%, transparent);
  }

  .btn-open-full-calendar:active {
    transform: scale(0.98);
  }

  .os-world-clocks {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    border-radius: var(--os-radius-md);
    padding: 10px 14px;
    box-sizing: border-box;
  }

  [data-bs-theme="light"] .os-world-clocks {
    background: color-mix(in srgb, var(--os-scrim-color) 3%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
  }

  .os-world-clocks strong[data-i18n="World Clocks"] {
    font-size: var(--os-text-xs);
    font-weight: 600;
    color: color-mix(in srgb, var(--os-text-primary) 90%, transparent);
  }

  [data-bs-theme="light"] .os-world-clocks strong[data-i18n="World Clocks"] {
    color: var(--os-text-primary);
  }

  .clocks-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 14px;
  }

  .clock-item {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .clock-item span {
    font-size: var(--os-text-2xs);
    color: color-mix(in srgb, var(--os-text-primary) 60%, transparent);
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  [data-bs-theme="light"] .clock-item span {
    color: var(--os-text-secondary);
  }

  .clock-item strong {
    font-size: var(--os-text-base);
    font-weight: 600;
    color: var(--os-text-primary);
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  [data-bs-theme="light"] .clock-item strong {
    color: var(--os-text-primary);
  }
`;
