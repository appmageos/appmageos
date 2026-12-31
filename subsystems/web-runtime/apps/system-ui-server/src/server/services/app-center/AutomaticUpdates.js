import { environmentMedia } from "../../helpers/availability.js";
import { sessionConnectivity } from "../../helpers/network-problem.js";
import { isOffline } from "../PlatformCapabilityService.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const FIRST_MS = 5 * MINUTE;
const LOOK_EVERY_MS = 6 * HOUR;
const RETRY_WAITING_MS = 20 * MINUTE;
const AFTER_FAILURE_MS = 24 * HOUR;
const TELL_EVERY_MS = 24 * HOUR;
const LOW_BATTERY_PERCENT = 30;
export const SETTINGS = "app-updates";

/** Why an app is not updated by itself. App Center and the Assistant have a sentence for each. */
export const WAITS = Object.freeze(["in-use", "too-new", "busy"]);
export const ASKS = Object.freeze(["permissions", "publisher", "name", "keeps-data", "no-way-back", "review", "unknown"]);
export const waits = reason => ({ wait: reason });
export const asks = (reason, details) => ({ ask: reason, ...(details ? { details } : {}) });
export const READY = Object.freeze({ ready: true });

/** For a task: the version it is about to install may differ from the one that was looked at before it waited its turn. */
export function assertReady(answer) {
  if (answer.ready !== true) throw Object.assign(new Error("This update can't be made without the person now"), { code: "NOT_AUTOMATIC", answer });
}

/** What the source found out only while updating. Everything else is a failure. */
const NOT_YET = { APP_IN_USE: waits("in-use"), PERMISSIONS_ADDED: asks("permissions"), KEY_CHANGED: asks("publisher"), BOX_RAM_BUSY: waits("busy") };

export const notYet = error => error.answer || (Object.hasOwn(NOT_YET, error.code || "") ? { ...NOT_YET[error.code], ...(error.added ? { details: error.added } : {}) } : null);
const sameQuestion = (a, b) => a.state === b.state && a.reason === b.reason && String(a.details) === String(b.details);

/**
 * Updates apps by themselves (unified-app-center.md §17). A source says what may happen without the person through
 * `automatic(app)`: { ready }, { wait: reason } or { ask: reason }. A source without it always asks. The update itself is
 * the same task the Update button starts, with `automatic: true`, so that the source checks again right before the change.
 */
export class AutomaticUpdates {
  constructor(center, { now = Date.now, media = environmentMedia } = {}) {
    Object.assign(this, { center, now, media, results: null, timer: null, running: null });
  }

  get appServer() { return this.center.appServer; }

  start() { this.schedule(FIRST_MS); }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  schedule(delay) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.look().then(
      ({ waiting }) => this.schedule(waiting ? RETRY_WAITING_MS : LOOK_EVERY_MS),
      error => { this.center.log.warn("Automatic app updates stopped early", { code: error.code, error: error.message }); this.schedule(LOOK_EVERY_MS); }
    ), delay);
    this.timer.unref?.();
  }

  async settings() {
    const config = await this.appServer.getService("OSConfigurationService");
    const { automatic, manual } = await config.getSettings(SETTINGS) || {};
    return { automatic: automatic !== false, manual: manual || {} };
  }

  async set({ enabled, provider, appId }) {
    if (Boolean(provider) !== Boolean(appId)) throw new Error("Name the provider and the app, or neither for all apps.");
    if (provider) this.center.providers.get(provider);
    const config = await this.appServer.getService("OSConfigurationService");
    await config.updateSettingsStrict(SETTINGS, current => {
      if (!provider) return { ...current, automatic: enabled };
      const ids = new Set(current.manual?.[provider] || []);
      if (enabled) ids.delete(appId); else ids.add(appId);
      return { ...current, manual: { ...current.manual, [provider]: [...ids] } };
    });
    // Turned on again: look soon, not in six hours.
    if (enabled) this.schedule(MINUTE);
    return this.state();
  }

  /** What the switches say and what became of each app at the last look. */
  async state() {
    const { automatic, manual } = await this.settings();
    const { lookedAt = null, waitingFor = null, apps = {} } = await this.load();
    return { enabled: automatic, off: Object.entries(manual).flatMap(([provider, ids]) => ids.map(appId => ({ provider, appId }))),
      lookedAt, waitingFor: automatic ? waitingFor : null, apps: Object.values(apps) };
  }

  /** Why nothing may start now, or null. */
  async hold() {
    if (await this.media() === "live") return "live-session";
    if (isOffline(await sessionConnectivity(this.appServer))) return "offline";
    const platform = await this.appServer.getService("PlatformCapabilityService").then(service => service.getState()).catch(() => null);
    if (platform?.operational?.["network.metering"]?.state === "degraded") return "metered";
    const metrics = await this.appServer.getService("SystemMetricsService").catch(() => null);
    const { battery, externalPower } = metrics?.getPowerState?.() || {};
    if (battery?.available && !battery.charging && !externalPower?.online && Number(battery.percentage) <= LOW_BATTERY_PERCENT) return "battery";
    if (this.center.activeInstalls?.size) return "busy";
    return null;
  }

  /** One look at a time; a second caller gets the running one. */
  look() { return this.running ||= this.asOwner(() => this.lookNow()).finally(() => { this.running = null; }); }

  /** A timer has no request, and so no person whose settings are read. */
  async asOwner(run) {
    const config = await this.appServer.getService("OSConfigurationService");
    return config.runAsSessionOwner ? config.runAsSessionOwner(run) : run();
  }

  async lookNow() {
    const { automatic, manual } = await this.settings();
    if (!automatic) return { waiting: false };
    const first = await this.hold();
    if (first) return this.held(first);
    // The look goes on now: what it waited for before is over.
    if ((await this.load()).waitingFor) await this.save({ ...await this.load(), waitingFor: null });
    const { apps: updates, unchecked } = await this.center.listUpdates();
    const before = (await this.load()).apps || {};
    const apps = {};
    let waitingFor = null;
    for (const app of updates) {
      const key = `${app.provider}:${app.id}`, version = String(app.latestVersion || app.version || "");
      const entry = { provider: app.provider, appId: app.id, name: app.name || app.id, version };
      if (manual[app.provider]?.includes(app.id)) continue;
      const last = before[key]?.version === version ? before[key] : null;
      // What can be asked without starting the update is asked again each time: a version can keep its number and change.
      if ((last?.state === "asks" && last.tried) || (last?.state === "failed" && this.now() - last.at < AFTER_FAILURE_MS)) { apps[key] = last; continue; }
      // The connection, the charger or the switch can change while the app before was updated.
      waitingFor ||= await this.hold() || (!await this.allowed(app) ? "off" : null);
      if (waitingFor) { apps[key] = { ...entry, state: "waiting", reason: waitingFor, at: this.now() }; continue; }
      const outcome = await this.update(app);
      if (outcome) apps[key] = { ...entry, ...outcome, at: this.now(), ...(last?.told && sameQuestion(last, outcome) ? { told: true } : {}) };
    }
    // A source that could not be asked now keeps what was said about its apps.
    for (const { provider } of unchecked) for (const [key, entry] of Object.entries(before)) if (entry.provider === provider) apps[key] ||= entry;
    const toldAt = await this.tell(Object.values(apps), (await this.load()).toldAt || 0);
    await this.save({ lookedAt: this.now(), waitingFor, toldAt, apps });
    this.appServer.io?.emit("app-center-automatic-updates-changed", {});
    return { waiting: Boolean(waitingFor) || Object.values(apps).some(entry => entry.state === "waiting" && entry.reason !== "too-new") };
  }

  async held(reason) {
    await this.save({ ...await this.load(), waitingFor: reason });
    return { waiting: true };
  }

  async allowed({ provider, id }) {
    const { automatic, manual } = await this.settings();
    return automatic && !manual[provider]?.includes(id);
  }

  /** Null when the app was updated, else what became of it. */
  async update(app) {
    const source = this.center.providers.get(app.provider);
    try {
      const answer = source.automatic ? await source.automatic(app) : asks("review");
      if (answer.ready !== true) return this.outcome(answer);
      await this.center.update(app.provider, app.id, { ...answer.options, automatic: true, waitForResult: true });
      return null;
    } catch (error) {
      const answer = notYet(error);
      if (answer) return { ...this.outcome(answer), ...(error.answer ? {} : { tried: true }) };
      // The connection went away in the middle: that says nothing about the app.
      if (await this.hold() === "offline") return this.outcome(waits("offline"));
      // Stopped by the person: like a failure, it is not started again in twenty minutes.
      this.center.log.warn("An app was not updated by itself", { provider: app.provider, app: app.id, code: error.code, error: error.message });
      return { state: "failed", reason: error.code === "CANCELLED" ? "cancelled" : "failed" };
    }
  }

  outcome({ wait, ask, details }) {
    if (wait) return { state: "waiting", reason: wait };
    return { state: "asks", reason: ask || "unknown", ...(details ? { details } : {}) };
  }

  /** One notification a day at most, for apps that ask and were not named in one yet. Returns when the last one was shown. */
  async tell(entries, toldAt) {
    const fresh = entries.filter(entry => entry.state === "asks" && !entry.told);
    if (!fresh.length || this.now() - toldAt < TELL_EVERY_MS) return toldAt;
    try {
      const notifications = await this.appServer.getService("OSNotificationService");
      const t = await notifications.text();
      const names = fresh.slice(0, 3).map(entry => entry.name).join(", ") + (fresh.length > 3 ? ", …" : "");
      await notifications.addNotification({ id: "app-updates-ask", appId: "org.appmage.AppCenter", appName: t("App Center"), icon: "arrow-up-circle",
        title: t("App updates need you"), text: t("{apps}: see why in App Center › Library.", { apps: names }) });
      for (const entry of fresh) entry.told = true;
      return this.now();
    } catch (error) {
      this.center.log.warn("The notification about app updates could not be shown", { error: error.message });
      return toldAt;
    }
  }

  async load() { return this.results ||= (await this.center.readState()).automaticUpdates || {}; }

  async save(results) {
    this.results = results;
    await this.center.writeState({ automaticUpdates: results }, "automaticUpdates");
  }
}
