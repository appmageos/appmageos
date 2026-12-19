export default class MouseTouchpadPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("MouseTouchpadPanel") : (window.Logger ? new window.Logger("MouseTouchpadPanel") : console));
  }

  static id = "mouse-touchpad";
  static label = "Mouse & Touchpad";
  static icon = "bi bi-mouse3-fill";
  static position = 50;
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
      shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "input-devices" }) || {};
    } catch (err) {
      this.log.warn("Failed to query input-devices settings:", err);
      shell.settings = {};
    }

    const mouseSpeed = shell.settings.mouse_cursor_speed !== undefined ? Number(shell.settings.mouse_cursor_speed) : 0.0;
    const touchpadSpeed = shell.settings.touchpad_cursor_speed !== undefined ? Number(shell.settings.touchpad_cursor_speed) : 0.0;
    const tapToClick = shell.settings.touchpad_tap_to_click !== false;
    const naturalScroll = !!shell.settings.touchpad_natural_scroll;
    const leftHanded = !!shell.settings.left_handed_mode;
    // Gestures are read from the compositor's own config, not the stored settings: it is on when the
    // swipe plugin is loaded, whoever turned it on.
    let gestures = shell.settings.touchpad_gestures;
    try {
      const live = await shell.rpc("OSConfigurationRpc.getInputDevicesState", {});
      if (typeof live?.touchpad_gestures === "boolean") gestures = live.touchpad_gestures;
    } catch (err) {
      this.log.warn("Failed to read touchpad gesture state:", err);
    }
    const touchpadGestures = gestures !== false;

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Mouse">${shell.t("Mouse")}</h3>

        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 12px; padding: 16px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span data-i18n="Pointer Speed">${shell.t("Pointer Speed")}</span>
            <span id="mouse-speed-label" style="font-size: var(--os-text-sm); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${Math.round((mouseSpeed + 1) * 50)}%</span>
          </div>
          <input type="range" class="win-range" id="mouse-speed-slider" min="-1" max="1" step="0.05" value="${mouseSpeed}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <div class="settings-row">
          <span data-i18n="Primary Button">${shell.t("Primary Button")}</span>
          <select class="settings-select form-select" id="mouse-hand-select" style="max-width: 240px;">
            <option value="right" data-i18n="Left (Right-handed)" ${!leftHanded ? 'selected' : ''}>${shell.t("Left (Right-handed)")}</option>
            <option value="left" data-i18n="Right (Left-handed)" ${leftHanded ? 'selected' : ''}>${shell.t("Right (Left-handed)")}</option>
          </select>
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Touchpad">${shell.t("Touchpad")}</h3>

        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 12px; padding: 16px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span data-i18n="Pointer Speed">${shell.t("Pointer Speed")}</span>
            <span id="touchpad-speed-label" style="font-size: var(--os-text-sm); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${Math.round((touchpadSpeed + 1) * 50)}%</span>
          </div>
          <input type="range" class="win-range" id="touchpad-speed-slider" min="-1" max="1" step="0.05" value="${touchpadSpeed}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <div class="settings-row">
          <span data-i18n="Tap to Click">${shell.t("Tap to Click")}</span>
          <label class="settings-switch">
            <input type="checkbox" id="touchpad-tap-checkbox" ${tapToClick ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <div class="settings-row">
          <span data-i18n="Natural Scrolling (Reverse Direction)">${shell.t("Natural Scrolling (Reverse Direction)")}</span>
          <label class="settings-switch">
            <input type="checkbox" id="touchpad-natural-checkbox" ${naturalScroll ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <div class="settings-row">
          <span>
            <span data-i18n="Touchpad gestures">${shell.t("Touchpad gestures")}</span>
            <small class="settings-row-hint" style="display: block; color: var(--os-text-secondary); font-size: var(--os-text-xs);" data-i18n="Three fingers left or right: switch workspace. Three or four fingers up: overview.">${shell.t("Three fingers left or right: switch workspace. Three or four fingers up: overview.")}</small>
          </span>
          <label class="settings-switch">
            <input type="checkbox" id="touchpad-gestures-checkbox" ${touchpadGestures ? 'checked' : ''}>
            <span></span>
          </label>
        </div>
      </div>
    `;

    this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    const mouseSlider = container.querySelector("#mouse-speed-slider");
    if (mouseSlider) {
      mouseSlider.addEventListener("input", (e) => {
        const val = parseFloat(e.target.value);
        shell.settings.mouse_cursor_speed = val;
        const label = container.querySelector("#mouse-speed-label");
        if (label) label.textContent = `${Math.round((val + 1) * 50)}%`;
      });
      mouseSlider.addEventListener("change", () => shell.changed?.());
    }

    const handSelect = container.querySelector("#mouse-hand-select");
    if (handSelect) {
      handSelect.addEventListener("change", (e) => {
        shell.settings.left_handed_mode = e.target.value === "left";
        shell.changed?.(); // Saved at once
      });
    }

    const tpSlider = container.querySelector("#touchpad-speed-slider");
    if (tpSlider) {
      tpSlider.addEventListener("input", (e) => {
        const val = parseFloat(e.target.value);
        shell.settings.touchpad_cursor_speed = val;
        const label = container.querySelector("#touchpad-speed-label");
        if (label) label.textContent = `${Math.round((val + 1) * 50)}%`;
      });
      tpSlider.addEventListener("change", () => shell.changed?.());
    }

    const tapBox = container.querySelector("#touchpad-tap-checkbox");
    if (tapBox) {
      tapBox.addEventListener("change", (e) => {
        shell.settings.touchpad_tap_to_click = e.target.checked;
        shell.changed?.(); // Saved at once
      });
    }

    const gestureBox = container.querySelector("#touchpad-gestures-checkbox");
    if (gestureBox) {
      gestureBox.addEventListener("change", (e) => {
        shell.settings.touchpad_gestures = e.target.checked;
        shell.changed?.(); // Saved at once
      });
    }

    const natBox = container.querySelector("#touchpad-natural-checkbox");
    if (natBox) {
      natBox.addEventListener("change", (e) => {
        shell.settings.touchpad_natural_scroll = e.target.checked;
        shell.changed?.(); // Saved at once
      });
    }
  }

  async save(shell) {
    return shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "input-devices",
      settings: shell.settings
    });
  }
}
