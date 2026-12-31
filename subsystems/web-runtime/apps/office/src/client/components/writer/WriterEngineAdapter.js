import { DesktopComponentBase, contractError, encodeDocument } from "@appmage/app-sdk";
import { WriterRibbonBar } from "./WriterRibbonBar.js";
import { writerWords } from "./WriterWords.js";
import { base64ToBytes, decodeText } from "../../core/OfficeFormats.js";
import { defineLists, listKinds, settleLists } from "./WriterLists.js";
import { defineStyles, ensureStyle, headingLevel, newStyles } from "./WriterStyles.js";
import { commentsKey, writeComments } from "./WriterComments.js";
import { WriterCutText } from "./WriterCutText.js";
import { WriterEdits } from "./WriterEdits.js";
import { NOT_COMPARED, findLosses } from "../../core/DocumentLosses.js";
import { ZipPackage } from "../../core/ZipPackage.js";

const MAX_DOCX_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000, MAX_TEXT_LINES = 20_000;
/** Formatting every paragraph and run of a text file is shown with; anything else was added by the person. */
const PLAIN_RUN = Object.freeze({ fontSize: 22, fontFamily: { ascii: "Carlito", hAnsi: "Carlito" } });
const PLAIN_PARAGRAPH = Object.freeze({ lineSpacing: 276 });

function containsZipEntry(bytes, name) {
  const needle = new TextEncoder().encode(name);
  outer: for (let start = 0; start <= bytes.length - needle.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1) if (bytes[start + index] !== needle[index]) continue outer;
    return true;
  }
  return false;
}

/** The editor's own AI stays off, as without `isDesktop` below: it needs a key, and Office gives it none. One lasting object: the editor compares it. */
const NO_EDITOR_AI = Object.freeze({ requiresApiKey: true, drivesLoop: false,
  call: async () => ({ data: { error: { message: "Not available in Office" } }, status: 401 }) });
const VERSIONS_KEPT_MS = 24 * 60 * 60 * 1000;

/** The editor files its versions under the document's name. A name of its own for every opened document keeps two documents' versions apart. */
const ownDocumentName = () => `document-${globalThis.crypto.randomUUID()}`;

/** Removes the versions of all documents that were filed together as "Untitled", and old ones: a document gets a new name when it is opened again. */
function removeMixedVersions(store) {
  const walk = store.openCursor(), oldest = Date.now() - VERSIONS_KEPT_MS;
  walk.onsuccess = () => {
    const entry = walk.result;
    if (!entry) return;
    if (entry.value?.docId === "Untitled" || !(entry.value?.savedAt >= oldest)) entry.delete();
    entry.continue();
  };
}

/**
 * The editor keeps one copy of whatever document was changed last, without knowing its file, and offers it in the next
 * one that opens. Restored there, it would replace that document. As a desktop app it does neither.
 */
function keepNoSharedCopy() {
  globalThis.window.__deskApp__ = { ...globalThis.window.__deskApp__, isDesktop: true };
  const opening = globalThis.indexedDB?.open("casual-docs");
  if (!opening) return;
  opening.onupgradeneeded = () => opening.transaction.abort(); // there is none, and none is made
  opening.onerror = event => event.preventDefault?.();
  opening.onsuccess = () => {
    const db = opening.result;
    if (db.objectStoreNames.contains("autosave")) db.transaction("autosave", "readwrite").objectStore("autosave").delete("current");
    if (db.objectStoreNames.contains("recent-files")) db.transaction("recent-files", "readwrite").objectStore("recent-files").clear(); // whole documents, unused
    if (db.objectStoreNames.contains("versions")) removeMixedVersions(db.transaction("versions", "readwrite").objectStore("versions"));
    db.close(); // after the deletion
  };
}

export class WriterEngineAdapter extends DesktopComponentBase {
  static styles = `
    .oof-writer-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
    }
    .oof-writer-canvas-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    /* the editor's own windows are light in every theme */
    .oof-writer-canvas-wrap [role="dialog"] select { color: #111827; background-color: var(--os-on-color); }
    /* Suppress duplicate internal toolbar from Casual Docs */
    .oof-writer-canvas-wrap [role="menubar"],
    .oof-writer-canvas-wrap [data-testid="editor-toolbar"],
    .oof-writer-canvas-wrap [data-testid="toolbar"],
    .oof-writer-canvas-wrap .docx-editor-toolbar,
    .oof-writer-canvas-wrap .docs-toolbar,
    .oof-writer-canvas-wrap header:not(.oh-header),
    .oof-writer-canvas-wrap nav:not(.orb-tabs-row) {
      display: none !important;
    }
    .oof-writer-canvas-wrap .docx-editor-viewport {
      background: var(--os-surface-1, var(--bs-tertiary-bg, #181822)) !important;
      padding: 24px 16px !important;
      flex: 1 1 auto !important;
      display: flex !important;
      justify-content: center !important;
      overflow-y: auto !important;
    }
    .oof-writer-canvas-wrap [contenteditable="true"] {
      outline: none !important;
      box-shadow: var(--os-shadow-lg, 0 4px 24px rgba(0, 0, 0, 0.45)) !important;
      min-height: 850px !important;
      background: var(--os-on-color) !important;
      color: #111827 !important;
      border-radius: var(--os-radius-sm, 4px) !important;
    }
  `;

  constructor(session, shellApp) {
    super(shellApp);
    this.session = session;
    this._disposed = false;
    this.shellApp = shellApp;
    this.container = null;
    this.reactRoot = null;
    this.currentDocument = null;
    this.documentVersion = 0;
    this.importFidelity = "unknown";
    this.pendingDocxBytes = null;
    this.vendor = null;
    this.editorRef = null;
    this.editorApi = null;
    this.ribbonBar = new WriterRibbonBar(this);
    this.edits = new WriterEdits(this);
  }

  /**
   * The editor renews this object when its state changes, and an old one saves the comments as they were back then:
   * always the current one is used.
   */
  get editorApi() { return this.editorRef?.current || this._readyApi || null; }
  set editorApi(api) { this._readyApi = api; }

  fileComments = commentsKey([]);   // as the opened file has them

  loadVendor() { return import(new URL("../../vendor/entry-writer.js", import.meta.url).href); }

  async mount(containerElement) {
    if (this._disposed) return;
    this.container = containerElement;
    this.applyStyles("WriterEngineAdapter-style", this.constructor.styles);

    const root = this.el("div", "oof-writer-root");

    // 1. Mount custom Word Ribbon Bar
    const ribbonEl = this.ribbonBar.render();
    root.append(ribbonEl);

    // 2. Mount Document Canvas Wrapper
    this.canvasWrapper = this.el("div", "oof-writer-canvas-wrap");
    this.canvasWrapper.setAttribute("data-i18n-skip", ""); // the document is the person's own text
    root.append(this.canvasWrapper);

    this.container.replaceChildren(root);

    // Dynamically load bundled vendor module
    if (!this.vendor) {
      const vendor = await this.loadVendor();
      if (this._disposed) return;
      this.vendor = vendor;
      keepNoSharedCopy();
      this.loadStylesheet(new URL("../../vendor/entry-writer.css", import.meta.url).href);
    }
    this.author = await this.shellApp?.personName?.();   // who wrote a comment or a tracked change
    if (this._disposed) return;

    const { ReactDOM } = this.vendor;
    this.reactRoot = ReactDOM.createRoot(this.canvasWrapper);
    this.editorRef = this.vendor.React.createRef();
    const { paintPage, clearPage } = this.vendor;
    this.cutTextWatch = new WriterCutText({ root: this.canvasWrapper, paintPage, clearPage, log: this.log, told: ({ same }) => this.shellApp.documentCutText?.(this, { same }) });
  }

  /** Text outside the paper: `{ checked, pages, characters }`. Not `checked` is not known, as after every change until it is measured. */
  get cutText() { return this.cutTextWatch?.answer || null; }

  /** The same as last measured, also while a newer measurement is waiting. */
  get lastCutText() { return this.cutTextWatch?.result || null; }

  loadStylesheet(href) {
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
  }

  /** A text file as a document: one paragraph for every line, exactly as written; "# " is text, not a heading. */
  buildTextDocument(text) {
    const document = this.buildStructuredDocument("");
    document.package.document.content = text.split("\n").map(line => ({ type: "paragraph", formatting: { ...PLAIN_PARAGRAPH },
      content: [{ type: "run", formatting: { ...PLAIN_RUN }, content: line.split("\t").flatMap((piece, index) => [...(index ? [{ type: "tab" }] : []), ...(piece ? [{ type: "text", text: piece }] : [])]) }] }));
    return document;
  }

  buildStructuredDocument(rawText) {
    const lines = String(rawText || "").split("\n");
    const paragraphs = lines.map(line => {
      const trimmed = line.trim();
      const isHeading = trimmed.startsWith("# ") || /^\d+\.\s+[A-Z]/.test(trimmed);
      const cleanLine = trimmed.startsWith("# ") ? trimmed.slice(2) : line;

      return {
        type: "paragraph",
        content: [
          {
            type: "run",
            content: cleanLine ? [{ type: "text", text: cleanLine }] : [],
            formatting: {
              fontSize: isHeading ? 30 : 22,
              fontFamily: { ascii: "Carlito", hAnsi: "Carlito" },
              bold: isHeading
            }
          }
        ],
        formatting: { lineSpacing: 276 }
      };
    });

    return {
      package: {
        document: {
          content: paragraphs.length > 0 ? paragraphs : [{
            type: "paragraph",
            content: [{ type: "run", content: [{ type: "text", text: "" }], formatting: { fontSize: 22 } }],
            formatting: { lineSpacing: 276 }
          }],
          finalSectionProperties: {
            pageWidth: 12240,
            pageHeight: 15840,
            orientation: "portrait",
            marginTop: 1440,
            marginBottom: 1440,
            marginLeft: 1440,
            marginRight: 1440
          }
        },
        styles: {
          docDefaults: {
            rPr: { fontSize: 22, fontFamily: { ascii: "Carlito", hAnsi: "Carlito" } },
            pPr: { lineSpacing: 276 }
          },
          styles: newStyles()
        }
      },
      templateVariables: [],
      warnings: []
    };
  }

  /** A new document: blank, or this text ("# " lines are headings). */
  async createNew(text) {
    if (text !== undefined) WriterEngineAdapter.checkDocumentText(text);
    this.textFile = null;
    this.documentName = ownDocumentName();
    this.addedLists = null;
    this.documentName = ownDocumentName();
    this.currentDocument = this.buildStructuredDocument(text ?? "");
    this.importFidelity = "native-structured";
    this.pendingDocxBytes = null;
    this.documentVersion += 1;
    this.renderEditor();
  }

  /** Opens a file's bytes in its format. Throws a coded error instead of showing anything that is not in the file. */
  async openFile({ bytes, format }) {
    if (format.text) return this.openText(bytes);
    // a Word file with a password is an old-style compound file with the document encrypted inside
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) throw contractError("DOCUMENT_ENCRYPTED", "The document is protected with a password");
    if (bytes.length > MAX_DOCX_BYTES) throw contractError("DOCUMENT_TOO_LARGE", "The document is too large");
    const zip = ZipPackage.open(bytes);
    await zip.verify();   // a broken part would otherwise be missing without a word, and gone after the next save
    if (!zip.has("word/document.xml")) throw contractError("DOCUMENT_UNSUPPORTED", "The archive is not a Word document");
    return this.openDocx(bytes);
  }

  openText(bytes) {
    this.addedLists = null;
    const file = decodeText(bytes);
    const lineEnd = file.text.includes("\r\n") ? "\r\n" : /\r(?!\n)/u.test(file.text) ? "\r" : "\n";
    const text = file.text.replace(/\r\n?/gu, "\n");
    if (text.length > MAX_TEXT_CHARS || text.split("\n").length > MAX_TEXT_LINES) throw contractError("DOCUMENT_TOO_LARGE", "The text is too large");
    this.textFile = { encoding: file.encoding, bom: file.bom, lineEnd, text };
    this.documentName = ownDocumentName();
    this.currentDocument = this.buildTextDocument(text);
    this.importFidelity = "native-structured";
    this.pendingDocxBytes = null;
    this.documentVersion += 1;
    this.renderEditor();
  }

  openDocx(bytes) {
    this.addedLists = null;
    this.textFile = null;
    this.documentName = ownDocumentName();
    this.fileComments = commentsKey([]);
    this.documentName = ownDocumentName();
    this.originalBytes = bytes;
    this.losses = null;
    this.lossesTold = false;
    this.pendingDocxBytes = bytes;
    this.currentDocument = null;
    this.importFidelity = "loading-docx";
    this.documentVersion += 1;
    this.cutTextWatch?.later();
    this.renderEditor();
  }

  /** A Word document given as base64. */
  async open(base64) { this.openDocx(base64ToBytes(base64)); }

  renderEditor() {
    if (!this.reactRoot || !this.vendor) return;

    const handleDocChange = (updatedDoc) => {
      this.currentDocument = updatedDoc;
      this.documentVersion += 1;
      this.cutTextWatch?.later();   // the pages are painted again only after this
      if (this.importFidelity === "loading-docx") {
        this.importFidelity = "native-structured";
        this.pendingDocxBytes = null;
      }
      this.markDirty(true);
    };

    this._editorProps = {
      // The editor keeps the document in its own state once mounted and ignores a new
      // `document` prop: a change made here (appendPlainText) mounts a new one with it.
      key: `editor-${this.editorGeneration || 0}`,
      ref: this.editorRef,
      documentName: this.documentName ||= ownDocumentName(),
      docopsTransport: NO_EDITOR_AI,
      ...(this.pendingDocxBytes ? { documentBuffer: this.pendingDocxBytes } : { document: this.currentDocument }),
      onChange: handleDocChange,
      onReady: api => {
        this.editorApi = api;
        if (this.importFidelity === "loading-docx") {
          const parsed = api?.getContent?.() || api?.getDocument?.();
          if (parsed?.package?.document) {
            this.currentDocument = parsed;
            this.importFidelity = "native-structured";
            this.pendingDocxBytes = null;
            this.fileComments = commentsKey(parsed.package.document.comments);
            this.documentVersion += 1;
            this.markDirty(Boolean(this.openedUnsaved));
            this.losses = this.findFileLosses();
          }
        }
        // a change came before the document could be compared: what the file loses is not known, so it is said
        if (this.originalBytes && !this.losses && this.importFidelity === "native-structured") this.losses = Promise.resolve(NOT_COMPARED);
        if (this.losses && !this.lossesTold) {
          this.lossesTold = true;
          void this.losses.then(losses => this.shellApp.documentWouldLose?.(this, losses));
        }
        if (this.textFile) this._checkTextKept(api);
        this.shellApp?.uiController?.register?.();
      },
      onError: error => {
        this.log.error("Writer editor failed", { message: error?.message });
        if (this.importFidelity !== "loading-docx") return;
        this.importFidelity = "unknown";
        this.pendingDocxBytes = null;
        this.shellApp.documentUnopened?.(this, contractError("DOCUMENT_DAMAGED", "The editor could not read the document"));
      },
      onCommentsChange: comments => {   // an answered, resolved or deleted comment is a change like any other
        if (this.importFidelity === "loading-docx" || commentsKey(comments) === (this.knownComments ?? this.fileComments)) return;
        this.knownComments = commentsKey(comments);
        this.documentVersion += 1;
        this.markDirty(true);
      },
      // the editor's own Ctrl+S, Ctrl+O, Ctrl+N and Ctrl+P: Office does these. Without onSave it would download a copy.
      onSave: () => {}, onRequestOpen: () => {}, onNew: () => {},
      // Office's own Ctrl+P has opened the print window already, also with the cursor in the text: a second call here
      // opened a second one. Only while Office takes the pages from the editor may the editor print.
      onExportPdf: () => !this._printing,
      ...(this.author ? { author: this.author } : {}),
      chrome: "embedded"
    };
    this._drawEditor();
  }

  /** Draws the editor with its words in the person's language; the open document and its undo steps stay as they are. */
  _drawEditor() {
    if (!this.reactRoot || !this._editorProps) return;
    const { React, DocxEditor } = this.vendor, language = this.appClient?.tx?.currentLanguage || "en";
    if (this._words?._lang !== language) this._words = writerWords((text) => this.t(text), language);
    this.reactRoot.render(React.createElement("div", { style: { width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" } },
      React.createElement(DocxEditor, { ...this._editorProps, i18n: this._words })));
  }

  onLanguageChanged() { this._drawEditor(); }

  /** Characters the editor cannot hold (a control character, for example) must not vanish from the file with the next save. */
  _checkTextKept(api) {
    const held = api?.getEditorRef?.()?.getDocument?.();
    if (!held?.package?.document || this._textChecked) return;
    this._textChecked = true;
    if (this.plainText({ whole: true, document: held }) !== this.textFile.text) this.shellApp.documentSaveAsOnly?.(this, "content");
  }

  markDirty(value) {
    if (this.session && this.shellApp.markTabDirty) this.shellApp.markTabDirty(this.session, value);
    else this.shellApp.markActiveTabDirty(value);
  }

  canExportDocx() {
    const api = this.editorApi;
    return this.importFidelity === "native-structured" && Boolean(api
      && (typeof api.export === "function" || typeof api.exportDocx === "function" || typeof api.save === "function"));
  }

  canSave(extension) { return extension === ".docx" ? this.canExportDocx() : Boolean(this.textFile && this.currentDocument); }

  /** The complete document in this format; a text file keeps its encoding and line ends. */
  async exportBytes(extension) {
    if (extension === ".docx") {
      const view = this.editorView();
      this.addedLists ||= new Map();
      if (view) settleLists(view, listKinds(this.currentDocument?.package?.numbering), this.addedLists);
      const bytes = await defineStyles(await defineLists(await this.exportDocxBytes(), this.addedLists), view), comments = commentsKey(this.editorApi.getComments?.());
      return comments === (this.fileComments ?? commentsKey([])) ? bytes : writeComments(bytes, this.editorApi.commentParts());
    }
    return encodeDocument(this.plainText({ whole: true }).split("\n").join(this.textFile.lineEnd), this.textFile);
  }

  async exportDocxBytes() {
    const api = this.editorApi;
    const exporter = api?.export || api?.exportDocx || api?.save;
    if (typeof exporter !== "function") throw contractError("DOCUMENT_EXPORT_NOT_READY", "Writer DOCX exporter is not ready");
    // Always the whole document. The editor's own default writes only what changed since its last export into the bytes it
    // opened, and forgets a change that was exported before it had settled: the next save would drop it without a word.
    const result = await exporter.call(api, { selective: false });
    const bytes = result instanceof ArrayBuffer ? new Uint8Array(result)
      : result instanceof Uint8Array ? result : null;
    if (!bytes || bytes.length < 100 || bytes.length > MAX_DOCX_BYTES
      || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04
      || !containsZipEntry(bytes, "[Content_Types].xml") || !containsZipEntry(bytes, "word/document.xml")) {
      throw contractError("DOCUMENT_EXPORT_INVALID", "Writer exporter did not return a complete DOCX archive");
    }
    return bytes;
  }

  /** What the file would lose if it was saved now, even with nothing changed: found once after opening (DocumentLosses.js). */
  async findFileLosses() {
    if (!this.originalBytes) return [];
    let losses;
    // a recovery copy no longer has what the file would lose: the file itself is compared with the copy
    try { losses = this.keptLosses || await findLosses(this.keptOriginal || this.originalBytes, this.keptOriginal ? this.originalBytes : await this.exportBytes(".docx")); }
    catch (error) { losses = [{ ...NOT_COMPARED[0], problem: error?.message || "" }]; }
    if (losses.length) this.log.warn("The Word document has content the editor does not keep", { losses });
    return losses;
  }

  /** What saving in this format would lose: `{ losses }` of the file, `{ id, message }` of what is on screen, or null. */
  async lossesIn(extension) {
    if (extension !== ".docx") {
      if (!this.hasRichContent()) return null;
      return { id: "formatting", message: this.t("A {extension} file holds only text. Formatting, tables and pictures you added will not be saved. Use Save As to keep them in a Word document.", { extension }) };
    }
    return { losses: await (this.losses || (this.originalBytes ? NOT_COMPARED : [])) };
  }

  /** The file holds what is on screen from now on: nothing more can be lost from it. */
  fileWritten(bytes, extension) {
    if (extension !== ".docx") return;
    Object.assign(this, { originalBytes: bytes, keptOriginal: null, keptLosses: null, losses: Promise.resolve([]) });
  }

  /** Does a text file's document hold more than text? */
  hasRichContent() {
    if (!this.textFile) return false;
    const plain = (formatting, allowed) => Object.entries(formatting || {}).every(([key, value]) => value === null || value === undefined || value === false || (key in allowed && (typeof value === "object" || value === allowed[key])));
    const rich = (node) => {
      if (!node || typeof node !== "object") return false;
      if (node.type === "paragraph") return !plain(node.formatting, PLAIN_PARAGRAPH) || Boolean(node.listRendering) || (node.content || []).some(rich);
      if (node.type === "run") return !plain(node.formatting, { ...PLAIN_RUN, fontSizeCs: PLAIN_RUN.fontSize }) || (node.content || []).some(rich);
      return !["text", "tab", "break"].includes(node.type);
    };
    return this.structuredParagraphs().some(rich);
  }

  /** The pages as the editor lays them out for paper. It writes them into a new window; this takes them from there. */
  async printable() {
    let page = "";
    const { open } = window;
    this._printing = true;
    window.open = () => ({ closed: true, document: { write(html) { page += html; }, close() {} } });
    try { await this.editorApi.print(); } finally { window.open = open; this._printing = false; }
    const parsed = new DOMParser().parseFromString(page, "text/html"), pages = parsed.querySelector(".paged-editor__pages");
    if (!pages) throw contractError("DOCUMENT_EXPORT_NOT_READY", "The editor has no pages to print yet");
    const fonts = new URL("../../vendor/", import.meta.url).href;
    const css = [...parsed.querySelectorAll("style")].map(style => style.textContent).join("\n").replace(/url\((["']?)\.\//gu, (_match, quote) => `url(${quote}${fonts}`);
    return { html: pages.outerHTML, css: `${css}\n@media print { body { margin: 0; } } * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }` };
  }

  async createRecoverySnapshot() {
    return this.currentDocument;
  }

  /** One editing command of the editor itself, so the change is in the document, can be undone and is saved. */
  async execFormatting(command, value = null) {
    const api = this.editorApi;
    if (!api) return false;
    const heading = /^<h([1-6])>$/u.exec(value || "");
    const [name, argument] = {
      bold: ["toggleBold"], italic: ["toggleItalic"], underline: ["toggleUnderline"], strikeThrough: ["toggleStrike"],
      hiliteColor: ["setHighlight", "yellow"], foreColor: ["setTextColor", { rgb: String(value || "").replace(/^#/u, "").toUpperCase() }], fontName: ["setFontFamily", value], fontSize: ["setFontSize", Number(value) * 2],
      justifyLeft: ["setAlignment", "left"], justifyCenter: ["setAlignment", "center"], justifyRight: ["setAlignment", "right"], justifyFull: ["setAlignment", "both"],
      insertUnorderedList: ["toggleBulletList"], insertOrderedList: ["toggleNumberedList"],
      formatBlock: heading ? ["applyStyle", `Heading${heading[1]}`] : ["clearStyle"]
    }[command] || [];
    if (!name) return document.execCommand(command, false, value);   // the editor takes over what the browser changed
    const done = await this.runCommand(name, argument);
    if (!done) this.log.warn("A formatting command had no effect", { command: name });
    this.focusEditor();
    return done;
  }

  /** A command of the editor on what is chosen. A style the document doesn't define is defined first. */
  runCommand(name, value) {
    return this.editorApi.executeCommand(name, name === "applyStyle" ? ensureStyle(this.currentDocument, value) : value);
  }

  focusEditor() { this.editorView()?.focus?.(); }
  editorView() { return this.editorApi?.getEditorRef?.()?.getView?.() || null; }

  /** Run a change on the editor's own state: `change(state)` returns a transaction. */
  _edit(change) {
    const view = this.editorView();
    if (!view) return false;
    const transaction = change(view.state);
    if (!transaction) return false;
    view.dispatch(transaction.scrollIntoView());
    view.focus();
    return true;
  }

  insertTable(rows = 2, columns = 2) {
    return this._edit(({ schema, selection, tr }) => {
      const { table, tableRow, tableCell, paragraph } = schema.nodes;
      if (!table || !tableRow || !tableCell) return null;
      const row = () => tableRow.create(null, Array.from({ length: columns }, () => tableCell.createAndFill()));
      return tr.insert(selection.$from.after(1), [table.create(null, Array.from({ length: rows }, row)), paragraph.create()]);
    });
  }

  /** A picture at the cursor. */
  insertPicture(picture) { return this._edit(({ schema, tr }) => tr.replaceSelectionWith(schema.nodes.image.create(picture))); }

  insertPageBreak() {
    return this._edit(({ schema, selection, tr }) => schema.nodes.pageBreak ? tr.insert(selection.$from.after(1), [schema.nodes.pageBreak.create(), schema.nodes.paragraph.create()]) : null);
  }

  insertLink(url) {
    return this._edit(({ schema, selection, tr }) => {
      const { hyperlink } = schema.marks;
      if (!hyperlink) return null;
      const mark = hyperlink.create({ href: url });
      return selection.empty ? tr.insert(selection.from, schema.text(url, [mark])) : tr.addMark(selection.from, selection.to, mark);
    });
  }

  undo() { return this.editorApi?.undo?.() ?? false; }

  redo() { return this.editorApi?.redo?.() ?? false; }

  // The editor has these windows and panels; its own shortcuts open them, in the document on screen only.
  _shortcut(key, modifiers = {}) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, cancelable: true, ...modifiers }));
  }
  find(isReplace = false) { this._shortcut(isReplace ? "h" : "f"); }
  newComment() { this._shortcut("m", { altKey: true }); }
  toggleOutline() { this._shortcut("h", { shiftKey: true }); }
  pageSetup() { this.editorApi?.openPageSetup?.(); }
  get tracksChanges() { return this.editorApi?.getDocumentMode?.() === "suggesting"; }
  setTrackChanges(on) {
    this.editorApi?.setDocumentMode?.(on ? "suggesting" : "editing");
    this.ribbonBar.showTracking?.(on);
  }

  structuredParagraphs(document = this.currentDocument) {
    const paragraphs = document?.package?.document?.content;
    if (!Array.isArray(paragraphs)) throw Object.assign(new Error("Writer document structure is not supported"), { code: "DOCUMENT_FORMAT_UNSUPPORTED" });
    return paragraphs;
  }

  /**
   * The document's text, one line for a paragraph or a row of a table, whose cells are apart by tabs. `whole` has no limit
   * and keeps text that a tracked change deleted: it is what a text file is saved from.
   */
  plainText({ whole = false, document } = {}) {
    let visited = 0, length = 0;
    const isBlock = node => node?.type === "paragraph" || Array.isArray(node?.rows);
    const read = node => {
      if (!node || typeof node !== "object") return "";
      if (++visited > 100_000 && !whole) throw Object.assign(new Error("Writer document is too complex for text search"), { code: "DOCUMENT_TOO_LARGE" });
      if (node.type === "text" && typeof node.text === "string") {
        length += node.text.length;
        if (length > 2_000_000 && !whole) throw Object.assign(new Error("Writer document text exceeds search limit"), { code: "DOCUMENT_TOO_LARGE" });
        return node.text;
      }
      if (node.type === "tab") return "\t";
      if (node.type === "break") return "\n";
      if (!whole && (node.type === "deletion" || node.type === "moveFrom")) return "";
      if (Array.isArray(node.rows)) return node.rows.map(row => (row.cells || []).map(cell => (cell.content || []).map(read).join(" ")).join("\t")).join("\n");
      return Array.isArray(node.content) ? node.content.map(read).join(node.content.some(isBlock) ? "\n" : "") : "";
    };
    return this.structuredParagraphs(document).map(read).join("\n");
  }

  /** The document's text as the person sees it now (what they typed included), a part at a time; its last line and its headings separately. */
  readText({ maxChars = 8000, from = 0 } = {}) {
    const text = this.plainText(), lines = text.split("\n"), end = from + maxChars;
    const last = [...lines].reverse().find(line => line.trim()) ?? "", headings = this.headings();
    return { text: text.slice(from, end), truncated: text.length > end, ...(text.length > end ? { nextFrom: end } : {}), paragraphCount: lines.length, lastLine: last.slice(0, 2000),
      headings: headings.slice(0, 100), headingCount: headings.length, documentVersion: this.documentVersion };
  }

  headings() {
    return this.structuredParagraphs().flatMap(paragraph => {
      const level = headingLevel(this.currentDocument, paragraph?.formatting?.styleId);
      return level ? [{ level, text: this.plainText({ document: { package: { document: { content: [paragraph] } } } }).slice(0, 200) }] : [];
    });
  }

  findText(query) {
    if (typeof query !== "string" || !query.trim() || query.length > 256) throw Object.assign(new Error("Search query must be 1–256 characters"), { code: "INVALID_SEARCH_QUERY" });
    const haystack = this.plainText().toLocaleLowerCase();
    const needle = query.toLocaleLowerCase();
    let matches = 0;
    let cursor = 0;
    while ((cursor = haystack.indexOf(needle, cursor)) !== -1) { matches += 1; cursor += needle.length; }
    return { matches, documentVersion: this.documentVersion };
  }

  appendPlainText(text) {
    if (typeof text !== "string" || !text || text.length > 16_384 || text.includes("\0")) throw Object.assign(new Error("Plain text must be 1–16384 characters without NUL"), { code: "INVALID_DOCUMENT_TEXT" });
    const lines = text.split("\n");
    if (lines.length > 512) throw Object.assign(new Error("Too many paragraphs in one operation"), { code: "INVALID_DOCUMENT_TEXT" });
    const paragraphs = this.structuredParagraphs(), view = this.editorView();
    if (view) {   // a change of the editor's own: it can be undone, and it is marked while changes are tracked
      this.edits.append(lines);
      return { documentVersion: this.documentVersion, paragraphCount: lines.length, paragraphStart: paragraphs.length };
    }
    const added = lines.map(line => ({ type: "paragraph", content: [{ type: "run", content: [{ type: "text", text: line }],
      formatting: { fontSize: 22, fontFamily: { ascii: "Carlito", hAnsi: "Carlito" } } }], formatting: { lineSpacing: 276 } }));
    this.currentDocument = { ...this.currentDocument, package: { ...this.currentDocument.package,
      document: { ...this.currentDocument.package.document, content: [...paragraphs, ...added] } } };
    this.documentVersion += 1;
    this.pendingDocxBytes = null;
    this.editorGeneration = (this.editorGeneration || 0) + 1;
    this.cutTextWatch?.later();
    this.renderEditor();
    this.markDirty(true);
    return { documentVersion: this.documentVersion, paragraphCount: added.length, paragraphStart: paragraphs.length };
  }

  /** Text a new document can be made from (office.writer.make-docx): 1–16384 characters, no NUL, at most 512 lines. */
  static checkDocumentText(text) {
    if (typeof text !== "string" || !text.trim() || text.length > 16_384 || text.includes("\0")) throw Object.assign(new Error("Document text must be 1–16384 characters without NUL"), { code: "INVALID_DOCUMENT_TEXT" });
    if (text.split("\n").length > 512) throw Object.assign(new Error("Too many paragraphs in one operation"), { code: "INVALID_DOCUMENT_TEXT" });
  }

  get zoom() { return this.editorApi?.getZoom?.() || 1; }
  adjustZoom(delta) { this.setZoom(this.zoom + delta); }

  get _outline() { return Boolean(this.canvasWrapper?.querySelector(".docx-outline-nav")); }

  /** What of the document is on screen, and how. */
  view() { return { outline: this._outline, zoom: Math.round(this.zoom * 100), pages: this.canvasWrapper?.querySelectorAll(".layout-page").length || 0 }; }

  setView({ zoom, page, outline }) {
    const pages = this.canvasWrapper.querySelectorAll(".layout-page");
    if (page > pages.length) throw contractError("PAGE_MISSING", `This document has ${pages.length} pages`);
    if (zoom) this.setZoom(zoom / 100);
    if (outline !== undefined && outline !== this._outline) this.toggleOutline();
    if (page) pages[page - 1].scrollIntoView({ block: "start" });
  }

  setZoom(value) { this.editorApi?.setZoom?.(Math.round(Math.max(0.5, Math.min(2.5, value)) * 100) / 100); }

  destroy() {
    this._disposed = true;
    this.cutTextWatch?.stop();
    if (this.reactRoot) {
      try {
        this.reactRoot.unmount();
      } catch {}
      this.reactRoot = null;
    }
    this.editorApi = null;
    this.editorRef = null;
    this.pendingDocxBytes = null;
  }
}
