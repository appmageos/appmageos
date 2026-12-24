import { OsAppShellBase, path, command, state, LiveDocumentWatch, createChangeBar, LIVE_DOCUMENT_STYLES, contractError } from "@appmage/app-sdk";
import { WriterEngineAdapter } from "./writer/WriterEngineAdapter.js";
import { SheetsEngineAdapter } from "./sheets/SheetsEngineAdapter.js";
import { PdfEngineAdapter } from "./pdf/PdfEngineAdapter.js";
import { OfficeDocumentFiles } from "../core/OfficeDocumentFiles.js";
import { base64ToBytes, bytesToBase64, digestBytes, extensionOf, formatOf, newDocumentExtension, saveAsExtensions } from "../core/OfficeFormats.js";

/** A canonical absolute .docx path (no control characters, nothing to normalize away). */
function validDocxPath(value) {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4096 && value.toLowerCase().endsWith(".docx")
    && path.normalize(value) === value && !/[\x00-\x1f\x7f]/u.test(value);
}

const SUPPORTED_OFFICE_EXTS = [
  ".docx", ".xlsx", ".pptx", ".pdf", ".odt", ".ods", ".odp",
  ".csv", ".tsv", ".txt", ".md", ".doc", ".xls", ".ppt"
];

const OFFICE_FILTERS = [
  { label: "All Supported Office Documents", patterns: SUPPORTED_OFFICE_EXTS },
  { label: "Documents (*.docx, *.odt, *.txt, *.md, *.doc)", patterns: ["*.docx", "*.odt", "*.txt", "*.md", "*.doc"] },
  { label: "Spreadsheets (*.xlsx, *.ods, *.csv, *.tsv, *.xls)", patterns: ["*.xlsx", "*.ods", "*.csv", "*.tsv", "*.xls"] },
  { label: "Presentations (*.pptx, *.odp, *.ppt)", patterns: ["*.pptx", "*.odp", "*.ppt"] },
  { label: "PDF Documents (*.pdf)", patterns: ["*.pdf"] },
  { label: "All Files (*.*)", patterns: ["*"] }
];

/** Endings that name another format, so "report.pdf" is refused while "v1.2" simply gets the right ending. */
const NOT_A_NAME_PART = Object.freeze(Object.fromEntries([...SUPPORTED_OFFICE_EXTS, ".xlsm", ".rtf", ".html"].map(extension => [extension, true])));

/** Titles of new tabs; the extension is the format they are saved in. */
const NEW_TITLES = Object.freeze({
  picker: "New Tab",
  writer: "Untitled Document.docx",
  sheets: "Untitled Spreadsheet.xlsx"
});

export class OsOfficeApp extends OsAppShellBase {
  officeState = state({
    id: "office.state", description: "Read actual Office tab/adapter state without contents. Editor readiness differs from window readiness.",
    subscribe(notify) { this._officeObservers.add(notify); return () => this._officeObservers.delete(notify); }
  }, function () {
    const tab = this.currentTab, adapter = tab ? this.tabAdapters.get(tab.id) : null;
    return { phase: this._officeLoaded ? "ready" : "loading", tabCount: this.documentTabs.length,
      activeTab: tab ? { id: tab.id, type: tab.docType, path: tab.path || null, dirty: Boolean(tab.dirty),
        adapterMounted: Boolean(adapter), documentVersion: adapter?.documentVersion ?? null,
        writerReady: Boolean(this.activeWriterAdapter()), docxExportReady: Boolean(this.activeWriterAdapter()?.canExportDocx()) } : null };
  });

  _notifyOfficeState() { for (const notify of this._officeObservers || []) notify(); }
  markActiveTabDirty(value) { super.markActiveTabDirty(value); this._notifyOfficeState(); }

  /** Set for one tab, in front or not. */
  markTabDirty(tab, value) {
    if (tab === this.currentTab) { this.markActiveTabDirty(value); return; }
    if (!tab || tab.dirty === value) return;
    tab.dirty = value;
    this._renderTabStrip();
    this.scheduleSaveTabsState();
    this._notifyOfficeState();
  }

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
      font-size: var(--os-text-sm, 13px);
      font-weight: 600;
      color: var(--os-text-primary, var(--bs-body-color));
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .oof-template-type {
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
    id: "office.writer.read", risk: "read", description: "Read the open Writer document's text as the person sees it now, including what they just typed (up to 8000 characters), and its last line. Use it before adding to or answering about the document on screen.",
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.activeWriterAdapter()); },
    verify(_input, result) {
        const adapter = this.activeWriterAdapter();
        return { passed: Boolean(adapter && this.currentTab?.id === result?.tabId && adapter.documentVersion === result?.documentVersion && typeof result?.text === "string"),
          scope: "open-document" };
      }
  }, function () {
        const adapter = this.activeWriterAdapter();
        if (!adapter) throw Object.assign(new Error("Writer document is not ready"), { code: "DOCUMENT_NOT_READY" });
        return { tabId: this.currentTab.id, ...adapter.readText(),
          next: "office.writer.append-plain-text adds paragraphs at the end of the document, under its last line." };
      });

  appendWriterText = command({
    id: "office.writer.append-plain-text", risk: "local-write", description: "Append plain-text paragraphs to loaded writer document",
    inputSchema: {"type":"string","maxLength":16384},
    enabled() { return Boolean(this.activeWriterAdapter()); },
    verify(text, result) {
        const adapter = this.activeWriterAdapter();
        return { passed: Boolean(adapter && this.currentTab?.id === result?.tabId && adapter.documentVersion === result?.documentVersion &&
          adapter.structuredParagraphs().length === result.paragraphStart + result.paragraphCount && adapter.plainText().endsWith(text) && this.currentTab.dirty),
          selectedTabId: this.currentTab?.id || null, paragraphCount: result?.paragraphCount ?? null };
      }
  }, function (text) {
        const adapter = this.activeWriterAdapter();
        if (!adapter) throw Object.assign(new Error("Writer document is not ready"), { code: "DOCUMENT_NOT_READY" });
        return { tabId: this.currentTab.id, ...adapter.appendPlainText(text) };
      });

  saveWriterDocx = command({
    id: "office.writer.save-docx", risk: "local-write", description: "Save selected Writer document as genuine DOCX bytes",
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
        if (tab.saveAsOnly || !await this.saveWriterDocxToPath(tab, tab.path)) throw Object.assign(new Error("DOCX save failed or document changed during save"), { code: "DOCUMENT_SAVE_FAILED" });
        return { tabId: tab.id, path: tab.path, documentVersion, sha256: tab.lastSavedDigest };
      });

  saveDocument = command({
    id: "office.document.save", risk: "local-write", description: "Save the open document, spreadsheet or text file to its own file. Refused when it has no file yet, its format can only be opened, or the file changed on disk meanwhile; the reason is in the error.",
    intents: ["save this file", "save the spreadsheet", "save my changes in office"],
    inputSchema: {"type":"object","additionalProperties":false},
    enabled() { return Boolean(this.currentTab?.path && this.tabAdapters.has(this.currentTab.id) && this.currentTab.docType !== "pdf"); },
    verify(value, result) { return this.verifySavedDocument(value, result); }
  }, async function () {
        const tab = this.currentTab;
        if (!tab?.path) throw contractError("DOCUMENT_SAVE_NOT_READY", "The open document has no file yet; use office.document.save-as with a path");
        if (tab.saveAsOnly) throw contractError("DOCUMENT_SAVE_AS_ONLY", this._saveAsOnlyReason(tab));
        return this._saveForCommand(tab, tab.path, {});
      });

  saveDocumentAs = command({
    id: "office.document.save-as", destinations: { path: "none" }, risk: "local-write", paths: { path: "write" },
    description: "Save the open document or spreadsheet as a new file and go on in it. The path is absolute or starts with ~/ and ends in a format Office can write for it (.docx, .xlsx, or the open file's own .txt, .md, .csv, .tsv, .xlsm). A file already there is never replaced.",
    intents: ["save as", "save a copy of this document", "save this spreadsheet as xlsx"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["path"],"properties":{"path":{"type":"string","maxLength":4096}}},
    enabled() { return Boolean(this.currentTab && this.tabAdapters.has(this.currentTab.id) && saveAsExtensions(this.currentTab).length); },
    verify(value, result) { return this.verifySavedDocument(value, result); }
  }, async function ({ path: asked }) {
        const tab = this.currentTab;
        const destination = /^~(?=\/)/u.test(asked) ? asked.replace(/^~/u, await this.homeFolder()) : asked;
        const extensions = saveAsExtensions(tab);
        if (!destination.startsWith("/") || path.normalize(destination) !== destination || /[\x00-\x1f\x7f]/u.test(destination) || !extensions.includes(extensionOf(destination))) {
          throw contractError("DOCUMENT_SAVE_PATH_INVALID", `Save As needs an absolute path that ends in ${extensions.join(" or ")}`);
        }
        return this._saveForCommand(tab, destination, { bindPath: true, createOnly: true });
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

  async _saveForCommand(tab, destination, options) {
    let saved;
    try {
      saved = await this._saveTab(tab, destination, { ...options, throwOnError: true });
    } catch (error) {
      throw contractError(error?.code || "DOCUMENT_SAVE_FAILED", this.documentFiles.explain(error, destination));
    }
    if (!saved) throw contractError("DOCUMENT_SAVE_FAILED", this._conflicts.has(tab.id) ? "The file changed on disk since it was opened; the person must choose Reload or Keep Mine in Office" : "The document was not saved");
    return { tabId: tab.id, path: destination, sha256: tab.lastSavedDigest };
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
    id: "office.writer.make-docx", destinations: { text: "none" }, risk: "local-write", paths: { path: "write" },
    description: "Make a new Word document (.docx) in one step from {path, text}: path ends in .docx and is in the person's home, e.g. ~/Documents/Launch summary.docx; in text, lines starting \"# \" are headings, other lines paragraphs. It is saved and shown open in Office; a file already at that path is never replaced.",
    intents: ["write a word document", "make a docx", "save this as a word document", "create a document in office", "write a one-page summary as a word document", "make a report document"],
    inputSchema: {"type":"object","additionalProperties":false,"required":["path","text"],"properties":{
      "path": {"type":"string","maxLength":4096},
      "text": {"type":"string","maxLength":16384}}},
    verify(value, result) { return this.verifyWriterSavedDocx(value, result); }
  }, async function ({ path: asked, text }) {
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
          const ready = async (test) => {
            for (let i = 0; i < 150; i += 1) {
              if (this._officeDisposed || !this.documentTabs.includes(tab)) break;
              const adapter = this.tabAdapters.get(tab.id);
              if (adapter instanceof WriterEngineAdapter && test(adapter)) return adapter;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw Object.assign(new Error("The new Writer document did not become ready"), { code: "DOCUMENT_NOT_READY" });
          };
          const adapter = await ready((a) => a.canExportDocx());
          if (this.currentTab?.id !== tab.id) this.selectTab(tab.id);
          const documentVersion = adapter.documentVersion;
          let saved = false;
          try {
            saved = await this.saveWriterDocxToPath(tab, destinationPath, true, { createOnly: true, throwOnError: true });
          } catch (error) {
            throw await this.saveFailure(error, destinationPath);
          }
          if (!saved) throw Object.assign(new Error("The document changed while it was being saved; nothing was saved"), { code: "DOCUMENT_SAVE_FAILED" });
          return { tabId: tab.id, path: destinationPath, documentVersion, sha256: tab.lastSavedDigest };
        } catch (error) {
          // A refused or failed one leaves nothing behind: the tab it opened closes (unsaved, no prompt).
          if (this.documentTabs.includes(tab)) { tab.dirty = false; await this.closeTab(tab.id).catch(() => {}); }
          throw error;
        }
      });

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
      return Object.assign(new Error(`A file is already at ${destinationPath}; it was not replaced. Save the new document under another name.`), { code: "DOCUMENT_EXISTS" });
    }
    if (named("PARENT_NOT_WRITABLE", /cannot be written/iu) || named("PARENT_NOT_DIRECTORY", /is a file, not a folder/iu) || named("READ_ONLY_FILESYSTEM", /read-only/iu)) {
      const home = await this.homeFolder().catch(() => null);
      const documents = this._documentsFolder || home;   // the person's Documents folder from the shared resolver (user folders U2)
      return Object.assign(new Error(`${path.dirname(destinationPath)} cannot be written.${home ? ` The person's home is ${home}: save it there, e.g. ${path.join(documents, path.basename(destinationPath))}.` : ""}`), { code: "DOCUMENT_SAVE_PATH_INVALID" });
    }
    return Object.assign(new Error(`The document could not be saved (${message || code || "unknown error"})`), { code: "DOCUMENT_SAVE_FAILED" });
  }

  saveWriterDocxAs = command({
    id: "office.writer.save-docx-as", risk: "local-write", description: "Save selected Writer document to explicit DOCX path",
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
        if (!await this.saveWriterDocxToPath(tab, destinationPath, true)) {
          throw Object.assign(new Error("DOCX Save As failed or document changed during save"), { code: "DOCUMENT_SAVE_FAILED" });
        }
        return { tabId: tab.id, path: destinationPath, documentVersion, sha256: tab.lastSavedDigest };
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

    await super.initialize();

    // Hook + button directly to creating an in-tab picker tab
    this.enableAddTab(() => {
      this.newUntitledTab("picker");
    });
    this._officeLoaded = true; this._notifyOfficeState();
  }

  _updateMenu() {
    const tab = this.currentTab;
    const isDocActive = Boolean(tab && tab.docType && tab.docType !== "picker");

    this.setMenuModel([
      {
        type: "submenu",
        labelKey: "New",
        icon: "file-earmark-plus",
        children: [
          { id: "office.writer.new", labelKey: "Document (.docx)", icon: "file-earmark-text", action: () => this.createWriter({}) },
          { labelKey: "Spreadsheet (.xlsx)", icon: "file-earmark-spreadsheet", action: () => this.newUntitledTab("sheets") }
        ]
      },
      { labelKey: "Open File…", icon: "folder", hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Open PDF…", icon: "file-earmark-pdf", action: () => this.openPdfSelector() },
      { type: "separator" },
      { labelKey: "Save", icon: "save", hint: "Ctrl+S", disabled: !isDocActive, action: () => this.saveActiveFile() },
      { labelKey: "Save As…", icon: "save2", hint: "F12", disabled: !isDocActive, action: () => this.saveActiveFileAs() },
      {
        type: "submenu",
        labelKey: "Export As",
        icon: "box-arrow-up-right",
        disabled: !isDocActive,
        children: [
          { labelKey: "PDF Document (*.pdf)", icon: "file-earmark-pdf", action: () => this.exportActiveDocument("pdf") },
          { labelKey: "Plain Text (*.txt)", icon: "file-text", action: () => this.exportActiveDocument("txt") }
        ]
      },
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

  newUntitledTab(docType = "picker", { initialText } = {}) {
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: NEW_TITLES[docType] || NEW_TITLES.picker,
      content: null,
      originalContent: null,
      docType,
      mode: "office",
      dirty: false,
      ...(docType === "writer" && typeof initialText === "string" ? { initialText } : {})
    };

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

    if (targetTab === active) { this._renderTabStrip(); this.mountEditor(); }   // selecting the tab that is already in front mounts nothing
    else this.selectTab(targetTab.id);
    this.scheduleSaveTabsState();
    this._updateMenu();
  }

  async _mountEditor(tab) {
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

    // A tab with a file shows that file, never the start page; a restored tab without one is what its title says.
    if (tab.path && (!tab.docType || tab.docType === "picker")) tab.docType = formatOf(tab.path).type;
    // An earlier version could leave a chosen file under the name of a new document.
    if (tab.path && Object.values(NEW_TITLES).includes(tab.title) && tab.title !== path.basename(tab.path)) { tab.title = path.basename(tab.path); this._renderTabStrip(); }
    if (!tab.docType) tab.docType = Object.keys(NEW_TITLES).find(type => NEW_TITLES[type] === tab.title) || "picker";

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
    if (format && !format.opens) { this._showUnopened(tab, container, contractError("DOCUMENT_UNSUPPORTED", "Office does not read this format")); return; }
    container.replaceChildren(); // clear any previous picker surface
    const adapter = new Adapter(tab, this);
    this.tabAdapters.set(tab.id, adapter);
    const ownsAdapter = () => !this._officeDisposed && this.tabAdapters.get(tab.id) === adapter && this.documentTabs.includes(tab);
    tab.saveAsOnly = null;
    tab.noteHidden = false;
    tab.dirty = false;   // what is on screen now is the file, or a blank document
    try {
      await adapter.mount(container);
      if (!ownsAdapter()) return;
      if (!tab.path) {
        const { initialText } = tab;
        delete tab.initialText;
        await adapter.createNew(initialText);
        return;
      }
      const file = await this.documentFiles.read(tab.path);
      if (!ownsAdapter()) return;
      if (!file.bytes.length && !format.text) throw contractError("DOCUMENT_EMPTY", "The file has no content");
      tab.content = null;   // the editor holds the document from here on
      this._diskBaseline.set(tab.path, file.base64);
      await adapter.openFile({ ...file, filePath: tab.path, format });
      if (!ownsAdapter()) return;
      if (docType !== "pdf") tab.saveAsOnly = !format.writes ? "format" : !file.writable ? "permission" : adapter.saveAsOnly || null;
      this._renderTabStrip();
      this._refreshChangeBar();
    } catch (error) {
      if (!ownsAdapter()) return;
      this.log.error("Office could not open a file", { code: error?.code, message: error?.message });
      this._showUnopened(tab, container, error);
    }
  }

  /** The editor found out by itself, after it was opened, that the file cannot be shown. */
  documentUnopened(adapter, error) {
    const tab = this.documentTabs.find(item => this.tabAdapters.get(item.id) === adapter);
    if (tab) this._showUnopened(tab, this.tabContainers.get(tab.id), error);
  }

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
    this._renderTabStrip();
    this._refreshChangeBar();
    this._updateMenu();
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
          <div class="oof-template-card doc" data-type="writer" data-template="letter">
            <div class="oof-template-preview"><i class="bi bi-envelope-paper"></i></div>
            <div class="oof-template-info">
              <div class="oof-template-title">${this.t("Formal Letter")}</div>
              <div class="oof-template-type" data-i18n="Document">Document</div>
            </div>
          </div>
          <div class="oof-template-card doc" data-type="writer" data-template="report">
            <div class="oof-template-preview"><i class="bi bi-file-text"></i></div>
            <div class="oof-template-info">
              <div class="oof-template-title">${this.t("Business Report")}</div>
              <div class="oof-template-type" data-i18n="Document">Document</div>
            </div>
          </div>
          <div class="oof-template-card sheet" data-type="sheets" data-template="budget">
            <div class="oof-template-preview"><i class="bi bi-calculator"></i></div>
            <div class="oof-template-info">
              <div class="oof-template-title">${this.t("Budget & Expenses")}</div>
              <div class="oof-template-type" data-i18n="Spreadsheet">Spreadsheet</div>
            </div>
          </div>
          <div class="oof-template-card sheet" data-type="sheets" data-template="invoice">
            <div class="oof-template-preview"><i class="bi bi-receipt"></i></div>
            <div class="oof-template-info">
              <div class="oof-template-title">${this.t("Client Invoice")}</div>
              <div class="oof-template-type" data-i18n="Spreadsheet">Spreadsheet</div>
            </div>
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
        const type = btn.dataset.type;
        const template = btn.dataset.template;
        this.transformPickerTabToDoc(tab, type, template);
      });
    });

    container.appendChild(picker);
  }

  transformPickerTabToDoc(tab, docType, template = null) {
    if (tab.path) return;   // a file was chosen meanwhile: a new document must never be tied to it
    tab.docType = docType;
    tab.title = NEW_TITLES[docType] || NEW_TITLES.writer;
    
    // Clear any previous adapter for this tab so it instantiates fresh
    if (this.tabAdapters.has(tab.id)) {
      try { this.tabAdapters.get(tab.id).destroy(); } catch {}
      this.tabAdapters.delete(tab.id);
    }

    this._renderTabStrip();
    this.mountEditor();
    this.scheduleSaveTabsState();
  }

  /** Office's documents live in their editors, never as text in the tab: what a tab stores for a restart is only its file. */
  flushActiveEditorToTab() {
    const tab = this.currentTab;
    if (!tab) return;
    this.tabAdapters.get(tab.id)?.commitPending?.();   // a cell still being typed in counts as a change
    tab.content = null;
  }

  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab || tab.docType === "picker" || tab.docType === "pdf") return false;
    return tab.path ? this.saveFile(tab) : this.saveActiveFileAs();
  }

  /** Save a tab, in front or not. True only when the complete document is in its file. */
  async saveFile(tab, { notifyOnError = true } = {}) {
    if (!tab?.path) return false;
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

  async _saveTabAs(tab) {
    const extensions = this.tabAdapters.has(tab.id) ? saveAsExtensions(tab) : [];
    if (!extensions.length) { await this._alert(this.t("Office can't save this file.")); return false; }
    const chosen = await this.showFileSelectorDialog?.("save-file", extensions);
    if (!chosen || !this.documentTabs.includes(tab)) return false;
    const extension = extensionOf(chosen);
    if (extension && !extensions.includes(extension) && extension in NOT_A_NAME_PART) {
      await this._alert(this.t("Office can't save this document as {extension}. Choose a name that ends in {formats}.", { extension, formats: extensions.join(", ") }));
      return false;
    }
    const complete = extensions.includes(extension) ? chosen : `${chosen}${extensions[0]}`;
    // the picker asked about the name the person typed, not about the completed one: that one never replaces a file
    return this._saveTab(tab, complete, { bindPath: true, createOnly: complete !== chosen });
  }

  /** One save at a time for a tab; the next one starts from what is on screen then. */
  _saveTab(tab, destination, options) {
    const run = async () => this._writeTab(tab, destination, options);
    tab.saving = (tab.saving || Promise.resolve()).then(run, run);
    const { saving } = tab;
    const done = () => { if (tab.saving === saving) delete tab.saving; };
    saving.then(done, done);
    return saving;
  }

  async _writeTab(tab, destination, { bindPath = false, createOnly = false, throwOnError = false, notifyOnError = true } = {}) {
    try {
      const adapter = this.tabAdapters.get(tab.id), extension = extensionOf(destination);
      if (bindPath && this.documentTabs.some(other => other !== tab && other.path === destination)) {
        throw Object.assign(contractError("DOCUMENT_OPEN_ELSEWHERE", "The destination is open in another tab"), { explained: this.t("This file is open in another tab. Close that tab first, or choose another name.") });
      }
      adapter?.commitPending?.();
      if (!adapter?.canSave?.(extension)) throw Object.assign(contractError("DOCUMENT_EXPORT_NOT_READY", "The document is not ready to be saved in this format"), { explained: this.t("The document is still opening. Wait a moment and save again.") });
      if (!await this._confirmLosses(tab, adapter, extension)) return false;
      const inPlace = destination === tab.path, baseline = inPlace ? this._diskBaseline.get(destination) : undefined;
      if (baseline !== undefined) {
        const disk = await this.documentFiles.isUnchanged(destination, baseline);
        if (!disk.unchanged) { await this._keepBoth(tab, destination); return false; }
        if (!tab.dirty && disk.exists) { tab.lastSavedDigest = await digestBytes(base64ToBytes(baseline)); return true; }   // the file already holds this
      }
      const { bytes, version } = await this._exportSettled(tab, adapter, extension);
      const oldPath = tab.path;
      const digest = await this.documentFiles.write(destination, bytes, { createOnly });
      if (!this.documentTabs.includes(tab)) return true;
      this._diskBaseline.set(destination, bytesToBase64(bytes));
      const changedMeanwhile = adapter.documentVersion !== version;
      let reload = false;
      if (bindPath) {
        const converted = extensionOf(oldPath || `x${newDocumentExtension(tab.docType)}`) !== extension;
        Object.assign(tab, { path: destination, title: path.basename(destination) || "Document", saveAsOnly: null });
        reload = converted && !changedMeanwhile;
      }
      tab.lastSavedDigest = digest;
      tab.lastSavedVersion = version;
      this._conflicts.delete(tab.id);
      if (!changedMeanwhile) this.markTabDirty(tab, false);   // else typed while the file was written: still unsaved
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

  /** What the format or the editor cannot keep is said before the file is replaced. Asked once for a tab. */
  async _confirmLosses(tab, adapter, extension) {
    const loss = await adapter.lossesIn?.(extension);
    if (!loss || tab.acceptedLoss === loss.id) return true;
    const answer = await this.showDialog("choice", loss.message, { title: this.t("Save anyway?"), isDestructive: true, actions: [
      { id: "cancel", value: "cancel", label: this.t("Cancel"), primary: true },
      { id: "save", value: "save", label: this.t("Save Anyway"), tone: "danger" }] });
    if (answer !== "save") return false;
    tab.acceptedLoss = loss.id;
    return true;
  }

  /** The file changed on disk since it was opened (another window, another program): nothing is overwritten, the person chooses. */
  async _keepBoth(tab, filePath) {
    const content = await this.readDocumentFile(filePath, "base64");
    this._pendingDisk = { ...(this._pendingDisk || {}), [tab.id]: content };
    this._conflicts.add(tab.id);
    if (this.currentTab !== tab) this.selectTab(tab.id);
    this._refreshChangeBar();
  }

  _saveAsOnlyReason(tab) {
    const name = tab.title || path.basename(tab.path || ""), extension = extensionOf(tab.path), target = saveAsExtensions(tab).at(-1);
    if (tab.saveAsOnly === "permission") return this.t("You are not allowed to change “{name}”. Use Save As to keep your changes in a new file.", { name });
    if (tab.saveAsOnly === "encoding") return this.t("“{name}” uses an old text encoding that Office can read but not write. Use Save As to keep your changes in a new file.", { name });
    if (tab.saveAsOnly === "content") return this.t("“{name}” has contents that Office can't write back unchanged. Use Save As to keep your changes in a new file.", { name });
    return this.t("Office can open {extension} files but not save them. Use Save As to keep your changes in a new {target} file; charts and some formatting may not come along.", { extension, target });
  }

  saveWriterDocxToPath(tab, destinationPath, bindPath = false, options = {}) {
    if (tab?.docType !== "writer") return Promise.resolve(false);
    return this._saveTab(tab, destinationPath, { bindPath, notifyOnError: false, ...options });
  }

  async closeTab(tabId) {
    const tab = this.documentTabs.find(item => item.id === tabId);
    await super.closeTab(tabId);   // asks about unsaved changes and saves them, so the editor must still be there
    if (tab && this.documentTabs.includes(tab)) return;   // cancelled, or the save did not work
    try { this.tabAdapters.get(tabId)?.destroy?.(); } catch (error) { this.log.warn("An editor did not close cleanly", { message: error?.message }); }
    this.tabAdapters.delete(tabId);
    this.tabContainers.get(tabId)?.remove();
    this.tabContainers.delete(tabId);
    this._conflicts.delete(tabId);
    if (this.documentTabs.length === 0) this.newUntitledTab("picker");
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

  exportActiveDocument(fmt) {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.export?.(fmt);
  }

  printActiveDocument() {
    const adapter = this.tabAdapters.get(this.currentTab?.id);
    adapter?.print?.();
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
    if (!this._diskBaseline.has(filePath)) { this._diskBaseline.set(filePath, content); return { applied: false }; }   // first sight: nothing to compare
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
    delete tab.unopened;
    delete tab.acceptedLoss;
    tab.content = content;
    tab.dirty = false;
    this._conflicts.delete(tab.id);
    if (this.currentTab === tab) this.mountEditor();
    this._renderTabStrip();
    this._refreshChangeBar();
    this._notifyOfficeState();
  }

  _refreshChangeBar() {
    const tab = this.currentTab;
    if (!this.changeBar) return;
    if (tab?.saveAsOnly && !tab.noteHidden && !this._conflicts.has(tab.id)) {
      this.changeBar.show(this._saveAsOnlyReason(tab), [
        { id: "save-as", label: this.t("Save As…"), primary: true, run: () => this._saveTabAs(tab) },
        { id: "dismiss", label: this.t("OK"), run: () => { tab.noteHidden = true; this._refreshChangeBar(); } }
      ]);
      return;
    }
    if (!tab || !this._conflicts.has(tab.id)) { this.changeBar.hide(); return; }
    const name = tab.title || path.basename(tab.path || "");
    this.changeBar.show(this.t("{name} changed on disk while you have unsaved changes. Which version do you want?", { name }), [
      { id: "reload", label: this.t("Reload"), primary: true, run: () => this._reloadTab(tab, this._pendingDisk?.[tab.id] ?? tab.content) },
      { id: "keep", label: this.t("Keep Mine"), run: () => { this._diskBaseline.set(tab.path, this._pendingDisk?.[tab.id]); this._conflicts.delete(tab.id); this._refreshChangeBar(); } }
    ]);
  }

  destroy() {
    this.liveDocs?.dispose();
    this._officeDisposed = true; this._officeLoaded = false; this._officeObservers.clear();
    for (const adapter of this.tabAdapters.values()) {
      try { adapter?.destroy?.(); } catch {}
    }
    this.tabAdapters.clear();
    this.tabContainers.clear();
    super.destroy?.();
  }
}
