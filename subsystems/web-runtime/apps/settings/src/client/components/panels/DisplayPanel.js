import { escapeHtml } from "@appmage/app-sdk";
import { currentMonitors, dropPosition, dropped, followsWindow, isPlaced, isWindow, logicalSize, mainMonitorName, movedTo, rectOf, tidy } from "@appmage/app-sdk/presets";
import { NightLightSection } from "./NightLightSection.js";
import { failureText } from "../OperationError.js";

const CANVAS_WIDTH = 460;
const CANVAS_HEIGHT = 240;
/** Edges line up when they are this close on the page, in px. */
const SNAP_PX = 10;
/** A press that moves less than this selects instead of dragging, in px. */
const DRAG_START_PX = 4;
const ARROWS = Object.freeze({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" });

export { currentMonitors };

export default class DisplayPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DisplayPanel") : (window.Logger ? new window.Logger("DisplayPanel") : console));
  }

  static id = "display";
  static label = "Display";
  static icon = "bi bi-display";
  static position = 30;
  static asksToKeep = true;
  static adminOnly = false;
  static immediate = false;
  /** A display change applies at once, then reverts by itself unless kept within this many seconds. */
  static REVERT_SECONDS = 15;

  constructor() {
    this.revertSeconds = DisplayPanel.REVERT_SECONDS;
    this.selectedMonitorIndex = 0;
    this.showAllRefreshRates = false;
    this.panelsOn = [];
    this.pictures = [];
    this.initialDisplaySettings = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    // Not caught: a page without screens could be saved over the person's arrangement.
    const dispRes = await shell.rpc("OSConfigurationRpc.getDisplays");
    shell.displays = Array.isArray(dispRes) ? dispRes : (dispRes?.displays || dispRes?.monitors || []);
    shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "display" }) || {};

    this.panelsOn = (await shell.rpc("OSConfigurationRpc.getPanels").catch(() => null))?.monitors || [];

    // What the screens show now, not what was saved: the saved list may be of other monitors.
    shell.settings.monitors = currentMonitors(shell.displays, shell.settings.monitors || []);
    shell.settings.mainMonitor ||= ""; // said even when never chosen, so Revert can go back to it
    if (!this.initialDisplaySettings) {
      this.initialDisplaySettings = JSON.parse(JSON.stringify(shell.settings));
    }

    this.nightLight ||= new NightLightSection({ shell, panel: this });
    await this.nightLight.load();
    this.renderDisplayContent(shell, container);
    this.followMonitors(shell, container);
    // Not waited for: a monitor takes a moment to answer about its brightness.
    this.loadPictures(shell, container);
  }

  /** What each monitor's picture can do. The rows appear when it is known, and only the ones the monitor can. */
  async loadPictures(shell, container) {
    this.pictures = (await shell.rpc("OSConfigurationRpc.getMonitorPicture", {}).catch((error) => {
      this.log.warn("What the displays can show is not known", { error: error?.message });
      return null;
    }))?.monitors || [];
    const place = container.querySelector?.("#mon-picture");
    if (!place) return;
    place.innerHTML = this.pictureRows(shell);
    this.bindPicture(shell, container);
  }

  pictureRows(shell) {
    const monitor = shell.settings.monitors?.[this.selectedMonitorIndex];
    const now = this.pictures.find((p) => p.monitor === monitor?.name);
    if (!now || monitor.enabled === false) return "";
    const note = (text) => `<span data-i18n="${text}" style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t(text)}</span>`;
    const toggle = (id, label, on, detail, atOnce) => `
      <div class="settings-row" ${atOnce ? "data-settings-view" : ""}>
        <div style="display: flex; flex-direction: column;"><span data-i18n="${label}">${shell.t(label)}</span>${note(detail)}</div>
        <label class="settings-switch">
          <input class="settings-checkbox" type="checkbox" id="${id}" aria-label="${shell.t(label)}" ${atOnce ? "data-settings-view" : ""} ${on ? "checked" : ""}>
          <span></span>
        </label>
      </div>`;
    return `
      ${now.brightness.supported ? `
      <div class="settings-row" data-settings-view>
        <span data-i18n="Brightness">${shell.t("Brightness")}</span>
        <div style="display: flex; align-items: center; gap: 8px; flex: 1; max-width: 260px;">
          <input type="range" class="win-range" id="mon-brightness" data-settings-view min="0" max="100" value="${Number(now.brightness.percent) || 0}" aria-label="${shell.t("Brightness")}" style="flex: 1; min-width: 0; accent-color: var(--os-accent, var(--bs-primary));">
          <output id="mon-brightness-value" data-i18n-skip style="min-width: 5ch; text-align: end;">${Number(now.brightness.percent) || 0}%</output>
        </div>
      </div>` : ""}
      ${this.pictures.length > 1 ? toggle("mon-night-light", "Night light on this display", now.nightLight, "Warmer colours here while night light is on.", true) : ""}
      ${now.vrr.supported ? toggle("mon-vrr", "Variable refresh rate", monitor.vrr, "The display follows the speed of games and videos.") : ""}
      ${now.tenBit.supported ? toggle("mon-ten-bit", "10-bit colour (experimental)", monitor.tenBit, "Smoother colour gradients. Turn it off if the picture flickers.") : ""}`;
  }

  bindPicture(shell, container) {
    const monitor = shell.settings.monitors?.[this.selectedMonitorIndex];
    const find = (id) => container.querySelector(`#${id}`);
    for (const [id, key] of [["mon-vrr", "vrr"], ["mon-ten-bit", "tenBit"]]) {
      find(id)?.addEventListener("change", (e) => { if (e.target.checked) monitor[key] = true; else delete monitor[key]; });
    }
    find("mon-night-light")?.addEventListener("change", (e) => this.choosePicture(shell, container, monitor.name, { nightLight: e.target.checked }));
    const slider = find("mon-brightness");
    const show = () => { find("mon-brightness-value").textContent = `${slider.value}%`; };
    slider?.addEventListener("input", show);
    // On release: each value takes the monitor a moment, and it keeps them in memory that wears.
    slider?.addEventListener("change", () => this.choosePicture(shell, container, monitor.name, { brightness: Number(slider.value) }));
  }

  /** Applied at once, like the volume: no part of what Keep and Revert ask about. */
  async choosePicture(shell, container, name, change) {
    const result = await shell.rpc("OSConfigurationRpc.setMonitorPicture", { monitor: name, ...change }).catch((error) => ({ ok: false, error: error?.message }));
    if (result?.ok) {
      this.pictures = this.pictures.map((p) => (p.monitor === name ? { ...p, nightLight: result.nightLight, brightness: result.brightness } : p));
      return;
    }
    this.log.warn("The picture of a display was not changed", { error: result?.error });
    shell.showStatus?.(shell.t("The display did not take this change"), "error");
    await this.loadPictures(shell, container);
  }

  /** A monitor plugged in or removed while the page is open: show the new set. */
  followMonitors(shell, container) {
    const socket = shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (!socket?.on || this._onDisplays) return;
    this._socket = socket;
    this._onDisplays = () => {
      this.initialDisplaySettings = null;
      this.render(shell, container).catch((error) => this.log.warn("Displays not reloaded", { error: error?.message }));
    };
    socket.on("displays-changed", this._onDisplays);
  }

  destroy() {
    this.nightLight?.destroy();
    if (this._onDisplays) this._socket?.off?.("displays-changed", this._onDisplays);
    this._onDisplays = null;
  }

  /** How the arrangement is drawn: page pixels per desktop pixel, and where the desktop's 0,0 is. */
  measureCanvas(monitors, container) {
    const width = Math.min(CANVAS_WIDTH, Number(container?.clientWidth) || CANVAS_WIDTH);
    const rects = monitors.filter(isPlaced).map(rectOf);
    if (!rects.length) return { width, scale: 0.08, x: 0, y: 0 };
    const [minX, minY] = [Math.min(...rects.map((r) => r.x)), Math.min(...rects.map((r) => r.y))];
    const [spanX, spanY] = [Math.max(...rects.map((r) => r.x + r.width)) - minX, Math.max(...rects.map((r) => r.y + r.height)) - minY];
    // Room to drop a monitor on any side.
    const [roomX, roomY] = rects.length > 1 ? [2 * Math.max(...rects.map((r) => r.width)), 2 * Math.max(...rects.map((r) => r.height))] : [0, 0];
    const scale = Math.min((width - 16) / (spanX + roomX), (CANVAS_HEIGHT - 16) / (spanY + roomY), 0.08);
    return { width, scale, x: (width - spanX * scale) / 2 - minX * scale, y: (CANVAS_HEIGHT - spanY * scale) / 2 - minY * scale };
  }

  renderDisplayContent(shell, container) {
    const monitors = shell.settings.monitors || [];
    if (this.selectedMonitorIndex >= monitors.length) {
      this.selectedMonitorIndex = 0;
    }
    const selectedIdx = this.selectedMonitorIndex;
    const selectedMon = monitors[selectedIdx];

    const main = mainMonitorName(monitors, shell.settings.mainMonitor);
    const placedCount = monitors.filter(isPlaced).length;
    const canvas = this.canvas = this.measureCanvas(monitors, container);
    const canvasW = canvas.width;
    const canvasH = CANVAS_HEIGHT;

    const box = (mon, index) => {
      const placed = isPlaced(mon);
      const rect = placed ? rectOf(mon) : { x: 0, y: 0, ...logicalSize(mon) };
      const isSelected = selectedIdx === index;
      const movable = placed && placedCount > 1;
      const place = placed
        ? `position: absolute; inset-inline-start: ${canvas.x + rect.x * canvas.scale}px; inset-block-start: ${canvas.y + rect.y * canvas.scale}px; width: ${rect.width * canvas.scale}px; height: ${rect.height * canvas.scale}px;`
        : "width: 96px; height: 54px;";
      const state = mon.mirror ? shell.t("Same picture") : mon.enabled ? `${rect.width}x${rect.height}` : shell.t("Off");
      return `
        <div class="visual-monitor-box ${isSelected ? 'selected' : ''} ${!mon.enabled ? 'disabled' : ''}"
             data-index="${index}" ${movable ? "data-movable" : ""} tabindex="0" role="button" aria-pressed="${isSelected}"
             aria-label="${escapeHtml(`${mon.name}, ${state}${mon.name === main ? `, ${shell.t("Main display")}` : ""}`)}"
             style="${place} box-sizing: border-box; overflow: hidden; touch-action: none; user-select: none;
                    border: 2px solid ${isSelected ? 'var(--os-accent, var(--bs-primary))' : 'var(--os-border-color, var(--bs-border-color))'};
                    border-radius: var(--os-radius-sm); background: ${isSelected ? 'color-mix(in srgb, var(--bs-primary) 15%, var(--os-surface-2, var(--bs-tertiary-bg)))' : 'var(--os-surface-2, var(--bs-tertiary-bg))'};
                    display: flex; flex-direction: column; align-items: center; justify-content: center;
                    cursor: ${movable ? "grab" : "pointer"}; opacity: ${mon.enabled ? 1 : 0.6};">
          <div data-i18n-skip style="font-weight: 700; font-size: var(--os-text-sm); color: ${isSelected ? 'var(--os-accent, var(--bs-primary))' : 'var(--os-text-primary, var(--bs-heading-color))'};">${mon.name === main && monitors.length > 1 ? '<i class="bi bi-star-fill" aria-hidden="true"></i> ' : ""}${escapeHtml(mon.name)}</div>
          <div style="font-size: calc(var(--os-text-base) * 0.714); color: var(--os-text-secondary, var(--bs-secondary-color));">${escapeHtml(state)}</div>
        </div>
      `;
    };
    const monitorBoxes = monitors.map((mon, index) => (isPlaced(mon) ? box(mon, index) : "")).join("");
    const otherBoxes = monitors.map((mon, index) => (isPlaced(mon) ? "" : box(mon, index))).join("");

    const matchedDisplay = (shell.displays || []).find(d => d.name === selectedMon?.name);
    const allModes = matchedDisplay ? (matchedDisplay.modes || []) : [];
    const showAllRates = Boolean(this.showAllRefreshRates);
    let modesList = allModes;
    if (!showAllRates) {
      const bestByResolution = new Map();
      for (const m of allModes) {
        const existing = bestByResolution.get(m.mode);
        if (!existing || m.refresh > existing.refresh || (m.preferred && !existing.preferred)) {
          bestByResolution.set(m.mode, m);
        }
      }
      modesList = Array.from(bestByResolution.values());
      // The rate in use is always in the list; otherwise another one was shown as if it were active.
      const current = allModes.find((m) => `${m.mode}@${m.refresh}` === selectedMon?.mode);
      if (current && !modesList.includes(current)) modesList.splice(modesList.findIndex((m) => m.mode === current.mode) + 1, 0, current);
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Display Arrangement">${shell.t("Display Arrangement")}</h3>
        <span data-i18n="Select and align monitors to arrange your workspace." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 8px;">${shell.t("Select and align monitors to arrange your workspace.")}</span>
        
        <div class="arrangement-canvas-wrapper" dir="ltr" style="position: relative; height: ${canvasH}px; width: 100%; max-width: ${canvasW}px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--os-surface-3, var(--bs-tertiary-bg)); overflow: hidden; margin: 0 auto 16px;">
          ${monitorBoxes}
        </div>
        ${otherBoxes ? `<div class="arrangement-others" style="display: flex; gap: 8px; justify-content: center; margin-block-end: 16px;">${otherBoxes}</div>` : ""}
        ${placedCount > 1 ? `<span data-i18n="Drag a display to where it stands, or select it and use the arrow keys." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); text-align: center; margin-block-end: 12px;">${shell.t("Drag a display to where it stands, or select it and use the arrow keys.")}</span>` : ""}

        ${selectedMon ? `
          <div class="monitor-details-subpanel" style="display: flex; flex-direction: column; gap: 16px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); padding-top: 16px;">
            <h4 style="margin: 0; font-size: var(--os-text-base); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color)); display: flex; align-items: center; gap: 8px;">
              <i class="bi bi-display"></i> <span data-i18n="Selected:">${shell.t("Selected:")}</span> <span data-i18n-skip>${escapeHtml(selectedMon.name)}</span>
            </h4>

            <div class="settings-row">
              <span data-i18n="Enable Display">${shell.t("Enable Display")}</span>
              <label class="settings-switch">
                <input class="settings-checkbox" type="checkbox" id="mon-enabled" ${selectedMon.enabled ? 'checked' : ''} ${isPlaced(selectedMon) && placedCount === 1 ? 'disabled' : ''}>
                <span></span>
              </label>
            </div>

            ${monitors.length > 1 && selectedMon.enabled ? `
              <div class="settings-row">
                <div style="display: flex; flex-direction: column;">
                  <span data-i18n="Main display">${shell.t("Main display")}</span>
                  <span data-i18n="The panel, dock and desktop icons are on this one." style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("The panel, dock and desktop icons are on this one.")}</span>
                </div>
                <label class="settings-switch">
                  <input class="settings-checkbox" type="checkbox" id="mon-main" ${selectedMon.name === main ? 'checked disabled' : ''}>
                  <span></span>
                </label>
              </div>
              ${selectedMon.name !== main ? `
                <div class="settings-row">
                  <span data-i18n="Use this display to">${shell.t("Use this display to")}</span>
                  <select class="settings-select form-select" id="mon-mirror" style="max-width: 260px;">
                    <option value="" data-i18n="Extend the desktop" ${selectedMon.mirror ? '' : 'selected'}>${shell.t("Extend the desktop")}</option>
                    <option value="${escapeHtml(main)}" ${selectedMon.mirror ? 'selected' : ''}>${escapeHtml(shell.t("Show the same as {name}", { name: main }))}</option>
                  </select>
                </div>` : ""}` : ""}

            ${this.panelRows(shell, selectedMon.name)}

            <div id="mon-picture" style="display: flex; flex-direction: column; gap: 16px;">${this.pictureRows(shell)}</div>

            <div class="mon-config-fields ${!isPlaced(selectedMon) ? 'locked-group' : ''}" style="display: flex; flex-direction: column; gap: 12px; ${!isPlaced(selectedMon) ? 'opacity: 0.5; pointer-events: none;' : ''}">
              <div class="settings-row">
                <span data-i18n="Resolution & Refresh Rate">${shell.t("Resolution & Refresh Rate")}</span>
                <select class="settings-select form-select" id="mon-mode" style="max-width: 260px;">
                  ${isWindow(selectedMon) ? `<option value="window" data-i18n="Size of the window" ${followsWindow(selectedMon) ? 'selected' : ''}>${shell.t("Size of the window")}</option>` : ""}
                  ${modesList.map(m => {
                    const displayStr = `${m.mode} @ ${Number(m.refresh).toFixed(2)} Hz` + (m.preferred ? ` (${shell.t("Preferred")})` : "");
                    const val = `${m.mode}@${m.refresh}`;
                    return `<option value="${escapeHtml(val)}" ${followsWindow(selectedMon) ? '' : selectedMon.mode === val || (selectedMon.mode === m.mode && !modesList.slice(0, modesList.indexOf(m)).some((other) => other.mode === m.mode)) ? 'selected' : ''}>${escapeHtml(displayStr)}</option>`;
                  }).join("")}
                  ${modesList.length === 0 ? `<option value="1280x720@60" data-i18n="1280x720 @ 60.00 Hz">1280x720 @ 60.00 Hz</option>` : ''}
                </select>
              </div>
              <div class="settings-row" style="justify-content: space-between;">
                <span data-i18n="Show all refresh rates" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Show all refresh rates")} (${allModes.length} ${shell.t("total")})</span>
                <input class="settings-checkbox" type="checkbox" id="mon-show-all-rates" data-settings-view ${showAllRates ? 'checked' : ''}>
              </div>

              <div class="settings-row">
                <span data-i18n="Orientation">${shell.t("Orientation")}</span>
                <select class="settings-select form-select" id="mon-transform" style="max-width: 240px;">
                  <option value="normal" data-i18n="Landscape (0°)" ${selectedMon.transform === 'normal' ? 'selected' : ''}>${shell.t("Landscape (0°)")}</option>
                  <option value="90" data-i18n="Portrait (90°)" ${selectedMon.transform === '90' ? 'selected' : ''}>${shell.t("Portrait (90°)")}</option>
                  <option value="180" data-i18n="Landscape (Flipped 180°)" ${selectedMon.transform === '180' ? 'selected' : ''}>${shell.t("Landscape (Flipped 180°)")}</option>
                  <option value="270" data-i18n="Portrait (Flipped 270°)" ${selectedMon.transform === '270' ? 'selected' : ''}>${shell.t("Portrait (Flipped 270°)")}</option>
                </select>
              </div>

              <div class="settings-row">
                <span data-i18n="Fractional Scaling">${shell.t("Fractional Scaling")}</span>
                <select class="settings-select form-select" id="mon-scale" style="max-width: 140px;">
                  <option value="1" ${selectedMon.scale == 1 ? 'selected' : ''}>100%</option>
                  <option value="1.25" ${selectedMon.scale == 1.25 ? 'selected' : ''}>125%</option>
                  <option value="1.5" ${selectedMon.scale == 1.5 ? 'selected' : ''}>150%</option>
                  <option value="1.75" ${selectedMon.scale == 1.75 ? 'selected' : ''}>175%</option>
                  <option value="2" ${selectedMon.scale == 2 ? 'selected' : ''}>200%</option>
                </select>
              </div>

              ${placedCount > 1 ? `
              <div class="settings-row">
                <span data-i18n="Arrange Position">${shell.t("Arrange Position")}</span>
                <div style="display: flex; flex-wrap: wrap; gap: 8px;">
                  <button class="settings-btn btn-mon-pos" data-action="left" data-i18n="Move Left" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Left")}</button>
                  <button class="settings-btn btn-mon-pos" data-action="right" data-i18n="Move Right" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Right")}</button>
                  <button class="settings-btn btn-mon-pos" data-action="up" data-i18n="Move Up" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Up")}</button>
                  <button class="settings-btn btn-mon-pos" data-action="down" data-i18n="Move Down" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Down")}</button>
                </div>
              </div>` : ""}
            </div>
          </div>
        ` : ''}
      </div>
      <div class="settings-group glass" id="night-light-section"></div>
    `;

    this.nightLight?.attach(container.querySelector("#night-light-section"));
    this.bindEvents(shell, container);
  }

  /** Which panels the monitor has and what its dock lists: saved at once, no part of the arrangement that is kept or undone. */
  panelRows(shell, name) {
    const now = this.panelsOn.find((m) => m.monitor === name);
    if (!now) return "";
    const options = (value, choices) => choices.map(([id, label]) => `<option value="${id}" data-i18n="${label}" ${id === value ? "selected" : ""}>${shell.t(label)}</option>`).join("");
    const row = (id, label, value, choices) => `
      <div class="settings-row" data-settings-view>
        <span data-i18n="${label}">${shell.t(label)}</span>
        <select class="settings-select form-select" id="${id}" aria-label="${shell.t(label)}" style="max-width: 260px;">${options(value, choices)}</select>
      </div>`;
    return `
      ${now.main ? "" : row("mon-panels", "Panels on this display", now.panels, [["same", "Same as the main display"], ["none", "No panels"], ["own", "Its own panels"]])}
      ${now.panels === "none" ? "" : row("mon-dock-windows", "The dock shows", now.dockWindows, [["all", "The windows of all displays"], ["monitor", "Only this display's windows"]])}
      ${now.panels === "own" ? `
      <div class="settings-row">
        <span data-i18n="Position, size and applets">${shell.t("Position, size and applets")}</span>
        <button class="settings-btn" id="mon-edit-panels" data-i18n="Change panels">${shell.t("Change panels")}</button>
      </div>` : ""}`;
  }

  async choosePanels(shell, container, change) {
    const monitor = shell.settings.monitors[this.selectedMonitorIndex].name;
    const result = await shell.rpc("OSConfigurationRpc.setMonitorPanels", { monitor, ...change }).catch((error) => ({ ok: false, error: error?.message }));
    if (!result?.ok) {
      this.log.warn("The panels of a display were not changed", { error: result?.error });
      shell.showStatus?.(shell.t("The panels could not be changed"), "error");
    }
    this.panelsOn = (await shell.rpc("OSConfigurationRpc.getPanels").catch(() => null))?.monitors || this.panelsOn;
    this.renderDisplayContent(shell, container);
    container.querySelector(change.panels ? "#mon-panels" : "#mon-dock-windows")?.focus?.();
  }

  async bindEvents(shell, container) {
    const monitors = shell.settings.monitors || [];
    const selectedIdx = this.selectedMonitorIndex;
    const selectedMon = monitors[selectedIdx];

    /** Shows a new arrangement and, when it differs, applies it (Keep / Revert follows). */
    const arrange = (next) => {
      const moved = JSON.stringify(next) !== JSON.stringify(shell.settings.monitors);
      shell.settings.monitors = next;
      this.renderDisplayContent(shell, container);
      if (moved) shell.changed?.();
    };
    const change = (fields) => {
      Object.assign(selectedMon, fields);
      shell.settings.monitors = tidy(monitors);
      this.renderDisplayContent(shell, container);
    };

    container.querySelectorAll(".visual-monitor-box").forEach(box => {
      const index = parseInt(box.dataset.index, 10);
      const select = () => {
        this.selectedMonitorIndex = index;
        this.renderDisplayContent(shell, container);
      };
      box.addEventListener("click", select);
      // not-a-text-field: a drawn monitor
      box.addEventListener("keydown", (e) => {
        const direction = ARROWS[e.key];
        if (!direction && e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        this.selectedMonitorIndex = index;
        if (direction) arrange(movedTo(shell.settings.monitors, index, direction));
        else select();
        container.querySelector(`.visual-monitor-box[data-index="${index}"]`)?.focus?.();
      });
      if (box.dataset.movable !== undefined) box.addEventListener("pointerdown", (e) => this.startDrag(shell, container, box, index, e, arrange));
    });

    container.querySelector("#mon-main")?.addEventListener("change", (e) => {
      if (!e.target.checked || !selectedMon) return;
      shell.settings.mainMonitor = selectedMon.name;
      delete selectedMon.mirror;
      // A display that showed the old main one's picture shows the new one's.
      monitors.forEach((m) => { if (m.mirror) m.mirror = selectedMon.name; });
      change({});
    });
    container.querySelector("#mon-mirror")?.addEventListener("change", (e) => {
      if (!selectedMon) return;
      delete selectedMon.mirror;
      change(e.target.value ? { mirror: e.target.value } : {});
    });

    container.querySelector("#mon-panels")?.addEventListener("change", (e) => this.choosePanels(shell, container, { panels: e.target.value }));
    container.querySelector("#mon-dock-windows")?.addEventListener("change", (e) => this.choosePanels(shell, container, { dockWindows: e.target.value }));
    container.querySelector("#mon-edit-panels")?.addEventListener("click", () => {
      sessionStorage.setItem("settings.dock.monitor", selectedMon.name);
      shell.openPanel("dock");
    });

    this.bindPicture(shell, container);

    const monEnabled = container.querySelector("#mon-enabled");
    if (monEnabled && selectedMon) {
      monEnabled.addEventListener("change", (e) => {
        change({ enabled: e.target.checked });
      });
    }

    const monMode = container.querySelector("#mon-mode");
    if (monMode && selectedMon) {
      monMode.addEventListener("change", (e) => {
        const { value } = e.target;
        change(value === "window" ? { ownSize: undefined } : { mode: value, ...(isWindow(selectedMon) ? { ownSize: true } : {}) });
      });
    }

    const monShowAllRates = container.querySelector("#mon-show-all-rates");
    if (monShowAllRates) {
      monShowAllRates.addEventListener("change", (e) => {
        this.showAllRefreshRates = e.target.checked;
        this.renderDisplayContent(shell, container);
      });
    }

    const monTransform = container.querySelector("#mon-transform");
    if (monTransform && selectedMon) {
      monTransform.addEventListener("change", (e) => {
        change({ transform: e.target.value });
      });
    }

    const monScale = container.querySelector("#mon-scale");
    if (monScale && selectedMon) {
      monScale.addEventListener("change", (e) => {
        change({ scale: parseFloat(e.target.value) });
      });
    }

    container.querySelectorAll(".btn-mon-pos").forEach(btn => {
      btn.addEventListener("click", () => {
        if (!selectedMon) return;
        arrange(movedTo(monitors, selectedIdx, btn.dataset.action));
      });
    });
  }

  /** Follows the pointer; the display is shown where it would land, and lands there on release. */
  startDrag(shell, container, box, index, down, arrange) {
    if (down.button) return;
    const monitors = shell.settings.monitors;
    const { scale, x: left, y: top } = this.canvas;
    const start = rectOf(monitors[index]);
    const reach = SNAP_PX / scale;
    let point = null;
    const move = (e) => {
      const [dx, dy] = [e.clientX - down.clientX, e.clientY - down.clientY];
      if (!point && Math.hypot(dx, dy) < DRAG_START_PX) return;
      point = { x: start.x + dx / scale, y: start.y + dy / scale };
      const place = dropPosition(monitors, index, point, reach);
      if (!place) return;
      box.style.cursor = "grabbing";
      box.style.zIndex = "1";
      box.style.insetInlineStart = `${left + place.x * scale}px`;
      box.style.insetBlockStart = `${top + place.y * scale}px`;
    };
    const stop = (e) => {
      box.removeEventListener("pointermove", move);
      box.removeEventListener("pointerup", stop);
      box.removeEventListener("pointercancel", stop);
      if (!point) return; // a click selects
      this.selectedMonitorIndex = index;
      if (e.type === "pointerup") arrange(dropped(monitors, index, point, reach));
      else this.renderDisplayContent(shell, container);
    };
    box.setPointerCapture?.(down.pointerId);
    box.addEventListener("pointermove", move);
    box.addEventListener("pointerup", stop);
    box.addEventListener("pointercancel", stop);
  }

  async save(shell) {
    const previousSettings = JSON.parse(JSON.stringify(this.initialDisplaySettings || { monitors: [] }));
    this.sendBack = () => { shell.rpc("OSConfigurationRpc.saveSettings", { name: "display", settings: previousSettings }).catch(() => {}); };
    try {
      await shell.rpc("OSConfigurationRpc.saveSettings", {
        name: "display",
        settings: shell.settings
      });
    } catch (error) {
      // The arrangement that worked is still on the screens; the page reloads with it.
      const reason = this.refusedText(error?.code || error?.error?.code || error?.message);
      throw reason ? new Error(reason) : error;
    }
    return this.showKeepDisplaySettingsModal(shell, previousSettings);
  }

  /** Why the graphics card did not take an arrangement, in words, or null. */
  refusedText(code) {
    switch (code) {
      case "TOO_MANY_DISPLAYS": return this.t("The graphics card can't run one more display. Turn another one off first.");
      case "DISPLAY_MODE_REFUSED": return this.t("The graphics card can't show this resolution and refresh rate with the displays that are on. Choose a lower one.");
      default: return null;
    }
  }

  showKeepDisplaySettingsModal(shell, previousSettings) {
    if (typeof document === "undefined") return Promise.resolve({ kept: true });
    return new Promise((resolve) => {
      const modal = document.createElement("div");
      modal.className = "keep-settings-modal-overlay";
      modal.style.cssText = `
        position: fixed;
        inset: 0;
        background: color-mix(in srgb, var(--os-scrim-color) 70%, transparent);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 9999;
        backdrop-filter: blur(8px);
      `;

      let countdown = this.revertSeconds;
      modal.innerHTML = `
        <div class="keep-settings-card glass" role="alertdialog" aria-modal="true" aria-labelledby="keep-display-title" style="background: var(--os-surface-1, var(--bs-secondary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); padding: 28px; width: 400px; max-width: 90%; text-align: center; box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 50%, transparent); display: flex; flex-direction: column; gap: 20px;">
          <h3 id="keep-display-title" data-i18n="Keep these display settings?" style="margin: 0; font-size: var(--os-text-lg); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${this.t("Keep these display settings?")}</h3>
          <p data-i18n="Do you want to keep the new resolution and scaling settings?" style="font-size: var(--os-text-base); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0;">${this.t("Do you want to keep the new resolution and scaling settings?")}</p>
          <div style="font-size: var(--os-text-sm); font-weight: 700; color: var(--bs-warning);" id="revert-timer-text">${escapeHtml(this.t("Reverting in {seconds} seconds...", { seconds: countdown }))}</div>
          <div style="display: flex; gap: 12px; justify-content: center; margin-top: 10px;">
            <button class="settings-btn" id="btn-revert-display" data-i18n="Revert" style="padding: 10px 20px; font-weight: 600;">${this.t("Revert")}</button>
            <button class="settings-btn settings-btn-primary" id="btn-keep-display" data-human-only data-i18n="Keep" style="padding: 10px 20px;">${this.t("Keep")}</button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);
      modal.querySelector("#btn-keep-display")?.focus?.();

      const timerText = modal.querySelector("#revert-timer-text");
      const interval = setInterval(async () => {
        countdown--;
        if (countdown <= 0) {
          clearInterval(interval);
          cleanupAndRevert();
        } else if (timerText) {
          timerText.textContent = this.t("Reverting in {seconds} seconds...", { seconds: countdown });
        }
      }, 1000);

      const cleanupAndKeep = () => {
        this._unanswered = null;
        clearInterval(interval);
        document.removeEventListener("keydown", keydownHandler);
        modal.remove();
        this.initialDisplaySettings = JSON.parse(JSON.stringify(shell.settings));
        // The sign-in screen follows the kept scale. The change itself is already kept, so this never
        // holds up or changes the answer; without it the sign-in screen keeps its normal size.
        Promise.resolve(shell.rpc("OSConfigurationRpc.rememberSignInScale", {}))
          .catch(error => this.log.warn("display.sign-in-scale.not-saved", { error: error.message }));
        resolve(true); // the shell says "Saved"
      };

      const cleanupAndRevert = async () => {
        this._unanswered = null;
        clearInterval(interval);
        document.removeEventListener("keydown", keydownHandler);
        modal.remove();

        shell.settings = previousSettings;
        shell.showStatus?.(this.t("Reverting display settings..."));
        try {
          await shell.rpc("OSConfigurationRpc.saveSettings", {
            name: "display",
            settings: previousSettings
          });
          shell.showStatus?.(this.t("Display settings reverted."), "success");
        } catch (err) {
          this.log.warn("Display settings not put back", { error: err?.message });
          const text = failureText(err, this.t("The earlier display settings could not be put back"), (key, params) => this.t(key, params));
          shell.changeSaver?.noteFailure?.(text, "NOT_TAKEN_BACK");
          shell.showStatus?.(text, "error");
        }

        const root = document.querySelector(".os-settings-shell");
        shell.changeSaver?.cancel?.(); // the page is reloaded with the kept values: nothing else waits to save
        if (root && shell.loadTabSettings) {
          await shell.loadTabSettings(root, { insideSave: true });
        }
        resolve(false);
      };

      modal.querySelector("#btn-keep-display")?.addEventListener("click", cleanupAndKeep);
      modal.querySelector("#btn-revert-display")?.addEventListener("click", cleanupAndRevert);

      const keydownHandler = (e) => {
        if (e.key === "Escape") cleanupAndRevert();
      };
      document.addEventListener("keydown", keydownHandler);
      this._unanswered = cleanupAndRevert;
      if (this._leaving) cleanupAndRevert();
    });
  }

  /** The window closes: nobody answers the question any more, so the settings from before come back, now or when the save is through. */
  async takeBackUnanswered() {
    this._leaving = true;
    await this._unanswered?.();
  }

  staysOpen() { this._leaving = false; }
}
