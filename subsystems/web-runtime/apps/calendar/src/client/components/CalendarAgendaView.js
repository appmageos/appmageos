import { answerInvitation } from "../move-event.js";
import { esc, safeUrl, safeColor, followLink } from "../escape.js";
import { asksForAnswer } from "../guest-mail.js";
import { eventDays, eventSpan } from "../dates.js";
export class CalendarAgendaView {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : console); }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks; // onSelectEvent, onQuickCreate
    this.container = null;
  }

  t(key, params) { return this.store?.t?.(key, params) ?? key; }
  mount(parentEl) {
    this.container = parentEl;
    this.render(this.store.state);
  }

  render(state) {
    if (!this.container) return;
    const { occurrences, calendars, use24h, selectedOccurrenceId } = state;
    const calMap = new Map(calendars.map(c => [c.id, c]));

    const activeLang = this.store?.appClient?.tx?.currentLanguage || (typeof document !== "undefined" ? document.documentElement.lang : "en") || "en";
    const t = (k) => (this.store?.appClient?.tx?.t ? this.store.appClient.tx.t(k) : k);

    if (!occurrences || occurrences.length === 0) {
      this.container.innerHTML = `
        <div class="calendar-agenda-empty">
          <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
            <line x1="16" y1="2" x2="16" y2="6"></line>
            <line x1="8" y1="2" x2="8" y2="6"></line>
            <line x1="3" y1="10" x2="21" y2="10"></line>
          </svg>
          <div class="empty-title" data-i18n="No events in this period">${t("No events in this period")}</div>
          <div class="empty-desc" data-i18n="Click &quot;New Event&quot; or click a date to schedule a meeting.">${t('Click "New Event" or click a date to schedule a meeting.')}</div>
        </div>
      `;
      return;
    }

    const toDateKey = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };

    // Group by Date
    const grouped = new Map();
    // From the chosen day on, the 60 days the list was asked for; a longer event stands under each of its days.
    const from = state.currentDate && new Date(state.currentDate);
    const [first, last] = from ? [toDateKey(from), toDateKey(new Date(from.getFullYear(), from.getMonth(), from.getDate() + 60))] : [];
    for (const occ of occurrences) {
      for (const dateKey of eventDays(occ, first, last)) {
        if (!grouped.has(dateKey)) grouped.set(dateKey, []);
        grouped.get(dateKey).push(occ);
      }
    }
    const sections = [...grouped].sort(([a], [b]) => (a < b ? -1 : 1));

    const todayStr = toDateKey(new Date());
    const tomorrowStr = toDateKey(new Date(Date.now() + 86400000));

    const dateSections = [];
    for (const [dateStr, dayEvents] of sections) {
      const [y, m, day] = dateStr.split("-").map(Number);
      const d = new Date(y, m - 1, day);
      let dayTitle = d.toLocaleDateString(activeLang, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
      if (dateStr === todayStr) dayTitle = `${t("Today")} – ${dayTitle}`;
      else if (dateStr === tomorrowStr) dayTitle = `${t("Tomorrow")} – ${dayTitle}`;

      const itemsHtml = dayEvents.map(evt => {
        const cal = calMap.get(evt.calendarId);
        const color = safeColor(cal?.color);
        const isSelected = (evt.occurrenceId || evt.id) === selectedOccurrenceId;

        const time = (value) => new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !use24h });
        const span = eventSpan(evt), begins = span.first === dateStr, ends = span.last === dateStr;
        const timeStr = evt.allDay || (!begins && !ends) ? t("All Day") : `${begins ? time(evt.startAtUtc) : "…"} – ${ends ? time(evt.endAtUtc) : "…"}`;

        const hasRsvp = asksForAnswer(evt);

        return `
          <div class="agenda-event-card ${isSelected ? 'selected' : ''}" data-event-id="${esc(evt.occurrenceId || evt.id)}" style="border-inline-start-color: ${esc(color)};">
            <div class="agenda-card-main">
              <div class="agenda-time-pill">${esc(timeStr)}</div>
              <div class="agenda-event-details">
                <div class="agenda-event-title-row">
                  <span class="agenda-event-title" ${evt.title ? "data-i18n-skip" : ""}>${esc(evt.title || this.t("(Untitled)"))}</span>
                  ${cal ? `<span class="agenda-cal-badge" style="color:${esc(color)}; background:${esc(color)}18;" data-i18n-skip>${esc(cal.name)}</span>` : ''}
                </div>
                <div class="agenda-event-meta">
                  ${evt.location ? `<span><i class="bi bi-geo-alt"></i> <span data-i18n-skip>${esc(evt.location)}</span></span>` : ''}
                  ${evt.organizerEmail ? `<span><i class="bi bi-person"></i> ${esc(evt.organizerName || evt.organizerEmail)}</span>` : ''}
                  ${evt.attendees && evt.attendees.length > 0 ? `<span><i class="bi bi-people"></i> ${esc(this.t("Guests: {count}", { count: evt.attendees.length }))}</span>` : ''}
                </div>
              </div>
            </div>

            <div class="agenda-card-actions">
              ${evt.conference?.joinUrl ? `
                <button type="button" class="btn btn-sm btn-primary agenda-join-btn" data-join-url="${esc(safeUrl(evt.conference.joinUrl))}" title="Join video meeting" data-i18n-title="Join video meeting">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                    <polygon points="23 7 16 12 23 17 23 7"></polygon>
                    <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
                  </svg>
                  <span data-i18n="Join Video">Join Video</span>
                </button>
              ` : ''}

              <!-- RSVP selector -->
              ${hasRsvp ? `
                <div class="agenda-rsvp-group">
                  <button class="rsvp-btn ${evt.userResponse === 'accepted' ? 'active' : ''}" data-action="rsvp-accepted" data-event-id="${esc(evt.id)}" title="Accept invitation" data-i18n-title="Accept invitation" data-i18n="Yes">Yes</button>
                  <button class="rsvp-btn ${evt.userResponse === 'tentative' ? 'active' : ''}" data-action="rsvp-tentative" data-event-id="${esc(evt.id)}" title="Maybe" data-i18n-title="Maybe" data-i18n="Maybe">Maybe</button>
                  <button class="rsvp-btn ${evt.userResponse === 'declined' ? 'active' : ''}" data-action="rsvp-declined" data-event-id="${esc(evt.id)}" title="Decline invitation" data-i18n-title="Decline invitation" data-i18n="No">No</button>
                </div>
              ` : ''}
            </div>
          </div>
        `;
      }).join("");

      dateSections.push(`
        <div class="agenda-day-group">
          <div class="agenda-day-header ${dateStr === todayStr ? 'today' : ''}">
            <span>${esc(dayTitle)}</span>
          </div>
          <div class="agenda-day-events">
            ${itemsHtml}
          </div>
        </div>
      `);
    }

    this.container.innerHTML = `
      <div class="calendar-agenda-view">
        ${dateSections.join("")}
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelectorAll(".agenda-event-card").forEach(card => {
      card.onclick = () => {
        const eventId = card.getAttribute("data-event-id");
        const occ = this.store.state.occurrences.find(o => (o.occurrenceId || o.id) === eventId);
        if (occ && this.callbacks.onSelectEvent) {
          this.callbacks.onSelectEvent(occ);
        }
      };
    });

    // Join video buttons
    this.container.querySelectorAll(".agenda-join-btn").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const url = btn.getAttribute("data-join-url");
        if (url) {
          followLink((method, params) => this.store.rpc(method, params), url, { log: this.log, notice: this.callbacks.onNotice });
        }
      };
    });

    // The gaps between the answers belong to them, not to the card.
    this.container.querySelectorAll(".agenda-rsvp-group").forEach(group => { group.onclick = (e) => e.stopPropagation(); });

    // RSVP buttons
    this.container.querySelectorAll(".rsvp-btn").forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action");
        const eventId = btn.getAttribute("data-event-id");
        const status = action.replace("rsvp-", "");
        await answerInvitation(this.store, this.store.state.occurrences.find((item) => item.id === eventId) || { id: eventId }, status);
      };
    });
  }
}
