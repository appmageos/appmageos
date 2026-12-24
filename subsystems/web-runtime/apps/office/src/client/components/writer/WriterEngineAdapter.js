import { DesktopComponentBase, contractError } from "@appmage/app-sdk";
import { WriterRibbonBar } from "./WriterRibbonBar.js";
import { base64ToBytes, decodeText, encodeText } from "../../core/OfficeFormats.js";
import { ZipPackage } from "../../core/ZipPackage.js";

const MAX_DOCX_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000, MAX_TEXT_LINES = 20_000;
/** Elements an export may leave out without the person missing anything: spelling marks, old page positions and the like. */
const NOT_MISSED = /^w:(?:proofErr|lastRenderedPageBreak|noProof|lang|webHidden|smartTag|smartTagPr|permStart|permEnd|autoSpaceDE|autoSpaceDN|adjustRightInd|snapToGrid|kern|szCs|bCs|iCs)$/u;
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
  }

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

    const { ReactDOM } = this.vendor;
    this.reactRoot = ReactDOM.createRoot(this.canvasWrapper);
    this.editorRef = this.vendor.React.createRef();
  }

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
          }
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
    const file = decodeText(bytes);
    const lineEnd = file.text.includes("\r\n") ? "\r\n" : /\r(?!\n)/u.test(file.text) ? "\r" : "\n";
    const text = file.text.replace(/\r\n?/gu, "\n");
    if (text.length > MAX_TEXT_CHARS || text.split("\n").length > MAX_TEXT_LINES) throw contractError("DOCUMENT_TOO_LARGE", "The text is too large");
    this.textFile = { encoding: file.encoding, bom: file.bom, lineEnd, text };
    this.saveAsOnly = file.exact ? null : "encoding";
    this.documentName = ownDocumentName();
    this.currentDocument = this.buildTextDocument(text);
    this.importFidelity = "native-structured";
    this.pendingDocxBytes = null;
    this.documentVersion += 1;
    this.renderEditor();
  }

  openDocx(bytes) {
    this.textFile = null;
    this.documentName = ownDocumentName();
    this.originalBytes = bytes;
    this.pendingDocxBytes = bytes;
    this.currentDocument = null;
    this.importFidelity = "loading-docx";
    this.documentVersion += 1;
    this.renderEditor();
  }

  /** A Word document given as base64. */
  async open(base64) { this.openDocx(base64ToBytes(base64)); }

  renderEditor() {
    if (!this.reactRoot || !this.vendor) return;
    const { React, DocxEditor } = this.vendor;

    const handleDocChange = (updatedDoc) => {
      this.currentDocument = updatedDoc;
      this.documentVersion += 1;
      if (this.importFidelity === "loading-docx") {
        this.importFidelity = "native-structured";
        this.pendingDocxBytes = null;
      }
      this.markDirty(true);
    };

    const element = React.createElement(
      "div",
      {
        style: { width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }
      },
      React.createElement(DocxEditor, {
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
              this.documentVersion += 1;
              this.markDirty(false);
              this.lostParts = this.findLostParts();
            }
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
        chrome: "embedded"
      })
    );

    this.reactRoot.render(element);
  }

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
    const api = this.editorApi || this.editorRef?.current;
    return this.importFidelity === "native-structured" && Boolean(api
      && (typeof api.export === "function" || typeof api.exportDocx === "function" || typeof api.save === "function"));
  }

  canSave(extension) { return extension === ".docx" ? this.canExportDocx() : Boolean(this.textFile && this.currentDocument); }

  /** The complete document in this format; a text file keeps its encoding and line ends. */
  async exportBytes(extension) {
    if (extension === ".docx") return this.exportDocxBytes();
    return encodeText(this.plainText({ whole: true }).split("\n").join(this.textFile.lineEnd), this.textFile);
  }

  async exportDocxBytes() {
    const api = this.editorApi || this.editorRef?.current;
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

  /** The kinds of content the editor drops from this file even when nothing is changed, found once after opening. */
  async findLostParts() {
    if (!this.originalBytes) return [];
    try {
      const kinds = async (bytes) => {
        const zip = ZipPackage.open(bytes), found = new Set();
        for (const name of zip.names()) {
          if (/^word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/u.test(name)) for (const [, tag] of (await zip.text(name)).matchAll(/<([a-zA-Z]\w*:\w+)/gu)) found.add(tag);
          else if (!/\/$|^docProps\/|\.rels$|^customXml\//u.test(name)) found.add(`part ${name.replace(/\d+(?=\.\w+$)/u, "")}`);
        }
        return found;
      };
      const [before, after] = [await kinds(this.originalBytes), await kinds(await this.exportDocxBytes())];
      const lost = [...before].filter(kind => !after.has(kind) && !NOT_MISSED.test(kind));
      if (lost.length) this.log.warn("The Word document has content the editor does not keep", { lost: lost.slice(0, 20) });
      return lost;
    } catch (error) {
      this.log.warn("The Word document could not be checked for content the editor drops", { message: error?.message });
      return [];
    }
  }

  /** What saving in this format would lose, as a question for the person; null when nothing is. */
  async lossesIn(extension) {
    if (extension !== ".docx") {
      if (!this.hasRichContent()) return null;
      return { id: "formatting", message: this.t("A {extension} file holds only text. Formatting, tables and pictures you added will not be saved. Use Save As to keep them in a Word document.", { extension }) };
    }
    const lost = await (this.lostParts || []);
    if (!lost.length) return null;
    return { id: "parts", message: this.t("This document has parts that Office can't keep, such as form fields or special contents. Their text stays, but they stop working in the saved file. Use Save As to keep the original.") };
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

  async export(format = "pdf") {
    return this.currentDocument;
  }

  async print() {
    window.print();
  }

  async createRecoverySnapshot() {
    return this.currentDocument;
  }

  focusEditor() { this.editorView()?.focus?.(); }
  editorView() { return this.editorApi?.getEditorRef?.()?.getView?.() || null; }

  execFormatting(cmd, val = null) {
    document.execCommand(cmd, false, val);
    this.shellApp.markActiveTabDirty(true);
  }

  undo() {
    document.execCommand("undo");
  }

  redo() {
    document.execCommand("redo");
  }

  find(isReplace = false) {}

  structuredParagraphs(document = this.currentDocument) {
    const paragraphs = document?.package?.document?.content;
    if (!Array.isArray(paragraphs)) throw Object.assign(new Error("Writer document structure is not supported"), { code: "DOCUMENT_FORMAT_UNSUPPORTED" });
    return paragraphs;
  }

  /** The document's text, one line for a paragraph. `whole` has no limit: it is what a text file is saved from. */
  plainText({ whole = false, document } = {}) {
    const paragraphs = this.structuredParagraphs(document);
    let visited = 0;
    let length = 0;
    return paragraphs.map(paragraph => {
      const runs = [];
      const stack = [paragraph];
      while (stack.length) {
        const node = stack.pop();
        if (++visited > 100_000 && !whole) throw Object.assign(new Error("Writer document is too complex for text search"), { code: "DOCUMENT_TOO_LARGE" });
        if (!node || typeof node !== "object") continue;
        if (node.type === "text" && typeof node.text === "string") {
          length += node.text.length;
          if (length > 2_000_000 && !whole) throw Object.assign(new Error("Writer document text exceeds search limit"), { code: "DOCUMENT_TOO_LARGE" });
          runs.push(node.text);
        }
        else if (node.type === "tab") runs.push("\t");
        else if (node.type === "break") runs.push("\n");
        if (Array.isArray(node.content)) for (let index = node.content.length - 1; index >= 0; index -= 1) stack.push(node.content[index]);
      }
      return runs.join("");
    }).join("\n");
  }

  /** The document's text as the person sees it now (what they typed included), bounded; its last line separately. */
  readText({ maxChars = 8000 } = {}) {
    const text = this.plainText();
    const lines = text.split("\n");
    const last = [...lines].reverse().find(line => line.trim()) ?? "";
    return { text: text.slice(0, maxChars), truncated: text.length > maxChars, paragraphCount: lines.length, lastLine: last.slice(0, 2000), documentVersion: this.documentVersion };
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
    const paragraphs = this.structuredParagraphs();
    const added = lines.map(line => ({ type: "paragraph", content: [{ type: "run", content: [{ type: "text", text: line }],
      formatting: { fontSize: 22, fontFamily: { ascii: "Carlito", hAnsi: "Carlito" } } }], formatting: { lineSpacing: 276 } }));
    this.currentDocument = { ...this.currentDocument, package: { ...this.currentDocument.package,
      document: { ...this.currentDocument.package.document, content: [...paragraphs, ...added] } } };
    this.documentVersion += 1;
    this.pendingDocxBytes = null;
    this.editorGeneration = (this.editorGeneration || 0) + 1;
    this.renderEditor();
    this.markDirty(true);
    return { documentVersion: this.documentVersion, paragraphCount: added.length, paragraphStart: paragraphs.length };
  }

  /** Text a new document can be made from (office.writer.make-docx): 1–16384 characters, no NUL, at most 512 lines. */
  static checkDocumentText(text) {
    if (typeof text !== "string" || !text.trim() || text.length > 16_384 || text.includes("\0")) throw Object.assign(new Error("Document text must be 1–16384 characters without NUL"), { code: "INVALID_DOCUMENT_TEXT" });
    if (text.split("\n").length > 512) throw Object.assign(new Error("Too many paragraphs in one operation"), { code: "INVALID_DOCUMENT_TEXT" });
  }

  adjustZoom(delta) {
    const vp = this.canvasWrapper?.querySelector(".docx-editor-viewport");
    if (vp) {
      const current = parseFloat(vp.style.zoom || "1");
      const next = Math.max(0.5, Math.min(2.5, current + delta));
      vp.style.zoom = String(next);
    }
  }

  setZoom(val) {
    const vp = this.canvasWrapper?.querySelector(".docx-editor-viewport");
    if (vp) {
      vp.style.zoom = String(val);
    }
  }

  destroy() {
    this._disposed = true;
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
