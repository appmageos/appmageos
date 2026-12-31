import { PersonError } from "../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";
// The time zone and world clocks use the one shared picker (also the installer's): search by city
// or country, local time and UTC offset, the full zone list from the system tz database.
import { renderTimezonePicker, attachTimezonePicker, timezonePlace } from "@appmage/app-sdk/timezone-picker";
import { ClockByHandSection } from "./ClockByHandSection.js";
import { AutomaticTimeSwitch } from "./AutomaticTimeSwitch.js";

export default class DateTimePanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DateTimePanel") : (window.Logger ? new window.Logger("DateTimePanel") : console));
  }

  static id = "locale";
  static label = "Date & Time";
  static icon = "bi bi-clock-fill";
  static position = 80;
  static adminOnly = false;
  static immediate = false;

  constructor() {
    this.timezonePicker = null;
    this.worldClockPicker = null;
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
      shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "locale" }) || {};
    } catch (err) {
      this.log.warn("Failed to query locale settings:", err);
      shell.settings = {};
    }

    const timezone = shell.settings.timezone || "UTC";
    const use24h = shell.settings.use24h !== false;
    const ntpEnabled = shell.settings.ntp !== false;
    if (!shell.settings.worldClocks) {
      shell.settings.worldClocks = ["UTC", "Europe/London", "America/New_York", "Asia/Tokyo"];
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Time & Regional Format">${shell.t("Time & Regional Format")}</h3>
        
        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="System Timezone">${shell.t("System Timezone")}</span>
            <span class="row-desc" data-i18n="Configure regional clock timezone" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Configure regional clock timezone")}</span>
          </div>
          <div id="timezone-picker-host" class="dt-timezone-host" data-settings-view style="inline-size: min(100%, 360px);">
            ${renderTimezonePicker(timezone, { idPrefix: "timezone", name: "timezone", popup: true, t: (key, params) => shell.t(key, params) })}
          </div>
        </div>

        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="24-Hour Time Format">${shell.t("24-Hour Time Format")}</span>
            <span class="row-desc" data-i18n="Display time using 24-hour military clock" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Display time using 24-hour military clock")}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="clock-24h-checkbox" ${use24h ? "checked" : ""}>
            <span></span>
          </label>
        </div>

        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="Automatic Network Time (NTP)">${shell.t("Automatic Network Time (NTP)")}</span>
            <span class="row-desc" data-i18n="Synchronize time automatically via network time servers" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Synchronize time automatically via network time servers")}</span>
          </div>
          <label class="settings-switch" data-settings-manual-save>
            <input type="checkbox" id="clock-ntp-checkbox" ${ntpEnabled ? "checked" : ""}>
            <span></span>
          </label>
        </div>

        <div id="clock-by-hand" data-settings-manual-save hidden></div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="World Clocks">${shell.t("World Clocks")}</h3>
        
        <div class="tag-chips-container" id="world-clocks-tags" style="display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;"></div>

        <div class="settings-row">
          <div class="row-info" style="display: flex; flex-direction: column;">
            <span class="row-label" data-i18n="Add World Clock">${shell.t("Add World Clock")}</span>
            <span class="row-desc" data-i18n="Search and select clocks to display in panel" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Search and select clocks to display in panel")}</span>
          </div>
          <div id="world-clock-picker-host" class="dt-world-clock-host" data-settings-view style="inline-size: min(100%, 360px);">
            ${renderTimezonePicker("UTC", { idPrefix: "world-clock", mode: "add", popup: true, t: (key, params) => shell.t(key, params) })}
          </div>
        </div>
      </div>
    `;

    this.clockByHand = new ClockByHandSection({ shell, panel: this });
    this.clockByHand.attach(container.querySelector("#clock-by-hand"));
  }

  async bindEvents(shell, container) {
    const rpc = (method, params) => shell.rpc(method, params);
    const t = (key, params) => shell.t(key, params);
    const tzHost = container.querySelector("#timezone-picker-host");
    [this.timezonePicker] = tzHost ? attachTimezonePicker(tzHost, { rpc, t, onChange: (zone) => {
      shell.settings.timezone = zone;
      shell.changed?.(); // Saved at once
    } }) : [];
    // Where the computer roughly is (SystemRpc.guessLocation: Ubuntu's location lookup, asked by
    // the session only while online): listed first as "Suggested", never chosen for the person.
    if (this.timezonePicker) {
      shell.rpc("SystemRpc.guessLocation", {}).then((geo) => {
        if (typeof geo?.timezone === "string" && geo.timezone && this.timezonePicker?.root?.isConnected) this.timezonePicker.setSuggestion(geo.timezone);
      }).catch((error) => this.log.debug?.("datetime.geo", { code: error?.code }));
    }

    const clock24h = container.querySelector("#clock-24h-checkbox");
    if (clock24h) {
      clock24h.addEventListener("change", (e) => {
        shell.settings.use24h = e.target.checked;
      });
    }

    new AutomaticTimeSwitch({ shell, panel: this }).attach(container.querySelector("#clock-ntp-checkbox"));

    const renderWorldClockTags = () => {
      const tagsContainer = container.querySelector("#world-clocks-tags");
      if (!tagsContainer) return;
      if (!shell.settings.worldClocks || !shell.settings.worldClocks.length) {
        tagsContainer.innerHTML = `<span data-i18n="No world clocks added." style="font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); font-style: italic;">${shell.t("No world clocks added.")}</span>`;
        return;
      }
      tagsContainer.innerHTML = shell.settings.worldClocks.map(tz => {
        const label = timezonePlace(tz);
        return `
          <div class="tag-chip" style="display: inline-flex; align-items: center; gap: 6px; background: var(--os-surface-3, var(--bs-tertiary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); color: var(--os-text-primary, var(--bs-body-color)); padding: 4px 10px; border-radius: var(--os-radius-md); font-size: var(--os-text-xs); font-weight: 500;">
            <span title="${shell.escapeHtml(tz)}">${shell.escapeHtml(label)}</span>
            <button type="button" class="delete-tag" data-tz="${shell.escapeHtml(tz)}" aria-label="${shell.escapeHtml(shell.t("Remove {name}", { name: label }))}" style="cursor: pointer; font-weight: bold; opacity: 0.7; border: 0; background: none; color: inherit; padding: 0 2px;">&times;</button>
          </div>
        `;
      }).join("");

      tagsContainer.querySelectorAll(".delete-tag").forEach(btn => {
        btn.onclick = () => {
          const tz = btn.dataset.tz;
          shell.settings.worldClocks = shell.settings.worldClocks.filter(t => t !== tz);
          renderWorldClockTags();
          shell.changed?.(); // Saved at once
        };
      });
    };

    renderWorldClockTags();

    const wcHost = container.querySelector("#world-clock-picker-host");
    [this.worldClockPicker] = wcHost ? attachTimezonePicker(wcHost, { rpc, t, onChange: (zone) => {
      if (shell.settings.worldClocks.includes(zone)) return;
      shell.settings.worldClocks.push(zone);
      renderWorldClockTags();
      shell.changed?.(); // Saved at once
    } }) : [];
  }

  async save(shell) {
    const container = typeof document !== "undefined" ? document.querySelector(".os-settings-shell .settings-content") : null;
    if (container) {
      shell.settings.timezone = container.querySelector('#timezone-picker-host input[name="timezone"]')?.value || shell.settings.timezone || "UTC";
      shell.settings.use24h = Boolean(container.querySelector("#clock-24h-checkbox")?.checked);
    }

    // No administrator prompt: the same locale save as the installer's region
    // page. timedated decides: whoever is at the computer may set the time zone
    // (21-appmage-local-timezone.rules); anything it refuses is read back and named below.
    // Network time is not saved here: it is the computer's, and has its own switch (AutomaticTimeSwitch).
    const { ntp: _computers, ntpSynchronized: _state, ...settings } = shell.settings;
    const wanted = { timezone: settings.timezone };
    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "locale",
      settings
    });
    // docs/panels/date-and-time.md "What Apply does": the server only logs a refused timedated call,
    // so read the system's own values back and never report a change the system did not make.
    const applied = await shell.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).catch(() => null);
    if (!applied) throw new PersonError(shell.t("The time settings could not be checked after saving. Open this page again."));
    if (typeof applied.timezone === "string" && applied.timezone !== wanted.timezone) {
      shell.settings.timezone = applied.timezone;
      throw new PersonError(shell.t("The system did not apply the {what}. Your account may not be allowed to change system time, or network time is not available here.", { what: shell.t("time zone") }));
    }

    try {
      await shell.rpc("SystemRpc.reloadTarget", { target: "all" });
    } catch (err) {
      this.log.warn("Failed to trigger system reload:", err);
    }

    return { success: true };
  }
}
