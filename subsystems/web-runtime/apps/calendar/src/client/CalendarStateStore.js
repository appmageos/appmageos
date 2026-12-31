import { ASK_AGAIN_MS, waitsToOpen } from "@appmage/app-sdk/waiting-to-open";
export const CALENDAR_VIEWS = ["month", "week", "day", "agenda"];
/** Shown: not switched off here (isVisible) and not hidden in its account (isHidden). The service applies the same rule to every query and write. */
export const calendarShown = (calendar) => Boolean(calendar) && calendar.isVisible !== false && !calendar.isHidden;
/** A calendar new events can go to: one the person can see and may write. */
export const calendarWritable = (calendar) => calendarShown(calendar) && calendar.capabilities?.create !== false;
/** What a new event gets when nothing else is said: its length, and its reminder (null: none). */
const EVENT_MINUTES = 60, REMINDER_MINUTES = 10;
/** How long a new event is when no end is given. */
export const newEventMinutes = (state) => state.defaultDurationMinutes || EVENT_MINUTES;
const whole = (value, least, most) => Number.isInteger(value) && value >= least && value <= most;
export class CalendarStateStore {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} }); }
  t(key, params) {
    if (this.appClient?.t) return this.appClient.t(key, params);
    if (typeof window !== "undefined" && window.appClient?.t) return window.appClient.t(key, params);
    return key;
  }
  constructor(appClient) {
    this.appClient = appClient;
    this.listeners = new Set();
    // Persisted preferences are untrusted: corrupt, out-of-range or unavailable storage falls back to the defaults.
    const stored = key => { try { return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null; } catch { return null; } };
    const savedView = CALENDAR_VIEWS.includes(stored("appmage.calendar.view")) ? stored("appmage.calendar.view") : "month";
    const savedFirstDay = ["0", "1"].includes(stored("appmage.calendar.firstDayOfWeek")) ? Number(stored("appmage.calendar.firstDayOfWeek")) : 1;
    const saved24h = stored("appmage.calendar.use24h");
    const savedLength = Number(stored("appmage.calendar.defaultDurationMinutes") ?? NaN), savedReminder = stored("appmage.calendar.defaultReminderMinutes");
    this.state = {
      defaultDurationMinutes: whole(savedLength, 5, 720) ? savedLength : EVENT_MINUTES,
      defaultReminderMinutes: savedReminder === "none" ? null : savedReminder !== null && savedReminder !== "" && whole(Number(savedReminder), 0, 40320) ? Number(savedReminder) : REMINDER_MINUTES,
      activeView: savedView, // "month" | "week" | "day" | "agenda"
      currentDate: new Date(),
      calendars: [],
      visibleCalendarIds: new Set(),
      occurrences: [],
      selectedOccurrence: null,
      selectedOccurrenceId: null,
      searchQuery: "",
      searchResults: [],
      isSearching: false,
      searchFailed: false,
      isSyncing: false,
      lastSyncAt: null,
      isLoading: false,
      firstDayOfWeek: savedFirstDay, // 0 = Sunday, 1 = Monday
      use24h: saved24h === "false" ? false : true,
      loaded: false,
      waiting: null, // why the events can't be read yet (OsWaitingToOpen.js)
      // Outcome of the last owning-RPC refresh. A failure is recorded here instead of silently leaving stale data.
      lastRefresh: { at: null, ok: null, error: null },
      // Outcome of the last sync request, per account (never reduced to "done").
      lastSync: null,
      // Changes an online calendar refused: { eventId, title, calendarName, operation }.
      failedUploads: [],
      conflicts: [],
      syncQuestions: [],
      syncFailed: false,
      // The last failed user action; the window shows it as a notice.
      error: null
    };
    this._initSocket();
  }
  _initSocket() {
    const socket = this.appClient?.socket || 
      (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._socket = socket;
      this._handlers = {
        "calendar-events-changed": () => { this.refreshOccurrences(); this.refreshUploads(); },
        "calendar-calendars-changed": async () => { this.refreshUploads(); await this.refreshCalendars(); this.refreshOccurrences(); },
        "calendar-conflict": () => this.refreshUploads(),
        "calendar-sync-state-changed": (payload) => {
          this.setState({ isSyncing: Boolean(payload?.isSyncing), lastSyncAt: payload?.lastSyncAt || this.state.lastSyncAt, ...(payload?.isSyncing ? {} : { syncFailed: payload?.ok === false }) });
          if (!payload?.isSyncing) this.refreshUploads(); // whatever the sync refused, met or asks about
        }
      };
      for (const [name, handler] of Object.entries(this._handlers)) socket.on(name, handler);
    }
  }
  /** Release the socket listeners this store owns; the window calls this from destroy(). */
  dispose() {
    for (const [name, handler] of Object.entries(this._handlers || {})) this._socket?.off?.(name, handler);
    this.listeners.clear();
    clearTimeout(this._askAgain);
    this.disposed = true;
  }
  /** The window injects its shared command executor; every view, dialog and menu runs user actions through it. */
  setExecutor(execute) { this._execute = execute; }
  execute(commandId, input = {}) {
    if (typeof this._execute !== "function") return Promise.reject(Object.assign(new Error("Calendar commands are not attached"), { code: "TARGET_NOT_READY" }));
    return this._execute(commandId, input);
  }
  /** Fire-and-forget form for event handlers: failures are logged and recorded, never thrown into the DOM event. */
  run(commandId, input = {}) {
    return this.execute(commandId, input).catch(err => {
      this.log.warn("Calendar command failed", { commandId, code: err.code, message: err.message });
      this.setState({ error: String(err.message || err).slice(0, 200), errorAt: Date.now() });
      return null;
    });
  }
  subscribe(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }
  setState(patch) {
    this.state = { ...this.state, ...patch };
    for (const cb of this.listeners) {
      try { cb(this.state); } catch (e) { this.log.error("listener error:", e); }
    }
  }
  async rpc(method, params = {}) {
    if (typeof this.appClient?.rpc === "function") {
      return this.appClient.rpc(method, params);
    }
    if (typeof this.appClient?.rpcClient?.call === "function") {
      return this.appClient.rpcClient.call(method, params);
    }
    if (typeof this.appClient?.callRpc === "function") {
      return this.appClient.callRpc(method, params);
    }
    if (typeof window !== "undefined") {
      const client = window.appClient || window.__AB_SESSION__?.appClient;
      if (typeof client?.rpc === "function") return client.rpc(method, params);
      if (typeof client?.rpcClient?.call === "function") return client.rpcClient.call(method, params);
      if (typeof client?.callRpc === "function") return client.callRpc(method, params);
    }
    throw new Error(`RPC client unavailable for ${method}`);
  }
  async init() {
    this.setState({ isLoading: true });
    try {
      await this.refreshCalendars();
      if (this.state.waiting) return;
      await this.refreshOccurrences();
      await this.refreshUploads();
    } catch (err) {
      this.log.error("init error:", err);
    } finally {
      this.setState({ isLoading: false, loaded: true });
    }
  }
  /**
   * Reads can overtake each other (an import in another window, quick paging). Only the newest answer is shown; whoever
   * asked for an older one waits for it.
   */
  _latest(what, read) {
    this._reads ||= new Map();
    let run = null;
    const newest = () => this._reads.get(what) === run;
    run = read(newest).then(() => (newest() ? undefined : this._reads.get(what)));
    this._reads.set(what, run);
    return run;
  }
  refreshCalendars() { return this._latest("calendars", (newest) => this._readCalendars(newest)); }
  async _readCalendars(newest) {
    try {
      const calendars = await this.rpc("CalendarRpc.listCalendars", {});
      if (!newest()) return;
      // Which calendars show is the service's (persisted) choice, read every time: a choice kept only
      // in this window never reached the Assistant's or the panel's queries, and was lost on reload.
      const waited = this.state.waiting;
      const visibleSet = new Set((Array.isArray(calendars) ? calendars : []).filter(calendarShown).map(cal => cal.id));
      this.setState({
        calendars: Array.isArray(calendars) ? calendars : [],
        visibleCalendarIds: visibleSet,
        waiting: null
      });
      if (waited) this._isOpen();
    } catch (err) {
      if (!newest() || this.disposed) return;
      const waiting = waitsToOpen(err);
      if (waiting) { this._waitToOpen(waiting); return; }
      this.log.error("listCalendars error:", err);
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
  }
  /** The events can't be read yet: say why, and look again until they can (the service also says so). */
  _waitToOpen(waiting) {
    this.setState({ waiting });
    clearTimeout(this._askAgain);
    this._askAgain = setTimeout(() => { void this.refreshCalendars(); }, this.askAgainMs ?? ASK_AGAIN_MS);
  }
  _isOpen() {
    clearTimeout(this._askAgain);
    void this.refreshOccurrences(); void this.refreshUploads();
    for (const resolve of (this._whenOpen || []).splice(0)) resolve();
  }
  /** Resolves once the events can be used: at once, unless Calendar waits for free space. */
  async opened() {
    if (this.state.waiting) await new Promise((resolve) => { (this._whenOpen ||= []).push(resolve); });
  }
  async refreshUploads() {
    const mine = this._uploadsRead = {}; // several events come at once: only the newest answer counts
    try {
      const [failed, conflicts, questions] = await Promise.all(["listFailedUploads", "listConflicts", "listSyncQuestions"].map((name) => this.rpc(`CalendarRpc.${name}`, {})));
      if (this._uploadsRead !== mine) return;
      this.setState({ failedUploads: Array.isArray(failed) ? failed : [], conflicts: Array.isArray(conflicts) ? conflicts : [], syncQuestions: Array.isArray(questions) ? questions : [] });
    } catch (err) {
      this.log.warn("listFailedUploads error:", { message: err.message });
    }
  }
  /** The person's answer about a calendar as a whole (see CalendarLossGuard on the server). */
  async answerSyncQuestion(calendarId, choice) {
    try { await this.rpc("CalendarRpc.answerSyncQuestion", { calendarId, choice }); }
    catch (err) {
      this.log.error("answerSyncQuestion error:", err);
      this.setState({ error: this.t("Your choice wasn't saved. Try again."), errorAt: Date.now() });
    }
    await this.refreshUploads(); await this.refreshOccurrences();
  }

  /** Keep one version of an event that was changed here and in its account: "local" or "remote". */
  async resolveConflict(conflictId, resolution) {
    try { await this.rpc("CalendarRpc.resolveConflict", { conflictId, resolution }); }
    catch (err) {
      this.log.error("resolveConflict error:", err);
      this.setState({ error: this.t("Your choice wasn't saved. Try again."), errorAt: Date.now() });
    }
    await this.refreshUploads(); await this.refreshOccurrences();
  }
  getDefaultCalendarId() {
    let saved = null;
    try { saved = typeof localStorage !== "undefined" ? localStorage.getItem("appmage.calendar.defaultCalendarId") : null; } catch { /* storage unavailable */ }
    // A hidden calendar is never the default: nothing is written to it.
    if (saved && this.state.calendars.some(c => c.id === saved && calendarWritable(c))) {
      return saved;
    }
    const googlePrimary = this.state.calendars.find(c => (c.providerType === "google" || c.accountId?.includes("google")) && c.isPrimary && calendarWritable(c));
    if (googlePrimary) return googlePrimary.id;
    const googleAny = this.state.calendars.find(c => (c.providerType === "google" || c.accountId?.includes("google")) && calendarWritable(c));
    if (googleAny) return googleAny.id;
    const firstWritable = this.state.calendars.find(calendarWritable);
    return firstWritable?.id || "";
  }
  /** Apply and persist display preferences (the one writer for the settings dialog and the contract). */
  applySettings({ view, firstDayOfWeek, use24h, defaultCalendarId, defaultDurationMinutes, defaultReminderMinutes, noDefaultReminder } = {}) {
    const remember = (key, value) => { try { localStorage.setItem(key, String(value)); } catch { /* storage unavailable: the preference lasts for this session only */ } };
    const patch = {};
    if (view !== undefined && CALENDAR_VIEWS.includes(view)) { patch.activeView = view; remember("appmage.calendar.view", view); }
    if (firstDayOfWeek === 0 || firstDayOfWeek === 1) { patch.firstDayOfWeek = firstDayOfWeek; remember("appmage.calendar.firstDayOfWeek", firstDayOfWeek); }
    if (typeof use24h === "boolean") { patch.use24h = use24h; remember("appmage.calendar.use24h", use24h); }
    if (whole(defaultDurationMinutes, 5, 720)) { patch.defaultDurationMinutes = defaultDurationMinutes; remember("appmage.calendar.defaultDurationMinutes", defaultDurationMinutes); }
    if (noDefaultReminder === true) { patch.defaultReminderMinutes = null; remember("appmage.calendar.defaultReminderMinutes", "none"); }
    else if (whole(defaultReminderMinutes, 0, 40320)) { patch.defaultReminderMinutes = defaultReminderMinutes; remember("appmage.calendar.defaultReminderMinutes", defaultReminderMinutes); }
    if (defaultCalendarId) remember("appmage.calendar.defaultCalendarId", defaultCalendarId);
    this.setState(patch);
  }

  setDefaultCalendarId(calendarId) {
    try { if (typeof localStorage !== "undefined") localStorage.setItem("appmage.calendar.defaultCalendarId", calendarId); } catch { /* storage unavailable */ }
    this.setState({});
  }
  _calculateRangeForCurrentView() {
    const { activeView, currentDate, firstDayOfWeek } = this.state;
    const curr = new Date(currentDate);
    let start, end;
    if (activeView === "month") {
      const firstOfMonth = new Date(curr.getFullYear(), curr.getMonth(), 1, 0, 0, 0, 0);
      const dayOffset = (firstOfMonth.getDay() - firstDayOfWeek + 7) % 7;
      start = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth(), firstOfMonth.getDate() - dayOffset, 0, 0, 0, 0);
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 42, 23, 59, 59, 999);
    } else if (activeView === "week") {
      const dayOffset = (curr.getDay() - firstDayOfWeek + 7) % 7;
      start = new Date(curr.getFullYear(), curr.getMonth(), curr.getDate() - dayOffset, 0, 0, 0, 0);
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, 23, 59, 59, 999);
    } else if (activeView === "day") {
      start = new Date(curr.getFullYear(), curr.getMonth(), curr.getDate(), 0, 0, 0, 0);
      end = new Date(curr.getFullYear(), curr.getMonth(), curr.getDate(), 23, 59, 59, 999);
    } else if (activeView === "agenda") {
      start = new Date(curr.getFullYear(), curr.getMonth(), curr.getDate(), 0, 0, 0, 0);
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 60, 23, 59, 59, 999);
    } else {
      start = new Date(curr.getFullYear(), curr.getMonth(), 1, 0, 0, 0, 0);
      end = new Date(curr.getFullYear(), curr.getMonth() + 1, 0, 23, 59, 59, 999);
    }
    return {
      start: start.toISOString(),
      end: end.toISOString()
    };
  }
  refreshOccurrences() { return this._latest("occurrences", (newest) => this._readOccurrences(newest)); }
  async _readOccurrences(newest) {
    try {
      const range = this._calculateRangeForCurrentView();
      const calendarIds = Array.from(this.state.visibleCalendarIds);
      const occurrences = await this.rpc("CalendarRpc.getOccurrences", {
        start: range.start,
        end: range.end,
        calendarIds,
        includeCancelled: false
      });
      if (!newest()) return;
      this.setState({
        occurrences: Array.isArray(occurrences) ? occurrences : [],
        lastRefresh: { at: Date.now(), ok: true, error: null }
      });
    } catch (err) {
      this.log.error("getOccurrences error:", err);
      if (!newest()) return;
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
  }
  setView(view) {
    if (this.state.activeView === view) return;
    try { if (typeof localStorage !== "undefined") localStorage.setItem("appmage.calendar.view", view); } catch { /* storage unavailable */ }
    this.setState({ activeView: view });
    return this.refreshOccurrences();
  }
  setDate(date) {
    this.setState({ currentDate: new Date(date) });
    return this.refreshOccurrences();
  }
  navigatePrevious() {
    const { activeView, currentDate } = this.state;
    const d = new Date(currentDate);
    if (activeView === "month") {
      d.setMonth(d.getMonth() - 1);
    } else if (activeView === "week") {
      d.setDate(d.getDate() - 7);
    } else if (activeView === "day") {
      d.setDate(d.getDate() - 1);
    } else if (activeView === "agenda") {
      d.setDate(d.getDate() - 14);
    }
    return this.setDate(d);
  }
  navigateNext() {
    const { activeView, currentDate } = this.state;
    const d = new Date(currentDate);
    if (activeView === "month") {
      d.setMonth(d.getMonth() + 1);
    } else if (activeView === "week") {
      d.setDate(d.getDate() + 7);
    } else if (activeView === "day") {
      d.setDate(d.getDate() + 1);
    } else if (activeView === "agenda") {
      d.setDate(d.getDate() + 14);
    }
    return this.setDate(d);
  }
  navigateToday() {
    return this.setDate(new Date());
  }
  /**
   * Show or hide a calendar, kept by the service (CalendarRpc.updateCalendar): every query (the
   * Assistant's, the panel's) then leaves a hidden one out. Showing one also clears its account's
   * hidden mark. Nothing is changed in the account itself.
   */
  async toggleCalendarVisibility(calendarId) {
    const show = !this.state.visibleCalendarIds.has(calendarId);
    const nextSet = new Set(this.state.visibleCalendarIds);
    if (show) nextSet.add(calendarId); else nextSet.delete(calendarId);
    this.setState({ visibleCalendarIds: nextSet });
    try {
      await this.rpc("CalendarRpc.updateCalendar", { calendarId, patch: show ? { isVisible: true, isHidden: false } : { isVisible: false } });
    } catch (err) {
      this.log.error("updateCalendar visibility error:", err);
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
    await this.refreshCalendars();
    return this.refreshOccurrences();
  }
  selectOccurrence(occurrence) {
    this.setState({
      selectedOccurrence: occurrence,
      selectedOccurrenceId: occurrence ? (occurrence.occurrenceId || occurrence.id) : null
    });
  }
  async createEvent(eventData) {
    try {
      const created = await this.rpc("CalendarRpc.createEvent", eventData);
      await this.refreshOccurrences();
      return created;
    } catch (err) {
      this.log.error("createEvent error:", err);
      throw err;
    }
  }
  async updateEvent(eventId, patch, scope = "event", notifyAttendees = "default") {
    try {
      const updated = await this.rpc("CalendarRpc.updateEvent", {
        eventId,
        patch,
        scope,
        notifyAttendees
      });
      await this.refreshOccurrences();
      return updated;
    } catch (err) {
      this.log.error("updateEvent error:", err);
      throw err;
    }
  }
  async deleteEvent(eventId, scope = "event", notifyAttendees = "default") {
    try {
      const res = await this.rpc("CalendarRpc.deleteEvent", {
        eventId,
        scope,
        notifyAttendees
      });
      this.setState({ selectedOccurrence: null, selectedOccurrenceId: null });
      await this.refreshOccurrences();
      return res;
    } catch (err) {
      this.log.error("deleteEvent error:", err);
      throw err;
    }
  }
  async respondToEvent(eventId, response, scope) {
    try {
      const res = await this.rpc("CalendarRpc.respondToEvent", { eventId, response, ...(scope ? { scope } : {}) });
      await this.refreshOccurrences();
      return res;
    } catch (err) {
      this.log.error("respondToEvent error:", err);
      this.setState({ error: this.t("Your answer wasn't saved. Try again."), errorAt: Date.now() });
      throw err;
    }
  }
  async search(query) {
    // A slower answer for an older search never replaces a newer one, not even one for the same words.
    const mine = this._search = {}, latest = () => this._search === mine;
    if (!query || !query.trim()) {
      this.setState({ searchQuery: "", searchResults: [], isSearching: false, searchFailed: false });
      return { results: [], latest: true };
    }
    this.setState({ searchQuery: query, searchResults: [], isSearching: true, searchFailed: false });
    try {
      const results = await this.rpc("CalendarRpc.searchEvents", { query, limit: 30 });
      if (!Array.isArray(results)) throw new Error("The search gave no list");
      if (latest()) this.setState({ searchResults: results, isSearching: false });
      return { results, latest: latest() };
    } catch (err) {
      this.log.error("search error:", err);
      if (latest()) this.setState({ isSearching: false, searchFailed: true });
      return { results: null, latest: latest() };
    }
  }
  /**
   * Ask the service to synchronize, re-read, then report honestly (docs/usage.md, Synchronization honesty): a failed,
   * missing or malformed answer rejects with SYNC_FAILED naming the failing accounts. Accounts that did sync may have
   * changed local data, so the re-read happens either way.
   */
  async syncNow() {
    this.setState({ isSyncing: true });
    try {
      let result = null, failure = null;
      try { result = await this.rpc("CalendarRpc.syncNow", {}); } catch (err) { failure = err; }
      const accounts = (Array.isArray(result?.accounts) ? result.accounts : []).slice(0, 32).map(item => ({
        accountId: String(item?.accountId ?? "").slice(0, 128), ok: item?.ok === true, error: item?.error ? String(item.error).slice(0, 200) : null
      }));
      this.setState({ lastSync: { ok: !failure && result?.success === true, coalesced: result?.coalesced === true, accounts } });
      await this.refreshCalendars();
      await this.refreshOccurrences();
      if (failure || result?.success !== true) {
        const failed = accounts.filter(item => !item.ok);
        const detail = failure ? String(failure.message || failure) : failed.length ? failed.map(item => `${item.accountId}: ${item.error || "failed"}`).join("; ") : "no result from the service";
        throw Object.assign(new Error(`Calendar synchronization failed (${detail})`.slice(0, 300)), { code: "SYNC_FAILED" });
      }
      return this.state.lastSync;
    } catch (err) {
      this.log.warn("syncNow error:", { message: err.message });
      throw err;
    } finally {
      this.setState({ isSyncing: false });
    }
  }
}
