import { OsAppShellBase, command, state, escapeHtml, textFieldOf } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
import { waitingToOpenText } from "@appmage/app-sdk/waiting-to-open";
import { CalendarStateStore } from "../CalendarStateStore.js";
import { CalendarSidebar } from "./CalendarSidebar.js";
import { CalendarHeader } from "./CalendarHeader.js";
import { CalendarMonthView } from "./CalendarMonthView.js";
import { CalendarWeekView } from "./CalendarWeekView.js";
import { CalendarDayView } from "./CalendarDayView.js";
import { CalendarAgendaView } from "./CalendarAgendaView.js";
import { EventQuickCreatePopover } from "./EventQuickCreatePopover.js";
import { EventDetailModal } from "./EventDetailModal.js";
import { EventEditorModal } from "./EventEditorModal.js";
import { RecurringEditScopeDialog } from "./RecurringEditScopeDialog.js";
import { CalendarSettingsModal } from "./CalendarSettingsModal.js";
import { IcsImportExportModal, importedText } from "./IcsImportExportModal.js";
import { AddCalendarModal } from "./AddCalendarModal.js";
import { inSeries } from "../dates.js";
import { guestMailOf } from "../guest-mail.js";
import { CalendarModel, NOTIFY, RECURRENCES, SCOPES } from "../CalendarModel.js";
import { CALENDAR_VIEWS, calendarWritable } from "../CalendarStateStore.js";
/**
 * OsCalendarApp
 * Modular Web-Native Unified Calendar application for AppMageOS.
 * Extends OsAppShellBase for complete window chrome, title bar, controls, and desktop integration.
 */
const empty = { type: "object", additionalProperties: false };
const id = { type: "string", maxLength: 128 };
const view = { type: "string", enum: CALENDAR_VIEWS };
// Tens of thousands of events; a message to the service holds 16 MB.
const ICS_MAX = 8_000_000;
const attendee = { type: "object", properties: { email: { type: "string", maxLength: 254 }, displayName: { type: "string", maxLength: 128 } }, required: ["email"], additionalProperties: false };
const eventFields = {
  title: { type: "string", maxLength: 256 }, description: { type: "string", maxLength: 2048 }, location: { type: "string", maxLength: 256 },
  allDay: { type: "boolean" }, start: { type: "string", maxLength: 40 }, end: { type: "string", maxLength: 40 },
  recurrence: { type: "string", enum: RECURRENCES }, repeatEvery: { type: "integer", minimum: 1, maximum: 999 }, repeatUntil: { type: "string", maxLength: 10 }, repeatCount: { type: "integer", minimum: 1, maximum: 999 }, repeatForever: { type: "boolean" }, conferenceUrl: { type: "string", maxLength: 512 }, reminderMinutes: { type: "integer", minimum: 0, maximum: 40320 }, noReminder: { type: "boolean" },
  attendees: { type: "array", maxItems: 20, items: attendee },
  notifyAttendees: { type: "string", enum: NOTIFY }, acknowledgeRemoteWrite: { type: "boolean" }
};
const writeVerify = remote => ({ remote, remoteDeliveryProven: false });

export class OsCalendarApp extends OsAppShellBase {
  calendar_state = state({
    id: "calendar.state",
    description: "Read the bounded Calendar state: view, date, preferences, refresh outcome, sync flags, search summary, selection and calendars. Never includes event titles or details.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  calendar_occurrences = state({
    id: "calendar.occurrences",
    description: "Read a bounded page (at most 50) of the occurrences in the visible range: ids, title, start/end, calendar, whether recurring, attendee count.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 }, offset: { type: "integer", minimum: 0, maximum: 100000 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.occurrences(input));

  calendar_view_set = command({
    id: "calendar.view.set", intents: ["show my calendar by week", "show the month", "switch to the day view", "agenda view"], risk: "local-write", everyday: true,
    description: "Switch between month, week, day and agenda views.",
    inputSchema: { type: "object", properties: { view }, required: ["view"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => ({ passed: this.model.state.activeView === input.view && this.model.state.lastRefresh?.ok === true })
  }, input => this.model.setView(input));

  calendar_date_set = command({
    id: "calendar.date.set", risk: "local-write",
    description: "Jump to a date (YYYY-MM-DD) in the current view.",
    inputSchema: { type: "object", properties: { date: { type: "string", maxLength: 10 } }, required: ["date"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => ({ passed: this.model.isoDate(this.model.state.currentDate) === input.date && this.model.state.lastRefresh?.ok === true })
  }, input => this.model.setDate(input));

  calendar_navigate = command({
    id: "calendar.navigate", risk: "local-write", everyday: true,
    description: "Move the visible range to today, or one step back or forward for the current view.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["today", "previous", "next"] } }, required: ["direction"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: this.model.isoDate(this.model.state.currentDate) === result.date && this.model.state.lastRefresh?.ok === true })
  }, input => this.model.navigate(input));

  calendar_visibility_set = command({
    id: "calendar.visibility.set", risk: "local-write",
    description: "Show or hide one calendar's events in the views (a view preference; nothing is changed in the account).",
    inputSchema: { type: "object", properties: { calendarId: id, visible: { type: "boolean" } }, required: ["calendarId", "visible"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => ({ passed: this.model.state.visibleCalendarIds.has(input.calendarId) === input.visible })
  }, input => this.model.setVisibility(input));

  calendar_search_set = command({
    id: "calendar.search.set", risk: "local-write", everyday: true,
    description: "Search events (up to 128 printable characters; empty clears). Verified against an independent CalendarRpc.searchEvents count.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 } }, required: ["query"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input, result) => {
          if (result?.replaced) return { passed: true }; // somebody typed on: the window shows the newer search
          if (!input.query.trim()) return { passed: this.model.state.searchResults.length === 0 };
          const results = await this.model.rpc("CalendarRpc.searchEvents", { query: input.query, limit: 30 });
          return { passed: (Array.isArray(results) ? results.length : -1) === this.model.state.searchResults.length, count: this.model.state.searchResults.length };
        }
  }, input => this.model.setSearch(input));

  calendar_event_select = command({
    id: "calendar.event.select", intents: ["show me this event in the calendar", "show the event in the calendar window", "go to the event"], risk: "local-write", everyday: true,
    description: "Move to an event's date and select it, by exact event id.",
    inputSchema: { type: "object", properties: { eventId: id }, required: ["eventId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => ({ passed: this.model.state.selectedOccurrenceId === input.eventId || this.model.state.selectedOccurrence?.id === input.eventId })
  }, input => this.model.focusEvent(input));

  calendar_event_read = command({
    id: "calendar.event.read", risk: "read",
    description: "Read one event's bounded detail (title, description up to 1024 characters, location, times, recurrence, attendee response counts without addresses) from the owning service.",
    inputSchema: { type: "object", properties: { eventId: id }, required: ["eventId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input, result) => ({ passed: result.id === input.eventId })
  }, input => this.model.readEvent(input));

  calendar_event_create = command({
    id: "calendar.event.create", risk: "local-write", destinations: { title: "none", description: "none", location: "none", conferenceUrl: "none" },
    description: "Create an event (title, start and end required; ISO date-times, or YYYY-MM-DD with allDay). Defaults to the default calendar. Remote calendars need acknowledgeRemoteWrite; the attendees are mailed an invitation only with notifyAttendees all (default none: no mail, though the event can still appear in their calendar). Confirmed by readback; remote delivery is not proven.",
    inputSchema: { type: "object", properties: { calendarId: id, ...eventFields }, required: ["title", "start", "end"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetchEvent(result.eventId), result.expected), eventId: result.eventId, ...writeVerify(result.remote), syncState: result.syncState })
  }, input => this.model.createEvent(input));

  calendar_event_update = command({
    id: "calendar.event.update", risk: "local-write", destinations: { title: "none", description: "none", location: "none", conferenceUrl: "none" },
    description: "Change fields of one event by exact id (scope: event is one day, named by that day's id; following is that day and all later ones; series is every day). Start and end change together. Only given fields change. calendarId moves an event (or a whole series) of a calendar on this computer to another calendar; one of an online calendar can't be moved. On a remote calendar the attendees are mailed the change only with notifyAttendees all (default none). Confirmed by readback.",
    inputSchema: { type: "object", properties: { eventId: id, scope: { type: "string", enum: SCOPES }, calendarId: id, ...eventFields }, required: ["eventId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.matches(await this.model.fetchEvent(result.eventId), result.expected), eventId: result.eventId, ...writeVerify(result.remote) })
  }, input => this.model.updateEvent(input));

  calendar_event_delete = command({
    id: "calendar.event.delete", risk: "destructive",
    description: "DESTRUCTIVE. Delete one event by exact id (scope: event is one day of a repeating event, named by that day's id; following is that day and all later ones; series is every day). Remote calendars need acknowledgeRemoteWrite; the attendees are mailed only with notifyAttendees all (default none). Confirmed by the service no longer returning the event.",
    inputSchema: { type: "object", properties: { eventId: id, scope: { type: "string", enum: SCOPES }, notifyAttendees: { type: "string", enum: NOTIFY }, acknowledgeRemoteWrite: { type: "boolean" } }, required: ["eventId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: this.model.isGone(await this.model.fetchEvent(result.eventId)), ...writeVerify(result.remote) })
  }, input => this.model.deleteEvent(input));

  calendar_calendar_create = command({
    id: "calendar.calendar.create", destinations: { description: "none" }, risk: "local-write",
    description: "Create a local calendar (name 1-64 printable characters, optional #rrggbb color).",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 64 }, color: { type: "string", maxLength: 7 }, description: { type: "string", maxLength: 256 } }, required: ["name"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const calendars = await this.model.rpc("CalendarRpc.listCalendars", {});
          const found = (Array.isArray(calendars) ? calendars : []).find(item => item.id === result.calendarId);
          return { passed: Boolean(found) && found.name === result.name && found.providerType === "local", calendarId: result.calendarId };
        }
  }, input => this.model.createCalendar(input));

  calendar_calendar_update = command({
    id: "calendar.calendar.update", risk: "local-write", destinations: { name: "none" },
    intents: ["rename a calendar", "give a calendar another color"],
    description: "Change the name or the #rrggbb color of one local calendar by exact id. Calendars of an account are changed there.",
    inputSchema: { type: "object", properties: { calendarId: id, name: { type: "string", maxLength: 64 }, color: { type: "string", maxLength: 7 } }, required: ["calendarId"], additionalProperties: false },
    enabled: () => this.model.ready && this.model.state.calendars.some(item => item.providerType === "local"),
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const calendars = await this.model.rpc("CalendarRpc.listCalendars", {});
          const found = (Array.isArray(calendars) ? calendars : []).find(item => item.id === result.calendarId);
          return { passed: Boolean(found) && ["name", "color"].every(key => result[key] === undefined || found[key] === result[key]) };
        }
  }, input => this.model.updateCalendar(input));

  calendar_calendar_delete = command({
    id: "calendar.calendar.delete", risk: "destructive",
    description: "DESTRUCTIVE. Delete one local calendar and its events by exact id. Remote calendars cannot be deleted here.",
    inputSchema: { type: "object", properties: { calendarId: id }, required: ["calendarId"], additionalProperties: false },
    enabled: () => this.model.ready && this.model.state.calendars.some(item => item.providerType === "local"),
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const calendars = await this.model.rpc("CalendarRpc.listCalendars", {});
          return { passed: !(Array.isArray(calendars) ? calendars : []).some(item => item.id === result.calendarId) };
        }
  }, input => this.model.deleteCalendar(input));

  calendar_ics_import = command({
    id: "calendar.ics.import", risk: "local-write",
    description: "Import an iCalendar document (at most 48000 characters; a longer one opens in Calendar as a file) into a calendar (default calendar if omitted). Remote calendars need acknowledgeRemoteWrite. withoutTime counts events the file gives no day; they are left out. Confirmed by reading each created event back.",
    inputSchema: { type: "object", properties: { icsContent: { type: "string", maxLength: 48000 }, calendarId: id, acknowledgeRemoteWrite: { type: "boolean" } }, required: ["icsContent"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
          const events = await Promise.all(result.eventIds.map(eventId => this.model.fetchEvent(eventId)));
          return { passed: result.count > 0 && events.every(event => event?.id), imported: result.count, ...writeVerify(result.remote) };
        }
  }, input => this.model.importIcs(input));

  calendar_ics_export = command({
    id: "calendar.ics.export", risk: "read", intents: ["give me my calendar as a file", "export my calendar"],
    description: "Export one calendar, one event or all shown calendars as iCalendar text. A long one comes in parts, each a complete file of whole events: call again with fromEvent set to the returned nextEvent until that is null. Read-only; the text contains event details.",
    inputSchema: { type: "object", properties: { calendarId: id, eventId: id, fromEvent: { type: "integer", minimum: 0 } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.content.includes("BEGIN:VCALENDAR"), eventCount: result.eventCount })
  }, input => this.model.exportIcs(input));

  calendar_settings_set = command({
    id: "calendar.settings.set", risk: "local-write",
    description: "Change display preferences: default view, first day of week (0 Sunday, 1 Monday), 24-hour clock, and for new events the default calendar, length (defaultDurationMinutes) and reminder (defaultReminderMinutes before the start, or noDefaultReminder).",
    inputSchema: { type: "object", properties: { view, firstDayOfWeek: { type: "integer", minimum: 0, maximum: 1 }, use24h: { type: "boolean" }, defaultCalendarId: id, defaultDurationMinutes: { type: "integer", minimum: 5, maximum: 720 }, defaultReminderMinutes: { type: "integer", minimum: 0, maximum: 40320 }, noDefaultReminder: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => {
          const state = this.model.state;
          return { passed: (input.view === undefined || state.activeView === input.view) && (input.firstDayOfWeek === undefined || state.firstDayOfWeek === input.firstDayOfWeek) && (input.use24h === undefined || state.use24h === input.use24h) && (input.defaultCalendarId === undefined || this.model.store.getDefaultCalendarId() === input.defaultCalendarId)
            && (input.defaultDurationMinutes === undefined || state.defaultDurationMinutes === input.defaultDurationMinutes) && (input.noDefaultReminder ? state.defaultReminderMinutes === null : input.defaultReminderMinutes === undefined || state.defaultReminderMinutes === input.defaultReminderMinutes) };
        }
  }, input => this.model.setSettings(input));

  calendar_sync_now = command({
    id: "calendar.sync.now", risk: "outward",
    description: "Ask the service to synchronize connected accounts, then re-read calendars and events. Confirms only the local re-read; remote freshness is not proven.",
    inputSchema: empty,
    enabled: () => this.model.ready && !this.model.state.isSyncing,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.refreshOk === true && this.model.state.isSyncing === false, remoteFreshnessProven: false })
  }, () => this.model.syncNow());

  calendar_uploads_retry = command({
    id: "calendar.uploads.retry", risk: "outward",
    description: "Send changes an online calendar refused again: of one event by exact id, or all. Passes only when none of them is refused again.",
    inputSchema: { type: "object", properties: { eventId: id }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.failed === 0, ...result })
  }, input => this.model.retryUploads(input));


  static styles = `${OsAppShellBase.styles}
    .osa-calendar-host {
      display: flex;
      flex-direction: row;
      inline-size: 100%;
      block-size: 100%;
      height: 100%;
      flex: 1 1 0%;
      min-height: 0;
      background: var(--os-surface-0, var(--bs-body-bg, #141418));
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-family: var(--os-font-family, var(--app-font-ui, system-ui, -apple-system, sans-serif));
      overflow: hidden;
      position: relative;
    }
    .calendar-waiting { position: absolute; inset: 0; z-index: 60; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px;
      text-align: center; background: var(--os-surface-0); color: var(--os-text-primary); }
    .calendar-waiting[hidden] { display: none; }
    .calendar-waiting h2 { margin: 0; font-size: var(--os-text-lg); }
    .calendar-waiting p { margin: 0; max-inline-size: 46ch; color: var(--os-text-secondary); }
    /* Left Sidebar */
    .calendar-sidebar-pane {
      inline-size: 240px;
      min-inline-size: 220px;
      max-inline-size: 280px;
      height: 100%;
      background: var(--os-surface-1, var(--bs-tertiary-bg, #1a1a20));
      border-inline-end: 1px solid var(--os-border-color, var(--bs-border-color, rgba(255, 255, 255, 0.08)));
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      flex-shrink: 0;
    }
    /* Main Area: Header + Dynamic View */
    .calendar-main-pane {
      flex: 1 1 0%;
      min-inline-size: 0;
      height: 100%;
      display: flex;
      flex-direction: column;
      background: var(--os-surface-0, var(--bs-body-bg, #141418));
      overflow: hidden;
      position: relative;
    }
    /* The header moved into the title bar; this pane only holds the search results,
       which float under the bar at the end side while a search is active. */
    .calendar-header-pane { position: relative; block-size: 0; flex-shrink: 0; z-index: 40; }
    .calendar-search-dropdown {
      position: absolute; inset-block-start: 8px; inset-inline-end: 12px;
      inline-size: min(360px, calc(100% - 24px)); max-block-size: min(60vh, 420px); overflow: auto;
      flex-direction: column; gap: 2px; padding: 6px;
      background: var(--os-surface-2, var(--bs-tertiary-bg)); color: var(--os-text-primary);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08)); border-radius: var(--os-radius-md);
      box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.35));
      animation: calendar-results-in var(--os-motion-duration-fast, 150ms) var(--os-motion-easing-standard);
    }
    @keyframes calendar-results-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
    .calendar-search-dropdown .search-result-item {
      display: flex; align-items: center; gap: 10px; inline-size: 100%; padding: 8px 10px; border: 0; border-radius: var(--os-radius-sm);
      background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    @media (hover: hover) { .calendar-search-dropdown .search-result-item:hover { background: var(--os-hover-bg); } }
    .calendar-search-dropdown .search-result-item:active { transform: scale(.98); }
    .calendar-search-dropdown .search-result-item:focus-visible { outline: 2px solid var(--os-accent); outline-offset: -2px; }
    .calendar-search-dropdown .search-res-color { inline-size: 10px; block-size: 10px; border-radius: var(--os-radius-pill, 999px); flex: 0 0 auto; }
    .calendar-search-dropdown .search-res-info { display: flex; flex-direction: column; min-inline-size: 0; }
    .calendar-search-dropdown .search-res-title { font-size: var(--os-text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .calendar-search-dropdown .search-res-date, .calendar-search-dropdown .search-res-empty { font-size: var(--os-text-xs); color: var(--os-text-muted, #94a3b8); }
    .calendar-search-dropdown .search-res-empty { padding: 12px; text-align: center; }
    .calendar-search-list { display: flex; flex-direction: column; gap: 2px; }
    .calendar-search-dropdown .search-result-item[aria-selected="true"] { background: var(--os-hover-bg); outline: 2px solid var(--os-accent); outline-offset: -2px; }
    .calendar-search-dropdown .search-res-retry { align-self: center; margin-block-end: 8px; padding: 6px 14px; border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12)); border-radius: var(--os-radius-sm); background: transparent; color: inherit; font: inherit; font-size: var(--os-text-sm); cursor: pointer; }
    @media (hover: hover) { .calendar-search-dropdown .search-res-retry:hover { background: var(--os-hover-bg); } }
    .calendar-search-dropdown .search-res-retry:active { transform: scale(.98); }
    .calendar-search-dropdown .search-res-retry:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 2px; }
    .calendar-search-said { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    @media (prefers-reduced-motion: reduce) { .calendar-search-dropdown { animation: none; } .calendar-search-dropdown .search-result-item { transition: none; } }
    .calendar-view-container {
      flex: 1 1 0%;
      min-height: 0;
      height: 100%;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      position: relative;
    }
  `;
  static VIEW_LABELS = Object.freeze({ month: "Month", week: "Week", day: "Day", agenda: "Agenda" });
  static VIEW_ICONS = Object.freeze({ month: "calendar3", week: "calendar-week", day: "calendar-day", agenda: "list-ul" });

  /** Today, Previous/Next, the period, search, the view and Sync, each a calendar command. */
  titlebarSpec() {
    const state = () => this.store?.state || {};
    const views = CALENDAR_VIEWS.filter(view => OsCalendarApp.VIEW_LABELS[view]);
    return {
      title: { text: () => (state().currentDate && this.header ? this.header._formatHeaderTitle(state().currentDate, state().activeView) : "Calendar") },
      leading: [
        { id: "calendar.today", kind: "button", command: "calendar.navigate", input: { direction: "today" }, icon: "calendar-event", label: "Today", showLabel: true, priority: 70 },
        { id: "calendar.previous", kind: "button", command: "calendar.navigate", input: { direction: "previous" }, icon: "chevron-left", mirror: true, label: "Previous", priority: 95 },
        { id: "calendar.next", kind: "button", command: "calendar.navigate", input: { direction: "next" }, icon: "chevron-right", mirror: true, label: "Next", priority: 95 }
      ],
      center: { id: "calendar.search.set", kind: "search", command: "calendar.search.set", param: "query", placeholder: "Search events...", shortcut: "Ctrl+F",
        priority: 88, minWidth: 140, maxWidth: 280, debounceMs: 150, value: () => state().searchQuery || "" },
      trailing: [
        { id: "calendar.view", kind: "menu", icon: () => OsCalendarApp.VIEW_ICONS[state().activeView] || "calendar3", label: () => OsCalendarApp.VIEW_LABELS[state().activeView] || "View",
          showLabel: true, priority: 85,
          items: views.map(view => ({ id: view, command: "calendar.view.set", input: { view }, label: OsCalendarApp.VIEW_LABELS[view], icon: OsCalendarApp.VIEW_ICONS[view],
            checked: () => state().activeView === view })) },
        { id: "calendar.sync.now", kind: "button", command: "calendar.sync.now", icon: () => (state().isSyncing ? "arrow-repeat" : "arrow-clockwise"), label: "Sync now", priority: 60 }
      ]
    };
  }

  constructor(config = {}) {
    super({
      appId: "org.appmage.Calendar",
      title: "Calendar",
      tabsEnabled: false,
      titlebar: (app) => app.titlebarSpec(),
      menuEnabled: true,
      ...config
    });
    this.store = config.store || new CalendarStateStore(this.appClient);
    this.model = new CalendarModel({ store: this.store, isLive: () => !this.destroyed });
    this.store.importFile = (input) => this.model.importIcs(input); // a whole file, more than a command's input holds
    this.sidebar = null;
    this.header = null;
    this.activeViewComponent = null;
    this._undoTimeout = null;
    this.destroyed = false;
    this.applyStyles("OsCalendarApp-style", this.constructor.styles);
  }
  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Calendar"));
    // Workspace Container mounted directly inside OsAppShellBase
    const workspace = this.el("div", "osa-calendar-host");
    this.workspaceHost.appendChild(workspace);
    workspace.innerHTML = `
      <div class="calendar-sidebar-pane" id="calendar-sidebar-pane" data-os-adaptive="sidebar"></div>
      <div class="calendar-main-pane">
        <div class="calendar-header-pane" id="calendar-header-pane"></div>
        <div class="calendar-view-container" id="calendar-view-container"></div>
      </div>
      <div class="calendar-waiting" id="calendar-waiting" role="status" hidden></div>
      <div class="calendar-toast-container" id="calendar-toast-container"></div>
    `;
    const sidebarPane = workspace.querySelector("#calendar-sidebar-pane");
    const headerPane = workspace.querySelector("#calendar-header-pane");
    const viewContainer = workspace.querySelector("#calendar-view-container");
    // Store, model and component fields exist before any view, dialog or menu item: every action runs the same commands an agent does.
    this.commands = this.applicationContract;
    this.store.setExecutor((id, input) => this.executeCommand(id, input));
    this.setMenuModel(this._buildMenuModel());
    // Initialize sub-components
    this.sidebar = new CalendarSidebar(
      this.store,
      () => this._openEventEditor(),
      () => this._openAddCalendarModal(),
      (calendarId) => this._openCalendarSettingsOf(calendarId)
    );
    this.sidebar.mount(sidebarPane);
    this.header = new CalendarHeader(this.store);
    this.header.mount(headerPane);
    // Subscribe to store state
    this.store.subscribe((state) => {
      this.sidebar.render(state);
      this.header.render(state);
      this.titlebar?.sync();
      this._renderActiveView(state, viewContainer);
      this._renderWaiting(workspace.querySelector("#calendar-waiting"), state.waiting);
      // A failed action is shown, never only logged (docs/usage.md, Saving and errors).
      if (state.error && state.errorAt !== this._shownErrorAt) {
        this._shownErrorAt = state.errorAt;
        this._showToast(this.t("Something went wrong: {reason}", { reason: state.error }), null, { translated: true });
      }
    });
    await this.store.init();
    this._setupKeyboardShortcuts();
    const file = this.launchIntent.file;
    if (file) void this.openCalendarFile(file);
    else if (this.launchParameter("tab") === "quickCreate") void this.store.opened().then(() => this._openEventEditor({ title: "", attendees: [] }));
    // Support deep-linking via app:open-tab socket events
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openTabSocket = socket;
      this._openTabHandler = async (data) => {
        await this.store.opened();
        if (data?.appId === "org.appmage.Calendar") {
          if (data.filePath) await this.openCalendarFile(data.filePath);
          if (data.tab === "quickCreate" || data.createEvent || data.newEvent) {
            this._openEventEditor({
              title: data.title || data.summary || "",
              attendees: data.attendees || []
            });
          }
        }
      };
      socket.on("app:open-tab", this._openTabHandler);
    }
    // Immediately dismiss the GTK "Opening application..." shell loader overlay
    try {
      window.webkit?.messageHandlers?.loader?.postMessage(JSON.stringify({ action: "hide" }));
    } catch {}
  }
  /** An .ics file opened with Calendar (docs/usage.md, "iCalendar (.ics) trust rules"). */
  async openCalendarFile(filePath) {
    if (!/\.(?:ics|ical)$/iu.test(filePath) || (filePath === this._openedFile?.path && Date.now() - this._openedFile.at < 5000)) return;   // a fresh window can be told twice
    this._openedFile = { path: filePath, at: Date.now() };
    try {
      await this.store.opened();
      const res = await this.rpc("FileManagerRpc.readFile", { filePath });
      if (res?.content?.length > ICS_MAX) this._showToast("This calendar file is too large to import. Nothing was imported.");
      else if (res?.content) {
        // TASK-301: Opening a local ICS file must never silently upload to a remote account.
        // Target local writable calendar with acknowledgeRemoteWrite: false, or prompt via IcsImportExportModal if none exists.
        const localCal = this.store.state.calendars.find(c => c.providerType === "local" && calendarWritable(c));
        if (localCal) {
          const imported = await this.store.importFile({
            icsContent: res.content,
            calendarId: localCal.id,
            acknowledgeRemoteWrite: false
          });
          this._showToast(importedText(imported, (key, params) => this.t(key, params)), null, { translated: true });
        } else {
          IcsImportExportModal.show(this.store, () => this._showToast("Calendar file (.ics) imported successfully"), res.content);
        }
      }
    } catch (e) {
      this.log.error("Failed to import .ics on launch:", e);
      this._showToast("The calendar file couldn't be imported.");
    }
  }
  /** Covers the window while the events can't be read, with the reason; empty otherwise. */
  _renderWaiting(host, waiting) {
    const { title, lines } = waiting ? waitingToOpenText(waiting, (key, values) => this.t(key, values)) : { lines: [] };
    host.hidden = !waiting;
    host.innerHTML = waiting ? `<h2>${escapeHtml(title)}</h2>${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("")}` : "";
  }
  _renderActiveView(state, viewContainer) {
    const { activeView } = state;
    if (this._currentRenderedView !== activeView || !this.activeViewComponent) {
      viewContainer.innerHTML = "";
      this._currentRenderedView = activeView;
      const callbacks = {
        onSelectEvent: (occ) => this._openEventDetail(occ),
        onNotice: (text) => this._showToast(text),
        onQuickCreate: (initialData) => {
          EventQuickCreatePopover.show(initialData, this.store, (data) => this._openEventEditor(data));
        }
      };
      if (activeView === "month") {
        this.activeViewComponent = new CalendarMonthView(this.store, callbacks);
      } else if (activeView === "week") {
        this.activeViewComponent = new CalendarWeekView(this.store, callbacks, false);
      } else if (activeView === "day") {
        this.activeViewComponent = new CalendarDayView(this.store, callbacks);
      } else if (activeView === "agenda") {
        this.activeViewComponent = new CalendarAgendaView(this.store, callbacks);
      }
      this.activeViewComponent.mount(viewContainer);
    } else {
      this.activeViewComponent.render(state);
    }
  }
  _openEventDetail(occurrence) {
    EventDetailModal.show(occurrence, this.store, {
      onEditEvent: (occ) => {
        if (inSeries(occ)) {
          RecurringEditScopeDialog.show("Edit", async (scope) => {
            // For more than this day the editor shows the series, not what only this day has.
            const series = occ.isException && scope !== "event" ? await this.model.fetchEvent(occ.masterEventId).catch(() => null) : null;
            const { title, description, location, conference, attendees, reminders, recurrence } = series || {};
            this._openEventEditor({ ...occ, ...(series ? { title, description, location, conference, attendees, reminders, recurrence } : {}), recurringScope: scope });
          });
        } else {
          this._openEventEditor(occ);
        }
      },
      onDeleteRecurring: (occ) => {
        RecurringEditScopeDialog.show("Delete", async (scope) => {
          const notify = await this._askGuestMail(occ);
          if (notify) await this._deleteEvent(occ, scope, notify);
        });
      },
      onDelete: (occ) => this._confirmDelete(occ),
      onNotice: (text) => this._showToast(text)
    });
  }
  /** Delete asks first and names the event (docs/usage.md, Delete). There is no Undo, so none is offered. */
  async _confirmDelete(occ) {
    if (guestMailOf(this.store.state.calendars, occ)) {
      const notify = await this._askGuestMail(occ);
      if (notify) await this._deleteEvent(occ, undefined, notify);
      return Boolean(notify);
    }
    const ok = await appDialogs.confirm("Delete \"{title}\"?", {
      title: "Delete event",
      vars: { title: occ.title || appDialogs.t("event") },
      labels: { primary: "Delete", secondary: "Cancel" },
    });
    if (ok) await this._deleteEvent(occ);
    return ok;
  }
  /** How the guests of a deleted event hear of it: "all" or "none"; null when the person cancels. Asks only when there are guests to mail. */
  async _askGuestMail(occ) {
    const notices = guestMailOf(this.store.state.calendars, occ);
    if (!notices) return "none";
    const answer = await appDialogs.show("choice", "Delete \"{title}\"? It has guests.", {
      title: "Delete event",
      vars: { title: occ.title || appDialogs.t("event") },
      isDestructive: true,
      actions: [
        { id: "cancel", value: "cancel", label: appDialogs.t("Cancel"), primary: true },
        ...(notices.choices.includes("none") ? [{ id: "none", value: "none", label: appDialogs.t("Delete without email"), tone: "danger" }] : []),
        { id: "all", value: "all", label: appDialogs.t("Delete and email guests"), tone: "danger" },
      ],
    });
    const choice = answer && typeof answer === "object" ? answer.payload?.value ?? answer.value ?? answer.action : answer;
    return ["all", "none"].includes(choice) ? choice : null;
  }
  /** Runs the verified delete command; the notice reports what the service confirmed, or why it failed. */
  async _deleteEvent(occ, scope, notifyAttendees = "none") {
    try {
      await this.store.execute("calendar.event.delete", { eventId: occ.id, ...(scope ? { scope } : {}), acknowledgeRemoteWrite: true, notifyAttendees });
      this._showToast("Event deleted");
      return true;
    } catch (error) {
      this.log.warn("Event not deleted", { code: error.code, message: error.message });
      this._showToast(this.t("Could not delete the event: {reason}", { reason: error.code === "RECURRENCE_SCOPE_NEEDED" ? this.t("choose in the calendar which of its days are meant") : error.code === "ACCOUNT_BEING_REMOVED" ? this.t("This account is being removed.") : error.message }), null, { translated: true });
      return false;
    }
  }
  _openEventEditor(initialData = {}) {
    EventEditorModal.show(initialData, this.store, () => {
      this._showToast(initialData.id ? "Event updated" : "Event created");
    });
  }
  _openAddCalendarModal() {
    AddCalendarModal.show(this.store, () => {
      this._showToast("Calendar created");
    });
  }
  /** Name, colour and Delete of one calendar of this computer. */
  _openCalendarSettingsOf(calendarId) {
    const calendar = this.store.state.calendars.find(item => item.id === calendarId);
    if (!calendar) return;
    AddCalendarModal.show(this.store, () => this._showToast("Calendar changed"), { calendar, onDelete: () => this._confirmDeleteCalendar(calendar) });
  }
  /** Asks first and names the calendar; its events go with it and there is no Undo. */
  async _confirmDeleteCalendar(calendar) {
    const ok = await appDialogs.confirm("Delete the calendar \"{name}\" and all its events? This cannot be undone.", {
      title: "Delete calendar", vars: { name: calendar.name }, labels: { primary: "Delete", secondary: "Cancel" }, isDestructive: true
    });
    if (ok && await this.store.run("calendar.calendar.delete", { calendarId: calendar.id })) this._showToast("Calendar deleted");
  }
  /** Run one contract command; waits out a still-settling command and rethrows real failures to the caller. */
  async executeCommand(id, input = {}) {
    const deadline = Date.now() + 3000;
    for (;;) {
      try { return await this.commands.execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        throw error;
      }
    }
  }
  _showToast(message, onUndo = null, { translated = false } = {}) {
    const toastContainer = this.container?.querySelector("#calendar-toast-container");
    if (!toastContainer) return;
    toastContainer.innerHTML = `
      <div class="calendar-toast" role="status">
        <span data-i18n-skip>${this._escape(translated ? message : this.t(message))}</span>
        ${onUndo ? `<button class="btn-toast-undo" id="btn-toast-undo" data-i18n="Undo">Undo</button>` : ''}
      </div>
    `;
    clearTimeout(this._undoTimeout);
    if (onUndo) {
      const undoBtn = toastContainer.querySelector("#btn-toast-undo");
      if (undoBtn) {
        undoBtn.onclick = () => {
          toastContainer.innerHTML = "";
          onUndo();
        };
      }
    }
    this._undoTimeout = setTimeout(() => {
      if (toastContainer) toastContainer.innerHTML = "";
    }, 4000);
  }
  _escape(value) { return escapeHtml(value); }
  /** The notice covers everything the keys act on, and an event that is being written stays. */
  menuKeysPaused() {
    return Boolean(this.store?.state?.waiting || document.querySelector(".event-editor-modal-backdrop, .event-quick-create-popover"));
  }
  _setupKeyboardShortcuts() {
    const handler = (e) => {
      if (this.menuKeysPaused() || textFieldOf(e) || e.target.matches("input, textarea, select")) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return; // the keys the menu shows are the shell's (MenuKeys)
      if (e.key === "n" || e.key === "N") {
        this._openEventEditor();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        // Time runs from right to left where the text does.
        const back = document.documentElement.dir === "rtl" ? "ArrowRight" : "ArrowLeft";
        this.store.run("calendar.navigate", { direction: e.key === back ? "previous" : "next" });
      } else if (e.key === "Escape") {
        document.querySelectorAll(".event-detail-modal-backdrop, .event-quick-create-popover, .calendar-overflow-popover").forEach(el => el.remove());
      }
    };
    window.addEventListener("keydown", handler);
    this._keydownHandler = handler;
  }
  _buildMenuModel() {
    return [
      {
        label: this.t("File"),
        items: [
          { label: this.t("New Event"), shortcut: "Ctrl+N", action: () => this._openEventEditor() },
          { label: this.t("Sync Calendars"), shortcut: "F5", commandId: "calendar.sync.now" },
          { label: this.t("Import / Export (.ics)"), action: () => IcsImportExportModal.show(this.store) },
          { separator: true },
          { label: this.t("Calendar Settings"), shortcut: "Ctrl+,", action: () => CalendarSettingsModal.show(this.store) },
          { separator: true },
          { label: this.t("Close Window"), action: () => this.closeWindow() }
        ]
      },
      {
        label: this.t("View"),
        items: [
          { label: this.t("Month View"), shortcut: "M", commandId: "calendar.view.set", commandInput: { view: "month" } },
          { label: this.t("Week View"), shortcut: "W", commandId: "calendar.view.set", commandInput: { view: "week" } },
          { label: this.t("Day View"), shortcut: "D", commandId: "calendar.view.set", commandInput: { view: "day" } },
          { label: this.t("Agenda View"), shortcut: "A", commandId: "calendar.view.set", commandInput: { view: "agenda" } },
          { separator: true },
          { label: this.t("Jump to Today"), shortcut: "T", commandId: "calendar.navigate", commandInput: { direction: "today" } }
        ]
      }
    ];
  }
  onLanguageChanged(language, dir) {
    this.setWindowTitle(this.t("Calendar"));
    this.setMenuModel(this._buildMenuModel());
    if (this.sidebar) {
      if (typeof this.sidebar.onLanguageChanged === "function") {
        this.sidebar.onLanguageChanged(language, dir);
      } else if (this.store?.state) {
        this.sidebar.render(this.store.state);
      }
    }
    if (this.header) {
      if (typeof this.header.onLanguageChanged === "function") {
        this.header.onLanguageChanged(language, dir);
      } else if (this.store?.state) {
        this.header.render(this.store.state);
      }
    }
    const viewContainer = this.workspaceHost?.querySelector("#calendar-view-container");
    if (viewContainer && this.store?.state) {
      this._currentRenderedView = null;
      this.activeViewComponent = null;
      this._renderActiveView(this.store.state, viewContainer);
    }
  }
  destroy() {
    if (this._keydownHandler) {
      window.removeEventListener("keydown", this._keydownHandler);
      this._keydownHandler = null;
    }
    clearTimeout(this._undoTimeout);
    this.destroyed = true;
    if (this._openTabSocket && this._openTabHandler) this._openTabSocket.off?.("app:open-tab", this._openTabHandler);
    this.model?.dispose();
    this.header?.destroy?.();
    this.store?.dispose();
    super.destroy();
  }
}
