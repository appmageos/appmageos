import path from "node:path";
import { mkdir } from "node:fs/promises";
import { BaseClass, writeAtomic } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { desktopPlace } from "../weather-forecast.js";
import { notInForce } from "../settings-apply.js";

/**
 * Night light's warmth and times (settings group night-light). wlsunset does the work: this writes its
 * arguments to the file wlsunset.service reads, so they also hold at the next login, and restarts it when it runs.
 * On or off is the service's own state (SystemRpc.setSystemControl nightLight).
 */
export const UNIT = "wlsunset.service";
export const DAYLIGHT = 6500;
export const WARMTH = Object.freeze({ min: 2500, max: 5500 }); // Kelvin; lower is warmer
export const SCHEDULES = Object.freeze(["always", "times", "sun"]);
const DEFAULTS = Object.freeze({ warmth: 4000, schedule: "always", from: "20:00", until: "07:00" });
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;
const FADE_SECONDS = 30 * 60;
/** Every new clock widget starts with this place (DesktopWidgetModel.js), so it says nothing about where the person is. */
const STARTER_PLACE = Object.freeze({ latitude: 12.9716, longitude: 77.5946 });

const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const isPlace = (place) => Number.isFinite(place?.latitude) && Math.abs(place.latitude) <= 90 && Number.isFinite(place?.longitude) && Math.abs(place.longitude) <= 180;

/** The place the person chose for the weather, or null. Nothing is looked up. */
export function knownPlace(canvas) {
  const place = desktopPlace(canvas);
  return isPlace(place) && !(place.latitude === STARTER_PLACE.latitude && place.longitude === STARTER_PLACE.longitude) ? place : null;
}

/** wlsunset counts its times within one day, so the warm time has to run past midnight (or start at it). */
export const pastMidnight = (from, until) => until !== "00:00" && (from === "00:00" || minutes(from) > minutes(until));

/** Stored settings as they can be used: anything unreadable becomes the default. */
export function usable(settings) {
  const warmth = Math.round(Number(settings?.warmth));
  const times = TIME.test(settings?.from) && TIME.test(settings?.until) && pastMidnight(settings.from, settings.until);
  const schedule = SCHEDULES.includes(settings?.schedule) ? settings.schedule : DEFAULTS.schedule;
  return {
    warmth: warmth >= WARMTH.min && warmth <= WARMTH.max ? warmth : DEFAULTS.warmth,
    schedule: schedule === "sun" && !isPlace(settings?.place) ? DEFAULTS.schedule : schedule,
    from: times ? settings.from : DEFAULTS.from,
    until: times ? settings.until : DEFAULTS.until,
    ...(isPlace(settings?.place) ? { place: { latitude: settings.place.latitude, longitude: settings.place.longitude, location: String(settings.place.location || "") } } : {}),
  };
}

/** wlsunset's command line for these settings. */
export function wlsunsetArguments(settings) {
  const { warmth, schedule, from, until, place } = usable(settings);
  const colours = `-t ${warmth} -T ${DAYLIGHT}`;
  if (schedule === "sun") return `${colours} -l ${place.latitude.toFixed(4)} -L ${place.longitude.toFixed(4)}`;
  if (schedule === "always") return `${colours} -s 00:00 -S 23:59 -d 1`;
  const start = from === "00:00" ? "23:59" : from;
  // The colours change slowly, but never across midnight.
  const fade = Math.min(FADE_SECONDS, minutes(until) * 60, (24 * 60 - minutes(start)) * 60);
  return `${colours} -s ${start} -S ${until} -d ${fade}`;
}

export default class NightLight extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "night-light";
  }

  _user(user) { return user || this.service.identity.requireCurrentUser(); }

  async _place(user) { return knownPlace(await this.service.getSettings("desktop-canvas", user).catch(() => null)); }

  /** What is chosen now; `place` is where sunset would be reckoned for, or null when no place is known. */
  async read(user = null) {
    const who = this._user(user);
    const { place, ...chosen } = usable(await this.service.getSettings("night-light", who));
    return { ...chosen, place: (await this._place(who)) || place || null };
  }

  /** Change some of it. Refused in full when it cannot work; the answer is what is chosen afterwards. */
  async change(patch, user = null) {
    const who = this._user(user);
    const next = { ...(await this.read(who)), ...patch };
    if (next.schedule === "times" && !pastMidnight(next.from, next.until)) refuse("NIGHT_LIGHT_TIMES", "The warm time has to run past midnight: start in the evening and end in the morning.");
    if (next.schedule === "sun" && !next.place) refuse("NIGHT_LIGHT_NO_PLACE", "No place is known for the sunset. Choose one in the Clock & Weather widget on the desktop, or use fixed times.");
    const { place, ...chosen } = next;
    await this.service.saveSettings("night-light", next.schedule === "sun" ? { ...chosen, place } : { ...chosen, place: null }, who);
    // A save with the same values as before is not applied again: this makes sure of it.
    await this.apply(next, who);
    return this.read(who);
  }

  /** Undo, sync and any other save of the group. */
  async onSettingsChanged(settings, { user = null } = {}) {
    try { await this.apply(settings, this._user(user)); }
    catch (error) { throw notInForce("NIGHT_LIGHT_NOT_CHANGED", error?.message, error); }
  }

  /** Write the arguments; when they changed and night light is on, use them now. */
  async apply(settings, user) {
    const text = `APPMAGE_NIGHT_LIGHT=${wlsunsetArguments(settings)}\n`;
    if (text === this._written) return;
    const file = path.join(user.home, ".config", "appmage", "night-light.env");
    await mkdir(path.dirname(file), { recursive: true });
    await writeAtomic(file, text);
    this.service.chownToUser(file, user);
    await this.restart();
    this._written = text;
  }

  /** The choices as they are now, just before night light is turned on: the place may have changed since. */
  async refresh(user = null) {
    const who = this._user(user);
    await this.apply(await this.read(who), who);
  }

  /** Only a running one: a night light that is off stays off. Also after a new time zone. */
  async restart() {
    const processes = await this.appServer.getService("OSProcessService");
    const result = await processes.runUserCommand(["systemctl", "--user", "try-restart", UNIT], { timeout: 10_000 });
    if (!result?.success) refuse("NIGHT_LIGHT_FAILED", "Night light could not be changed.");
  }
}
