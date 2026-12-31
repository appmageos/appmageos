export function advanceWidgetTimer(widget, now = Date.now()) {
  if (!widget.timerRunning) { widget._lastTick = now; return false; }
  if (!Number.isFinite(widget._lastTick) || now < widget._lastTick) { widget._lastTick = now; return false; }
  const elapsed = Math.floor((now - widget._lastTick) / 1000);
  if (elapsed <= 0) return false;
  widget._lastTick += elapsed * 1000;
  widget.timerRemaining = Math.max(0, Number(widget.timerRemaining ?? widget.timerDuration ?? 300) - elapsed);
  if (widget.timerRemaining === 0) { widget.timerRunning = false; delete widget.timerAlarm; }
  return true;
}

/**
 * Follow the timer service (its `agent:countdowns` state), which alerts the person at the end: a running widget takes its end
 * time from there, and stops when the timer went off or was cancelled somewhere else. Returns whether WIDGET changed.
 */
export function followTimerAlarm(widget, { now, countdowns, finished } = {}, clock = Date.now()) {
  if (!widget.timerRunning || !widget.timerAlarm || !Array.isArray(countdowns)) return false;
  const alarm = countdowns.find(item => item.id === widget.timerAlarm);
  widget._lastTick = clock;
  if (alarm) {
    const remaining = Math.max(0, Math.round((alarm.dueAt - now) / 1000));
    const changed = remaining !== widget.timerRemaining;
    widget.timerRemaining = remaining;
    return changed;
  }
  if (finished?.id === widget.timerAlarm) widget.timerRemaining = 0;
  widget.timerRunning = false;
  delete widget.timerAlarm;
  return true;
}

const clockZoneValidity = new Map();
export function validatedClockZones(zones) {
  const invalid = () => Object.assign(new Error("Clock time zones are invalid"), { code: "INVALID_TIME_ZONE" });
  if (!Array.isArray(zones) || zones.length > 64) throw invalid();
  return zones.map(zone => {
    if (typeof zone !== "string" || zone.length > 128 || !zone.trim()) throw invalid();
    const value = zone.trim();
    if (!clockZoneValidity.has(value)) {
      let valid = true;
      try { new Intl.DateTimeFormat("en-US", { timeZone: value }); } catch { valid = false; }
      if (clockZoneValidity.size >= 128) clockZoneValidity.delete(clockZoneValidity.keys().next().value);
      clockZoneValidity.set(value, valid);
    }
    if (!clockZoneValidity.get(value)) throw invalid();
    return value;
  });
}

/** Every clock widget used to start with this place, chosen by nobody. It holds only where the time zone makes it plausible. */
const FORMER_STARTER = Object.freeze({ latitude: 12.9716, longitude: 77.5946, zones: ["Asia/Kolkata", "Asia/Calcutta"] });

/** The weather place the person chose for a clock widget, or null: then the city of the time zone is used. */
export function clockWeatherPlace(widget, timeZone = "") {
  const coordinate = (value, bound) => {
    const number = value === null || value === undefined || value === "" ? NaN : Number(value);
    return Math.abs(number) <= bound ? number : null;
  };
  const latitude = coordinate(widget?.latitude, 90), longitude = coordinate(widget?.longitude, 180);
  if (latitude === null || longitude === null) return null;
  if (latitude === FORMER_STARTER.latitude && longitude === FORMER_STARTER.longitude && !FORMER_STARTER.zones.includes(timeZone)) return null;
  return { latitude, longitude, location: String(widget.location || "") };
}

export const QUICK_LINKS_MAX = 24;
export function validatedQuickLinks(value) {
  if (!Array.isArray(value) || value.length > QUICK_LINKS_MAX || new Set(value).size !== value.length || value.some(id => typeof id !== "string" || !id || id.length > 256))
    throw Object.assign(new Error("Quick Links apps are invalid"), { code: "INVALID_COMMAND_INPUT" });
  return value;
}

export function validatedClockConfiguration(type, value) {
  const invalid = () => Object.assign(new Error("Clock configuration is invalid"), { code: "INVALID_COMMAND_INPUT" });
  if (!["clock", "world"].includes(type) || !value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) throw invalid();
  const allowed = type === "world" ? ["zones"] : ["zones", "showWeather", "location", "latitude", "longitude"];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
  const patch = {};
  if (Object.hasOwn(value, "zones")) patch.zones = validatedClockZones(value.zones);
  if (Object.hasOwn(value, "showWeather")) {
    if (typeof value.showWeather !== "boolean") throw invalid();
    patch.showWeather = value.showWeather;
  }
  if (Object.hasOwn(value, "location")) {
    if (typeof value.location !== "string" || value.location.length > 256) throw invalid();
    patch.location = value.location.trim();
  }
  for (const [key, bound] of [["latitude", 90], ["longitude", 180]]) if (Object.hasOwn(value, key)) {
    if (!Number.isFinite(value[key]) || Math.abs(value[key]) > bound) throw invalid();
    patch[key] = value[key];
  }
  // New numbers under the old name would show one town's weather as another's.
  if (("latitude" in patch || "longitude" in patch) && !("location" in patch)) patch.location = "";
  return patch;
}

export function validatedSystemWidgetMetrics(value) {
  const keys = ["cpu", "memory", "pressure", "load"];
  if (!Array.isArray(value) || value.length > keys.length || new Set(value).size !== value.length || value.some(key => !keys.includes(key)))
    throw Object.assign(new Error("System widget metrics are invalid"), { code: "INVALID_COMMAND_INPUT" });
  return keys.filter(key => value.includes(key));
}

export function calendarWidgetState(widget, now = new Date()) {
  const year = Number(widget.viewYear ?? now.getFullYear());
  const month = Number(widget.viewMonth ?? now.getMonth()) + 1;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return { year, month, selectedDate: widget.selectedDate || today };
}

export function validWidgetCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year < 100 || month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(year, month, 0).getDate();
}
