import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeToolbarHost extends DesktopComponentBase {
  static styles = `
    .oth-host {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-2, #181824);
      border-bottom: 1px solid var(--bs-border-color);
      flex-shrink: 0;
      min-height: 0;
    }
    .oth-host.empty {
      display: none;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.activeToolbar = null;
    this.toolbarInstances = new Map();

    this.controller.state.on("active-session-change", () => this.updateToolbar());
  }

  render() {
    this.applyStyles("OfficeToolbarHost-style", this.constructor.styles);
    this.element = this.el("div", "oth-host empty");
    this.updateToolbar();
    return this.element;
  }

  async updateToolbar() {
    if (!this.element) return;
    const session = this.controller.state.activeSession;
    if (!session) {
      this.element.replaceChildren();
      this.element.classList.add("empty");
      this.activeToolbar = null;
      return;
    }

    this.element.classList.remove("empty");
    const type = session.type;

    // Load specialized toolbar per engine
    let toolbar = this.toolbarInstances.get(type);
    if (!toolbar) {
      if (type === "writer") {
        const { WriterToolbar } = await import("../writer/WriterToolbar.js");
        toolbar = new WriterToolbar(this.controller);
      } else if (type === "sheets") {
        const { SheetsToolbar } = await import("../sheets/SheetsToolbar.js");
        toolbar = new SheetsToolbar(this.controller);
      } else if (type === "slides") {
        const { SlidesToolbar } = await import("../slides/SlidesToolbar.js");
        toolbar = new SlidesToolbar(this.controller);
      } else if (type === "pdf") {
        const { PdfToolbar } = await import("../pdf/PdfToolbar.js");
        toolbar = new PdfToolbar(this.controller);
      }
      if (toolbar) this.toolbarInstances.set(type, toolbar);
    }

    if (toolbar) {
      this.activeToolbar = toolbar;
      this.element.replaceChildren(toolbar.render());
      toolbar.updateState?.(session);
    }
  }
}
