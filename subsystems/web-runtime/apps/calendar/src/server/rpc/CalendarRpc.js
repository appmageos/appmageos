import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";

/** The repeat as a person chooses it; what isn't named stays (RecurrenceEngine.withRepeat). */
const repeatInput = z.object({
  frequency: z.enum(["none", "daily", "weekdays", "weekly", "monthly", "yearly"]).optional(),
  every: z.number().int().min(1).max(999).optional(),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional().describe("Last day, itself included"),
  count: z.number().int().min(1).max(999).optional(),
  forever: z.boolean().optional()
});

/** What can be changed in an event. */
const eventPatch = z.object({
  calendarId: z.string().optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  allDay: z.boolean().nullable().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  startAtUtc: z.string().nullable().optional(),
  endAtUtc: z.string().nullable().optional(),
  startTimezone: z.string().nullable().optional(),
  endTimezone: z.string().nullable().optional(),
  visibility: z.enum(["default", "public", "private", "confidential"]).nullable().optional(),
  availability: z.enum(["busy", "free"]).nullable().optional(),
  recurrence: z.any().nullable().optional(),
  repeat: repeatInput.optional(),
  conference: z.any().nullable().optional(),
  attendees: z.array(z.any()).nullable().optional(),
  reminders: z.array(z.any()).nullable().optional(),
  links: z.array(z.any()).nullable().optional()
});

export default class CalendarRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Calendar"];

  async service() {
    return this.appServer.getService("UnifiedCalendarService");
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "List all calendars (local and synchronized accounts)",
    schema: z.object({
      accountId: z.string().optional(),
      providerType: z.string().optional(),
      isVisible: z.boolean().optional(),
      isHidden: z.boolean().optional()
    }).optional()
  })
  async listCalendars(filter = {}) {
    const s = await this.service();
    return s.listCalendars(filter);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Get a specific calendar by ID",
    schema: z.object({
      calendarId: z.string()
    })
  })
  async getCalendar({ calendarId }) {
    const s = await this.service();
    return s.getCalendar(calendarId);
  }

  @rpcMethod({ destinations: { description: "none" }, permission: "calendar.write",
    description: "Create a new local calendar",
    schema: z.object({
      name: z.string(),
      description: z.string().optional(),
      timezone: z.string().optional(),
      color: z.string().optional(),
      isPrimary: z.boolean().optional()
    })
  })
  async createCalendar(data) {
    const s = await this.service();
    return s.createCalendar(data);
  }

  @rpcMethod({ destinations: { "patch.description": "none" }, permission: "calendar.write",
    description: "Update a calendar's metadata, color, or visibility. A hidden calendar (isVisible false or isHidden) is left out of every event query and nothing is written or uploaded to it.",
    schema: z.object({
      calendarId: z.string(),
      patch: z.object({
        name: z.string().optional(),
        description: z.string().optional(),
        timezone: z.string().optional(),
        color: z.string().optional(),
        foregroundColor: z.string().optional(),
        isVisible: z.boolean().optional(),
        isHidden: z.boolean().optional(),
        isPrimary: z.boolean().optional()
      })
    })
  })
  async updateCalendar({ calendarId, patch }) {
    const s = await this.service();
    return s.updateCalendar(calendarId, patch);
  }

  @rpcMethod({ permission: "calendar.write",
    description: "Delete a local calendar",
    schema: z.object({
      calendarId: z.string()
    })
  })
  async deleteCalendar({ calendarId }) {
    const s = await this.service();
    return s.deleteCalendar(calendarId);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Query event occurrences within a time range, dynamically expanding recurrences. Hidden calendars are left out.",
    schema: z.object({
      start: z.string().optional(),
      end: z.string().optional(),
      calendarIds: z.array(z.string()).optional(),
      includeCancelled: z.boolean().optional(),
      includeHidden: z.boolean().optional()
    }).optional()
  })
  async getOccurrences(query = {}) {
    const s = await this.service();
    return s.getOccurrences(query);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Get a specific event by ID",
    schema: z.object({
      eventId: z.string()
    })
  })
  async getEvent({ eventId }) {
    const s = await this.service();
    return s.getEvent(eventId);
  }

  @rpcMethod({ destinations: { title: "none", description: "none", location: "none", recurrence: "none", conference: "none", attendees: "none", reminders: "none", links: "none" }, permission: "calendar.write", evidence: "result",
    description: "Create a new calendar event with optimistic local persistence. It needs a time: startAtUtc and endAtUtc, or allDay with startDate and endDate. An online account mails the attendees unless notifyAttendees is \"none\"",
    schema: z.object({
      calendarId: z.string().nullable().optional(),
      title: z.string(),
      description: z.string().nullable().optional(),
      location: z.string().nullable().optional(),
      allDay: z.boolean().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      startAtUtc: z.string().nullable().optional(),
      endAtUtc: z.string().nullable().optional(),
      startTimezone: z.string().nullable().optional(),
      endTimezone: z.string().nullable().optional(),
      visibility: z.enum(["default", "public", "private", "confidential"]).nullable().optional(),
      availability: z.enum(["busy", "free"]).nullable().optional(),
      recurrence: z.any().nullable().optional(),
      repeat: repeatInput.optional(),
      conference: z.any().nullable().optional(),
      attendees: z.array(z.any()).nullable().optional(),
      reminders: z.array(z.any()).nullable().optional(),
      links: z.array(z.any()).nullable().optional(),
      notifyAttendees: z.enum(["default", "all", "external_only", "none"]).nullable().optional()
    })
  })
  async createEvent(eventData) {
    const s = await this.service();
    return s.createEvent(eventData);
  }

  @rpcMethod({ destinations: { "patch.title": "none", "patch.description": "none", "patch.location": "none", "patch.recurrence": "none", "patch.conference": "none", "patch.attendees": "none", "patch.reminders": "none", "patch.links": "none" }, permission: "calendar.write",
    description: "Update an event or recurring series/occurrence. An online account mails the attendees unless notifyAttendees is \"none\"",
    schema: z.object({
      eventId: z.string(),
      patch: eventPatch,
      scope: z.enum(["event", "following", "series"]).nullable().optional(),
      notifyAttendees: z.enum(["default", "all", "external_only", "none"]).nullable().optional()
    })
  })
  async updateEvent({ eventId, patch, scope = "event", notifyAttendees = "default" }) {
    const s = await this.service();
    return s.updateEvent(eventId, patch, scope, notifyAttendees);
  }

  @rpcMethod({ permission: "calendar.write",
    description: "Delete an event, occurrence, or recurring series. An online account mails the attendees unless notifyAttendees is \"none\"",
    schema: z.object({
      eventId: z.string(),
      scope: z.enum(["event", "following", "series"]).optional(),
      notifyAttendees: z.enum(["default", "all", "external_only", "none"]).optional()
    })
  })
  async deleteEvent({ eventId, scope = "event", notifyAttendees = "default" }) {
    const s = await this.service();
    return s.deleteEvent(eventId, scope, notifyAttendees);
  }

  @rpcMethod({ permission: "mail.send",
    risk: "outward",
    description: "Respond to an event invitation (Going? Yes / Maybe / No). For a day of a repeating event scope \"event\" answers for that day only, \"series\" (default) for all",
    schema: z.object({
      eventId: z.string(),
      response: z.enum(["accepted", "declined", "tentative"]),
      scope: z.enum(["event", "series"]).optional()
    })
  })
  async respondToEvent({ eventId, response, scope = "series" }) {
    const s = await this.service();
    return s.respondToEvent(eventId, response, scope);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Get upcoming agenda occurrences for widgets or clock panel",
    schema: z.object({
      from: z.string().optional(),
      limit: z.number().optional(),
      calendarIds: z.array(z.string()).optional(),
      includeHidden: z.boolean().optional()
    }).optional()
  })
  async getUpcoming(query = {}) {
    const s = await this.service();
    return s.getUpcoming(query);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Get month day marker dots and activity counts for panel clock/calendar, by the local day (timeZone: IANA name; this computer's time zone when left out)",
    schema: z.object({
      year: z.number(),
      month: z.number(),
      calendarIds: z.array(z.string()).optional(),
      includeHidden: z.boolean().optional(),
      timeZone: z.string().max(100).optional()
    })
  })
  async getMonthMarkers({ year, month, calendarIds = [], includeHidden = false, timeZone }) {
    const s = await this.service();
    return s.getMonthMarkers({ year, month, calendarIds, includeHidden, timeZone });
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "The next events of a year with a contact (contactId, from ContactsRpc) as a guest or as the one who invites, the nearest first",
    schema: z.object({
      contactId: z.string(),
      limit: z.number().optional(),
      includeHidden: z.boolean().optional()
    })
  })
  async getUpcomingForContact({ contactId, limit = 10, includeHidden = false }) {
    const s = await this.service();
    return s.getUpcomingForContact(contactId, limit, { includeHidden });
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "The next events of a year with each of these contacts, by contactId",
    schema: z.object({
      contactIds: z.array(z.string()),
      limit: z.number().optional(),
      includeHidden: z.boolean().optional()
    })
  })
  async getUpcomingForContacts({ contactIds, limit = 10, includeHidden = false }) {
    const s = await this.service();
    return s.getUpcomingForContacts(contactIds, limit, { includeHidden });
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Query aggregated free/busy intervals across calendars",
    schema: z.object({
      start: z.string(),
      end: z.string(),
      calendarIds: z.array(z.string()).optional(),
      includeHidden: z.boolean().optional()
    })
  })
  async getFreeBusy({ start, end, calendarIds = [], includeHidden = false }) {
    const s = await this.service();
    return s.getFreeBusy({ start, end, calendarIds, includeHidden });
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Full-text search events across title, description, location, organizer, and attendees",
    schema: z.object({
      query: z.string(),
      limit: z.number().optional(),
      includeHidden: z.boolean().optional()
    })
  })
  async searchEvents({ query, limit = 50, includeHidden = false }) {
    const s = await this.service();
    return s.searchEvents(query, limit, { includeHidden });
  }

  @rpcMethod({ permission: "calendar.write",
    description: "Import the events of an iCalendar (.ics) text; answers with count, and withoutTime for those left out because the file gives them no day",
    schema: z.object({
      icsContent: z.string(),
      targetCalendarId: z.string().optional()
    })
  })
  async importIcs({ icsContent, targetCalendarId }) {
    const s = await this.service();
    return s.importIcs(icsContent, targetCalendarId);
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Export events or calendars to RFC 5545 iCalendar (.ics) string",
    schema: z.object({
      eventId: z.string().optional(),
      calendarId: z.string().optional()
    }).optional()
  })
  async exportIcs(query = {}) {
    const s = await this.service();
    return s.exportIcs(query);
  }

  @rpcMethod({ risk: "outward", permission: "calendar.write",
    description: "Synchronize every connected account's calendars now, both ways; answers for each account whether it worked",
    schema: z.object({}).optional()
  })
  async syncNow() {
    const s = await this.service();
    // Success only when every account synchronized (docs/usage.md, Synchronization honesty).
    const result = await s.syncAllAccounts();
    return { success: result?.ok === true, coalesced: result?.coalesced === true, accounts: Array.isArray(result?.accounts) ? result.accounts : [], timestamp: new Date().toISOString() };
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Changes an online calendar refused, which are only on this computer"
  })
  async listFailedUploads() {
    const s = await this.service();
    return s.listFailedUploads();
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Events changed both here and in their online calendar, about the same thing: nothing more is sent until one version is chosen (resolveConflict). guests says what keeping the local version of an event deleted there does: invited-again, or left-out"
  })
  async listConflicts() {
    const s = await this.service();
    return s.listConflicts();
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Questions about an online calendar as a whole: many events are gone there, many were deleted here, or its account was removed and it is still here. Nothing is deleted before the answer (answerSyncQuestion)"
  })
  async listSyncQuestions() {
    const s = await this.service();
    return s.listSyncQuestions();
  }

  @rpcMethod({ permission: "calendar.write", risk: "destructive", evidence: "result",
    description: "Answer such a question: keep-here or delete-here for events gone in the account; restore or delete-there for events deleted here; keep-calendar (into a calendar on this computer) or remove-calendar when its account was removed. Nothing is sent to the account for these two",
    schema: z.object({ calendarId: z.string(), choice: z.enum(["keep-here", "delete-here", "restore", "delete-there", "keep-calendar", "remove-calendar"]) })
  })
  async answerSyncQuestion({ calendarId, choice }) {
    const s = await this.service();
    return s.answerSyncQuestion({ calendarId, choice });
  }

  @rpcMethod({ permission: "calendar.write", risk: "outward",
    description: "Send refused changes to the online calendar again: of one event, or all. Answers how many were tried and how many are still refused",
    schema: z.object({ eventId: z.string().optional() }).optional()
  })
  async retryUploads(query = {}) {
    const s = await this.service();
    return s.retryUploads(query);
  }

  @rpcMethod({ destinations: { "manualPayload.title": "none", "manualPayload.description": "none", "manualPayload.location": "none", "manualPayload.recurrence": "none", "manualPayload.conference": "none", "manualPayload.attendees": "none", "manualPayload.reminders": "none", "manualPayload.links": "none" }, permission: "calendar.write", risk: "outward", evidence: "result",
    description: "Resolve a 3-way synchronization conflict: the version kept may be sent to the account, which may email the guests",
    schema: z.object({
      conflictId: z.string(),
      resolution: z.enum(["local", "remote", "manual"]),
      manualPayload: eventPatch.optional()
    })
  })
  async resolveConflict({ conflictId, resolution, manualPayload }) {
    const s = await this.service();
    return s.resolveConflict(conflictId, resolution, manualPayload);
  }
}
