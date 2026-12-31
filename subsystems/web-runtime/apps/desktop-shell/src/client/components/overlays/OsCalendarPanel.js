import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { calendarMonthModel, calendarWorldClocks, savedWeekStart, validCalendarTimezone, weekdayNames } from "../../DesktopCalendarModel.js";
import { CalendarWidgetEvents, dayAgenda } from "../widgets/CalendarWidgetEvents.js";
import { openOrTell } from "../../OpenFailure.js";

/** How far a key moves the selected day. Left and Right follow the reading direction. */
const DAY_STEPS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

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
      <div class="os-calendar-head">
        <button type="button" data-calendar-step="-1" aria-label="${this.t("Previous month")}"><i class="bi bi-chevron-left"></i></button>
        <div class="os-calendar-month" aria-live="polite"></div>
        <button type="button" data-calendar-step="1" aria-label="${this.t("Next month")}"><i class="bi bi-chevron-right"></i></button>
      </div>
      <div class="os-calendar-weekdays" aria-hidden="true"></div>
      <div class="os-calendar-grid"></div>
      <div class="os-calendar-day" aria-live="polite" hidden></div>
      <p class="os-calendar-problem" role="status" hidden></p>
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

    root.querySelectorAll("[data-calendar-step]").forEach(button => button.addEventListener("click", () => this.showMonth(Number(button.dataset.calendarStep))));
    const days = root.querySelector(".os-calendar-grid");
    days.addEventListener("click", event => { const day = event.target.closest("[data-calendar-date]"); if (day) this.selectDay(day.dataset.calendarDate); });
    // not-a-text-field: the grid holds only the buttons of the days
    days.addEventListener("keydown", event => this.calendarKey(event));
    const openCalBtn = root.querySelector(".btn-open-full-calendar");
    if (openCalBtn) {
      openCalBtn.onclick = async () => {
        window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
        await openOrTell(this, this.t("Calendar"), () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calendar" }));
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
    // The panel opens on today, wherever it was left.
    this._shownMonth = this._selectedDay = null;
    this._events?.refresh();
    this.updateHeaderTime();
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
      const model = calendarMonthModel(new Date(), this.systemTimezone, 1, this._shownMonth);
      const markers = await this.rpc("CalendarRpc.getMonthMarkers", {
        year: model.year,
        month: model.month,
        // The dots go under the days this panel shows.
        ...(this.systemTimezone ? { timeZone: this.systemTimezone } : {})
      });
      if (!this.active || this.container !== container || !container.isConnected || generation !== this._markerGeneration || this._calendarMonth?.monthKey !== model.monthKey) return;
      if (!markers || typeof markers !== "object" || Array.isArray(markers) || Object.entries(markers).some(([date, value]) => !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isSafeInteger(value?.count) || value.count < 0)) throw new Error("Invalid calendar marker response");
      this._calendarMarkers = { monthKey: model.monthKey, markers };
      this._markerPhase = "observed";
      this.applyMonthMarkers();
    } catch (err) {
      if (this.active && this.container === container && generation === this._markerGeneration) {
        this._markerPhase = "unavailable";
        this.log.warn("The month's events could not be read", { error: err?.message });
        this.applyMonthMarkers();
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
    const firstDayOfWeek = savedWeekStart();
    const model = calendarMonthModel(now, this.systemTimezone, firstDayOfWeek, this._shownMonth);
    const previousMonth = this._calendarMonth?.monthKey;
    this._calendarMonth = model;
    
    const dateOpts1 = { weekday: "long", calendar: "gregory" };
    const dateOpts2 = { month: "long", day: "numeric", year: "numeric", calendar: "gregory" };
    
    if (this.systemTimezone) {
      dateOpts1.timeZone = this.systemTimezone;
      dateOpts2.timeZone = this.systemTimezone;
    }
    
    if (h2) {
      h2.innerHTML = `${now.toLocaleDateString(currentLang, dateOpts1)}<br><strong>${now.toLocaleDateString(currentLang, dateOpts2)}</strong>`;
    }
    if (month) {
      const text = new Date(Date.UTC(model.year, model.month - 1, 1)).toLocaleDateString(currentLang, { month: "long", year: "numeric", calendar: "gregory", timeZone: "UTC" });
      if (month.textContent !== text) month.textContent = text; // announced only when it changes
    }
    
    if (grid) {
      const key = `${model.monthKey}:${model.date}:${firstDayOfWeek}:${currentLang}`;
      if (grid !== this._calendarGrid || key !== this._calendarGridKey) {
        const numbers = new Intl.NumberFormat(currentLang);
        grid.innerHTML = model.cells.map(cell => cell ? `<button type="button" data-calendar-date="${escapeHtml(cell.date)}" class="${cell.today ? "today" : ""}">${escapeHtml(numbers.format(cell.day))}</button>` : '<span aria-hidden="true"></span>').join("");
        const weekdays = this.container.querySelector(".os-calendar-weekdays");
        if (weekdays) weekdays.innerHTML = weekdayNames(currentLang, firstDayOfWeek).map(day => `<span title="${escapeHtml(day.long)}">${escapeHtml(day.short)}</span>`).join("");
        this.container.querySelectorAll?.("[data-calendar-step]").forEach(button => {
          button.title = this.t(button.dataset.calendarStep === "1" ? "Next month" : "Previous month");
          button.setAttribute("aria-label", button.title);
        });
        this._calendarGridKey = key;
        this._calendarGrid = grid;
        this.applyMonthMarkers();
      }
    }
    if (this.active && previousMonth && previousMonth !== model.monthKey) this.fetchMonthMarkers();
  }

  /** Shows the month STEP months from the shown one, or { year, month }. The current month keeps following the date. */
  showMonth(step) {
    const from = this._calendarMonth || calendarMonthModel(new Date(), this.systemTimezone);
    const to = typeof step === "number" ? new Date(Date.UTC(from.year, from.month - 1 + step, 1)) : new Date(Date.UTC(step.year, step.month - 1, 1));
    const shown = { year: to.getUTCFullYear(), month: to.getUTCMonth() + 1 }, today = calendarMonthModel(new Date(), this.systemTimezone);
    this._shownMonth = shown.year === today.year && shown.month === today.month ? null : shown;
    if (typeof step === "number") this._selectedDay = null;
    this.updateHeaderTime();
    this.applyMonthMarkers();
  }

  /** Selects a day: its events are listed under the month. The same day again closes the list. */
  selectDay(date, { toggle = true } = {}) {
    this._selectedDay = toggle && this._selectedDay === date ? null : date;
    const [year, month] = date.split("-").map(Number);
    if (this._calendarMonth?.monthKey !== date.slice(0, 7)) this.showMonth({ year, month });
    else this.applyMonthMarkers();
  }

  /** One Tab stop for the month: the arrows move the day, Page Up and Page Down the month. */
  calendarKey(event) {
    const day = event.target.closest?.("[data-calendar-date]");
    if (!day || event.ctrlKey || event.altKey || event.metaKey) return;
    const [year, month, date] = day.dataset.calendarDate.split("-").map(Number);
    let to = null;
    if (event.key === "PageUp" || event.key === "PageDown") {
      const target = month - 1 + (event.key === "PageDown" ? 1 : -1), last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
      to = new Date(Date.UTC(year, target, Math.min(date, last)));
    } else if (DAY_STEPS[event.key]) {
      const sideways = event.key === "ArrowLeft" || event.key === "ArrowRight";
      const step = DAY_STEPS[event.key] * (sideways && getComputedStyle(this.container).direction === "rtl" ? -1 : 1);
      to = new Date(Date.UTC(year, month - 1, date + step));
    }
    if (!to) return;
    event.preventDefault();
    this.selectDay(to.toISOString().slice(0, 10), { toggle: false });
    this.container.querySelector(`[data-calendar-date="${this._selectedDay}"]`)?.focus();
  }

  /** The events of the selected day, read with its month. */
  showSelectedDay() {
    const box = this.container?.querySelector(".os-calendar-day");
    if (!box) return;
    box.hidden = !this._selectedDay;
    if (!this._selectedDay) { box.replaceChildren(); return; }
    this._events ||= new CalendarWidgetEvents({ read: range => this.rpc("CalendarRpc.getOccurrences", range), changed: () => { if (this.active) this.showSelectedDay(); } });
    const [year, month] = this._selectedDay.split("-").map(Number), language = this.appClient?.tx?.currentLanguage || document.documentElement.lang || "en";
    const rows = dayAgenda(this._events.month(year, month - 1), this._selectedDay, { t: (text, values) => this.t(text, values), language, hour12: !this.use24h });
    const title = new Date(`${this._selectedDay}T00:00:00Z`).toLocaleDateString(language, { weekday: "long", day: "numeric", month: "long", calendar: "gregory", timeZone: "UTC" });
    box.innerHTML = `<strong>${escapeHtml(title)}</strong>${rows.map(row => `<p>${row.time ? `<b>${escapeHtml(row.time)}</b> ` : ""}<span ${row.own ? "data-i18n-skip" : ""}>${escapeHtml(row.text)}</span></p>`).join("")}`;
  }

  applyMonthMarkers() {
    const snapshot = this._calendarMarkers;
    const grid = this.container?.querySelector(".os-calendar-grid");
    if (!grid) return;
    // A month without dots reads as a free month: say when the events are not known.
    const problem = this.container.querySelector(".os-calendar-problem");
    if (problem) {
      problem.hidden = this._markerPhase !== "unavailable";
      problem.textContent = problem.hidden ? "" : this.t("Your events couldn't be read.");
    }
    const language = this.appClient?.tx?.currentLanguage || globalThis.document?.documentElement?.lang || "en";
    const days = [...grid.querySelectorAll("[data-calendar-date]")];
    const stop = days.find(day => day.dataset.calendarDate === this._selectedDay) || days.find(day => day.dataset.calendarDate === this._calendarMonth?.date) || days[0];
    days.forEach(span => {
      const count = snapshot?.monthKey === this._calendarMonth?.monthKey ? snapshot.markers?.[span.dataset.calendarDate]?.count : 0;
      const present = Number.isSafeInteger(count) && count > 0;
      span.classList.toggle("has-events", present);
      const events = present ? this.t("Events: {count}", { count }) : "";
      if (present) span.title = events;
      else span.removeAttribute("title");
      const full = new Date(`${span.dataset.calendarDate}T00:00:00Z`).toLocaleDateString(language, { dateStyle: "full", calendar: "gregory", timeZone: "UTC" });
      span.setAttribute("aria-label", events ? `${full}, ${events}` : full);
      span.setAttribute("aria-pressed", String(span.dataset.calendarDate === this._selectedDay));
      span.classList.toggle("selected", span.dataset.calendarDate === this._selectedDay);
      span.tabIndex = span === stop ? 0 : -1;
    });
    this.showSelectedDay();
    this.config?.onStateChanged?.();
  }

  readAgentState() {
    const model = this._calendarMonth;
    const observed = this._markerPhase === "observed" && this._calendarMarkers?.monthKey === model?.monthKey;
    return { active: Boolean(this.active && this.container?.isConnected), view: this._shownMonth ? "other-month" : "current-month", interactiveDays: true, selectedDate: this._selectedDay || null,
      calendarSystem: "gregory", date: model?.date || null, month: model?.monthKey || null,
      days: model?.days ?? null, firstDayOfWeek: model?.firstDayOfWeek ?? null, timeZone: model?.timeZone || null,
      markers: observed ? "observed" : this._markerPhase || "not-detected",
      todayEventCount: observed && !this._shownMonth ? this._calendarMarkers.markers[model.date]?.count || 0 : null };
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
    overflow: hidden auto;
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
    color: var(--os-text-primary);
  }

  .os-calendar-head {
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: center;
    margin: 6px 0 4px;
  }

  .os-calendar-head button {
    border: 0;
    background: transparent;
    color: var(--os-text-primary);
    border-radius: var(--os-radius-sm);
    padding: 4px 8px;
    cursor: pointer;
  }

  .os-calendar-head button:hover { background: color-mix(in srgb, var(--os-text-primary) 12%, transparent); }
  [dir="rtl"] .os-calendar-head i { display: inline-block; transform: scaleX(-1); }

  .os-calendar-weekdays {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 4px;
    text-align: center;
    margin-bottom: 4px;
    font-size: var(--os-text-xs);
    color: var(--os-text-secondary);
  }

  .os-calendar-day { margin: 0 0 8px; font-size: var(--os-text-sm); overflow-wrap: anywhere; }
  .os-calendar-day p { margin: 2px 0 0; }

  [data-bs-theme="light"] .os-calendar-month {
    color: var(--os-text-primary);
  }

  .os-calendar-problem {
    text-align: center;
    margin: 6px 0 0;
    font-size: var(--os-text-sm);
    color: var(--os-text-secondary);
  }

  .os-calendar-grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 4px;
    text-align: center;
    margin-bottom: 8px;
  }

  .os-calendar-grid button {
    border: 0;
    padding: 0;
    background: transparent;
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

  [data-bs-theme="light"] .os-calendar-grid button {
    color: var(--os-text-primary);
  }

  .os-calendar-grid button.selected { outline: 2px solid var(--os-accent); outline-offset: 1px; }
  .os-calendar-grid button:hover {
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
  }

  [data-bs-theme="light"] .os-calendar-grid button:hover {
    background: color-mix(in srgb, var(--os-scrim-color) 8%, transparent);
  }

  .os-calendar-grid .today {
    background: var(--os-accent, #6366f1) !important;
    color: var(--os-on-accent, var(--os-on-color)) !important;
    font-weight: 600;
    box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
  }

  .os-calendar-grid button.has-events::after {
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
