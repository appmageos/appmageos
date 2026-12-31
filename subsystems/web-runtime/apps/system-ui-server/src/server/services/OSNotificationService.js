import { openPrinterSettings } from "../helpers/failed-print.js";
import { SENDER } from "../helpers/notification-sender.js";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { activeFocus, decide, listModes, normalizeMode, untilTime, BUILTIN_MODES, PRIORITIES } from "../desktop/FocusModes.js";
import { NotificationSummarizer, summarizable } from "../desktop/NotificationSummaries.js";
import { CLOSE_REASON, DEFAULT_ACTION, DbusNotificationSignals, dbusRecordId, normalizeDbusNotify } from "../desktop/FreedesktopNotifications.js";
import { notifyHomeData } from "../desktop/HomeDataNotice.js";
import { notifyCacheCleared } from "../desktop/CacheClearedNotice.js";
import { notifySettingsDamaged } from "../desktop/SettingsDamagedNotice.js";
import { serverText } from "../desktop/serverText.js";
import { readsAsSystem } from "../permissions/SystemName.js";
import { NetworkSignInNotice } from "../desktop/NetworkSignInNotice.js";
import { LowSpaceNotice } from "../desktop/LowSpaceNotice.js";
import { DiskNotConfirmedNotice } from "../desktop/DiskNotConfirmedNotice.js";
import { humanOnlyError } from "../helpers/agent-actor.js";
/** Where a first-party notification opens its app (launch options DesktopAppRegistryService knows). */
const TARGET_KEYS = ["tab", "filePath", "url", "threadId", "contactId", "conversationId", "messageId", "eventId"];
/** Who made a notification. Only the system's own can carry something that runs or opens (`runs` below). */
export { SENDER };
/** How many of the newest notifications a summary without a model carries. */
const LATEST_WITHOUT_SUMMARY = 5;

// The system sound a notification plays. A server caller may name one of these events
// (the power service: battery-low); otherwise urgency and category choose.
const NOTIFICATION_SOUND_EVENTS = new Set(["battery-low", "dialog-error", "dialog-warning", "message-new-email", "message-new-instant", "complete"]);
export function notificationSoundEvent(notif = {}) {
  if (NOTIFICATION_SOUND_EVENTS.has(notif.soundEvent)) return notif.soundEvent;
  if (notif.urgency === "critical") return "dialog-warning";
  if (notif.category === "error") return "dialog-error";
  if (notif.category === "email" || notif.category === "mail") return "message-new-email";
  return "message-new-instant";
}

export default class OSNotificationService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.notifications = [];
    this._nextId = 1;
    this.dbusLifetimes = new Map();
    this.dndEnabled = false;
    this.configService = null;
    // ActionInvoked / NotificationClosed back to D-Bus senders (created on first use).
    this.dbusSignals = config.dbusSignals || null;
  }

  _signals() {
    this.dbusSignals ||= new DbusNotificationSignals({ log: this.log });
    return this.dbusSignals;
  }

  _retireDbus(id) {
    const lifetime = this.dbusLifetimes.get(id);
    if (lifetime?.timer) clearTimeout(lifetime.timer);
    this.dbusLifetimes.delete(id);
  }

  /** Tells a D-Bus sender its notification is gone (never for first-party records). */
  _signalClosed(record, reason) {
    if (!record?.dbus?.id) return;
    this._retireDbus(record.id);
    this._signals().closed(record.dbus.id, reason).catch?.(() => {});
  }

  async initialize() {
    this._diskNotConfirmed = new DiskNotConfirmedNotice({ notifications: this, translate: () => serverText(this.appServer), log: this.log }).start();
    try { this.configService = await this.appServer.getService("OSConfigurationService"); } catch { this.configService = null; }
    try { await this.refreshFocus({ emit: false }); }
    catch (error) { this.log.warn(`Failed to load the focus mode: ${error.message}`); }
    // A schedule or an automatic rule can start or end a mode with nobody touching anything:
    // look once a minute and tell the desktop when the mode that is on changes.
    this._focusTimer = setInterval(() => { this.refreshFocus().catch(() => {}); }, 60_000);
    this._focusTimer.unref?.();
    // App data that could not move into the home at this login (appmage_user_dirs.py): say so once.
    this._homeDataTimer = setTimeout(() => {
      notifyHomeData({ appServer: this.appServer, notifications: this, translate: serverText, log: this.log }).catch(() => {});
      // Caches the low-space valve cleared before this sign-in (appmage_cache_policy.py): say so once.
      notifyCacheCleared({ appServer: this.appServer, notifications: this, translate: serverText, log: this.log }).catch(() => {});
      notifySettingsDamaged({ appServer: this.appServer, notifications: this, translate: serverText, log: this.log });
    }, 5_000);
    this._homeDataTimer.unref?.();
    // "Sign in to this network", once each time the network becomes blocked.
    Promise.resolve().then(() => this.appServer?.getService?.("PlatformCapabilityService")).then((platform) => {
      if (!platform?.onConnectivity || this._destroyed) return;
      this._networkSignIn = new NetworkSignInNotice({ platform, notifications: this, translate: () => serverText(this.appServer), log: this.log }).start();
    }).catch(() => {});
    // The one low-disk notice, from the one storage model (system-monitor-widgets.md, One resource monitor).
    Promise.resolve().then(() => this.appServer?.getService?.("SystemMetricsService")).then((metrics) => {
      if (!metrics?.onStorage || this._destroyed) return;
      this._lowSpace = new LowSpaceNotice({ metrics, notifications: this, translate: () => serverText(this.appServer), log: this.log }).start();
    }).catch(() => {});
  }

  async destroy() {
    this._destroyed = true;
    this._networkSignIn?.stop();
    this._lowSpace?.stop();
    this._diskNotConfirmed?.stop();
    if (this._focusTimer) clearInterval(this._focusTimer);
    if (this._homeDataTimer) clearTimeout(this._homeDataTimer);
    this._focusTimer = null;
    for (const id of this.dbusLifetimes.keys()) this._retireDbus(id);
    this.dbusSignals?.disconnect?.();
  }

  /** True while any focus mode is on (calls and sounds check this synchronously). */
  isDndEnabled() { return this.dndEnabled; }

  /** The stored notification settings, or null when they could not be read (not the same as none stored). */
  async _notificationSettings() {
    if (!this.configService?.getSettings) return {};
    // The minute focus timer runs outside any request: read as the session's own user, or every
    // read threw "Authenticated OS user context is required" and scheduled modes never applied
    // (VM `manual`, 2026-12-17: 84 identical warnings in 80 minutes).
    const read = () => this.configService.getSettings("notifications");
    try {
      const settings = (await (typeof this.configService.runAsSessionOwner === "function" ? this.configService.runAsSessionOwner(read) : read())) || {};
      this._settingsReadFailure = null;
      return settings;
    } catch (error) {
      // A session with no owner (greeter, root) fails the same way every minute: say it once.
      const reason = String(error?.message ?? error);
      if (this._settingsReadFailure !== reason) this.log?.warn?.(`Notification settings could not be read: ${reason}`);
      this._settingsReadFailure = reason;
      return null;
    }
  }

  async _presenting() {
    return Boolean((await Promise.resolve(this.appServer?.getService?.("PowerService")).catch(() => null))?.presenting);
  }

  /** What is on screen for the automatic rules: a full-screen window, the screen being shared. */
  async _focusContext(settings) {
    const modes = listModes(settings);
    const wantsFullscreen = modes.some((m) => m.auto.fullscreen);
    const wantsShare = modes.some((m) => m.auto.screenShare);
    const context = { fullscreen: false, screenShare: false, presenting: await this._presenting() };
    if (wantsFullscreen) {
      try {
        const windows = await (await this.appServer.getService("DesktopWindowService"))?.listWindows?.();
        context.fullscreen = Array.isArray(windows) && windows.some((w) => w.fullscreen && !w.minimized);
      } catch { /* no compositor: no full-screen rule */ }
    }
    if (wantsShare) {
      try {
        const sessions = (await this.appServer.getService("RemoteSessionService"))?.listActive?.() || [];
        context.screenShare = sessions.some((session) => session.mode === "shadow");
      } catch { /* remote sessions off */ }
      if (!context.screenShare) {
        try { context.screenShare = (await this.appServer.getService("CaptureService"))?.take?.state === "recording"; } catch { /* capture off */ }
      }
    }
    return context;
  }

  /** Works out which mode is on now; emits focus-changed (and the older dnd-state-changed) on a change. */
  async refreshFocus({ emit = true } = {}) {
    // A read that failed keeps the mode that is on: it used to count as "nothing stored", so the minute timer
    // turned a Do Not Disturb set by hand off with the setting still saved (test laptop, 2026-12-10: stored focusMode
    // "dnd", getDndState false, no write in between).
    const settings = await this._notificationSettings();
    if (settings === null) return this.focus ?? { mode: null, source: null, until: null };
    const focus = activeFocus(settings, new Date(), await this._focusContext(settings));
    this._settingsSnapshot = settings;
    const key = `${focus.mode?.id || "off"}|${focus.source || ""}|${focus.until || ""}`;
    const changed = key !== this._focusKey;
    this._focusKey = key;
    this.dndEnabled = Boolean(focus.mode);
    this.focus = focus;
    if (emit && changed) {
      this.appServer?.io?.emit("focus-changed", this._focusView(focus));
      this.appServer?.io?.emit("dnd-state-changed", { enabled: this.dndEnabled });
    }
    return focus;
  }

  _focusView(focus = this.focus || {}) {
    const mode = focus.mode;
    return { active: mode ? { id: mode.id, name: mode.name, icon: mode.icon, ...(mode.only ? { only: mode.only } : {}) } : null, source: focus.source || null, until: focus.until || null };
  }

  /** The focus mode on now, every mode, and each app's priority. */
  async getFocus() {
    const focus = await this.refreshFocus();
    const settings = this._settingsSnapshot || {};
    return { ...this._focusView(focus), modes: listModes(settings), appPriority: { ...(settings.appPriority || {}) }, priorities: [...PRIORITIES] };
  }

  async _saveNotificationSettings(update) {
    if (!this.configService?.updateSettingsStrict) throw Object.assign(new Error("Notification settings persistence is unavailable"), { code: "DND_UNAVAILABLE" });
    return this.configService.updateSettingsStrict("notifications", (settings) => update({ ...(settings || {}) }));
  }

  /**
   * Turns a focus mode on ("work", "dnd", a custom id) or off, for good or for `minutes`.
   * Off with minutes also holds a schedule off for that long.
   */
  async setFocusMode({ mode = "dnd", minutes = null, until: untilText = null, only = null } = {}) {
    // No mode named ("focus mode until 3") is Do Not Disturb; the call with no inputs at all was
    // refused "mode is required" and the turn went on to Work mode (2026-12-09 test laptop showcase b1).
    const id = String(mode || "dnd").trim().toLowerCase();
    const settings = (await this._notificationSettings()) ?? {};
    if (id !== "off" && !listModes(settings).some((m) => m.id === id)) {
      throw Object.assign(new Error(`No focus mode "${mode}". Modes: off, ${listModes(settings).map((m) => m.id).join(", ")}`), { code: "TARGET_NOT_FOUND" });
    }
    let mins = minutes === null || minutes === undefined ? null : Number(minutes);
    if (untilText !== null && untilText !== undefined && String(untilText).trim()) {
      const at = untilTime(untilText);
      if (!at) throw Object.assign(new Error(`until must be a time of day ("15:00", "3 pm") or an ISO time, not "${untilText}"`), { code: "INVALID_COMMAND_INPUT" });
      mins = Math.ceil((at.getTime() - Date.now()) / 60_000);
    }
    if (mins !== null && !(Number.isFinite(mins) && mins > 0 && mins <= 7 * 24 * 60)) throw Object.assign(new Error("minutes must be between 1 and 10080"), { code: "INVALID_COMMAND_INPUT" });
    const until = mins ? new Date(Date.now() + mins * 60_000).toISOString() : null;
    const focusOnly = id !== "off" && Array.isArray(only) && only.length ? await this._focusPeople(only) : null;
    const saved = await this._saveNotificationSettings((s) => ({ ...s, focusMode: id === "off" && !until ? null : id, focusUntil: until, dndEnabled: id !== "off", focusOnly }));
    if ((saved?.focusMode ?? null) !== (id === "off" && !until ? null : id)) throw Object.assign(new Error("Focus mode readback did not match"), { code: "READBACK_FAILED" });
    // Presentation mode holds notifications whatever is chosen here, so "off" ends it too.
    if (id === "off" && await this._presenting()) await (await this.appServer.getService("PowerService")).setPresentation(false);
    const focus = await this.refreshFocus();
    return { success: true, ...this._focusView(focus) };
  }

  /**
   * The people "only ... get through" names: a contact list ("Family") is its members' names,
   * addresses and numbers; a contact is theirs; anything else (an address, a number) as said.
   * A name that is neither a list nor a contact is refused, never kept as a silent no-op.
   */
  async _focusPeople(names) {
    const contacts = await Promise.resolve(this.appServer?.getService?.("UnifiedContactsService")).catch(() => null);
    const people = new Set();
    const labels = [];
    const add = (c) => {
      for (const v of [c?.displayName, ...(c?.emails || []).map((e) => e.value), ...(c?.phones || []).map((p) => p.value)]) if (v) people.add(String(v));
    };
    const lists = contacts ? await contacts.listLists?.().catch(() => []) : [];
    for (const raw of names.slice(0, 20)) {
      const name = String(raw || "").trim();
      if (!name) continue;
      if (/@|^\+?[\d\s()-]{7,}$/u.test(name)) { people.add(name); labels.push(name); continue; }
      const list = (Array.isArray(lists) ? lists : lists?.lists || []).find((l) => String(l.name || "").trim().toLowerCase() === name.toLowerCase().replace(/^(my|the)\s+/u, ""));
      if (list) {
        const members = await contacts.listContacts({ listId: list.id, limit: 200 }).catch(() => ({ contacts: [] }));
        (Array.isArray(members) ? members : members?.contacts || []).forEach(add);
        labels.push(`${list.name} (${Array.isArray(members) ? members.length : members?.contacts?.length || 0})`);
        continue;
      }
      const found = contacts ? (await contacts.searchContacts?.(name, { limit: 5 }).catch(() => []) || []).filter((c) => String(c.displayName || "").toLowerCase() === name.toLowerCase() || String(c.displayName || "").toLowerCase().split(/\s+/u)[0] === name.toLowerCase()) : [];
      if (!found.length) throw Object.assign(new Error(`No contact list or contact called "${name}". Lists: ${(Array.isArray(lists) ? lists : []).map((l) => l.name).join(", ") || "none"}.`), { code: "TARGET_NOT_FOUND" });
      found.forEach(add);
      labels.push(found.map((c) => c.displayName).join(", "));
    }
    return { people: [...people].slice(0, 200), label: labels.join(", ") };
  }

  /** Older on/off switch: on is Do Not Disturb, off is no focus mode. */
  async setDndEnabled(enabled) {
    if (typeof enabled !== "boolean") throw Object.assign(new Error("DND state must be a boolean"), { code: "INVALID_COMMAND_INPUT" });
    await this.setFocusMode({ mode: enabled ? "dnd" : "off" });
    return { success: true, enabled: this.dndEnabled };
  }

  /** Adds or edits a mode (a built-in keeps its id and name unless renamed). */
  async saveFocusMode(definition = {}) {
    const builtin = BUILTIN_MODES.some((b) => b.id === String(definition.id || "").toLowerCase());
    const mode = normalizeMode(definition, { builtin });
    const { builtin: _ignored, ...stored } = mode;
    const saved = await this._saveNotificationSettings((s) => ({ ...s, focusModes: { ...(s.focusModes || {}), [mode.id]: stored } }));
    if (!saved?.focusModes?.[mode.id]) throw Object.assign(new Error("Focus mode readback did not match"), { code: "READBACK_FAILED" });
    await this.refreshFocus();
    return { success: true, mode: listModes(saved).find((m) => m.id === mode.id) };
  }

  /** Removes a custom mode, or puts a built-in back to how it shipped. */
  async deleteFocusMode(id) {
    const key = String(id || "").trim().toLowerCase();
    const settings = (await this._notificationSettings()) ?? {};
    if (!listModes(settings).some((m) => m.id === key)) throw Object.assign(new Error(`No focus mode "${id}"`), { code: "TARGET_NOT_FOUND" });
    const saved = await this._saveNotificationSettings((s) => {
      const modes = { ...(s.focusModes || {}) };
      delete modes[key];
      return { ...s, focusModes: modes, ...(s.focusMode === key ? { focusMode: null, focusUntil: null, dndEnabled: false } : {}) };
    });
    if (saved?.focusModes?.[key]) throw Object.assign(new Error("Focus mode readback did not match"), { code: "READBACK_FAILED" });
    await this.refreshFocus();
    return { success: true, reset: BUILTIN_MODES.some((b) => b.id === key) };
  }

  /** urgent: gets through modes that allow urgent ones; normal; quiet: never pops up or sounds. */
  async setAppPriority(appId, priority) {
    const app = String(appId || "").trim();
    if (!app || app.length > 200) throw Object.assign(new Error("Say which app"), { code: "INVALID_COMMAND_INPUT" });
    if (!PRIORITIES.includes(priority)) throw Object.assign(new Error(`priority must be one of ${PRIORITIES.join(", ")}`), { code: "INVALID_COMMAND_INPUT" });
    const saved = await this._saveNotificationSettings((s) => {
      const map = { ...(s.appPriority || {}) };
      if (priority === "normal") delete map[app]; else map[app] = priority;
      return { ...s, appPriority: map };
    });
    if ((saved?.appPriority?.[app] || "normal") !== priority) throw Object.assign(new Error("App priority readback did not match"), { code: "READBACK_FAILED" });
    this._settingsSnapshot = saved;
    return { success: true, appId: app, priority };
  }

  /** Whether an incoming call from this person stays silent under the mode that is on. */
  silencesCall(person = null) {
    if (!this.focus?.mode) return false;
    return !decide({ appId: "org.appmage.Phone", person, category: "incoming-call" }, this._settingsSnapshot || {}, new Date(), {}).toast;
  }

  /** The summarizer, on the background-work model (created on first use). */
  _summarizer() {
    this.summarizer ||= new NotificationSummarizer({
      log: this.log,
      resolveModel: async () => {
        const agent = await this.appServer.getService("AIAgentService").catch(() => null);
        if (!agent?.inference?.chat) return null;
        const pick = await agent.backgroundModelFor?.({}).catch(() => null);
        const resolved = await agent.backendManager?.resolveBackend?.({ activity: "chat", capability: "chat", preferredBackend: pick?.backendId || undefined, model: pick?.model || undefined, requireAgentAccess: true }).catch(() => null);
        return resolved?.providerId && resolved?.model ? { provider: resolved.providerId, model: resolved.model } : null;
      },
      chat: async (provider, model, messages, opts) => {
        const agent = await this.appServer.getService("AIAgentService");
        return agent.inference.chat(provider, model, messages, opts);
      },
    });
    return this.summarizer;
  }

  /**
   * One line about a busy stack from one app, on the background-work model. Only on
   * request; cached until the stack changes; counts per app when summaries are off, no model is
   * set up or the model is too slow.
   */
  async summarizeApp({ appId = null, appName = null } = {}) {
    const items = this.notifications.filter((n) => (appId && n.appId === appId) || (appName && n.appName === appName));
    if (items.length < 2) throw Object.assign(new Error("There is nothing to summarize: fewer than two notifications from that app"), { code: "CONTROL_NOT_ACTIONABLE" });
    const name = items[0].appName || appName || appId;
    const result = await this._summarizer().summarize(`app:${name}`, items, (await this._notificationSettings()) ?? {});
    return { ...result, app: name };
  }

  /**
   * "what did I miss?": one line over everything in the notification centre, plus the
   * counts per app. The centre shows the same line, so both read one cached summary. `items` are fewer, kept
   * under a `name` of their own, for a conversation that may not be shown all.
   */
  async summarizeAll({ items = this.notifications, name = "all" } = {}) {
    if (!items.length) return { summary: "", ai: false, reason: "nothing", count: 0, cached: false, apps: [] };
    const settings = (await this._notificationSettings()) ?? {};
    const result = await this._summarizer().summarize(name, items, settings);
    const apps = new Map();
    for (const n of items) apps.set(n.appName || "System", (apps.get(n.appName || "System") || 0) + 1);
    // With no summary written (summaries off, no model) the counts alone said "one from
    // Calendar" to "anything new in my notifications?", not that the meeting moved to 3 pm
    // (2026-12-08 run 142647, g.notif.read4). The newest ones a model may read come with it.
    const latest = result.ai ? [] : summarizable(items, settings).slice(0, LATEST_WITHOUT_SUMMARY)
      .map((n) => ({ app: n.appName || "System", title: String(n.title || "").slice(0, 120), text: String(n.text || "").slice(0, 240) }));
    return { ...result, apps: [...apps].map(([app, count]) => ({ app, count })), ...(latest.length ? { latest } : {}) };
  }

  /** Leave one app's notifications out of summaries (never sent to a model), or put it back. */
  async setSummaryExcluded({ appId, excluded = true } = {}) {
    const app = String(appId || "").trim();
    if (!app || app.length > 200) throw Object.assign(new Error("Say which app"), { code: "INVALID_COMMAND_INPUT" });
    const saved = await this._saveNotificationSettings((s) => {
      const list = new Set(Array.isArray(s.summaryExcludedApps) ? s.summaryExcludedApps : []);
      if (excluded) list.add(app); else list.delete(app);
      return { ...s, summaryExcludedApps: [...list] };
    });
    if ((saved?.summaryExcludedApps || []).includes(app) !== Boolean(excluded)) throw Object.assign(new Error("Summary setting readback did not match"), { code: "READBACK_FAILED" });
    this._settingsSnapshot = saved;
    return { success: true, appId: app, excluded: Boolean(excluded) };
  }

  /**
   * A Notify call forwarded by the D-Bus daemon (appmage-dbus-daemon.py). Kept like any other record,
   * under "dbus-<id>", so clicking, dismissing and actions reach the sender; replaces_id replaces.
   */
  async addDbusNotification(data) {
    const notify = normalizeDbusNotify(data);
    if (!notify) throw Object.assign(new Error("D-Bus notification id is invalid"), { code: "INVALID_COMMAND_INPUT" });
    const id = dbusRecordId(notify.dbusId);
    this._retireDbus(id);
    const lifetime = { timeout: notify.expireTimeout };
    this.dbusLifetimes.set(id, lifetime);
    this.notifications = this.notifications.filter((item) => String(item.id) !== id);
    return this.addNotification({
      id, title: notify.title, text: notify.text, appName: notify.appName, icon: notify.icon,
      appId: notify.desktopEntry, urgency: notify.urgency, category: notify.category,
      resident: notify.resident, transient: notify.transient,
      actions: notify.actions, dbus: { id: notify.dbusId, desktopEntry: notify.desktopEntry },
    }, lifetime, SENDER.BUS).catch(error => {
      if (this.dbusLifetimes.get(id) === lifetime) this._retireDbus(id);
      throw error;
    });
  }

  /** CloseNotification from the sender: gone from the centre; the daemon itself answers with reason 3. */
  closeDbusNotification(dbusId) {
    const id = dbusRecordId(Number(dbusId));
    this._retireDbus(id);
    const found = this.notifications.some((item) => String(item.id) === id);
    if (found) {
      this.notifications = this.notifications.filter((item) => String(item.id) !== id);
      this.appServer?.io?.emit("notification-dismissed", { id });
    }
    return { success: true, found };
  }

  /** Text in the person's language for notifications from app backends that run here (Machines). */
  text() { return serverText(this.appServer); }

  /** An installed app's notification: a title and a text under the app's own name, nothing that runs. */
  addAppNotification(app, { title, text }) {
    return this.addNotification({
      title: String(title || "").slice(0, 120), text: String(text ?? "").slice(0, 1000),
      appId: String(app.id), appName: String(app.name || app.id).slice(0, 64), icon: app.icon || "app",
    }, null, SENDER.APP);
  }

  async addNotification(notif, lifetime = null, from = SENDER.SYSTEM) {
    const runs = from === SENDER.SYSTEM;
    // Only the system's own notifications carry the system's name.
    const named = notif.appName && (runs || !readsAsSystem(notif.appName));
    const appName = named ? notif.appName : runs ? "System" : (await this.text())("App");
    const id = notif.id || this._nextId++;
    // Generic active-window suppression: if the notification names an app and
    // that app's window is currently focused, keep the record in the center
    // but don't pop a transient toast (the user is already looking at it).
    let showToast = true;
    const person = notif.person && typeof notif.person === "object"
      ? { name: String(notif.person.name || "").slice(0, 200), address: String(notif.person.address || "").slice(0, 320), phone: String(notif.person.phone || "").slice(0, 64) }
      : null;
    // The focus mode on now and the app's priority decide whether it pops up and sounds.
    // Settings that can't be read now (a timer in the live session has no user) are the last ones read, so a
    // focus mode that is on still holds this back.
    const settings = (await this._notificationSettings()) ?? this._settingsSnapshot ?? {};
    const focus = decide({ appId: notif.appId || null, urgency: notif.urgency, person, category: notif.category }, settings, new Date(), this.focus?.mode ? { presenting: await this._presenting() } : await this._focusContext(settings));
    // A call, a reminder of an event and why a restart was stopped say something the app's own window doesn't.
    if (notif.appId && !["incoming-call", "calendar-reminder", "session-end"].includes(notif.category)) {
      try {
        const windows = await this.appServer.getService("DesktopWindowService");
        if (await windows?.isAppFocused?.(notif.appId)) showToast = false;
      } catch {}
    }
    // Focus and window lookups can finish after CloseNotification or a replacement.
    if (lifetime && this.dbusLifetimes.get(id) !== lifetime) return { id };
    const newNotif = {
      id,
      title: notif.title || "Notification",
      text: notif.text || notif.body || "",
      // When it came (ISO); the centre says "5 minutes ago". The word "Now" stayed on it for ever.
      time: new Date().toISOString(),
      appName,
      // Pages use a "bi-" name as a class: one icon name, nothing after it.
      icon: String(notif.icon || "").startsWith("bi-") && !/^bi-[a-z0-9-]{1,60}$/u.test(notif.icon) ? "" : notif.icon || "",
      // Who made it. A stored action runs only when the system did (_callRpc).
      from,
      // DesktopAppRegistry id to focus/launch when the notification is clicked
      // (e.g. "org.appmage.AppCenter") — optional, falls back to just dismissing.
      appId: notif.appId || null,
      category: notif.category || "general",
      // Kinds of the person's things a workflow read before it made this (PrivateNotifications.js).
      ...(runs && notif.holds?.length ? { holds: notif.holds } : {}),
      urgency: ["low", "normal", "critical"].includes(notif.urgency) ? notif.urgency : "normal",
      persistent: Boolean(notif.persistent),
      // freedesktop "resident": stays after it is clicked or an action runs (until dismissed).
      resident: Boolean(notif.resident),
      transient: Boolean(notif.transient),
      // A D-Bus sender's own id ({ id, desktopEntry }): its clicks and closes go back over D-Bus.
      dbus: notif.dbus && Number.isInteger(notif.dbus.id) ? { id: notif.dbus.id, desktopEntry: notif.dbus.desktopEntry || null } : null,
      // Where clicking it opens the app (first-party): launch options such as messageId, threadId, tab.
      target: runs ? OSNotificationService._target(notif.target) : null,
      // Never sent to a model for a summary (codes, private messages the app marks so).
      sensitive: Boolean(notif.sensitive),
      // false -> notification center keeps it, but no transient toast pops.
      toast: notif.toast === false ? false : (showToast && focus.toast),
      // How long a D-Bus sender wants it on screen (0: no end); without it the desktop decides.
      ...(from === SENDER.BUS && lifetime?.timeout >= 0 ? { popupMs: lifetime.timeout } : {}),
      person,
      // How the focus mode treated it (the centre and the toast host read this).
      focus: { mode: focus.mode, reason: focus.reason, priority: focus.priority, held: !focus.toast },
      // Structured payload carried back to the client (e.g. conversationId).
      data: runs && notif.data && typeof notif.data === "object" ? notif.data : {},
      // Inline-reply target: { rpc, params } -> submitReply() calls
      // rpc({ ...params, text }). Allowlisted in submitReply.
      replyTarget: (runs && notif.replyTarget && typeof notif.replyTarget === "object" && notif.replyTarget.rpc)
        ? { rpc: String(notif.replyTarget.rpc), params: notif.replyTarget.params && typeof notif.replyTarget.params === "object" ? notif.replyTarget.params : {} }
        : null,
      // A bus sender's buttons only report back to it; an app has none.
      actions: Array.isArray(notif.actions) && from !== SENDER.APP ? notif.actions.map(action => ({
        id: String(action.id || ""),
        label: String(action.label || action.id || "Action"),
        rpc: runs ? action.rpc || null : null,
        params: runs && action.params && typeof action.params === "object" ? action.params : {}
      })).filter(action => action.id) : []
    };
    
    // The same id replaces the earlier notification (freedesktop replaces_id semantics).
    if (notif.id != null) this.notifications = this.notifications.filter((n) => n.id !== id);
    this.notifications.unshift(newNotif);
    if (this.notifications.length > 50) {
      // The oldest goes, a critical one last: its pop-up stays until the person closes it.
      const oldest = this.notifications.findLastIndex((n, index) => index > 0 && n.urgency !== "critical");
      const [gone] = this.notifications.splice(oldest, 1); // -1: only critical ones, so the oldest of them
      this.appServer?.io?.emit("notification-dismissed", { id: gone.id });
      this._signalClosed(gone, CLOSE_REASON.EXPIRED);
    }

    // Positive values expire the record itself. Zero is indefinite and -1
    // keeps the centre's normal retention policy, independent of toast duration.
    if (lifetime?.timeout > 0) {
      lifetime.timer = setTimeout(() => {
        if (this.dbusLifetimes.get(id) !== lifetime) return;
        if (this.notifications.includes(newNotif)) this.dismissNotification(id, { reason: CLOSE_REASON.EXPIRED });
        else this._retireDbus(id);
      }, lifetime.timeout);
      lifetime.timer.unref?.();
    }

    this.log.info("Notification added", { count: this.notifications.length, urgency: newNotif.urgency });

    // Emit live notification event via socket.io
    const userId = this.contextManager.get("userId");
    if (this.appServer?.io) {
      if (userId && userId !== "public") {
        this.appServer.io.to(`userId:${userId}`).emit("notification-received", newNotif);
      } else {
        this.appServer.io.emit("notification-received", newNotif);
      }
    }

    if (focus.sound && newNotif.toast && newNotif.category !== "incoming-call") {
      try {
        // A system sound event. The focus mode was decided above with this notification's
        // own rules (its app's priority, the people a mode lets through), so the player doesn't again.
        const audioEngine = await this.appServer.getService("AudioEngineService");
        audioEngine?.playEvent?.(notificationSoundEvent({ ...notif, urgency: newNotif.urgency }), { category: "notification", focusChecked: true })
          .catch((error) => this.log.debug("Notification sound not played", { message: error?.message }));
      } catch (err) {
        // Non-fatal if audio service is not ready
      }
    }

    return newNotif;
  }

  listNotifications() {
    return this.notifications;
  }

  /** Only the launch options an app understands, as short strings. */
  static _target(target) {
    if (!target || typeof target !== "object") return null;
    const out = {};
    for (const key of TARGET_KEYS) {
      const value = target[key];
      if ((typeof value === "string" && value && value.length <= 2048) || (typeof value === "number" && Number.isFinite(value))) out[key] = String(value);
    }
    return Object.keys(out).length ? out : null;
  }

  /** Where a click opens the app: the record's target, else the ids its producer put in data. */
  static _openTarget(record) {
    return record.target || OSNotificationService._target(record.data) || {};
  }

  /**
   * Clicking a notification (freedesktop "default" action semantics). A default action is invoked
   * (ActionInvoked(id, "default") to a D-Bus sender, the declared RPC for a first-party one).
   * Otherwise the sending app is focused or opened, at the notification's target when it has one
   * (a mail opens that mail, a chat that conversation). Then it is closed, unless resident.
   */
  async activate(id) {
    const notification = this._notificationTarget(id);
    if ((notification.actions || []).some((action) => action.id === DEFAULT_ACTION)) {
      const result = await this.invokeAction(id, DEFAULT_ACTION);
      return { success: true, invoked: DEFAULT_ACTION, ...(result && typeof result === "object" ? { result } : {}) };
    }
    const appId = notification.appId || notification.dbus?.desktopEntry || null;
    let opened = null;
    if (appId) {
      try {
        const registry = await this.appServer.getService("DesktopAppRegistryService");
        const launched = await registry.launchApp(appId, { ...OSNotificationService._openTarget(notification), startupIntent: "default" });
        opened = launched?.success === false ? null : appId;
        if (!opened) this.log.warn("Notification app did not open", { appId, error: launched?.error });
      } catch (error) {
        this.log.warn("Notification app did not open", { appId, error: error?.message });
      }
    }
    const keep = notification.resident || notification.persistent;
    if (!keep && this.notifications.includes(notification)) this.dismissNotification(notification.id);
    return { success: true, opened, dismissed: !keep };
  }

  dismissNotification(id, { reason = CLOSE_REASON.DISMISSED } = {}) {
    if (!(["string", "number"].includes(typeof id)) || (typeof id === "number" && !Number.isFinite(id)) || !String(id).length || String(id).length > 256 || /[\u0000-\u001f]/u.test(String(id))) throw Object.assign(new Error("Notification ID is invalid"), { code: "INVALID_COMMAND_INPUT" });
    const targetId = String(id);
    const matches = this.notifications.filter(item => String(item.id) === targetId);
    if (matches.length > 1) throw Object.assign(new Error("Notification ID is not unique"), { code: "AMBIGUOUS_TARGET" });
    this.notifications = this.notifications.filter(n => String(n.id) !== targetId);
    this.appServer?.io?.emit("notification-dismissed", { id: targetId });
    if (matches.length) this._signalClosed(matches[0], reason);
    return { success: true };
  }

  // rpcName -> allowed methods invokable from a notification action button.
  static ACTION_ALLOWLIST = {
    // "<Box> wants the microphone": Allow turns it on for that Box only.
    MachinesComponentRpc: ["allowBoxDevice"],
    VoipRpc: ["answer", "answerWithAgent", "reject", "hangup", "dial", "detachAgent", "answerConsult"],
    ChatRpc: ["markConversationRead", "quickReply"],
    // A reply to a mail from its notification.
    MailRpc: ["quickReply"],
    // An older notification may still hold applyNow or startUpdate: they open Settings too (_callRpc).
    UpdateRpc: ["applyNow", "startUpdate", "openSettings"],
    // An Assistant approval answered from its notification.
    AiAgentRpc: ["answerApproval"],
    // Cancel on the scheduled logout/restart/shutdown indicator.
    SessionEndRpc: ["cancelSchedule"],
    // "Allow <computer> to sync?" opens Settings; allowing happens there, never from the notification.
    AccountSyncRpc: ["openSettings"],
    // "Your document wasn't printed" opens Settings at Printers.
    SystemRpc: ["openPrinterSettings"],
    // "Sign in to this network" opens the portal page the connectivity signal names.
    PlatformRpc: ["openNetworkSignIn"],
    // "Virtual machines and Android are now kept apart" opens Settings at Firewall.
    FirewallRpc: ["openSettings"],
    // "Sign back in as ..." on the installed system's first login (the live session's account).
    AppMageAccountRpc: ["signBackIn", "dismissSignBackIn", "openAiUsage", "openPlan"],
    // A download from an app window (AppDownloadBridge.js): answered by the desktop, not by an RPC class.
    AppDownloadRpc: ["cancel", "retry"]
  };

  /** Buttons with which the person speaks for themselves. Nobody presses them for the person, the Assistant neither. */
  static PERSON_ONLY = new Set(["AiAgentRpc.answerApproval", "VoipRpc.answerConsult", "VoipRpc.detachAgent", "VoipRpc.answerWithAgent"]);

  /** Runs what a notification stores, with its creator's rights: only the system's own may run anything. */
  async _callRpc(rpcTarget, params, from) {
    if (from !== SENDER.SYSTEM) throw Object.assign(new Error("Only a system notification can run an action"), { code: "PERMISSION_DENIED" });
    if (!rpcTarget || !/^[A-Za-z][A-Za-z0-9]*Rpc\.[A-Za-z][A-Za-z0-9]*$/.test(rpcTarget)) {
      throw new Error("Invalid RPC target");
    }
    const [rpcName, methodName] = rpcTarget.split(".");
    const allowed = OSNotificationService.ACTION_ALLOWLIST[rpcName];
    if (!allowed || !allowed.includes(methodName)) {
      throw new Error(`Notification RPC action is not allowed: ${rpcTarget}`);
    }
    if (rpcName === "VoipRpc") {
      const voip = await this.appServer.getService("VoipService");
      if (methodName === "dial") return voip.dial(params);
      return methodName === "answerConsult" ? voip.answerConsult(params.callId, params.answer) : voip[methodName](params.callId);
    }
    if (rpcName === "ChatRpc") {
      const chat = await this.appServer.getService("UnifiedChatService");
      if (methodName === "markConversationRead") return chat.markConversationRead(params.conversationId);
      if (methodName === "quickReply") return chat.quickReply(params.conversationId, params.text);
    }
    if (rpcName === "MailRpc") {
      const mail = await this.appServer.getService("UnifiedMailService");
      if (methodName === "quickReply") return mail.quickReply(params.messageId, params.text);
    }
    if (rpcName === "AiAgentRpc") {
      const agent = await this.appServer.getService("AIAgentService");
      return agent.answerApproval(params.approvalId, params.approved === true, { channel: "notification" });
    }
    if (rpcName === "SessionEndRpc") {
      return (await this.appServer.getService("SessionEndService")).cancelSchedule();
    }
    if (rpcName === "MachinesComponentRpc") {
      // Machines' own services register under its app id.
      return (await this.appServer.getService("org.appmage.Machines::MachinesService")).boxManager.allowBoxDevice(params.boxId, params.device);
    }
    if (rpcName === "AppMageAccountRpc") {
      const account = await this.appServer.getService("AppMageAccountService");
      // The AI usage notice (aiAllowance.js): View usage opens Settings, Upgrade the plan page.
      if (methodName === "openAiUsage") return account.openAiUsage();
      if (methodName === "openPlan") return account.openPlan();
      return methodName === "signBackIn" ? account.signBackIn() : account.dismissSignBackIn();
    }
    if (rpcName === "AppDownloadRpc") {
      if (typeof params?.downloadId !== "string") throw new Error("A download id is required");
      this.appServer.io.emit("app-download:control", { op: methodName, downloadId: params.downloadId });
      return { success: true };
    }
    if (rpcName === "PlatformRpc") {
      return (await this.appServer.getService("PlatformCapabilityService")).openNetworkSignIn();
    }
    if (rpcName === "FirewallRpc") {
      return (await this.appServer.getService("FirewallService")).openSettings();
    }
    if (rpcName === "AccountSyncRpc") {
      return (await this.appServer.getService("AccountSyncService")).openSettings();
    }
    if (rpcName === "SystemRpc") return openPrinterSettings(this.appServer);
    if (rpcName === "UpdateRpc") {
      // Downloading and installing need an administrator's approval, which Settings asks for.
      return (await this.appServer.getService("OSUpdateService")).openSettings();
    }
    throw new Error(`Unhandled RPC: ${rpcTarget}`);
  }

  async invokeAction(id, actionId, { byPerson = false } = {}) {
    const notification = this._notificationTarget(id);
    if (typeof actionId !== "string" || !actionId || actionId.length > 128 || /[\u0000-\u001f]/u.test(actionId)) throw Object.assign(new Error("Notification action ID is invalid"), { code: "INVALID_COMMAND_INPUT" });
    const actions = (notification.actions || []).filter(item => item.id === actionId);
    if (actions.length > 1) throw Object.assign(new Error("Notification action identity is ambiguous"), { code: "AMBIGUOUS_TARGET" });
    if (!actions.length) throw Object.assign(new Error("Notification action not found"), { code: "TARGET_NOT_FOUND" });
    const action = actions[0];
    if (!byPerson && OSNotificationService.PERSON_ONLY.has(action.rpc)) throw humanOnlyError("NotificationRpc.invokeAction");
    // A D-Bus sender runs its own action: ActionInvoked to it, then closed unless resident.
    if (notification.dbus) {
      return this._runNotificationOperation(notification, async () => {
        const delivered = await this._signals().actionInvoked(notification.dbus.id, actionId);
        if (!delivered) throw Object.assign(new Error("The app that sent this notification is not listening"), { code: "ACTION_FAILED" });
        return { success: true, actionId };
      }, !notification.resident);
    }
    return this._runNotificationOperation(notification, () => this._callRpc(action.rpc, action.params, notification.from),
      !(notification.persistent || notification.resident) || ["answer", "reject", "dismiss", "markread"].includes(actionId));
  }

  // Inline reply from a notification toast.
  async submitReply(id, text) {
    const notification = this._notificationTarget(id);
    if (!notification.replyTarget) throw Object.assign(new Error("Notification does not support inline reply"), { code: "CONTROL_NOT_ACTIONABLE" });
    if (typeof text !== "string" || !text.trim() || text.length > 4000) throw Object.assign(new Error("Bounded nonempty reply text required"), { code: "INVALID_COMMAND_INPUT" });
    return this._runNotificationOperation(notification, () => this._callRpc(notification.replyTarget.rpc, { ...notification.replyTarget.params, text: text.trim() }, notification.from), true);
  }

  _notificationTarget(id) {
    if (!["string", "number"].includes(typeof id) || (typeof id === "number" && !Number.isFinite(id)) || !String(id) || String(id).length > 256 || /[\u0000-\u001f]/u.test(String(id))) throw Object.assign(new Error("Notification ID is invalid"), { code: "INVALID_COMMAND_INPUT" });
    const matches = this.notifications.filter(item => String(item.id) === String(id));
    if (matches.length > 1) throw Object.assign(new Error("Notification identity is ambiguous"), { code: "AMBIGUOUS_TARGET" });
    if (!matches.length) throw Object.assign(new Error("Notification not found"), { code: "TARGET_NOT_FOUND" });
    return matches[0];
  }

  async _runNotificationOperation(notification, operation, dismiss) {
    this._pendingNotificationOperations ||= new WeakSet();
    if (this._pendingNotificationOperations.has(notification)) throw Object.assign(new Error("Notification operation already running"), { code: "CONTROL_NOT_ACTIONABLE" });
    this._pendingNotificationOperations.add(notification);
    try {
      const result = await operation();
      if (result === false || result?.ok === false || result?.success === false) throw Object.assign(new Error("Notification operation was rejected"), { code: "ACTION_FAILED" });
      const current = this.notifications.filter(item => String(item.id) === String(notification.id));
      if (current.length > 1 || (current.length === 1 && current[0] !== notification)) throw Object.assign(new Error("Notification changed during operation"), { code: "STALE_TARGET", phase: "backend-returned" });
      // Owning call/chat services may retire their own card on success. Do not
      // report a false failure or dismiss a replacement with the same public ID.
      if (dismiss && current.length) this.dismissNotification(notification.id);
      return result;
    } finally { this._pendingNotificationOperations.delete(notification); }
  }

  clearAll(expectedIds) {
    if (this.notifications.some(item => typeof item.id !== "string" && !(typeof item.id === "number" && Number.isFinite(item.id)))) throw Object.assign(new Error("Notification identity is missing"), { code: "AMBIGUOUS_TARGET" });
    const removedIds = this.notifications.map(item => String(item.id));
    if (removedIds.some(id => !id || id.length > 256 || /[\u0000-\u001f]/u.test(id)) || new Set(removedIds).size !== removedIds.length) {
      throw Object.assign(new Error("Notification identities cannot be verified"), { code: "AMBIGUOUS_TARGET" });
    }
    if (expectedIds !== undefined && (!Array.isArray(expectedIds) || expectedIds.length !== removedIds.length || new Set(expectedIds).size !== expectedIds.length || expectedIds.some(id => !removedIds.includes(id)))) throw Object.assign(new Error("Notification snapshot changed before clearing"), { code: "STALE_TARGET" });
    const removed = this.notifications;
    this.notifications = [];
    for (const record of removed) this._signalClosed(record, CLOSE_REASON.DISMISSED);
    return { success: true, removedIds };
  }
}
