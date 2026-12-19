import { esc, safeUrl, safeColor } from "../escape.js";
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
    this._debounceTimer = null;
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
  // bar (OsCalendarApp.titlebarSpec, each a calendar command). What stays here is the list of
  // search results, shown under the bar while a search is active.
  render(state) {
    if (!this.container) return;
    const { searchQuery, searchResults = [], isSearching } = state;
    if (!this._mounted) {
      this.container.innerHTML = `<div class="calendar-search-dropdown" id="calendar-search-dropdown" role="listbox" style="display:none;"></div>`;
      this._bindEvents();
      this._mounted = true;
    }
    const dropdown = this.container.querySelector("#calendar-search-dropdown");
    if (!dropdown) return;
    const key = JSON.stringify([isSearching, searchQuery, searchResults.map(res => [res.id, res.title, res.startAtUtc || res.startDate, res.color])]);
    if (key === this._shownKey && !this._dismissed) return;
    if (key !== this._shownKey) this._dismissed = false;
    this._shownKey = key;
    if (this._dismissed) { dropdown.style.display = "none"; return; }
    if (isSearching && searchResults.length > 0) {
      dropdown.style.display = "flex";
      dropdown.setAttribute("aria-label", this.t("Search events..."));
      dropdown.innerHTML = searchResults.map(res => `
        <button type="button" class="search-result-item" role="option" data-event-id="${esc(res.id)}">
          <span class="search-res-color" style="background-color: ${esc(safeColor(res.color))}"></span>
          <span class="search-res-info">
            <span class="search-res-title">${esc(res.title || "(Untitled)")}</span>
            <span class="search-res-date">${new Date(res.startAtUtc || res.startDate).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
          </span>
        </button>
      `).join("");
      dropdown.querySelectorAll(".search-result-item").forEach(item => {
        item.onclick = async () => {
          const eventId = item.getAttribute("data-event-id");
          this._dismissed = true;
          dropdown.style.display = "none";
          if (await this.store.run("calendar.event.select", { eventId })) await this.store.run("calendar.search.set", { query: "" });
        };
      });
    } else if (isSearching && searchQuery && searchResults.length === 0) {
      dropdown.style.display = "flex";
      dropdown.innerHTML = `<div class="search-res-empty">${esc(this.t("No events found for \"{query}\"", { query: searchQuery }))}</div>`;
    } else {
      dropdown.style.display = "none";
      dropdown.innerHTML = "";
    }
  }
  _formatHeaderTitle(date, view) {
    const d = new Date(date);
    if (view === "month") {
      return d.toLocaleString("default", { month: "long", year: "numeric" });
    }
    if (view === "week") {
      const start = new Date(d);
      const dayOffset = (start.getDay() - this.store.state.firstDayOfWeek + 7) % 7;
      start.setDate(start.getDate() - dayOffset);
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      if (start.getMonth() === end.getMonth()) {
        return `${start.toLocaleString("default", { month: "short" })} ${start.getDate()} – ${end.getDate()}, ${start.getFullYear()}`;
      }
      return `${start.toLocaleString("default", { month: "short" })} ${start.getDate()} – ${end.toLocaleString("default", { month: "short" })} ${end.getDate()}, ${end.getFullYear()}`;
    }
    if (view === "day") {
      return d.toLocaleString("default", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    }
    return `Agenda · From ${d.toLocaleString("default", { month: "short", day: "numeric" })}`;
  }
  _bindEvents() {
    // A click outside the results (and outside the title bar's search) hides them until they change.
    if (!this._outsideClick) {
      this._outsideClick = (e) => {
        if (e.target?.closest?.(".calendar-search-dropdown, .oas-tb-search")) return;
        const dropdown = this.container?.querySelector("#calendar-search-dropdown");
        if (dropdown && dropdown.style.display !== "none") { this._dismissed = true; dropdown.style.display = "none"; }
      };
      document.addEventListener("click", this._outsideClick);
    }
  }
  destroy() {
    if (this._outsideClick) document.removeEventListener("click", this._outsideClick);
    this._outsideClick = null;
  }
}
