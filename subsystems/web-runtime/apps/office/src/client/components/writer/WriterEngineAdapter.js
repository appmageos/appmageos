import { DesktopComponentBase } from "@appmage/app-sdk";
import { WriterRibbonBar } from "./WriterRibbonBar.js";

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

function containsZipEntry(bytes, name) {
  const needle = new TextEncoder().encode(name);
  outer: for (let start = 0; start <= bytes.length - needle.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1) if (bytes[start + index] !== needle[index]) continue outer;
    return true;
  }
  return false;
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

  /** A new document: blank (a placeholder line), or this text ("# " lines are headings). */
  async createNew(text) {
    if (text !== undefined) WriterEngineAdapter.checkDocumentText(text);
    this.currentDocument = this.buildStructuredDocument(text ?? "Start typing your document here...\n");
    this.importFidelity = "native-structured";
    this.pendingDocxBytes = null;
    this.documentVersion += 1;
    this.renderEditor();
  }

  async open(serializedContent) {
    try {
      let docObject = null;
      let decodedText = "";

      if (typeof serializedContent === "object" && serializedContent !== null) {
        docObject = serializedContent;
      } else if (typeof serializedContent === "string" && serializedContent.length > 0) {
        const clean = (serializedContent.includes(",") ? serializedContent.split(",")[1] : serializedContent).replace(/[\r\n\s]/g, "");

        // 1. Check if base64-encoded JSON (e.g. starts with eyJ = '{"')
        if (clean.startsWith("eyJ")) {
          try {
            const jsonStr = atob(clean);
            const parsed = JSON.parse(jsonStr);
            if (parsed && (parsed.package || parsed.styles || parsed.document)) {
              docObject = parsed;
            }
          } catch {}
        }

        // 2. Check if direct JSON string
        if (!docObject && (serializedContent.trim().startsWith("{") || serializedContent.trim().startsWith("["))) {
          try {
            const parsed = JSON.parse(serializedContent);
            if (parsed && (parsed.package || parsed.styles || parsed.document)) {
              docObject = parsed;
            }
          } catch {}
        }

        // A genuine DOCX must be parsed by the editor itself, not flattened
        // to text by Mammoth and then silently overwritten as a lossy file.
        if (!docObject && clean.startsWith("UEs")) {
          const binary = atob(clean);
          if (binary.length < 100 || binary.length > 8 * 1024 * 1024
            || binary.charCodeAt(0) !== 0x50 || binary.charCodeAt(1) !== 0x4b) {
            throw Object.assign(new Error("DOCX input is not a bounded ZIP archive"), { code: "DOCUMENT_IMPORT_INVALID" });
          }
          this.pendingDocxBytes = Uint8Array.from(binary, character => character.charCodeAt(0));
          this.currentDocument = null;
          this.importFidelity = "loading-docx";
          this.documentVersion += 1;
          this.renderEditor();
          return;
        }

        // 3. Check if binary DOCX archive via Mammoth
        if (!docObject) {
          try {
            await loadScript(new URL("../../vendor/mammoth.browser.min.js", import.meta.url).href);
            if (window.mammoth) {
              const binaryStr = atob(clean);
              const len = binaryStr.length;
              const bytes = new Uint8Array(len);
              for (let i = 0; i < len; i++) {
                bytes[i] = binaryStr.charCodeAt(i);
              }
              const result = await window.mammoth.extractRawText({ arrayBuffer: bytes.buffer });
              if (result?.value && result.value.trim().length > 0) {
                decodedText = result.value;
              }
            }
          } catch (e) {}
        }

        if (!docObject && !decodedText) {
          // 4. Plain text fallback
          decodedText = serializedContent;
        }
      }

      if (docObject) {
        this.currentDocument = docObject;
        this.importFidelity = "native-structured";
        this.pendingDocxBytes = null;
      } else {
        this.currentDocument = this.buildStructuredDocument(decodedText || "");
        this.importFidelity = decodedText ? "text-extracted" : "unknown";
      }
    } catch (err) {
      this.log.error("Failed to parse document:", err);
      this.currentDocument = this.buildStructuredDocument("Error loading document.");
      this.importFidelity = "unknown";
      this.pendingDocxBytes = null;
    }
    this.documentVersion += 1;
    this.renderEditor();
  }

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
      this.shellApp.markActiveTabDirty(true);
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
              this.shellApp.markActiveTabDirty(false);
            }
          }
          this.shellApp?.uiController?.register?.();
        },
        onError: error => {
          this.importFidelity = "unknown";
          this.pendingDocxBytes = null;
          this.log.error("Writer DOCX import failed", error);
        },
        chrome: "embedded"
      })
    );

    this.reactRoot.render(element);
  }

  async save() {
    return this.currentDocument;
  }

  canExportDocx() {
    const api = this.editorApi || this.editorRef?.current;
    return this.importFidelity === "native-structured" && Boolean(api
      && (typeof api.export === "function" || typeof api.exportDocx === "function" || typeof api.save === "function"));
  }

  async exportDocxBytes() {
    const api = this.editorApi || this.editorRef?.current;
    const exporter = api?.export || api?.exportDocx || api?.save;
    if (typeof exporter !== "function") throw Object.assign(new Error("Writer DOCX exporter is not ready"), { code: "DOCUMENT_EXPORT_NOT_READY" });
    const result = await exporter.call(api, { selective: false });
    const bytes = result instanceof ArrayBuffer ? new Uint8Array(result)
      : result instanceof Uint8Array ? result : null;
    if (!bytes || bytes.length < 100 || bytes.length > 8 * 1024 * 1024
      || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04
      || !containsZipEntry(bytes, "[Content_Types].xml") || !containsZipEntry(bytes, "word/document.xml")) {
      throw Object.assign(new Error("Writer exporter did not return a bounded DOCX archive"), { code: "DOCUMENT_EXPORT_INVALID" });
    }
    return bytes;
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

  structuredParagraphs() {
    const paragraphs = this.currentDocument?.package?.document?.content;
    if (!Array.isArray(paragraphs)) throw Object.assign(new Error("Writer document structure is not supported"), { code: "DOCUMENT_FORMAT_UNSUPPORTED" });
    return paragraphs;
  }

  plainText() {
    const paragraphs = this.structuredParagraphs();
    let visited = 0;
    let length = 0;
    return paragraphs.map(paragraph => {
      const runs = [];
      const stack = [paragraph];
      while (stack.length) {
        const node = stack.pop();
        if (++visited > 100_000) throw Object.assign(new Error("Writer document is too complex for text search"), { code: "DOCUMENT_TOO_LARGE" });
        if (!node || typeof node !== "object") continue;
        if (node.type === "text" && typeof node.text === "string") {
          length += node.text.length;
          if (length > 2_000_000) throw Object.assign(new Error("Writer document text exceeds search limit"), { code: "DOCUMENT_TOO_LARGE" });
          runs.push(node.text);
        }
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
    this.shellApp.markActiveTabDirty(true);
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
