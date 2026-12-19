import { path } from "@appmage/app-sdk";

export class OfficeFileCoordinator {
  constructor(controller) {
    this.controller = controller;
  }

  get shellBase() {
    return this.controller.shellApp;
  }

  async openFileDialog() {
    const filterGroups = [
      { label: "All Supported Office Documents", extensions: [".docx", ".xlsx", ".pptx", ".pdf", ".odt", ".ods", ".odp", ".txt", ".md", ".csv", ".tsv", ".xls", ".xlsm"] },
      { label: "Word / Text Documents (*.docx, *.odt, *.txt, *.md)", extensions: [".docx", ".odt", ".txt", ".md"] },
      { label: "Excel / Spreadsheets (*.xlsx, *.ods, *.csv, *.tsv, *.xls)", extensions: [".xlsx", ".ods", ".csv", ".tsv", ".xls", ".xlsm"] },
      { label: "PowerPoint / Presentations (*.pptx, *.odp)", extensions: [".pptx", ".odp"] },
      { label: "PDF Documents (*.pdf)", extensions: [".pdf"] },
      { label: "All Files (*.*)", extensions: ["*"] }
    ];

    let selectedPath = null;
    if (this.shellBase?.showFileSelectorDialog) {
      selectedPath = await this.shellBase.showFileSelectorDialog("open-file", filterGroups[0].extensions);
    }

    if (selectedPath) {
      await this.controller.openFile(selectedPath);
    }
  }

  async saveFileDialog(defaultName, format = "docx") {
    const ext = format.startsWith(".") ? format : `.${format}`;
    let selectedPath = null;
    if (this.shellBase?.showFileSelectorDialog) {
      selectedPath = await this.shellBase.showFileSelectorDialog("save-file", [ext]);
    }
    return selectedPath;
  }

  async readFile(filePath) {
    try {
      const res = await this.shellBase.rpc("OfficeRpc.readFile", { path: filePath });
      return res;
    } catch (err) {
      this.controller.log.error(`Failed to read file ${filePath}:`, err);
      throw err;
    }
  }

  async writeFileAtomic(filePath, bufferOrBase64, format, expectedStats = null) {
    try {
      const res = await this.shellBase.rpc("OfficeRpc.writeFileAtomic", {
        path: filePath,
        content: bufferOrBase64,
        format,
        expectedMtime: expectedStats?.mtime || null,
        expectedSize: expectedStats?.size || null
      });
      return res;
    } catch (err) {
      this.controller.log.error(`Failed to write file ${filePath}:`, err);
      throw err;
    }
  }

  async checkFileExternalChange(filePath, cachedStats) {
    if (!filePath || !cachedStats) return false;
    try {
      const stat = await this.shellBase.rpc("OfficeRpc.statFile", { path: filePath });
      if (!stat || !stat.exists) return false;
      if (stat.mtime !== cachedStats.mtime || stat.size !== cachedStats.size) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}
