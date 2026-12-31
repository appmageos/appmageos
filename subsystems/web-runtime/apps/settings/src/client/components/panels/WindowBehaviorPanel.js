// Settings > Windows. Snapping (edges and grid), the workspace-local dock, reopening apps at their last
// size, position and workspace (separate options), reopening the open apps after a restart, apps
// remembering their own state, and the saved window layouts (placement profiles).
// Design: project/docs/architecture/design/ui/window-memory-snapping-and-app-state.md
import { escapeHtml as esc } from "@appmage/app-sdk";
const GROUP = "desktop-behavior";
const SAVE_REFUSED = { NO_WINDOW: "No open windows to save.", LIMIT: "There are too many saved layouts. Delete one first." };

const TOGGLES = [
  { key: "snapToEdges", icon: "bi-layout-split", label: "Snap to screen edges", help: "Drag a window to an edge or a corner to fill that half or quarter. Drag it to the top to fill the screen." },
  { key: "snapToGrid", icon: "bi-grid-3x3", label: "Snap to grid", help: "When you move or resize a window, its edges line up on a grid." },
  { key: "rememberSize", icon: "bi-arrows-angle-expand", label: "Reopen apps at their last size", help: "An app opens as big as it was when you last used it." },
  { key: "rememberPosition", icon: "bi-arrows-move", label: "Reopen apps where they were", help: "An app opens in the place you left it." },
  { key: "rememberWorkspace", icon: "bi-grid-1x2", label: "Reopen apps on their last workspace", help: "An app opens on the workspace it was last on, and you go there." },
  { key: "reopenAppsOnLogin", icon: "bi-arrow-clockwise", label: "Reopen my apps after a restart", help: "When you log in, the apps you had open open again, in their places.", off: true },
  { key: "rememberAppState", icon: "bi-bookmark-check", label: "Apps remember their settings", help: "Apps keep how you left them, like the calculator's mode and its history." },
];

// The dock and Alt+Tab local to the workspace, each workspace with its own pinned apps.
const WORKSPACE_TOGGLES = [
  { key: "isolateWorkspaces", icon: "bi-window-stack", label: "Show only this workspace's windows", help: "The dock and Alt+Tab show only the windows on the workspace you are on, and each workspace has its own pinned apps. Off: one dock for every workspace." },
];

// When a window stops responding (you can't click or type in it).
const FROZEN_TOGGLES = [
  { key: "frozenShellAutoReload", icon: "bi-arrow-repeat", label: "Fix the panel and dock by themselves", help: "If the panel, dock or another part of the desktop stops responding, it reloads by itself." },
  { key: "frozenAppCrashReport", icon: "bi-bug", label: "Keep a crash report (for developers)", help: "When a frozen app is reloaded, keep a core dump so the cause can be found. Off unless you are debugging.", off: true },
];
const FROZEN_WAITS = [3, 5, 10, 20, 30];

const GRID_SIZES = [["fine", "Fine"], ["medium", "Medium"], ["coarse", "Coarse"]];


export function isOn(behavior, toggle) {
  const value = behavior?.[toggle.key];
  return toggle.off ? value === true : value !== false;
}

export default class WindowBehaviorPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("WindowBehaviorPanel") : (window.Logger ? new window.Logger("WindowBehaviorPanel") : console));
  }

  static id = "desktop-behavior";
  static label = "Windows and snapping";
  static icon = "bi bi-window-stack";
  static position = 72;
  static adminOnly = false;
  static immediate = true;

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    return key;
  }

  async load(shell) {
    const [behavior, places] = await Promise.all([
      // Not caught: "No saved layouts yet." is said only when there are none.
      shell.rpc("OSConfigurationRpc.getSettings", { name: GROUP }),
      shell.rpc("DesktopWindowRpc.listWindowPlaces", {}),
    ]);
    this.behavior = behavior && typeof behavior === "object" && !Array.isArray(behavior) ? behavior : {};
    this.layouts = Array.isArray(places?.layouts) ? places.layouts : [];
  }

  row(toggle) {
    const t = (k, p) => this.t(k, p);
    return `<label class="settings-row window-behavior-row" data-setting="desktop-behavior.${toggle.key}" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 16px;">
      <span style="display:flex; align-items:center; gap:12px; min-inline-size:0;">
        <i class="bi ${toggle.icon}" aria-hidden="true" style="color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);"></i>
        <span style="min-inline-size:0;"><span class="row-label" style="display:block; font-weight:700;" data-i18n="${esc(toggle.label)}">${esc(t(toggle.label))}</span>
        <span class="row-desc" style="display:block; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="${esc(toggle.help)}">${esc(t(toggle.help))}</span></span>
      </span>
      <input type="checkbox" class="window-behavior-toggle" data-key="${toggle.key}" ${isOn(this.behavior, toggle) ? "checked" : ""} style="inline-size:20px; block-size:20px; flex:none; cursor:pointer;">
    </label>`;
  }

  layoutsHtml() {
    const t = (k, p) => this.t(k, p);
    if (!this.layouts.length) return `<p class="row-desc" style="padding:4px 16px; color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="No saved layouts yet.">${esc(t("No saved layouts yet."))}</p>`;
    return this.layouts.map((layout) => `<div class="settings-row window-layout-row" data-layout="${esc(layout.name)}" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 16px;">
      <span style="min-inline-size:0;"><span style="display:block; font-weight:700; overflow:hidden; text-overflow:ellipsis;" data-i18n-skip>${esc(layout.name)}</span>
        <span class="row-desc" style="display:block; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));">${esc((layout.apps || []).map((a) => String(a).split(".").pop()).join(", "))}</span></span>
      <span style="display:flex; gap:6px; flex:none;">
        <button type="button" class="btn btn-sm btn-primary window-layout-restore" data-i18n="Restore">${esc(t("Restore"))}</button>
        <button type="button" class="btn btn-sm btn-outline-danger window-layout-delete" data-i18n="Delete">${esc(t("Delete"))}</button>
      </span>
    </div>`).join("");
  }

  async render(shell, container) {
    this.shell = shell;
    await this.load(shell);
    const t = (k, p) => this.t(k, p);
    const grid = this.behavior.snapGrid || "medium";
    const frozenWait = FROZEN_WAITS.includes(Number(this.behavior.frozenAppWaitSeconds)) ? Number(this.behavior.frozenAppWaitSeconds) : 5;
    const snapping = TOGGLES.slice(0, 2).map((x) => this.row(x)).join("");
    const reopening = TOGGLES.slice(2).map((x) => this.row(x)).join("");
    container.innerHTML = `
      <div class="settings-group glass window-behavior-panel">
        <h3 class="group-title" data-i18n="Snapping">${esc(t("Snapping"))}</h3>
        ${snapping}
        <div class="settings-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 16px;">
          <label for="window-snap-grid" class="row-label" data-i18n="Grid size">${esc(t("Grid size"))}</label>
          <select id="window-snap-grid" class="settings-select form-select" style="max-inline-size:180px;">
            ${GRID_SIZES.map(([value, label]) => `<option value="${value}" ${grid === value ? "selected" : ""} data-i18n="${label}">${esc(t(label))}</option>`).join("")}
          </select>
        </div>
        <h3 class="group-title" style="margin-block-start:16px;" data-i18n="Workspaces">${esc(t("Workspaces"))}</h3>
        ${WORKSPACE_TOGGLES.map((x) => this.row(x)).join("")}
        <h3 class="group-title" style="margin-block-start:16px;" data-i18n="Reopening apps">${esc(t("Reopening apps"))}</h3>
        ${reopening}
        <div class="settings-row" style="display:flex; justify-content:flex-end; padding:8px 16px;">
          <button type="button" id="window-forget-places" class="btn btn-sm btn-outline-secondary" data-i18n="Forget where apps were">${esc(t("Forget where apps were"))}</button>
        </div>
        <h3 class="group-title" style="margin-block-start:16px;" data-i18n="When an app stops responding">${esc(t("When an app stops responding"))}</h3>
        <p class="row-desc" style="padding:0 16px; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="If you can't click or type in a window, it offers Wait or Reload.">${esc(t("If you can't click or type in a window, it offers Wait or Reload."))}</p>
        <div class="settings-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 16px;">
          <label for="window-frozen-wait" class="row-label" data-i18n="Ask after">${esc(t("Ask after"))}</label>
          <select id="window-frozen-wait" class="settings-select form-select" style="max-inline-size:180px;">
            ${FROZEN_WAITS.map((secs) => `<option value="${secs}" ${frozenWait === secs ? "selected" : ""}>${esc(t("{n} seconds", { n: secs }))}</option>`).join("")}
          </select>
        </div>
        ${FROZEN_TOGGLES.map((x) => this.row(x)).join("")}
        <h3 class="group-title" style="margin-block-start:16px;" data-i18n="Saved layouts">${esc(t("Saved layouts"))}</h3>
        <p class="row-desc" style="padding:0 16px; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Save where your open windows are, on every workspace, and bring it back later.">${esc(t("Save where your open windows are, on every workspace, and bring it back later."))}</p>
        <form id="window-layout-save" class="settings-row" style="display:flex; gap:8px; padding:8px 16px;">
          <input id="window-layout-name" class="form-control" maxlength="80" required placeholder="${esc(t("Layout name"))}" data-i18n-placeholder="Layout name" style="flex:1; min-inline-size:0;">
          <button type="submit" class="btn btn-sm btn-primary" data-i18n="Save current windows">${esc(t("Save current windows"))}</button>
        </form>
        <div id="window-layouts">${this.layoutsHtml()}</div>
        <p id="window-behavior-status" class="row-desc" role="status" aria-live="polite" style="padding:4px 16px; min-block-size:1.5em;"></p>
      </div>`;
  }

  status(container, text) {
    const el = container.querySelector("#window-behavior-status");
    if (el) el.textContent = text || "";
  }

  /** Saves one option of the group, as os-cfg and the Assistant do. */
  async saveOption(shell, key, value) {
    const result = await shell.rpc("OSConfigurationRpc.setSetting", { group: GROUP, key, value });
    if (result?.ok === false) throw new Error(result.error || "Refused");
    this.behavior = { ...this.behavior, [key]: value };
  }

  /** Each change is saved as it is made (immediate); this saves nothing more. */
  async save() {
    return true;
  }

  async refreshLayouts(container) {
    const places = await this.shell.rpc("DesktopWindowRpc.listWindowPlaces", {}).catch((error) => { this.log.warn("Saved layouts not read", { error: error?.message }); return null; });
    if (!Array.isArray(places?.layouts)) return; // the list stays as it was read last
    this.layouts = places.layouts;
    const list = container.querySelector("#window-layouts");
    if (list) list.innerHTML = this.layoutsHtml();
  }

  async bindEvents(shell, container) {
    const t = (k, p) => this.t(k, p);
    container.querySelectorAll(".window-behavior-toggle").forEach((box) => {
      box.addEventListener("change", async () => {
        try { await this.saveOption(shell, box.dataset.key, Boolean(box.checked)); }
        catch (error) { this.log.warn("Window option not saved", error); box.checked = !box.checked; this.status(container, t("Could not save that change.")); }
      });
    });
    container.querySelector("#window-snap-grid")?.addEventListener("change", async (event) => {
      try { await this.saveOption(shell, "snapGrid", event.target.value); }
      catch (error) { this.log.warn("Grid size not saved", error); event.target.value = this.behavior.snapGrid || "medium"; this.status(container, t("Could not save that change.")); }
    });
    container.querySelector("#window-frozen-wait")?.addEventListener("change", async (event) => {
      try { await this.saveOption(shell, "frozenAppWaitSeconds", Number(event.target.value)); }
      catch (error) { this.log.warn("Frozen-app wait not saved", error); event.target.value = String(this.behavior.frozenAppWaitSeconds || 5); this.status(container, t("Could not save that change.")); }
    });
    container.querySelector("#window-forget-places")?.addEventListener("click", async () => {
      const reply = await shell.rpc("DesktopWindowRpc.forgetWindowMemory", {}).catch(() => null);
      this.status(container, reply?.ok ? t("Apps will open where the desktop puts them.") : t("Could not save that change."));
    });
    container.querySelector("#window-layout-save")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = container.querySelector("#window-layout-name")?.value?.trim();
      if (!name) return;
      const reply = await shell.rpc("DesktopWindowRpc.saveWindowLayout", { name }).catch((error) => ({ ok: false, error: error?.message }));
      this.status(container, reply?.ok ? t("Layout saved.") : t(SAVE_REFUSED[reply?.code] || "Could not save that change."));
      if (reply?.ok) { container.querySelector("#window-layout-name").value = ""; await this.refreshLayouts(container); }
    });
    container.querySelector("#window-layouts")?.addEventListener("click", async (event) => {
      const row = event.target.closest?.("[data-layout]");
      if (!row) return;
      const name = row.dataset.layout;
      if (event.target.closest(".window-layout-restore")) {
        const reply = await shell.rpc("DesktopWindowRpc.restoreWindowLayout", { name }).catch((error) => ({ ok: false, error: error?.message }));
        this.status(container, reply?.ok ? t("Layout restored.") : t("Could not restore the layout."));
      } else if (event.target.closest(".window-layout-delete")) {
        if (!await shell.destructiveDialog(t("Delete the layout “{name}”? Your windows stay where they are.", { name }), { title: t("Saved layouts"), labels: { primary: t("Delete"), secondary: t("Cancel") } })) return;
        const reply = await shell.rpc("DesktopWindowRpc.deleteWindowLayout", { name }).catch((error) => ({ ok: false, error: error?.message }));
        this.status(container, reply?.ok ? t("Layout deleted.") : t("The layout was not deleted. Try again."));
        await this.refreshLayouts(container);
      }
    });
  }
}
