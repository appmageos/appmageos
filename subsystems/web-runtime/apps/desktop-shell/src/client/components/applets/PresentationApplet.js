import { DesktopComponentBase } from "@appmage/app-sdk/component";

/**
 * The sign that presentation mode is on, for as long as it is. One press ends it. Part of the system like the
 * recording indicator: the lock, sleep and notifications wait meanwhile, and nobody should forget that.
 */
export class PresentationApplet extends DesktopComponentBase {
  static styles = `
.os-panel-presentation.hidden { display: none !important; }
.os-panel-presentation { color: var(--os-accent, var(--bs-primary)) !important; }`;

  constructor(config = {}) {
    super(config);
    this.on = false;
    this.minutes = null;
    this._onChanged = () => this.refresh();
  }

  async render() {
    this.applyStyles("PresentationApplet-style", this.constructor.styles);
    this.element = this.el("button", "os-panel-button os-panel-presentation hidden");
    this.element.innerHTML = '<i class="bi bi-easel-fill" aria-hidden="true"></i>';
    this.element.addEventListener("click", () => this.stop());
    // The minutes left are read when somebody looks at them.
    for (const event of ["pointerenter", "focus"]) this.element.addEventListener(event, this._onChanged);
    this.socket?.on?.("power:state-changed", this._onChanged);
    this.socket?.on?.("connect", this._onChanged);
    void this.refresh();
    return this.element;
  }

  async refresh() {
    const state = await this.rpc("PowerRpc.getState").catch(() => null);
    if (!state) return; // not known is not "off": what was shown stays
    this.on = state.presentation === true;
    this.minutes = state.presentationMinutesLeft ?? null;
    this.paint();
  }

  words() {
    const on = this.t("Presentation mode is on: the screen stays on and notifications wait. Press to end it.");
    return this.minutes === null ? on : `${on} ${this.t("It ends by itself in {minutes} min.", { minutes: this.minutes })}`;
  }

  paint() {
    if (!this.element) return;
    this.element.classList.toggle("hidden", !this.on);
    this.element.title = this.words();
    this.element.setAttribute("aria-label", this.element.title);
  }

  async stop() {
    try {
      await this.rpc("PowerRpc.setPresentation", { on: false });
    } catch (error) {
      this.log.warn("Presentation mode not ended", { error: error?.message });
      await this.alertDialog(this.t("Presentation mode could not be changed."), { title: this.t("Presentation mode") });
    }
    await this.refresh();
  }

  onLanguageChanged() { this.paint(); }

  destroy() {
    this.socket?.off?.("power:state-changed", this._onChanged);
    this.socket?.off?.("connect", this._onChanged);
    super.destroy();
  }
}
