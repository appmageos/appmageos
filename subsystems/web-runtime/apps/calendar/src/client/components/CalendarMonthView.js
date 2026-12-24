import { esc, safeUrl, safeColor } from "../escape.js";
import { appDialogs } from "@appmage/app-sdk/component";
import { RecurringEditScopeDialog } from "./RecurringEditScopeDialog.js";
export class CalendarMonthView {
  /**
   * The timing for dropping an occurrence on a day (docs/usage.md, Repeating events: drag). A timed event keeps its local time of
   * day and length; an all-day event keeps its length in days. Dates in the grid are local, so the time is set in local time.
   */
  static movePayload(occ, targetDate) {
    const [y, m, d] = String(targetDate).split("-").map(Number);
    if (occ.allDay) {
      const days = Math.max(0, Math.round((Date.parse(`${occ.endDate || occ.startDate}T00:00:00Z`) - Date.parse(`${occ.startDate}T00:00:00Z`)) / 86_400_000));
      const end = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
      return { eventId: occ.id, allDay: true, start: targetDate, end };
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
    const gridStart = new Date(firstDayOfMonth.getTime() - (dayOffset * 24 * 60 * 60 * 1000));
    gridStart.setHours(0, 0, 0, 0);
    const activeLang = this.store?.appClient?.tx?.currentLanguage || (typeof document !== "undefined" ? document.documentElement.lang : "en") || "en";
    const baseDays = firstDayOfWeek === 1
      ? [1, 2, 3, 4, 5, 6, 0]
      : [0, 1, 2, 3, 4, 5, 6];
    const weekdays = baseDays.map(d => {
      const sample = new Date(1970, 0, 4 + d, 12, 0, 0);
      return sample.toLocaleDateString(activeLang, { weekday: "short" });
    });
    // Group occurrences by local date YYYY-MM-DD
    const eventsByDate = new Map();
    for (const occ of occurrences) {
      let dateKey = null;
      if (occ.allDay && occ.startDate) {
        dateKey = occ.startDate.slice(0, 10);
      } else if (occ.startAtUtc) {
        const d = new Date(occ.startAtUtc);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        dateKey = `${y}-${m}-${day}`;
      }
      if (!dateKey) continue;
      if (!eventsByDate.has(dateKey)) eventsByDate.set(dateKey, []);
      eventsByDate.get(dateKey).push(occ);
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
      const cellDate = new Date(gridStart.getTime() + (i * 24 * 60 * 60 * 1000));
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
        const timeStr = !evt.allDay && evt.startAtUtc ? new Date(evt.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !state.use24h }) : "";
        return `
          <div class="calendar-event-chip ${evt.allDay ? 'all-day' : ''} ${isSelectedEvt ? 'selected' : ''}" 
               data-event-id="${esc(evt.occurrenceId || evt.id)}"
               style="${esc(evt.allDay ? `background-color: ${color}; color: var(--os-on-color);` : `border-left-color: ${color};`)}"
               draggable="true">
            ${!evt.allDay ? `<span class="chip-color-dot" style="background-color: ${esc(color)};"></span>` : ''}
            ${timeStr ? `<span class="chip-time">${esc(timeStr)}</span>` : ''}
            <span class="chip-title">${esc(evt.title || "(Untitled)")}</span>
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
          const endDateObj = new Date(y, m - 1, d, 10, 0, 0);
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

        const cal = this.store.state.calendars.find(c => c.id === occ.calendarId);
        const isRemote = cal?.providerType !== "local";

        const performMove = async (scope, acknowledgeRemoteWrite) => {
          const updatePayload = { ...CalendarMonthView.movePayload(occ, targetDate), scope, acknowledgeRemoteWrite, notifyAttendees: "none" };
          await this.store.run("calendar.event.update", updatePayload);
        };

        const handleScope = async (scope) => {
          if (isRemote) {
            // The OS dialog, awaited (never WebKit's stock confirm). Plain text: the dialog escapes it.
            const ok = await appDialogs.confirm("Move \"{title}\" and sync changes to {calendar}?", {
              title: "Move event",
              vars: { title: occ.title || appDialogs.t("event"), calendar: cal?.name || appDialogs.t("remote calendar") },
              labels: { primary: "Move", secondary: "Cancel" },
            });
            if (!ok) return;
          }
          await performMove(scope, isRemote);
        };

        if (occ.isRecurringMaster || occ.isOccurrence) {
          RecurringEditScopeDialog.show("Move", (scope) => {
            handleScope(scope);
          });
        } else {
          handleScope("event");
        }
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
        <span>${new Date(dateStr).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}</span>
        <button class="icon-btn-sm btn-close-popover">✕</button>
      </div>
      <div class="popover-events-list">
        ${dayEvents.map(evt => {
          const cal = calMap.get(evt.calendarId);
          const color = safeColor(cal?.color);
          const timeStr = !evt.allDay && evt.startAtUtc ? new Date(evt.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "All Day";
          return `
            <div class="popover-event-item" data-event-id="${esc(evt.occurrenceId || evt.id)}">
              <span class="chip-color-dot" style="background-color: ${esc(color)};"></span>
              <span class="chip-time">${esc(timeStr)}</span>
              <span class="chip-title">${esc(evt.title || "(Untitled)")}</span>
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
