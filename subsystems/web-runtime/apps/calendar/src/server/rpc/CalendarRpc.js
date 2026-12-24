import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";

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
    description: "Create a new calendar event with optimistic local persistence. An online account mails the attendees unless notifyAttendees is \"none\"",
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
      patch: z.object({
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
        conference: z.any().nullable().optional(),
        attendees: z.array(z.any()).nullable().optional(),
        reminders: z.array(z.any()).nullable().optional(),
        links: z.array(z.any()).nullable().optional()
      }),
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
    description: "Respond to an event invitation (Going? Yes / Maybe / No)",
    schema: z.object({
      eventId: z.string(),
      response: z.enum(["accepted", "declined", "tentative"])
    })
  })
  async respondToEvent({ eventId, response }) {
    const s = await this.service();
    return s.respondToEvent(eventId, response);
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
    description: "Get month day marker dots and activity counts for panel clock/calendar",
    schema: z.object({
      year: z.number(),
      month: z.number(),
      calendarIds: z.array(z.string()).optional(),
      includeHidden: z.boolean().optional()
    })
  })
  async getMonthMarkers({ year, month, calendarIds = [], includeHidden = false }) {
    const s = await this.service();
    return s.getMonthMarkers({ year, month, calendarIds, includeHidden });
  }

  @rpcMethod({ risk: "read", permission: "calendar.read",
    description: "Get upcoming meetings with a specific Contact",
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
    description: "Get upcoming meetings for a list of Contacts (People widget)",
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
    description: "Import RFC 5545 iCalendar (.ics) string",
    schema: z.object({
      icsContent: z.string(),
      targetCalendarId: z.string().optional()
    })
  })
  async importIcs({ icsContent, targetCalendarId }) {
    const s = await this.service();
    return s.importIcs(icsContent, targetCalendarId);
  }

  @rpcMethod({ permission: "calendar.read",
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

  @rpcMethod({ permission: "calendar.write",
    description: "Trigger immediate two-way synchronization for connected accounts",
    schema: z.object({
      calendarId: z.string().optional(),
      accountId: z.string().optional()
    }).optional()
  })
  async syncNow() {
    const s = await this.service();
    // Success only when every account synchronized (docs/usage.md, Synchronization honesty).
    const result = await s.syncAllAccounts();
    return { success: result?.ok === true, coalesced: result?.coalesced === true, accounts: Array.isArray(result?.accounts) ? result.accounts : [], timestamp: new Date().toISOString() };
  }

  @rpcMethod({ destinations: { manualPayload: "none" }, permission: "calendar.write", risk: "outward", evidence: "result",
    description: "Resolve a 3-way synchronization conflict",
    schema: z.object({
      conflictId: z.string(),
      resolution: z.enum(["local", "remote", "manual"]),
      manualPayload: z.any().optional()
    })
  })
  async resolveConflict({ conflictId, resolution, manualPayload }) {
    const s = await this.service();
    return s.resolveConflict(conflictId, resolution, manualPayload);
  }
}
