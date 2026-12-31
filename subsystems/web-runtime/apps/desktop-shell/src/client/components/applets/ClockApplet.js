import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { countdownText, nextCountdown } from "./clockCountdown.js";

export class ClockApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.panelContext = config.panelContext || this.panel?.panelContext;
    this.clockInterval = null;
    // A running timer (a one-time wake-up the Assistant set) counts down beside the time.
    this.countdowns = [];
    this.finished = null;
    this._skew = 0;
    this._countdownTimer = null;
    this._onCountdowns = (state) => this.applyCountdowns(state);
    this._onConnect = () => this.refreshCountdowns();
  }

  async render() {
    // os-panel-clock: a style's own panel text colour (ux.panel.color) reaches the clock.
    this.element = this.el("button", "os-panel-button os-panel-clock");
    this.element.setAttribute("data-action", "calendar");
    this.timeEl = this.el("span", "os-panel-clock-time");
    this.countdownEl = this.el("span", "os-panel-countdown hidden");
    this.countdownEl.setAttribute("role", "timer");
    this.element.append(this.countdownEl, this.timeEl);

    this.updateClock();
    this.scheduleMinuteTick();
    this.element.addEventListener("click", () => this.panel.openShellOverlay("calendar"));
    this.socket?.on?.("agent:countdowns", this._onCountdowns);
    this.socket?.on?.("connect", this._onConnect);
    // Not awaited: the panel's render must not wait on the Assistant service.
    this.refreshCountdowns();
    return this.element;
  }

  async refreshCountdowns() {
    const state = await this.rpc("AiAgentRpc.listCountdowns", {}).catch(() => null);
    if (state) this.applyCountdowns(state);
  }

  /** { now, countdowns: [{ id, label, dueAt }], finished?: { id, label } } from the server. */
  applyCountdowns(state = {}) {
    if (Number.isFinite(state.now)) this._skew = state.now - Date.now();
    this.countdowns = Array.isArray(state.countdowns) ? state.countdowns : [];
    // Gone off: "Time's up" stays a minute (the alert itself is the notification).
    if (state.finished) this.finished = { ...state.finished, until: Date.now() + 60_000 };
    this.paintCountdown();
    const running = this.countdowns.length || this.finished;
    if (running && !this._countdownTimer) this._countdownTimer = setInterval(() => this.paintCountdown(), 1000);
    if (!running) this._stopCountdown();
  }

  paintCountdown() {
    if (!this.countdownEl) return;
    const now = Date.now() + this._skew;
    if (this.finished && Date.now() > this.finished.until) this.finished = null;
    const next = nextCountdown(this.countdowns, now);
    const shown = next ? { text: countdownText(next.dueAt - now), label: next.label, done: false } : this.finished ? { text: this.t("Time's up"), label: this.finished.label, done: true } : null;
    this.countdownEl.classList.toggle("hidden", !shown);
    this.countdownEl.classList.toggle("done", Boolean(shown?.done));
    if (!shown) { if (!this.countdowns.length) this._stopCountdown(); return; }
    this.countdownEl.innerHTML = `<i class="bi bi-${shown.done ? "alarm-fill" : "hourglass-split"}" aria-hidden="true"></i><span class="os-panel-countdown-text"></span>`;
    // label-ok: the time left, or our own sentence
    this.countdownEl.querySelector(".os-panel-countdown-text").textContent = shown.text;
    this.countdownEl.title = shown.label ? `${shown.label} · ${shown.text}` : shown.text;
    this.countdownEl.setAttribute("aria-label", this.countdownEl.title);
    this.countdownEl.dataset.dueAt = next ? String(next.dueAt) : "";
  }

  _stopCountdown() {
    if (this._countdownTimer) clearInterval(this._countdownTimer);
    this._countdownTimer = null;
  }

  scheduleMinuteTick() {
    if (this._clockTimeout) clearTimeout(this._clockTimeout);
    if (this.clockInterval) clearInterval(this.clockInterval);
    this._clockTimeout = null;
    this.clockInterval = null;

    const showSeconds = Boolean(this.panel?.systemShowSeconds);
    if (showSeconds) {
      this.clockInterval = setInterval(() => this.updateClock(), 1000);
      return;
    }

    const now = new Date();
    const delay = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
    this._clockTimeout = setTimeout(() => {
      this._clockTimeout = null;
      this.updateClock();
      this.clockInterval = setInterval(() => this.updateClock(), 60_000);
    }, delay);
  }

  update(type, data) {
    if (type === "clock") {
      this.updateClock();
      this.scheduleMinuteTick();
    }
  }


  updateClock() {
    if (!this.element) return;
    const now = new Date();
    const isVertical = this.panelContext?.orientation === "vertical";

    const timeOptions = { hour: "2-digit", minute: "2-digit", hour12: !this.panel.systemUse24h };
    if (this.panel.systemTimezone) {
      timeOptions.timeZone = this.panel.systemTimezone;
    }

    if (isVertical) {
      this.element.style.display = "flex";
      this.element.style.flexDirection = "column";
      this.element.style.alignItems = "center";
      this.element.style.justifyContent = "center";
      this.element.style.lineHeight = "1";
      this.element.style.height = "auto";
      this.element.style.padding = "4px 0";

      const timeStr = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: !this.panel.systemUse24h, timeZone: this.panel.systemTimezone || undefined });
      const [hr, min] = timeStr.split(":");
      this.timeEl.innerHTML = `<div style="font-size: var(--os-text-2xs); font-weight: 700;">${hr}</div><div style="font-size: var(--os-text-2xs); font-weight: 700; opacity: 0.85;">${min}</div>`;
    } else {
      this.element.style.display = "";
      this.element.style.flexDirection = "";
      this.element.style.alignItems = "";
      this.element.style.justifyContent = "";
      this.element.style.lineHeight = "";
      this.element.style.height = "";
      this.element.style.padding = "";

      const dateOptions = { month: "short", day: "numeric" };
      if (this.panel.systemTimezone) {
        dateOptions.timeZone = this.panel.systemTimezone;
      }
      // Regional formats (locale.formats, e.g. en-IN "16 Dec"); the language's own when unset.
      const formats = this.panel.systemFormats || [];
      this.timeEl.dir = "auto"; // "24 Dec 20:53" keeps its order on a desktop that reads from the right
      this.timeEl.textContent = now.toLocaleDateString(formats, dateOptions) + " " + now.toLocaleTimeString(formats, timeOptions);
    }
  }

  destroy() {
    this._stopCountdown();
    this.socket?.off?.("agent:countdowns", this._onCountdowns);
    this.socket?.off?.("connect", this._onConnect);
    if (this._clockTimeout) {
      clearTimeout(this._clockTimeout);
      this._clockTimeout = null;
    }
    if (this.clockInterval) {
      clearInterval(this.clockInterval);
      this.clockInterval = null;
    }
    super.destroy();
  }

}
