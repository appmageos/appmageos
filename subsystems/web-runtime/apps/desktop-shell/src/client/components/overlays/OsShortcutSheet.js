import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { rowMatches, nextIndex, mergeRows } from "./shortcutSheetKeys.js";

/**
 * The keyboard shortcut sheet, opened with Super+/. Built from the live bindings in the
 * user's wayfire.ini (OSConfigurationRpc.listShortcuts, the same reader the Assistant answers
 * from), so it never lists a shortcut that isn't set. Search filters as you type; the arrow keys
 * move through the list, Escape clears the search and then closes.
 */

// Shortcut names by binding id (SHORTCUT_LABELS: the i18n scanner reads this map's values).
// A binding missing here shows the reader's own English description.
const SHORTCUT_LABELS = {
  "command:terminal": "Open Terminal",
  "command:dialer": "Open Phone",
  "command:agent": "Open the Assistant",
  "command:media": "Open Media",
  "command:files": "Open Files",
  "command:launcher": "Open the app launcher",
  "command:screenshot": "Take a screenshot",
  "command:quick_settings": "Open Quick Settings",
  "command:notifications": "Open notifications and calendar",
  "command:tasks": "Show background tasks",
  "command:shortcuts": "Show keyboard shortcuts",
  "command:lock": "Lock the screen",
  "command:logout": "Log out",
  "command:reboot": "Restart the computer",
  "command:shutdown": "Shut down the computer",
  "command:workspace_left": "Previous workspace",
  "command:workspace_right": "Next workspace",
  "command:workspace_overview": "Show all workspaces",
  "command:window_menu": "Open the window menu",
  "command:show_desktop": "Show the desktop",
  "command:volume_up": "Volume up",
  "command:volume_down": "Volume down",
  "command:volume_mute": "Mute",
  "command:media_play_pause": "Play or pause",
  "command:media_play_pause_hk": "Play or pause",
  "command:media_next": "Next track",
  "command:media_prev": "Previous track",
  "command:media_seek_forward": "Skip forward",
  "command:media_seek_backward": "Skip back",
  "wm-actions:minimize": "Minimize the window",
  "wm-actions:toggle_fullscreen": "Full screen",
  "wm-actions:toggle_maximize": "Maximize the window",
  "switcher:next_view": "Next window",
  "switcher:prev_view": "Previous window",
};
export class OsShortcutSheet extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    this.areas = [];
    this.query = "";
  }

  async render() {
    this.applyStyles();
    this.element = this.el("section", "os-shortcut-sheet");
    this.element.addEventListener("keydown", (event) => this.onKeyDown(event));
    return this.element;
  }

  /** Built while the desktop is idle, so the first open shows the list at once. */
  async prepare() {
    if (!this.element || this.areas?.length) return;
    const result = await this.rpc("OSConfigurationRpc.listShortcuts", { grouped: true }).catch(() => null);
    if (!result?.ok || !(result.areas || []).length || this.areas?.length) return;
    this.areas = result.areas;
    this.query = "";
    this.renderSheet();
  }

  async activate() {
    if (!this.element) return;
    this.query = "";
    // A reopened sheet shows the last list at once and refreshes it behind; the first
    // open shows a loading card that already has the sheet's full size, so nothing jumps.
    const kept = this.areas?.length ? this.element.querySelector(".oss-search") : null;
    if (kept) {
      // The last sheet is still in the (hidden) container: reset it instead of rebuilding it.
      kept.value = "";
      this.filter("");
      const body = this.element.querySelector(".oss-body");
      if (body) body.scrollTop = 0;
      requestAnimationFrame(() => kept.focus());
    } else if (this.areas?.length) {
      this.renderSheet();
      requestAnimationFrame(() => this.element?.querySelector(".oss-search")?.focus());
    } else {
      this.element.innerHTML = `<div class="oss-card" role="dialog" aria-modal="true" aria-label="${this.escape(this.t("Keyboard shortcuts"))}">
        <div class="oss-loading"><span class="spinner-border spinner-border-sm" aria-hidden="true"></span>${this.escape(this.t("Loading…"))}</div></div>`;
    }
    const result = await this.rpc("OSConfigurationRpc.listShortcuts", { grouped: true }).catch((error) => {
      this.log.warn("Keyboard shortcuts unavailable", { error: error.message });
      return null;
    });
    const areas = result?.ok ? result.areas || [] : (this.areas || []);
    const changed = JSON.stringify(areas) !== JSON.stringify(this.areas || []);
    const shown = Boolean(this.element?.querySelector(".oss-search"));
    this.areas = areas;
    if (changed || !shown) {
      const query = this.element?.querySelector(".oss-search")?.value || "";
      this.query = query;
      this.renderSheet();
      const search = this.element?.querySelector(".oss-search");
      if (search && query) { search.value = query; this.filter(query); }
      if (search && shown) search.focus();
    }
    if (!shown) requestAnimationFrame(() => this.element?.querySelector(".oss-search")?.focus());
  }

  /** The shortcut's name in the person's language. */
  titleOf(item) {
    if (SHORTCUT_LABELS[item.id]) return this.t(SHORTCUT_LABELS[item.id]);
    const dock = item.id.match(/^command:dock_(\d+)$/u);
    if (dock) return this.t("Open dock app {n}", { n: dock[1] });
    const ws = item.id.match(/^vswitch:binding_(\d+)$/u);
    if (ws) return this.t("Go to workspace {n}", { n: ws[1] });
    const does = String(item.does || item.id);
    return does.charAt(0).toUpperCase() + does.slice(1);
  }

  areaTitle(area) {
    switch (area) {
      case "apps": return this.t("Apps");
      case "windows": return this.t("Windows");
      case "workspaces": return this.t("Workspaces");
      case "media": return this.t("Sound and media");
      case "system": return this.t("System");
      default: return area;
    }
  }

  /** Key names that are words get translated; letters, digits and modifiers stay as printed on keys. */
  keyTitle(key) {
    switch (key) {
      case "Volume Up": return this.t("Volume Up");
      case "Volume Down": return this.t("Volume Down");
      case "Mute": return this.t("Mute");
      case "Next track": return this.t("Next track");
      case "Previous track": return this.t("Previous track");
      case "Print Screen": return this.t("Print Screen");
      case "Space": return this.t("Space");
      case "Up": return this.t("Up");
      case "Down": return this.t("Down");
      case "Left": return this.t("Left");
      case "Right": return this.t("Right");
      default: return key;
    }
  }

  keyCaps(keys) {
    return String(keys || "").split(" + ").map((key) => `<kbd>${this.escape(this.keyTitle(key))}</kbd>`).join('<span class="oss-plus" aria-hidden="true">+</span>');
  }

  renderSheet() {
    const html = this.areas.map((group) => `
      <section class="oss-area" data-area="${this.escape(group.area)}" aria-labelledby="oss-area-${this.escape(group.area)}">
        <h2 id="oss-area-${this.escape(group.area)}">${this.escape(this.areaTitle(group.area))}</h2>
        <ul role="list">${mergeRows(group.shortcuts, (item) => this.titleOf(item)).map((row) => {
          const keys = row.keys.join(` ${this.t("or")} `);
          return `<li class="oss-row" tabindex="-1" data-search="${this.escape(`${row.title} ${row.does} ${row.keys.join(" ")}`.toLowerCase())}" aria-label="${this.escape(`${row.title}: ${keys}`)}">
            <span class="oss-title">${this.escape(row.title)}</span><span class="oss-keys" data-i18n-skip>${row.keys.map((k) => this.keyCaps(k)).join(`<span class="oss-or">${this.escape(this.t("or"))}</span>`)}</span></li>`;
        }).join("")}</ul>
      </section>`);
    // Two flex columns balanced by row count, not CSS multi-column: WebKit's multicol
    // layout cost 100-150 ms of the sheet's first frame. The first column takes areas in order
    // until it holds about half the rows, so reading (and arrow) order stays area by area.
    const rows = this.areas.map((group) => (group.shortcuts || []).length + 2);
    const half = rows.reduce((a, b) => a + b, 0) / 2;
    let split = 0;
    for (let sum = 0; split < rows.length && sum + rows[split] / 2 <= half; split += 1) sum += rows[split];
    const sections = html.length ? `<div class="oss-col">${html.slice(0, Math.max(1, split)).join("")}</div><div class="oss-col">${html.slice(Math.max(1, split)).join("")}</div>` : "";
    this.element.innerHTML = `<div class="oss-card" role="dialog" aria-modal="true" aria-labelledby="oss-heading">
      <header class="oss-head">
        <h1 id="oss-heading">${this.escape(this.t("Keyboard shortcuts"))}</h1>
        <button type="button" class="os-icon-btn oss-close" aria-label="${this.escape(this.t("Close"))}"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
      </header>
      <input type="search" class="form-control oss-search" placeholder="${this.escape(this.t("Search shortcuts"))}" aria-label="${this.escape(this.t("Search shortcuts"))}" autocomplete="off" spellcheck="false">
      <div class="oss-body">${sections || `<p class="oss-empty">${this.escape(this.t("Could not read the keyboard shortcuts."))}</p>`}
        <p class="oss-empty oss-no-match" hidden>${this.escape(this.t("No shortcuts match."))}</p></div>
      <footer class="oss-foot">${this.escape(this.t("Change shortcuts in Settings, Keyboard."))}</footer>
    </div>`;
    this.element.querySelector(".oss-close")?.addEventListener("click", () => this.close());
    const search = this.element.querySelector(".oss-search");
    search?.addEventListener("input", () => this.filter(search.value));
  }

  /** Shows the rows whose name or keys hold every word typed. */
  filter(query) {
    this.query = String(query || "");
    let shown = 0;
    for (const area of this.element.querySelectorAll(".oss-area")) {
      let inArea = 0;
      for (const row of area.querySelectorAll(".oss-row")) {
        const match = rowMatches(row.dataset.search, this.query);
        row.hidden = !match;
        if (match) inArea += 1;
      }
      area.hidden = inArea === 0;
      shown += inArea;
    }
    const none = this.element.querySelector(".oss-no-match");
    if (none) none.hidden = shown > 0 || !this.areas.length;
  }

  visibleRows() {
    return [...this.element.querySelectorAll(".oss-row")].filter((row) => !row.hidden && !row.closest(".oss-area")?.hidden);
  }

  onKeyDown(event) {
    const search = this.element.querySelector(".oss-search");
    const rows = this.visibleRows();
    const index = rows.indexOf(document.activeElement);
    if (event.key === "Escape" && search?.value) {
      // First Escape clears the search; the next one closes (OsSystemOverlay's own handler).
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      this.filter("");
      search.focus();
      return;
    }
    const move = nextIndex(event.key, index, rows.length, { inSearch: document.activeElement === search || index < 0 });
    if (move !== null) {
      event.preventDefault();
      if (move < 0) search?.focus();
      else rows[move].focus();
      return;
    }
    // Typing on a row goes on into the search.
    if (index >= 0 && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) search?.focus();
  }

  close() {
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  escape(value) { const node = document.createElement("span"); node.textContent = String(value ?? ""); return node.innerHTML; }

  applyStyles() {
    if (document.getElementById("OsShortcutSheet-style")) return;
    const style = document.createElement("style");
    style.id = "OsShortcutSheet-style";
    style.textContent = `
      .os-shortcut-sheet{--oss-pad:clamp(12px,4vw,48px);position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:var(--oss-pad);box-sizing:border-box;background:color-mix(in srgb,var(--os-scrim-color,#000) 38%,transparent)}
      .oss-card{display:flex;flex-direction:column;inline-size:min(960px,100%);block-size:min(820px,calc(100dvh - 2 * var(--oss-pad)));max-block-size:min(820px,calc(100dvh - 2 * var(--oss-pad)));min-block-size:0;box-sizing:border-box;padding:var(--os-space-5,20px);gap:var(--os-space-3,12px);border-radius:var(--os-card-radius);background:var(--os-surface-overlay,var(--bs-body-bg));backdrop-filter:blur(var(--os-surface-overlay-blur,24px)) saturate(120%);border:1px solid color-mix(in srgb,var(--os-text-primary) 12%,transparent);color:var(--os-text-primary);box-shadow:0 24px 70px color-mix(in srgb,var(--os-shadow-color) 32%,transparent)}
      .oss-head{display:flex;align-items:center;justify-content:space-between;gap:var(--os-space-3,12px)}
      .oss-head h1{margin:0;font-size:var(--os-text-xl,1.25rem);font-weight:700}
      .oss-search{inline-size:100%}
      .oss-body{min-block-size:0;flex:1 1 auto;overflow:auto;display:flex;flex-wrap:wrap;align-items:flex-start;column-gap:var(--os-space-6,24px);padding-inline-end:var(--os-space-1,4px)}
      .oss-col{flex:1 1 300px;min-inline-size:0}
      .oss-body > .oss-empty{flex:1 1 100%}
      .oss-area{break-inside:avoid;margin-block-end:var(--os-space-4,16px)}
      .oss-area h2{margin:0 0 var(--os-space-2,8px);font-size:var(--os-text-sm,.8rem);font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--os-text-secondary)}
      .oss-area ul{list-style:none;margin:0;padding:0}
      .oss-row{display:flex;align-items:center;justify-content:space-between;gap:var(--os-space-3,12px);padding:6px var(--os-space-2,8px);border-radius:var(--os-radius-sm,6px);font-size:var(--os-text-base,.9rem);outline:none;transition:background var(--os-motion-duration-fast,120ms) var(--os-motion-easing-standard,ease)}
      .oss-row:hover{background:color-mix(in srgb,var(--os-text-primary) 6%,transparent)}
      .oss-row:focus-visible{background:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 16%,transparent)}
      :root:not([data-input-modality="pointer"]) .oss-row:focus-visible{box-shadow:inset 0 0 0 var(--os-focus-outline-width,2px) var(--os-focus-border,var(--os-accent))}
      .oss-title{min-inline-size:0;overflow:hidden;text-overflow:ellipsis}
      .oss-keys{display:flex;align-items:center;gap:3px;flex:none;direction:ltr}
      .oss-keys kbd{min-inline-size:1.6em;padding:2px 7px;border-radius:var(--os-radius-xs,4px);background:color-mix(in srgb,var(--os-text-primary) 9%,transparent);border:1px solid color-mix(in srgb,var(--os-text-primary) 16%,transparent);border-block-end-width:2px;color:var(--os-text-primary);font:600 var(--os-text-xs,.75rem)/1.4 var(--bs-font-monospace,monospace);text-align:center;box-shadow:none}
      .oss-plus{color:var(--os-text-secondary);font-size:var(--os-text-xs,.75rem)}
      .oss-or{margin-inline:4px;color:var(--os-text-secondary);font-size:var(--os-text-xs,.75rem)}
      .oss-empty,.oss-loading{margin:var(--os-space-4,16px) 0;color:var(--os-text-secondary);display:flex;gap:var(--os-space-2,8px);align-items:center}
      .oss-empty[hidden]{display:none}
      .oss-foot{font-size:var(--os-text-sm,.8rem);color:var(--os-text-secondary)}
      @media (max-width:560px){.oss-card{padding:var(--os-space-3,12px)}.oss-row{flex-wrap:wrap}}
      @media (prefers-reduced-motion:reduce){.oss-row{transition:none}}
    `;
    document.head.append(style);
  }
}
