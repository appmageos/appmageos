import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { OfficeTabItem } from "./OfficeTabItem.js";
import { OfficeTabContextMenu } from "./OfficeTabContextMenu.js";

export class OfficeTabStrip extends DesktopComponentBase {
  static styles = `
    .ots-strip {
      display: flex;
      align-items: flex-end;
      gap: 3px;
      padding: 0 8px;
      height: 38px;
      background: var(--os-surface-1, #13131e);
      border-bottom: 1px solid var(--bs-border-color);
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;
      flex: 1 1 auto;
      min-width: 0;
      -webkit-app-region: drag;
    }
    .ots-strip::-webkit-scrollbar { display: none; }
    .ots-add-btn {
      display: inline-grid;
      place-items: center;
      width: 28px;
      height: 28px;
      margin-bottom: 4px;
      border-radius: var(--os-radius-sm);
      border: none;
      background: transparent;
      color: var(--bs-secondary-color);
      cursor: pointer;
      font-size: var(--os-text-base);
      flex-shrink: 0;
      transition: all var(--os-motion-duration-fast);
      -webkit-app-region: no-drag;
    }
    .ots-add-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      color: var(--bs-body-color);
    }
    .ots-picker-menu {
      position: fixed;
      z-index: 10000;
      background: var(--os-surface-2, #1c1d29);
      border: 1px solid var(--bs-border-color);
      border-radius: var(--os-radius-sm);
      padding: 6px;
      box-shadow: var(--os-shadow-lg, 0 10px 25px rgba(0,0,0,0.5));
      min-width: 210px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      user-select: none;
    }
    .ots-picker-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 7px 12px;
      border-radius: var(--os-radius-xs);
      border: none;
      background: transparent;
      color: var(--bs-body-color);
      font-size: var(--os-text-sm);
      cursor: pointer;
      text-align: start;
      transition: background var(--os-motion-duration-fast);
    }
    .ots-picker-item:hover {
      background: var(--os-hover-bg, rgba(255,255,255,0.08));
    }
    .ots-picker-item i {
      font-size: var(--os-text-md);
    }
    .ots-picker-divider {
      height: 1px;
      background: var(--bs-border-color);
      margin: 4px 0;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.state = controller.state;
    this.tabItems = new Map();
    this.contextMenu = new OfficeTabContextMenu(controller);
    this.pickerMenu = null;

    this.state.on("session-added", () => this.renderTabs());
    this.state.on("session-removed", () => this.renderTabs());
    this.state.on("active-session-change", () => this.updateTabActiveStates());
    this.state.on("tabs-reordered", () => this.renderTabs());

    document.addEventListener("click", (e) => {
      if (this.pickerMenu && !this.pickerMenu.contains(e.target) && !e.target.closest(".ots-add-btn")) {
        this.hideNewDocumentPicker();
      }
    });
  }

  render() {
    this.applyStyles("OfficeTabStrip-style", this.constructor.styles);
    const strip = this.el("div", "ots-strip");
    this.element = strip;
    this.renderTabs();
    return this.element;
  }

  renderTabs() {
    if (!this.element) return;
    this.element.replaceChildren();
    this.tabItems.clear();

    for (const sessionId of this.state.tabOrder) {
      const session = this.state.sessions.get(sessionId);
      if (!session) continue;

      const tabItem = new OfficeTabItem(session, this.controller, {
        onContextMenu: (e, sess) => this.contextMenu.show(e.clientX, e.clientY, sess)
      });
      const el = tabItem.render();
      this.tabItems.set(sessionId, tabItem);
      this.element.append(el);

      session.on("dirty-change", () => tabItem.update());
      session.on("path-change", () => tabItem.update());
    }

    const addBtn = this.el("button", "ots-add-btn");
    addBtn.innerHTML = '<i class="bi bi-plus-lg"></i>';
    addBtn.title = (globalThis.translationManager?.t("New Document or Open...") ?? "New Document or Open...");
    addBtn.onclick = (e) => {
      e.stopPropagation();
      this.toggleNewDocumentPicker(addBtn);
    };
    this.element.append(addBtn);
  }

  toggleNewDocumentPicker(btn) {
    if (this.pickerMenu) {
      this.hideNewDocumentPicker();
    } else {
      this.showNewDocumentPicker(btn);
    }
  }

  showNewDocumentPicker(anchorBtn = null) {
    this.hideNewDocumentPicker();

    const menu = this.el("div", "ots-picker-menu");
    
    const items = [
      { type: "writer", label: "Word Document (.docx)", icon: "bi-file-earmark-word text-primary", action: () => this.controller.createNewDocument("writer") },
      { type: "sheets", label: "Excel Spreadsheet (.xlsx)", icon: "bi-file-earmark-excel text-success", action: () => this.controller.createNewDocument("sheets") },
      { type: "slides", label: "PowerPoint Slides (.pptx)", icon: "bi-file-earmark-slides text-danger", action: () => this.controller.createNewDocument("slides") },
      { divider: true },
      { type: "open", label: "Open File from Device...", icon: "bi-folder2-open text-warning", action: () => this.controller.files.openFileDialog() }
    ];

    for (const item of items) {
      if (item.divider) {
        menu.append(this.el("div", "ots-picker-divider"));
        continue;
      }
      const row = this.el("button", "ots-picker-item");
      row.innerHTML = `<i class="bi ${escapeHtml(item.icon)}"></i><span>${escapeHtml(item.label)}</span>`;
      row.onclick = () => {
        this.hideNewDocumentPicker();
        item.action();
      };
      menu.append(row);
    }

    let left = 200;
    let top = 40;
    if (anchorBtn) {
      const rect = anchorBtn.getBoundingClientRect();
      left = Math.min(rect.left, window.innerWidth - 220);
      top = rect.bottom + 4;
    }

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    document.body.append(menu);
    this.pickerMenu = menu;
  }

  hideNewDocumentPicker() {
    if (this.pickerMenu) {
      this.pickerMenu.remove();
      this.pickerMenu = null;
    }
  }

  updateTabActiveStates() {
    for (const tabItem of this.tabItems.values()) {
      tabItem.update();
    }
  }
}
