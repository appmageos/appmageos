export class OfficeEngineRegistry {
  constructor(controller) {
    this.controller = controller;
    this.adapters = new Map();
    this.formatMap = new Map();
    this.registerDefaults();
  }

  registerEngine(type, adapterFactory, supportedFormats = []) {
    this.adapters.set(type, adapterFactory);
    for (const fmt of supportedFormats) {
      this.formatMap.set(fmt.toLowerCase(), type);
    }
  }

  getEngineTypeForFormat(formatOrExtension) {
    if (!formatOrExtension) return "writer";
    const clean = formatOrExtension.toLowerCase().replace(/^\./, "");
    return this.formatMap.get(clean) || "writer";
  }

  async createEngineAdapter(type, session) {
    const factory = this.adapters.get(type);
    if (!factory) {
      throw new Error(`No engine adapter registered for type: ${type}`);
    }
    return await factory(session, this.controller);
  }

  registerDefaults() {
    // Writer formats
    const writerFormats = ["docx", "odt", "txt", "md", "dotx", "ott"];
    this.registerEngine("writer", async (session, controller) => {
      const { WriterEngineAdapter } = await import("../components/writer/WriterEngineAdapter.js");
      return new WriterEngineAdapter(session, controller);
    }, writerFormats);

    // Sheets formats
    const sheetFormats = ["xlsx", "ods", "csv", "tsv", "xls", "xlsm", "xltx"];
    this.registerEngine("sheets", async (session, controller) => {
      const { SheetsEngineAdapter } = await import("../components/sheets/SheetsEngineAdapter.js");
      return new SheetsEngineAdapter(session, controller);
    }, sheetFormats);

    // Slides formats
    const slideFormats = ["pptx", "odp", "potx"];
    this.registerEngine("slides", async (session, controller) => {
      const { SlidesEngineAdapter } = await import("../components/slides/SlidesEngineAdapter.js");
      return new SlidesEngineAdapter(session, controller);
    }, slideFormats);

    // PDF format
    const pdfFormats = ["pdf"];
    this.registerEngine("pdf", async (session, controller) => {
      const { PdfEngineAdapter } = await import("../components/pdf/PdfEngineAdapter.js");
      return new PdfEngineAdapter(session, controller);
    }, pdfFormats);
  }
}
