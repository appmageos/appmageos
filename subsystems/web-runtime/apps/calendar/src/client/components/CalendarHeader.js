import { esc, safeUrl, safeColor } from "../escape.js";
import { dayOf } from "../dates.js";
export class CalendarHeader {
  t(key, params) {
    if (this.store?.t) return this.store.t(key, params);
    if (typeof window !== "undefined" && window.appClient?.t) return window.appClient.t(key, params);
    return key;
  }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this._mounted = false;
  }
  mount(parentEl) {
    this.container = parentEl;
    this._mounted = false;
    this.render(this.store.state);
  }
  onLanguageChanged(language, dir) {
    this._mounted = false;
    if (this.container && this.store?.state) {
      this.render(this.store.state);
    }
  }
  // Today, Previous/Next, the period, search, the view and Sync are in the window's title
  // bar (OsCalendarApp.titlebarSpec, each a calendar command). What stays here is what the search
  // found, shown under the bar as long as there are words in the search (docs/usage.md, Search).
  render(state) {
    if (!this.container) return;
    const { searchQuery, searchResults = [], isSearching, searchFailed } = state;
    if (!this._mounted) {
      this.container.innerHTML = `<div class="calendar-search-dropdown" id="calendar-search-dropdown" style="display:none;"></div><div class="calendar-search-said" id="calendar-search-said" role="status"></div>`;
      this._bindEvents();
      this._mounted = true;
      this._shownKey = null;
    }
    const dropdown = this.container.querySelector("#calendar-search-dropdown");
    if (!dropdown) return;
    const shows = !searchQuery?.trim() ? "" : isSearching ? "searching" : searchFailed ? "failed" : searchResults.length ? "list" : "none";
    const key = JSON.stringify([shows, searchQuery, searchResults.map(res => [res.id, res.title, res.startAtUtc || res.startDate, res.color])]);
    if (key === this._shownKey) return;
    this._shownKey = key;
    this._shows = shows;
    this._active = -1;
    const said = { searching: () => this.t("Searching…"), failed: () => this.t("The search didn't work."), none: () => this.t("No events found for \"{query}\"", { query: searchQuery }),
      list: () => this.t("Results for “{query}” ({count})", { query: searchQuery, count: searchResults.length }) }[shows]?.() || "";
    dropdown.innerHTML = shows === "list" ? `<div class="calendar-search-list" id="calendar-search-list" role="listbox" aria-label="${esc(said)}">${searchResults.map((res, i) => this._option(res, i)).join("")}</div>`
      : said ? `<div class="search-res-empty">${esc(said)}</div>${shows === "failed" ? `<button type="button" class="search-res-retry">${esc(this.t("Try again"))}</button>` : ""}` : "";
    // Read out by a screen reader, while the keyboard stays in the search field.
    this.container.querySelector("#calendar-search-said").textContent = said;
    dropdown.querySelectorAll(".search-result-item").forEach((item, i) => { item.onclick = () => this._choose(i); });
    dropdown.querySelectorAll(".search-res-retry").forEach((button) => { button.onclick = () => this._retry(); });
    this._open(Boolean(shows));
  }
  _option(res, i) {
    const day = res.allDay || !res.startAtUtc ? dayOf(res.startDate) : new Date(res.startAtUtc);
    return `
        <button type="button" class="search-result-item" id="calendar-search-option-${i}" role="option" aria-selected="false" tabindex="-1" data-event-id="${esc(res.id)}">
          <span class="search-res-color" style="background-color: ${esc(safeColor(res.color))}"></span>
          <span class="search-res-info">
            <span class="search-res-title" ${res.title ? "data-i18n-skip" : ""}>${esc(res.title || this.t("(Untitled)"))}</span>
            <span class="search-res-date">${day.toLocaleDateString(this.store.appClient?.tx?.currentLanguage || undefined, { month: "short", day: "numeric" })}</span>
          </span>
        </button>`;
  }
  /** The search field in this window's title bar. */
  _field() { return this.container?.closest?.(".oas-root")?.querySelector(".oas-tb-search-input") || null; }
  _open(open) {
    this._isOpen = open;
    this.container.querySelector("#calendar-search-dropdown").style.display = open ? "flex" : "none";
    const field = this._field();
    if (!field) return;
    for (const [name, value] of Object.entries({ role: "combobox", "aria-autocomplete": "list", "aria-haspopup": "listbox", "aria-expanded": String(open && this._shows === "list") })) field.setAttribute(name, value);
    if (open && this._shows === "list") field.setAttribute("aria-controls", "calendar-search-list"); else field.removeAttribute("aria-controls");
    if (!open) this._mark(-1);
  }
  _mark(active) {
    this._active = active;
    const items = [...this.container.querySelectorAll(".search-result-item")];
    items.forEach((item, i) => item.setAttribute("aria-selected", String(i === active)));
    const field = this._field();
    if (active < 0) { field?.removeAttribute("aria-activedescendant"); return; }
    field?.setAttribute("aria-activedescendant", items[active].id);
    items[active].scrollIntoView?.({ block: "nearest" });
  }
  async _choose(i) {
    const eventId = this.store.state.searchResults[i]?.id, field = this._field();
    if (!eventId) return;
    this._open(false);
    if (!(await this.store.run("calendar.event.select", { eventId }))) { this._open(true); return; }
    if (field) { field.value = ""; if (field.closest("[data-tb-search-open]")) field.blur(); } // a field with the keyboard in it keeps its words otherwise
    await this.store.run("calendar.search.set", { query: "" });
  }
  _retry() { return this.store.run("calendar.search.set", { query: this.store.state.searchQuery }); }
  _onKey(event) {
    const field = this._field();
    if (!field || event.target !== field || event.isComposing || !this._shows) return;
    const done = () => { event.preventDefault(); event.stopPropagation(); };
    if (event.key === "Escape" && this._isOpen) { done(); this._open(false); return; }
    // The words typed a moment ago may not have been searched yet: these are not their results.
    if (field.value !== this.store.state.searchQuery) return;
    const count = this._shows === "list" ? this.store.state.searchResults.length : 0;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      done();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (!this._isOpen) this._open(true);
      if (count) this._mark(this._active < 0 ? (step > 0 ? 0 : count - 1) : (this._active + step + count) % count);
    } else if (event.key === "Enter" && this._isOpen) {
      done();
      if (count) this._choose(Math.max(0, this._active));
      else if (this._shows === "failed") this._retry();
    }
  }
  _formatHeaderTitle(date, view) {
    const d = new Date(date), language = this.store.appClient?.tx?.currentLanguage || undefined;
    if (view === "month") {
      return d.toLocaleString(language, { month: "long", year: "numeric" });
    }
    if (view === "week") {
      const start = new Date(d);
      const dayOffset = (start.getDay() - this.store.state.firstDayOfWeek + 7) % 7;
      start.setDate(start.getDate() - dayOffset);
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      return new Intl.DateTimeFormat(language, { month: "short", day: "numeric", year: "numeric" }).formatRange(start, end);
    }
    if (view === "day") {
      return d.toLocaleString(language, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    }
    return this.t("Agenda from {date}", { date: d.toLocaleString(language, { month: "short", day: "numeric" }) });
  }
  _bindEvents() {
    if (this._outsideClick) return;
    // A click outside the results (and outside the title bar's search) hides them until they change.
    this._outsideClick = (e) => {
      // Where it was clicked, not where it is now: Try again is gone by the time this runs.
      if (this._isOpen && !e.composedPath().some((node) => node.matches?.(".calendar-search-dropdown, .oas-tb-search"))) this._open(false);
    };
    this._key = (e) => this._onKey(e);
    document.addEventListener("click", this._outsideClick);
    // not-a-text-field: it only acts on keys pressed in the title bar's search field, before the bar's own Escape
    document.addEventListener("keydown", this._key, true);
  }
  destroy() {
    if (!this._outsideClick) return;
    document.removeEventListener("click", this._outsideClick);
    document.removeEventListener("keydown", this._key, true);
    this._outsideClick = this._key = null;
  }
}
