import { escapeHtml } from "@appmage/app-sdk";
// Language & Region: the interface language, the regional formats (dates,
// numbers, currency and units, `locale.formats`, the same choice as the installer's "Formats") and
// the keyboard layout.
import { renderFormatsPicker, attachFormatsPicker, formatsLocaleFor, countryForZone } from "@appmage/app-sdk/region-formats";
import { loadTimezoneTable } from "@appmage/app-sdk/timezone-picker";

export default class LanguagePanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("LanguagePanel") : (window.Logger ? new window.Logger("LanguagePanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "language";
  static label = "Language & Region";
  static icon = "bi bi-translate";
  static position = 90;
  static adminOnly = false;
  static immediate = false;

  async render(shell, container) {
    let currentLocale = {};
    try {
      currentLocale = await shell.rpc("OSConfigurationRpc.getSettings", { name: "locale" }) || {};
    } catch {}

    let keyboardState = { layout: "us", layoutsList: [] };
    try {
      keyboardState = await shell.rpc("OSConfigurationRpc.getKeyboardState") || keyboardState;
    } catch {}

    const availableLanguages = shell.appClient?.tx?.getAvailableLanguages?.() || [
      { code: "en", name: "English", dir: "ltr" },
      { code: "es", name: "Español", dir: "ltr" },
      { code: "ar", name: "العربية", dir: "rtl" },
      { code: "ta", name: "தமிழ்", dir: "ltr" },
      { code: "hi", name: "हिन्दी", dir: "ltr" }
    ];

    const currentLang = shell.appClient?.tx?.getCurrentLanguage?.() || localStorage.getItem("userLanguage") || currentLocale.language || "en";
    // Formats: what is set (here, by the installer, or the system's), else the language in the
    // country of the system's time zone, from the locales this system has.
    const formatLocales = await shell.rpc("SystemRpc.listFormatLocales", {}).then((r) => (Array.isArray(r?.locales) ? r.locales : null)).catch(() => null);
    const zoneRows = await loadTimezoneTable((method, params) => shell.rpc(method, params)).catch(() => []);
    const derived = formatsLocaleFor({ language: currentLocale.language || currentLang, country: countryForZone(currentLocale.timezone, zoneRows), available: formatLocales });
    this.formatsState = { stored: currentLocale.formats || "", value: currentLocale.formats || derived.locale, available: formatLocales || [], suggestion: derived.locale, language: currentLang, chosen: false };
    const currentLayout = keyboardState.layout || "us";
    const layouts = keyboardState.layoutsList || [];

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Display Language & Translation">${shell.t("Display Language & Translation")}</h3>
        <div class="settings-row" style="display: flex; justify-content: space-between; align-items: center;">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" style="font-weight: 600;" data-i18n="Desktop Interface Language">${shell.t("Desktop Interface Language")}</span>
            <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Select the language and layout direction for the desktop shell and applications">${shell.t("Select the language and layout direction for the desktop shell and applications")}</span>
          </div>
          <select class="settings-select form-select" id="desktop-language-select" style="max-width: 220px;">
            ${availableLanguages.map(l => `<option value="${escapeHtml(l.code)}" ${l.code === currentLang ? "selected" : ""}>${escapeHtml(l.name)} (${escapeHtml(l.code)}) ${l.dir === "rtl" ? "— RTL" : ""}</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="settings-group glass" style="margin-top: 16px;">
        <h3 class="group-title" data-i18n="Formats">${shell.t("Formats")}</h3>
        <div class="settings-row" style="display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" style="font-weight: 600;" data-i18n="Dates, numbers and currency">${shell.t("Dates, numbers and currency")}</span>
            <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="How dates, times, numbers, currency and measurements are written. The language stays the same.">${shell.t("How dates, times, numbers, currency and measurements are written. The language stays the same.")}</span>
          </div>
          <div id="formats-picker-host" data-settings-view style="inline-size: min(100%, 360px);">
            ${renderFormatsPicker(this.formatsState.value, { idPrefix: "formats", name: "formats", popup: true, suggested: !this.formatsState.stored, t: (key, params) => shell.t(key, params) })}
          </div>
        </div>
      </div>

      <div class="settings-group glass" style="margin-top: 16px;">
        <h3 class="group-title" data-i18n="Keyboard Layout (systemd-localed)">${shell.t("Keyboard Layout (systemd-localed)")}</h3>
        <div class="settings-row" style="display: flex; justify-content: space-between; align-items: center;">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" style="font-weight: 600;" data-i18n="Input Source Layout">${shell.t("Input Source Layout")}</span>
            <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Set standard physical keyboard keymap">${shell.t("Set standard physical keyboard keymap")}</span>
          </div>
          <select class="settings-select form-select" id="keyboard-layout-select" style="max-width: 220px;">
            ${layouts.map(l => `<option value="${l.code}" ${l.code === currentLayout ? "selected" : ""}>${l.name || l.code}</option>`).join("")}
            ${layouts.length === 0 ? `<option value="us">${this.t("English (US)")}</option>` : ''}
          </select>
        </div>
      </div>
    `;
  }

  async bindEvents(shell, container) {
    const host = container.querySelector("#formats-picker-host");
    if (!host || !this.formatsState) return;
    const state = this.formatsState;
    [this.formatsPicker] = attachFormatsPicker(host, { t: (key, params) => shell.t(key, params), available: state.available, suggestion: state.suggestion,
      language: state.language, onChange: (locale) => { state.value = locale; state.chosen = true; shell.changed?.(); } });
  }

  async save(shell) {
    const langSelect = document.querySelector("#desktop-language-select");
    const kbSelect = document.querySelector("#keyboard-layout-select");

    if (langSelect) {
      const newLang = langSelect.value;
      const available = shell.appClient?.tx?.getAvailableLanguages?.() || [
        { code: "en", name: "English", dir: "ltr" },
        { code: "es", name: "Español", dir: "ltr" },
        { code: "ar", name: "العربية", dir: "rtl" },
        { code: "ta", name: "தமிழ்", dir: "ltr" },
        { code: "hi", name: "हिन्दी", dir: "ltr" }
      ];
      const match = available.find(l => l.code === newLang) || { dir: "ltr" };
      
      localStorage.setItem("userLanguage", newLang);
      localStorage.setItem("appmage.language.change", JSON.stringify({ language: newLang, timestamp: Date.now() }));
      document.documentElement.setAttribute("lang", newLang);
      document.documentElement.setAttribute("dir", match.dir || "ltr");

      if (shell.appClient?.tx?.setLanguage) {
        await shell.appClient.tx.setLanguage(newLang);
      }

      try {
        // One key: a whole-group save of { language } dropped the clock, world clocks and formats.
        await shell.rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "language", value: newLang });
      } catch (err) {
        this.log.warn("Failed to save locale settings:", err);
      }

      window.dispatchEvent(new CustomEvent("desktop-language-changed", { detail: { language: newLang, dir: match.dir || "ltr" } }));
    }

    // Formats the person picked here; the suggestion is never saved as if they had chosen it.
    if (this.formatsState?.chosen && this.formatsState.value !== this.formatsState.stored) {
      const result = await shell.rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "formats", value: this.formatsState.value });
      if (result && result.ok === false) throw new Error(shell.t("The formats could not be saved. Try again."));
      this.formatsState.stored = this.formatsState.value;
    }

    if (kbSelect) {
      const newLayout = kbSelect.value;
      try {
        // The KeyboardLayout helper applies "keyboard-layout" settings to this person (wayfire.ini);
        // OSConfigurationRpc.setKeyboardLayout never existed, so the picker did nothing.
        await shell.rpc("OSConfigurationRpc.saveSettings", { name: "keyboard-layout", settings: { layout: newLayout } });
      } catch (err) {
        this.log.warn("Failed to update keyboard layout:", err);
      }
    }

    return { success: true };
  }
}

