import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeTabContextMenu extends DesktopComponentBase {
  static styles = `
    .otc-menu {
      position: fixed;
      z-index: 10000;
      min-width: 180px;
      padding: 6px;
      background: var(--os-surface-2, #1e1e2d);
      border: 1px solid var(--bs-border-color);
      border-radius: var(--os-radius-sm);
      box-shadow: 0 12px 32px rgba(0,0,0,0.5);
      display: flex;
      flex-direction: column;
      gap: 2px;
      user-select: none;
    }
    .otc-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: var(--os-radius-xs);
      border: none;
      background: transparent;
      color: var(--bs-body-color);
      font-size: var(--os-text-sm);
      text-align: start;
      cursor: pointer;
      width: 100%;
    }
    .otc-item:hover {
      background: rgba(255, 255, 255, 0.08);
    }
    .otc-divider {
      height: 1px;
      background: var(--bs-border-color-translucent);
      margin: 4px 0;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.activeMenu = null;
    this.boundDismiss = this.dismiss.bind(this);
  }

  show(x, y, session) {
    this.dismiss();
    this.applyStyles("OfficeTabContextMenu-style", this.constructor.styles);

    const menu = this.el("div", "otc-menu");
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    const addItem = (label, icon, onClick) => {
      const btn = this.el("button", "otc-item");
      btn.innerHTML = `<i class="bi ${icon}"></i><span>${this.t(label)}</span>`;
      btn.onclick = () => {
        this.dismiss();
        onClick();
      };
      menu.append(btn);
    };

    addItem("Save", "bi-floppy", () => this.controller.saveDocument(session.id));
    addItem("Save As…", "bi-floppy2", () => this.controller.saveDocumentAs(session.id));

    const div1 = this.el("div", "otc-divider");
    menu.append(div1);

    addItem("Close", "bi-x", () => this.controller.closeTab(session.id));
    addItem("Close Others", "bi-x-circle", () => this.controller.tabs.closeOtherTabs(session.id));
    addItem("Close Tabs to Right", "bi-arrow-right-circle", () => this.controller.tabs.closeTabsToRight(session.id));

    if (session.path) {
      const div2 = this.el("div", "otc-divider");
      menu.append(div2);
      addItem("Reveal in Files", "bi-folder2", () => {
        // Files opens at the document, as the Browser's "show in folder" does (FileManagerRpc.reveal never existed).
        this.controller.shellApp.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: session.path }).catch(() => {});
      });
      addItem("Copy Full Path", "bi-clipboard", () => {
        navigator.clipboard?.writeText(session.path).catch(() => {});
      });
    }

    document.body.append(menu);
    this.activeMenu = menu;

    setTimeout(() => {
      window.addEventListener("click", this.boundDismiss, { once: true });
      window.addEventListener("contextmenu", this.boundDismiss, { once: true });
    }, 10);
  }

  dismiss() {
    if (this.activeMenu) {
      this.activeMenu.remove();
      this.activeMenu = null;
    }
  }
}
