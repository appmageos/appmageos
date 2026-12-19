import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeHomeView extends DesktopComponentBase {
  static styles = `
    .ohv-home {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-start;
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 48px 24px;
      background: radial-gradient(circle at 50% 20%, rgba(59, 130, 246, 0.08), transparent 70%), var(--bs-body-bg);
      color: var(--bs-body-color);
      box-sizing: border-box;
    }
    .ohv-header {
      text-align: center;
      margin-bottom: 36px;
    }
    .ohv-title {
      font-size: calc(var(--os-text-base) * 2.286);
      font-weight: 800;
      letter-spacing: -0.5px;
      background: linear-gradient(135deg, #60a5fa, #c084fc);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      margin-bottom: 8px;
    }
    .ohv-subtitle {
      font-size: var(--os-text-base);
      color: var(--bs-secondary-color);
    }
    .ohv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 20px;
      width: 100%;
      max-width: 900px;
      margin-bottom: 48px;
    }
    .ohv-card {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--bs-border-color);
      border-radius: var(--os-card-radius);
      padding: 24px 20px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 12px;
      transition: all var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
      position: relative;
      overflow: hidden;
    }
    .ohv-card:hover {
      background: rgba(255, 255, 255, 0.07);
      border-color: rgba(255, 255, 255, 0.2);
      transform: translateY(-2px);
      box-shadow: 0 12px 24px rgba(0,0,0,0.3);
    }
    .ohv-icon-wrap {
      width: 44px;
      height: 44px;
      border-radius: var(--os-radius-sm);
      display: grid;
      place-items: center;
      font-size: calc(var(--os-text-base) * 1.571);
    }
    .ohv-card.writer .ohv-icon-wrap { background: rgba(59, 130, 246, 0.15); color: #3b82f6; }
    .ohv-card.sheets .ohv-icon-wrap { background: rgba(16, 185, 129, 0.15); color: #10b981; }
    .ohv-card.slides .ohv-icon-wrap { background: rgba(245, 158, 11, 0.15); color: #f59e0b; }
    .ohv-card.pdf .ohv-icon-wrap { background: rgba(239, 68, 68, 0.15); color: #ef4444; }

    .ohv-card-title {
      font-size: var(--os-text-md);
      font-weight: 600;
      color: var(--bs-body-color);
    }
    .ohv-card-desc {
      font-size: var(--os-text-xs);
      color: var(--bs-secondary-color);
      line-height: 1.4;
    }
    .ohv-section {
      width: 100%;
      max-width: 900px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .ohv-section-title {
      font-size: var(--os-text-base);
      font-weight: 600;
      color: var(--bs-secondary-color);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .ohv-recent-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ohv-recent-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: rgba(255, 255, 255, 0.02);
      border: 1px solid rgba(255, 255, 255, 0.05);
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      transition: background var(--os-motion-duration-fast);
    }
    .ohv-recent-item:hover {
      background: rgba(255, 255, 255, 0.06);
    }
    .ohv-recent-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .ohv-recent-path {
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color);
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
  }

  render() {
    this.applyStyles("OfficeHomeView-style", this.constructor.styles);
    const home = this.el("div", "ohv-home");

    const header = this.el("div", "ohv-header");
    header.innerHTML = `
      <h1 class="ohv-title" data-i18n="AppMage Office">AppMage Office</h1>
      <p class="ohv-subtitle" data-i18n="Create, edit, and collaborate with native offline-first documents, spreadsheets, slides, and PDFs.">Create, edit, and collaborate with native offline-first documents, spreadsheets, slides, and PDFs.</p>
    `;

    const grid = this.el("div", "ohv-grid");

    const createCard = (type, title, desc, icon) => {
      const card = this.el("div", `ohv-card ${type}`);
      card.innerHTML = `
        <div class="ohv-icon-wrap"><i class="bi ${icon}"></i></div>
        <div class="ohv-card-title">${title}</div>
        <div class="ohv-card-desc">${desc}</div>
      `;
      card.onclick = () => {
        if (type === "pdf") {
          this.controller.files.openFileDialog();
        } else {
          this.controller.createNewDocument(type);
        }
      };
      return card;
    };

    grid.append(
      createCard("writer", "New Document", "Word-style document with paginated typography and full formatting.", "bi-file-earmark-word"),
      createCard("sheets", "New Spreadsheet", "Excel-style workbook with formulas, sheets, and calculation.", "bi-file-earmark-excel"),
      createCard("slides", "New Presentation", "PowerPoint-style deck with slide canvases and presenter tools.", "bi-file-earmark-slides"),
      createCard("pdf", "Open PDF", "Read, annotate, fill forms, and organize PDF documents.", "bi-file-earmark-pdf")
    );

    const section = this.el("div", "ohv-section");
    const secTitle = this.el("div", "ohv-section-title", "Quick Actions");
    const openBtn = this.el("button", "btn btn-outline-primary btn-sm", "Open Existing File (Ctrl+O)");
    openBtn.style.alignSelf = "flex-start";
    openBtn.onclick = () => this.controller.files.openFileDialog();
    section.append(secTitle, openBtn);

    home.append(header, grid, section);
    this.element = home;
    return this.element;
  }
}
