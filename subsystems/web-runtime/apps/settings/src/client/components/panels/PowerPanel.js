// Settings > Power. Power mode (power-profiles-daemon), the screen and idle timers,
// automatic suspend on battery and plugged in, the lid and the power button, battery options,
// Allow suspend and keep-awake during remote sessions. Every change is saved at once as one setting
// of the `power` group (OSConfigurationRpc.setSetting, the same path as os-cfg and the Assistant);
// the session server's PowerService applies it. Rows that need hardware this computer lacks (a lid,
// a battery, a backlight) are not shown.
// Design: project/docs/architecture/design/subsystems/power/power-management.md
import { escapeHtml as esc } from "@appmage/app-sdk";
import { notSavedText } from "../OperationError.js";
const GROUP = "power";

export const SCREEN_OFF_CHOICES = [0, 1, 2, 3, 5, 10, 15, 30, 60];
export const SUSPEND_CHOICES = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120];
const MODES = [
  { id: "performance", icon: "bi-speedometer2", label: "Performance", help: "Fastest; uses more power and runs warmer." },
  { id: "balanced", icon: "bi-circle-half", label: "Balanced", help: "Fast when needed, saves power when idle." },
  { id: "power-saver", icon: "bi-leaf", label: "Power saver", help: "Slower; the battery lasts longer." },
];
const LID = [["suspend", "Suspend"], ["lock", "Lock the screen"], ["nothing", "Do nothing"]];
const BUTTON = [["ask", "Ask what to do"], ["suspend", "Suspend"], ["poweroff", "Shut down"], ["nothing", "Do nothing"]];
const DEFAULT_REASON = {
  hardware: "On by default on this computer.",
  "virtual-machine": "Off by default: this is a virtual machine, which may not wake again.",
  "no-display": "Off by default: this computer has no display, so nothing could wake it.",
};


/** Which rows show, from the power state: only what this computer has and allows. */
export function visibleRows(state = {}) {
  const machine = state.machine || {};
  const allowed = state.allowSuspend?.allowed !== false;
  return {
    battery: Boolean(machine.hasBattery),
    dim: Boolean(machine.hasBacklight),
    lid: Boolean(machine.hasLid),
    suspendTimers: allowed,
    suspendOnBattery: allowed && Boolean(machine.hasBattery),
    lidSuspend: allowed,
    buttonSuspend: allowed,
  };
}

export default class PowerPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("PowerPanel") : (window.Logger ? new window.Logger("PowerPanel") : console));
  }

  static id = "power";
  static label = "Power";
  static icon = "bi bi-battery-charging";
  static position = 32;
  static adminOnly = false;
  static immediate = true;
  static keywords = ["battery", "suspend", "sleep", "lid", "power button", "screen off", "power mode", "power saver", "performance"];

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    return key;
  }

  async load(shell) {
    // Not caught: without the state the page can't know which rows this computer has, nor what is set.
    this.state = await shell.rpc("PowerRpc.getState", {});
    this.settings = this.state.settings || {};
  }

  minutesLabel(n) {
    if (!n) return this.t("Never");
    if (n === 1) return this.t("1 minute");
    if (n % 60 === 0) return n === 60 ? this.t("1 hour") : this.t("{n} hours", { n: n / 60 });
    return this.t("{n} minutes", { n });
  }

  /** A setting that protects and does not work: said in red where its switch is. */
  notProtected(text) { return `<p class="row-desc power-note text-danger" role="alert" data-i18n="${esc(text)}">${esc(this.t(text))}</p>`; }

  toggle(key, icon, label, help, { disabled = false, on = this.settings[key] === true } = {}) {
    const t = (k, p) => this.t(k, p);
    return `<label class="settings-row power-row" data-setting-key="${esc(key)}">
      <span class="power-row-text"><i class="bi ${esc(icon)}" aria-hidden="true"></i>
        <span><span class="row-label" data-i18n="${esc(label)}">${esc(t(label))}</span>
        ${help ? `<span class="row-desc" data-i18n="${esc(help)}">${esc(t(help))}</span>` : ""}</span></span>
      <input type="checkbox" class="power-toggle" data-key="${esc(key)}" ${on ? "checked" : ""} ${disabled ? "disabled" : ""}>
    </label>`;
  }

  select(key, label, choices, current, { help = "" } = {}) {
    const t = (k, p) => this.t(k, p);
    const id = `power-${key}`;
    return `<div class="settings-row power-row" data-setting-key="${esc(key)}">
      <span class="power-row-text"><span><label for="${id}" class="row-label" data-i18n="${esc(label)}">${esc(t(label))}</label>
        ${help ? `<span class="row-desc" data-i18n="${esc(help)}">${esc(t(help))}</span>` : ""}</span></span>
      <select id="${id}" class="settings-select form-select power-select" data-key="${esc(key)}">
        ${choices.map(([value, text]) => `<option value="${esc(value)}" ${String(current) === String(value) ? "selected" : ""}>${esc(text)}</option>`).join("")}
      </select>
    </div>`;
  }

  modesHtml() {
    const t = (k, p) => this.t(k, p);
    const pm = this.state.powerMode || {};
    if (!pm.available) return `<p class="row-desc power-note" data-i18n="Power modes are not available on this computer.">${esc(t("Power modes are not available on this computer."))}</p>`;
    const offered = new Set((pm.profiles || []).map((p) => p.profile));
    const reasons = { "lap-detected": t("the computer is on a lap"), "high-operating-temperature": t("it is running hot") };
    const degraded = pm.degraded ? `<p class="row-desc power-note" role="note">${esc(t("Performance is limited right now: {reason}.", { reason: reasons[pm.degraded] || pm.degraded }))}</p>` : "";
    return `<div class="power-modes" role="radiogroup" aria-label="${esc(t("Power mode"))}">
      ${MODES.map((m) => `<label class="power-mode ${pm.active === m.id ? "active" : ""} ${offered.has(m.id) ? "" : "unavailable"}">
        <input type="radio" name="power-mode" value="${m.id}" ${pm.active === m.id ? "checked" : ""} ${offered.has(m.id) ? "" : "disabled"}>
        <i class="bi ${m.icon}" aria-hidden="true"></i>
        <span class="row-label" data-i18n="${esc(m.label)}">${esc(t(m.label))}</span>
        <span class="row-desc" data-i18n="${esc(offered.has(m.id) ? m.help : "Not offered by this computer.")}">${esc(t(offered.has(m.id) ? m.help : "Not offered by this computer."))}</span>
      </label>`).join("")}
    </div>${degraded}`;
  }

  async render(shell, container) {
    this.shell = shell;
    await this.load(shell);
    const t = (k, p) => this.t(k, p);
    const s = this.settings;
    const rows = visibleRows(this.state);
    const battery = this.state.battery || {};
    const minutes = (list) => list.map((n) => [n, this.minutesLabel(n)]);
    const suspendPolicy = this.state.allowSuspend || {};
    const suspendDefault = t(DEFAULT_REASON[suspendPolicy.defaultReason] || DEFAULT_REASON.hardware);
    const batteryLine = battery.available
      ? t(battery.charging ? "{percent}% — charging" : battery.onBattery ? "{percent}% — on battery" : "{percent}% — plugged in", { percent: Math.round(Number(battery.percentage) || 0) })
      : "";
    const screenOff = Number(s.screenOffMinutes) || 0;
    const lock = this.state.lock || {};
    // What the lid does now: logind's own action while it did not hand the lid over.
    const lidNow = { battery: this.state.lid?.now?.battery ?? s.lidOnBattery, ac: this.state.lid?.now?.ac ?? s.lidOnAc };
    container.innerHTML = `
      <div class="settings-group glass power-panel">
        <h3 class="group-title" data-i18n="Power mode">${esc(t("Power mode"))}</h3>
        ${this.modesHtml()}

        ${rows.battery ? `<h3 class="group-title" data-i18n="Battery">${esc(t("Battery"))}</h3>
        <p class="row-desc power-note" id="power-battery-line">${esc(batteryLine)}</p>
        ${this.toggle("showBatteryPercent", "bi-percent", "Show the battery percentage in the panel", "")}
        ${this.toggle("lowBatteryWarning", "bi-battery", "Warn when the battery is low", "At 10% and again at 5%.")}
        ${this.toggle("autoPowerSaver", "bi-leaf", "Switch to Power saver when the battery is low", "At 20%; the mode you had comes back when you plug in.")}` : ""}

        <h3 class="group-title" data-i18n="Screen">${esc(t("Screen"))}</h3>
        ${this.select("screenOffMinutes", "Turn the screen off after", minutes(SCREEN_OFF_CHOICES), screenOff, { help: "When nothing is used for this long. A full-screen video keeps it on." })}
        ${rows.dim ? this.toggle("dimWhenIdle", "bi-brightness-low", "Dim the screen before it turns off", "", { disabled: !screenOff }) : ""}
        ${this.toggle("lockAfterScreenOff", "bi-lock", "Lock when the screen turns off", "Also locks before the computer suspends.", { on: lock.inForce ?? s.lockAfterScreenOff === true })}
        ${lock.inForce === false ? this.notProtected("Not protected: the screen does not lock by itself right now. Lock it yourself before you leave.")
          : lock.chosen && this.state.presentation ? this.notProtected("Presentation mode is on: until it ends, the screen stays on and does not lock by itself.")
          : lock.chosen && lock.inForce === null ? this.notProtected("It could not be checked whether the screen locks by itself.") : ""}

        ${rows.suspendTimers ? `<h3 class="group-title" data-i18n="Automatic suspend">${esc(t("Automatic suspend"))}</h3>
        ${rows.suspendOnBattery ? this.select("suspendOnBatteryMinutes", "On battery, suspend after", minutes(SUSPEND_CHOICES), Number(s.suspendOnBatteryMinutes) || 0) : ""}
        ${this.select("suspendOnAcMinutes", rows.battery ? "Plugged in, suspend after" : "Suspend after", minutes(SUSPEND_CHOICES), Number(s.suspendOnAcMinutes) || 0)}` : ""}

        ${rows.lid ? `<h3 class="group-title" data-i18n="When the lid is closed">${esc(t("When the lid is closed"))}</h3>
        ${rows.battery ? this.select("lidOnBattery", "On battery", LID.filter(([v]) => rows.lidSuspend || v !== "suspend").map(([v, l]) => [v, t(l)]), lidNow.battery === "suspend" && !rows.lidSuspend ? "lock" : lidNow.battery) : ""}
        ${this.select("lidOnAc", rows.battery ? "Plugged in" : "When the lid is closed", LID.filter(([v]) => rows.lidSuspend || v !== "suspend").map(([v, l]) => [v, t(l)]), lidNow.ac === "suspend" && !rows.lidSuspend ? "lock" : lidNow.ac)}` : ""}

        ${rows.lid && this.state.lid?.locks === false ? this.notProtected("Not protected: closing the lid does not lock this computer.") : ""}

        <h3 class="group-title" data-i18n="Power button">${esc(t("Power button"))}</h3>
        ${this.select("powerButton", "When the power button is pressed", BUTTON.filter(([v]) => rows.buttonSuspend || v !== "suspend").map(([v, l]) => [v, t(l)]), s.powerButton === "suspend" && !rows.buttonSuspend ? "ask" : s.powerButton)}

        <h3 class="group-title" data-i18n="Suspend and remote sessions">${esc(t("Suspend and remote sessions"))}</h3>
        <label class="settings-row power-row" data-setting-key="allowSuspend">
          <span class="power-row-text"><i class="bi bi-moon" aria-hidden="true"></i>
            <span><span class="row-label" data-i18n="Allow suspend">${esc(t("Allow suspend"))}</span>
            <span class="row-desc">${esc(suspendDefault)}${suspendPolicy.chosen ? ` <button type="button" class="btn btn-link btn-sm p-0 power-reset-suspend" data-i18n="Use the default">${esc(t("Use the default"))}</button>` : ""}</span></span></span>
          <input type="checkbox" class="power-toggle" data-key="allowSuspend" ${suspendPolicy.allowed !== false ? "checked" : ""}>
        </label>
        ${this.toggle("keepAwakeRemote", "bi-display", "Keep this computer awake while a remote session is connected", "A computer that is asleep can't be reached remotely: it stays asleep until someone wakes it at the machine.")}
        <p id="power-status" class="row-desc" role="status" aria-live="polite"></p>
      </div>
      <style>
        .power-panel .power-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 16px; flex-wrap:wrap; }
        .power-panel .power-row-text { display:flex; align-items:center; gap:12px; min-inline-size:0; flex:1 1 220px; }
        .power-panel .power-row-text > i { color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg); }
        .power-panel .row-label { display:block; font-weight:700; }
        .power-panel .row-desc { display:block; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color)); }
        .power-panel .power-note { padding-inline:16px; }
        .power-panel .power-select { max-inline-size:220px; flex:0 1 220px; }
        .power-panel .power-toggle { inline-size:20px; block-size:20px; flex:none; cursor:pointer; }
        .power-panel .group-title { margin-block-start:16px; }
        .power-panel .power-modes { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:8px; padding:4px 16px 8px; }
        .power-panel .power-mode { display:flex; flex-direction:column; gap:4px; padding:12px; border-radius:var(--os-radius-sm, 8px); border:1px solid var(--os-border-color, var(--bs-border-color)); cursor:pointer; transition:background-color var(--os-motion-duration-fast, .15s) ease, border-color var(--os-motion-duration-fast, .15s) ease, transform var(--os-motion-duration-fast, .1s) ease; }
        .power-panel .power-mode:hover { background:var(--os-surface-2, rgba(255,255,255,0.05)); }
        .power-panel .power-mode:active { transform:scale(0.98); }
        .power-panel .power-mode.active { border-color:var(--os-accent, var(--bs-primary)); background:color-mix(in srgb, var(--os-accent, #3b82f6) 12%, transparent); }
        .power-panel .power-mode.unavailable { opacity:.55; cursor:not-allowed; }
        .power-panel .power-mode input { position:absolute; opacity:0; pointer-events:none; }
        :root:not([data-input-modality="pointer"]) .power-panel .power-mode:has(input:focus-visible) { outline:2px solid var(--os-accent, var(--bs-primary)); outline-offset:2px; }
        @media (max-width: 480px) { .power-panel .power-select { max-inline-size:100%; flex-basis:100%; } }
        @media (prefers-reduced-motion: reduce) { .power-panel .power-mode { transition:none; } }
      </style>`;
  }

  status(text) {
    const el = this.container?.querySelector("#power-status");
    if (el) el.textContent = text || "";
  }

  /** One setting, checked and read back by the server (as os-cfg and the Assistant change it). */
  async saveSetting(key, value) {
    const result = await this.shell.rpc("OSConfigurationRpc.setSetting", { group: GROUP, key, value });
    if (result?.ok === false) throw new Error(result.error || "Refused");
    this.settings = { ...this.settings, [key]: value };
    return result;
  }

  async bindEvents(shell, container) {
    this.shell = shell;
    this.container = container;
    const t = (k, p) => this.t(k, p);
    container.querySelectorAll(".power-toggle").forEach((box) => box.addEventListener("change", async () => {
      const key = box.dataset.key;
      try { await this.saveSetting(key, Boolean(box.checked)); await this.showNow(key, true); this.status(t("Saved")); }
      catch (error) { this.log.warn("Power setting not saved", { key, error: error?.message }); box.checked = !box.checked; await this.showNow(key, false); this.status(notSavedText(error, t)); }
    }));
    container.querySelectorAll(".power-select").forEach((select) => select.addEventListener("change", async () => {
      const key = select.dataset.key;
      const value = /Minutes$/u.test(key) ? Number(select.value) : select.value;
      const before = this.settings[key];
      try {
        await this.saveSetting(key, value);
        await this.showNow(key, true);
        // The screen is dimmed only before it turns off.
        const dim = key === "screenOffMinutes" ? container.querySelector('.power-toggle[data-key="dimWhenIdle"]') : null;
        if (dim) dim.disabled = !value;
        this.status(t("Saved"));
      } catch (error) {
        this.log.warn("Power setting not saved", { key, error: error?.message });
        select.value = String(before ?? 0);
        await this.showNow(key, false);
        this.status(notSavedText(error, t));
      }
    }));
    container.querySelectorAll("input[name='power-mode']").forEach((radio) => radio.addEventListener("change", () => (radio.checked ? this.changeMode(radio.value, container) : null)));
    container.querySelector(".power-reset-suspend")?.addEventListener("click", async (event) => {
      event.preventDefault();
      try {
        const current = await shell.rpc("OSConfigurationRpc.getSettings", { name: GROUP });
        const { allowSuspend: _chosen, ...rest } = current || {};
        await shell.rpc("OSConfigurationRpc.saveSettings", { name: GROUP, settings: rest });
        await this.render(shell, container);
        await this.bindEvents(shell, container);
        this.status(t("Saved"));
      } catch (error) { this.log.warn("Allow suspend not reset", { error: error?.message }); this.status(t("Could not save that change.")); }
    });
  }

  /** The mode that is chosen on the page is always the one the computer has. */
  async changeMode(mode, container) {
    const answer = await this.shell.rpc("PowerRpc.setPowerMode", { mode }).catch((error) => ({ ok: false, error: error?.message }));
    const active = answer?.ok ? mode : answer?.observed?.powerMode || this.state.powerMode?.active;
    this.state.powerMode = { ...this.state.powerMode, active };
    container.querySelectorAll(".power-mode").forEach((card) => {
      const input = card.querySelector("input");
      input.checked = input.value === active;
      card.classList.toggle("active", input.checked);
    });
    if (!answer?.ok) this.log.warn("Power mode not changed", { code: answer?.code, error: answer?.error });
    this.status(answer?.ok ? this.t("Saved") : answer?.code === "NOT_AT_THIS_COMPUTER"
      ? this.t("Only someone using this computer's own screen can change the power mode.") : this.t("Could not change the power mode."));
  }

  /** After a change of the lock or the lid, or one that failed: the switches and "Not protected" as they are now. */
  async showNow(key, saved) {
    if (!this.container || (saved && !/^(lock|lid|screenOff)/u.test(key))) return;
    await this.render(this.shell, this.container);
    await this.bindEvents(this.shell, this.container);
  }

  /** Each change is saved as it is made (immediate); nothing waits for Apply. */
  async save() {
    return true;
  }

  destroy() {
    this.container = null;
  }
}
