export class RecurrenceEngine {
  /**
   * Parse RFC 5545 RRULE string into key-value options
   * @param {string|string[]} rruleInput 
   */
  static parseRRule(rruleInput) {
    if (!rruleInput) return null;
    let ruleStr = Array.isArray(rruleInput) ? rruleInput[0] : rruleInput;
    if (typeof ruleStr !== "string") return null;

    if (ruleStr.startsWith("RRULE:")) ruleStr = ruleStr.slice(6);
    const parts = ruleStr.split(";");
    const parsed = {
      freq: "DAILY",
      interval: 1,
      count: null,
      until: null,
      byDay: null,
      byMonthDay: null,
      byMonth: null,
      bySetPos: null
    };

    for (const part of parts) {
      const [key, val] = part.split("=");
      if (!key || !val) continue;
      const k = key.toUpperCase();
      if (k === "FREQ") parsed.freq = val.toUpperCase();
      else if (k === "INTERVAL") parsed.interval = parseInt(val, 10) || 1;
      else if (k === "COUNT") parsed.count = parseInt(val, 10) || null;
      else if (k === "UNTIL") parsed.until = val;
      else if (k === "BYDAY") parsed.byDay = val.split(",").map(d => d.toUpperCase());
      else if (k === "BYMONTHDAY") parsed.byMonthDay = val.split(",").map(n => parseInt(n, 10));
      else if (k === "BYMONTH") parsed.byMonth = val.split(",").map(n => parseInt(n, 10));
      else if (k === "BYSETPOS") parsed.bySetPos = parseInt(val, 10);
    }

    return parsed;
  }

  /**
   * UNTIL as epoch ms, or null. RFC 5545 writes it in basic format (YYYYMMDD or YYYYMMDDTHHMMSSZ), which
   * Date cannot parse: an unparsed UNTIL used to be ignored, so a series split by "this and following"
   * kept producing the occurrences its successor now owns.
   */
  static untilMs(until) {
    if (!until) return null;
    const value = String(until).trim();
    const basic = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/u.exec(value);
    const ms = basic
      ? Date.parse(basic[4] === undefined ? `${basic[1]}-${basic[2]}-${basic[3]}T23:59:59Z` : `${basic[1]}-${basic[2]}-${basic[3]}T${basic[4]}:${basic[5]}:${basic[6]}Z`)
      : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Expand recurring master occurrences within a time window
   */
  static expandMasterOccurrences(masterEvent, windowStartUtc, windowEndUtc, exceptions = []) {
    if (!masterEvent.recurrence && !masterEvent.isRecurringMaster) {
      return [];
    }

    const rruleData = masterEvent.recurrence?.rrule || masterEvent.recurrence;
    const rule = this.parseRRule(rruleData);
    if (!rule) return [];

    const isAllDay = Boolean(masterEvent.allDay);
    const masterStartMs = isAllDay
      ? new Date(`${masterEvent.startDate}T00:00:00Z`).getTime()
      : new Date(masterEvent.startAtUtc).getTime();
    const masterEndMs = isAllDay
      ? new Date(`${masterEvent.endDate}T00:00:00Z`).getTime()
      : new Date(masterEvent.endAtUtc).getTime();
    const durationMs = masterEndMs - masterStartMs;

    const windowStartMs = new Date(windowStartUtc).getTime();
    const windowEndMs = new Date(windowEndUtc).getTime();

    // Map exceptions by original start string
    const exceptionMap = new Map();
    for (const ex of exceptions) {
      const origKey = ex.originalStartAt || ex.originalStartDate;
      if (origKey) exceptionMap.set(origKey, ex);
    }

    const occurrences = [];
    let currentMs = masterStartMs;
    let generatedCount = 0;
    const maxIterations = 1000; // safety ceiling

    const untilMs = this.untilMs(rule.until);
    // Occurrences removed from the series (EXDATE), by the same original-start key as the occurrence id.
    const excluded = new Set(Array.isArray(masterEvent.recurrence?.exdate) ? masterEvent.recurrence.exdate : []);

    // Day mapping for BYDAY (0 = Sunday, 1 = Monday, etc.)
    const dayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

    while (generatedCount < maxIterations) {
      if (rule.count && generatedCount >= rule.count) break;
      if (untilMs !== null && currentMs > untilMs) break;

      // If current date passed the query window and frequency is daily/weekly/monthly, we can stop
      if (currentMs > windowEndMs) break;

      const currentDate = new Date(currentMs);
      let matchesRule = true;

      if (rule.byDay && rule.byDay.length > 0) {
        const dayCode = Object.keys(dayMap).find(k => dayMap[k] === currentDate.getUTCDay());
        if (!rule.byDay.includes(dayCode)) {
          matchesRule = false;
        }
      }

      if (rule.byMonth && rule.byMonth.length > 0) {
        const monthNum = currentDate.getUTCMonth() + 1;
        if (!rule.byMonth.includes(monthNum)) {
          matchesRule = false;
        }
      }

      if (rule.byMonthDay && rule.byMonthDay.length > 0) {
        const dayOfMonth = currentDate.getUTCDate();
        if (!rule.byMonthDay.includes(dayOfMonth)) {
          matchesRule = false;
        }
      }

      if (matchesRule) {
        generatedCount++;
        const occStartMs = currentMs;
        const occEndMs = currentMs + durationMs;

        // Check if this occurrence falls within viewport window
        if (occEndMs >= windowStartMs && occStartMs <= windowEndMs) {
          const occStartIso = new Date(occStartMs).toISOString();
          const occEndIso = new Date(occEndMs).toISOString();
          const occStartDate = occStartIso.slice(0, 10);
          const occEndDate = occEndIso.slice(0, 10);

          const origKey = isAllDay ? occStartDate : occStartIso;
          const exception = exceptionMap.get(origKey) || exceptionMap.get(occStartIso) || exceptionMap.get(occStartDate);

          if (excluded.has(origKey)) {
            // Removed from the series: still counts toward COUNT, never shown.
          } else if (exception) {
            if (exception.status !== "cancelled") {
              occurrences.push({
                ...exception,
                occurrenceId: `${masterEvent.id}_${origKey}`,
                masterEventId: masterEvent.id,
                isException: true
              });
            }
          } else {
            occurrences.push({
              ...masterEvent,
              id: `${masterEvent.id}_${origKey}`,
              occurrenceId: `${masterEvent.id}_${origKey}`,
              masterEventId: masterEvent.id,
              startAtUtc: isAllDay ? null : occStartIso,
              endAtUtc: isAllDay ? null : occEndIso,
              startDate: isAllDay ? occStartDate : null,
              endDate: isAllDay ? occEndDate : null,
              isException: false,
              isOccurrence: true
            });
          }
        }
      }

      // Step to next candidate date
      if (rule.freq === "DAILY") {
        currentMs += rule.interval * 24 * 60 * 60 * 1000;
      } else if (rule.freq === "WEEKLY") {
        if (rule.byDay && rule.byDay.length > 1) {
          currentMs += 24 * 60 * 60 * 1000; // Check each day in weekly pattern
        } else {
          currentMs += rule.interval * 7 * 24 * 60 * 60 * 1000;
        }
      } else if (rule.freq === "MONTHLY") {
        const d = new Date(currentMs);
        d.setUTCMonth(d.getUTCMonth() + rule.interval);
        currentMs = d.getTime();
      } else if (rule.freq === "YEARLY") {
        const d = new Date(currentMs);
        d.setUTCFullYear(d.getUTCFullYear() + rule.interval);
        currentMs = d.getTime();
      } else {
        currentMs += 24 * 60 * 60 * 1000;
      }
    }

    return occurrences;
  }

  /**
   * Split a recurring series for "this and following" edits
   */
  static splitSeriesForFollowing(masterEvent, targetOccurrenceStartUtc, patch = {}) {
    const origRule = this.parseRRule(masterEvent.recurrence?.rrule || masterEvent.recurrence);
    if (!origRule) return null;

    const targetDate = new Date(targetOccurrenceStartUtc);
    const dayBeforeTarget = new Date(targetDate.getTime() - 1000);
    const untilFormatted = dayBeforeTarget.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";

    // 1. Shortened master rule
    const existingRuleParts = (Array.isArray(masterEvent.recurrence?.rrule) ? masterEvent.recurrence.rrule[0] : masterEvent.recurrence || "")
      .replace(/;?UNTIL=[^;]+/gi, "")
      .replace(/;?COUNT=[^;]+/gi, "");
    const shortenedRrule = `${existingRuleParts};UNTIL=${untilFormatted}`;

    // 2. New master event starting at targetOccurrenceStartUtc
    const durationMs = masterEvent.endAtUtc && masterEvent.startAtUtc
      ? (new Date(masterEvent.endAtUtc).getTime() - new Date(masterEvent.startAtUtc).getTime())
      : (60 * 60 * 1000);
    const newEndUtc = new Date(targetDate.getTime() + durationMs).toISOString();

    const newMasterData = {
      ...masterEvent,
      id: undefined,
      providerEventId: null,
      providerEtag: null,
      startAtUtc: targetOccurrenceStartUtc,
      endAtUtc: newEndUtc,
      recurrence: {
        rrule: [existingRuleParts]
      },
      ...patch,
      isRecurringMaster: true,
      isRecurrenceException: false,
      recurringParentProviderId: null,
      originalStartAt: null
    };

    return {
      shortenedMasterPatch: {
        recurrence: {
          rrule: [shortenedRrule]
        }
      },
      newMasterData
    };
  }
}
