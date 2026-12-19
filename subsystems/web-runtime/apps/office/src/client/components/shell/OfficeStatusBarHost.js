import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeStatusBarHost extends DesktopComponentBase {
  static styles = `
    .osb-statusbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 26px;
      padding: 0 12px;
      background: var(--os-surface-1, #13131e);
      border-top: 1px solid var(--bs-border-color);
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color);
      user-select: none;
      flex-shrink: 0;
    }
    .osb-left, .osb-right {
      display: flex;
      align-items: center;
      gap: 16px;
    }
    .osb-stat-item {
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .osb-zoom-slider {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .osb-zoom-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      cursor: pointer;
      padding: 0;
      font-size: var(--os-button-size);
    }
    .osb-zoom-btn:hover { color: var(--bs-body-color); }
    .osb-zoom-val {
      min-width: 36px;
      text-align: center;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;

    this.controller.state.on("active-session-change", () => this.update());
  }

  render() {
    this.applyStyles("OfficeStatusBarHost-style", this.constructor.styles);
    const sb = this.el("footer", "osb-statusbar");

    const left = this.el("div", "osb-left");
    const docInfo = this.el("div", "osb-stat-item osb-doc-info");
    left.append(docInfo);

    const right = this.el("div", "osb-right");
    const zoomWrap = this.el("div", "osb-zoom-slider");

    const minusBtn = this.el("button", "osb-zoom-btn", "−");
    minusBtn.title = (globalThis.translationManager?.t("Zoom Out (Ctrl+-)") ?? "Zoom Out (Ctrl+-)");
    minusBtn.onclick = () => this.controller.adjustZoom(-0.1);

    const zoomVal = this.el("span", "osb-zoom-val", "100%");

    const plusBtn = this.el("button", "osb-zoom-btn", "+");
    plusBtn.title = (globalThis.translationManager?.t("Zoom In (Ctrl++)") ?? "Zoom In (Ctrl++)");
    plusBtn.onclick = () => this.controller.adjustZoom(0.1);

    zoomWrap.append(minusBtn, zoomVal, plusBtn);
    right.append(zoomWrap);

    sb.append(left, right);
    this.element = sb;
    this.update();
    return this.element;
  }

  update() {
    if (!this.element) return;
    const session = this.controller.state.activeSession;
    const infoEl = this.element.querySelector(".osb-doc-info");
    const zoomVal = this.element.querySelector(".osb-zoom-val");

    if (!session) {
      if (infoEl) infoEl.textContent = (globalThis.translationManager?.t("Ready") ?? "Ready");
      if (zoomVal) zoomVal.textContent = "100%";
      return;
    }

    if (zoomVal) {
      zoomVal.textContent = `${Math.round(session.zoom * 100)}%`;
    }

    if (infoEl) {
      if (session.type === "writer") {
        infoEl.textContent = `Page ${session.cursorStats.page} of ${session.cursorStats.totalPages}  •  ${session.cursorStats.words} words`;
      } else if (session.type === "sheets") {
        infoEl.textContent = (globalThis.translationManager?.t("Ready  •  Automatic Calculations Active") ?? "Ready  •  Automatic Calculations Active");
      } else if (session.type === "slides") {
        infoEl.textContent = `Slide ${session.activeSlideIndex + 1}`;
      } else if (session.type === "pdf") {
        infoEl.textContent = `Page ${session.activePdfPage} of ${session.totalPdfPages}`;
      }
    }
  }
}
