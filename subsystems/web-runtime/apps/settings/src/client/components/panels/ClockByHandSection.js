import { escapeHtml } from "@appmage/app-sdk";
import { timeField } from "@appmage/app-sdk/time-field";
import { askApproved } from "./askApproved.js";

const FAILED = {
  CLOCK_AUTOMATIC: "Turn off automatic network time first.",
  CLOCK_INVALID: "This date and time does not exist, or is not from 2020 to 2099.",
  ADMIN_REQUIRED: "Setting the clock needs an administrator of this computer.",
};

/** The date and time fields in Date & Time, shown only while automatic network time is off. They have their own button. */
export class ClockByHandSection {
  constructor({ shell, panel }) {
    this.shell = shell;
    this.panel = panel;
  }

  t(key, values) { return this.shell.t(key, values); }

  /** Now, in the computer's time zone: ["2026-12-23", "14:05"]. */
  static now(timeZone, at = new Date()) {
    return new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" }).format(at).split(" ");
  }

  attach(host) {
    if (!host) return;
    this.host = host;
    host.addEventListener("click", (event) => { if (event.target.closest?.("#clock-set")) void this.set(); });
    this.draw();
  }

  draw() {
    if (!this.host) return;
    this.host.hidden = this.shell.settings.ntp !== false;
    if (this.host.hidden) { this.host.innerHTML = ""; return; }
    const [date, time] = ClockByHandSection.now(this.shell.settings.timezone || "UTC");
    this.host.innerHTML = `
      <div class="settings-row" style="flex-wrap: wrap;">
        <div class="row-info" style="display: flex; flex-direction: column;">
          <span class="row-label">${escapeHtml(this.t("Set the date and time"))}</span>
          <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${escapeHtml(this.t("For everyone on this computer. An administrator has to approve it."))}</span>
        </div>
        <div style="display: flex; flex-wrap: wrap; gap: 8px;">
          <input type="date" class="form-control" id="clock-date" min="2020-01-01" max="2099-12-31" value="${escapeHtml(date)}" aria-label="${escapeHtml(this.t("Date"))}" style="inline-size: auto;">
          <input type="text" class="form-control" id="clock-time" value="${escapeHtml(time)}" aria-label="${escapeHtml(this.t("Time"))}" style="inline-size: 7em;">
          <button type="button" class="btn btn-primary" id="clock-set">${escapeHtml(this.t("Set"))}</button>
        </div>
      </div>`;
    this.time = timeField(this.host.querySelector("#clock-time"), { rpc: (...call) => this.shell.rpc(...call) });
  }

  async set() {
    const date = this.host.querySelector("#clock-date")?.value, time = this.time?.value;
    if (this.busy) return false;
    if (!date || !time) { this.shell.showStatus?.(this.t(FAILED.CLOCK_INVALID), "error"); return false; }
    this.busy = true;
    try {
      const answer = await askApproved(this.shell, "SystemRpc.setClock", { date, time }, this.panel.log);
      if (answer === null) { this.shell.showStatus?.(this.t(FAILED.ADMIN_REQUIRED), "error"); return false; }
      if (!answer.ok) {
        // The approval has ended, also after a failed change or when no answer came: the next try asks again.
        if (!answer.code || answer.code === "CLOCK_FAILED") this.shell.elevationToken = null;
        this.shell.showStatus?.(this.t(FAILED[answer.code] || "The clock could not be set. Try again."), "error");
        return false;
      }
      this.shell.elevationToken = null; // every approval ends when the clock is set
      this.shell.notifyStateChange?.();
      this.shell.showStatus?.(this.t("The clock is set."), "success");
      this.draw();
      return true;
    } finally { this.busy = false; }
  }
}
