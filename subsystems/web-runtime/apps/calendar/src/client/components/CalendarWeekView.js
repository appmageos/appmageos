import { newEventMinutes } from "../CalendarStateStore.js";
import { esc, safeUrl, safeColor } from "../escape.js";
import { dayMinutes, daysBetween, eventDays, eventSpan } from "../dates.js";
import { moveOccurrence } from "../move-event.js";
import { CalendarMonthView } from "./CalendarMonthView.js";
const STEP = 15; // minutes a drag moves by
const toStep = (minutes) => Math.round(minutes / STEP) * STEP;
/** The minute of the day at a height in a day's column. */
const minuteAt = (column, clientY) => { const box = column.getBoundingClientRect(); return Math.max(0, Math.min(1440, ((clientY - box.top) / box.height) * 1440)); };
export class CalendarWeekView {
  /** The timing after a drag from one place of the grid to another ({ day, minute }), by the clock; null when it stays where it was. */
  static dragged(occ, from, to) {
    const days = daysBetween(from.day, to.day), minutes = toStep(to.minute - from.minute);
    if (!days && !minutes) return null;
    const start = new Date(occ.startAtUtc), length = Date.parse(occ.endAtUtc) - start.getTime();
    const moved = new Date(start.getFullYear(), start.getMonth(), start.getDate() + days, start.getHours(), start.getMinutes() + minutes);
    return { eventId: occ.id, allDay: false, start: moved.toISOString(), end: new Date(moved.getTime() + length).toISOString() };
  }
  /** The timing with the end pulled to a minute of its last day; at least one step long. Null when the end stays. */
  static resized(occ, day, minute) {
    const [y, m, d] = day.split("-").map(Number), start = Date.parse(occ.startAtUtc);
    let end = new Date(y, m - 1, d, 0, toStep(minute)).getTime();
    if (end < start + STEP * 60_000) end = start + STEP * 60_000;
    return end === Date.parse(occ.endAtUtc) ? null : { eventId: occ.id, allDay: false, start: occ.startAtUtc, end: new Date(end).toISOString() };
  }
  constructor(store, callbacks = {}, isDayView = false) {
    this.store = store;
    this.callbacks = callbacks; // onSelectEvent, onQuickCreate
    this.isDayView = isDayView;
    this.container = null;
  }

  t(key, params) { return this.store?.t?.(key, params) ?? key; }
  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const { currentDate, occurrences, calendars, firstDayOfWeek, selectedOccurrenceId, use24h } = state;

    const calMap = new Map(calendars.map(c => [c.id, c]));
    const curr = new Date(currentDate);

    // Calculate columns (1 for Day View, 7 for Week View)
    const days = [];
    if (this.isDayView) {
      days.push(new Date(curr.getFullYear(), curr.getMonth(), curr.getDate()));
    } else {
      const dayOffset = (curr.getDay() - firstDayOfWeek + 7) % 7;
      const startOfWeek = new Date(curr.getFullYear(), curr.getMonth(), curr.getDate() - dayOffset);
      for (let i = 0; i < 7; i++) {
        days.push(new Date(startOfWeek.getFullYear(), startOfWeek.getMonth(), startOfWeek.getDate() + i));
      }
    }

    const toDateKey = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };

    const todayStr = toDateKey(new Date());

    // Separate all-day events vs timed events
    const allDayEventsByDate = new Map();
    const timedEventsByDate = new Map();

    for (const d of days) {
      const dateKey = toDateKey(d);
      allDayEventsByDate.set(dateKey, []);
      timedEventsByDate.set(dateKey, []);
    }

    // A longer event stands on each of its days: a whole day or more in the strip above, a night in both columns.
    const first = toDateKey(days[0]), last = toDateKey(days.at(-1));
    for (const occ of occurrences) {
      const long = occ.allDay || Date.parse(occ.endAtUtc) - Date.parse(occ.startAtUtc) >= 86_400_000;
      for (const day of eventDays(occ, first, last)) (long ? allDayEventsByDate : timedEventsByDate).get(day).push(occ);
    }

    // 24 Hour Slots
    const hours = Array.from({ length: 24 }, (_, i) => i);

    // Current time indicator calculation
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const nowTopPercent = (nowMinutes / 1440) * 100;

    const activeLang = this.store?.appClient?.tx?.currentLanguage || (typeof document !== "undefined" ? document.documentElement.lang : "en") || "en";

    const scrolledTo = this._hasInitialScrolled ? this.container.querySelector("#time-grid-scroll-area")?.scrollTop : null;
    this.container.innerHTML = `
      <div class="calendar-time-grid-view ${this.isDayView ? 'day-mode' : 'week-mode'}">
        <!-- Header: Weekdays / Dates -->
        <div class="time-grid-header-row">
          <div class="time-gutter-header"></div>
          ${days.map(d => {
            const dateStr = toDateKey(d);
            const isToday = dateStr === todayStr;
            const weekday = d.toLocaleDateString(activeLang, { weekday: "short" });
            const dayNum = d.getDate();
            return `
              <div class="time-grid-day-header ${isToday ? 'today' : ''}" data-date="${dateStr}">
                <span class="header-weekday">${weekday}</span>
                <span class="header-day-num ${isToday ? 'today-pill' : ''}">${dayNum}</span>
              </div>
            `;
          }).join("")}
        </div>

        <!-- All-Day Strip -->
        <div class="time-grid-allday-row">
          <div class="time-gutter-label" data-i18n="All-Day">${this.store?.appClient?.tx?.t ? this.store.appClient.tx.t("All-Day") : "All-Day"}</div>
          <div class="time-grid-allday-cols">
            ${days.map(d => {
              const dateStr = toDateKey(d);
              const events = allDayEventsByDate.get(dateStr) || [];
              return `
                <div class="allday-day-col" data-date="${dateStr}">
                  ${events.map(e => {
                    const cal = calMap.get(e.calendarId);
                    const color = safeColor(cal?.color);
                    return `
                      <div class="allday-event-chip" draggable="true" data-event-id="${esc(e.occurrenceId || e.id)}" style="background-color: ${esc(color)};">
                        ${!e.allDay && eventSpan(e).first === dateStr ? `${esc(new Date(e.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !use24h }))} ` : ""}<span ${e.title ? "data-i18n-skip" : ""}>${esc(e.title || this.t("(Untitled)"))}</span>
                      </div>
                    `;
                  }).join("")}
                </div>
              `;
            }).join("")}
          </div>
        </div>

        <!-- Scrollable 24-hour Grid -->
        <div class="time-grid-scroll-area" id="time-grid-scroll-area">
          <div class="time-grid-body">
            <!-- Hour Gutter -->
            <div class="time-grid-gutter">
              ${hours.map(h => {
                const label = use24h ? `${String(h).padStart(2, '0')}:00` : (h === 0 ? "12 AM" : h < 12 ? `${h} AM` : h === 12 ? "12 PM" : `${h - 12} PM`);
                return `<div class="hour-slot-label"><span>${esc(label)}</span></div>`;
              }).join("")}
            </div>

            <!-- Day Columns -->
            <div class="time-grid-columns">
              ${days.map(d => {
                const dateStr = toDateKey(d);
                const isToday = dateStr === todayStr;
                const events = timedEventsByDate.get(dateStr) || [];
                const positionedEvents = this._calculateEventPositions(events, dateStr);

                return `
                  <div class="time-grid-day-column ${isToday ? 'today' : ''}" data-date="${dateStr}">
                    ${hours.map(h => `<div class="hour-grid-line" data-hour="${esc(h)}"></div>`).join("")}
                    ${isToday ? `<div class="current-time-line" style="top: ${nowTopPercent}%;"></div>` : ''}

                    <!-- Event Cards -->
                    ${positionedEvents.map(evt => {
                      const cal = calMap.get(evt.calendarId);
                      const color = safeColor(cal?.color);
                      const isSelected = (evt.occurrenceId || evt.id) === selectedOccurrenceId;
                      const timeStr = new Date(evt.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !use24h });

                      return `
                        <div class="time-grid-event-card ${isSelected ? 'selected' : ''}" 
                             data-event-id="${esc(evt.occurrenceId || evt.id)}"
                             style="top: ${esc(evt.topPercent)}%; height: ${esc(evt.heightPercent)}%; inset-inline-start: ${esc(evt.leftPercent)}%; width: ${esc(evt.widthPercent)}%; border-inline-start-color: ${esc(color)};"
                             draggable="true">
                          <div class="event-card-time">${esc(timeStr)}${cal ? ` · <span style="opacity:0.75; font-size:calc(var(--os-text-base) * 0.714); font-weight:500;" data-i18n-skip>${esc(cal.name)}</span>` : ''}</div>
                          <div class="event-card-title"><span ${evt.title ? "data-i18n-skip" : ""}>${esc(evt.title || this.t("(Untitled)"))}</span>${evt.conference?.joinUrl ? ` <i class="bi bi-camera-video-fill" style="font-size:calc(var(--os-text-base) * 0.714); color:var(--os-accent); margin-inline-start:3px;"></i>` : ''}</div>
                          ${evt.location ? `<div class="event-card-loc">📍 <span data-i18n-skip>${esc(evt.location)}</span></div>` : ''}
                          ${eventSpan(evt).last === dateStr ? `<div class="event-card-resize-handle"></div>` : ""}
                        </div>
                      `;
                    }).join("")}
                  </div>
                `;
              }).join("")}
            </div>
          </div>
        </div>
      </div>
    `;

    // The grid opens at 8 in the morning, and each redraw keeps the place it was scrolled to.
    if (scrolledTo !== null && scrolledTo !== undefined) this.container.querySelector("#time-grid-scroll-area").scrollTop = scrolledTo;
    else setTimeout(() => {
      const scrollArea = this.container.querySelector("#time-grid-scroll-area");
      if (scrollArea && !this._hasInitialScrolled) {
        scrollArea.scrollTop = 480; // 8:00 AM (8 * 60px)
        this._hasInitialScrolled = true;
      }
    }, 10);

    this._bindEvents();
  }

  _calculateEventPositions(events, day) {
    if (!events || events.length === 0) return [];

    // Sort by start time, then duration
    const sorted = [...events].sort((a, b) => new Date(a.startAtUtc).getTime() - new Date(b.startAtUtc).getTime());

    // Compute start & duration in minutes
    const mapped = sorted.map(e => {
      const part = dayMinutes(e, day);
      const startMin = part.start;
      const endMin = Math.max(startMin + 20, part.end); // Min 20 mins height
      const durMin = endMin - startMin;

      return {
        ...e,
        startMin,
        endMin,
        topPercent: (startMin / 1440) * 100,
        heightPercent: Math.max(1.5, (durMin / 1440) * 100),
        colIndex: 0,
        totalCols: 1
      };
    });

    // Overlap clustering algorithm
    for (let i = 0; i < mapped.length; i++) {
      const current = mapped[i];
      const overlapping = mapped.filter((other, idx) =>
        idx !== i && other.startMin < current.endMin && other.endMin > current.startMin
      );

      if (overlapping.length > 0) {
        const cluster = [current, ...overlapping].sort((a, b) => a.startMin - b.startMin);
        const assignedCols = new Set();

        cluster.forEach((item, cIdx) => {
          item.colIndex = cIdx;
          item.totalCols = Math.max(item.totalCols, cluster.length);
        });
      }
    }

    return mapped.map(item => ({
      ...item,
      leftPercent: (item.colIndex / item.totalCols) * 98,
      widthPercent: (1 / item.totalCols) * 96
    }));
  }

  _bindEvents() {
    // Click event card
    this.container.querySelectorAll(".time-grid-event-card, .allday-event-chip").forEach(card => {
      card.onclick = (e) => {
        e.stopPropagation();
        const eventId = card.getAttribute("data-event-id");
        const occ = this.store.state.occurrences.find(o => (o.occurrenceId || o.id) === eventId);
        if (occ && this.callbacks.onSelectEvent) {
          this.callbacks.onSelectEvent(occ);
        }
      };
    });

    this._bindDragging();
    // Click slot to create event
    this.container.querySelectorAll(".time-grid-day-column").forEach(col => {
      col.onclick = (e) => {
        if (e.target.closest(".time-grid-event-card")) return;
        const rect = col.getBoundingClientRect();
        const clickY = Math.max(0, Math.min(rect.height - 1, e.clientY - rect.top));
        const totalHeight = rect.height;
        const minutes = Math.floor((clickY / totalHeight) * 1440);
        const roundedHours = Math.floor(minutes / 60);
        const roundedMins = Math.floor((minutes % 60) / 15) * 15;

        const dateStr = col.getAttribute("data-date");
        const [y, m, d] = dateStr.split("-").map(Number);
        const startDateObj = new Date(y, m - 1, d, roundedHours, roundedMins, 0);
        const endDateObj = new Date(startDateObj.getTime() + newEventMinutes(this.store.state) * 60_000);

        if (this.callbacks.onQuickCreate) {
          this.callbacks.onQuickCreate({
            startDate: dateStr,
            endDate: dateStr,
            startAtUtc: startDateObj.toISOString(),
            endAtUtc: endDateObj.toISOString(),
            allDay: false
          });
        }
      };
    });
  }

  /** Events move between days and hours, days in the strip above between days; the lower edge of an event moves its end. */
  _bindDragging() {
    const find = (id) => this.store.state.occurrences.find((occ) => (occ.occurrenceId || occ.id) === id);
    const dayOf = (element) => element.getAttribute("data-date");
    const accept = (selector, kind, drop) => this.container.querySelectorAll(selector).forEach((column) => {
      column.ondragover = (event) => { if (this._grabbed?.kind === kind) event.preventDefault(); };
      column.ondrop = (event) => {
        const grabbed = this._grabbed, occ = grabbed?.kind === kind ? find(grabbed.id) : null;
        this._grabbed = null;
        if (!occ) return;
        event.preventDefault();
        const timing = drop(occ, grabbed, column, event);
        if (timing) void moveOccurrence(this.store, occ, timing);
      };
    });
    const grab = (selector, kind, column) => this.container.querySelectorAll(selector).forEach((card) => {
      card.ondragstart = (event) => {
        const from = card.closest(column), id = card.getAttribute("data-event-id");
        event.dataTransfer.setData("text/plain", id);
        this._grabbed = { kind, id, day: dayOf(from), minute: kind === "timed" ? minuteAt(from, event.clientY) : 0 };
      };
      card.ondragend = () => { this._grabbed = null; };
    });
    grab(".time-grid-event-card", "timed", ".time-grid-day-column");
    grab(".allday-event-chip", "day", ".allday-day-col");
    accept(".time-grid-day-column", "timed", (occ, from, column, event) => CalendarWeekView.dragged(occ, from, { day: dayOf(column), minute: minuteAt(column, event.clientY) }));
    accept(".allday-day-col", "day", (occ, from, column) => (dayOf(column) === from.day ? null : CalendarMonthView.movePayload(occ, dayOf(column), from.day)));

    this.container.querySelectorAll(".event-card-resize-handle").forEach((handle) => {
      const card = handle.closest(".time-grid-event-card"), column = card.closest(".time-grid-day-column");
      handle.onclick = (event) => event.stopPropagation(); // neither opens the event nor makes one
      handle.onpointerdown = (event) => {
        const occ = find(card.getAttribute("data-event-id"));
        if (!occ || event.button > 0) return;
        event.stopPropagation();
        card.setAttribute("draggable", "false"); // the edge moves the end, not the event
        handle.setPointerCapture(event.pointerId);
        const height = card.style.height, top = dayMinutes(occ, dayOf(column)).start;
        const finish = (timing) => {
          handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
          card.setAttribute("draggable", "true");
          card.style.height = height; // the calendar redraws it once the change is saved
          if (timing) void moveOccurrence(this.store, occ, timing, { resize: true });
        };
        handle.onpointermove = (move) => { card.style.height = `${(Math.max(STEP, toStep(minuteAt(column, move.clientY)) - top) / 1440) * 100}%`; };
        handle.onpointerup = (up) => finish(CalendarWeekView.resized(occ, dayOf(column), minuteAt(column, up.clientY)));
        handle.onpointercancel = () => finish(null);
      };
    });
  }
}
