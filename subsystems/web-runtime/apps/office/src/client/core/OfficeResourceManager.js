export class OfficeResourceManager {
  constructor(controller) {
    this.controller = controller;
  }

  getTemplates(type = "writer") {
    const templates = {
      writer: [
        { id: "blank", name: "Blank Document", description: "Start from a clean slate", icon: "bi-file-earmark-plus" },
        { id: "letter", name: "Formal Letter", description: "Standard business letter layout", icon: "bi-envelope" },
        { id: "report", name: "Project Report", description: "Includes title page, headers, and sections", icon: "bi-journal-text" },
        { id: "memo", name: "Executive Memorandum", description: "Clean internal office memo format", icon: "bi-card-text" },
        { id: "resume", name: "Professional Resume", description: "Clean structured CV layout", icon: "bi-person-vcard" }
      ],
      sheets: [
        { id: "blank", name: "Blank Workbook", description: "Empty grid with default sheet", icon: "bi-file-earmark-spreadsheet" },
        { id: "budget", name: "Monthly Budget", description: "Income, expense, and savings calculations", icon: "bi-cash-coin" },
        { id: "invoice", name: "Sales Invoice", description: "Itemized billing with tax and totals", icon: "bi-receipt" },
        { id: "tracker", name: "Project Tracker", description: "Tasks, owners, deadlines, and status", icon: "bi-kanban" }
      ],
      slides: [
        { id: "blank", name: "Blank Presentation", description: "16:9 widescreen presentation", icon: "bi-file-earmark-easel" },
        { id: "pitch", name: "Investor Pitch", description: "Problem, Solution, Market, Team deck", icon: "bi-graph-up" },
        { id: "update", name: "Sprint Update", description: "Milestones, metrics, and next steps", icon: "bi-clipboard-data" }
      ]
    };
    return templates[type] || [];
  }

  async getRecentFiles() {
    try {
      const res = await this.controller.shellApp.rpc("OfficeRpc.getRecentFiles", {});
      return res?.files || [];
    } catch {
      return [];
    }
  }

  async recordRecentFile(filePath, title, type, format) {
    if (!filePath) return;
    try {
      await this.controller.shellApp.rpc("OfficeRpc.recordRecentFile", {
        path: filePath,
        title,
        type,
        format,
        timestamp: Date.now()
      });
    } catch {}
  }
}
