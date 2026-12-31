import { escapeHtml } from "@appmage/app-sdk";
import { OS_FONT_SUGGESTIONS, OS_TYPOGRAPHY_DEFAULTS } from "@appmage/app-sdk/appearance";
import { attempt } from "./helpers/panelProblems.js";

/** The accent colour a theme brings for light or dark, or "". */
const themeAccent = (theme, mode) => theme?.tokens?.[mode || "light"]?.["--os-accent-default"] || "";

export default class AppearancePanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("AppearancePanel") : (window.Logger ? new window.Logger("AppearancePanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "appearance";
  static label = "Appearance";
  static icon = "bi bi-palette-fill";
  static position = 10;
  static adminOnly = false;

  async render(shell, container) {
    const settings = shell.settings || {};
    const currentThemeMode = settings.theme || "light";
    const typography = { ...OS_TYPOGRAPHY_DEFAULTS, ...settings };
    const fontOptions = OS_FONT_SUGGESTIONS.map(font => `<option value="${shell.escapeHtml(font)}">`).join("");

    // Fetch theme list from server
    // Not caught: an empty list would say that no theme is installed.
    const themes = await shell.rpc("ThemeRpc.listThemes") || [];

    // No theme set: the one the theme data marks as the default.
    const currentThemeId = settings.themeId || themes.find(t => t.default)?.id || themes[0]?.id || "";
    const activeTheme = themes.find(t => t.id === currentThemeId);
    this.themeId = currentThemeId;

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title">${this.t("Visual Theme")}</h3>
        <p class="settings-help">${this.t("Select a system-wide theme interface. Custom themes can be installed from the App Center.")}</p>
        ${activeTheme?.description ? `<p class="settings-help theme-description" data-i18n-skip>${shell.escapeHtml(activeTheme.description)}</p>` : ""}
        
        <div class="settings-row" style="margin-bottom: 20px;">
          <span>${this.t("Theme Selector")}</span>
          <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
            <select id="theme-id-select" class="theme-select settings-select" style="min-width: 180px;">
              ${themes.map(t => `<option value="${escapeHtml(t.id)}" ${t.id === currentThemeId ? "selected" : ""} data-i18n-skip>${shell.escapeHtml(t.name)}</option>`).join("")}
            </select>
            ${activeTheme && !activeTheme.readOnly ? `
              <button class="theme-btn theme-btn-secondary btn-theme-delete" data-id="${escapeHtml(currentThemeId)}" title="${this.t("Delete Theme")}" style="padding: 6px 12px; display: inline-flex; align-items: center; gap: 4px; color: var(--bs-danger); border-color: var(--bs-border-color); background: transparent; cursor: pointer; font-size: var(--os-text-sm);">
                <i class="bi bi-trash"></i> ${this.t("Delete")}
              </button>
            ` : ""}
          </div>
        </div>

        <div class="settings-row" style="margin-bottom: 20px;">
          <span>${this.t("Color Mode")}</span>
          <div class="theme-picker-group" style="display: flex; gap: 8px;">
            <button class="theme-btn theme-btn-secondary ${currentThemeMode === 'light' ? 'active' : ''}" data-mode="light" style="display: inline-flex; align-items: center; gap: 6px;">
              <i class="bi bi-sun-fill"></i> ${this.t("Light Mode")}
            </button>
            <button class="theme-btn theme-btn-secondary ${currentThemeMode === 'dark' ? 'active' : ''}" data-mode="dark" style="display: inline-flex; align-items: center; gap: 6px;">
              <i class="bi bi-moon-fill"></i> ${this.t("Dark Mode")}
            </button>
          </div>
        </div>

        <div class="settings-row" style="align-items: flex-start;">
          <span>${this.t("Accent Color")}</span>
          <div style="display: flex; flex-direction: column; gap: 10px;">
            <div class="accent-presets" style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
              ${[
                { name: "Indigo", hex: "#4F46E5" },
                { name: "Blue", hex: "#3B82F6" },
                { name: "Teal", hex: "#0D9488" },
                { name: "Green", hex: "#10B981" },
                { name: "Amber", hex: "#F59E0B" },
                { name: "Red", hex: "#EF4444" },
                { name: "Purple", hex: "#8B5CF6" }
              ].map(p => {
                const isSelected = (settings.accent || "#4f8cff").toLowerCase() === p.hex.toLowerCase() ? "active" : "";
                return `<button type="button" class="accent-swatch ${isSelected}" data-color="${p.hex}" title="${this.t(p.name)}" style="width: 24px; height: 24px; border-radius: 50%; border: 2px solid var(--bs-border-color); background-color: ${p.hex}; cursor: pointer; padding: 0; transition: transform var(--os-motion-duration-fast);"></button>`;
              }).join("")}
            </div>
            <div style="display: flex; align-items: center; gap: 8px;">
              <input class="theme-input" id="custom-accent-color-picker" type="color" aria-label="${this.t("Custom Color")}" data-setting="accent" value="${shell.escapeHtml(settings.accent || "#4f8cff")}" style="width: 42px; height: 32px; padding: 2px; border-radius: var(--os-radius-xs); border: 1px solid var(--bs-border-color);">
              <span style="font-size: var(--os-text-sm); color: var(--bs-secondary-color);">${this.t("Custom Color")}</span>
            </div>
          </div>
        </div>

        <div class="settings-row" style="align-items: flex-start; margin-top: 16px;">
          <span>${this.t("Icon Accent Color")}</span>
          <div style="display: flex; flex-direction: column; gap: 10px;">
            <div class="icon-accent-presets" style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
              ${[
                { name: "Sky Blue", hex: "#38BDF8" },
                { name: "Cyan", hex: "#06B6D4" },
                { name: "Indigo", hex: "#818CF8" },
                { name: "Emerald", hex: "#34D399" },
                { name: "Amber", hex: "#FBBF24" },
                { name: "Rose", hex: "#FB7185" },
                { name: "Purple", hex: "#C084FC" },
                { name: "Match Primary", hex: "inherit" }
              ].map(p => {
                const currentIcon = settings.iconAccent || (currentThemeMode === 'light' ? '#0284c7' : '#38bdf8');
                const isSelected = (currentIcon.toLowerCase() === p.hex.toLowerCase() || (p.hex === 'inherit' && settings.iconAccent === 'inherit')) ? "active" : "";
                const bgStyle = p.hex === 'inherit' ? 'var(--os-accent, #3b82f6)' : p.hex;
                const iconPart = p.hex === 'inherit' ? `<i class="bi bi-link" style="color: var(--os-on-color); font-size: var(--os-text-2xs);"></i>` : '';
                return `<button type="button" class="icon-accent-swatch ${isSelected}" data-color="${p.hex}" title="${this.t(p.name)}" style="width: 24px; height: 24px; border-radius: 50%; border: 2px solid var(--bs-border-color); background-color: ${bgStyle}; cursor: pointer; padding: 0; transition: transform var(--os-motion-duration-fast); display: grid; place-items: center;">${iconPart}</button>`;
              }).join("")}
            </div>
            <div style="display: flex; align-items: center; gap: 8px;">
              <input class="theme-input" id="custom-icon-accent-color-picker" type="color" aria-label="${this.t("Custom Icon Color")}" data-setting="iconAccent" value="${shell.escapeHtml(settings.iconAccent && settings.iconAccent !== 'inherit' ? settings.iconAccent : (currentThemeMode === 'light' ? '#0284c7' : '#38bdf8'))}" style="width: 42px; height: 32px; padding: 2px; border-radius: var(--os-radius-xs); border: 1px solid var(--bs-border-color);">
              <span style="font-size: var(--os-text-sm); color: var(--bs-secondary-color);">${this.t("Custom Icon Color")}</span>
            </div>
          </div>
        </div>

        <div class="settings-row" style="margin-top: 16px;">
          <span>${this.t("Contrast")}</span>
          <select class="theme-select settings-select" id="appearance-contrast">
            <option value="normal" ${settings.contrast !== "high" ? "selected" : ""}>${this.t("Normal")}</option>
            <option value="high" ${settings.contrast === "high" ? "selected" : ""}>${this.t("High")}</option>
          </select>
        </div>

        <div class="settings-row" style="margin-top: 16px;">
          <span>${this.t("Surface Solidness")}</span>
          <div style="display: flex; align-items: center; gap: 12px; flex: 1; max-width: 240px;">
            <input type="range" min="0" max="100" step="5" class="theme-input settings-slider" id="appearance-solidify" value="${settings.solidify || 0}" style="flex: 1;">
            <span id="label-appearance-solidify" style="font-size: var(--os-text-sm); font-weight: 600; min-width: 40px; text-align: end;">${settings.solidify || 0}%</span>
          </div>
        </div>

        <div class="settings-row" style="margin-top: 16px;">
          <span>${this.t("Reduce Motion")}</span>
          <input type="checkbox" id="appearance-reduced-motion" ${settings.reducedMotion ? "checked" : ""}>
        </div>

        <div class="settings-row" style="margin-top: 16px;">
          <span>${this.t("Theme Extension Pack")}</span>
          <button type="button" id="appearance-more-themes" class="theme-btn theme-btn-secondary" style="text-decoration: none; display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; font-size: var(--os-text-sm);">
            <i class="bi bi-cloud-arrow-down-fill"></i> ${this.t("Get More Themes in App Center")}
          </button>
        </div>
      </div>

      <div class="settings-group glass" style="margin-top: 20px;">
        <h3 class="group-title">${this.t("Typography & Sizing")}</h3>
        
        <div class="settings-row">
          <span>${this.t("Interface & Labels")}</span>
          <div class="settings-inline-fields">
            <input class="theme-input settings-input" id="typography-uiFont" aria-label="${this.t("Interface & Labels")}: ${this.t("Font")}" value="${shell.escapeHtml(typography.uiFont)}" list="font-family-options">
            <input class="theme-input settings-input font-size-input" type="number" min="11" max="22" id="typography-uiFontSize" aria-label="${this.t("Interface & Labels")}: ${this.t("Font size")}" value="${Number(typography.uiFontSize)}">
          </div>
        </div>

        <div class="settings-row">
          <span>${this.t("Fields & Editors")}</span>
          <div class="settings-inline-fields">
            <input class="theme-input settings-input" id="typography-contentFont" aria-label="${this.t("Fields & Editors")}: ${this.t("Font")}" value="${shell.escapeHtml(typography.contentFont)}" list="font-family-options">
            <input class="theme-input settings-input font-size-input" type="number" min="10" max="32" id="typography-contentFontSize" aria-label="${this.t("Fields & Editors")}: ${this.t("Font size")}" value="${Number(typography.contentFontSize)}">
          </div>
        </div>

        <div class="settings-row">
          <span>${this.t("Terminal")}</span>
          <div class="settings-inline-fields">
            <input class="theme-input settings-input" id="typography-terminalFont" aria-label="${this.t("Terminal")}: ${this.t("Font")}" value="${shell.escapeHtml(typography.terminalFont)}" list="font-family-options">
            <input class="theme-input settings-input font-size-input" type="number" min="9" max="28" id="typography-terminalFontSize" aria-label="${this.t("Terminal")}: ${this.t("Font size")}" value="${Number(typography.terminalFontSize)}">
          </div>
        </div>

        <datalist id="font-family-options">${fontOptions}</datalist>
        <p class="settings-help" style="margin-top: 12px;">${this.t("Fonts are configured with logical sizes scaling proportionally to maintain usability and layout balance.")}</p>
      </div>
    `;
  }

  async bindEvents(shell, container) {
    // Theme selector dropdown change handler
    const themeSelect = container.querySelector("#theme-id-select");
    const drawnTheme = this.themeId;
    const currentThemeId = () => shell.settings.themeId || drawnTheme;
    if (themeSelect) {
      themeSelect.addEventListener("change", async (e) => {
        const selectedId = e.target.value;
        let themeData = null;
        try {
          themeData = await shell.rpc("ThemeRpc.getTheme", { id: selectedId });
        } catch (error) {
          this.log.warn("Theme not read", { id: selectedId, error: error?.message });
        }
        if (!themeData) {
          // Nothing is saved: a theme without its colours would leave the desktop half changed.
          themeSelect.value = currentThemeId();
          shell.showStatus?.(shell.t("This theme could not be opened. The one you had stays."), "error");
          return;
        }
        shell.settings.themeId = selectedId;
        // Propagate GTK integration settings
        shell.settings.gtkThemeLight = themeData.gtkThemeLight || "Adwaita";
        shell.settings.gtkThemeDark = themeData.gtkThemeDark || "Adwaita-dark";
        shell.settings.iconTheme = themeData.iconTheme || "Adwaita";
        shell.settings.cursorTheme = themeData.cursorTheme || "Adwaita";
        shell.settings.accent = themeAccent(themeData, shell.settings.theme) || shell.settings.accent;
        shell.settings.themeTokens = themeData;

        // Apply appearance changes live
        shell.appClient.appearance?.apply(shell.settings);
        
        // Re-render select options and buttons
        await this.render(shell, container);
        await this.bindEvents(shell, container);
        shell.changed?.(); // Saved with the theme's tokens, once they are read
      });
    }

    // Theme delete click handler
    const deleteBtn = container.querySelector(".btn-theme-delete");
    if (deleteBtn) {
      deleteBtn.addEventListener("click", async (e) => {
        const id = deleteBtn.dataset.id;
        if (await shell.destructiveDialog(shell.t("Are you sure you want to delete the theme {id}?",{id}),{title:shell.t("Delete theme"),labels:{primary:shell.t("Delete"),secondary:shell.t("Cancel")}})) {
          try {
            await shell.rpc("ThemeRpc.removeTheme", { id });
            // The server switched back to the default theme; read which one, and its tokens.
            try {
              const saved = await shell.rpc("OSConfigurationRpc.getSettings", { name: "appearance" });
              const fallbackId = saved?.themeId && saved.themeId !== id ? saved.themeId
                : (await shell.rpc("ThemeRpc.listThemes")).find(t => t.default)?.id;
              shell.settings.themeId = fallbackId;
              const themeData = fallbackId ? await shell.rpc("ThemeRpc.getTheme", { id: fallbackId }) : null;
              if (themeData) {
                shell.settings.themeTokens = themeData;
                shell.settings.accent = themeAccent(themeData, shell.settings.theme) || shell.settings.accent;
              }
            } catch (error) {
              // It is deleted; which theme is used now is read again with the page. Never save the deleted one.
              this.log.warn("The theme in use now was not read", { error: error?.message });
              shell.settings.themeId = "";
            }

            // Re-render
            await this.render(shell, container);
            await this.bindEvents(shell, container);

            // Apply live
            shell.appClient.appearance?.apply(shell.settings);
          } catch (err) {
            this.log.warn("Theme not deleted", { id, error: err?.message });
            await shell.alertDialog(shell.t("The theme was not deleted. Try again."),{title:shell.t("Appearance"),severity:"error",icon:"error"});
          }
        }
      });
    }

    container.querySelector("#appearance-more-themes")?.addEventListener("click", (event) =>
      attempt(shell, shell.t("Couldn't open {name}", { name: shell.t("App Center") }), () => shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.AppCenter" }), { button: event.currentTarget }));

    // Solidify slider handler
    const solidifySlider = container.querySelector("#appearance-solidify");
    const solidifyLabel = container.querySelector("#label-appearance-solidify");
    if (solidifySlider) {
      solidifySlider.addEventListener("input", (e) => {
        if (solidifyLabel) solidifyLabel.textContent = `${e.target.value}%`;
        shell.settings.solidify = Number(e.target.value);
        shell.appClient.appearance?.apply(shell.settings);
      });
    }

    // Light/Dark mode click handlers
    container.querySelectorAll(".theme-picker-group button").forEach(btn => {
      btn.addEventListener("click", async () => {
        const mode = btn.dataset.mode, before = shell.settings.theme;
        shell.settings.theme = mode;
        
        container.querySelectorAll(".theme-picker-group button").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");

        // Re-fetch theme defaults for the selected mode
        if (shell.settings.themeId) {
          try {
            const themeData = await shell.rpc("ThemeRpc.getTheme", { id: shell.settings.themeId });
            if (themeData) {
              shell.settings.themeTokens = themeData;
              // The theme's own accent changes with the mode; one the person chose stays.
              const own = shell.settings.accent && shell.settings.accent.toLowerCase() !== themeAccent(themeData, before).toLowerCase();
              if (!own) shell.settings.accent = themeAccent(themeData, mode) || shell.settings.accent;
            }
          } catch (error) {
            this.log.warn("Theme colours not read", { error: error?.message });
          }
        }
        
        shell.appClient.appearance?.apply(shell.settings);
        await this.render(shell, container);
        await this.bindEvents(shell, container);
        shell.changed?.(); // Saved at once
      });
    });

    // Swatch accent clicks
    container.querySelectorAll(".accent-swatch").forEach(swatch => {
      swatch.addEventListener("click", () => {
        container.querySelectorAll(".accent-swatch").forEach(s => s.classList.remove("active"));
        swatch.classList.add("active");
        shell.settings.accent = swatch.dataset.color;
        const picker = container.querySelector("#custom-accent-color-picker");
        if (picker) picker.value = swatch.dataset.color;
        shell.appClient.appearance?.apply(shell.settings);
        shell.changed?.(); // Saved at once, with "Saved" or the reason it failed
      });
    });

    // Custom accent color picker change
    const picker = container.querySelector("#custom-accent-color-picker");
    if (picker) {
      picker.addEventListener("input", (e) => {
        shell.settings.accent = e.target.value;
        container.querySelectorAll(".accent-swatch").forEach(s => {
          if (s.dataset.color.toLowerCase() === e.target.value.toLowerCase()) {
            s.classList.add("active");
          } else {
            s.classList.remove("active");
          }
        });
        shell.appClient.appearance?.apply(shell.settings);
        shell.changed?.(); // Saved at once, with "Saved" or the reason it failed
      });
    }

    // Swatch icon accent clicks
    container.querySelectorAll(".icon-accent-swatch").forEach(swatch => {
      swatch.addEventListener("click", () => {
        container.querySelectorAll(".icon-accent-swatch").forEach(s => s.classList.remove("active"));
        swatch.classList.add("active");
        const color = swatch.dataset.color;
        shell.settings.iconAccent = color;
        const picker = container.querySelector("#custom-icon-accent-color-picker");
        if (picker && color !== "inherit") picker.value = color;
        shell.appClient.appearance?.apply(shell.settings);
        shell.changed?.(); // Saved at once, with "Saved" or the reason it failed
      });
    });

    // Custom icon accent color picker change
    const iconPicker = container.querySelector("#custom-icon-accent-color-picker");
    if (iconPicker) {
      iconPicker.addEventListener("input", (e) => {
        shell.settings.iconAccent = e.target.value;
        container.querySelectorAll(".icon-accent-swatch").forEach(s => {
          if (s.dataset.color.toLowerCase() === e.target.value.toLowerCase()) {
            s.classList.add("active");
          } else {
            s.classList.remove("active");
          }
        });
        shell.appClient.appearance?.apply(shell.settings);
        shell.changed?.(); // Saved at once, with "Saved" or the reason it failed
      });
    }

    // Contrast change
    const contrastSelect = container.querySelector("#appearance-contrast");
    if (contrastSelect) {
      contrastSelect.addEventListener("change", (e) => {
        shell.settings.contrast = e.target.value;
        shell.appClient.appearance?.apply(shell.settings);
      });
    }

    // Reduced motion checkbox
    const motionCheckbox = container.querySelector("#appearance-reduced-motion");
    if (motionCheckbox) {
      motionCheckbox.addEventListener("change", (e) => {
        shell.settings.reducedMotion = e.target.checked;
        shell.appClient.appearance?.apply(shell.settings);
      });
    }

    // Bind typography inputs
    const binds = [
      { id: "typography-uiFont", key: "uiFont" },
      { id: "typography-uiFontSize", key: "uiFontSize", num: true },
      { id: "typography-contentFont", key: "contentFont" },
      { id: "typography-contentFontSize", key: "contentFontSize", num: true },
      { id: "typography-terminalFont", key: "terminalFont" },
      { id: "typography-terminalFontSize", key: "terminalFontSize", num: true }
    ];

    binds.forEach(b => {
      const el = container.querySelector(`#${b.id}`);
      if (el) {
        el.addEventListener("input", (e) => {
          shell.settings[b.key] = b.num ? Number(e.target.value) : e.target.value;
          shell.appClient.appearance?.apply(shell.settings);
        });
      }
    });
  }

  async save(shell) {
    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "appearance",
      settings: shell.settings
    });
  }
}
