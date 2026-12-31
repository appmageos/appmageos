import { escapeHtml } from "@appmage/app-sdk";
import { readTime, timeField } from "@appmage/app-sdk/time-field";

const WARMEST = 2500, COOLEST = 5500; // Kelvin; the slider runs the other way, so right is warmer
const FAILED = {
  NIGHT_LIGHT_TIMES: "The warm time has to run past midnight: start in the evening and end in the morning.",
  NIGHT_LIGHT_NO_PLACE: "To follow the sunset, choose your place in the Clock & Weather widget on the desktop.",
};

/** Night light on the Display page: on or off, how warm, and when. Each change is saved by itself, without the Keep question of a monitor change. */
export class NightLightSection {
  constructor({ shell, panel }) {
    this.shell = shell;
    this.panel = panel;
    this.state = null;
  }

  get log() { return this.panel.log; }

  t(key, values) { return this.shell.t(key, values); }

  async load() {
    try {
      const state = await this.shell.rpc("SystemRpc.getNightLight");
      this.state = state?.ok ? state : null;
    } catch (error) {
      this.log.warn("Night light was not read", { error: error?.message });
      this.state = null;
    }
  }

  attach(host) {
    if (!host) return;
    this.host = host;
    host.addEventListener("change", (event) => {
      event.stopPropagation(); // the page would save the monitors and ask to keep them
      this.edited(event.target);
    });
    this.follow();
    this.draw();
  }

  /** Turned on or off elsewhere (the quick settings, the Assistant). */
  follow() {
    const socket = this.shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (!socket?.on || this.socket) return;
    this.socket = socket;
    this.onControls = (data) => {
      if (data?.type !== "nightLight" || !this.state) return;
      this.state.on = Boolean(data.value);
      const control = this.host?.querySelector?.("#night-light-on");
      if (control) control.checked = this.state.on;
    };
    socket.on("system-controls-changed", this.onControls);
  }

  destroy() {
    this.socket?.off?.("system-controls-changed", this.onControls);
    this.socket = null;
  }

  async edited(control) {
    if (control.id === "night-light-on") return this.save("SystemRpc.setSystemControl", { type: "nightLight", value: control.checked });
    if (control.id === "night-light-warmth") return this.save("SystemRpc.setNightLight", { warmth: WARMEST + COOLEST - Number(control.value) });
    if (control.id === "night-light-schedule") return this.save("SystemRpc.setNightLight", { schedule: control.value });
    if (control.id === "night-light-from" || control.id === "night-light-until") {
      const field = this.times?.[control.id], time = field ? field.value : readTime(control.value);
      if (time) return this.save("SystemRpc.setNightLight", { schedule: "times", [control.id === "night-light-from" ? "from" : "until"]: time });
      if (control.value) this.shell.showStatus?.(this.t("Enter a time, for example {example}.", { example: field?.example() || "9:30" }), "error"); // an empty field is no time yet
    }
    return null;
  }

  async save(method, params) {
    let answer = null;
    try {
      answer = await this.shell.rpc(method, params);
    } catch (error) {
      this.log.warn("Night light was not changed", { error: error?.message });
    }
    const saved = answer === true || answer?.ok === true;
    if (saved) this.shell.showStatus?.(this.t("Saved"), "success");
    else this.shell.showStatus?.(this.t(FAILED[answer?.code] || "Night light could not be changed. Try again."), "error");
    await this.load(); // what is really set, also after a refusal
    this.draw();
    return saved;
  }

  draw() {
    if (!this.host) return;
    const title = `<h3 class="group-title">${escapeHtml(this.t("Night Light"))}</h3>`;
    if (!this.state) { this.host.innerHTML = `${title}<p class="row-desc" role="status">${escapeHtml(this.t("Night light could not be read. Open this page again."))}</p>`; return; }
    const { on, warmth, schedule, from, until, place } = this.state;
    const small = "font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));";
    const option = (value, words) => `<option value="${value}" ${schedule === value ? "selected" : ""}>${escapeHtml(words)}</option>`;
    const time = (id, words, value) => `<div class="settings-row"><label for="${id}">${escapeHtml(this.t(words))}</label><input type="text" class="form-control" id="${id}" value="${escapeHtml(value)}" style="max-width: 140px;"></div>`;
    this.host.innerHTML = `${title}
      <div class="settings-row">
        <span>${escapeHtml(this.t("Warmer colours in the evening are easier on the eyes."))}</span>
        <label class="settings-switch"><input class="settings-checkbox" type="checkbox" id="night-light-on" aria-label="${escapeHtml(this.t("Night Light"))}" ${on ? "checked" : ""}><span></span></label>
      </div>
      <div class="settings-row">
        <label for="night-light-warmth">${escapeHtml(this.t("Warmth"))}</label>
        <input type="range" class="win-range" id="night-light-warmth" min="${WARMEST}" max="${COOLEST}" step="100" value="${WARMEST + COOLEST - warmth}" style="width: min(260px, 50%); accent-color: var(--os-accent, var(--bs-primary));">
      </div>
      <div class="settings-row">
        <label for="night-light-schedule">${escapeHtml(this.t("When the screen is warm"))}</label>
        <select class="settings-select form-select" id="night-light-schedule" style="max-width: 300px;">
          ${option("always", this.t("As long as night light is on"))}${option("times", this.t("At fixed times"))}${place ? option("sun", this.t("From sunset to sunrise in {place}", { place: place.location || this.t("your place") })) : ""}
        </select>
      </div>
      ${schedule === "times" ? time("night-light-from", "Warm from", from) + time("night-light-until", "Warm until", until) : ""}
      ${place ? "" : `<span style="${small}">${escapeHtml(this.t(FAILED.NIGHT_LIGHT_NO_PLACE))}</span>`}`;
    this.times = Object.fromEntries(["night-light-from", "night-light-until"].map((id) => [id, this.host.querySelector(`#${id}`)]).filter(([, input]) => input)
      .map(([id, input]) => [id, timeField(input, { rpc: (...call) => this.shell.rpc(...call) })]));
  }
}
