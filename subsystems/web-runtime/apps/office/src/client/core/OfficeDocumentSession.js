import { SimpleEventEmitter } from "@appmage/app-sdk";

export class OfficeDocumentSession extends SimpleEventEmitter {
  constructor({ id, type, title, path = null, format = null, initialContent = null, isUntitled = false }) {
    super();
    this.id = id || `session-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.type = type; // "writer" | "sheets" | "slides" | "pdf"
    this.title = title || "Untitled";
    this.path = path;
    this.format = format; // "docx", "xlsx", "pptx", "pdf", "odt", "ods", "odp", "txt", "md", "csv", "tsv"
    this.initialContent = initialContent;
    this.isUntitled = isUntitled;

    this.dirty = false;
    this.saving = false;
    this.saveError = null;
    this.lastSavedTimestamp = path ? Date.now() : null;
    this.lastModifiedTimestamp = null;
    this.fileStats = null; // { mtime, size, inode }

    // Engine attachment
    this.engineAdapter = null;
    this.hostElement = null;

    // View state
    this.zoom = 1.0;
    this.activeSheetId = null;
    this.activeSlideIndex = 0;
    this.activePdfPage = 1;
    this.totalPdfPages = 1;
    this.cursorStats = { words: 0, characters: 0, page: 1, totalPages: 1 };
  }

  setDirty(isDirty = true) {
    if (this.dirty === isDirty) return;
    this.dirty = isDirty;
    this.emit("dirty-change", { sessionId: this.id, dirty: this.dirty });
  }

  setPath(newPath, newTitle = null) {
    this.path = newPath;
    if (newTitle) this.title = newTitle;
    this.isUntitled = false;
    this.emit("path-change", { sessionId: this.id, path: this.path, title: this.title });
  }

  updateCursorStats(stats) {
    this.cursorStats = { ...this.cursorStats, ...stats };
    this.emit("stats-change", { sessionId: this.id, stats: this.cursorStats });
  }

  attachEngine(adapter, hostElement) {
    this.engineAdapter = adapter;
    this.hostElement = hostElement;
  }

  detachEngine() {
    if (this.engineAdapter) {
      try {
        this.engineAdapter.destroy();
      } catch (e) {
        // Safe destroy
      }
      this.engineAdapter = null;
    }
    if (this.hostElement) {
      this.hostElement.replaceChildren();
      this.hostElement = null;
    }
  }
}
