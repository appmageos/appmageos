export const CALENDAR_VIEWS = ["month", "week", "day", "agenda"];
/** Shown: not switched off here (isVisible) and not hidden in its account (isHidden). The service applies the same rule to every query and write. */
export const calendarShown = (calendar) => Boolean(calendar) && calendar.isVisible !== false && !calendar.isHidden;
/** A calendar new events can go to: one the person can see and may write. */
export const calendarWritable = (calendar) => calendarShown(calendar) && calendar.capabilities?.create !== false;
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
    this.state = {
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
      isSyncing: false,
      lastSyncAt: null,
      isLoading: false,
      firstDayOfWeek: savedFirstDay, // 0 = Sunday, 1 = Monday
      use24h: saved24h === "false" ? false : true,
      loaded: false,
      // Outcome of the last owning-RPC refresh. A failure is recorded here instead of silently leaving stale data.
      lastRefresh: { at: null, ok: null, error: null },
      // Outcome of the last sync request, per account (never reduced to "done").
      lastSync: null,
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
        "calendar-events-changed": () => { this.refreshOccurrences(); },
        "calendar-calendars-changed": async () => { await this.refreshCalendars(); this.refreshOccurrences(); },
        "calendar-sync-state-changed": (payload) => {
          this.setState({ isSyncing: Boolean(payload?.isSyncing), lastSyncAt: payload?.lastSyncAt || this.state.lastSyncAt });
        }
      };
      for (const [name, handler] of Object.entries(this._handlers)) socket.on(name, handler);
    }
  }
  /** Release the socket listeners this store owns; the window calls this from destroy(). */
  dispose() {
    for (const [name, handler] of Object.entries(this._handlers || {})) this._socket?.off?.(name, handler);
    this.listeners.clear();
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
      await this.refreshOccurrences();
    } catch (err) {
      this.log.error("init error:", err);
    } finally {
      this.setState({ isLoading: false, loaded: true });
    }
  }
  async refreshCalendars() {
    try {
      const calendars = await this.rpc("CalendarRpc.listCalendars", {});
      // Which calendars show is the service's (persisted) choice, read every time: a choice kept only
      // in this window never reached the Assistant's or the panel's queries, and was lost on reload.
      const visibleSet = new Set((Array.isArray(calendars) ? calendars : []).filter(calendarShown).map(cal => cal.id));
      this.setState({
        calendars: Array.isArray(calendars) ? calendars : [],
        visibleCalendarIds: visibleSet
      });
    } catch (err) {
      this.log.error("listCalendars error:", err);
      this.setState({ lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
    }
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
  applySettings({ view, firstDayOfWeek, use24h, defaultCalendarId } = {}) {
    const remember = (key, value) => { try { localStorage.setItem(key, String(value)); } catch { /* storage unavailable: the preference lasts for this session only */ } };
    const patch = {};
    if (view !== undefined && CALENDAR_VIEWS.includes(view)) { patch.activeView = view; remember("appmage.calendar.view", view); }
    if (firstDayOfWeek === 0 || firstDayOfWeek === 1) { patch.firstDayOfWeek = firstDayOfWeek; remember("appmage.calendar.firstDayOfWeek", firstDayOfWeek); }
    if (typeof use24h === "boolean") { patch.use24h = use24h; remember("appmage.calendar.use24h", use24h); }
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
  async refreshOccurrences() {
    try {
      const range = this._calculateRangeForCurrentView();
      const calendarIds = Array.from(this.state.visibleCalendarIds);
      const occurrences = await this.rpc("CalendarRpc.getOccurrences", {
        start: range.start,
        end: range.end,
        calendarIds,
        includeCancelled: false
      });
      this.setState({
        occurrences: Array.isArray(occurrences) ? occurrences : [],
        lastRefresh: { at: Date.now(), ok: true, error: null }
      });
    } catch (err) {
      this.log.error("getOccurrences error:", err);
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
  async respondToEvent(eventId, response) {
    try {
      const res = await this.rpc("CalendarRpc.respondToEvent", { eventId, response });
      await this.refreshOccurrences();
      return res;
    } catch (err) {
      this.log.error("respondToEvent error:", err);
      throw err;
    }
  }
  async search(query) {
    if (!query || !query.trim()) {
      this.setState({ searchQuery: "", searchResults: [], isSearching: false });
      return;
    }
    this.setState({ searchQuery: query, isSearching: true });
    try {
      const results = await this.rpc("CalendarRpc.searchEvents", { query, limit: 30 });
      // A slower answer for an older query must not overwrite the results of a newer one.
      if (this.state.searchQuery === query) this.setState({ searchResults: Array.isArray(results) ? results : [], isSearching: false });
    } catch (err) {
      this.log.error("search error:", err);
      if (this.state.searchQuery === query) this.setState({ isSearching: false, lastRefresh: { at: Date.now(), ok: false, error: String(err.message || err).slice(0, 200) } });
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
