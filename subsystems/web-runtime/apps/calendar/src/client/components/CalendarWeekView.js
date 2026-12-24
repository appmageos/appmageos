import { esc, safeUrl, safeColor } from "../escape.js";
export class CalendarWeekView {
  constructor(store, callbacks = {}, isDayView = false) {
    this.store = store;
    this.callbacks = callbacks; // onSelectEvent, onQuickCreate
    this.isDayView = isDayView;
    this.container = null;
  }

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

    for (const occ of occurrences) {
      if (occ.allDay && occ.startDate) {
        const dateKey = occ.startDate.slice(0, 10);
        if (allDayEventsByDate.has(dateKey)) {
          allDayEventsByDate.get(dateKey).push(occ);
        }
      } else if (occ.startAtUtc) {
        const dateKey = toDateKey(new Date(occ.startAtUtc));
        if (timedEventsByDate.has(dateKey)) {
          timedEventsByDate.get(dateKey).push(occ);
        }
      }
    }

    // 24 Hour Slots
    const hours = Array.from({ length: 24 }, (_, i) => i);

    // Current time indicator calculation
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const nowTopPercent = (nowMinutes / 1440) * 100;

    const activeLang = this.store?.appClient?.tx?.currentLanguage || (typeof document !== "undefined" ? document.documentElement.lang : "en") || "en";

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
                      <div class="allday-event-chip" data-event-id="${esc(e.occurrenceId || e.id)}" style="background-color: ${esc(color)};">
                        ${esc(e.title || "(Untitled)")}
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
                const positionedEvents = this._calculateEventPositions(events);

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
                             style="top: ${esc(evt.topPercent)}%; height: ${esc(evt.heightPercent)}%; left: ${esc(evt.leftPercent)}%; width: ${esc(evt.widthPercent)}%; border-left-color: ${esc(color)};"
                             draggable="true">
                          <div class="event-card-time">${esc(timeStr)}${cal ? ` · <span style="opacity:0.75; font-size:calc(var(--os-text-base) * 0.714); font-weight:500;">${esc(cal.name)}</span>` : ''}</div>
                          <div class="event-card-title">${esc(evt.title || "(Untitled)")}${evt.conference?.joinUrl ? ` <i class="bi bi-camera-video-fill" style="font-size:calc(var(--os-text-base) * 0.714); color:var(--os-accent); margin-inline-start:3px;"></i>` : ''}</div>
                          ${evt.location ? `<div class="event-card-loc">📍 ${esc(evt.location)}</div>` : ''}
                          <div class="event-card-resize-handle"></div>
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

    // Auto-scroll grid to ~8 AM on initial load
    setTimeout(() => {
      const scrollArea = this.container.querySelector("#time-grid-scroll-area");
      if (scrollArea && !this._hasInitialScrolled) {
        scrollArea.scrollTop = 480; // 8:00 AM (8 * 60px)
        this._hasInitialScrolled = true;
      }
    }, 10);

    this._bindEvents();
  }

  _calculateEventPositions(events) {
    if (!events || events.length === 0) return [];

    // Sort by start time, then duration
    const sorted = [...events].sort((a, b) => new Date(a.startAtUtc).getTime() - new Date(b.startAtUtc).getTime());

    // Compute start & duration in minutes
    const mapped = sorted.map(e => {
      const start = new Date(e.startAtUtc);
      const end = new Date(e.endAtUtc);
      const startMin = start.getHours() * 60 + start.getMinutes();
      const endMin = Math.max(startMin + 20, end.getHours() * 60 + end.getMinutes()); // Min 20 mins height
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
        const endDateObj = new Date(startDateObj.getTime() + 3600000);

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
}
