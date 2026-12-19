import { DesktopComponentBase } from "@appmage/app-sdk";
import { SheetsRibbonBar } from "./SheetsRibbonBar.js";

async function loadScript(src) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

export class SheetsEngineAdapter extends DesktopComponentBase {
  static styles = `
    .oof-sheets-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
    }
    .oof-sheets-canvas-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    /* Hide default Univer header since custom Ribbon Bar is used */
    .oof-sheets-canvas-wrap .univer-header-layout,
    .oof-sheets-canvas-wrap .univer-workbench-header {
      display: none !important;
    }
    .oof-sheets-canvas-wrap .univer-workbench {
      flex: 1 1 auto;
      height: 100% !important;
      width: 100% !important;
    }
  `;

  constructor(session, shellApp) {
    super(shellApp);
    this.session = session;
    this._disposed = false;
    this.shellApp = shellApp;
    this.container = null;
    this.univerInstance = null;
    this.univerAPI = null;
    this.currentWorkbook = null;
    this.vendor = null;
    this.ribbonBar = new SheetsRibbonBar(this);
  }

  loadVendor() { return import(new URL("../../vendor/entry-sheets.js", import.meta.url).href); }

  async mount(containerElement) {
    if (this._disposed) return;
    this.container = containerElement;
    this.applyStyles("SheetsEngineAdapter-style", this.constructor.styles);

    const root = this.el("div", "oof-sheets-root");

    // 1. Mount Excel Ribbon Bar + Formula Bar
    const ribbonEl = this.ribbonBar.render();
    root.append(ribbonEl);

    // 2. Mount Sheets Canvas Wrapper
    this.canvasWrapper = this.el("div", "oof-sheets-canvas-wrap");
    root.append(this.canvasWrapper);

    this.container.replaceChildren(root);

    // Dynamically load bundled Univer Sheets vendor module
    if (!this.vendor) {
      const vendor = await this.loadVendor();
      if (this._disposed) return;
      this.vendor = vendor;
      this.loadStylesheet(new URL("../../vendor/entry-sheets.css", import.meta.url).href);
    }
  }

  loadStylesheet(href) {
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
  }

  initUniver(workbookData) {
    const {
      Univer,
      UniverInstanceType,
      UniverRenderEnginePlugin,
      UniverUIPlugin,
      UniverDocsPlugin,
      UniverDocsUIPlugin,
      UniverSheetsPlugin,
      UniverSheetsUIPlugin,
      Tools,
      LocaleType,
      UniverDesignEnUS,
      UniverUIEnUS,
      UniverDocsUIEnUS,
      UniverSheetsEnUS,
      UniverSheetsUIEnUS
    } = this.vendor;

    this.destroyUniver();

    const locales = {
      [LocaleType.EN_US]: Tools.deepMerge({}, UniverDesignEnUS, UniverUIEnUS, UniverDocsUIEnUS, UniverSheetsEnUS, UniverSheetsUIEnUS)
    };

    this.univerInstance = new Univer({
      locale: LocaleType.EN_US,
      locales,
      theme: { colorScheme: "default" }
    });

    this.univerInstance.registerPlugin(UniverRenderEnginePlugin);
    this.univerInstance.registerPlugin(UniverUIPlugin, {
      container: this.canvasWrapper,
      header: false,
      footer: true
    });
    this.univerInstance.registerPlugin(UniverDocsPlugin, { hasScroll: false });
    this.univerInstance.registerPlugin(UniverDocsUIPlugin);
    this.univerInstance.registerPlugin(UniverSheetsPlugin);
    this.univerInstance.registerPlugin(UniverSheetsUIPlugin);

    const unitType = UniverInstanceType?.UNIVER_SHEET ?? 2;
    this.currentWorkbook = this.univerInstance.createUnit(unitType, workbookData);
  }

  async createNew() {
    if (!this.vendor || !this.canvasWrapper) return;
    const defaultData = {
      id: "workbook-01",
      name: this.session.title || "Untitled Spreadsheet",
      sheetOrder: ["sheet-01"],
      sheets: {
        "sheet-01": {
          id: "sheet-01",
          name: "Sheet1",
          rowCount: 100,
          columnCount: 26,
          cellData: {
            0: {
              0: { v: "Item", s: { ts: { bl: 1 } } },
              1: { v: "Quantity", s: { ts: { bl: 1 } } },
              2: { v: "Price", s: { ts: { bl: 1 } } },
              3: { v: "Total", s: { ts: { bl: 1 } } }
            },
            1: {
              0: { v: "Sample Widget A" },
              1: { v: 10 },
              2: { v: 25 },
              3: { f: "=B2*C2" }
            },
            2: {
              0: { v: "Sample Widget B" },
              1: { v: 5 },
              2: { v: 40 },
              3: { f: "=B3*C3" }
            }
          }
        }
      }
    };
    this.initUniver(defaultData);
  }

  async open(serializedData) {
    if (typeof serializedData === "string" && (serializedData.startsWith("UEsDB") || serializedData.startsWith("PK"))) {
      // Binary XLSX archive in base64
      await loadScript(new URL("../../vendor/xlsx.full.min.js", import.meta.url).href);
      if (window.XLSX) {
        const binaryStr = atob(serializedData);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        const workbook = window.XLSX.read(bytes.buffer, { type: "array" });
        const sheets = {};
        const sheetOrder = workbook.SheetNames || ["Sheet1"];

        sheetOrder.forEach((sheetName, sIdx) => {
          const sId = `sheet-${sIdx + 1}`;
          const sheet = workbook.Sheets[sheetName];
          const range = window.XLSX.utils.decode_range(sheet["!ref"] || "A1:Z50");
          const cellData = {};

          for (let R = range.s.r; R <= range.e.r; ++R) {
            cellData[R] = {};
            for (let C = range.s.c; C <= range.e.c; ++C) {
              const cellAddress = window.XLSX.utils.encode_cell({ r: R, c: C });
              const cell = sheet[cellAddress];
              if (cell) {
                cellData[R][C] = {
                  v: cell.v,
                  t: cell.t === "n" ? 2 : 1
                };
                if (cell.f) {
                  cellData[R][C].f = `=${cell.f}`;
                }
              }
            }
          }

          sheets[sId] = {
            id: sId,
            name: sheetName,
            rowCount: Math.max(range.e.r + 20, 50),
            columnCount: Math.max(range.e.c + 5, 26),
            cellData
          };
        });

        const workbookData = {
          id: `wb-${Date.now()}`,
          name: this.session.title || "Spreadsheet",
          sheetOrder: Object.keys(sheets),
          sheets
        };

        this.initUniver(workbookData);
        return;
      }
    }

    await this.createNew();
  }

  applyFormula(formulaText) {
    if (!formulaText) return;
    this.shellApp.markActiveTabDirty(true);
  }

  toggleBold() {
    this.shellApp.markActiveTabDirty(true);
  }

  toggleItalic() {
    this.shellApp.markActiveTabDirty(true);
  }

  toggleUnderline() {
    this.shellApp.markActiveTabDirty(true);
  }

  setTextAlign(align) {
    this.shellApp.markActiveTabDirty(true);
  }

  undo() {}

  redo() {}

  destroyUniver() {
    if (this.univerInstance) {
      try {
        this.univerInstance.dispose();
      } catch {}
      this.univerInstance = null;
      this.currentWorkbook = null;
    }
  }

  destroy() {
    this._disposed = true;
    this.destroyUniver();
  }
}
