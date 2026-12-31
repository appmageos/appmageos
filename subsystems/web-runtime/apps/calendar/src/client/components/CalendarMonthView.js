import { newEventMinutes } from "../CalendarStateStore.js";
import { esc, safeUrl, safeColor } from "../escape.js";
import { moveOccurrence } from "../move-event.js";
import { daysBetween, eventDays, eventSpan, isoLocalDate } from "../dates.js";
export class CalendarMonthView {
  /**
   * The timing for dropping an occurrence on a day (docs/usage.md, Repeating events: drag). A timed event keeps its local time of
   * day and length; an all-day event keeps its length in days. Dates in the grid are local, so the time is set in local time.
   */
  static movePayload(occ, targetDate, grabbedDay = null) {
    // A longer event can be taken by any of its days: that day lands on the target.
    const span = eventSpan(occ);
    const into = grabbedDay && span ? Math.max(0, daysBetween(span.first, grabbedDay)) : 0;
    const [y, m, day] = String(targetDate).split("-").map(Number), d = day - into;
    if (occ.allDay) {
      const days = Math.max(0, Math.round((Date.parse(`${occ.endDate || occ.startDate}T00:00:00Z`) - Date.parse(`${occ.startDate}T00:00:00Z`)) / 86_400_000));
      const end = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
      return { eventId: occ.id, allDay: true, start: new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10), end };
    }
    const start = new Date(occ.startAtUtc);
    const durationMs = new Date(occ.endAtUtc).getTime() - start.getTime();
    const moved = new Date(y, m - 1, d, start.getHours(), start.getMinutes(), start.getSeconds(), start.getMilliseconds());
    return { eventId: occ.id, allDay: false, start: moved.toISOString(), end: new Date(moved.getTime() + durationMs).toISOString() };
  }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks; // onSelectEvent, onQuickCreate
    this.container = null;
    this._lastRenderKey = "";
  }
  t(key, params) { return this.store?.t?.(key, params) ?? key; }
  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }
  render(state) {
    if (!this.container) return;
    const { currentDate, occurrences, calendars, firstDayOfWeek, selectedOccurrenceId } = state;
    const curr = new Date(currentDate);
    const year = curr.getFullYear();
    const month = curr.getMonth();
    const calMap = new Map(calendars.map(c => [c.id, c]));
    // First day of grid
    const firstDayOfMonth = new Date(year, month, 1);
    const dayOffset = (firstDayOfMonth.getDay() - firstDayOfWeek + 7) % 7;
    const gridStart = new Date(year, month, 1 - dayOffset);
    const activeLang = this.store?.appClient?.tx?.currentLanguage || (typeof document !== "undefined" ? document.documentElement.lang : "en") || "en";
    const baseDays = firstDayOfWeek === 1
      ? [1, 2, 3, 4, 5, 6, 0]
      : [0, 1, 2, 3, 4, 5, 6];
    const weekdays = baseDays.map(d => {
      const sample = new Date(1970, 0, 4 + d, 12, 0, 0);
      return sample.toLocaleDateString(activeLang, { weekday: "short" });
    });
    // Occurrences by local date: a longer one stands on each of its days
    const eventsByDate = new Map();
    const gridFirst = isoLocalDate(gridStart), gridLast = isoLocalDate(new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + 41));
    for (const occ of occurrences) {
      for (const dateKey of eventDays(occ, gridFirst, gridLast)) {
        if (!eventsByDate.has(dateKey)) eventsByDate.set(dateKey, []);
        eventsByDate.get(dateKey).push(occ);
      }
    }
    const toDateKey = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };
    const todayStr = toDateKey(new Date());
    const selectedDateStr = toDateKey(new Date(currentDate));
    const cells = [];
    for (let i = 0; i < 42; i++) {
      const cellDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const cellDateStr = toDateKey(cellDate);
      const isCurrentMonth = cellDate.getMonth() === month;
      const isToday = cellDateStr === todayStr;
      const isSelected = cellDateStr === selectedDateStr;
      const dayEvents = eventsByDate.get(cellDateStr) || [];
      const maxDisplay = 3;
      const displayEvents = dayEvents.slice(0, maxDisplay);
      const overflowCount = dayEvents.length - maxDisplay;
      const chipsHtml = displayEvents.map(evt => {
        const cal = calMap.get(evt.calendarId);
        const color = safeColor(cal?.color);
        const isSelectedEvt = (evt.occurrenceId || evt.id) === selectedOccurrenceId;
        const begins = eventSpan(evt).first === cellDateStr; // the time stands on the first day only
        const timeStr = !evt.allDay && begins ? new Date(evt.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !state.use24h }) : "";
        return `
          <div class="calendar-event-chip ${evt.allDay ? 'all-day' : ''} ${isSelectedEvt ? 'selected' : ''}" 
               data-event-id="${esc(evt.occurrenceId || evt.id)}"
               style="${esc(evt.allDay ? `background-color: ${color}; color: var(--os-on-color);` : `border-inline-start-color: ${color};`)}"
               draggable="true">
            ${!evt.allDay ? `<span class="chip-color-dot" style="background-color: ${esc(color)};"></span>` : ''}
            ${timeStr ? `<span class="chip-time">${esc(timeStr)}</span>` : ''}
            <span class="chip-title" ${evt.title ? "data-i18n-skip" : ""}>${esc(evt.title || this.t("(Untitled)"))}</span>
            ${evt.conference?.joinUrl ? `<i class="bi bi-camera-video-fill" style="font-size:calc(var(--os-text-base) * 0.643); margin-inline-start:auto; opacity:0.85;"></i>` : ''}
          </div>
        `;
      }).join("");
      cells.push(`
        <div class="month-grid-cell ${!isCurrentMonth ? 'other-month' : ''} ${isToday ? 'today' : ''} ${isSelected ? 'selected-day' : ''}" data-date="${cellDateStr}">
          <div class="cell-header">
            <span class="cell-day-num">${cellDate.getDate()}</span>
          </div>
          <div class="cell-events-container">
            ${chipsHtml}
            ${overflowCount > 0 ? `
              <div class="cell-overflow-btn" data-date="${cellDateStr}">+${overflowCount} ${this.store?.appClient?.tx?.t ? this.store.appClient.tx.t("more") : "more"}</div>
            ` : ""}
          </div>
        </div>
      `);
    }
    this.container.innerHTML = `
      <div class="calendar-month-view">
        <div class="month-weekdays-header">
          ${weekdays.map(w => `<div class="month-weekday-col">${w}</div>`).join("")}
        </div>
        <div class="month-grid">
          ${cells.join("")}
        </div>
      </div>
    `;
    this._bindEvents(eventsByDate);
  }
  _bindEvents(eventsByDate) {
    // Click event chip
    this.container.querySelectorAll(".calendar-event-chip").forEach(chip => {
      chip.onclick = (e) => {
        e.stopPropagation();
        const eventId = chip.getAttribute("data-event-id");
        const occ = this.store.state.occurrences.find(o => (o.occurrenceId || o.id) === eventId);
        if (occ && this.callbacks.onSelectEvent) {
          this.callbacks.onSelectEvent(occ);
        }
      };
      // Drag to reschedule
      chip.ondragstart = (e) => {
        const eventId = chip.getAttribute("data-event-id");
        e.dataTransfer.setData("text/plain", eventId);
        this._grabbed = { eventId, day: chip.closest?.(".month-grid-cell")?.getAttribute("data-date") || null };
      };
    });
    // Click cell to quick create
    this.container.querySelectorAll(".month-grid-cell").forEach(cell => {
      cell.onclick = (e) => {
        if (e.target.closest(".calendar-event-chip") || e.target.closest(".cell-overflow-btn")) return;
        const dateStr = cell.getAttribute("data-date");
        if (dateStr && this.callbacks.onQuickCreate) {
          const [y, m, d] = dateStr.split("-").map(Number);
          const startDateObj = new Date(y, m - 1, d, 9, 0, 0);
          const endDateObj = new Date(startDateObj.getTime() + newEventMinutes(this.store.state) * 60_000);
          this.callbacks.onQuickCreate({
            startDate: dateStr,
            endDate: dateStr,
            startAtUtc: startDateObj.toISOString(),
            endAtUtc: endDateObj.toISOString(),
            allDay: false
          });
        }
      };
      // Drop to move event
      cell.ondragover = (e) => e.preventDefault();
      cell.ondrop = async (e) => {
        e.preventDefault();
        const eventId = e.dataTransfer.getData("text/plain");
        const targetDate = cell.getAttribute("data-date");
        const occ = this.store.state.occurrences.find(o => (o.occurrenceId || o.id) === eventId);
        if (!occ || !targetDate) return;
        await moveOccurrence(this.store, occ, CalendarMonthView.movePayload(occ, targetDate, this._grabbed?.eventId === eventId ? this._grabbed.day : null));
      };
    });
    // Overflow popover
    this.container.querySelectorAll(".cell-overflow-btn").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const dateStr = btn.getAttribute("data-date");
        const dayEvents = eventsByDate.get(dateStr) || [];
        this._showOverflowPopover(btn, dateStr, dayEvents);
      };
    });
  }
  _showOverflowPopover(anchorEl, dateStr, dayEvents) {
    const existing = document.querySelector(".calendar-overflow-popover");
    if (existing) existing.remove();
    const rect = anchorEl.getBoundingClientRect();
    const popover = document.createElement("div");
    popover.className = "calendar-overflow-popover";
    popover.style.top = `${rect.bottom + window.scrollY + 4}px`;
    popover.style.left = `${Math.min(window.innerWidth - 240, rect.left + window.scrollX)}px`;
    const calMap = new Map(this.store.state.calendars.map(c => [c.id, c]));
    popover.innerHTML = `
      <div class="popover-header">
        <span>${new Date(`${dateStr}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}</span>
        <button class="icon-btn-sm btn-close-popover">✕</button>
      </div>
      <div class="popover-events-list">
        ${dayEvents.map(evt => {
          const cal = calMap.get(evt.calendarId);
          const color = safeColor(cal?.color);
          const timeStr = !evt.allDay && evt.startAtUtc ? new Date(evt.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !this.store.state.use24h }) : (this.store.t?.("All Day") ?? "All Day");
          return `
            <div class="popover-event-item" data-event-id="${esc(evt.occurrenceId || evt.id)}">
              <span class="chip-color-dot" style="background-color: ${esc(color)};"></span>
              <span class="chip-time">${esc(timeStr)}</span>
              <span class="chip-title" ${evt.title ? "data-i18n-skip" : ""}>${esc(evt.title || this.t("(Untitled)"))}</span>
            </div>
          `;
        }).join("")}
      </div>
    `;
    document.body.appendChild(popover);
    popover.querySelector(".btn-close-popover").onclick = () => popover.remove();
    popover.querySelectorAll(".popover-event-item").forEach(item => {
      item.onclick = () => {
        const eventId = item.getAttribute("data-event-id");
        const occ = dayEvents.find(o => (o.occurrenceId || o.id) === eventId);
        popover.remove();
        if (occ && this.callbacks.onSelectEvent) {
          this.callbacks.onSelectEvent(occ);
        }
      };
    });
    const closeHandler = (e) => {
      if (!popover.contains(e.target) && e.target !== anchorEl) {
        popover.remove();
        document.removeEventListener("pointerdown", closeHandler);
      }
    };
    setTimeout(() => document.addEventListener("pointerdown", closeHandler), 10);
  }
}
