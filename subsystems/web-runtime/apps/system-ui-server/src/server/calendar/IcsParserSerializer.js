import crypto from "crypto";

export class IcsParserSerializer {
  /**
   * Parse an RFC 5545 .ics string into canonical event objects
   */
  static parseIcs(icsText) {
    if (!icsText || typeof icsText !== "string") return [];

    // Unfold multi-line RFC 5545 headers (line starting with space or tab continues previous line)
    const unfolded = icsText.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
    const lines = unfolded.split(/\r?\n/);

    const events = [];
    let currentEvent = null;
    let inAlarm = false;
    let alarmMinutes = 10;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line === "BEGIN:VEVENT") {
        currentEvent = {
          id: crypto.randomUUID(),
          title: "",
          description: "",
          location: "",
          allDay: false,
          startAtUtc: null,
          endAtUtc: null,
          startDate: null,
          endDate: null,
          startTimezone: "UTC",
          endTimezone: "UTC",
          organizerName: null,
          organizerEmail: null,
          status: "confirmed",
          recurrence: null,
          attendees: [],
          reminders: [],
          links: []
        };
        inAlarm = false;
        continue;
      }

      if (line === "END:VEVENT") {
        if (currentEvent) {
          if (!currentEvent.title) currentEvent.title = "(Untitled Event)";
          if (currentEvent._exdate?.length && currentEvent.recurrence) currentEvent.recurrence.exdate = [...new Set(currentEvent._exdate)].sort();
          delete currentEvent._exdate;
          // Set sensible defaults if start/end missing
          if (!currentEvent.startAtUtc && !currentEvent.startDate) {
            currentEvent.startAtUtc = new Date().toISOString();
            currentEvent.endAtUtc = new Date(Date.now() + 3600000).toISOString();
          }
          events.push(currentEvent);
          currentEvent = null;
        }
        continue;
      }

      if (!currentEvent) continue;

      if (line === "BEGIN:VALARM") {
        inAlarm = true;
        alarmMinutes = 10;
        continue;
      }

      if (line === "END:VALARM") {
        inAlarm = false;
        if (alarmMinutes !== null) {
          currentEvent.reminders.push({
            id: crypto.randomUUID(),
            method: "os_notification",
            minutesBefore: alarmMinutes,
            providerManaged: false
          });
        }
        continue;
      }

      if (inAlarm) {
        if (line.startsWith("TRIGGER")) {
          // E.g. TRIGGER:-PT15M or TRIGGER;RELATED=START:-PT10M
          const match = line.match(/-P(?:T)?(?:(\d+)D)?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/i);
          if (match) {
            const days = parseInt(match[1] || 0, 10);
            const hours = parseInt(match[2] || 0, 10);
            const minutes = parseInt(match[3] || 0, 10);
            alarmMinutes = days * 1440 + hours * 60 + minutes;
          }
        }
        continue;
      }

      // Key-Value parsing
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;

      const propKey = line.slice(0, colonIdx);
      const propVal = line.slice(colonIdx + 1).replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";");
      const propName = propKey.split(";")[0].toUpperCase();

      if (propName === "SUMMARY") {
        currentEvent.title = propVal;
      } else if (propName === "DESCRIPTION") {
        currentEvent.description = propVal;
      } else if (propName === "LOCATION") {
        currentEvent.location = propVal;
      } else if (propName === "STATUS") {
        currentEvent.status = propVal.toLowerCase() === "tentative" ? "tentative" : (propVal.toLowerCase() === "cancelled" ? "cancelled" : "confirmed");
      } else if (propName === "DTSTART") {
        const isDate = propKey.includes("VALUE=DATE");
        if (isDate) {
          currentEvent.allDay = true;
          currentEvent.startDate = this._formatDateString(propVal);
        } else {
          currentEvent.allDay = false;
          currentEvent.startAtUtc = this._parseIcsDateTime(propVal, propKey);
        }
      } else if (propName === "DTEND") {
        const isDate = propKey.includes("VALUE=DATE");
        if (isDate) {
          currentEvent.endDate = this._formatDateString(propVal);
        } else {
          currentEvent.endAtUtc = this._parseIcsDateTime(propVal, propKey);
        }
      } else if (propName === "EXDATE") {
        const dateOnly = /VALUE=DATE(?![-\w])/i.test(propKey);
        currentEvent._exdate = [...(currentEvent._exdate || []), ...propVal.split(",").map(item => item.trim()).filter(Boolean)
          .map(item => (dateOnly || /^\d{8}$/u.test(item) ? this._formatDateString(item) : this._parseIcsDateTime(item, propKey)))];
      } else if (propName === "RRULE") {
        currentEvent.recurrence = { rrule: [propVal] };
        currentEvent.isRecurringMaster = true;
      } else if (propName === "ORGANIZER") {
        const email = propVal.replace(/^mailto:/i, "").trim();
        const cnMatch = propKey.match(/CN=([^;:]+)/i);
        currentEvent.organizerEmail = email;
        currentEvent.organizerName = cnMatch ? cnMatch[1].replace(/^"|"$/g, "") : email;
      } else if (propName === "ATTENDEE") {
        const email = propVal.replace(/^mailto:/i, "").trim();
        const cnMatch = propKey.match(/CN=([^;:]+)/i);
        const roleMatch = propKey.match(/ROLE=([^;:]+)/i);
        const partStatMatch = propKey.match(/PARTSTAT=([^;:]+)/i);

        let responseStatus = "needs_action";
        if (partStatMatch) {
          const ps = partStatMatch[1].toUpperCase();
          if (ps === "ACCEPTED") responseStatus = "accepted";
          else if (ps === "DECLINED") responseStatus = "declined";
          else if (ps === "TENTATIVE") responseStatus = "tentative";
        }

        currentEvent.attendees.push({
          id: crypto.randomUUID(),
          email,
          displayName: cnMatch ? cnMatch[1].replace(/^"|"$/g, "") : email,
          role: roleMatch && roleMatch[1].toUpperCase() === "OPT-PARTICIPANT" ? "optional" : "required",
          responseStatus,
          isSelf: false,
          isOrganizer: false
        });
      } else if (propName === "URL") {
        currentEvent.links.push({
          id: crypto.randomUUID(),
          type: propVal.includes("meet.google") || propVal.includes("zoom.us") || propVal.includes("teams.microsoft") ? "conference" : "website",
          url: propVal,
          label: "Meeting Link"
        });
      }
    }

    return events;
  }

  /**
   * Serialize canonical events into standard RFC 5545 iCalendar string
   */
  static serializeIcs(eventsList, calendar = null) {
    const events = Array.isArray(eventsList) ? eventsList : [eventsList];
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//AppMageOS//Unified Calendar 1.0//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH"
    ];

    if (calendar?.name) {
      lines.push(`X-WR-CALNAME:${this._escapeIcs(calendar.name)}`);
    }
    if (calendar?.timezone) {
      lines.push(`X-WR-TIMEZONE:${this._value(calendar.timezone)}`);
    }

    for (const evt of events) {
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${this._value(evt.icalUid || evt.id)}@appmage.online`);
      lines.push(`DTSTAMP:${this._formatUtcDateTime(new Date().toISOString())}`);

      if (evt.allDay && evt.startDate) {
        lines.push(`DTSTART;VALUE=DATE:${evt.startDate.replace(/-/g, "")}`);
        if (evt.endDate) {
          lines.push(`DTEND;VALUE=DATE:${evt.endDate.replace(/-/g, "")}`);
        }
      } else if (evt.startAtUtc) {
        lines.push(`DTSTART:${this._formatUtcDateTime(evt.startAtUtc)}`);
        if (evt.endAtUtc) {
          lines.push(`DTEND:${this._formatUtcDateTime(evt.endAtUtc)}`);
        }
      }

      lines.push(`SUMMARY:${this._escapeIcs(evt.title || "Untitled")}`);
      if (evt.description) lines.push(`DESCRIPTION:${this._escapeIcs(evt.description)}`);
      if (evt.location) lines.push(`LOCATION:${this._escapeIcs(evt.location)}`);
      lines.push(`STATUS:${(evt.status || "confirmed").toUpperCase()}`);

      if (evt.recurrence?.rrule) {
        const rule = Array.isArray(evt.recurrence.rrule) ? evt.recurrence.rrule[0] : evt.recurrence.rrule;
        lines.push(`RRULE:${this._value(String(rule).replace(/^RRULE:/i, ""))}`);
        // Instances removed from the series (same original-start keys as occurrence ids).
        for (const key of Array.isArray(evt.recurrence.exdate) ? evt.recurrence.exdate : []) {
          if (/^\d{4}-\d{2}-\d{2}$/u.test(key)) lines.push(`EXDATE;VALUE=DATE:${key.replace(/-/g, "")}`);
          else if (Number.isFinite(Date.parse(key))) lines.push(`EXDATE:${this._formatUtcDateTime(key)}`);
        }
      }

      if (evt.organizerEmail) {
        lines.push(`ORGANIZER;CN="${this._param(evt.organizerName || evt.organizerEmail)}":mailto:${this._value(evt.organizerEmail)}`);
      }

      if (Array.isArray(evt.attendees)) {
        for (const a of evt.attendees) {
          let stat = "NEEDS-ACTION";
          if (a.responseStatus === "accepted") stat = "ACCEPTED";
          else if (a.responseStatus === "declined") stat = "DECLINED";
          else if (a.responseStatus === "tentative") stat = "TENTATIVE";

          lines.push(`ATTENDEE;CN="${this._param(a.displayName || a.email)}";ROLE=${a.role === "optional" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"};PARTSTAT=${stat}:mailto:${this._value(a.email)}`);
        }
      }

      if (Array.isArray(evt.reminders)) {
        for (const r of evt.reminders) {
          lines.push("BEGIN:VALARM");
          lines.push("ACTION:DISPLAY");
          lines.push(`DESCRIPTION:${this._escapeIcs(evt.title || "Reminder")}`);
          lines.push(`TRIGGER:-PT${r.minutesBefore || 10}M`);
          lines.push("END:VALARM");
        }
      }

      if (evt.conference?.joinUrl) {
        lines.push(`URL:${this._value(evt.conference.joinUrl)}`);
      }

      lines.push("END:VEVENT");
    }

    lines.push("END:VCALENDAR");
    return lines.join("\r\n");
  }

  static _parseIcsDateTime(val, keyStr = "") {
    const clean = val.replace(/[-:]/g, "");
    if (clean.endsWith("Z")) {
      const year = clean.slice(0, 4);
      const month = clean.slice(4, 6);
      const day = clean.slice(6, 8);
      const hour = clean.slice(9, 11) || "00";
      const min = clean.slice(11, 13) || "00";
      const sec = clean.slice(13, 15) || "00";
      return new Date(`${year}-${month}-${day}T${hour}:${min}:${sec}Z`).toISOString();
    }
    // Local / TZID timestamp
    const year = clean.slice(0, 4);
    const month = clean.slice(4, 6);
    const day = clean.slice(6, 8);
    const hour = clean.slice(9, 11) || "00";
    const min = clean.slice(11, 13) || "00";
    const sec = clean.slice(13, 15) || "00";
    return new Date(`${year}-${month}-${day}T${hour}:${min}:${sec}Z`).toISOString();
  }

  static _formatDateString(val) {
    const clean = val.replace(/[-:]/g, "");
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  }

  static _formatUtcDateTime(isoString) {
    return new Date(isoString).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  }

  // Exported text is built so no field can add lines or properties (calendar docs/usage.md, iCalendar trust rules).
  static _escapeIcs(text) {
    return String(text ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  }

  /** A raw property value (address, rule, link, id): line breaks and other controls are removed, never escaped into new lines. */
  static _value(text) {
    return String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  }

  /** A quoted parameter value (RFC 5545 3.2): it may not contain a double quote or control characters. */
  static _param(text) {
    return String(text ?? "").replace(/[\u0000-\u001f\u007f"]/g, "");
  }
}
