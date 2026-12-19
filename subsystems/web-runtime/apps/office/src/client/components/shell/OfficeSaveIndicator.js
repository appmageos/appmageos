import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeSaveIndicator extends DesktopComponentBase {
  static styles = `
    .osi-indicator {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: var(--os-radius-xs);
      font-size: var(--os-text-2xs);
      font-weight: 500;
      color: var(--bs-secondary-color);
      transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
      user-select: none;
    }
    .osi-indicator.saved { color: var(--os-success); }
    .osi-indicator.saving { color: var(--os-accent); }
    .osi-indicator.unsaved { color: var(--os-warning); }
    .osi-indicator.error { color: var(--os-danger); }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.controller.state.on("active-session-change", () => this.update());
  }

  render() {
    this.applyStyles("OfficeSaveIndicator-style", this.constructor.styles);
    this.element = this.el("div", "osi-indicator");
    this.update();
    return this.element;
  }

  update() {
    if (!this.element) return;
    const session = this.controller.state.activeSession;
    if (!session) {
      this.element.textContent = "";
      this.element.className = "osi-indicator";
      return;
    }

    if (session.saving) {
      this.element.className = "osi-indicator saving";
      this.element.innerHTML = '<i class="bi bi-arrow-repeat spin"></i><span data-i18n="Saving…">Saving…</span>';
    } else if (session.saveError) {
      this.element.className = "osi-indicator error";
      this.element.innerHTML = '<i class="bi bi-exclamation-triangle"></i><span data-i18n="Save Failed">Save Failed</span>';
    } else if (session.dirty) {
      this.element.className = "osi-indicator unsaved";
      this.element.innerHTML = '<i class="bi bi-circle-fill" style="font-size:calc(var(--os-text-base) * 0.429)"></i><span data-i18n="Unsaved">Unsaved</span>';
    } else if (session.path) {
      this.element.className = "osi-indicator saved";
      this.element.innerHTML = '<i class="bi bi-check2"></i><span data-i18n="Saved">Saved</span>';
    } else {
      this.element.className = "osi-indicator unsaved";
      this.element.innerHTML = '<i class="bi bi-circle-fill" style="font-size:calc(var(--os-text-base) * 0.429)"></i><span data-i18n="Untitled">Untitled</span>';
    }
  }
}
