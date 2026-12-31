import { PersonError } from "../OperationError.js";
import { WORKSPACE_MODES, workspaceMode } from "@appmage/app-sdk/presets";

export default class WorkspacesPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("WorkspacesPanel") : (window.Logger ? new window.Logger("WorkspacesPanel") : console));
  }

  static id = "workspaces";
  static label = "Workspaces";
  static icon = "bi bi-grid-3x3-gap-fill";
  static position = 70;
  static adminOnly = false;
  static immediate = false;

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "workspaces" }) || {};
    } catch (err) {
      this.log.warn("Failed to query workspaces settings:", err);
      shell.settings = {};
    }

    // The choice is only of use with more than one monitor.
    const displays = await shell.rpc("OSConfigurationRpc.getDisplays").catch(() => []);
    const several = (Array.isArray(displays) ? displays : []).filter((display) => display?.enabled !== false).length > 1;
    const columns = Number(shell.settings.columns) || 2;
    const rows = Number(shell.settings.rows) || 1;
    const localizeDesktop = shell.settings.localizeDesktop !== false;
    const localizePanels = shell.settings.localizePanels !== false;
    const names = shell.settings.names || ["Workspace 1", "Workspace 2"];

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Virtual Workspaces">${shell.t("Virtual Workspaces")}</h3>
        
        <div id="workspaces-grid-settings" style="display: contents;">
          <div class="settings-row">
            <div class="row-info" style="display: flex; flex-direction: column;">
              <span class="row-label" data-i18n="Columns (Horizontal Workspaces)">${shell.t("Columns (Horizontal Workspaces)")}</span>
              <span class="row-desc" data-i18n="Number of workspaces in a row (1 to 8)" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Number of workspaces in a row (1 to 8)")}</span>
            </div>
            <select class="settings-select form-select" id="workspaces-columns" style="max-width: 120px;">
              ${[1, 2, 3, 4, 5, 6, 7, 8].map(n => `<option value="${n}" ${columns === n ? 'selected' : ''}>${n}</option>`).join("")}
            </select>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display: flex; flex-direction: column;">
              <span class="row-label" data-i18n="Rows (Vertical Workspaces)">${shell.t("Rows (Vertical Workspaces)")}</span>
              <span class="row-desc" data-i18n="Number of workspaces in a column (1 to 4)" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Number of workspaces in a column (1 to 4)")}</span>
            </div>
            <select class="settings-select form-select" id="workspaces-rows" style="max-width: 120px;">
              ${[1, 2, 3, 4].map(n => `<option value="${n}" ${rows === n ? 'selected' : ''}>${n}</option>`).join("")}
            </select>
          </div>
        </div>

        ${several ? this.monitorsRow(shell) : ""}
        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="Workspace-local desktop">${shell.t("Workspace-local desktop")}</span>
            <span class="row-desc" data-i18n="Keep widgets, groups, files, and launchers on their assigned workspace." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Keep widgets, groups, files, and launchers on their assigned workspace.")}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="workspaces-localize-desktop" ${localizeDesktop ? "checked" : ""}>
            <span></span>
          </label>
        </div>

        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="Workspace-local panels">${shell.t("Workspace-local panels")}</span>
            <span class="row-desc" data-i18n="Allow each workspace to use its own panel profile." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Allow each workspace to use its own panel profile.")}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="workspaces-localize-panels" ${localizePanels ? "checked" : ""}>
            <span></span>
          </label>
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Workspace Names">${shell.t("Workspace Names")}</h3>
        <div id="workspaces-names-container" style="display: flex; flex-direction: column; gap: 12px;"></div>
      </div>
    `;
  }

  /** What switching a workspace does on the other monitors. */
  monitorsRow(shell) {
    const chosen = workspaceMode(shell.settings);
    const options = { together: "All displays switch together", main: "Only the main display switches", each: "Each display on its own" };
    return `
        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="Several displays">${shell.t("Several displays")}</span>
            <span class="row-desc" data-i18n="What happens on the other displays when you switch workspaces" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("What happens on the other displays when you switch workspaces")}</span>
          </div>
          <select class="settings-select form-select" id="workspaces-monitors" aria-label="${shell.t("Several displays")}" style="max-width: 280px;">
            ${WORKSPACE_MODES.map((id) => `<option value="${shell.escapeHtml(id)}" data-i18n="${options[id]}" ${id === chosen ? "selected" : ""}>${shell.t(options[id])}</option>`).join("")}
          </select>
        </div>`;
  }

  async bindEvents(shell, container) {
    const colsSelect = container.querySelector("#workspaces-columns");
    const rowsSelect = container.querySelector("#workspaces-rows");
    const namesContainer = container.querySelector("#workspaces-names-container");
    const names = shell.settings.names || ["Workspace 1", "Workspace 2"];

    const updateNamesInputs = () => {
      if (!namesContainer) return;
      const cols = colsSelect ? Number(colsSelect.value) : 2;
      const rows = rowsSelect ? Number(rowsSelect.value) : 1;
      const count = cols * rows;

      namesContainer.innerHTML = "";
      for (let i = 0; i < count; i++) {
        const nameVal = names[i] || `Workspace ${i + 1}`;
        namesContainer.innerHTML += `
          <div class="settings-row">
            <span><span data-i18n="Workspace">${shell.t("Workspace")}</span> ${i + 1} <span data-i18n="Name">${shell.t("Name")}</span></span>
            <input class="settings-input theme-input workspace-name-input" type="text" value="${shell.escapeHtml(nameVal)}" data-i18n-placeholder="e.g. Work, Social..." placeholder="${shell.t("e.g. Work, Social...")}" style="max-width: 260px;">
          </div>
        `;
      }
    };

    if (colsSelect) colsSelect.onchange = updateNamesInputs;
    if (rowsSelect) rowsSelect.onchange = updateNamesInputs;

    updateNamesInputs();
  }

  async save(shell) {
    const container = typeof document !== "undefined" ? document.querySelector(".os-settings-shell .settings-content") : null;
    if (container) {
      shell.settings.mode = "static";
      shell.settings.columns = Number(container.querySelector("#workspaces-columns")?.value || 2);
      shell.settings.rows = Number(container.querySelector("#workspaces-rows")?.value || 1);
      const monitors = container.querySelector("#workspaces-monitors");
      if (monitors) shell.settings.monitors = monitors.value;
      shell.settings.localizeDesktop = Boolean(container.querySelector("#workspaces-localize-desktop")?.checked);
      shell.settings.localizePanels = Boolean(container.querySelector("#workspaces-localize-panels")?.checked);

      const names = [];
      container.querySelectorAll(".workspace-name-input").forEach(input => {
        names.push(input.value.trim() || `Workspace ${names.length + 1}`);
      });
      shell.settings.names = names;

      try {
        await shell.rpc("DesktopWindowRpc.configureWorkspaceGrid", {
          width: shell.settings.columns,
          height: shell.settings.rows
        });
      } catch (err) {
        this.log.warn("Failed to configure workspace grid via DesktopWindowRpc:", err);
        throw new PersonError(shell.t("The workspaces were not changed."));
      }
    }

    return shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "workspaces",
      settings: shell.settings
    });
  }
}
