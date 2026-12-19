import { DesktopComponentBase } from "@appmage/app-sdk/component";

export class LauncherApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
  }

  async render() {
    this.element = this.el("button", "os-panel-button");
    this.element.style.order = "10";
    this.element.setAttribute("data-action", "launcher");
    this.element.setAttribute("aria-label", (globalThis.translationManager?.t("Show apps") ?? "Show apps"));
    this.element.setAttribute("title", (globalThis.translationManager?.t("Show Applications") ?? "Show Applications"));
    this.element.innerHTML = `<i class="bi bi-grid-3x3-gap-fill"></i>`;

    this.element.addEventListener("click", () => this.panel.openShellOverlay("launcher"));
    return this.element;
  }
}
