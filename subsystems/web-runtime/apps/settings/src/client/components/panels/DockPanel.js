import { escapeHtml } from "@appmage/app-sdk";
import { getEffectivePanelSettings, getEffectiveDockSettings, presetChoices } from "@appmage/app-sdk/presets";

const BUILT_IN_APPLETS = [
  { id: "launcher", name: "Launcher" },
  { id: "workspaces", name: "Workspaces" },
  { id: "taskrunner", name: "Task Runner" },
  { id: "cloudsync", name: "Cloud Sync" },
  { id: "windowcontrols", name: "Window Controls" },
  { id: "dock", name: "Nested Dock" },
  { id: "recordingindicator", name: "Screencast Indicator" },
  { id: "tray", name: "System Tray" },
  { id: "clock", name: "Clock & Date" },
  { id: "systemmonitor", name: "System Monitor" },
  { id: "quicksettings", name: "Quick Settings" }
];
const MARKETPLACE_APPLETS = new Set(["taskrunner", "windowcontrols", "recordingindicator"]);

export default class DockPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DockPanel") : (window.Logger ? new window.Logger("DockPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "dock";
  static label = "Dock & Panel";
  static icon = "bi bi-hdd-stack-fill";
  static position = 60;
  static adminOnly = false;

  constructor() {
    this.panels = [];
    this.selectedPanelId = null;
    this.installedMarketplaceApplets = new Set(MARKETPLACE_APPLETS);
  }

  /** One option per OS preset (OS_PRESETS), translated, the default first. */
  presetOptions(presetMode) {
    const esc = escapeHtml;
    return presetChoices().map((p) => `<option value="${esc(p.id)}" title="${esc(this.t(p.description))}" ${presetMode === p.id ? "selected" : ""}>${esc(this.t(p.name))}</option>`).join("\n            ");
  }

  async render(shell, container) {
    container.innerHTML = "";

    // 1. Fetch settings
    let panelSettings = {};
    let dockSettings = {};
    try {
      panelSettings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "panel" }) || {};
      dockSettings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "dock" }) || {};
    } catch (err) {
      this.log.warn("Failed to load settings in DockPanel:", err);
    }

    try {
      const content = await shell.rpc("AppCenterRpc.getContentExtensions", {}) || {};
      this.installedMarketplaceApplets = new Set([...MARKETPLACE_APPLETS, ...(content.installed || []).filter(id => id.startsWith("applet.")).map(id => id.slice(7))]);
    } catch (err) {
      this.log.warn("Failed to list installed panel applets:", err);
    }

    const presetMode = panelSettings.presetMode || "";
    // A saved preset no longer in OS_PRESETS lays panels out as Custom does (getEffectivePanelSettings).
    const shownPreset = presetMode === "" || presetMode === "custom" || presetChoices().some((p) => p.id === presetMode) ? presetMode : "custom";

    // Normalize panels list
    const effectivePanel = getEffectivePanelSettings(panelSettings, presetMode);
    this.panels = JSON.parse(JSON.stringify(effectivePanel.panels || []));
    if (this.panels.length > 0 && !this.selectedPanelId) {
      this.selectedPanelId = this.panels[0].id;
    }

    // 2. Render UI structure
    container.innerHTML = `
      <div class="settings-group glass" style="margin-bottom: 20px;" id="preset-settings-group">
        <h3 class="group-title">${this.t("Layout Preset")}</h3>
        <div class="settings-row">
          <span>${this.t("Preset Mode")}</span>
          <select class="settings-select" id="select-preset-mode" style="width: 100%; max-width: 240px;">
            <option value="" ${shownPreset === "" ? "selected" : ""}>${this.t("Follow Theme")}</option>
            ${this.presetOptions(presetMode)}
            <option value="custom" ${shownPreset === "custom" ? "selected" : ""}>${this.t("Custom")}</option>
          </select>
        </div>
      </div>

      <!-- Custom Panels Editor -->
      <div class="settings-group glass" id="panels-editor-group" style="margin-bottom: 20px; display: none;">
        <h3 class="group-title">${this.t("Custom Panels Manager")}</h3>
        <div style="display: flex; gap: 24px; flex-wrap: wrap;">
          <!-- Panels List -->
          <div style="flex: 1; min-width: 200px; border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent); padding-inline-end: 20px;">
            <h4 style="font-size: var(--os-text-sm); margin-bottom: 12px; font-weight: 600; opacity: 0.8;">${this.t("Active Panels")}</h4>
            <div id="panels-list-container" style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px;"></div>
            <button class="btn-ubuntu" id="btn-add-panel" style="width: 100%; font-size: var(--os-text-sm); padding: 8px;" data-i18n="Add Panel"><i class="bi bi-plus-lg"></i> Add Panel</button>
          </div>

          <!-- Selected Panel Config -->
          <div style="flex: 2.5; min-width: 300px;" id="selected-panel-config">
            <div id="panel-details-form" style="display: none; flex-direction: column; gap: 14px;">
              <div class="settings-row">
                <span>${this.t("Panel Edge Position")}</span>
                <select class="settings-select" id="panel-position" style="max-width: 200px;">
                  <option value="top">${this.t("Top Edge")}</option>
                  <option value="bottom">${this.t("Bottom Edge")}</option>
                  <option value="left">${this.t("Left Edge")}</option>
                  <option value="right">${this.t("Right Edge")}</option>
                </select>
              </div>

              <div class="settings-row">
                <span>${this.t("Panel Height")}</span>
                <div style="display: flex; align-items: center; gap: 12px; flex: 1; max-width: 200px;">
                  <input type="range" min="24" max="80" step="2" class="settings-slider" id="panel-height" style="flex: 1;">
                  <span id="label-panel-height" style="font-size: var(--os-text-sm); font-weight: 600; min-width: 42px; text-align: end;">48px</span>
                </div>
              </div>

              <div class="settings-row">
                <span>${this.t("Auto-hide Panel")}</span>
                <label class="settings-switch">
                  <input type="checkbox" id="panel-autohide">
                  <span class="slider round"></span>
                </label>
              </div>

              <div class="settings-row">
                <span>${this.t("Panel Surface")}</span>
                <select class="settings-select" id="panel-visual-style" style="max-width: 220px;">
                  <option value="bar">${this.t("Visible edge bar")}</option>
                  <option value="floating">${this.t("Transparent container")}</option>
                </select>
              </div>

              <div style="margin-top: 16px;">
                <h5 style="font-size: var(--os-text-xs); font-weight: 600; margin-bottom: 10px; opacity: 0.85;">${this.t("Applet Arrangement")}</h5>
                <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px;">
                  <!-- Left Column -->
                  <div class="applet-column-editor" data-column="left">
                    <div style="font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; opacity: 0.6; margin-bottom: 6px; letter-spacing: 0.5px;">${this.t("LEFT / TOP")}</div>
                    <div class="applets-list" style="background: var(--os-surface-2, var(--bs-tertiary-bg)); padding: 8px; border-radius: var(--os-radius-sm, 8px); min-height: 140px; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--os-border-color, var(--bs-border-color));"></div>
                    <select class="settings-select add-applet-select" style="margin-top: 8px; width: 100%; font-size: var(--os-text-xs); padding: 6px;"></select>
                  </div>
                  <!-- Center Column -->
                  <div class="applet-column-editor" data-column="center">
                    <div style="font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; opacity: 0.6; margin-bottom: 6px; letter-spacing: 0.5px;">${this.t("CENTER")}</div>
                    <div class="applets-list" style="background: var(--os-surface-2, var(--bs-tertiary-bg)); padding: 8px; border-radius: var(--os-radius-sm, 8px); min-height: 140px; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--os-border-color, var(--bs-border-color));"></div>
                    <select class="settings-select add-applet-select" style="margin-top: 8px; width: 100%; font-size: var(--os-text-xs); padding: 6px;"></select>
                  </div>
                  <!-- Right Column -->
                  <div class="applet-column-editor" data-column="right">
                    <div style="font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; opacity: 0.6; margin-bottom: 6px; letter-spacing: 0.5px;">${this.t("RIGHT / BOTTOM")}</div>
                    <div class="applets-list" style="background: var(--os-surface-2, var(--bs-tertiary-bg)); padding: 8px; border-radius: var(--os-radius-sm, 8px); min-height: 140px; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--os-border-color, var(--bs-border-color));"></div>
                    <select class="settings-select add-applet-select" style="margin-top: 8px; width: 100%; font-size: var(--os-text-xs); padding: 6px;"></select>
                  </div>
                </div>
              </div>

              <button class="btn-ubuntu" id="btn-delete-panel" style="background: color-mix(in srgb, var(--os-danger) 15%, transparent); color: var(--os-danger); border: 1px solid color-mix(in srgb, var(--os-danger) 30%, transparent); margin-top: 16px; padding: 8px;" data-i18n="Delete Panel"><i class="bi bi-trash3"></i> Delete Panel</button>
            </div>
            <div id="panel-no-selection" style="display: flex; align-items: center; justify-content: center; height: 100%; min-height: 200px; color: var(--os-text-muted); font-size: var(--os-text-sm);">
              Select a panel from the list or add a new one.
            </div>
          </div>
        </div>
      </div>

      <!-- Panel-owned Dock Applet Configuration -->
      <div class="settings-group glass" style="margin-top: 20px;" id="dock-settings-group">
        <h3 class="group-title">${this.t("Dock Applet")}</h3>
        <div class="settings-row" id="row-dock-icon-size">
          <span>${this.t("Dock Icon Size")}</span>
          <div style="display: flex; align-items: center; gap: 12px; flex: 1; max-width: 240px;">
            <input type="range" min="24" max="64" step="2" class="settings-slider" id="slider-dock-icon-size" value="${escapeHtml(dockSettings.iconSize !== undefined ? dockSettings.iconSize : 36)}" style="flex: 1;">
            <span id="label-dock-icon-size" style="font-size: var(--os-text-sm); font-weight: 600; min-width: 36px; text-align: end;">${escapeHtml(dockSettings.iconSize !== undefined ? dockSettings.iconSize : 36)}px</span>
          </div>
        </div>
      </div>
    `;

    // 3. Bind UI Logic
    const selectPreset = container.querySelector("#select-preset-mode");
    const sliderSize = container.querySelector("#slider-dock-icon-size");
    const labelSize = container.querySelector("#label-dock-icon-size");
    const panelsEditorGroup = container.querySelector("#panels-editor-group");
    const dockSettingsGroup = container.querySelector("#dock-settings-group");

    // Dock slider update
    if (sliderSize && labelSize) {
      sliderSize.addEventListener("input", () => {
        labelSize.textContent = `${sliderSize.value}px`;
      });
    }

    // Preset mode change
    if (selectPreset) {
      selectPreset.addEventListener("change", () => {
        const isCustom = selectPreset.value === "custom";
        if (isCustom) {
          panelsEditorGroup.style.display = "block";
          dockSettingsGroup.style.opacity = "1";
          dockSettingsGroup.style.pointerEvents = "auto";
          this.renderPanelsList(container);
          this.renderSelectedPanel(container);
        } else {
          panelsEditorGroup.style.display = "none";
          // Gray out the dock settings as they are managed by the preset
          dockSettingsGroup.style.opacity = "0.5";
          dockSettingsGroup.style.pointerEvents = "none";
        }
      });
      selectPreset.dispatchEvent(new Event("change"));
    }

    // Add panel button
    const btnAddPanel = container.querySelector("#btn-add-panel");
    if (btnAddPanel) {
      btnAddPanel.addEventListener("click", () => {
        const newId = "panel_" + Date.now();
        this.panels.push({
          id: newId,
          position: "bottom",
          height: 48,
          autoHide: false,
          layout: {
            left: ["launcher"],
            center: ["dock"],
            right: ["clock", "quicksettings"]
          }
        });
        this.selectedPanelId = newId;
        this.renderPanelsList(container);
        this.renderSelectedPanel(container);
        this.shell?.changed?.(); // Saved at once
      });
    }

    // Delete panel button
    const btnDeletePanel = container.querySelector("#btn-delete-panel");
    if (btnDeletePanel) {
      btnDeletePanel.addEventListener("click", () => {
        this.panels = this.panels.filter(p => p.id !== this.selectedPanelId);
        this.selectedPanelId = this.panels.length > 0 ? this.panels[0].id : null;
        this.renderPanelsList(container);
        this.renderSelectedPanel(container);
        this.shell?.changed?.(); // Saved at once
      });
    }

    // Geometry input listeners
    const panelPosition = container.querySelector("#panel-position");
    const panelHeight = container.querySelector("#panel-height");
    const labelPanelHeight = container.querySelector("#label-panel-height");
    const panelAutohide = container.querySelector("#panel-autohide");
    const panelVisualStyle = container.querySelector("#panel-visual-style");

    if (panelPosition) {
      panelPosition.addEventListener("change", () => {
        const p = this.panels.find(x => x.id === this.selectedPanelId);
        if (p) {
          p.position = panelPosition.value;
          this.renderPanelsList(container);
        }
      });
    }

    if (panelHeight && labelPanelHeight) {
      panelHeight.addEventListener("input", () => {
        labelPanelHeight.textContent = `${panelHeight.value}px`;
        const p = this.panels.find(x => x.id === this.selectedPanelId);
        if (p) {
          p.height = Number(panelHeight.value);
        }
      });
    }

    if (panelAutohide) {
      panelAutohide.addEventListener("change", () => {
        const p = this.panels.find(x => x.id === this.selectedPanelId);
        if (p) {
          p.autoHide = panelAutohide.checked;
        }
      });
    }

    if (panelVisualStyle) {
      panelVisualStyle.addEventListener("change", () => {
        const p = this.panels.find(x => x.id === this.selectedPanelId);
        if (p) p.visualStyle = panelVisualStyle.value;
      });
    }
  }

  renderPanelsList(container) {
    const listContainer = container.querySelector("#panels-list-container");
    if (!listContainer) return;
    listContainer.innerHTML = "";

    this.panels.forEach(p => {
      const btn = document.createElement("button");
      btn.className = `btn-ubuntu ${p.id === this.selectedPanelId ? 'active' : ''}`;
      btn.style.textAlign = "left";
      btn.style.padding = "8px 12px";
      btn.style.fontSize = "var(--os-text-sm)";
      btn.style.width = "100%";
      btn.style.display = "flex";
      btn.style.alignItems = "center";
      btn.style.justifyContent = "space-between";
      btn.style.background = p.id === this.selectedPanelId ? "var(--os-active-bg, rgba(255,255,255,0.1))" : "transparent";
      btn.style.border = "1px solid var(--os-border-color, var(--bs-border-color))";
      btn.style.borderRadius = "6px";
      btn.style.color = "inherit";
      btn.style.cursor = "pointer";

      const posName = p.position.charAt(0).toUpperCase() + p.position.slice(1);
      btn.innerHTML = `
        <span>Panel (${escapeHtml(posName)})</span>
        <span style="font-size: var(--os-text-2xs); opacity: 0.6;">${escapeHtml(p.height)}px</span>
      `;

      btn.addEventListener("click", () => {
        this.selectedPanelId = p.id;
        this.renderPanelsList(container);
        this.renderSelectedPanel(container);
      });

      listContainer.appendChild(btn);
    });
  }

  renderSelectedPanel(container) {
    const form = container.querySelector("#panel-details-form");
    const noSelection = container.querySelector("#panel-no-selection");
    if (!form || !noSelection) return;

    const p = this.panels.find(x => x.id === this.selectedPanelId);
    if (!p) {
      form.style.display = "none";
      noSelection.style.display = "flex";
      return;
    }

    form.style.display = "flex";
    noSelection.style.display = "none";

    // Set geometry fields
    container.querySelector("#panel-position").value = p.position;
    container.querySelector("#panel-height").value = p.height;
    container.querySelector("#label-panel-height").textContent = `${p.height}px`;
    container.querySelector("#panel-autohide").checked = Boolean(p.autoHide);
    container.querySelector("#panel-visual-style").value = p.visualStyle || "bar";

    // Render columns
    this.renderAppletColumn(container, "left", p.layout.left);
    this.renderAppletColumn(container, "center", p.layout.center);
    this.renderAppletColumn(container, "right", p.layout.right);
  }

  renderAppletColumn(container, columnName, appletIds) {
    const colEditor = container.querySelector(`.applet-column-editor[data-column='${columnName}']`);
    if (!colEditor) return;

    const list = colEditor.querySelector(".applets-list");
    const select = colEditor.querySelector(".add-applet-select");
    if (!list || !select) return;

    // Render list items
    list.innerHTML = "";
    appletIds.forEach((id, index) => {
      let name = id;
      const found = BUILT_IN_APPLETS.find(x => x.id === id);
      if (found) name = found.name;

      const item = document.createElement("div");
      item.className = "applet-item";
      item.style.display = "flex";
      item.style.alignItems = "center";
      item.style.justifyContent = "space-between";
      item.style.background = "rgba(255, 255, 255, 0.05)";
      item.style.border = "1px solid var(--os-border-color, var(--bs-border-color))";
      item.style.padding = "4px 8px";
      item.style.borderRadius = "4px";
      item.style.fontSize = "var(--os-text-xs)";

      item.innerHTML = `
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 80px;" title="${escapeHtml(id)}">${escapeHtml(name)}</span>
        <div style="display: flex; gap: 2px;">
          <button class="btn-reorder-up" style="background: transparent; border: none; padding: 2px; color: inherit; cursor: pointer;" title="${this.t("Move Up")}"><i class="bi bi-chevron-up"></i></button>
          <button class="btn-reorder-down" style="background: transparent; border: none; padding: 2px; color: inherit; cursor: pointer;" title="${this.t("Move Down")}"><i class="bi bi-chevron-down"></i></button>
          <button class="btn-delete-applet" style="background: transparent; border: none; padding: 2px; color: var(--os-danger); cursor: pointer;" title="${this.t("Remove")}"><i class="bi bi-x-lg" style="font-size: calc(var(--os-text-base) * 0.714);"></i></button>
        </div>
      `;

      // Up button
      item.querySelector(".btn-reorder-up").addEventListener("click", () => {
        if (index > 0) {
          const temp = appletIds[index];
          appletIds[index] = appletIds[index - 1];
          appletIds[index - 1] = temp;
          this.renderAppletColumn(container, columnName, appletIds);
          this.shell?.changed?.(); // Saved at once
        }
      });

      // Down button
      item.querySelector(".btn-reorder-down").addEventListener("click", () => {
        if (index < appletIds.length - 1) {
          const temp = appletIds[index];
          appletIds[index] = appletIds[index + 1];
          appletIds[index + 1] = temp;
          this.renderAppletColumn(container, columnName, appletIds);
          this.shell?.changed?.(); // Saved at once
        }
      });

      // Delete button
      item.querySelector(".btn-delete-applet").addEventListener("click", () => {
        const p = this.panels.find(x => x.id === this.selectedPanelId);
        if (p) {
          p.layout[columnName] = appletIds.filter((_, idx) => idx !== index);
          this.renderAppletColumn(container, columnName, p.layout[columnName]);
          this.shell?.changed?.(); // Saved at once
        }
      });

      list.appendChild(item);
    });

    // Populate dropdown
    select.innerHTML = `<option value="">${this.t("+ Add Applet")}</option>`;

    // Built-in group
    const builtInGroup = document.createElement("optgroup");
    builtInGroup.label = "Built-in Applets";
    BUILT_IN_APPLETS.filter(a => !MARKETPLACE_APPLETS.has(a.id) || this.installedMarketplaceApplets.has(a.id)).forEach(a => {
      if (!appletIds.includes(a.id)) {
        builtInGroup.innerHTML += `<option value="${a.id}">${a.name}</option>`;
      }
    });
    select.appendChild(builtInGroup);

    // Dropdown change listener
    select.addEventListener("change", () => {
      const val = select.value;
      if (val) {
        appletIds.push(val);
        this.renderAppletColumn(container, columnName, appletIds);
        select.value = "";
      }
    });
  }

  async bindEvents(shell, container) {
    // Handled in render
  }

  async save(shell) {
    const container = document.querySelector(".settings-content");
    const selectPreset = container.querySelector("#select-preset-mode");
    const sliderSize = container.querySelector("#slider-dock-icon-size");

    const presetMode = selectPreset ? selectPreset.value : "";

    // 1. Save Dock settings
    const currentDockSettings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "dock" }).catch(() => ({}));
    const dockSettings = {
      style: "nested",
      iconSize: sliderSize ? Number(sliderSize.value) : 36,
      pinnedAppIds: currentDockSettings?.pinnedAppIds || [
        "org.appmage.Browser",
        "org.appmage.Terminal",
        "org.appmage.Files",
        "org.appmage.TextEditor",
        "org.appmage.Office"
      ],
      presetMode
    };

    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "dock",
      settings: dockSettings
    });

    // 2. Save Panel settings
    const currentPanelSettings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "panel" }).catch(() => ({}));
    const panelSettings = {
      ...currentPanelSettings,
      presetMode,
      panels: this.panels
    };

    // If there is only 1 panel and we are not in custom mode, we can also update the top-level legacy fields for backward compatibility
    if (presetMode !== "custom" && this.panels.length > 0) {
      panelSettings.position = this.panels[0].position;
      panelSettings.height = this.panels[0].height;
      panelSettings.autoHide = this.panels[0].autoHide;
      panelSettings.layout = this.panels[0].layout;
    }

    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "panel",
      settings: panelSettings
    });
  }
}
