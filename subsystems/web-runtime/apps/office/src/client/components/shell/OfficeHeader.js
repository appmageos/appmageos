import { DesktopComponentBase } from "@appmage/app-sdk";
import { OfficeTabStrip } from "./OfficeTabStrip.js";
import { OfficeSaveIndicator } from "./OfficeSaveIndicator.js";
import { TitlebarControls } from "@appmage/app-sdk";

export class OfficeHeader extends DesktopComponentBase {
  static styles = `
    .oh-header {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-1, #13131e);
      border-bottom: 1px solid var(--bs-border-color);
      flex-shrink: 0;
      user-select: none;
    }
    .oh-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 34px;
      padding-inline: 8px 0;
      background: rgba(0, 0, 0, 0.2);
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      font-size: var(--os-text-xs);
      -webkit-app-region: drag;
    }
    .oh-brand-section {
      display: flex;
      align-items: center;
      gap: 10px;
      -webkit-app-region: no-drag;
    }
    .oh-brand {
      display: flex;
      align-items: center;
      gap: 7px;
      font-weight: 700;
      font-size: var(--os-text-sm);
      color: var(--bs-body-color);
      letter-spacing: 0.4px;
    }
    .oh-brand i {
      color: var(--os-accent);
      font-size: var(--os-text-md);
    }
    .oh-menubar {
      display: flex;
      align-items: center;
      gap: 2px;
    }
    .oh-menu-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      padding: 4px 8px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      transition: all var(--os-motion-duration-fast);
      -webkit-app-region: no-drag;
    }
    .oh-menu-btn:hover {
      background: rgba(255, 255, 255, 0.08);
      color: var(--bs-body-color);
    }
    .oh-drag-spacer {
      flex: 1 1 auto;
      min-width: 24px;
      height: 100%;
      -webkit-app-region: drag;
    }
    .oh-right-section {
      display: flex;
      align-items: stretch;
      height: 100%;
      gap: 4px;
      -webkit-app-region: no-drag;
    }
    .oh-tools-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      padding-inline-end: 6px;
    }
    .oh-action-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      width: 24px;
      height: 24px;
      border-radius: var(--os-radius-xs);
      display: grid;
      place-items: center;
      cursor: pointer;
      font-size: var(--os-text-sm);
      transition: all var(--os-motion-duration-fast);
    }
    .oh-action-btn:hover {
      background: rgba(255, 255, 255, 0.08);
      color: var(--bs-body-color);
    }
    .oh-window-controls {
      display: flex;
      align-items: stretch;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.tabStrip = new OfficeTabStrip(controller);
    this.saveIndicator = new OfficeSaveIndicator(controller);
    this.titlebarControls = new TitlebarControls({ appClient: controller.shellApp.appClient });
  }

  async initialize() {
    await this.titlebarControls.initialize();
    await super.initialize?.();
  }

  render() {
    this.applyStyles("OfficeHeader-style", this.constructor.styles);
    const header = this.el("header", "oh-header");

    const topRow = this.el("div", "oh-top-row");
    
    const brandSection = this.el("div", "oh-brand-section");
    const brand = this.el("div", "oh-brand");
    brand.innerHTML = '<i class="bi bi-briefcase-fill"></i><span data-i18n="Office">Office</span>';

    const menubar = this.el("nav", "oh-menubar");
    const menus = [
      { name: "File", action: () => this.showFileMenu() },
      { name: "Edit", action: () => this.controller.commands.execute("office.find") },
      { name: "View", action: () => this.controller.commands.execute("office.zoom100") },
      { name: "Insert", action: () => this.controller.commands.execute("office.insertTable") },
      { name: "Tools", action: () => this.controller.showShortcutsHelp() },
      { name: "Help", action: () => this.controller.showShortcutsHelp() }
    ];
    for (const menu of menus) {
      const btn = this.el("button", "oh-menu-btn", this.t(menu.name));
      btn.onclick = () => menu.action();
      menubar.append(btn);
    }
    brandSection.append(brand, menubar);

    const dragSpacer = this.el("div", "oh-drag-spacer");

    const rightSection = this.el("div", "oh-right-section");
    const toolsWrap = this.el("div", "oh-tools-wrap");
    
    const saveInd = this.saveIndicator.render();
    const helpBtn = this.el("button", "oh-action-btn");
    helpBtn.innerHTML = '<i class="bi bi-keyboard"></i>';
    helpBtn.title = (globalThis.translationManager?.t("Keyboard Shortcuts (F1)") ?? "Keyboard Shortcuts (F1)");
    helpBtn.onclick = () => this.controller.showShortcutsHelp();

    toolsWrap.append(saveInd, helpBtn);

    const windowControlsWrap = this.el("div", "oh-window-controls");
    this.titlebarControls.render().then(el => windowControlsWrap.append(el));

    rightSection.append(toolsWrap, windowControlsWrap);
    topRow.append(brandSection, dragSpacer, rightSection);

    const tabStripEl = this.tabStrip.render();
    header.append(topRow, tabStripEl);

    this.element = header;
    return this.element;
  }

  showFileMenu() {
    this.tabStrip.showNewDocumentPicker();
  }
}
