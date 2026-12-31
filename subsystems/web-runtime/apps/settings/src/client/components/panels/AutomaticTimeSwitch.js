import { askApproved } from "./askApproved.js";

const FAILED = {
  ADMIN_REQUIRED: "Only an administrator can change automatic network time.",
  AUTOMATIC_TIME_FAILED: "Automatic network time could not be changed. Try again.",
};

/** Automatic network time in Date & Time. It is the clock of everyone here, so an administrator approves each change;
 *  the switch shows what the computer does, never only what was asked. */
export class AutomaticTimeSwitch {
  constructor({ shell, panel }) {
    this.shell = shell;
    this.panel = panel;
  }

  attach(box) {
    if (!box) return;
    this.box = box;
    box.addEventListener("change", () => { void this.change(box.checked); });
  }

  show(on) {
    this.shell.settings.ntp = on;
    this.box.checked = on;
    this.panel.clockByHand?.draw();
  }

  say(text, kind) { this.shell.showStatus?.(this.shell.t(text), kind); }

  async change(enabled) {
    const before = this.shell.settings.ntp !== false;
    this.box.disabled = true;
    try {
      const answer = await askApproved(this.shell, "SystemRpc.setAutomaticTime", { enabled }, this.panel.log);
      if (answer === null) { this.show(before); this.say(FAILED.ADMIN_REQUIRED, "error"); return false; }
      this.show(typeof answer.automatic === "boolean" ? answer.automatic : before);
      if (answer.ok) { this.say("Saved", "success"); return true; }
      this.say(FAILED[answer.code] || FAILED.AUTOMATIC_TIME_FAILED, "error");
      return false;
    } finally { this.box.disabled = false; }
  }
}
