export function advanceWidgetTimer(widget, now = Date.now()) {
  if (!widget.timerRunning) { widget._lastTick = now; return false; }
  if (!Number.isFinite(widget._lastTick) || now < widget._lastTick) { widget._lastTick = now; return false; }
  const elapsed = Math.floor((now - widget._lastTick) / 1000);
  if (elapsed <= 0) return false;
  widget._lastTick += elapsed * 1000;
  widget.timerRemaining = Math.max(0, Number(widget.timerRemaining ?? widget.timerDuration ?? 300) - elapsed);
  if (widget.timerRemaining === 0) widget.timerRunning = false;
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

export function clockWeatherContext(widget) {
  const coordinate = (value, bound, fallback) => {
    const number = value === null || value === undefined || value === "" ? NaN : Number(value);
    return Number.isFinite(number) && Math.abs(number) <= bound ? number : fallback;
  };
  return { latitude: coordinate(widget.latitude, 90, 12.9716), longitude: coordinate(widget.longitude, 180, 77.5946), location: widget.location || "Bengaluru" };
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
