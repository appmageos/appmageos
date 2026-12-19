export default class DisplayPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DisplayPanel") : (window.Logger ? new window.Logger("DisplayPanel") : console));
  }

  static id = "display";
  static label = "Display";
  static icon = "bi bi-display";
  static position = 30;
  static adminOnly = false;
  static immediate = false;
  /** A display change applies at once, then reverts by itself unless kept within this many seconds. */
  static REVERT_SECONDS = 15;

  constructor() {
    this.revertSeconds = DisplayPanel.REVERT_SECONDS;
    this.selectedMonitorIndex = 0;
    this.showAllRefreshRates = false;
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
    try {
      const dispRes = await shell.rpc("OSConfigurationRpc.getDisplays");
      shell.displays = Array.isArray(dispRes) ? dispRes : (dispRes?.displays || dispRes?.monitors || []);
    } catch (err) {
      this.log.warn("Failed to query displays:", err);
      shell.displays = [];
    }

    try {
      shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "display" }) || {};
    } catch (err) {
      shell.settings = {};
    }

    const reconciled = [];
    const savedMonitors = shell.settings.monitors || [];
    for (const d of (shell.displays || [])) {
      const saved = savedMonitors.find(m => m.name === d.name);
      reconciled.push({
        name: d.name,
        enabled: saved ? (saved.enabled !== undefined ? saved.enabled : d.enabled) : d.enabled,
        mode: saved ? (saved.mode || d.currentMode || d.preferredMode || (d.modes?.[0] ? d.modes[0].mode : "1280x720")) : (d.currentMode || d.preferredMode || (d.modes?.[0] ? d.modes[0].mode : "1280x720")),
        position: saved ? (saved.position || d.position || "0,0") : (d.position || "0,0"),
        transform: saved ? (saved.transform || d.transform || "normal") : (d.transform || "normal"),
        scale: saved ? (saved.scale !== undefined ? saved.scale : (d.scale || 1.0)) : (d.scale || 1.0)
      });
    }
    shell.settings.monitors = reconciled;
    if (!this.initialDisplaySettings) {
      this.initialDisplaySettings = JSON.parse(JSON.stringify(shell.settings));
    }

    this.renderDisplayContent(shell, container);
  }

  renderDisplayContent(shell, container) {
    const monitors = shell.settings.monitors || [];
    if (this.selectedMonitorIndex >= monitors.length) {
      this.selectedMonitorIndex = 0;
    }
    const selectedIdx = this.selectedMonitorIndex;
    const selectedMon = monitors[selectedIdx];

    let minX = 0, minY = 0, maxX = 0, maxY = 0;
    monitors.forEach(mon => {
      if (!mon.enabled) return;
      const [x, y] = (mon.position || "0,0").split(",").map(Number);
      const [w, h] = (mon.mode || "1280x720").split("@")[0].split("x").map(Number);
      minX = Math.min(minX, x || 0);
      minY = Math.min(minY, y || 0);
      maxX = Math.max(maxX, (x || 0) + (w || 1280));
      maxY = Math.max(maxY, (y || 0) + (h || 720));
    });
    const totalWidth = maxX - minX || 1280;
    const totalHeight = maxY - minY || 720;
    const canvasW = 460;
    const canvasH = 200;
    const scaleFactor = Math.min((canvasW - 40) / totalWidth, (canvasH - 40) / totalHeight, 0.08);

    const monitorBoxes = monitors.map((mon, index) => {
      const [x, y] = (mon.position || "0,0").split(",").map(Number);
      const [w, h] = (mon.mode || "1280x720").split("@")[0].split("x").map(Number);
      const width = Math.max(40, (w || 1280) * scaleFactor);
      const height = Math.max(30, (h || 720) * scaleFactor);
      const left = ((x || 0) - minX) * scaleFactor + (canvasW - totalWidth * scaleFactor) / 2;
      const top = ((y || 0) - minY) * scaleFactor + (canvasH - totalHeight * scaleFactor) / 2;
      const isSelected = selectedIdx === index;
      const isEnabled = mon.enabled;

      return `
        <div class="visual-monitor-box ${isSelected ? 'selected' : ''} ${!isEnabled ? 'disabled' : ''}" 
             data-index="${index}"
             style="position: absolute; left: ${left}px; top: ${top}px; width: ${width}px; height: ${height}px; 
                    border: 2px solid ${isSelected ? 'var(--os-accent, var(--bs-primary))' : 'var(--os-border-color, var(--bs-border-color))'}; 
                    border-radius: var(--os-radius-sm); background: ${isSelected ? 'color-mix(in srgb, var(--bs-primary) 15%, transparent)' : 'var(--os-surface-2, var(--bs-tertiary-bg))'}; 
                    display: flex; flex-direction: column; align-items: center; justify-content: center; 
                    cursor: pointer; box-shadow: ${isSelected ? '0 0 12px color-mix(in srgb, var(--bs-primary) 30%, transparent)' : '0 2px 4px rgba(0,0,0,0.1)'};
                    transition: all var(--os-motion-duration-base);">
          <div style="font-weight: 700; font-size: var(--os-text-sm); color: ${isSelected ? 'var(--os-accent, var(--bs-primary))' : 'var(--os-text-primary, var(--bs-heading-color))'};">${shell.escapeHtml(mon.name)}</div>
          <div style="font-size: calc(var(--os-text-base) * 0.714); color: var(--os-text-secondary, var(--bs-secondary-color));">${isEnabled ? `${w}x${h}` : 'OFF'}</div>
        </div>
      `;
    }).join("");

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
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Display Arrangement">${shell.t("Display Arrangement")}</h3>
        <span data-i18n="Select and align monitors to arrange your workspace." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 8px;">${shell.t("Select and align monitors to arrange your workspace.")}</span>
        
        <div class="arrangement-canvas-wrapper" style="position: relative; height: ${canvasH}px; width: 100%; max-width: ${canvasW}px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--os-surface-3, var(--bs-tertiary-bg)); overflow: hidden; margin: 0 auto 16px;">
          ${monitorBoxes}
        </div>

        ${selectedMon ? `
          <div class="monitor-details-subpanel" style="display: flex; flex-direction: column; gap: 16px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); padding-top: 16px;">
            <h4 style="margin: 0; font-size: var(--os-text-base); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color)); display: flex; align-items: center; gap: 8px;">
              <i class="bi bi-display"></i> <span data-i18n="Selected:">${shell.t("Selected:")}</span> ${shell.escapeHtml(selectedMon.name)}
            </h4>

            <div class="settings-row">
              <span data-i18n="Enable Display">${shell.t("Enable Display")}</span>
              <label class="settings-switch">
                <input class="settings-checkbox" type="checkbox" id="mon-enabled" ${selectedMon.enabled ? 'checked' : ''}>
                <span></span>
              </label>
            </div>

            <div class="mon-config-fields ${!selectedMon.enabled ? 'locked-group' : ''}" style="display: flex; flex-direction: column; gap: 12px; ${!selectedMon.enabled ? 'opacity: 0.5; pointer-events: none;' : ''}">
              <div class="settings-row">
                <span data-i18n="Resolution & Refresh Rate">${shell.t("Resolution & Refresh Rate")}</span>
                <select class="settings-select form-select" id="mon-mode" style="max-width: 260px;">
                  ${modesList.map(m => {
                    const displayStr = `${m.mode} @ ${Number(m.refresh).toFixed(2)} Hz` + (m.preferred ? ` (${shell.t("Preferred")})` : "");
                    const val = `${m.mode}@${m.refresh}`;
                    return `<option value="${val}" ${selectedMon.mode === val || selectedMon.mode === m.mode ? 'selected' : ''}>${displayStr}</option>`;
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

              <div class="settings-row">
                <div style="display: flex; flex-direction: column;">
                  <span data-i18n="Arrange Position">${shell.t("Arrange Position")}</span>
                  <span style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color));"><span data-i18n="Coordinate:">${shell.t("Coordinate:")}</span> ${shell.escapeHtml(selectedMon.position || "0,0")}</span>
                </div>
                <div style="display: flex; gap: 8px;">
                  <button class="settings-btn btn-mon-pos" data-action="left" data-i18n="Move Left" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Left")}</button>
                  <button class="settings-btn btn-mon-pos" data-action="right" data-i18n="Move Right" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Move Right")}</button>
                  <button class="settings-btn btn-mon-pos" data-action="reset" data-i18n="Reset (0,0)" style="font-size: var(--os-text-xs); height: 32px;">${shell.t("Reset (0,0)")}</button>
                </div>
              </div>
            </div>
          </div>
        ` : ''}
      </div>
    `;

    this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    const monitors = shell.settings.monitors || [];
    const selectedIdx = this.selectedMonitorIndex;
    const selectedMon = monitors[selectedIdx];

    container.querySelectorAll(".visual-monitor-box").forEach(box => {
      box.addEventListener("click", () => {
        this.selectedMonitorIndex = parseInt(box.dataset.index, 10);
        this.renderDisplayContent(shell, container);
      });
    });

    const monEnabled = container.querySelector("#mon-enabled");
    if (monEnabled && selectedMon) {
      monEnabled.addEventListener("change", (e) => {
        selectedMon.enabled = e.target.checked;
        this.renderDisplayContent(shell, container);
      });
    }

    const monMode = container.querySelector("#mon-mode");
    if (monMode && selectedMon) {
      monMode.addEventListener("change", (e) => {
        selectedMon.mode = e.target.value;
        this.renderDisplayContent(shell, container);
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
        selectedMon.transform = e.target.value;
        this.renderDisplayContent(shell, container);
      });
    }

    const monScale = container.querySelector("#mon-scale");
    if (monScale && selectedMon) {
      monScale.addEventListener("change", (e) => {
        selectedMon.scale = parseFloat(e.target.value);
        this.renderDisplayContent(shell, container);
      });
    }

    container.querySelectorAll(".btn-mon-pos").forEach(btn => {
      btn.addEventListener("click", () => {
        if (!selectedMon) return;
        const action = btn.dataset.action;
        const [cx, cy] = (selectedMon.position || "0,0").split(",").map(Number);
        const [cw, ch] = (selectedMon.mode || "1280x720").split("@")[0].split("x").map(Number);

        if (action === "reset") {
          selectedMon.position = "0,0";
        } else if (action === "left") {
          const other = monitors.find((m, i) => i !== selectedIdx && m.enabled);
          if (other) {
            const [ox, oy] = (other.position || "0,0").split(",").map(Number);
            selectedMon.position = `${ox - cw},${oy}`;
          } else {
            selectedMon.position = `${cx - 100},${cy}`;
          }
        } else if (action === "right") {
          const other = monitors.find((m, i) => i !== selectedIdx && m.enabled);
          if (other) {
            const [ox, oy] = (other.position || "0,0").split(",").map(Number);
            const [ow] = (other.mode || "1280x720").split("@")[0].split("x").map(Number);
            selectedMon.position = `${ox + ow},${oy}`;
          } else {
            selectedMon.position = `${cx + 100},${cy}`;
          }
        }
        this.renderDisplayContent(shell, container);
        shell.changed?.(); // Applied at once, then Keep / Revert
      });
    });
  }

  async save(shell) {
    const previousSettings = JSON.parse(JSON.stringify(this.initialDisplaySettings || { monitors: [] }));
    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "display",
      settings: shell.settings
    });
    return this.showKeepDisplaySettingsModal(shell, previousSettings);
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
          <div style="font-size: var(--os-text-sm); font-weight: 700; color: var(--bs-warning);" id="revert-timer-text">${this.t("Reverting in {seconds} seconds...", { seconds: countdown })}</div>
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
          shell.showStatus?.(`${this.t("Revert failed")}: ${err.message}`, "error");
        }

        const root = document.querySelector(".os-settings-shell");
        shell.changeSaver?.cancel?.(); // the page is reloaded with the kept values: nothing else waits to save
        if (root && shell.loadTabSettings) {
          await shell.loadTabSettings(root);
        }
        resolve(false);
      };

      modal.querySelector("#btn-keep-display")?.addEventListener("click", cleanupAndKeep);
      modal.querySelector("#btn-revert-display")?.addEventListener("click", cleanupAndRevert);

      const keydownHandler = (e) => {
        if (e.key === "Escape") cleanupAndRevert();
      };
      document.addEventListener("keydown", keydownHandler);
    });
  }
}
