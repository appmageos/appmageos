import { contractError, documentReference, requireDocument, versionNumbers, encodingLabel, fileTypes, lineEndingLabel, TerminalSessionAccess } from "@appmage/app-sdk";

export const SEARCH_DIRECTIONS = ["next", "previous"];
export const REPLACE_SCOPES = ["current", "all"];
export const EDITOR_MODES = ["code", "wysiwyg"];
const INLINE_MARKS = Object.freeze({ bold: "bold", italic: "italic", underline: "underline", strike: "strike", code: "code" });
export const FORMATS = ["bold", "italic", "underline", "strike", "code", "codeBlock", "h1", "h2", "h3", "bulletList", "orderedList", "blockquote", "hr"];
const TAB_LIMIT = 64;
const TITLE_MAX = 256;
const PATH_MAX = 4096;
const MAX_OPEN_BYTES = 5_000_000;
const diskNumbers = versionNumbers();
const CONTROL = /[\u0000-\u001f\u007f]/u;
const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * Text Editor domain: the ONE place Text Editor operations are validated and executed. Menus, toolbar buttons, hotkeys and the
 * agent contract call these methods through the shared command executor. It wraps the live editor shell and DELEGATES to the
 * shell's existing editing, search and save code, so no second human/agent implementation of those paths exists. `isLive()` is
 * evaluated on every call: a command aimed at a window that has since been replaced fails as STALE_TARGET.
 *
 * Save requires the exact active tab path, an edit names the document's file, and Save As replaces a file only when told to.
 */
export class TextEditorModel {
  constructor({ app, isLive, richExtensions = [] }) {
    this.app = app;
    this.isLive = isLive || (() => true);
    this.rich = new Set(richExtensions);
    this.listeners = new Set();
    this.expectedBuffer = null;
    this.pending = null;
  }

  dispose() { this.listeners.clear(); this.expectedBuffer = null; this.pending = null; this.duplicatePending = null; }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }

  get alive() { return this.isLive() && !this.app.destroyed; }
  get tabs() { return Array.isArray(this.app.documentTabs) ? this.app.documentTabs : []; }
  get active() { return this.app.currentTab || null; }
  get editorReady() { const tab = this.active; return Boolean(tab) && this.app._renderingTabId === tab.id && Boolean(tab.mode === "code" ? this.app.cmEditor : this.app.ttEditor); }
  isRichCapable(path) { const dot = String(path || "").lastIndexOf("."); return dot >= 0 && this.rich.has(String(path).slice(dot).toLowerCase()); }

  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Text Editor window changed or was closed");
    return this.app;
  }

  /** The active tab with a mounted editor engine; every document-content command starts here. */
  liveEditor() {
    this.live();
    const tab = this.active;
    if (!tab) throw contractError("TARGET_NOT_READY", "No document tab is active");
    if (!this.editorReady) throw contractError("TARGET_NOT_READY", "The active document editor is still loading");
    return tab;
  }

  tab(id) {
    this.live();
    const tab = this.tabs.find(item => String(item.id) === id);
    if (!tab) throw contractError("TARGET_NOT_FOUND", "No such document tab");
    return tab;
  }

  /**
   * A change to a document that has a file ends up in that file (Auto Save), so the call says which file it is: that is
   * what the Assistant's file check reads. The name must be the document's own.
   */
  requireNamedFile(filePath, tab = this.liveEditor()) {
    if (tab.path && filePath === undefined) throw contractError("PATH_REQUIRED", "This document is saved to a file; name it with path (text-editor.state gives it)");
    if (filePath !== undefined && filePath !== tab.path) throw contractError("STALE_TARGET", "The document has another file than the one named");
  }

  /**
   * The editor's own immutable document as an opaque revision: CodeMirror's `Text` or ProseMirror's `Node`, both of which are
   * structurally comparable with `eq`. Plain text is NOT enough in a rich-text tab (bold, a heading or a list changes no
   * character), and there is deliberately no fallback to it: an editor that cannot give a comparable document fails here, typed,
   * before the effect or its verification. The reference stays internal; results never carry the document.
   */
  documentRevision() {
    const tab = this.active;
    if (!tab || this.app._renderingTabId !== tab.id) throw contractError("TARGET_NOT_READY", "The active editor document is not ready");
    const doc = tab.mode === "code" ? this.app.cmEditor?.state?.doc : this.app.ttEditor?.state?.doc;
    if (!doc || typeof doc.eq !== "function") throw contractError("REVISION_UNAVAILABLE", "The editor does not expose a comparable document revision");
    return { tabId: String(tab.id), mode: tab.mode, doc };
  }

  sameRevision(a, b) {
    return Boolean(a && b) && a.tabId === b.tabId && a.mode === b.mode && (a.doc === b.doc || a.doc.eq(b.doc));
  }

  /** Plain text of the live buffer (never serialized HTML); null when no engine is mounted. */
  bufferText() {
    const tab = this.active;
    if (!tab || this.app._renderingTabId !== tab.id) return null;
    const text = tab.mode === "code" ? this.app.cmEditor?.state?.doc?.toString?.() : this.app.ttEditor?.getText?.();
    return typeof text === "string" ? text : null;
  }

  /** Bounded, content-free projection of the window. Document text is only available through readBuffer(). */
  snapshot() {
    if (!this.alive) return { ready: false, tabs: [], activeTabId: null, search: null, cursor: null, document: null, terminalOpen: false, wordWrap: false };
    const app = this.app;
    const active = this.active;
    const text = this.bufferText();
    const doc = app.cmEditor?.state?.doc;
    const asNumber = value => (Number.isInteger(value) && value >= 0 ? value : null);
    return {
      ready: this.editorReady,
      tabs: this.tabs.slice(0, TAB_LIMIT).map(tab => ({
        id: String(tab.id), title: String(tab.title ?? "").slice(0, TITLE_MAX), path: tab.path ? String(tab.path).slice(0, PATH_MAX) : null,
        dirty: tab.dirty === true, mode: tab.mode === "wysiwyg" ? "wysiwyg" : "code", richCapable: this.isRichCapable(tab.path),
        changedOnDisk: app._conflicts?.has?.(tab.id) === true, encoding: encodingLabel(tab.textFormat), lineEndings: lineEndingLabel(tab.textFormat) || "LF",
        diskVersion: this.diskVersion(tab), document: documentReference(app, tab)
      })),
      activeTabId: active ? String(active.id) : null,
      search: {
        open: app.searchPanel?.dataset?.open === "true",
        matchCount: Array.isArray(app.searchMatches) ? app.searchMatches.length : 0,
        index: Number.isInteger(app.searchIndex) ? app.searchIndex : 0,
        matchCase: app.matchCase === true, wholeWord: app.wholeWord === true, useRegex: app.useRegex === true, phase: ["idle", "searching", "ready", "error"].includes(app.searchPhase) ? app.searchPhase : (app.searchPhase === "stale" ? "searching" : "idle"), errorCode: typeof app.searchErrorCode === "string" ? app.searchErrorCode.slice(0, 40) : null, queryLength: String(app.findInput?.value ?? "").length
      },
      cursor: app._cursor ? { ...app._cursor } : null,
      document: active && text !== null ? { length: asNumber(doc?.length) ?? text.length, lines: asNumber(doc?.lines), mode: active.mode === "wysiwyg" ? "wysiwyg" : "code" } : null,
      terminalOpen: app.bottomDrawer?.dataset?.open === "true",
      wordWrap: app._wordWrap === true,
      autoSave: app._autoSave === true,
      terminal: this.terminalState()
    };
  }

  /** Explicit, bounded read of the live (possibly unsaved) buffer. */
  readBuffer({ from = 0, length = 1024 } = {}) {
    this.live();
    const tab = this.active;
    const text = this.bufferText();
    if (!tab || text === null) return { tabId: tab ? String(tab.id) : null, ready: false, from: 0, text: "", totalLength: 0, truncated: false };
    const start = Math.min(from, text.length);
    const slice = text.slice(start, start + length);
    return { tabId: String(tab.id), ready: true, from: start, text: slice, totalLength: text.length, truncated: start + slice.length < text.length };
  }

  // ---- tabs -------------------------------------------------------------------------------------------------------------------
  newDocument() {
    const app = this.live();
    const before = new Set(this.tabs.map(tab => String(tab.id)));
    app.newUntitledTab();
    const created = this.tabs.find(tab => !before.has(String(tab.id)));
    if (!created) throw contractError("CONTROL_NOT_ACTIONABLE", "The editor did not create a tab");
    return { tabId: String(created.id) };
  }

  duplicateTab({ tabId }) {
    const app = this.live();
    const source = this.tab(tabId);
    if (this.tabs.length >= TAB_LIMIT) throw contractError("CONTROL_NOT_ACTIONABLE", "Close a document before creating another tab");
    const content = source === this.active ? (this.liveEditor(), app.serializeEditorState(source, { strict: true })) : source.content;
    if (typeof content !== "string" || content.length > MAX_OPEN_BYTES) throw contractError("INVALID_COMMAND_INPUT", "The source document cannot be copied within the document limit");
    const original = { source, content, path: source.path, mode: source.mode, dirty: source.dirty, originalContent: source.originalContent };
    const before = new Set(this.tabs.map(tab => String(tab.id)));
    // Existing document creation/mount path; no alternate editor model or write.
    app.newUntitledTab(content);
    const copy = this.tabs.find(tab => !before.has(String(tab.id)));
    if (!copy) throw contractError("CONTROL_NOT_ACTIONABLE", "The editor did not create a copy");
    copy.originalContent = "";
    copy.dirty = content.length > 0;
    app._renderTabStrip(); app.scheduleSaveTabsState();
    this.duplicatePending = { ...original, copy };
    return { tabId: String(copy.id), sourceTabId: String(source.id), mode: "code", dirty: copy.dirty };
  }

  verifyDuplicate(result) {
    const pending = this.duplicatePending;
    const { source, copy } = pending || {};
    const preserved = Boolean(source) && this.tabs.includes(source) && source.path === pending.path && source.mode === pending.mode
      && source.dirty === pending.dirty && source.originalContent === pending.originalContent && source.content === pending.content;
    const copied = Boolean(copy) && this.tabs.includes(copy) && String(copy.id) === result?.tabId && copy !== source
      && this.active === copy && copy.path === null && copy.mode === "code" && copy.dirty === (pending.content.length > 0)
      && this.bufferText() === pending.content;
    return { passed: preserved && copied, originalPreserved: preserved, independentCopy: copied, tabId: result?.tabId };
  }

  async openDocument({ path }) {
    const app = this.live();
    if (typeof path !== "string" || !path.startsWith("/") || path.length > PATH_MAX || CONTROL.test(path)) throw contractError("INVALID_COMMAND_INPUT", "path must be an absolute printable file path");
    if (!fileTypes.isTextName(path)) throw contractError("INVALID_COMMAND_INPUT", "The name belongs to another kind of file; only text and source files can be opened");
    const existing = this.tabs.find(tab => tab.path === path);
    if (existing) { app.selectTab(existing.id); return { tabId: String(existing.id), reused: true }; }
    // Look before loading: the shell's own failure path raises a modal alert nobody can dismiss remotely.
    let metadata;
    try { metadata = await app.rpc("FileManagerRpc.getFileMetadata", { filePath: path }); }
    catch { throw contractError("TARGET_NOT_FOUND", "The file does not exist or cannot be read"); }
    if (metadata?.isDirectory === true) throw contractError("INVALID_COMMAND_INPUT", "A directory cannot be opened as a document");
    if (!Number.isFinite(metadata?.size) || metadata.size > MAX_OPEN_BYTES) throw contractError("INVALID_COMMAND_INPUT", "The file is too large to open for a bounded edit");
    this.live();
    await app.loadFile(path);
    const tab = this.tabs.find(item => item.path === path);
    if (!tab) throw contractError("TARGET_NOT_FOUND", "The file could not be loaded");
    return { tabId: String(tab.id), reused: false };
  }

  /**
   * Save the active document to another absolute path. An existing destination is refused unless `replace` is true, which
   * the person agreed to: in the Save As dialog, or in the question before the command (loses).
   */
  async saveDocumentAs({ filePath }, { replace = false, document } = {}) {
    const app = this.live();
    if (this.savingAs) throw contractError("COMMAND_BUSY", "Another Save As is still running");
    if (typeof filePath !== "string" || !filePath.startsWith("/") || filePath.length > PATH_MAX || CONTROL.test(filePath) || filePath.endsWith("/")) {
      throw contractError("INVALID_COMMAND_INPUT", "filePath must be an absolute printable file path");
    }
    if (!fileTypes.isTextName(filePath)) throw contractError("NOT_A_TEXT_NAME", "The name belongs to another kind of file; choose a name for a text file");
    if (!this.editorReady) throw contractError("TARGET_NOT_READY", "The active document is not loaded");
    if ((replace || document) && requireDocument(app, document) !== this.active) throw contractError("STALE_TARGET", "Another document is in front now; nothing was saved");
    this.savingAs = true;
    try {
      return await app.saveAgentDocumentAs(filePath, { replace: replace === true });
    } finally {
      this.savingAs = false;
    }
  }

  selectTab({ tabId, relative }) {
    const app = this.live();
    if ((tabId === undefined) === (relative === undefined)) throw contractError("INVALID_COMMAND_INPUT", "Provide exactly one of tabId or relative");
    let target;
    if (tabId !== undefined) target = this.tab(tabId).id;
    else {
      const tabs = this.tabs;
      if (!tabs.length) throw contractError("TARGET_NOT_FOUND", "There are no document tabs");
      const current = Math.max(0, tabs.findIndex(tab => tab.id === app.activeTabId));
      target = tabs[(current + (relative === "next" ? 1 : -1) + tabs.length) % tabs.length].id;
    }
    app.selectTab(target);
    return { activeTabId: String(app.activeTabId) };
  }

  /** Which version on disk waits for a choice; another number when the file changed again. */
  diskVersion(tab) {
    const conflicts = this.app._conflicts;
    return conflicts?.has?.(tab.id) ? diskNumbers(tab, [conflicts.get(tab.id)]) : null;
  }

  /** Answer the bar of a document that changed on disk under unsaved edits: "reload", "keep" or "compare". */
  resolveDiskChange({ tabId, path: filePath, diskVersion, document } = {}, choice) {
    const app = this.live();
    if (choice === "reload") tabId = String(requireDocument(app, document).id);
    const waiting = this.tabs.filter(tab => app._conflicts.has(tab.id));
    const tab = tabId !== undefined ? this.tab(tabId) : waiting.find(item => item.id === app.activeTabId) || (waiting.length === 1 ? waiting[0] : null);
    if (!tab) throw contractError("INVALID_COMMAND_INPUT", "Several documents changed on disk; name one with tabId");
    if (!waiting.includes(tab)) throw contractError("CONTROL_NOT_ACTIONABLE", "This document has no change on disk that waits for a choice");
    if (choice === "keep") {
      this.requireNamedFile(filePath, tab);
      if (diskVersion !== this.diskVersion(tab)) throw contractError("STALE_TARGET", "The file changed on disk once more since it was looked at; nothing was done. Read the state again");
    }
    if (!app.resolveConflict(tab.id, choice)) throw contractError("STALE_TARGET", "The document changed before the choice was made");
    return {
      tabId: String(tab.id), choice,
      ...(choice === "compare" ? { comparisonTabId: String(app.activeTabId) } : {}),
      ...(choice === "keep" ? { savesByItself: app._autoSave === true && Boolean(tab.path) } : {})
    };
  }

  async closeTab({ tabId, discardChanges = false, document }) {
    const app = this.live();
    const tab = this.tab(tabId);
    if (tab.dirty && discardChanges !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "The tab has unsaved changes; save it or pass discardChanges: true");
    // Unsaved work goes only when it is the work that was looked at.
    if (tab.dirty && requireDocument(app, document) !== tab) throw contractError("STALE_TARGET", "`document` is another tab than tabId; nothing was closed");
    const remaining = this.tabs.length;
    // An explicit discard replaces the human "Don't Save" choice, so the unsaved-changes dialog is not raised.
    if (tab.dirty) tab.dirty = false;
    await app.closeTabDirect(tab.id);
    return { closedTabId: tabId, remainingBefore: remaining, discarded: discardChanges === true };
  }

  renameTab({ tabId, title }) {
    const app = this.live();
    const tab = this.tab(tabId);
    const clean = String(title).trim();
    if (!clean || clean.length > TITLE_MAX || CONTROL.test(clean)) throw contractError("INVALID_COMMAND_INPUT", "Tab title must be 1-256 printable characters");
    tab.title = clean;
    app._renderTabStrip();
    app.scheduleSaveTabsState();
    return { tabId, title: clean };
  }

  setMode({ mode }) {
    const app = this.live();
    const tab = this.active;
    if (!tab) throw contractError("TARGET_NOT_READY", "No document tab is active");
    if (mode === "wysiwyg" && !this.isRichCapable(tab.path)) throw contractError("CONTROL_NOT_ACTIONABLE", "Rich text is only available for Markdown files");
    if (mode === "wysiwyg" && tab.mode !== "wysiwyg" && typeof app.assertRichAllowed === "function") {
      // Markdown the rich editor cannot represent is refused typed, with the inline notice, before anything changes
      try { app.assertRichAllowed(tab); } catch (error) {
        if (error?.code === "RICH_WOULD_LOSE_CONTENT") throw contractError("RICH_WOULD_LOSE_CONTENT", error.message);
        throw error;
      }
    }
    app.setEditorMode(mode);
    return { tabId: String(tab.id), mode: tab.mode };
  }

  /**
   * Set word wrap through the app's single executor and report what must not change: the same editor view,
   * the source buffer, the main selection and the dirty flag are compared before and after and never returned.
   */
  async setWordWrap({ enabled }) {
    const app = this.live();
    const capture = () => {
      const view = app.cmEditor;
      const state = view?.state;
      const tab = this.active;
      return { view, text: state ? state.doc.toString() : null, selection: state ? `${state.selection.main.anchor}:${state.selection.main.head}` : null, dirty: tab ? tab.dirty === true : null, tabId: tab ? String(tab.id) : null };
    };
    const before = capture();
    let outcome;
    try {
      outcome = await app.setWordWrap(enabled);
    } catch (error) {
      if (error?.code === "CONTROL_NOT_ACTIONABLE") throw contractError("CONTROL_NOT_ACTIONABLE", error.message);
      throw error;
    }
    const after = capture();
    return {
      tabId: after.tabId, wordWrap: outcome.wordWrap, changed: outcome.changed === true, engine: outcome.engine, measured: outcome.measured === true,
      viewPreserved: before.view === after.view && Boolean(after.view),
      bufferUnchanged: before.text === after.text, selectionUnchanged: before.selection === after.selection, dirtyUnchanged: before.dirty === after.dirty
    };
  }

  /** The source editor's own wrapping state, or `mounted: false` when no source editor is mounted. */
  wrapEngineState() {
    const content = this.app?.cmEditor?.contentDOM;
    if (!content || !content.classList) return { mounted: false, wrapping: null, whiteSpace: null };
    let whiteSpace = null;
    try { whiteSpace = String(content.ownerDocument?.defaultView?.getComputedStyle?.(content)?.whiteSpace || "") || null; } catch { whiteSpace = null; }
    return { mounted: true, wrapping: content.classList.contains("cm-lineWrapping"), whiteSpace };
  }

  // ---- search -----------------------------------------------------------------------------------------------------------------
  /** The embedded terminal drawer: the contract command, the toolbar button and Ctrl+` all end here. */
  async setTerminalOpen({ open }) {
    const app = this.live();
    if (typeof app.toggleTerminal !== "function") throw contractError("CONTROL_NOT_ACTIONABLE", "The terminal drawer is not available");
    try {
      const result = await app.toggleTerminal(open === true);
      // the ids of the sessions this window's drawer owns are the only addressable ones for input and output
      const panel = app.terminalPanel;
      return { ...result, sessionIds: result?.open && Array.isArray(panel?.sessions) ? panel.sessions.map(session => String(session.id)) : [] };
    } catch (error) {
      if (error?.code === "TERMINAL_UNAVAILABLE" || error?.code === "STALE_TARGET") throw contractError(error.code, error.message);
      throw error;
    }
  }

  /** Bounded, content-free drawer state: no session id, title or output. */
  terminalState() {
    const app = this.app;
    const open = app.bottomDrawer?.dataset?.open === "true";
    const panel = app.terminalPanel;
    const sessions = Array.isArray(panel?.sessions) ? panel.sessions.length : 0;
    return { open, ready: Boolean(panel) && !panel._destroyed && sessions > 0, sessionCount: sessions };
  }

  /**
   * Run `use(terminalAccess)` against the drawer's own panel for one exact session it owns. The shared TerminalSessionAccess
   * holds the input policy and the read primitive; this only adds the drawer guards: open and ready before, the same panel
   * and not destroyed after every await.
   */
  async withDrawerSession(sessionId, use) {
    const app = this.live();
    const state = this.terminalState();
    const panel = app.terminalPanel;
    if (!state.open) throw contractError("TARGET_NOT_READY", "The terminal drawer is closed");
    if (!panel || panel._destroyed || !state.ready) throw contractError("TARGET_NOT_READY", "The terminal drawer is still starting");
    const id = String(sessionId ?? "");
    if (!panel.sessions.some(session => String(session.id) === id)) throw contractError("TARGET_NOT_FOUND", "That session is not owned by this window's terminal drawer");
    // re-evaluated after every await by the shared domain: same panel, not destroyed, drawer still open, session still a member
    const isLive = () => this.alive && app.terminalPanel === panel && !panel._destroyed
      && app.bottomDrawer?.dataset?.open === "true" && Array.isArray(panel.sessions) && panel.sessions.some(session => String(session.id) === id);
    const terminal = new TerminalSessionAccess({ panel, isLive });
    return use(terminal, id);
  }

  /** Listed by the owning PTY service and not exited: the only independent evidence of a live drawer shell. */
  async drawerSessionLive(sessionId) {
    const panel = this.app.terminalPanel;
    const id = String(sessionId ?? "");
    if (!panel || panel._destroyed || !Array.isArray(panel.sessions) || !panel.sessions.some(session => String(session.id) === id)) return false;
    const listed = await this.app.rpc("TerminalRpc.listSessions");
    // the window may have changed while the service answered: the answer then proves nothing about this drawer
    if (this.app.terminalPanel !== panel || panel._destroyed || !panel.sessions.some(session => String(session.id) === id)) return false;
    return (Array.isArray(listed) ? listed : []).some(item => item && String(item.id) === id && item.exited !== true);
  }

  async sendTerminalInput({ sessionId, text, enter, confirm }) {
    return this.withDrawerSession(sessionId, async (terminal, id) => {
      if (!(await this.drawerSessionLive(id))) {
        // false means exited OR the drawer changed while the service answered; only the latter is a stale target
        if (!terminal.isLive()) throw contractError("STALE_TARGET", "The terminal drawer changed before the input was sent");
        throw contractError("SESSION_EXITED", "The drawer's shell has exited");
      }
      return terminal.sendInput({ sessionId: id, text, enter, confirm });
    });
  }

  async readTerminalOutput({ sessionId, maxBytes }) {
    return this.withDrawerSession(sessionId, (terminal, id) => terminal.readOutput({ sessionId: id, ...(maxBytes === undefined ? {} : { maxBytes }) }));
  }

  /** True when the owning PTY service lists every session this window's drawer owns (and at least one). */
  async terminalSessionsExist() {
    const panel = this.app.terminalPanel;
    const ids = Array.isArray(panel?.sessions) ? panel.sessions.map(session => String(session.id)) : [];
    if (!ids.length) return false;
    const listed = await this.app.rpc("TerminalRpc.listSessions");
    // the list also keeps records of sessions whose shell has exited: a listed id counts only while it is not exited
    const live = new Set((Array.isArray(listed) ? listed : []).filter(item => item && item.exited !== true).map(item => String(item.id)));
    return ids.every(id => live.has(id));
  }

  setSearchOpen({ open }) {
    const app = this.live();
    if (!this.active) throw contractError("TARGET_NOT_READY", "No document tab is active");
    app.toggleSearch(open === true, false);
    return { open: app.searchPanel?.dataset?.open === "true" };
  }

  async setSearchOptions(patch) {
    const app = this.live();
    this.liveEditor();
    const keys = Object.keys(patch);
    if (!keys.length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one search option");
    const next = {
      matchCase: patch.matchCase !== undefined ? patch.matchCase : app.matchCase,
      wholeWord: patch.wholeWord !== undefined ? patch.wholeWord : app.wholeWord,
      useRegex: patch.useRegex !== undefined ? patch.useRegex : app.useRegex
    };
    if (next.useRegex && !String(app.findInput?.value ?? "").length) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Run a find first so there is a pattern to apply");
    }
    // a refused pattern (invalid, too slow, too broad, no worker) puts every option and the previous result back
    const before = app._snapshotSearch();
    app.matchCase = next.matchCase; app.btnMatchCase?.setAttribute("data-active", String(app.matchCase));
    app.wholeWord = next.wholeWord; app.btnWholeWord?.setAttribute("data-active", String(app.wholeWord));
    app.useRegex = Boolean(next.useRegex); app.btnUseRegex?.setAttribute("data-active", String(app.useRegex));
    app.performSearch(true);
    if (app.useRegex) await app.awaitSearch(before);
    return { matchCase: app.matchCase, wholeWord: app.wholeWord, useRegex: app.useRegex, matchCount: app.searchMatches.length };
  }

  navigateSearch({ direction }) {
    const app = this.live();
    const tab = this.liveEditor();
    if (app.searchPanel?.dataset?.open !== "true" || !app.searchMatches.length) throw contractError("CONTROL_NOT_ACTIONABLE", "There is no active search with matches");
    const count = app.searchMatches.length;
    const expectedIndex = (app.searchIndex + (direction === "next" ? 1 : count - 1)) % count;
    if (direction === "next") app.findNext(); else app.findPrev();
    return { tabId: String(tab.id), expectedIndex, index: app.searchIndex, match: { ...app.searchMatches[app.searchIndex] } };
  }

  replace({ replacement, scope }) {
    const app = this.live();
    const tab = this.liveEditor();
    if (tab.mode !== "code") throw contractError("CONTROL_NOT_ACTIONABLE", "Replace is available in source-code mode; switch the tab to code first");
    if (typeof replacement !== "string" || replacement.length > 4096 || replacement.includes("\0")) throw contractError("INVALID_COMMAND_INPUT", "Replacement must be at most 4096 characters without NUL");
    if (app.searchPanel?.dataset?.open !== "true" || !String(app.findInput?.value ?? "").length) throw contractError("CONTROL_NOT_ACTIONABLE", "Run a find first so the replace target is explicit");
    // the replacement text is always literal (the human Replace box has no capture-group substitution either); only the MATCHING
    // may be a regular expression, and then it uses the stored worker offsets of exactly this document: a stale or missing
    // result is a typed refusal, never a recomputation of the pattern on this thread
    if (app.useRegex) {
      if (!app._regexMatchesCurrent()) throw contractError("STALE_TARGET", "The regular-expression results are out of date; run text-editor.find again");
    } else {
      app.performSearch(false);
    }
    const before = this.bufferText();
    const matches = app.searchMatches.map(match => ({ ...match }));
    if (!matches.length) throw contractError("CONTROL_NOT_ACTIONABLE", "The current search has no matches");
    const picked = scope === "all" ? matches : [matches[Math.min(app.searchIndex, matches.length - 1)]];
    let expected = before;
    for (const match of [...picked].reverse()) expected = expected.slice(0, match.from) + replacement + expected.slice(match.to);
    this.expectedBuffer = { tabId: String(tab.id), text: expected };
    app.replaceInput.value = replacement;
    if (scope === "all") app.replaceAll(); else app.replaceCurrent();
    return { tabId: String(tab.id), scope, replaced: picked.length, expectedLength: expected.length };
  }

  // ---- editing ----------------------------------------------------------------------------------------------------------------
  history(direction) {
    const app = this.live();
    const tab = this.liveEditor();
    const before = this.bufferText();
    // a comparable revision is required BEFORE anything is done: no silent fallback to plain text, and no effect without proof
    const revision = this.documentRevision();
    this.pending = { tabId: String(tab.id), revision };   // kept here, never returned (results carry no content)
    if (direction === "undo") app.triggerUndo(); else app.triggerRedo();
    return { tabId: String(tab.id), direction, lengthBefore: before.length };
  }

  formatToggle({ format, tabId }, filePath) {
    const app = this.live();
    const tab = this.liveEditor();
    // an optional target lock: work enqueued for one document is never applied to the one that became active while it
    // waited in the queue; a mismatch is refused before anything is touched and is never retargeted
    if (tabId !== undefined && String(tab.id) !== String(tabId)) throw contractError("STALE_TARGET", "The document this formatting was meant for is no longer the active tab");
    this.requireNamedFile(filePath, tab);
    if (tab.mode !== "wysiwyg") throw contractError("CONTROL_NOT_ACTIONABLE", "Formatting needs a rich-text tab");
    const mark = INLINE_MARKS[format] ?? null;
    const editor = app.ttEditor;
    // With a collapsed cursor an inline format only flips the stored marks (what the next typed character gets): the document JSON does
    // not change, so the effect is verified by the editor's own active state instead. A real selection must still change the JSON.
    const collapsed = mark !== null && editor.state?.selection?.empty === true;
    const activeBefore = mark !== null ? this.isMarkActive(editor, mark) : null;
    this.pending = { tabId: String(tab.id), json: JSON.stringify(editor.getJSON()), mark, collapsed, activeBefore };
    app.toggleFormat(format);
    return { tabId: String(tab.id), format };
  }

  isMarkActive(editor, mark) {
    try { return Boolean(editor?.isActive?.(mark)); } catch { return null; }
  }

  /** Evidence for format.toggle: the document changed, or (collapsed cursor, inline mark only) the stored mark flipped. */
  formatEvidence(result) {
    const pending = this.pending;
    const editor = this.app.ttEditor;
    const json = editor ? JSON.stringify(editor.getJSON()) : null;
    if (!pending || pending.tabId !== result.tabId || json === null) return { passed: false };
    const jsonChanged = json !== pending.json;
    const activeAfter = pending.mark !== null ? this.isMarkActive(editor, pending.mark) : null;
    const storedMarkFlipped = pending.collapsed && pending.activeBefore !== null && activeAfter !== null && activeAfter !== pending.activeBefore;
    return { passed: jsonChanged || storedMarkFlipped, jsonChanged, storedMarkFlipped, collapsedSelection: pending.collapsed, activeBefore: pending.activeBefore, activeAfter };
  }
}
