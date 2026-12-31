import { DOCUMENT_SCHEMA, LIVE_DOCUMENT_STYLES, LiveDocumentWatch, OsAppShellBase, command, contractError, createChangeBar, documentReference, escapeHtml, path, requireDocument, state } from "@appmage/app-sdk";
import { watchSessionFormats } from "@appmage/app-sdk/region-formats";
import { WriterEngineAdapter } from "./writer/WriterEngineAdapter.js";
import { SheetsEngineAdapter } from "./sheets/SheetsEngineAdapter.js";
import { sheetFrom } from "./sheets/SheetCells.js";
import { PdfEngineAdapter } from "./pdf/PdfEngineAdapter.js";
import { OfficeDocumentFiles } from "../core/OfficeDocumentFiles.js";
import { OfficeRecovery } from "../core/OfficeRecovery.js";
import { OFFICE_TEMPLATES } from "../core/OfficeTemplates.js";
import { PICTURE_ENDINGS, pictureOf } from "../core/OfficePictures.js";
import { base64ToBytes, bytesToBase64, digestBytes, extensionOf, formatOf, newDocumentExtension, saveAsExtensions } from "../core/OfficeFormats.js";
import { NOT_COMPARED, lossLines } from "../core/DocumentLosses.js";

/** A canonical absolute .docx path (no control characters, nothing to normalize away). */
function validDocxPath(value) {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4096 && value.toLowerCase().endsWith(".docx")
    && path.normalize(value) === value && !/[\x00-\x1f\x7f]/u.test(value);
}

/** Rows of cells for a command, each text as if typed into its cell. */
const SHEET_ROWS = {"type":"array","maxItems":2000,"items":{"type":"array","maxItems":200,"items":{"type":"string","maxLength":8000}}};

const MARGIN = {"type":"number","minimum":0,"maximum":200}, COLOR = {"type":"string","maxLength":7}, ON_OFF = {"type":"boolean"};
const LOOK = {"bold":ON_OFF,"italic":ON_OFF,"underline":ON_OFF,"strikethrough":ON_OFF,"font":{"type":"string","maxLength":80},"size":{"type":"number","minimum":1,"maximum":400},"color":COLOR};
/** Which words of the Writer document are meant: without text, what the person selected. */
const WORDS = {"text":{"type":"string","maxLength":1000},"matchCase":ON_OFF}, WHICH = {"type":"integer","minimum":1,"maximum":100000};

// Written out here: the catalogue for the Assistant reads this file only. office-everyday.test.js compares them with what the editors take.
export const HIGHLIGHT_NAMES = ["none","yellow","green","cyan","magenta","blue","red","darkBlue","darkCyan","darkGreen","darkMagenta","darkRed","darkYellow","darkGray","lightGray","black"];
export const PAPER_NAMES = ["a3","a4","a5","letter","legal"], FORMAT_NAMES = ["general","number","integer","currency","percent","date","text"];

const SUPPORTED_OFFICE_EXTS = [
  ".docx", ".xlsx", ".pptx", ".pdf", ".odt", ".ods", ".odp",
  ".csv", ".tsv", ".txt", ".md", ".doc", ".xls", ".ppt"
];

/** The file dialog translates the label, shows the endings beside it and offers "All files" itself. */
const OFFICE_FILTERS = [
  { label: "All Supported Office Documents", patterns: SUPPORTED_OFFICE_EXTS },
  { label: "Documents", patterns: ["*.docx", "*.odt", "*.txt", "*.md", "*.doc"] },
  { label: "Spreadsheets", patterns: ["*.xlsx", "*.ods", "*.csv", "*.tsv", "*.xls"] },
  { label: "Presentations", patterns: ["*.pptx", "*.odp", "*.ppt"] },
  { label: "PDF Documents", patterns: ["*.pdf"] }
];

/** Endings that name another format, so "report.pdf" is refused while "v1.2" simply gets the right ending. */
const NOT_A_NAME_PART = Object.freeze(Object.fromEntries([...SUPPORTED_OFFICE_EXTS, ".xlsm", ".rtf", ".html"].map(extension => [extension, true])));

/** The answer of a save that did not write: the person wants a copy instead. */
const AS_A_COPY = Symbol("as a copy");
/** Files that another app may still open, also of Office's own kinds: it reads more variants, repairs more and asks for a password. */
const MAYBE_ELSEWHERE = Object.freeze(["DOCUMENT_UNSUPPORTED", "DOCUMENT_ENCRYPTED", "DOCUMENT_TOO_LARGE", "DOCUMENT_DAMAGED"]);
const UNCHECKED = Object.freeze({ losses: NOT_COMPARED });

/** Titles of new tabs, as earlier versions stored them; the extension is the format they are saved in. */
const NEW_TITLES = Object.freeze({
  picker: "New Tab",
  writer: "Untitled Document.docx",
  sheets: "Untitled Spreadsheet.xlsx"
});
/** The same in the person's language. */
const newTitle = (t, type) => type === "sheets" ? `${t("Untitled Spreadsheet")}.xlsx` : type === "writer" ? `${t("Untitled Document")}.docx` : t("New Tab");

export class OsOfficeApp extends OsAppShellBase {
  officeState = state({
    id: "office.state", returns: "others", private: { none: "names and places of the open documents, as the file list shows them; never their contents" },
    intents: ["which documents are open", "is my document saved"],
    description: "Read actual Office tab/adapter state without contents: the open tabs, and of the one on screen what the bar above it says (changedOnDisk, recoveredWork, saveAsOnly, wouldLose, cutText) and its view. Editor readiness differs from window readiness.",
    subscribe(notify) { this._officeObservers.add(notify); return () => this._officeObservers.delete(notify); }
  }, function () {
    const tab = this.currentTab, adapter = tab ? this.tabAdapters.get(tab.id) : null;
    return { phase: this._officeLoaded ? "ready" : "loading", tabCount: this.documentTabs.length,
      tabs: this.documentTabs.slice(0, 50).map(tab => ({ id: tab.id, title: tab.title, type: tab.docType, path: tab.path || null, dirty: Boolean(tab.dirty), document: documentReference(this, tab) })),
      activeTab: tab ? { id: tab.id, type: tab.docType, path: tab.path || null, dirty: Boolean(tab.dirty),
        adapterMounted: Boolean(adapter), documentVersion: adapter?.documentVersion ?? null,
        cannotShow: tab.unopened ? { code: tab.unopened, openIn: tab.elsewhere?.app || null, inAppCenter: tab.elsewhere?.get || null } : null,
        wouldLose: tab.losses ? { contents: tab.losses.map(({ kind, count }) => ({ kind, count })), openIn: tab.elsewhere?.app || null, inAppCenter: tab.elsewhere?.get || null } : null,
        cutText: this._cutTextState(tab, adapter),
        changedOnDisk: this._conflicts.has(tab.id), recoveredWork: tab.recovered || null, saveAsOnly: tab.saveAsOnly || null, view: this._isOpen(tab) ? adapter.view() : null,
        writerReady: Boolean(this.activeWriterAdapter()), docxExportReady: Boolean(this.activeWriterAdapter()?.canExportDocx()) } : null };
  });

  _notifyOfficeState() { for (const notify of this._officeObservers || []) notify(); }
  markActiveTabDirty(value) {
    super.markActiveTabDirty(value);
    if (value) this.recovery.changed(this.currentTab);
    this._notifyOfficeState();
  }

  /** Set for one tab, in front or not. */
  markTabDirty(tab, value) {
    if (tab === this.currentTab) { this.markActiveTabDirty(value); return; }
    if (!tab) return;
    tab.changes = (tab.changes || 0) + 1;
    if (tab.dirty !== value) {
      tab.dirty = value;
      this._renderTabStrip();
      this.scheduleSaveTabsState();
      this._notifyOfficeState();
    }
    if (value) this.recovery.changed(tab);
  }

  get recovery() { return this._recovery || (this._recovery = new OfficeRecovery(this)); }
  get documentFiles() { return this._documentFiles || (this._documentFiles = new OfficeDocumentFiles(this)); }

  static styles = `${OsAppShellBase.styles}${LIVE_DOCUMENT_STYLES}
    .oof-workspace-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      background: var(--os-surface-0, #0f0f14);
      color: var(--os-text-primary, var(--bs-body-color));
      position: relative;
    }
    .oof-canvas-host {
      flex: 1 1 auto;
      min-block-size: 0;
      display: flex;
      position: relative;
      overflow: hidden;
    }
    .oof-tab-container {
      position: absolute;
      inset: 0;
      display: none;
      flex-direction: column;
      overflow: hidden;
      background: var(--os-surface-0, #0f0f14);
    }
    
    /* In-tab Document & Template Picker Surface (Standard OS Typography) */
    .oof-picker-surface {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 32px;
      overflow: hidden;
      user-select: none;
      gap: 24px;
      background: radial-gradient(circle at 50% 10%, color-mix(in srgb, var(--os-accent) 5%, transparent), transparent 50%), var(--os-surface-0, #0f0f14);
      font-family: var(--os-font-sans, system-ui, -apple-system, sans-serif);
    }
    .oof-picker-header {
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }
    .oof-picker-title {
      font-size: var(--os-text-xl, 22px);
      font-weight: 700;
      color: var(--os-text-primary, var(--bs-body-color));
      letter-spacing: -0.3px;
    }
    .oof-picker-subtitle {
      font-size: var(--os-text-base, 14px);
      color: var(--os-text-secondary, var(--bs-secondary-color));
      max-width: 520px;
    }

    .oof-picker-section {
      width: 100%;
      max-width: 880px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .oof-picker-section-title {
      font-size: var(--os-text-sm, 13px);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--os-text-secondary, var(--bs-secondary-color));
    }
    
    .oof-picker-cards-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
    }
    .oof-picker-card {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      padding: 16px 14px;
      border-radius: var(--os-card-radius);
      border: 1px solid var(--os-border-color, var(--bs-border-color));
      background: var(--os-surface-1, rgba(255, 255, 255, 0.03));
      cursor: pointer;
      text-align: start;
      transition: all var(--os-motion-duration-fast) cubic-bezier(0.16, 1, 0.3, 1);
      position: relative;
      overflow: hidden;
    }
    .oof-picker-card:hover {
      transform: translateY(-2px);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.07));
      box-shadow: var(--os-shadow-md, 0 6px 18px rgba(0, 0, 0, 0.3));
      border-color: var(--os-border-color-hover, rgba(255, 255, 255, 0.2));
    }
    .oof-picker-card-icon {
      font-size: calc(var(--os-text-base) * 1.857);
      margin-bottom: 10px;
    }
    .oof-picker-card.doc .oof-picker-card-icon { color: var(--os-accent-blue, #3b82f6); }
    .oof-picker-card.sheet .oof-picker-card-icon { color: var(--os-accent-green, #10b981); }
    .oof-picker-card.slides .oof-picker-card-icon { color: var(--os-accent-orange, #f97316); }
    .oof-picker-card.pdf .oof-picker-card-icon { color: var(--os-accent-red, #ef4444); }
    .oof-picker-card.open .oof-picker-card-icon { color: var(--os-accent-yellow, #f59e0b); }

    .oof-picker-card-name {
      font-size: var(--os-text-base, 14px);
      font-weight: 600;
      color: var(--os-text-primary, var(--bs-body-color));
      margin-bottom: 3px;
    }
    .oof-picker-card-desc {
      font-size: var(--os-text-xs, 12px);
      color: var(--os-text-secondary, var(--bs-secondary-color));
      line-height: 1.35;
    }

    /* A file Office cannot show */
    .oof-unopened-icon {
      font-size: calc(var(--os-text-base) * 3);
      color: var(--os-text-secondary, var(--bs-secondary-color));
    }
    .oof-unopened-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 10px;
    }
    .oof-unopened-button {
      min-height: var(--os-button-height);
      padding: 0 16px;
      border: 1px solid var(--os-border-color, var(--bs-border-color));
      border-radius: var(--os-button-radius);
      background: var(--os-surface-2, transparent);
      color: var(--os-text-primary, var(--bs-body-color));
      font-size: var(--os-button-size);
      cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oof-unopened-button:hover { background: var(--os-hover-bg, rgba(128, 128, 128, 0.15)); }
    .oof-unopened-button[data-primary="true"] { background: var(--os-accent); border-color: transparent; color: var(--os-on-accent, var(--os-on-color)); }

    /* Template Cards */
    .oof-template-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
    }
    .oof-template-card {
      padding: 0;
      font: inherit;
      color: inherit;
      text-align: start;
      display: flex;
      flex-direction: column;
      border-radius: var(--os-card-radius);
      border: 1px solid var(--os-border-color, var(--bs-border-color));
      background: var(--os-surface-1, rgba(255, 255, 255, 0.02));
      cursor: pointer;
      overflow: hidden;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .oof-template-card:hover {
      transform: translateY(-2px);
      border-color: var(--os-accent, #3b82f6);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
    }
    .oof-template-preview {
      height: 64px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      display: grid;
      place-items: center;
      color: var(--os-text-secondary, var(--bs-secondary-color));
      font-size: calc(var(--os-text-base) * 1.429);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .oof-template-card.doc .oof-template-preview { color: var(--os-accent-blue, #3b82f6); }
    .oof-template-card.sheet .oof-template-preview { color: var(--os-accent-green, #10b981); }
    .oof-template-card.slides .oof-template-preview { color: var(--os-accent-orange, #f97316); }
    .oof-template-info {
      padding: 8px 12px;
    }
    .oof-template-title {
      display: block;
      font-size: var(--os-text-sm, 13px);
      font-weight: 600;
      color: var(--os-text-primary, var(--bs-body-color));
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .oof-template-type {
      display: block;
      font-size: var(--os-text-xs, 11px);
      color: var(--os-text-secondary, var(--bs-secondary-color));
    }
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Office",
      title: "Office",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: true,
      supportedExtensions: SUPPORTED_OFFICE_EXTS,
      defaultFolder: "documents",   // the file picker opens here when no file is open (user folders U6)
      fileFilters: OFFICE_FILTERS,
      allowAllFiles: true,
      localStorageKey: "oof-tabs-state",
      crashDrafts: false,   // its documents are not text: Office keeps unsaved work itself
      defaultTabTitle: "New Tab",
      ...config
    });

    this.tabAdapters = new Map();
    this.tabContainers = new Map();
    this._officeObservers = new Set(); this._officeLoaded = false; this._officeDisposed = false;
    this.applyStyles("OsOfficeApp-style", this.constructor.styles);
  }

  activeWriterAdapter() {
    const tab = this.currentTab;
    const adapter = tab ? this.tabAdapters.get(tab.id) : null;
    return tab?.docType === "writer" && adapter instanceof WriterEngineAdapter && adapter.currentDocument ? adapter : null;
  }

  async verifyWriterSavedDocx(_value, result) {
      const adapter = this.activeWriterAdapter();
      const tab = this.currentTab;
      const exact = Boolean(adapter && tab?.id === result?.tabId && tab.path === result?.path
        && adapter.documentVersion === result?.documentVersion && tab.lastSavedDigest === result?.sha256
        && /^sha256:[a-f0-9]{64}$/u.test(result?.sha256 || "") && tab.dirty === false);
      if (!exact) return { passed: false, selectedTabId: tab?.id || null, fileSha256: result?.sha256 || null };
      try {
        const onDisk = await this.rpc("FileManagerRpc.getFileDigest", { filePath: result.path });
        return { passed: Boolean(this.currentTab?.id === result.tabId && this.currentTab.path === result.path
          && adapter.documentVersion === result.documentVersion && this.currentTab.dirty === false
          && onDisk?.sha256 === result.sha256), selectedTabId: this.currentTab?.id || null,
          fileSha256: onDisk?.sha256 || null, fileBytes: onDisk?.size ?? null };
      } catch (error) {
        return { passed: false, selectedTabId: this.currentTab?.id || null,
          fileSha256: null, reason: error?.code || "FILE_DIGEST_UNAVAILABLE" };
      }
    }

  createWriter = command({
    id: "office.writer.new", risk: "local-write", description: "New writer document tab",
    inputSchema: {"type":"object","additionalProperties":false},
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.currentTab?.docType === "writer",
        selectedTabId: this.currentTab?.id || null }; }
  }, function () { return { tabId: this.newUntitledTab("writer").id }; });

  createFromTemplate = command({
    id: "office.document.new-from-template", risk: "local-write", description: "Open a new, unsaved document or spreadsheet from one of Office's templates. What to fill in is in [brackets] or in empty cells; totals are formulas.",
    intents: ["write a formal letter", "start a budget", "make an invoice", "new document from a template"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["template"],"properties":{"template":{"type":"string","enum":["letter","report","budget","invoice"]}}},
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.currentTab?.docType === result?.type }; }
  }, function ({ template }) {
        const { docType } = OFFICE_TEMPLATES[template];
        return { tabId: this.newUntitledTab(docType, { template }).id, type: docType };
      });

  findWriterText = command({
    id: "office.writer.find-text", risk: "read", description: "Find text in loaded writer document",
    inputSchema: {"type":"string","maxLength":256},
    enabled() { return Boolean(this.activeWriterAdapter()); },
    verify(query, result) {
        const adapter = this.activeWriterAdapter();
        const current = adapter?.findText(query);
        return { passed: Boolean(adapter && this.currentTab?.id === result?.tabId && current.documentVersion === result?.documentVersion && current.matches === result?.matches),
          matches: current?.matches ?? null };
      }
  }, function (query) {
        const adapter = this.activeWriterAdapter();
        if (!adapter) throw Object.assign(new Error("Writer document is not ready"), { code: "DOCUMENT_NOT_READY" });
        return { tabId: this.currentTab.id, ...adapter.findText(query) };
      });

  // b2 2026-12-11: "Add three next steps for the launch under my line." with the person's line typed in the open
  // document; the Assistant could only count matches (find-text) and asked which line was meant.
  readWriterText = command({
    id: "office.writer.read", risk: "read", description: "Read the open Writer document's text as the person sees it now, including what they just typed and the words in tables (a row is a line, cells are apart by tabs), with its headings and its last line. A long text comes in parts of 8000 characters: go on with from = nextFrom. Use it before adding to or answering about the document on screen.",
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"from":{"type":"integer","minimum":0}}},
    enabled() { return Boolean(this.activeWriterAdapter()); },
    verify(_input, result) {
        const adapter = this.activeWriterAdapter();
        return { passed: Boolean(adapter && this.currentTab?.id === result?.tabId && adapter.documentVersion === result?.documentVersion && typeof result?.text === "string"),
          scope: "open-document" };
      }
  }, function ({ from = 0 }) {
        const adapter = this.activeWriterAdapter();
        if (!adapter) throw Object.assign(new Error("Writer document is not ready"), { code: "DOCUMENT_NOT_READY" });
        return { tabId: this.currentTab.id, ...adapter.readText({ from }),
          next: "office.writer.append-plain-text adds paragraphs at the end of the document, under its last line." };
      });

  appendWriterText = command({
    id: "office.writer.append-plain-text", risk: "local-write", description: "Append plain-text paragraphs to the open Writer document. It can be undone.",
    inputSchema: {"type":"string","maxLength":16384},
    enabled() { return Boolean(this.activeWriterAdapter()); },
    verify(text, result) {
        const adapter = this.activeWriterAdapter();
        return { passed: Boolean(adapter && this.currentTab?.id === result?.tabId && adapter.documentVersion === result?.documentVersion &&
          adapter.structuredParagraphs().length >= result.paragraphCount && adapter.plainText().endsWith(text) && this.currentTab.dirty),
          selectedTabId: this.currentTab?.id || null, paragraphCount: result?.paragraphCount ?? null };
      }
  }, async function (text) {
        const adapter = this.activeWriterAdapter(), { id: tabId } = this.currentTab;
        if (!adapter) throw Object.assign(new Error("Writer document is not ready"), { code: "DOCUMENT_NOT_READY" });
        if (!adapter.editorView()) return { tabId, ...adapter.appendPlainText(text) };
        return { tabId, ...await adapter.edits.settled(() => adapter.appendPlainText(text)), documentVersion: adapter.documentVersion };
      });

  saveWriterDocx = command({
    id: "office.writer.save-docx", risk: "local-write", description: "Save selected Writer document as genuine DOCX bytes. Refused with DOCUMENT_WOULD_LOSE_CONTENT when the file has contents Office can't keep; the error names them.",
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.activeWriterAdapter()?.canExportDocx() && this.currentTab?.path?.toLowerCase().endsWith(".docx")); },
    verify(value, result) { return this.verifyWriterSavedDocx(value, result); }
  }, async function () {
        const adapter = this.activeWriterAdapter();
        const tab = this.currentTab;
        if (!adapter || !tab?.path?.toLowerCase().endsWith(".docx")) {
          throw Object.assign(new Error("A selected Writer DOCX path and ready exporter are required"), { code: "DOCUMENT_SAVE_NOT_READY" });
        }
        const documentVersion = adapter.documentVersion;
        if (tab.saveAsOnly) throw contractError("DOCUMENT_SAVE_AS_ONLY", this._saveAsOnlyReason(tab));
        return { ...await this._saveForCommand(tab, tab.path, {}), documentVersion };
      });

  saveDocument = command({
    id: "office.document.save", risk: "local-write", loses: { onLoss: "replace" },
    description: "Save the open document, spreadsheet, text file or marked PDF to its own file. Refused when it has no file yet, its format can only be opened, the file changed on disk meanwhile, or the file would lose contents Office can't keep (DOCUMENT_WOULD_LOSE_CONTENT, also wouldLose in office.state); the reason is in the error. onLoss 'replace' saves all the same and keeps the original beside it (keptOriginal); it needs the person's yes and `document`, copied from that refusal (or from the tab in office.state). When that document was changed, closed or left since, nothing is written (STALE_TARGET).",
    intents: ["save this file", "save this document", "save the spreadsheet", "save my changes in office"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"onLoss":{"type":"string","enum":["refuse","replace"]},"document":DOCUMENT_SCHEMA}},
    enabled() { return Boolean(this.currentTab?.path && this.tabAdapters.has(this.currentTab.id)); },
    verify(value, result) { return this.verifySavedDocument(value, result); }
  }, async function ({ onLoss = "refuse", document } = {}) {
        const tab = this.currentTab;
        if ((onLoss === "replace" || document) && requireDocument(this, document) !== tab) throw contractError("STALE_TARGET", "Another tab is in front now; nothing was done");
        if (!tab?.path) throw contractError("DOCUMENT_SAVE_NOT_READY", "The open document has no file yet; use office.document.save-as with a path");
        if (tab.saveAsOnly) throw contractError("DOCUMENT_SAVE_AS_ONLY", this._saveAsOnlyReason(tab));
        return this._saveForCommand(tab, tab.path, { onLoss });
      });

  saveDocumentAs = command({
    id: "office.document.save-as", destinations: { path: "none" }, risk: "local-write", loses: { onConflict: "replace" }, paths: { path: "write" },
    description: "Save the open document or spreadsheet as a new file and go on in it. The path is absolute or starts with ~/ and ends in a format Office can write for it (.docx, .xlsx, or the open file's own .txt, .md, .csv, .tsv, .xlsm, .pdf). A file already there is kept unless onConflict is 'replace', which needs the tab's document from office.state and the person's yes. notKept in the result names contents of the old file that the new one does not have.",
    intents: ["save as", "save a copy of this document", "save this spreadsheet as xlsx"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["path"],"properties":{"path":{"type":"string","maxLength":4096},"onConflict":{"type":"string","enum":["refuse","replace"]},"document":DOCUMENT_SCHEMA}},
    enabled() { return Boolean(this.currentTab && this.tabAdapters.has(this.currentTab.id) && saveAsExtensions(this.currentTab).length); },
    verify(value, result) { return this.verifySavedDocument(value, result); }
  }, async function ({ path: asked, onConflict = "refuse", document }) {
        const tab = this.currentTab;
        if (onConflict === "replace" && requireDocument(this, document) !== tab) throw contractError("STALE_TARGET", "Another tab is in front now; nothing was done");
        const destination = await this._newFilePath(asked, saveAsExtensions(tab));
        return this._saveForCommand(tab, destination, { bindPath: true, createOnly: onConflict !== "replace" });
      });

  openActiveFileWith = command({
    id: "office.document.open-with", risk: "local-write", evidence: "result", description: "Show the Open With window for the open file, to open it in another app. The result says whether that window came up (shown) or is still starting.",
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.currentTab?.path); }
  }, async function () {
        const { path: filePath } = this.currentTab;
        const launch = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath });
        return { path: filePath, shown: launch?.shown ?? null, starting: Boolean(launch?.starting) };
      });

  openElsewhere = command({
    id: "office.document.open-elsewhere", risk: "local-write", evidence: "result", description: "For a file Office can't show, would damage by saving or can't show all of (cannotShow, wouldLose, cutText in office.state): open it in the app on this computer that can. When there is none, show the app that can (LibreOffice) in App Center, with its size and Install; nothing is downloaded or installed by this. The result says which of the two happened.",
    intents: ["open this presentation in another app", "which app can open this file"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.currentTab?.elsewhere); }
  }, async function () { return this._openElsewhere(this.currentTab); });

  printDocument = command({
    id: "office.document.print", risk: "local-write", evidence: "result", description: "Open the system's print window for the document, sheet or PDF on screen. The person chooses the printer there, or Print to File to make a PDF; nothing is printed before that. Text outside the paper (cutText in office.state) is missing in print too: say so first.",
    intents: ["print this document", "print the spreadsheet", "export this document as pdf"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.currentTab && this.tabAdapters.get(this.currentTab.id)?.printable); }
  }, async function () { return { printWindowOpened: await this.printActiveDocument({ throwOnError: true }) }; });

  /** The PDF on screen as a slide show, or null. */
  get openPresentation() { const adapter = this.currentTab && this.tabAdapters.get(this.currentTab.id); return adapter?.pdfDoc && adapter.presentation || null; }

  presentPdf = command({
    id: "office.pdf.present", risk: "local-write", evidence: "result", description: "Present the PDF on screen: its pages one by one, as large as possible. start begins at the page shown; next, previous, first and last turn pages; black hides or shows the page; stop ends it. The result has the page, the number of pages, whether it is presenting, and wholeScreen: false means it fills only the Office window, because the whole screen needs a click or a key (F5) from the person.",
    intents: ["present this pdf", "start the slide show", "next slide", "previous slide", "end the presentation"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["action"],"properties":{
      "action":{"type":"string","enum":["start","next","previous","first","last","black","stop"]}}},
    enabled() { return Boolean(this.openPresentation); }
  }, async function ({ action }) {
        const presentation = this.openPresentation;
        if (!presentation.on && !["start", "stop"].includes(action)) throw Object.assign(new Error(this.t("The PDF isn't being presented. Start the presentation first.")), { code: "NOT_PRESENTING" });
        return presentation.act(action);
      });

  /** The display name of the person's account; null when it can't be read in time, and then documents open all the same. */
  personName() {
    this._personName ||= this.rpc("SystemRpc.getMyAccount").then(({ displayName }) => displayName?.trim() || null).catch(error => {
      this.log.warn("The person's name could not be read", { code: error?.code });
      this._personName = null;
      return null;
    });
    return Promise.race([this._personName, new Promise(resolve => setTimeout(resolve, 3000, null))]);
  }

  /** The open spreadsheet's sorting and filtering, or null. */
  get openTables() { const adapter = this.currentTab && this.tabAdapters.get(this.currentTab.id); return adapter?.ready && adapter.tables ? adapter.tables : null; }

  createSheet = command({
    id: "office.sheets.new", destinations: { "rows[][]": "none" }, risk: "local-write", loses: { onConflict: "replace" }, paths: { path: "write" },
    description: "Make a new spreadsheet and show it: empty, or with rows of cells from A1 on, each text taken as if typed (1200 is a number, 20% a percentage, =SUM(B2:B9) a formula, '007 stays text). With path (ends in .xlsx, absolute or ~/) it is saved there; without, the person saves it. A file already there is kept unless onConflict is 'replace', which needs the person's yes.",
    intents: ["make a spreadsheet", "create an excel file with these numbers", "put this table into a spreadsheet"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"rows":SHEET_ROWS,"name":{"type":"string","maxLength":31},"path":{"type":"string","maxLength":4096},"onConflict":{"type":"string","enum":["refuse","replace"]}}},
    timeoutMs: 30_000,
    verify(value, result) { return result?.path ? this.verifySavedDocument(value, result) : { passed: this.currentTab?.id === result?.tabId && this.currentTab?.docType === "sheets" }; }
  }, async function ({ rows = [], name = null, path: asked = null, onConflict = "refuse" }) {
        const destination = asked && await this._newFilePath(asked, [".xlsx"]);
        const tab = this.newUntitledTab("sheets", { sheet: sheetFrom(rows, name) });
        try {
          await this._editorOf(tab, adapter => adapter.ready && adapter.cells);
          if (destination) return await this._saveForCommand(tab, destination, { bindPath: true, createOnly: onConflict !== "replace" });
          if (rows.length) this.markTabDirty(tab, true);
          return { tabId: tab.id };
        } catch (error) {
          if (!tab.writes && this.documentTabs.includes(tab)) { tab.dirty = false; await this.closeTab(tab.id).catch(() => {}); }   // a refused one leaves nothing behind
          throw error;
        }
      });

  readSheet = command({
    id: "office.sheets.read", risk: "read", description: "Read cells of the open spreadsheet as they are shown now, with the formulas behind them and the names of its sheets. range such as A1:D20, else all filled cells; sheet by name, else the one on screen. A long table ends early; next names the rest.",
    intents: ["what is in this spreadsheet", "read this sheet", "what is the total in this table"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"range":{"type":"string","maxLength":24},"sheet":{"type":"string","maxLength":100}}},
    enabled() { return Boolean(this.openTables); },
    verify(_input, result) { return { passed: this.currentTab?.id === result?.tabId && this.tabAdapters.get(result.tabId)?.documentVersion === result.documentVersion, scope: "open-document" }; }
  }, async function (input) { return this._inTables(({ adapter }) => adapter.cells.read(input)); });

  writeSheet = command({
    id: "office.sheets.write", destinations: { "rows[][]": "none" }, risk: "local-write", description: "Put rows of cells into the open spreadsheet, from the cell given on (B2), each text taken as if typed there (1200 is a number, 20% a percentage, =SUM(B2:B9) a formula, '007 stays text, an empty text empties the cell). One change that can be undone; replaced counts cells that held something. The file changes only when it is saved (office.document.save).",
    intents: ["fill in these cells", "add this to the spreadsheet", "put a formula in b10", "change the value in c4"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["cell","rows"],"properties":{"cell":{"type":"string","maxLength":12},"rows":SHEET_ROWS,"sheet":{"type":"string","maxLength":100}}},
    enabled() { return Boolean(this.openTables); },
    verify(input, result) {
        const adapter = this.tabAdapters.get(result?.tabId);
        return { passed: this.currentTab?.id === result?.tabId && adapter.documentVersion === result.documentVersion && Boolean(this.currentTab.dirty) && adapter.cells.holds(input) };
      }
  }, async function (input) { return this._inTables(({ adapter }) => adapter.cells.write(input)); });

  sortSheet = command({
    id: "office.sheets.sort", risk: "local-write", description: "Sort the table around a cell of the open spreadsheet by that cell's column (cell: any filled cell of the column, e.g. B2). Whole rows move, formulas stay right, totals under the table stay; refused with the reason where a result would change. Give headings (does the first row hold headings, which stay on top) only when the command asks for it. It can be undone.",
    intents: ["sort this spreadsheet", "sort the table by amount", "order the rows by name"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["cell"],"properties":{
      "cell":{"type":"string","maxLength":12},
      "descending":{"type":"boolean"},
      "headings":{"type":"boolean"}}},
    enabled() { return Boolean(this.openTables); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.tabAdapters.get(result.tabId)?.documentVersion === result.documentVersion && (!result.moved || Boolean(this.currentTab.dirty)) }; }
  }, async function ({ cell, descending = false, headings = null }) { return this._inTables(tables => tables.sort({ cell: tables.constructor.cellOf(cell), descending, headings })); });

  filterSheet = command({
    id: "office.sheets.filter", risk: "local-write", description: "Show only the rows of a table in the open spreadsheet whose cell in one column (cell: any filled cell of it, e.g. B2) has one of these values, as the cells show them (an empty text for empty cells). The other rows are hidden, not deleted. A value that is not there is refused with the values that are.",
    intents: ["show only the rows from paris", "filter this spreadsheet", "hide the paid invoices"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["cell","values"],"properties":{
      "cell":{"type":"string","maxLength":12},
      "values":{"type":"array","maxItems":200,"items":{"type":"string","maxLength":1000}}}},
    enabled() { return Boolean(this.openTables); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.tabAdapters.get(result.tabId)?.documentVersion === result.documentVersion }; }
  }, async function (input) { return this._inTables(tables => tables.filterValues(input)); });

  showAllSheetRows = command({
    id: "office.sheets.show-all-rows", risk: "local-write", description: "Take the filter of the sheet on screen away, so all its rows show again.",
    intents: ["show all rows again", "clear the filter", "remove the filter"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.openTables); },
    verify(_value, result) { return { passed: Boolean(this.openTables) && !this.openTables.filters.has(this.openTables.sheetId) && this.currentTab?.id === result?.tabId }; }
  }, async function () { return this._inTables(tables => { tables.showAll(); return {}; }); });

  changeSheetLines = command({
    id: "office.sheets.rows-and-columns", risk: "local-write", description: "Insert, delete or move whole rows or columns of the sheet on screen in the open spreadsheet. lines: rows such as 5 or 5:7, or columns such as C or C:E. insert adds that many empty ones in front of them; delete removes them with their content; move puts them in front of the row or column given as before. Formulas, names, rules, comments, links and charts follow; a formula that used deleted cells shows #REF!. Refused with the reason where something could not follow. One undo takes it back.",
    intents: ["add a row to this spreadsheet", "delete column c", "move row 5 to the top", "insert two rows above the total"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["action","lines"],"properties":{
      "action":{"type":"string","enum":["insert","delete","move"]},
      "lines":{"type":"string","maxLength":16},
      "before":{"type":"string","maxLength":8}}},
    enabled() { return Boolean(this.openTables); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.tabAdapters.get(result.tabId)?.documentVersion === result.documentVersion && Boolean(this.currentTab.dirty) }; }
  }, async function (input) { return this._inTables(tables => tables.adapter.lines.change(input)); });

  async _inTables(run) {
    const { id } = this.currentTab, tables = this.openTables;
    try { return { tabId: id, ...await run(tables), documentVersion: this.tabAdapters.get(id)?.documentVersion }; }
    catch (error) { const words = tables.explain(error); throw words ? Object.assign(new Error(words), { code: error.code }) : error; }
  }

  /** The open PDF, or null. */
  get openPdf() { const adapter = this.currentTab?.docType === "pdf" ? this.tabAdapters.get(this.currentTab.id) : null; return adapter?.marks ? adapter : null; }

  _toldMarks(marks) {
    return marks.map(({ id, page, kind, text, author }) => ({ id, page, kind, ...(text ? { text: text.slice(0, 500) } : {}), ...(author ? { author } : {}) }));
  }

  /** The marks are on their pages now, and the document counts as changed until it is saved. */
  async _verifyMarks(result, isThere = true) {
    const there = new Set((await this.openPdf?.listMarks() || []).map(({ id }) => id));
    return { passed: this.currentTab?.id === result?.tabId && result.marks.every(({ id }) => there.has(id) === isThere), scope: "open-document" };
  }

  searchPdf = command({
    id: "office.pdf.search", risk: "read", description: "Search for words in the open PDF, whatever their case: marks every place on screen, goes to the first, and tells the page and the words around each (at most 100). A scanned page has no words to find.",
    intents: ["find this in the pdf", "search the pdf for", "where does the pdf mention"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["text"],"properties":{"text":{"type":"string","maxLength":256}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return { passed: this.currentTab?.id === result?.tabId && this.openPdf?.matches.length === result.count, scope: "open-document" }; }
  }, async function ({ text }) {
        if (!text.trim()) throw contractError("INVALID_SEARCH_QUERY", "Say which words to search for");
        const places = await this.openPdf.searchWords(text);
        return { tabId: this.currentTab.id, count: places.length, places: places.slice(0, 100) };
      });

  readPdf = command({
    id: "office.pdf.read", risk: "read", description: "Read the words of the open PDF: the page on screen, or the pages from one to another. A long text ends early; next names the page to go on with. A scanned page has no words.",
    intents: ["what does this pdf say", "read page 3 of this pdf", "sum up this pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"from":{"type":"integer","minimum":1},"to":{"type":"integer","minimum":1}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return { passed: this.currentTab?.id === result?.tabId && result.pages.length > 0, scope: "open-document" }; }
  }, async function (input) { return { tabId: this.currentTab.id, ...await this.openPdf.readPages(input) }; });

  readPdfMarks = command({
    id: "office.pdf.marks", risk: "read", description: "List the highlights, drawings and notes of the open PDF with their page, text and author, also those other programs made. locked tells when the file is signed (changes go into a copy) or protected (none allowed).",
    intents: ["read the notes in this pdf", "what is highlighted in this pdf"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return this._verifyMarks(result); }
  }, async function () {
        const pdf = this.openPdf, all = await pdf.listMarks();
        return { tabId: this.currentTab.id, count: all.length, marks: this._toldMarks(all.slice(0, 200)), locked: pdf.lock };
      });

  highlightPdf = command({
    id: "office.pdf.highlight", risk: "local-write", description: "Highlight every place where these words stand in the open PDF, or only on one page. The file changes only when it is saved (office.document.save); it can be undone.",
    intents: ["highlight this in the pdf", "mark these words in the pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["text"],"properties":{"text":{"type":"string","maxLength":1000},"page":{"type":"integer","minimum":1}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return this._verifyMarks(result); }
  }, async function (input) { return { tabId: this.currentTab.id, marks: this._toldMarks(await this.openPdf.highlightWords(input)) }; });

  notePdf = command({
    id: "office.pdf.note", risk: "local-write", description: "Put a note on a page of the open PDF: beside the words given as near, or at the top of the page given (else the one on screen). The file changes only when it is saved (office.document.save); it can be undone.",
    intents: ["add a note to this pdf", "comment on this paragraph in the pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["text"],"properties":{"text":{"type":"string","maxLength":8000},"page":{"type":"integer","minimum":1},"near":{"type":"string","maxLength":1000}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return this._verifyMarks(result); }
  }, async function (input) { return { tabId: this.currentTab.id, marks: this._toldMarks([await this.openPdf.addNote(input)]) }; });

  removePdfMarks = command({
    id: "office.pdf.remove-marks", risk: "local-write", description: "Remove highlights, drawings or notes of the open PDF by the ids that office.pdf.marks lists. The file changes only when it is saved; it can be undone.",
    intents: ["delete this note from the pdf", "remove the highlights from this pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["ids"],"properties":{"ids":{"type":"array","maxItems":500,"items":{"type":"string","maxLength":80}}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return this._verifyMarks(result, false); }
  }, async function ({ ids }) { return { tabId: this.currentTab.id, marks: this._toldMarks(await this.openPdf.removeMarks(ids)) }; });

  trackChanges = command({
    id: "office.writer.track-changes", risk: "local-write", description: "Turn change tracking in the open Writer document on or off. While it is on, every change is marked so it can be accepted or rejected later.",
    intents: ["track changes", "mark my changes in this document", "stop tracking changes"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["on"],"properties":{"on":{"type":"boolean"}}},
    enabled() { return this.currentTab?.docType === "writer" && Boolean(this.tabAdapters.get(this.currentTab.id)?.editorApi?.setDocumentMode); },
    verify({ on }) { return { passed: this.tabAdapters.get(this.currentTab?.id)?.tracksChanges === on }; }
  }, async function ({ on }) {
        const adapter = this.tabAdapters.get(this.currentTab.id);
        adapter.setTrackChanges(on);
        for (const end = Date.now() + 2000; adapter.tracksChanges !== on && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));   // the editor takes it at its next drawing
        return { on };
      });

  // ── The document, its tab and its view ──
  /** The document in front has this version now and counts as changed until it is saved. */
  _verifyChange(result) {
    const adapter = this.tabAdapters.get(result?.tabId);
    return { passed: this.currentTab?.id === result?.tabId && Boolean(adapter) && adapter.documentVersion >= result.documentVersion && Boolean(this.currentTab.dirty), scope: "open-document" };
  }

  /** Runs a change of the open document for a command, and tells which document and version it is. */
  async _changeDocument(run) {
    const { id } = this.currentTab, adapter = this.tabAdapters.get(id), told = await run(adapter);
    return { tabId: id, ...told, documentVersion: adapter.documentVersion };
  }

  openDocumentFile = command({
    id: "office.document.open", risk: "local-write", paths: { path: "read" }, description: "Open a file in Office, or show its tab when it is already open. The path is absolute or starts with ~/. The result tells its kind and whether Office can show it (cannotShow) or only save it under another name (saveAsOnly). Changes no file.",
    intents: ["open this document in office", "open the spreadsheet", "open this pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["path"],"properties":{"path":{"type":"string","maxLength":4096}}},
    timeoutMs: 30_000,
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.currentTab.path === result.path }; }
  }, async function ({ path: asked }) {
        const filePath = /^~(?=\/)/u.test(asked) ? asked.replace(/^~/u, await this.homeFolder()) : asked;
        if (!filePath.startsWith("/") || path.normalize(filePath) !== filePath || /[\x00-\x1f\x7f]/u.test(filePath)) throw contractError("DOCUMENT_PATH_INVALID", "The path must be absolute or start with ~/");
        if (!await this.documentFiles.info(filePath)) throw contractError("DOCUMENT_NOT_FOUND", "There is no file at this path");
        await this.loadFile(filePath);
        const tab = this.documentTabs.find(item => item.path === filePath);
        for (const end = Date.now() + 27_000; !tab.unopened && !this._isOpen(tab); await new Promise(resolve => setTimeout(resolve, 100))) {
          if (Date.now() > end || !this.documentTabs.includes(tab)) throw contractError("DOCUMENT_NOT_READY", "The file is still opening; office.state tells when it is there");
        }
        return { tabId: tab.id, path: filePath, type: tab.docType, cannotShow: tab.unopened || null, saveAsOnly: tab.saveAsOnly || null };
      });

  /** Whether the tab's editor holds the document. */
  _isOpen(tab) {
    const adapter = this.tabAdapters.get(tab.id);
    return Boolean(adapter?.pdfDoc || (tab.docType === "sheets" ? adapter?.ready : adapter?.editorView?.() && adapter.importFidelity !== "loading-docx"));
  }

  undoChange = command({
    id: "office.document.undo", risk: "local-write", description: "Take back the last change of the open document, spreadsheet or PDF, or with redo bring back the last one taken back.",
    intents: ["undo that in the document", "take back the last change", "redo"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"redo":ON_OFF}},
    enabled() { return Boolean(this.currentTab && this._isOpen(this.currentTab)); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.tabAdapters.get(result.tabId)?.documentVersion >= result.documentVersion }; }
  }, function ({ redo = false }) {
        return this._changeDocument(async adapter => {
          adapter.commitPending?.();
          const { documentVersion } = adapter;
          await (redo ? adapter.redo() : adapter.undo());
          for (const end = Date.now() + 2000; adapter.documentVersion === documentVersion; await new Promise(resolve => setTimeout(resolve, 20))) {
            if (Date.now() > end) throw contractError("NOTHING_TO_UNDO", redo ? "There is nothing to redo" : "There is nothing to undo");
          }
          return { redo };
        });
      });

  chooseVersion = command({
    id: "office.document.choose-version", risk: "local-write", loses: { version: "file" }, description: "When the open file changed on disk while it has unsaved changes (changedOnDisk in office.state), choose which version goes on: mine keeps the unsaved work, and the next save puts the other version beside the file; file loads the file and loses the unsaved work, which needs the tab's document from office.state and the person's yes.",
    intents: ["keep my version", "reload the file from disk"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["version"],"properties":{"version":{"type":"string","enum":["mine","file"]},"document":DOCUMENT_SCHEMA}},
    enabled() { return Boolean(this.currentTab && this._conflicts.has(this.currentTab.id)); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && !this._conflicts.has(result.tabId) }; }
  }, function ({ version, document }) {
        const tab = this.currentTab;
        if (version === "file" && requireDocument(this, document) !== tab) throw contractError("STALE_TARGET", "Another tab is in front now; nothing was done");
        if (version === "mine") this._keepMine(tab); else this._reloadTab(tab, this._pendingDisk?.[tab.id] ?? tab.content);
        return { tabId: tab.id, version };
      });

  closeDocument = command({
    id: "office.tab.close", risk: "local-write", loses: { discardChanges: true }, description: "Close one tab by its id (tabs in office.state). A tab with unsaved changes is refused; save it first, or give discardChanges with the tab's document from office.state, which loses them and needs the person's yes.",
    intents: ["close this document", "close the spreadsheet"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["tabId"],"properties":{"tabId":{"type":"string","maxLength":200},"discardChanges":ON_OFF,"document":DOCUMENT_SCHEMA}},
    verify({ tabId }) { return { passed: !this.documentTabs.some(({ id }) => id === tabId) }; }
  }, async function ({ tabId, discardChanges = false, document }) {
        const tab = this.documentTabs.find(({ id }) => id === tabId);
        if (!tab) throw contractError("TAB_NOT_FOUND", "There is no tab with this id; office.state lists them");
        this.tabAdapters.get(tabId)?.commitPending?.();
        if (tab.dirty && !discardChanges) throw contractError("UNSAVED_CHANGES", "This tab has unsaved changes. Save it first, or close it with discardChanges after the person said yes");
        if (tab.dirty) {
          if (requireDocument(this, document) !== tab) throw contractError("STALE_TARGET", "tabId and document name different tabs; nothing was done");
          await this.recovery.giveUp([tab]);
          try { requireDocument(this, document); }   // something was typed meanwhile: it stays, and so does its copy
          catch (error) { this.keepUnsavedWorkAgain(); throw error; }
          tab.dirty = false;
        }
        await this.closeTab(tabId);
        return { tabId, tabsLeft: this.documentTabs.length };
      });

  changeView = command({
    id: "office.document.view", risk: "local-write", everyday: true, evidence: "result", description: "Change how the open document is shown, never the document: page goes to a page (Writer, PDF); zoom in percent; for a PDF also fit (width or page), rotation (0, 90, 180, 270), layout (single or dual pages) and thumbnails; for Writer outline, the list of headings. The result is the view now.",
    intents: ["go to page 5", "zoom in in this document", "show two pages side by side", "rotate this pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"page":{"type":"integer","minimum":1},"zoom":{"type":"integer","minimum":25,"maximum":350},
      "fit":{"type":"string","enum":["width","page"]},"rotation":{"type":"integer","enum":[0,90,180,270]},"layout":{"type":"string","enum":["single","dual"]},"thumbnails":ON_OFF,"outline":ON_OFF}},
    enabled() { return Boolean(this.currentTab && this._isOpen(this.currentTab)); }
  }, async function (input) {
        const { id, docType } = this.currentTab, adapter = this.tabAdapters.get(id);
        const known = { writer: ["page", "zoom", "outline"], sheets: ["zoom"], pdf: ["page", "zoom", "fit", "rotation", "layout", "thumbnails"] }[docType] || [], other = Object.keys(input).filter(key => !known.includes(key));
        if (other.length) throw contractError("VIEW_NOT_HERE", `${other.join(", ")} can't be changed here; this kind of document has ${known.join(", ")}`);
        await adapter.setView(input);
        await new Promise(resolve => setTimeout(resolve, 100));   // the editor draws the new view
        return { tabId: id, ...adapter.view() };
      });

  // ── Writer ──
  /** The open Writer document's changes by words, or null. */
  get openEdits() { return this.currentTab?.docType === "writer" && this._isOpen(this.currentTab) ? this.tabAdapters.get(this.currentTab.id).edits : null; }

  formatWriterText = command({
    id: "office.writer.format", risk: "local-write", description: "Change the look of words in the open Writer document: every place where text stands, only the one numbered which, or without text what the person selected. bold, italic, underline and strikethrough are on or off; size is in points; color is #RRGGBB; highlight is a marker colour or none. align, style (normal, title, heading1 to heading3) and list (bullets, numbers, none) change the whole paragraphs. It can be undone.",
    intents: ["make this bold", "make the title bigger", "center this heading", "turn this into a bullet list"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{...WORDS,"which":WHICH,...LOOK,"highlight":{"type":"string","enum":HIGHLIGHT_NAMES},
      "align":{"type":"string","enum":["left","center","right","justify"]},"style":{"type":"string","enum":["normal","title","heading1","heading2","heading3"]},"list":{"type":"string","enum":["bullets","numbers","none"]}}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return this._verifyChange(result); }
  }, function (input) { return this._changeDocument(({ edits }) => edits.format(input)); });

  replaceWriterText = command({
    id: "office.writer.replace", risk: "local-write", description: "Put other words in the place of these in the open Writer document, everywhere or only at the place numbered which; the look stays. Empty words delete them. While changes are tracked, old and new both stay visible until they are accepted. It can be undone.",
    intents: ["replace this word everywhere", "change the name in this letter", "fix this sentence"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["text","with"],"properties":{...WORDS,"which":WHICH,"with":{"type":"string","maxLength":8000}}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return this._verifyChange(result); }
  }, function (input) { return this._changeDocument(({ edits }) => edits.replace(input)); });

  insertIntoWriter = command({
    id: "office.writer.insert", risk: "local-write", paths: { path: "read" }, destinations: { url: "none" }, description: "Insert into the open Writer document: paragraphs (texts), a table (rows of cells), a page-break, or a picture (path of a .png, .jpg, .gif, .webp or .bmp file; width in millimetres, else its own size up to the text width). They go behind the paragraph that holds the words after, else to the end. link makes the words given as text a link to url. It can be undone.",
    intents: ["insert a table", "put this picture into the document", "add a paragraph after this one", "make this a link"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"type":"string","enum":["paragraphs","table","page-break","picture","link"]},
      "after":{"type":"string","maxLength":1000},"which":WHICH,"paragraphs":{"type":"array","maxItems":500,"items":{"type":"string","maxLength":8000}},
      "rows":{"type":"array","maxItems":500,"items":{"type":"array","maxItems":60,"items":{"type":"string","maxLength":8000}}},
      "path":{"type":"string","maxLength":4096},"widthMm":{"type":"number","minimum":2,"maximum":500},"description":{"type":"string","maxLength":500},"url":{"type":"string","maxLength":2000},"text":{"type":"string","maxLength":1000}}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return this._verifyChange(result); }
  }, async function ({ path: asked, widthMm, description, ...input }) {
        const picture = input.kind === "picture" ? await this._pictureFrom(asked, { widthMm, description }) : null;
        return this._changeDocument(async ({ edits }) => ({ kind: input.kind, ...await edits.insert({ ...input, picture }) }));
      });

  /** A picture file as the Writer document holds it. */
  async _pictureFrom(asked, options) {
    const filePath = /^~(?=\/)/u.test(asked || "") ? asked.replace(/^~/u, await this.homeFolder()) : asked;
    if (!filePath?.startsWith("/") || !PICTURE_ENDINGS.includes(extensionOf(filePath))) throw contractError("PICTURE_PATH_INVALID", `A picture needs an absolute path that ends in ${PICTURE_ENDINGS.join(", ")}`);
    if (!await this.documentFiles.info(filePath)) throw contractError("PICTURE_NOT_FOUND", "There is no file at this path");
    const { marginsMm, widthMm } = this.tabAdapters.get(this.currentTab.id).edits.page();
    return pictureOf(filePath, (await this.documentFiles.read(filePath)).bytes, { ...options, roomMm: widthMm - marginsMm.left - marginsMm.right });
  }

  /** The ribbon's picture button: a file is chosen and goes where the cursor is. */
  async choosePicture(adapter) {
    const chosen = [await this.showFileSelectorDialog("open-file", [...PICTURE_ENDINGS], { title: this.t("Choose Picture") })].flat()[0];
    if (!chosen) return;
    try { adapter.insertPicture(await this._pictureFrom(chosen, {})); }
    catch (error) {
      this.log.warn("A picture was not inserted", { code: error?.code });
      await this._alert(this.t("This picture could not be inserted. Choose a PNG, JPEG, GIF, WebP or BMP file of at most 20 MB."));
    }
  }

  readWriterComments = command({
    id: "office.writer.comments", risk: "read", description: "List the comments of the open Writer document: id, text, author, the words they are about, whether they are resolved, and which comment an answer belongs to.",
    intents: ["what are the comments in this document", "read the review comments"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.openEdits?.comments().length === result.count, scope: "open-document" }; }
  }, function () { const all = this.openEdits.comments(); return { tabId: this.currentTab.id, count: all.length, comments: all.slice(0, 200) }; });

  changeWriterComment = command({
    id: "office.writer.comment", risk: "local-write", description: "Work with comments in the open Writer document: add puts text on the words given as about (which picks one of several places); answer, resolve, reopen and delete take the id from office.writer.comments. They are written as the person of this account.",
    intents: ["comment on this sentence", "answer this comment", "resolve the comment", "delete this comment"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["action"],"properties":{"action":{"type":"string","enum":["add","answer","resolve","reopen","delete"]},"id":{"type":"integer"},"text":{"type":"string","maxLength":8000},"about":{"type":"string","maxLength":1000},"which":WHICH}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return this._verifyChange(result); }
  }, function (input) { return this._changeDocument(({ edits }) => edits.comment(input)); });

  readWriterChanges = command({
    id: "office.writer.changes", risk: "read", description: "List the tracked changes of the open Writer document in the order of the text: number, kind (insertion, deletion or replacement), words, author and date.",
    intents: ["what was changed in this document", "show the tracked changes"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.openEdits?.changes().length === result.count, scope: "open-document" }; }
  }, function () { const all = this.openEdits.changes(); return { tabId: this.currentTab.id, count: all.length, changes: all.slice(0, 200).map(({ from, to, ...change }) => change) }; });

  settleWriterChanges = command({
    id: "office.writer.settle-changes", risk: "local-write", description: "Accept or reject tracked changes of the open Writer document: those whose numbers office.writer.changes lists, else all. The numbers of the others change afterwards. It can be undone.",
    intents: ["accept all changes", "reject this change"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["accept"],"properties":{"accept":ON_OFF,"numbers":{"type":"array","maxItems":500,"items":{"type":"integer","minimum":1}}}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return this._verifyChange(result); }
  }, function (input) { return this._changeDocument(({ edits }) => edits.settleChanges(input)); });

  setUpWriterPage = command({
    id: "office.writer.page-setup", risk: "local-write", description: "Set the paper (a3, a4, a5, letter, legal), its direction and the margins in millimetres of the open Writer document; what isn't given stays. In a document with several sections it changes the last one. The result is the page as it is now.",
    intents: ["make this landscape", "set the margins to 2 cm", "change the paper to a4"],
    inputSchema: {"type":"object","additionalProperties":false,"properties":{"paper":{"type":"string","enum":PAPER_NAMES},"orientation":{"type":"string","enum":["portrait","landscape"]},
      "marginsMm":{"type":"object","additionalProperties":false,"properties":{"top":MARGIN,"bottom":MARGIN,"left":MARGIN,"right":MARGIN}}}},
    enabled() { return Boolean(this.openEdits); },
    verify(_value, result) { return { passed: this.currentTab?.id === result?.tabId && this.openEdits?.page().widthMm === result.widthMm && this.openEdits.page().orientation === result.orientation, scope: "open-document" }; }
  }, function (input) { return this._changeDocument(({ edits }) => edits.setPage(input)); });

  // ── Spreadsheets ──
  formatSheet = command({
    id: "office.sheets.format", risk: "local-write", description: "Change the look of cells in the open spreadsheet. range is A1:D20 or B2; sheet is a name, else the one on screen. bold, italic, underline, strikethrough and borders are on or off; size in points; color and fill #RRGGBB (fill also none); align; number is the format of numbers (general, number, integer, currency, percent, date, text); currency names the money by its three letters (EUR, INR), else it is that of the person's region; merge joins the cells, refused when more than the first holds something; columnWidth and rowHeight in pixels. A .csv file keeps no look. It can be undone.",
    intents: ["make the first row bold", "color these cells", "show this column as percent", "make the column wider", "merge these cells"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["range"],"properties":{"range":{"type":"string","maxLength":40},"sheet":{"type":"string","maxLength":100},...LOOK,
      "fill":COLOR,"align":{"type":"string","enum":["left","center","right"]},"borders":ON_OFF,"number":{"type":"string","enum":FORMAT_NAMES},"currency":{"type":"string","maxLength":3},"merge":ON_OFF,
      "columnWidth":{"type":"integer","minimum":10,"maximum":1000},"rowHeight":{"type":"integer","minimum":10,"maximum":600}}},
    enabled() { return Boolean(this.openTables); },
    verify(input, result) { const verified = this._verifyChange(result); return { ...verified, passed: verified.passed && this.tabAdapters.get(result.tabId).look.looks(input) }; }
  }, function (input) { return this._changeDocument(({ look }) => look.format(input)); });

  changeSheets = command({
    id: "office.sheets.sheet", risk: "local-write", description: "Work with the sheets of the open spreadsheet: add a new one (name, position), show one, rename it (name), delete it with its content, or move it to a position (1 is the first). sheet names the one meant, else the one on screen. Refused with the reason where formulas or other parts of the file could not follow. The result lists the sheets in order.",
    intents: ["add a sheet", "rename this sheet", "delete the second sheet", "switch to the other sheet"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["action"],"properties":{"action":{"type":"string","enum":["add","show","rename","delete","move"]},"sheet":{"type":"string","maxLength":100},"name":{"type":"string","maxLength":31},"position":{"type":"integer","minimum":1,"maximum":1000}}},
    enabled() { return Boolean(this.openTables); },
    verify(_value, result) {
      const adapter = this.tabAdapters.get(result?.tabId), { sheets, sheetOrder } = adapter?.cells.workbook || {};
      return { passed: this.currentTab?.id === result?.tabId && JSON.stringify(sheetOrder?.map(id => sheets[id].name)) === JSON.stringify(result.sheets), scope: "open-document" };
    }
  }, function (input) { return this._changeDocument(({ look }) => look.change(input)); });

  drawInPdf = command({
    id: "office.pdf.draw", risk: "local-write", description: "Draw a line by hand on a page of the open PDF, for example an arrow or a circle around something. points are [x, y] as parts of the page as it is shown: 0, 0 is the top left corner, 1, 1 the bottom right. The file changes only when it is saved; it can be undone.",
    intents: ["draw a circle around this", "underline this with a line in the pdf"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["points"],"properties":{"page":{"type":"integer","minimum":1},"points":{"type":"array","maxItems":2000,"items":{"type":"array","maxItems":2,"items":{"type":"number","minimum":0,"maximum":1}}}}},
    enabled() { return Boolean(this.openPdf); },
    verify(_input, result) { return this._verifyMarks(result); }
  }, async function ({ page = this.openPdf.currentPage, points }) {
        if (points.length < 2 || points.some(point => point.length !== 2)) throw contractError("POINTS_INVALID", "A line needs at least two points, each as [x, y]");
        return { tabId: this.currentTab.id, marks: this._toldMarks([await this.openPdf.drawLine({ page, points })]) };
      });

  /** A path given to a command: absolute, or from the home folder with ~/. */
  async _newFilePath(asked, extensions) {
    const destination = /^~(?=\/)/u.test(asked) ? asked.replace(/^~/u, await this.homeFolder()) : asked;
    if (!destination.startsWith("/") || path.normalize(destination) !== destination || /[\x00-\x1f\x7f]/u.test(destination) || !extensions.includes(extensionOf(destination))) {
      throw contractError("DOCUMENT_SAVE_PATH_INVALID", `Save As needs an absolute path that ends in ${extensions.join(" or ")}`);
    }
    return destination;
  }

  async _saveForCommand(tab, destination, options) {
    let saved;
    const { writes = 0 } = tab;
    try {
      saved = await this._saveTab(tab, destination, { ...options, throwOnError: true });
    } catch (error) {
      throw contractError(error?.code || "DOCUMENT_SAVE_FAILED", this.documentFiles.explain(error, destination));
    }
    if (!saved && (tab.writes || 0) > writes) throw contractError("DOCUMENT_CHANGED_WHILE_SAVING", `${destination} was saved, but the document was changed meanwhile, and that is not in the file yet. Save again`);
    if (!saved) throw contractError("DOCUMENT_SAVE_FAILED", this._conflicts.has(tab.id) ? "The file changed on disk since it was opened; the person must choose Reload or Keep Mine in Office" : "The document was not saved");
    return { tabId: tab.id, path: destination, sha256: tab.lastSavedDigest, ...tab.lastSave };
  }

  async verifySavedDocument(_value, result) {
    const tab = this.currentTab;
    const onDisk = await this.rpc("FileManagerRpc.getFileDigest", { filePath: result?.path }).catch(() => null);
    return { passed: Boolean(result?.sha256 && tab?.id === result.tabId && tab.path === result.path && tab.dirty === false && onDisk?.sha256 === result.sha256), fileSha256: onDisk?.sha256 || null };
  }

  // 2026-12-10 showcase b2: "write a one-page summary as a Word document" was built by hand with
  // python through the shell (four approvals). One step makes it: a new Writer tab with the text,
  // saved as a new .docx (never over a file already there) and left open in Office.
  makeWriterDocx = command({
    id: "office.writer.make-docx", destinations: { text: "none" }, risk: "local-write", loses: { onConflict: "replace" }, paths: { path: "write" },
    description: "Make a new Word document (.docx) in one step from {path, text}: path ends in .docx and is in the person's home, e.g. ~/Documents/Launch summary.docx; in text, lines starting \"# \" are headings, other lines paragraphs. It is saved and shown open in Office; a file already at that path is kept unless onConflict is 'replace', which needs the person's yes.",
    intents: ["write a word document", "make a docx", "save this as a word document", "create a document in office", "write a one-page summary as a word document", "make a report document"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["path","text"],"properties":{
      "path": {"type":"string","maxLength":4096},
      "text": {"type":"string","maxLength":16384},
      "onConflict": {"type":"string","enum":["refuse","replace"]}}},
    verify(value, result) { return this.verifyWriterSavedDocx(value, result); }
  }, async function ({ path: asked, text, onConflict = "refuse" }) {
        // 2026-12-10 default b2: "~/Documents/Launch summary.docx" was refused as not absolute, the
        // model then guessed /home/user/..., and every try failed "a file may already be at that
        // path" (the folder could not be made). "~" is the person's home; a failure says why.
        const home = /^~(?=$|\/)/u.test(String(asked)) ? await this.homeFolder() : null;
        const destinationPath = home ? String(asked).replace(/^~/u, home) : asked;
        if (!validDocxPath(destinationPath)) throw Object.assign(new Error("A new document needs a .docx path in the person's home, e.g. ~/Documents/Summary.docx"), { code: "DOCUMENT_SAVE_PATH_INVALID" });
        WriterEngineAdapter.checkDocumentText(text);
        // The tab starts with the text: remounting a just-mounted blank editor breaks it
        // (2026-12-10 test VM: "docView.matchesNode" on the torn-down view, then no DOCX from export).
        const tab = this.newUntitledTab("writer", { initialText: text });
        try {
          const adapter = await this._editorOf(tab, (a) => a instanceof WriterEngineAdapter && a.canExportDocx());
          if (this.currentTab?.id !== tab.id) this.selectTab(tab.id);
          const documentVersion = adapter.documentVersion;
          let saved = false;
          try {
            saved = await this.saveWriterDocxToPath(tab, destinationPath, true, { createOnly: onConflict !== "replace", throwOnError: true });
          } catch (error) {
            throw await this.saveFailure(error, destinationPath);
          }
          if (!saved) throw tab.writes ? contractError("DOCUMENT_CHANGED_WHILE_SAVING", `${destinationPath} was saved, but the document was changed meanwhile, and that is not in the file yet. Save again`)
            : contractError("DOCUMENT_SAVE_FAILED", "The document was not saved");
          return { tabId: tab.id, path: destinationPath, documentVersion, sha256: tab.lastSavedDigest };
        } catch (error) {
          // A refused or failed one leaves nothing behind: the tab it opened closes (unsaved, no prompt).
          if (!tab.writes && this.documentTabs.includes(tab)) { tab.dirty = false; await this.closeTab(tab.id).catch(() => {}); }
          throw error;
        }
      });

  /** The editor of a tab that was just opened, once it can be used. */
  async _editorOf(tab, isReady) {
    for (let tries = 0; tries < 150; tries += 1) {
      if (this._officeDisposed || !this.documentTabs.includes(tab)) break;
      const adapter = this.tabAdapters.get(tab.id);
      if (adapter && isReady(adapter)) return adapter;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw contractError("DOCUMENT_NOT_READY", "The new document did not become ready");
  }

  /** The person's home folder (FileManagerRpc.getUserDirectories), asked once. */
  async homeFolder() {
    if (!this._homeFolder) {
      const dirs = await this.rpc("FileManagerRpc.getUserDirectories", {}).catch(() => null);
      if (typeof dirs?.home !== "string" || !dirs.home.startsWith("/")) throw Object.assign(new Error("The home folder is not known here; give the full path"), { code: "DOCUMENT_SAVE_PATH_INVALID" });
      this._homeFolder = dirs.home.replace(/\/+$/u, "");
      this._documentsFolder = typeof dirs.documents === "string" && dirs.documents.startsWith("/") ? dirs.documents.replace(/\/+$/u, "") : this._homeFolder;
    }
    return this._homeFolder;
  }

  /** Why a new document could not be saved, in words that say what to do (the save's own code). */
  async saveFailure(error, destinationPath) {
    const code = String(error?.code || error?.data?.code || "");
    const message = String(error?.message || "");
    const named = (wanted, words) => code === wanted || words.test(message);
    if (named("FILE_EXISTS", /already exists/iu)) {
      return Object.assign(new Error(`A file is already at ${destinationPath}; it was not replaced. Save the new document under another name, or pass onConflict: "replace" once the person agreed to replace it.`), { code: "DOCUMENT_EXISTS" });
    }
    if (named("PARENT_NOT_WRITABLE", /cannot be written/iu) || named("PARENT_NOT_DIRECTORY", /is a file, not a folder/iu) || named("READ_ONLY_FILESYSTEM", /read-only/iu)) {
      const home = await this.homeFolder().catch(() => null);
      const documents = this._documentsFolder || home;   // the person's Documents folder from the shared resolver (user folders U2)
      return Object.assign(new Error(`${path.dirname(destinationPath)} cannot be written.${home ? ` The person's home is ${home}: save it there, e.g. ${path.join(documents, path.basename(destinationPath))}.` : ""}`), { code: "DOCUMENT_SAVE_PATH_INVALID" });
    }
    return Object.assign(new Error(`The document could not be saved (${message || code || "unknown error"})`), { code: "DOCUMENT_SAVE_FAILED" });
  }

  saveWriterDocxAs = command({
    id: "office.writer.save-docx-as", risk: "local-write", description: "Save selected Writer document to explicit DOCX path. A file already there is never replaced (office.document.save-as can, with onConflict).",
    inputSchema: {"type":"string","maxLength":4096},
    enabled() { return Boolean(this.activeWriterAdapter()?.canExportDocx()); },
    verify(value, result) { return this.verifyWriterSavedDocx(value, result); }
  }, async function (destinationPath) {
        if (!validDocxPath(destinationPath)) {
          throw Object.assign(new Error("Save As requires a canonical absolute .docx path"), { code: "DOCUMENT_SAVE_PATH_INVALID" });
        }
        const adapter = this.activeWriterAdapter();
        const tab = this.currentTab;
        if (!adapter || !tab) throw Object.assign(new Error("Selected Writer tab is not ready"), { code: "DOCUMENT_SAVE_NOT_READY" });
        const documentVersion = adapter.documentVersion;
        return { ...await this._saveForCommand(tab, destinationPath, { bindPath: true, createOnly: destinationPath !== tab.path }), documentVersion };
      });

  async initialize() {
    this.createShell();
    this.setWindowTitle(this.t("Office"));

    const workspaceRoot = this.el("div", "oof-workspace-root");
    this.workspaceHost.appendChild(workspaceRoot);

    // "changed on disk" bar (shared with every editing app) for an outside change while this tab has unsaved edits
    this.changeBar = createChangeBar(document);
    workspaceRoot.appendChild(this.changeBar.element);

    this.canvasHost = this.el("div", "oof-canvas-host");
    workspaceRoot.appendChild(this.canvasHost);

    this._updateMenu();
    this._startLiveDocuments();
    this._offFormats = watchSessionFormats({ rpc: (method, params) => this.rpc(method, params), socket: this.appClient?.rpcClient?.socket });   // the currency of the region

    let stored = [];
    try { stored = JSON.parse(localStorage.getItem(this.config.localStorageKey))?.tabs || []; } catch { /* nothing stored */ }
    await this.recovery.start(stored);   // before a file opens: its unsaved work may be waiting
    await super.initialize();
    await this._openRecovered();
    this.registerHotkey("office-print", { key: "p", ctrlKey: true }, this.t("Print…"), () => void this.printActiveDocument());

    // Hook + button directly to creating an in-tab picker tab
    this.enableAddTab(() => {
      this.newUntitledTab("picker");
    });
    this._officeLoaded = true; this._notifyOfficeState();
  }

  _updateMenu() {
    const tab = this.currentTab;
    const isDocActive = Boolean(tab && tab.docType !== "picker" && this.tabAdapters.has(tab.id));   // a file that is not shown has nothing to save or print
    const canSave = isDocActive && saveAsExtensions(tab).length > 0;

    this.setMenuModel([
      {
        type: "submenu",
        labelKey: "New",
        icon: "file-earmark-plus",
        children: [
          { id: "office.writer.new", labelKey: "Document (.docx)", icon: "file-earmark-text", action: () => this.createWriter({}) },
          { id: "office.sheets.new", labelKey: "Spreadsheet (.xlsx)", icon: "file-earmark-spreadsheet", action: () => this.createSheet({}) }
        ]
      },
      { labelKey: "Open File…", icon: "folder", hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Open PDF…", icon: "file-earmark-pdf", action: () => this.openPdfSelector() },
      { type: "separator" },
      { labelKey: "Save", icon: "save", hint: "Ctrl+S", disabled: !canSave, action: () => this.saveActiveFile() },
      { labelKey: "Save As…", icon: "save2", hint: "F12", disabled: !canSave, action: () => this.saveActiveFileAs() },
      { labelKey: "Export as PDF…", icon: "file-earmark-pdf", disabled: !isDocActive || this.currentTab?.docType === "pdf", action: () => this.exportActiveDocumentAsPdf() },
      { labelKey: "Print…", icon: "printer", hint: "Ctrl+P", disabled: !isDocActive, action: () => this.printActiveDocument() },
      { type: "separator" },
      { labelKey: "Undo", icon: "arrow-counterclockwise", hint: "Ctrl+Z", disabled: !isDocActive, action: () => this.triggerUndo() },
      { labelKey: "Redo", icon: "arrow-clockwise", hint: "Ctrl+Y", disabled: !isDocActive, action: () => this.triggerRedo() },
      { type: "separator" },
      { labelKey: "Close Tab", icon: "x-lg", hint: "Ctrl+W", disabled: !tab, action: () => this.closeTab(this.activeTabId) },
      { labelKey: "Close Window", icon: "power", hint: "Ctrl+Q", action: () => window.AppMageWindow?.control("close") }
    ]);
    this._notifyOfficeState();
  }

  _newTitle(type) { return newTitle(text => this.t(text), type); }

  onLanguageChanged(language, dir) {
    for (const tab of this.documentTabs || []) if (tab.docType === "picker" && !tab.path) tab.title = this._newTitle("picker");
    super.onLanguageChanged(language, dir);
    this._renderTabStrip();
  }

  newUntitledTab(docType = "picker", { initialText, template, sheet } = {}) {
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: this._newTitle(docType),
      content: null,
      originalContent: null,
      docType,
      mode: "office",
      dirty: false,
      ...(docType === "writer" && typeof initialText === "string" ? { initialText } : {})
    };
    if (template) this._fillFrom(tab, template);
    if (sheet) tab.start = { sheet };

    this.documentTabs.push(tab);
    this.selectTab(tab.id);
    this.scheduleSaveTabsState();
    this._updateMenu();
    return tab;
  }

  async loadFile(filePath) {
    if (!filePath) return;
    const cleanPath = String(filePath).trim();

    const existing = this.documentTabs.find(t => t.path === cleanPath);
    if (existing) {
      this.selectTab(existing.id);
      if (existing.unopened) { existing.handOn = true; this._showUnopened(existing, this.tabContainers.get(existing.id), { code: existing.unopened }); }   // the app for it can be here by now
      return;
    }

    const docType = formatOf(cleanPath).type;
    const fileName = path.basename(cleanPath);

    // If active tab is an unused "New Tab" picker, reuse it!
    const active = this.currentTab;
    let targetTab = null;

    if (active && active.docType === "picker" && !active.path && !active.dirty) {
      active.path = cleanPath;
      active.title = fileName;
      active.docType = docType;
      targetTab = active;
    } else {
      targetTab = {
        id: `doc-${crypto.randomUUID()}`,
        path: cleanPath,
        title: fileName,
        content: null,
        originalContent: null,
        docType,
        mode: "office",
        dirty: false
      };
      this.documentTabs.push(targetTab);
    }

    targetTab.handOn = true;   // opened by the person just now, not brought back at the start
    if (targetTab === active) { this._renderTabStrip(); this.mountEditor(); }   // selecting the tab that is already in front mounts nothing
    else this.selectTab(targetTab.id);
    this.scheduleSaveTabsState();
    this._updateMenu();
  }

  /** The files that were open; a document an earlier window left unsaved comes back with that work. */
  async restoreTabsState() {
    await super.restoreTabsState();
    for (const tab of this.documentTabs) {
      tab.content = tab.originalContent = null;   // the file itself holds it; a copy of every open file would fill the storage
      tab.recovery ||= this.recovery.take(tab);
      this._settleKind(tab);
      if (tab.recovery) this.markTabDirty(tab, true);
      else if (!tab.path) tab.dirty = false;   // only its name was kept
    }
  }

  /** What a tab is. The saved list doesn't hold it, and a tab brought back is asked for it before anybody shows it. */
  _settleKind(tab) {
    // A tab with a file shows that file, never the start page; a restored tab without one is what its title says.
    if (tab.path && (!tab.docType || tab.docType === "picker")) tab.docType = formatOf(tab.path).type;
    // An earlier version could leave a chosen file under the name of a new document.
    if (tab.path && Object.values(NEW_TITLES).includes(tab.title) && tab.title !== path.basename(tab.path)) { tab.title = path.basename(tab.path); this._renderTabStrip(); }
    if (!tab.docType) tab.docType = tab.recovery?.docType || Object.keys(NEW_TITLES).find(type => [NEW_TITLES[type], this._newTitle(type)].includes(tab.title)) || "picker";
    // An earlier version could make new presentations, which it could never save.
    if (!tab.path && !(tab.docType in NEW_TITLES)) tab.docType = "picker";
    if (tab.docType === "picker" && !tab.path && tab.title !== this._newTitle("picker")) { tab.title = this._newTitle("picker"); this._renderTabStrip(); }
  }

  /** Unsaved work of an earlier window that has no tab yet gets one. */
  async _openRecovered() {
    const start = this.documentTabs.length === 1 && this.currentTab?.docType === "picker" && !this.currentTab.path ? this.currentTab : null;
    for (const { path: filePath, title, docType } of [...this.recovery.found]) {
      const tab = { id: `doc-${crypto.randomUUID()}`, path: filePath, title, content: null, originalContent: null, docType, mode: "office", dirty: true };
      tab.recovery = this.recovery.take(tab);
      this.documentTabs.push(tab);
    }
    const kept = this.documentTabs.find(tab => tab.recovery);
    if (kept && !this.launchIntent?.file) this.selectTab(kept.id);   // what needs a decision is shown first
    if (start && kept) await this.closeTab(start.id);
    if (kept) this._renderTabStrip();
  }

  async _mountEditor(tab) {
    for (const [id, other] of this.tabAdapters) if (id !== tab?.id) other.presentation?.stop();   // its page would cover this tab
    if (!tab) {
      this._updateMenu();
      return;
    }
    this._refreshChangeBar();

    let container = this.tabContainers.get(tab.id);
    if (!container) {
      container = this.el("div", "oof-tab-container");
      this.canvasHost.appendChild(container);
      this.tabContainers.set(tab.id, container);
    }

    // Toggle container display
    for (const [id, c] of this.tabContainers.entries()) {
      c.style.display = (id === tab.id ? "flex" : "none");
    }

    this._settleKind(tab);

    // If tab is in "picker" mode and has no file path, mount the in-tab selector surface
    if (tab.docType === "picker" && !tab.path) {
      if (this.tabAdapters.has(tab.id)) {
        try { this.tabAdapters.get(tab.id).destroy(); } catch {}
        this.tabAdapters.delete(tab.id);
      }
      this.renderInTabPicker(tab, container);
      this._updateMenu();
      return;
    }

    const adapter = this.tabAdapters.get(tab.id);
    if (adapter) adapter.onActivate?.();
    else if (!tab.unopened) await this._openInTab(tab, container);

    this._updateMenu();
  }

  /** The tab's file (or a blank new document) in the editor of its kind, or a page that says why it cannot be shown. */
  async _openInTab(tab, container) {
    const { docType } = tab;
    const Adapter = { sheets: SheetsEngineAdapter, pdf: PdfEngineAdapter }[docType] || WriterEngineAdapter;
    const format = tab.path ? formatOf(tab.path) : null;
    const kept = tab.recovery ||= this.recovery.take(tab);
    if (format && !format.opens) { this._showUnopened(tab, container, contractError("DOCUMENT_UNSUPPORTED", "Office does not read this format")); return; }
    container.replaceChildren(); // clear any previous picker surface
    const adapter = new Adapter(tab, this);
    this.tabAdapters.set(tab.id, adapter);
    const ownsAdapter = () => !this._officeDisposed && this.tabAdapters.get(tab.id) === adapter && this.documentTabs.includes(tab);
    tab.saveAsOnly = null;
    tab.noteHidden = false;
    tab.dirty = Boolean(kept);   // without a recovery copy, what is on screen now is the file, or a blank document
    try {
      await adapter.mount(container);
      if (!ownsAdapter()) return;
      if (kept) { await this._openKept(tab, adapter, kept, ownsAdapter); return; }
      if (!tab.path) {
        const { initialText, start } = tab;
        delete tab.initialText;
        delete tab.start;
        await adapter.createNew(start?.sheet ?? start?.text ?? initialText);
        return;
      }
      const file = await this.documentFiles.read(tab.path);
      if (!ownsAdapter()) return;
      if (!file.bytes.length && !format.text) throw contractError("DOCUMENT_EMPTY", "The file has no content");
      tab.content = null;   // the editor holds the document from here on
      this._diskBaseline.set(tab.path, file.base64);
      await adapter.openFile({ ...file, filePath: tab.path, format });
      if (!ownsAdapter()) return;
      tab.saveAsOnly = !format.writes ? "format" : !file.writable ? "permission" : adapter.saveAsOnly || null;
      this._renderTabStrip();
      this._refreshChangeBar();
    } catch (error) {
      if (!ownsAdapter()) return;
      this.log.error("Office could not open a file", { code: error?.code, message: error?.message });
      if (kept) this._openWithoutCopy(tab); else this._showUnopened(tab, container, error);
    }
  }

  /** Opens the unsaved work of an earlier window: it stays unsaved, and the file is compared as after a normal opening. */
  async _openKept(tab, adapter, kept, ownsAdapter) {
    let unread = false;   // the file is there but can't be read now: what it holds is unknown
    const disk = tab.path ? await this.documentFiles.read(tab.path).catch(async () => { unread = await this.documentFiles.info(tab.path).then(Boolean, () => true); return null; }) : null;
    if (!ownsAdapter()) return;
    tab.content = null;
    if (disk) this._diskBaseline.set(tab.path, disk.base64);
    // what the file loses can only be seen in the file itself: a copy without the finding is compared with it
    // (an empty file holds nothing that could be lost: then the copy is compared with what Office would write)
    const sameKind = disk?.bytes.length > 0 && formatOf(tab.path).writes && extensionOf(tab.path) === kept.extension;
    Object.assign(adapter, { openedUnsaved: true, keptLosses: unread && !kept.losses?.length ? UNCHECKED.losses : kept.losses || (disk ? null : []), keptOriginal: sameKind ? disk.bytes : null });
    await adapter.openFile({ bytes: kept.bytes, filePath: tab.path, format: formatOf(`copy${kept.extension}`) });
    if (!ownsAdapter()) return;
    if (kept.encoding && adapter.textFile) Object.assign(adapter.textFile, kept.encoding);
    if (tab.path) tab.saveAsOnly = !formatOf(tab.path).writes ? "format" : disk && !disk.writable ? "permission" : adapter.saveAsOnly || null;
    Object.assign(tab, { recovered: kept.reason, acceptedLoss: kept.acceptedLoss || undefined, keepOther: Boolean(kept.keepOther) });
    if (disk && kept.baseline && kept.baseline !== await digestBytes(disk.bytes)) {
      this._pendingDisk = { ...(this._pendingDisk || {}), [tab.id]: disk.base64 };
      this._conflicts.add(tab.id);
    }
    this.markTabDirty(tab, true);
    this._renderTabStrip();
    this._refreshChangeBar();
  }

  /** The recovery copy cannot be opened now: it is kept for the next start, and the tab shows the file itself. */
  _openWithoutCopy(tab) {
    const unopened = tab.recovery;
    void this.recovery.setAside(unopened).then(copy => { tab.copyAside = copy; }, error => this.log.error("An unsaved copy that did not open could not be set aside; it stays where it is", { message: error?.message })).finally(() => this._refreshChangeBar());
    delete tab.recovery;
    delete tab.recovered;
    try { this.tabAdapters.get(tab.id)?.destroy(); } catch { /* it never got ready */ }
    this.tabAdapters.delete(tab.id);
    tab.dirty = false;
    if (this.currentTab === tab) this.mountEditor();
    this._renderTabStrip();
  }

  /** The editor found out by itself, after it was opened, that the file cannot be shown. */
  documentUnopened(adapter, error) {
    const tab = this.documentTabs.find(item => this.tabAdapters.get(item.id) === adapter);
    if (tab?.recovery) this._openWithoutCopy(tab);
    else if (tab) this._showUnopened(tab, this.tabContainers.get(tab.id), error);
  }

  /** Something the bar above the document tells may be different now. */
  documentNoteChanged() { this._refreshChangeBar(); }

  /** The editor found out that it cannot write this file back as it was. */
  documentSaveAsOnly(adapter, reason) {
    const tab = this.documentTabs.find(item => this.tabAdapters.get(item.id) === adapter);
    adapter.saveAsOnly = reason;
    if (!tab?.path || tab.saveAsOnly) return;
    tab.saveAsOnly = reason;
    this._refreshChangeBar();
  }

  _showUnopened(tab, container, error) {
    try { this.tabAdapters.get(tab.id)?.destroy(); } catch { /* it never got ready */ }
    this.tabAdapters.delete(tab.id);
    tab.unopened = error?.code || "DOCUMENT_DAMAGED";
    tab.dirty = false;
    const page = this.el("div", "oof-picker-surface oof-unopened");
    page.setAttribute("role", "alert");
    const icon = this.el("i", "bi bi-file-earmark-x oof-unopened-icon");
    icon.setAttribute("aria-hidden", "true");
    const header = this.el("div", "oof-picker-header");
    header.append(icon, this.el("div", "oof-picker-title", this.t("“{name}” can't be shown", { name: tab.title || path.basename(tab.path || "") })),
      this.el("div", "oof-picker-subtitle", this.documentFiles.explainUnopened(error, tab.path)),
      this.el("div", "oof-picker-subtitle", this.t("The file was not changed.")));
    const actions = this.el("div", "oof-unopened-actions");
    const button = (label, run, primary) => { const item = this.el("button", "oof-unopened-button", label); item.type = "button"; if (primary) item.dataset.primary = "true"; item.addEventListener("click", run); actions.append(item); };
    button(this.t("Open With…"), () => this.openActiveFileWith({}), true);
    button(this.t("Close Tab"), () => this.closeTab(tab.id));
    page.append(header, actions);
    container?.replaceChildren(page);
    const format = tab.path ? formatOf(tab.path) : null;
    if (format && MAYBE_ELSEWHERE.includes(tab.unopened) && (!format.text || !format.named)) void this._offerElsewhere(tab, page, header, actions, !format.opens);
    this._renderTabStrip();
    this._refreshChangeBar();
    this._updateMenu();
  }

  /** Who else can show the file: an app on this computer, or one from App Center. */
  async _findElsewhere(tab) {
    const found = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: tab.path, exceptAppId: "org.appmage.Office" });
    const apps = (found?.apps || []).filter(({ id }) => id !== "org.appmage.Office" && (!formatOf(tab.path).opens || !id.startsWith("org.appmage.")));
    const app = apps.find(({ id }) => id === found.defaultAppId) || apps[0], get = found?.suggestedApp;
    return app ? { app: { id: app.id, name: app.name } } : get ? { get: { id: get.id, name: get.name, provider: get.provider }, tab: get.tab } : null;
  }

  async _offerElsewhere(tab, page, header, actions, handsOn) {
    const opening = tab.handOn && handsOn;
    delete tab.handOn;
    try { tab.elsewhere = await this._findElsewhere(tab); }
    catch (error) { this.log.warn("The other apps for a file could not be read", { code: error?.code, message: error?.message }); return; }
    if (this._officeDisposed || !this.documentTabs.includes(tab) || !tab.unopened) return;
    this._notifyOfficeState();
    if (!tab.elsewhere) return;
    if (opening && tab.elsewhere.app) {
      try { await this._openElsewhere(tab); await this.closeTab(tab.id); return; }
      catch (error) { this.log.warn("The other app did not open the file", { app: tab.elsewhere.app.id, message: error?.message }); }
    }
    const { app, get } = tab.elsewhere;
    if (get) header.append(this.el("div", "oof-picker-subtitle", `${this.t(handsOn ? "{app} can open it. You get it in App Center." : "{app} may be able to open it. You get it in App Center.", { app: get.name })} ${this.t("App Center shows its size first. Nothing is downloaded until you choose Install. Then open the file again.")}`));
    const button = this.el("button", "oof-unopened-button", app ? this.t("Open in {app}", { app: app.name }) : this.t("Get {app}", { app: get.name }));
    button.type = "button";
    button.dataset.primary = "true";
    button.addEventListener("click", () => void this._showElsewhere(tab));
    for (const item of actions.children) delete item.dataset.primary;
    actions.replaceChildren(button, ...actions.children);
  }

  /** The button's way there: a failure is said. */
  _showElsewhere(tab) {
    return this._openElsewhere(tab).catch(error => {
      this.log.warn("The other app did not open", { message: error?.message });
      return this._alert(this.t("The app did not open. Try again, or use Open With…"));
    });
  }

  /** Opens the file in the app that can show it, or shows that app in App Center. Read again first: it can be installed by now. */
  async _openElsewhere(tab) {
    const other = tab.elsewhere = await this._findElsewhere(tab);
    if (!other) throw contractError("TARGET_NOT_FOUND", "No app for this file is known");
    const launched = await this.rpc("DesktopAppRegistryRpc.launchApp", other.app ? { id: other.app.id, filePath: tab.path } : { id: "org.appmage.AppCenter", tab: other.tab });
    if (launched?.success === false) throw contractError("LAUNCH_FAILED", String(launched.error || "The app did not start").slice(0, 200));
    return other.app ? { opened: true, app: other.app, path: tab.path } : { opened: false, shownInAppCenter: other.get, path: tab.path };
  }

  renderInTabPicker(tab, container) {
    container.replaceChildren();

    const picker = this.el("div", "oof-picker-surface");
    picker.innerHTML = `
      <div class="oof-picker-header">
        <div class="oof-picker-title">${this.t("Create or Open Document")}</div>
        <div class="oof-picker-subtitle">${this.t("Select a format, start from a template, or open an existing file.")}</div>
      </div>

      <!-- Quick Start Section -->
      <div class="oof-picker-section">
        <div class="oof-picker-section-title">${this.t("Start New")}</div>
        <div class="oof-picker-cards-grid">
          <button class="oof-picker-card doc" data-type="writer">
            <i class="bi bi-file-earmark-text-fill oof-picker-card-icon"></i>
            <div class="oof-picker-card-name">${this.t("Document")}</div>
            <div class="oof-picker-card-desc">${this.t("Word documents and plain text")}</div>
          </button>
          <button class="oof-picker-card sheet" data-type="sheets">
            <i class="bi bi-file-earmark-spreadsheet-fill oof-picker-card-icon"></i>
            <div class="oof-picker-card-name">${this.t("Spreadsheet")}</div>
            <div class="oof-picker-card-desc">${this.t("XLSX, ODS, CSV with formulas & grid")}</div>
          </button>
          <button class="oof-picker-card pdf" data-type="pdf">
            <i class="bi bi-file-earmark-pdf-fill oof-picker-card-icon"></i>
            <div class="oof-picker-card-name">${this.t("PDF Document")}</div>
            <div class="oof-picker-card-desc">${this.t("Read, view, and annotate PDF files")}</div>
          </button>
          <button class="oof-picker-card open" data-type="open">
            <i class="bi bi-folder2-open oof-picker-card-icon"></i>
            <div class="oof-picker-card-name">${this.t("Open File…")}</div>
            <div class="oof-picker-card-desc">${this.t("Browse local storage")}</div>
          </button>
        </div>
      </div>

      <!-- Templates Section -->
      <div class="oof-picker-section">
        <div class="oof-picker-section-title">${this.t("Popular Templates")}</div>
        <div class="oof-template-grid">
${Object.entries(OFFICE_TEMPLATES).map(([id, { docType, icon, title }]) => `
          <button type="button" class="oof-template-card ${docType === "writer" ? "doc" : "sheet"}" data-template="${escapeHtml(id)}">
            <span class="oof-template-preview"><i class="bi bi-${escapeHtml(icon)}"></i></span>
            <span class="oof-template-info">
              <span class="oof-template-title">${escapeHtml(this.t(title))}</span>
              <span class="oof-template-type">${escapeHtml(this.t(docType === "writer" ? "Document" : "Spreadsheet"))}</span>
            </span>
          </button>`).join("")}
          </div>
        </div>
      </div>
    `;

    // Bind Quick Start buttons
    picker.querySelectorAll(".oof-picker-card").forEach(btn => {
      btn.addEventListener("click", () => {
        const type = btn.dataset.type;
        if (type === "open") {
          this.openFileSelector();
        } else if (type === "pdf") {
          this.openPdfSelector();
        } else {
          this.transformPickerTabToDoc(tab, type);
        }
      });
    });

    // Bind Template cards
    picker.querySelectorAll(".oof-template-card").forEach(btn => {
      btn.addEventListener("click", () => {
        this.transformPickerTabToDoc(tab, OFFICE_TEMPLATES[btn.dataset.template].docType, btn.dataset.template);
      });
    });

    container.appendChild(picker);
  }

  transformPickerTabToDoc(tab, docType, template = null) {
    if (tab.path) return;   // a file was chosen meanwhile: a new document must never be tied to it
    tab.docType = docType;
    tab.title = this._newTitle(docType in NEW_TITLES ? docType : "writer");
    if (template) this._fillFrom(tab, template);

    // Clear any previous adapter for this tab so it instantiates fresh
    if (this.tabAdapters.has(tab.id)) {
      try { this.tabAdapters.get(tab.id).destroy(); } catch {}
      this.tabAdapters.delete(tab.id);
    }

    this._renderTabStrip();
    this.mountEditor();
    this.scheduleSaveTabsState();
  }

  /** The tab's editor starts with the content of a template; the title says which. */
  _fillFrom(tab, id) {
    const { title, extension, make } = OFFICE_TEMPLATES[id];
    tab.title = `${this.t(title)}${extension}`;
    tab.start = make({ t: text => this.t(text), locale: document.documentElement?.lang });
  }

  /** Office's documents live in their editors, never as text in the tab: what a tab stores for a restart is only its file. */
  flushActiveEditorToTab() {
    const tab = this.currentTab;
    if (!tab) return;
    this.tabAdapters.get(tab.id)?.commitPending?.();   // a cell still being typed in counts as a change
    tab.content = null;
  }

  /** The document lives in its editor: every change counts (DocumentQuestion.js). */
  documentMark(tab) { return tab.changes || 0; }

  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab || tab.docType === "picker") return false;
    return tab.path ? this.saveFile(tab) : this.saveActiveFileAs();
  }

  /** Save a tab, in front or not. True only when the complete document is in its file. */
  async saveFile(tab, { notifyOnError = true } = {}) {
    if (!tab?.path) return false;
    if (tab.unopened) { if (notifyOnError) await this._alert(this.t("Office can't save this file.")); return false; }
    if (tab.saveAsOnly) {
      const answer = await this.showDialog("choice", this._saveAsOnlyReason(tab), { title: this.t("Save As…"), actions: [
        { id: "cancel", value: "cancel", label: this.t("Cancel") }, { id: "save-as", value: "save-as", label: this.t("Save As…"), primary: true }] });
      return answer === "save-as" ? this._saveTabAs(tab) : false;
    }
    return this._saveTab(tab, tab.path, { notifyOnError });
  }

  async saveActiveFileAs() {
    const tab = this.currentTab;
    if (!tab || tab.docType === "picker") return false;
    return this._saveTabAs(tab);
  }

  /** `copy`: the person comes from the question about losses; a name for the copy is offered. */
  async _saveTabAs(tab, { copy = false } = {}) {
    const { copyFormat } = tab;
    try { return await this._chooseAndSave(tab, copy, copyFormat); }
    finally { delete tab.toldLosses; delete tab.copyFormat; }
  }

  async _chooseAndSave(tab, copy, copyFormat) {
    const extensions = this.tabAdapters.has(tab.id) ? saveAsExtensions(tab) : [], first = copyFormat || extensions[0];
    if (!extensions.length) { await this._alert(this.t("Office can't save this file.")); return false; }
    const chosen = await this.showFileSelectorDialog?.("save-file", extensions, copy ? { suggestedName: this.t("{name} (copy)", { name: path.basename(tab.title || "", path.extname(tab.title || "")) }) + first } : tab.path ? {} : { suggestedName: tab.title });
    if (!chosen || !this.documentTabs.includes(tab)) return false;
    const extension = extensionOf(chosen);
    if (extension && !extensions.includes(extension) && extension in NOT_A_NAME_PART) {
      await this._alert(this.t("Office can't save this document as {extension}. Choose a name that ends in {formats}.", { extension, formats: extensions.join(", ") }));
      return false;
    }
    const complete = extensions.includes(extension) ? chosen : `${chosen}${first}`;
    // the picker asked about the name the person typed, not about the completed one: that one never replaces a file
    return this._saveTab(tab, complete, { bindPath: true, createOnly: complete !== chosen });
  }

  /** One save at a time for a tab; the next one starts from what is on screen then. A copy is chosen after that save has ended. */
  async _saveTab(tab, destination, options) {
    const done = await this._queueForTab(tab, () => this._writeTab(tab, destination, options));
    return done === AS_A_COPY ? this._saveTabAs(tab, { copy: true }) : done;
  }

  _queueForTab(tab, action) {
    const run = async () => action();
    tab.saving = (tab.saving || Promise.resolve()).then(run, run);
    const { saving } = tab;
    const done = () => { if (tab.saving === saving) delete tab.saving; };
    saving.then(done, done);
    return saving;
  }

  /**
   * The one place that writes a document's file. `onLoss` says what happens when the file would lose something: "ask" the
   * person, "refuse" (nobody is there to ask), or "replace" (the person agreed; the original is kept beside it).
   */
  async _writeTab(tab, destination, { bindPath = false, createOnly = false, throwOnError = false, notifyOnError = true, onLoss = throwOnError || !notifyOnError ? "refuse" : "ask" } = {}) {
    try {
      const adapter = this.tabAdapters.get(tab.id), extension = extensionOf(destination);
      if (bindPath && this.documentTabs.some(other => other !== tab && other.path === destination)) {
        throw Object.assign(contractError("DOCUMENT_OPEN_ELSEWHERE", "The destination is open in another tab"), { explained: this.t("This file is open in another tab. Close that tab first, or choose another name.") });
      }
      adapter?.commitPending?.();
      if (!adapter?.canSave?.(extension)) throw Object.assign(contractError("DOCUMENT_EXPORT_NOT_READY", "The document is not ready to be saved in this format"), { explained: this.t("The document is still opening. Wait a moment and save again.") });
      const inPlace = destination === tab.path, baseline = inPlace ? this._diskBaseline.get(destination) : undefined;
      const onDisk = async () => {
        if (baseline === undefined) {   // the file was not there or could not be read when the work was opened: nothing is written over what nobody has seen
          const unseen = inPlace && Boolean(await this.documentFiles.info(destination));
          if (unseen) await this._keepBoth(tab, destination);
          return { unchanged: !unseen, exists: unseen };
        }
        const disk = await this.documentFiles.isUnchanged(destination, baseline);
        if (!disk.unchanged) await this._keepBoth(tab, destination);
        return disk;
      };
      const disk = await onDisk();
      if (!disk.unchanged) return false;
      if (!tab.dirty && disk.exists) { tab.lastSavedDigest = await digestBytes(base64ToBytes(baseline)); tab.lastSave = {}; return true; }   // the file already holds this
      const take = () => this._exportSettled(tab, adapter, extension).catch(async error => {
        // The person typed something the file's old encoding has no place for: ask, as every editor does.
        if (error?.code !== "ENCODING_CANNOT_HOLD" || throwOnError || !notifyOnError) throw error;
        if (!await this.offerUtf8(tab, error)) return null;
        Object.assign(adapter.textFile, tab.textFormat);
        return this._exportSettled(tab, adapter, extension);
      });
      let exported = await take();
      if (!exported) return false;
      const loss = await this._lossOf(tab, adapter, extension, exported.bytes);
      const original = Boolean(loss) && (inPlace || await this._isOriginal(tab, destination));
      if (loss) {
        const answer = await this._lossAnswer(tab, loss, { original, onLoss });
        if (answer !== "write") return answer === "copy" ? AS_A_COPY : false;
        if (!(await onDisk()).unchanged) return false;   // the question may have been open for long
        if (adapter.documentVersion !== exported.version) exported = await take();
        if (!exported) return false;
      }
      const otherVersion = inPlace && Boolean(tab.keepOther);
      const keptOriginal = otherVersion || original && loss.losses ? await this._keepOriginal(tab, destination, otherVersion) : null;
      const { bytes, version } = exported;
      const oldPath = tab.path;
      const digest = await this.documentFiles.write(destination, bytes, { createOnly: createOnly || inPlace && baseline === undefined });
      if (!this.documentTabs.includes(tab)) return true;
      this._diskBaseline.set(destination, bytesToBase64(bytes));
      adapter.fileWritten?.(bytes, extension);
      tab.lastSave = { ...(loss ? { notKept: this._lossLines(loss) } : {}), ...(keptOriginal ? { keptOriginal } : {}) };
      this._forgetLosses(tab);
      Object.assign(tab, { keptOriginal, keptOther: otherVersion });
      if (inPlace || bindPath) delete tab.keepOther;
      const changedMeanwhile = adapter.documentVersion !== version;
      let reload = false;
      if (bindPath) {
        const converted = extensionOf(oldPath || `x${newDocumentExtension(tab.docType)}`) !== extension;
        Object.assign(tab, { path: destination, title: path.basename(destination) || "Document", saveAsOnly: null });
        reload = converted && !changedMeanwhile;
      }
      tab.writes = (tab.writes || 0) + 1;
      tab.lastSavedDigest = digest;
      tab.lastSavedVersion = version;
      this._conflicts.delete(tab.id);
      if (!changedMeanwhile) {   // else typed while the file was written: still unsaved
        this.markTabDirty(tab, false);
        delete tab.recovery;
        delete tab.recovered;
        void this.recovery.forget(tab);
      }
      try {   // the file is written: trouble with the screen must not be told as a failed save
        if (reload) this._reloadTab(tab, bytesToBase64(bytes));   // go on in the new file, as it was written
        if (bindPath) { this._renderTabStrip(); this._updateMenu(); }
        this._refreshChangeBar();
      } catch (error) { this.log.error("Office could not refresh after a save", { message: error?.message }); }
      return !changedMeanwhile;
    } catch (error) {
      this.log.error("Office save failed", { code: error?.code, message: error?.message });
      if (throwOnError) throw error;
      if (notifyOnError) await this._alert(this.documentFiles.explain(error, destination));
      return false;
    }
  }

  /** The document as bytes of one moment: taken again when something was typed while it was being made. */
  async _exportSettled(tab, adapter, extension) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const version = adapter.documentVersion;
      const bytes = await adapter.exportBytes(extension);
      if (adapter.documentVersion === version && this.tabAdapters.get(tab.id) === adapter) return { bytes, version };
    }
    throw contractError("DOCUMENT_CHANGING", "The document kept changing while it was saved");
  }

  /** What this save would lose; null when it is nothing. An editor that can't tell counts as one that loses something. */
  async _lossOf(tab, adapter, extension, bytes) {
    let loss;
    try { loss = adapter.lossesIn ? await adapter.lossesIn(extension, bytes) : UNCHECKED; }
    catch (error) {
      this.log.warn("What a save would lose could not be found out", { message: error?.message });
      loss = UNCHECKED;
    }
    return !loss || loss.losses?.length === 0 || (loss.id && loss.id === tab.acceptedLoss) ? null : loss;
  }

  _lossLines(loss) { return loss.losses ? lossLines(loss.losses, (text, values) => this.t(text, values)) : [loss.message]; }

  /** The losses in one sentence. */
  _lossList(loss) { return new Intl.ListFormat(this.appClient?.tx?.currentLanguage || "en", { type: "conjunction" }).format(this._lossLines(loss)); }

  /** Does DESTINATION, chosen under another name, hold the very file this document came from? */
  async _isOriginal(tab, destination) {
    if (!tab.path) return false;
    const baseline = this._diskBaseline.get(tab.path);
    let there;
    try { there = await this.rpc("FileManagerRpc.getFileDigest", { filePath: destination }); }
    catch { return Boolean(await this.documentFiles.info(destination)); }   // there, and nobody can say what it is: taken for the original
    return baseline === undefined || !there?.sha256 || there.sha256 === await digestBytes(base64ToBytes(baseline));
  }

  /** What to do with a save that would lose something: "write", "copy" (the person chooses a new file) or null. Only these are a yes. */
  async _lossAnswer(tab, loss, { original, onLoss }) {
    const name = tab.title || path.basename(tab.path || "");
    if (onLoss !== "ask") {
      if (!original || onLoss === "replace") return "write";
      throw Object.assign(contractError("DOCUMENT_WOULD_LOSE_CONTENT", "Saving would lose content of the file"), {
        explained: `${loss.message || this.t("Office can't keep everything in “{name}”. The saved file would lose: {list}.", { name, list: this._lossList(loss) })} Nothing was written, and the changes are still open. Tell the person what would be lost. office.document.save-as saves a copy and leaves this file as it is; office.document.open-elsewhere opens it in an app that keeps everything, when office.state names one; office.document.save with onLoss "replace" replaces it, only after the person's yes and with this document: ${JSON.stringify(documentReference(this, tab))}.` });
    }
    const cancel = { id: "cancel", value: "cancel", label: this.t("Cancel") };
    const ask = (message, options) => this.showDialog("choice", message, { isDestructive: true, humanOnly: true, ...options });
    if (loss.message) {   // what the person added has no place in this format
      const answer = await ask(loss.message, { title: this.t("Save anyway?"), actions: [cancel,
        { id: "save", value: "write", label: this.t("Save Anyway"), tone: "danger" }, { id: "copy", value: "copy", label: this.t("Save As…"), primary: true }] });
      if (answer === "write") tab.acceptedLoss = loss.id;
      if (answer === "copy") tab.copyFormat = saveAsExtensions(tab).at(-1);
      return answer === "write" || answer === "copy" ? answer : null;
    }
    const items = this._lossLines(loss);
    if (!original) {
      if (tab.toldLosses) return "write";   // said a moment ago, in the question that led here
      const answer = await ask(this.t("Office can't keep everything in “{name}”. The copy will not have what is listed here. The original stays as it is.", { name }), { title: this.t("Save the copy?"), items, isDestructive: false,
        actions: [cancel, { id: "copy", value: "write", label: this.t("Save copy"), primary: true }] });
      return answer === "write" ? "write" : null;
    }
    const answer = await ask(this.t("Office can't keep everything in “{name}”. The saved file would lose what is listed here. Save a copy, and the original stays as it is. If you replace the original, Office first keeps it next to the new file.", { name }), { title: this.t("Save as a copy?"), items, actions: [cancel,
      { id: "replace", value: "write", label: this.t("Replace the Original"), tone: "danger" }, { id: "copy", value: "copy", label: this.t("Save as a Copy…"), primary: true }] });
    if (answer === "copy") tab.toldLosses = true;
    return answer === "write" || answer === "copy" ? answer : null;
  }

  /** The untouched file under a new name beside the one that is about to be replaced; answers its path. Without it nothing is replaced. */
  async _keepOriginal(tab, destination, otherVersion) {
    try {
      const baseline = this._diskBaseline.get(tab.path);
      if (baseline === undefined && !await this.documentFiles.info(destination)) return null;   // no file there
      const bytes = baseline === undefined ? (await this.documentFiles.read(destination)).bytes : base64ToBytes(baseline);
      return await this.documentFiles.keepBeside(destination, bytes, { otherVersion });
    } catch (error) {
      if (this.documentFiles.saysWhy(error)) throw error;
      throw Object.assign(contractError("ORIGINAL_NOT_KEPT", error?.message || "The original could not be kept"), { explained: this.t("“{name}” was not replaced, because Office could not keep the original next to it. Save a copy instead. Your changes are still open.", { name: path.basename(destination) }) });
    }
  }

  _forgetLosses(tab) {
    if (tab.losses && !tab.unopened && !this._cutText(tab)) delete tab.elsewhere;
    for (const key of ["losses", "lossHidden", "toldLosses", "copyFormat", "keptOriginal", "keptOther"]) delete tab[key];
  }

  /** The editor compared the opened file with what it would write: said above the document before the person works on it. */
  async documentWouldLose(adapter, losses) {
    const tab = this.documentTabs.find(item => this.tabAdapters.get(item.id) === adapter);
    if (!tab || !losses.length) return;
    tab.losses = losses;
    this._notifyOfficeState();
    this._refreshChangeBar();
    await this._lookElsewhere(tab, () => tab.losses === losses);
  }

  /** Looks for the app the bar offers beside its message; WANTED: is the message still there when the answer comes? */
  async _lookElsewhere(tab, wanted) {
    if (!tab.path) return;
    const found = await this._findElsewhere(tab).catch(error => { this.log.warn("The other apps for a file could not be read", { code: error?.code, message: error?.message }); return null; });
    if (!wanted() || !found) return;
    tab.elsewhere = found;
    this._notifyOfficeState();
    this._refreshChangeBar();
  }

  /**
   * Writer measured its pages: text outside the paper is said above the document, because nobody can see that it is there.
   * `same`: only whether that is known has changed, so the bar stays as it is.
   */
  async documentCutText(adapter, { same = false } = {}) {
    const tab = this.documentTabs.find(item => this.tabAdapters.get(item.id) === adapter);
    if (!tab) return;
    this._notifyOfficeState();
    if (same) return;
    this._refreshChangeBar();
    if (this._cutText(tab) && !tab.elsewhere) await this._lookElsewhere(tab, () => Boolean(this._cutText(tab)));
  }

  /** The last measurement when it found text outside the paper, else null. */
  _cutText(tab) {
    const cut = tab && this.tabAdapters.get(tab.id)?.lastCutText;
    return cut?.pages.length ? cut : null;
  }

  _cutTextState(tab, adapter) {
    if (!adapter?.cutText) return null;
    const { checked, pages, characters } = adapter.cutText, offer = pages.length ? tab.elsewhere : null;
    return { checked, pages: pages.slice(0, 50), pageCount: pages.length, characters, openIn: offer?.app || null, inAppCenter: offer?.get || null };
  }

  _cutTextWords({ pages }, name) {
    if (pages.length === 1) return this.t("On page {page} of “{name}”, some text runs off the paper. It is still in the file, but you can't see it here or in print.", { page: pages[0], name });
    return this.t("On {count} pages of “{name}” ({pages}), some text runs off the paper. It is still in the file, but you can't see it here or in print.", { count: pages.length, name, pages: `${pages.slice(0, 5).join(", ")}${pages.length > 5 ? "…" : ""}` });
  }

  /** The file changed on disk since it was opened (another window, another program): nothing is overwritten, the person chooses. */
  async _keepBoth(tab, filePath) {
    const content = await this.readDocumentFile(filePath, "base64");
    this._pendingDisk = { ...(this._pendingDisk || {}), [tab.id]: content };
    this._conflicts.add(tab.id);
    if (this.currentTab !== tab) this.selectTab(tab.id);
    this._refreshChangeBar();
  }

  /** The person's work replaces the version on the disk at the next save, which first puts that version beside the file. */
  _keepMine(tab) {
    const other = this._pendingDisk?.[tab.id];
    if (typeof other === "string") { this._diskBaseline.set(tab.path, other); tab.keepOther = true; }
    this._conflicts.delete(tab.id);
    this._refreshChangeBar();
  }

  _saveAsOnlyReason(tab) {
    const name = tab.title || path.basename(tab.path || ""), extension = extensionOf(tab.path), target = saveAsExtensions(tab).at(-1);
    if (tab.saveAsOnly === "permission") return this.t("You are not allowed to change “{name}”. Use Save As to keep your changes in a new file.", { name });
    if (tab.saveAsOnly === "signed") return this.t("“{name}” is signed. A change would break the signature, so your highlights and notes go into a copy, and the signed file stays as it is.", { name });
    if (tab.saveAsOnly === "content") return this.t("“{name}” has contents that Office can't write back unchanged. Use Save As to keep your changes in a new file.", { name });
    return this.t("Office can open {extension} files but not save them. Use Save As to keep your changes in a new {target} file; charts and some formatting may not come along.", { extension, target });
  }

  saveWriterDocxToPath(tab, destinationPath, bindPath = false, options = {}) {
    if (tab?.docType !== "writer") return Promise.resolve(false);
    return this._saveTab(tab, destinationPath, { bindPath, notifyOnError: false, ...options });
  }

  // ── Unsaved work (app-spec.md, "Closing never loses work") ──

  /** The changed tabs, and one with a cell still being typed in. */
  unsavedWork() {
    return (this.documentTabs || []).filter(tab => tab.dirty || this.tabAdapters?.get(tab.id)?.hasPending?.())
      .map(tab => ({ id: tab.id, title: tab.title, neverSaved: !tab.path }));
  }

  async saveUnsavedWork(item) {
    const tab = this.documentTabs.find(entry => entry.id === item.id), before = tab?.lastSavedDigest;
    if (await super.saveUnsavedWork(item)) return true;
    // Written, but something was typed meanwhile: that belongs in the file too.
    return Boolean(tab && tab.lastSavedDigest !== before) && super.saveUnsavedWork(item);
  }

  async closeTab(tabId) {
    this.tabAdapters.get(tabId)?.commitPending?.();   // a cell still being typed in is asked about too
    try { return await super.closeTab(tabId); } catch (error) { this.keepUnsavedWorkAgain(); throw error; }   // the tab may still be there
  }

  async closeTabUnattended(tabId) {
    this.tabAdapters.get(tabId)?.commitPending?.();   // what is still being typed counts as unsaved too
    return super.closeTabUnattended(tabId);
  }

  /** The person chose Don't Save for ITEMS. */
  async forgetUnsavedWork(items) {
    await super.forgetUnsavedWork(items);
    await this.recovery.giveUp(this.documentTabs.filter(tab => items.some(({ id }) => id === tab.id)));
  }

  /** The window stays open after all, for example after Cancel at a second question. */
  keepUnsavedWorkAgain() {
    super.keepUnsavedWorkAgain();
    void this.recovery.keepAgain();
  }

  /** The tab is really going: only now its editor goes too. */
  onDocumentTabClosed(tab) {
    try { this.tabAdapters.get(tab.id)?.destroy?.(); } catch (error) { this.log.warn("An editor did not close cleanly", { message: error?.message }); }
    this.tabAdapters.delete(tab.id);
    this.tabContainers.get(tab.id)?.remove();
    this.tabContainers.delete(tab.id);
    this._conflicts.delete(tab.id);
    void this.recovery.closed(tab);
    this._updateMenu();
  }

  openPdfSelector() {
    if (this.showFileSelectorDialog) {
      this.showFileSelectorDialog("open-file", [".pdf"]).then(p => {
        if (p) this.loadFile(p);
      });
    }
  }

  triggerUndo() {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.undo?.();
  }

  triggerRedo() {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.redo?.();
  }

  triggerFind() {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.find?.();
  }

  adjustZoom(delta) {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.adjustZoom?.(delta);
  }

  setZoom(val) {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.setZoom?.(val);
  }

  /** Opens the system's print window for the document on screen. A PDF file is made there, with its "Print to File". */
  async printActiveDocument({ throwOnError = false } = {}) {
    const tab = this.currentTab, adapter = this.tabAdapters.get(tab?.id);
    if (!adapter?.printable || this._preparingPrint) return false;
    this._preparingPrint = true;
    try {
      adapter.commitPending?.();
      const page = await adapter.printable();
      if (!page) throw Object.assign(contractError("DOCUMENT_EMPTY", "There is nothing to print"), { explained: this.t("There is nothing to print in this document.") });
      this._printPreview({ innerHTML: page.html }, page.css);
      return true;
    } catch (error) {
      this.log.warn("Office could not print", { code: error?.code, message: error?.message });
      if (throwOnError) throw error;
      await this._alert(error?.explained || (error?.code === "DOCUMENT_TOO_LARGE" ? this.t("This sheet has too many cells to print.") : this.t("Office could not prepare this document for printing. Try again when it has finished opening.")));
      return false;
    } finally { this._preparingPrint = false; }
  }

  async exportActiveDocumentAsPdf() {
    const go = await this.confirmDialog(this.t("The print window makes the PDF: choose “Print to File” there, with PDF as the format."), { title: this.t("Export as PDF"), confirmLabel: this.t("Continue") });
    return go ? this.printActiveDocument() : false;
  }

  /** Every file is read as bytes: an editor decides itself how to read them, and text keeps its encoding and line ends. */
  _isBinaryFile() { return true; }

  showPromptDialog(title, placeholder, defaultValue = "") {
    return new Promise((resolve) => {
      const overlay = this.el("div", "oof-modal-overlay");
      overlay.style.cssText = "position:fixed;inset:0;background:color-mix(in srgb, var(--os-scrim-color) 60%, transparent);z-index:9999;display:flex;align-items:center;justify-content:center;";
      
      const modal = this.el("div", "oof-modal-card");
      modal.style.cssText = "background:var(--os-surface-1, #181822);color:var(--os-text-primary, #ffffff);padding:20px;border-radius:var(--os-radius-sm);border:1px solid var(--os-border-color, rgba(128,128,128,0.2));width:360px;box-shadow:0 12px 40px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);display:flex;flex-direction:column;gap:12px;";

      const titleEl = this.el("div", "oof-modal-title", title);
      titleEl.style.fontWeight = "600";
      modal.append(titleEl);

      const input = this.el("input", "oof-modal-input");
      input.type = "text";
      input.placeholder = placeholder;
      input.value = defaultValue;
      input.style.cssText = "background:var(--os-surface-0, #0f0f14);border:1px solid var(--os-border-color, rgba(128,128,128,0.3));color:var(--os-on-color);padding:8px 12px;border-radius:var(--os-radius-sm);outline:none;";
      modal.append(input);

      const btnRow = this.el("div", "oof-modal-actions");
      btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

      const cancelBtn = this.el("button", "oof-btn-cancel", this.t("Cancel"));
      cancelBtn.style.cssText = "background:transparent;border:1px solid var(--os-border-color, rgba(128,128,128,0.3));color:var(--os-on-color);padding:6px 14px;border-radius:var(--os-radius-sm);cursor:pointer;";

      const okBtn = this.el("button", "oof-btn-ok", this.t("OK"));
      okBtn.style.cssText = "background:var(--os-accent, #3b82f6);border:none;color:var(--os-on-color);padding:6px 16px;border-radius:var(--os-radius-sm);cursor:pointer;font-weight:500;";

      cancelBtn.addEventListener("click", () => {
        overlay.remove();
        resolve(null);
      });

      okBtn.addEventListener("click", () => {
        const val = input.value.trim();
        overlay.remove();
        resolve(val || null);
      });

      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") okBtn.click();
        if (e.key === "Escape") cancelBtn.click();
      });

      btnRow.append(cancelBtn, okBtn);
      modal.append(btnRow);
      overlay.append(modal);
      document.body.append(overlay);
      setTimeout(() => input.focus(), 50);
    });
  }

  // ── Live documents: the file of an open tab changed outside Office ─────────────────────────────────────────────────────
  get _diskBaseline() { return this.__diskBaseline || (this.__diskBaseline = new Map()); }   // path -> bytes last read/written
  get _conflicts() { return this.__conflicts || (this.__conflicts = new Set()); }            // tab ids waiting for the person

  _startLiveDocuments() {
    this.liveDocs?.dispose();
    this.liveDocs = new LiveDocumentWatch({
      rpc: (method, params) => this.rpc(method, params),
      socket: this.appClient?.rpcClient?.socket,
      read: filePath => this.readDocumentFile(filePath, this._isBinaryFile(filePath) ? "base64" : "utf8"),
      baseline: filePath => this._diskBaseline.get(filePath) ?? null,
      onChange: (filePath, content) => this.applyExternalChange(filePath, content)
    });
    return this.liveDocs;
  }

  _renderTabStrip() {
    super._renderTabStrip();
    this.liveDocs?.sync((this.documentTabs || []).filter(tab => tab.docType !== "picker").map(tab => tab.path));
  }

  /**
   * A clean tab reopens the new file in place (office formats cannot be merged line by line); a tab with unsaved
   * changes keeps them and shows the Reload / Keep Mine bar, so nothing is overwritten silently either way.
   */
  async applyExternalChange(filePath, content) {
    const tab = this.documentTabs?.find(item => item.path === filePath);
    if (!tab || this._officeDisposed || typeof content !== "string") return { applied: false };
    if (!this._diskBaseline.has(filePath) && !tab.dirty) { this._diskBaseline.set(filePath, content); return { applied: false }; }   // first sight: nothing to compare
    if (tab.dirty) {
      this._pendingDisk = { ...(this._pendingDisk || {}), [tab.id]: content };
      this._conflicts.add(tab.id);
      this._refreshChangeBar();
      return { applied: false, outcome: "conflict" };
    }
    this._reloadTab(tab, content);
    return { applied: true, outcome: "reloaded" };
  }

  _reloadTab(tab, content) {
    this._diskBaseline.set(tab.path, content);
    const adapter = this.tabAdapters.get(tab.id);
    if (adapter) { try { adapter.destroy(); } catch { /* replaced below */ } }
    this.tabAdapters.delete(tab.id);
    this._forgetLosses(tab);
    delete tab.unopened;
    delete tab.cutHidden;
    delete tab.acceptedLoss;
    delete tab.keepOther;
    delete tab.recovery;
    delete tab.recovered;
    void this.recovery.forget(tab);
    tab.content = content;
    tab.dirty = false;
    this._conflicts.delete(tab.id);
    if (this.currentTab === tab) this.mountEditor();
    this._renderTabStrip();
    this._refreshChangeBar();
    this._notifyOfficeState();
  }

  /** Back to the file as it was saved; a document without one closes. Asked first, like every loss. */
  async _giveUpRecovered(tab) {
    if (!tab.path) return this.closeTab(tab.id);
    const go = await this.askAboutDocument(tab, () => this.confirmDialog(this.t("Your unsaved changes to “{name}” will be lost. The saved file stays as it is.", { name: tab.title }), { title: this.t("Discard Changes"), confirmLabel: this.t("Discard Changes"), isDestructive: true }));
    if (go) this._reloadTab(tab, null);
  }

  _refreshChangeBar() {
    const tab = this.currentTab;
    this._notifyOfficeState();   // the Assistant reads there what the bar says
    if (!this.changeBar) return;
    if (tab?.recovered && tab.dirty && !this._conflicts.has(tab.id)) {
      const name = tab.title || path.basename(tab.path || "");
      this.changeBar.show(tab.recovered === "emptied"
        ? this.t("The file “{name}” is empty, but Office still had its content from before. Save it to put it back.", { name })
        : this.t("Office stopped before “{name}” was saved. This is your unsaved work.", { name }), [
        { id: "save", label: this.t(tab.path && !tab.saveAsOnly ? "Save" : "Save As…"), primary: true, run: () => this.saveActiveFile() },
        { id: "discard", label: this.t("Discard Changes"), run: () => this._giveUpRecovered(tab) }
      ]);
      return;
    }
    if (tab?.copyAside && !this._conflicts.has(tab.id)) {
      const { giveUp } = tab.copyAside, done = () => { delete tab.copyAside; this._refreshChangeBar(); };
      this.changeBar.show(this.t("Office could not open your unsaved changes to “{name}”. They are kept, and Office tries again the next time it starts.", { name: tab.title || path.basename(tab.path || "") }), [
        { id: "ok", label: this.t("OK"), primary: true, run: done },
        { id: "discard", label: this.t("Discard Changes"), run: async () => {
          const go = await this.askAboutDocument(tab, () => this.confirmDialog(this.t("Your unsaved changes to “{name}” will be lost. The saved file stays as it is.", { name: tab.title }), { title: this.t("Discard Changes"), confirmLabel: this.t("Discard Changes"), isDestructive: true }));
          if (go) { await giveUp(); done(); }
        } }
      ]);
      return;
    }
    if (tab?.saveAsOnly && !tab.noteHidden && (tab.docType !== "pdf" || tab.dirty) && !this._conflicts.has(tab.id)) {
      this.changeBar.show(this._saveAsOnlyReason(tab), [
        { id: "save-as", label: this.t("Save As…"), primary: true, run: () => this._saveTabAs(tab) },
        { id: "dismiss", label: this.t("OK"), run: () => { tab.noteHidden = true; this._refreshChangeBar(); } }
      ]);
      return;
    }
    if (tab?.keptOriginal && !this._conflicts.has(tab.id)) {
      this.changeBar.show(this.t(tab.keptOther ? "Saved. The other version is kept next to it as “{name}”." : "Saved. The original is kept next to it as “{name}”.", { name: path.basename(tab.keptOriginal) }), [
        { id: "ok", label: this.t("OK"), primary: true, run: () => { tab.keptOriginal = null; this._refreshChangeBar(); } }]);
      return;
    }
    const losses = tab?.losses && !tab.lossHidden, cut = tab?.cutHidden ? null : this._cutText(tab);
    if ((losses || cut) && !this._conflicts.has(tab.id)) {
      const { app, get } = tab.elsewhere || {}, name = tab.title || path.basename(tab.path || "");
      const words = [cut && this._cutTextWords(cut, name),
        losses && this.t("Office can show “{name}”, but can't keep everything in it. A saved file would lose: {list}.", { name, list: this._lossList(tab) }),
        get && this.t(losses ? "{app} keeps more. App Center shows its size first, and nothing is downloaded until you choose Install."
          : "{app} may show all of it. App Center shows its size first, and nothing is downloaded until you choose Install.", { app: get.name })];
      this.changeBar.show(words.filter(Boolean).join(" "), [
        ...(app || get ? [{ id: "elsewhere", label: app ? this.t("Open in {app}", { app: app.name }) : this.t("Get {app}", { app: get.name }), primary: true, run: () => this._showElsewhere(tab) }] : []),
        { id: "dismiss", label: this.t("OK"), primary: !app && !get, run: () => { if (losses) tab.lossHidden = true; if (cut) tab.cutHidden = true; this._refreshChangeBar(); } }]);
      return;
    }
    if (!tab || !this._conflicts.has(tab.id)) { this.changeBar.hide(); return; }
    const name = tab.title || path.basename(tab.path || "");
    this.changeBar.show(this.t("{name} changed on disk while you have unsaved changes. Which version do you want?", { name }), [
      { id: "reload", label: this.t("Reload"), primary: true, run: () => this._reloadTab(tab, this._pendingDisk?.[tab.id] ?? tab.content) },
      { id: "keep", label: this.t("Keep Mine"), run: () => this._keepMine(tab) }
    ]);
  }

  destroy() {
    this.liveDocs?.dispose();
    this._offFormats?.();
    this.recovery.stop();
    this._officeDisposed = true; this._officeLoaded = false; this._officeObservers.clear();
    for (const adapter of this.tabAdapters.values()) {
      try { adapter?.destroy?.(); } catch {}
    }
    this.tabAdapters.clear();
    this.tabContainers.clear();
    super.destroy?.();
  }
}
