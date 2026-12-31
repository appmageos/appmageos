import { OmniSearchProvider } from "../OmniSearchProvider.js";

const COMMON_CITIES = {
  tokyo: "Asia/Tokyo",
  london: "Europe/London",
  paris: "Europe/Paris",
  berlin: "Europe/Berlin",
  nyc: "America/New_York",
  "new york": "America/New_York",
  sf: "America/Los_Angeles",
  "san francisco": "America/Los_Angeles",
  la: "America/Los_Angeles",
  "los angeles": "America/Los_Angeles",
  chicago: "America/Chicago",
  toronto: "America/Toronto",
  sydney: "Australia/Sydney",
  melbourne: "Australia/Melbourne",
  dubai: "Asia/Dubai",
  singapore: "Asia/Singapore",
  delhi: "Asia/Kolkata",
  mumbai: "Asia/Kolkata",
  bangalore: "Asia/Kolkata",
  chennai: "Asia/Kolkata",
  beijing: "Asia/Shanghai",
  shanghai: "Asia/Shanghai",
  hongkong: "Asia/Hong_Kong",
  "hong kong": "Asia/Hong_Kong",
  utc: "UTC",
  gmt: "GMT"
};

/**
 * TimezoneProvider: World clock and timezone converter.
 */
export class TimezoneProvider extends OmniSearchProvider {
  static id = "timezone";
  static holds = { none: "results are worked out from the query and the clock" };
  static label = "Timezone";
  static icon = "bi bi-clock-fill";
  static priority = 14;
  static defaultEnabled = true;
  static inMemory = true;

  async search(query) {
    const trimmed = query.trim().toLowerCase();
    
    // Pattern: "time in <city>" or "time <city>" or "<city> time"
    const match = trimmed.match(/^(?:time\s+(?:in\s+)?([a-z\s]+)|([a-z\s]+)\s+time)$/i);
    if (!match) return [];

    const cityRaw = (match[1] || match[2] || "").trim().toLowerCase();
    const tz = COMMON_CITIES[cityRaw] || (cityRaw.includes("/") ? cityRaw : null);

    if (!tz) return [];

    try {
      const now = new Date();
      const timeStr = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
        weekday: "short",
        month: "short",
        day: "numeric"
      }).format(now);

      const cityName = cityRaw.charAt(0).toUpperCase() + cityRaw.slice(1);

      return [
        this.createResult({
          id: `time:${tz}`,
          title: `${timeStr}`,
          subtitle: `Current local time in ${cityName} (${tz})`,
          badge: "Timezone",
          icon: "bi bi-clock",
          score: 760,
          actions: [
            { id: "copy", label: "Copy to Clipboard", icon: "bi bi-clipboard" }
          ],
          payload: {
            action: "clipboard-copy",
            text: `${timeStr} (${cityName})`
          }
        })
      ];
    } catch {
      return [];
    }
  }

  async execute(item) {
    return {
      success: true,
      action: "clipboard-copy",
      text: item.payload?.text || item.title
    };
  }
}
