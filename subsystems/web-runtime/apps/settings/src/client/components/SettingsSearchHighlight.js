// Settings search keyboard model, like GNOME Settings and macOS System Settings:
// while a person types, the sidebar is filtered and its TOP result is highlighted (focus ring plus
// aria-activedescendant on the search box), but nothing opens. Up/Down move the highlight, Enter opens
// the highlighted page (and outlines the matching setting on it, if one matches), Escape clears the
// search and leaves the page that is open. A new query moves the highlight back to the top. With no
// match the sidebar says so and Enter does nothing. Clicking a result opens it as before.

import { ROW_FLASH_CLASS, ROW_FLASH_STYLES } from "./panels/helpers/settingRowHighlight.js";

export const HIGHLIGHT_CLASS = "search-highlight";
const ROWS = ".settings-row, .os-list-row, .form-group, label, .settings-card";

export class SettingsSearchHighlight {
  constructor(shell) {
    this.shell = shell;
    this.index = -1;
    this.input = null;
  }

  get log() { return this._log || (this._log = this.shell?.log || new window.Logger(this.constructor.name)); }

  root() { return this.shell.element || this.shell.container || null; }

  /** The sidebar entries the current query shows, in sidebar order (none while nothing is typed). */
  results() {
    if (!String(this.shell.searchQuery || "").trim()) return [];
    return [...(this.root()?.querySelectorAll(".settings-sidebar .sidebar-btn") || [])].filter((button) => button.style.display !== "none");
  }

  current() { return this.results()[this.index] || null; }

  /** The query changed: the top result is highlighted again (or none, with no query or no match). */
  reset() {
    this.index = this.results().length ? 0 : -1;
    this.paint();
  }

  move(delta) {
    const results = this.results();
    if (!results.length) return null;
    this.index = this.index < 0 ? 0 : (this.index + delta + results.length) % results.length;
    this.paint();
    return results[this.index].dataset.tab;
  }

  paint() {
    const root = this.root();
    const results = this.results();
    const highlighted = results[this.index] || null;
    root?.querySelectorAll(`.settings-sidebar .${HIGHLIGHT_CLASS}`).forEach((button) => {
      if (button !== highlighted) { button.classList.remove(HIGHLIGHT_CLASS); button.removeAttribute("aria-selected"); }
    });
    if (highlighted) {
      if (!highlighted.id) highlighted.id = `settings-nav-${highlighted.dataset.tab}`;
      highlighted.classList.add(HIGHLIGHT_CLASS);
      highlighted.setAttribute("aria-selected", "true");
      highlighted.scrollIntoView?.({ block: "nearest" });
    }
    if (this.input) {
      if (highlighted) this.input.setAttribute("aria-activedescendant", highlighted.id);
      else this.input.removeAttribute("aria-activedescendant");
    }
    const query = String(this.shell.searchQuery || "").trim();
    const empty = root?.querySelector(".settings-search-empty");
    if (empty) {
      empty.hidden = !(query && !results.length);
      empty.textContent = empty.hidden ? "" : this.shell.t("No settings match \"{query}\"", { query });
    }
    this.shell.notifyStateChange?.();
  }

  /** Enter: open the highlighted page. Resolves with its id, or null when nothing is highlighted. */
  async open(openPage = (id) => this.shell.openPanel(id)) {
    const button = this.current();
    if (!button) return null;
    const panelId = button.dataset.tab;
    const query = String(this.shell.searchQuery || "").trim();
    if (this.shell.activeTab !== panelId) await openPage(panelId);
    this.flashMatchingRow(query);
    return panelId;
  }

  /** Outline the first setting on the open page whose text contains the query (a keyword hit names a page, not a row). */
  flashMatchingRow(query, { ms = 2200 } = {}) {
    const q = String(query || "").trim().toLowerCase();
    const content = this.root()?.querySelector(".settings-content");
    if (q.length < 3 || !content) return null;
    const row = [...content.querySelectorAll(ROWS)].find((node) => node.textContent.replace(/\s+/gu, " ").toLowerCase().includes(q));
    if (!row) return null;
    if (typeof document !== "undefined" && !document.getElementById("os-assistant-row-flash-styles")) {
      const style = document.createElement("style");
      style.id = "os-assistant-row-flash-styles";
      style.textContent = ROW_FLASH_STYLES;
      document.head.appendChild(style);
    }
    row.scrollIntoView?.({ block: "center", behavior: "auto" });
    row.classList.add(ROW_FLASH_CLASS);
    clearTimeout(row._searchFlashTimer);
    row._searchFlashTimer = setTimeout(() => row.classList.remove(ROW_FLASH_CLASS), ms);
    return row;
  }

  /**
   * Keys in the title bar's search box. `sync()` applies the typed text first when the title bar has
   * not sent it yet (it waits a moment after each key), so Enter always acts on what is shown.
   */
  bindInput(input, { sync = () => {}, clear = () => {}, open } = {}) {
    if (!input || this.input === input) return;
    this.input = input;
    const nav = this.root()?.querySelector(".sidebar-nav");
    if (nav) { if (!nav.id) nav.id = "settings-sidebar-nav"; input.setAttribute("aria-controls", nav.id); }
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        sync();
        this.move(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        sync();
        this.open(open).catch((error) => this.log.warn("Search result did not open", { error: error?.message }));
      } else if (event.key === "Escape" && (input.value || this.shell.searchQuery)) {
        event.preventDefault();
        clear();
      }
    });
  }
}

export default SettingsSearchHighlight;
