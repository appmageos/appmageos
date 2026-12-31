import { focusWhenShown } from "../focusWhenShown.js";
import { OsAppShellBase, path, command, state, LiveDocumentWatch, mergeText, textChanges, changedRanges, flashRects, createChangeBar, Debouncer, LIVE_DOCUMENT_STYLES, encodeDocument, encodingLabel, lineEndingLabel, normalizeLines, sameFormat, UTF8, withCommonLines, withFileLines, withLineEnding, DOCUMENT_SCHEMA, documentReference } from "@appmage/app-sdk";
import { TextEditorModel, EDITOR_MODES, FORMATS, REPLACE_SCOPES, SEARCH_DIRECTIONS } from "../TextEditorModel.js";
import { isProse, lineDirections } from "../LineDirection.js";
import { RegexSearchClient } from "../RegexSearchRunner.js";
import { createMarkdownCodec, frontMatterOf } from "../MarkdownCodec.js";

async function loadEditorScripts() {
  if (window.CodeMirror && window.TipTap && window.Turndown && window.marked) return;

  const loadScript = (src) => new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });

  if (!window.CodeMirror) await loadScript("/app-packages/text-editor/src/client/vendor/codemirror.js");
  if (!window.TipTap) await loadScript("/vendor/tiptap.js");
  if (!window.Turndown) await loadScript("/app-packages/text-editor/src/client/vendor/turndown.js");
  if (!window.marked) await loadScript("/vendor/marked.js");
}

// Extensions that support WYSIWYG rich-text editing
const RICH_EXTS = new Set([".md", ".mdx", ".html", ".htm"]);
// What the file picker lists and a folder opens. Save As and opening by name take any text file (fileTypes.isTextName).
const SUPPORTED_EXTS = [".txt", ".md", ".mdx", ".html", ".htm", ".js", ".mjs", ".ts", ".css", ".rs", ".json", ".xml", ".py", ".sh", ".conf", ".yaml", ".yml", ".toml", ".ini", ".desktop",
  ".log", ".csv", ".tsv", ".c", ".h", ".cpp", ".hpp", ".java", ".go", ".rb", ".php", ".sql", ".cfg", ".tex", ".diff", ".patch"];

// Longer than the slowest contract command, so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;
// Auto-save delay after the last keystroke (VS Code's afterDelay default), so the file -- what the Assistant reads -- is the
// person's latest text within about a second.
const AUTO_SAVE_MS = 1000;
const AUTO_SAVE_KEY = "appmage.textEditor.autoSave";
const EDIT_TEXT_MAX = 20000;
const empty = { type: "object", additionalProperties: false };
const tabId = { type: "string", maxLength: 128 };
const byFile = { type: "object", properties: { path: { type: "string", maxLength: 4096 } }, additionalProperties: false };
const byTab = { type: "object", properties: { tabId }, required: ["tabId"], additionalProperties: false };

function readAutoSavePreference() {
  try { return globalThis.localStorage?.getItem(AUTO_SAVE_KEY) !== "off"; } catch { return true; }
}

export class OsTextEditorApp extends OsAppShellBase {
  editorContractApp = () => this.model.app;

  activeEditorTab = () => this.model.snapshot().activeTabId;

  editorEditable = () => this.model.alive && this.model.editorReady;

  editorTabById = id => this.model.snapshot().tabs.find(item => item.id === id);

  verifyEditorHistory = (_input, result) => {
    const pending = this.model.pending;
    const current = this.model.bufferText();
    // the editor's own document must be structurally different (a format-only change moves no character); an editor
    // that cannot give a comparable revision throws a typed REVISION_UNAVAILABLE here instead of guessing from text
    const revision = this.model.documentRevision();
    const changed = Boolean(pending?.revision) && !this.model.sameRevision(pending.revision, revision);
    return { passed: Boolean(pending) && pending.tabId === result.tabId && current !== null && changed, length: current?.length ?? null };
  };

  textEditorState = state({
    id: "text-editor.state", returns: "others", private: { none: "names and places of the open files, as the file list shows them; never their text" },
    intents: ["which files are open in the text editor", "is this file saved"],
    description: "Read the bounded Text Editor state: tabs (id, title, path, dirty, mode, encoding, lineEndings: LF, CRLF or CR as the file has them, changedOnDisk: an outside change clashes with unsaved edits and waits for text-editor.disk-change.reload, .keep or .compare, diskVersion: which version on disk waits, null when none does, document: which document this is as it is now, to pass on where a command asks for it), active tab, find-panel state, cursor, document size, autoSave. Never includes document text.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  textEditorBuffer = state({
    id: "text-editor.buffer",
    description: "Read a bounded slice (at most 4096 characters) of the live, possibly unsaved, text of the active tab.",
    inputSchema: { type: "object", properties: { from: { type: "integer", minimum: 0, maximum: 10_000_000 }, length: { type: "integer", minimum: 1, maximum: 4096 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.readBuffer(input));

  textEditorDocumentNew = command({
    id: "text-editor.document.new", risk: "local-write",
    description: "Create a new empty untitled document tab and make it active.",
    inputSchema: empty,
    enabled: () => this.model.alive,
    verify: (_input, result) => {
          const tab = this.editorTabById(result.tabId);
          return { passed: Boolean(tab) && this.activeEditorTab() === result.tabId && tab.path === null && tab.dirty === false, tabId: result.tabId };
        }
  }, () => this.model.newDocument());

  textEditorDocumentOpen = command({
    id: "text-editor.document.open", risk: "local-write", paths: { path: "read" },
    description: "Open an existing text or source file (absolute path, at most 5 MB) in a tab, or activate its tab if already open. Never writes.",
    inputSchema: { type: "object", properties: { path: { type: "string", maxLength: 4096 } }, required: ["path"], additionalProperties: false },
    enabled: () => this.model.alive,
    timeoutMs: 20_000,
    verify: (input, result) => {
          const tab = this.editorTabById(result.tabId);
          return { passed: Boolean(tab) && tab.path === input.path && this.activeEditorTab() === result.tabId, tabId: result.tabId, dirty: tab?.dirty ?? null };
        }
  }, input => this.model.openDocument(input));

  documentSave = command({
    id: "document.save", risk: "local-write", paths: { filePath: "write" },
    description: "Save the active, already path-bound tab. filePath must equal the active tab's exact path; the write is verified by reading the file back.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 } }, required: ["filePath"], additionalProperties: false },
    enabled: () => this.editorEditable() && Boolean(this.model.active?.path),
    timeoutMs: 20_000,
    verify: (_input, result) => this.editorContractApp().verifyAgentSave(result)
  }, ({ filePath }) => this.editorContractApp().saveAgentActiveDocument(filePath));

  textEditorDocumentSaveAs = command({
    id: "text-editor.document.save-as", risk: "local-write", loses: { replace: true }, paths: { filePath: "write" },
    description: "Save the active document, also an empty one, under a NEW absolute path and bind the tab to it. Any text file name works, with or without an ending; a name of another kind of file (.png, .zip, .docx) is refused. A file that is already there is refused (TARGET_EXISTS) and stays as it was; replace: true replaces it, and the person is asked first. replace: true needs `document`, as text-editor.state gives it for the active tab: when that document was closed, renamed, edited or left in the meantime, nothing is written (STALE_TARGET). The saved bytes are read back and compared.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 }, replace: { type: "boolean" }, document: DOCUMENT_SCHEMA }, required: ["filePath"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    timeoutMs: 20_000,
    verify: (input, result) => this.editorContractApp().verifyAgentSave({ ...result, filePath: input.filePath })
  }, input => this.model.saveDocumentAs({ filePath: input.filePath }, { replace: input.replace === true, document: input.document }));

  textEditorDocumentPrint = command({
    id: "text-editor.document.print", risk: "local-write",
    description: "Open the print window for the active document as it is now, unsaved text included: rich text with its formatting, everything else as plain text. The person chooses the printer there.",
    intents: ["print this document", "print this text"],
    inputSchema: empty,
    enabled: () => this.editorEditable(),
    verify: (_input, result) => ({ passed: result.printWindowOpened === true })
  }, () => this.editorContractApp().openPrint());

  textEditorDocumentSetEncoding = command({
    id: "text-editor.document.set-encoding", risk: "local-write", paths: { path: "write" }, intents: ["convert the file to utf-8", "change the text encoding"],
    description: "Convert the active document to another text encoding (utf-8, utf-16le, utf-16be, windows-1252; bom writes a byte order mark, always on for UTF-16 unless false). A document with a file is written at once and needs its path (text-editor.state); an untitled one uses it at its first save. Refused, changing nothing, when the encoding cannot hold a character in the text. The state's tabs give each document's encoding.",
    inputSchema: { type: "object", properties: { encoding: { type: "string", enum: ["utf-8", "utf-16le", "utf-16be", "windows-1252"] }, bom: { type: "boolean" }, path: { type: "string", maxLength: 4096 } }, required: ["encoding"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    timeoutMs: 20_000,
    verify: (_input, result) => { const tab = this.editorTabById(result.tabId); return { passed: tab?.encoding === result.encoding, encoding: tab?.encoding ?? null }; }
  }, ({ path: filePath, ...input }) => { this.model.requireNamedFile(filePath); return this.editorContractApp().setDocumentEncoding(input); });

  textEditorTabSelect = command({
    id: "text-editor.tab.select", risk: "local-write", everyday: true,
    description: "Activate one document tab, by exact tab id or relatively (next/previous, wrapping).",
    inputSchema: { type: "object", properties: { tabId, relative: { type: "string", enum: SEARCH_DIRECTIONS } }, additionalProperties: false },
    enabled: () => this.model.alive && this.model.tabs.length > 0,
    verify: (_input, result) => ({ passed: this.activeEditorTab() === result.activeTabId, activeTabId: this.activeEditorTab() })
  }, input => this.model.selectTab(input));

  textEditorTabClose = command({
    id: "text-editor.tab.close", risk: "local-write", loses: { discardChanges: true },
    description: "Close one tab by exact id. A tab with unsaved changes is refused unless discardChanges is true and `document` is given as text-editor.state has it for this tab; edits made after that keep the tab open (STALE_TARGET). Closing the last tab opens a fresh untitled tab, as in the human UI.",
    inputSchema: { type: "object", properties: { tabId, discardChanges: { type: "boolean" }, document: DOCUMENT_SCHEMA }, required: ["tabId"], additionalProperties: false },
    enabled: () => this.model.alive && this.model.tabs.length > 0,
    verify: (input) => ({ passed: !this.editorTabById(input.tabId), tabs: this.model.snapshot().tabs.length })
  }, input => this.model.closeTab(input));

  textEditorTabRename = command({
    id: "text-editor.tab.rename", risk: "local-write",
    description: "Set an exact tab title (1-256 printable characters). Renames only the tab label, never the file.",
    inputSchema: { type: "object", properties: { tabId, title: { type: "string", maxLength: 256 } }, required: ["tabId", "title"], additionalProperties: false },
    enabled: () => this.model.alive && this.model.tabs.length > 0,
    verify: (input, result) => ({ passed: this.editorTabById(input.tabId)?.title === result.title, title: this.editorTabById(input.tabId)?.title ?? null })
  }, input => this.model.renameTab(input));

  textEditorTabDuplicate = command({
    id: "text-editor.tab.duplicate", risk: "local-write",
    description: "Copy an exact document tab's current buffer into an independent unsaved source-code tab with no file path. Rich documents copy their checked serialized source, preserving the original. Never writes a file.",
    inputSchema: byTab,
    enabled: () => this.model.alive,
    verify: (_input, result) => this.model.verifyDuplicate(result)
  }, input => this.model.duplicateTab(input));

  textEditorModeSet = command({
    id: "text-editor.mode.set", risk: "local-write",
    description: "Switch the active tab between source-code mode (code) and rich-text mode (wysiwyg, Markdown files only). A Markdown document holding an image, table or task list, and every HTML file, is refused with RICH_WOULD_LOSE_CONTENT (the rich editor cannot represent them and a rich save would drop them); it stays in source-code mode.",
    inputSchema: { type: "object", properties: { mode: { type: "string", enum: EDITOR_MODES } }, required: ["mode"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    verify: (input, result) => {
          const tab = this.model.active;
          const engine = input.mode === "wysiwyg" ? Boolean(this.editorContractApp().ttEditor) && !this.editorContractApp().cmEditor : Boolean(this.editorContractApp().cmEditor) && !this.editorContractApp().ttEditor;
          return { passed: String(tab?.id) === result.tabId && tab.mode === input.mode && engine && this.model.editorReady, mode: tab?.mode ?? null };
        }
  }, input => this.model.setMode(input));

  textEditorAppendPlainText = command({
    id: "text-editor.append-plain-text", destinations: { text: "none" }, risk: "local-write", paths: { path: "write" },
    description: "Append 1-8192 literal characters to the end of the active buffer (CodeMirror or TipTap). A document that has a file needs its path (text-editor.state): what changes here is saved there. With Auto Save on (the default) that is about a second later, otherwise use document.save.",
    inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 8192 }, path: { type: "string", maxLength: 4096 } }, required: ["text"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    verify: ({ text }, result) => this.editorContractApp().verifyAgentPlainText(text, result)
  }, ({ text, path: filePath }) => { this.model.requireNamedFile(filePath); return this.editorContractApp().appendAgentPlainText(text); });

  textEditorFind = command({
    id: "text-editor.find", risk: "read",
    description: "Open the find panel with a case-insensitive query (1-128 characters) and report the match count and first match. By default the query is literal text; with regex true it is a JavaScript regular expression, available in source-code tabs only, checked first on the exact document in a time-bounded sandbox (INVALID_PATTERN, REGEX_TIMEOUT or SEARCH_TOO_BROAD instead of freezing the editor).",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 }, regex: { type: "boolean" } }, required: ["query"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    verify: ({ query }, result) => this.editorContractApp().verifyAgentFind(query, result)
  }, ({ query, regex }) => this.editorContractApp().findAgentText(query, { regex: regex === true }));

  textEditorTerminalSetOpen = command({
    id: "text-editor.terminal.set-open", risk: "local-write",
    description: "Show or hide the embedded terminal drawer. Opening starts one shell session that belongs to this window; the session is closed when the window closes (the close reports the shell state as observed and never claims that descendant jobs ended). The user's Terminal app sessions are never adopted or changed. Verified by the bounded drawer state and, when opening, by the owning PTY service listing the drawer's session as not exited. Hiding keeps the session for the life of the window. Typing into and reading it are the separate text-editor.terminal.send-input and text-editor.terminal.read-output commands.",
    inputSchema: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"], additionalProperties: false },
    enabled: () => this.model.alive,
    timeoutMs: 30_000,
    verify: async (input) => {
          const terminal = this.model.terminalState();
          if (!input.open) return { passed: terminal.open === false, terminal };
          const exists = terminal.open && terminal.ready ? await this.model.terminalSessionsExist() : false;
          return { passed: terminal.open === true && terminal.ready === true && exists, terminal, ownedSessionListed: exists };
        }
  }, input => this.model.setTerminalOpen(input));

  textEditorTerminalSendInput = command({
    id: "text-editor.terminal.send-input", risk: "outward", runsCode: true,
    description: "RUNS TEXT IN THE DRAWER'S SHELL AS THE USER (arbitrary execution, no elevation): send printable text, optionally followed by Enter, to one session this window's open drawer owns (ids come from text-editor.terminal.set-open). Needs confirm:true after the user approves; at most 1024 characters, no control characters. Admission is not success: the result only says the shell accepted the bytes; read the effect with text-editor.terminal.read-output.",
    inputSchema: { type: "object", properties: { sessionId: { type: "string", maxLength: 64 }, text: { type: "string", maxLength: 1024 }, enter: { type: "boolean" }, confirm: { type: "boolean" } }, required: ["sessionId", "text", "confirm"], additionalProperties: false },
    enabled: () => this.model.alive,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
          const listed = await this.model.drawerSessionLive(result.sessionId);
          return { passed: result.accepted === true && listed, sessionId: result.sessionId, characters: result.characters, entered: result.entered, ownedSessionLive: listed, completion: "not-observed" };
        }
  }, input => this.model.sendTerminalInput(input));

  textEditorTerminalReadOutput = command({
    id: "text-editor.terminal.read-output", risk: "read", private: "terminal",
    description: "Read the bounded recent output (256-8192 bytes, default 2048) of one session this window's open drawer owns. The text is the raw tail and may contain ANSI escapes and private data; it is returned only to you and is never part of state, events or evidence. Opt-in and separate from every default read.",
    inputSchema: { type: "object", properties: { sessionId: { type: "string", maxLength: 64 }, maxBytes: { type: "integer", minimum: 256, maximum: 8192 } }, required: ["sessionId"], additionalProperties: false },
    enabled: () => this.model.alive,
    timeoutMs: 20_000,
    verify: (input, result) => {
          const panel = this.editorContractApp().terminalPanel;
          const owned = Boolean(panel) && !panel._destroyed && Array.isArray(panel.sessions) && panel.sessions.some(session => String(session.id) === input.sessionId);
          return { passed: result.sessionId === input.sessionId && owned && typeof result.output === "string", sessionId: result.sessionId, outputBytes: result.outputBytes, truncated: result.truncated, exited: result.exited };
        }
  }, input => this.model.readTerminalOutput(input));

  textEditorViewWordWrap = command({
    id: "text-editor.view.word-wrap", risk: "local-write", everyday: true,
    intents: ["break long lines in the text editor", "wrap long lines so they fit the window", "stop breaking long lines"],
    description: "Turn word wrap in the source-code editor on or off (idempotent: the value it already has changes nothing). The editor is not remounted: its undo history, text, selection, scroll and unsaved state are left as they were, and the result is checked against the editor's own wrapping class and the measured layout. In rich-text mode it is refused (CONTROL_NOT_ACTIONABLE) because word wrap applies to the source-code editor only.",
    inputSchema: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"], additionalProperties: false },
    enabled: () => this.model.alive,
    timeoutMs: 20_000,
    verify: (input, result) => {
          const snapshot = this.model.snapshot();
          const engine = this.model.wrapEngineState();
          // the class AND, where the engine can say it, the computed white space after the measure
          const laidOut = engine.whiteSpace === null || /wrap|break/u.test(engine.whiteSpace) === input.enabled;
          const engineOk = engine.mounted && engine.wrapping === input.enabled && laidOut;
          return {
            passed: snapshot.wordWrap === input.enabled && result.wordWrap === input.enabled && engineOk && result.measured === true && result.viewPreserved === true && result.bufferUnchanged === true && result.selectionUnchanged === true && result.dirtyUnchanged === true,
            wordWrap: snapshot.wordWrap, engine: engine.mounted ? "code" : "none", wrapping: engine.wrapping, whiteSpace: engine.whiteSpace, changed: result.changed, measured: result.measured, viewPreserved: result.viewPreserved,
            bufferUnchanged: result.bufferUnchanged, selectionUnchanged: result.selectionUnchanged, dirtyUnchanged: result.dirtyUnchanged
          };
        }
  }, input => this.model.setWordWrap(input));

  textEditorSearchSetOpen = command({
    id: "text-editor.search.set-open", risk: "local-write", everyday: true,
    description: "Show or hide the find and replace panel.",
    inputSchema: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"], additionalProperties: false },
    enabled: () => this.model.alive && Boolean(this.model.active),
    verify: (input) => ({ passed: this.model.snapshot().search?.open === input.open, open: this.model.snapshot().search?.open })
  }, input => this.model.setSearchOpen(input));

  textEditorSearchOptions = command({
    id: "text-editor.search.options", risk: "local-write", everyday: true,
    description: "Set the match-case, whole-word and regular-expression find options and recount matches. useRegex applies the current query as a JavaScript regular expression (source-code tabs only), checked first on the exact document in a time-bounded sandbox; a refused pattern changes nothing.",
    inputSchema: { type: "object", properties: { matchCase: { type: "boolean" }, wholeWord: { type: "boolean" }, useRegex: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.editorEditable(),
    verify: (input, result) => {
          const search = this.model.snapshot().search;
          return { passed: (input.matchCase === undefined || search.matchCase === input.matchCase) && (input.wholeWord === undefined || search.wholeWord === input.wholeWord) && (input.useRegex === undefined || search.useRegex === input.useRegex) && search.matchCount === result.matchCount, search };
        }
  }, input => this.model.setSearchOptions(input));

  textEditorSearchNavigate = command({
    id: "text-editor.search.navigate", risk: "local-write", everyday: true,
    description: "Jump to the next or previous find match (wrapping) and select it.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: SEARCH_DIRECTIONS } }, required: ["direction"], additionalProperties: false },
    enabled: () => this.editorEditable() && this.model.snapshot().search?.open === true && this.model.snapshot().search.matchCount > 0,
    verify: (_input, result) => {
          const selection = this.editorContractApp().cmEditor?.state?.selection?.main;
          const match = this.editorContractApp().searchMatches[result.expectedIndex];
          const selected = this.model.active?.mode === "code" ? Boolean(selection) && Boolean(match) && selection.from === match.from && selection.to === match.to : true;
          return { passed: String(this.model.active?.id) === result.tabId && this.editorContractApp().searchIndex === result.expectedIndex && selected, index: this.editorContractApp().searchIndex };
        }
  }, input => this.model.navigateSearch(input));

  textEditorSearchReplace = command({
    id: "text-editor.search.replace", risk: "local-write", paths: { path: "write" },
    description: "Replace the currently selected find match, or every match, with literal text (source-code mode only; run text-editor.find first). Matching follows the active find, including a regular expression, but the replacement is always literal: there is no capture-group substitution. A document that has a file needs its path (text-editor.state): what changes here is saved there.",
    inputSchema: { type: "object", properties: { replacement: { type: "string", maxLength: 4096 }, scope: { type: "string", enum: REPLACE_SCOPES }, path: { type: "string", maxLength: 4096 } }, required: ["replacement", "scope"], additionalProperties: false },
    enabled: () => this.editorEditable() && this.model.active?.mode === "code" && this.model.snapshot().search?.matchCount > 0,
    verify: (_input, result) => {
          const expected = this.model.expectedBuffer;
          const current = this.model.bufferText();
          return { passed: Boolean(expected) && expected.tabId === result.tabId && String(this.model.active?.id) === result.tabId && current === expected.text && this.model.active.dirty === true, length: current?.length ?? null };
        }
  }, ({ path: filePath, ...input }) => { this.model.requireNamedFile(filePath); return this.model.replace(input); });

  textEditorEditUndo = command({
    id: "text-editor.edit.undo", risk: "local-write", paths: { path: "write" },
    description: "A document that has a file needs its path (text-editor.state). Undo the last edit in the active buffer. Verified by the editor's own document actually changing structurally (a formatting-only edit moves no character); a no-op fails, and an editor that cannot give a comparable document fails REVISION_UNAVAILABLE before anything is done.",
    inputSchema: byFile,
    enabled: () => this.editorEditable(),
    verify: (input, result) => this.verifyEditorHistory(input, result)
  }, ({ path: filePath }) => { this.model.requireNamedFile(filePath); return this.model.history("undo"); });

  textEditorEditRedo = command({
    id: "text-editor.edit.redo", risk: "local-write", paths: { path: "write" },
    description: "A document that has a file needs its path (text-editor.state). Redo the last edit in the active buffer. Verified by the editor's own document actually changing structurally (a formatting-only edit moves no character); a no-op fails, and an editor that cannot give a comparable document fails REVISION_UNAVAILABLE before anything is done.",
    inputSchema: byFile,
    enabled: () => this.editorEditable(),
    verify: (input, result) => this.verifyEditorHistory(input, result)
  }, ({ path: filePath }) => { this.model.requireNamedFile(filePath); return this.model.history("redo"); });

  textEditorFormatToggle = command({
    id: "text-editor.format.toggle", risk: "local-write", paths: { path: "write" },
    description: "A document that has a file needs its path (text-editor.state). Toggle one inline or block format on the current rich-text selection (rich-text tabs only). With a real selection the document must change; with a collapsed cursor an inline format flips the stored mark, which is verified through the editor's active state. An optional tabId locks the target: if another tab is active when the command runs it fails STALE_TARGET and nothing is formatted.",
    inputSchema: { type: "object", properties: { format: { type: "string", enum: FORMATS }, tabId, path: { type: "string", maxLength: 4096 } }, required: ["format"], additionalProperties: false },
    enabled: () => this.editorEditable() && this.model.active?.mode === "wysiwyg",
    verify: (_input, result) => this.model.formatEvidence(result)
  }, ({ path: filePath, ...input }) => this.model.formatToggle(input, filePath));

  textEditorDocumentReplaceText = command({
    id: "text-editor.document.replace-text", risk: "local-write", paths: { path: "write" },
    description: "Edit an OPEN document live: replace one exact, unique piece of its text in the editor buffer (source text; Markdown for .md). The person sees the change at once, briefly highlighted, and one Ctrl+Z undoes it; their own unsaved edits stay. Prefer this to editing the file when the file is open here. With Auto Save on (the default) it is saved about a second later. Target a document that has a file by its path, another one by tabId (default: the active tab); find must occur exactly once (FIND_NOT_FOUND / FIND_NOT_UNIQUE otherwise). Verified by reading the live buffer back.",
    inputSchema: { type: "object", properties: { tabId, path: { type: "string", maxLength: 4096 }, find: { type: "string", maxLength: EDIT_TEXT_MAX }, replace: { type: "string", maxLength: EDIT_TEXT_MAX } }, required: ["find", "replace"], additionalProperties: false },
    enabled: () => this.editorEditable(),
    verify: (_input, result) => this.verifyAgentReplace(result)
  }, input => this.replaceAgentText(input));

  textEditorViewAutoSave = command({
    id: "text-editor.view.auto-save", risk: "local-write",
    description: "Turn Auto Save on or off (on by default). On: every file-backed tab is saved about a second after the last change, so the file always holds the person's latest text. Turning it on also saves what is unsaved now: savesNow in the result lists those files. Untitled tabs are never auto-saved.",
    inputSchema: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"], additionalProperties: false },
    verify: input => ({ passed: this._autoSave === input.enabled, autoSave: this._autoSave })
  }, input => this.setAutoSave(input.enabled));

  // The three choices of the bar "changed on disk while you were editing the same lines", for a person and the Assistant.
  textEditorDiskChangeReload = command({
    id: "text-editor.disk-change.reload", risk: "destructive", intents: ["take the version on disk", "reload the document from disk"],
    description: "A document changed on disk and has unsaved edits on the same lines (changedOnDisk in text-editor.state): take the version on disk. The person's unsaved edits leave the document. Needs `document` as text-editor.state gives it for that tab: when it was edited, renamed or closed in the meantime, nothing happens (STALE_TARGET).",
    inputSchema: { type: "object", properties: { document: DOCUMENT_SCHEMA }, required: ["document"], additionalProperties: false },
    enabled: () => this.model.alive && this._conflicts.size > 0,
    verify: (_input, result) => { const tab = this.editorTabById(result.tabId); return { passed: Boolean(tab) && tab.changedOnDisk === false && tab.dirty === false, tabId: result.tabId }; }
  }, input => this.model.resolveDiskChange(input, "reload"));

  textEditorDiskChangeKeep = command({
    id: "text-editor.disk-change.keep", risk: "destructive", paths: { path: "write" }, intents: ["keep my version", "keep my edits over the version on disk"],
    description: "A document changed on disk and has unsaved edits on the same lines (changedOnDisk in text-editor.state): keep the text in the editor. Needs the document's path and `diskVersion`, both from text-editor.state; when the file changed once more since, nothing happens (STALE_TARGET). The next save writes it over the version on disk; with Auto Save on (savesByItself in the result) that is about a second later, otherwise run document.save. Without tabId: the active tab, else the only one that waits.",
    inputSchema: { type: "object", properties: { tabId, path: { type: "string", maxLength: 4096 }, diskVersion: { type: "integer", minimum: 1 } }, required: ["path", "diskVersion"], additionalProperties: false },
    enabled: () => this.model.alive && this._conflicts.size > 0,
    verify: (_input, result) => { const tab = this.editorTabById(result.tabId); return { passed: Boolean(tab) && tab.changedOnDisk === false, tabId: result.tabId }; }
  }, input => this.model.resolveDiskChange(input, "keep"));

  textEditorDiskChangeCompare = command({
    id: "text-editor.disk-change.compare", risk: "local-write", intents: ["compare with the version on disk"],
    description: "A document changed on disk and has unsaved edits on the same lines (changedOnDisk in text-editor.state): open the version on disk in a new tab without a file. Nothing is decided or written; the document still waits for reload or keep. Without tabId: the active tab, else the only one that waits.",
    inputSchema: { type: "object", properties: { tabId }, additionalProperties: false },
    enabled: () => this.model.alive && this._conflicts.size > 0,
    verify: (_input, result) => {
          const copy = this.editorTabById(result.comparisonTabId);
          return { passed: Boolean(copy) && copy.path === null && this.activeEditorTab() === result.comparisonTabId && this.editorTabById(result.tabId)?.changedOnDisk === true, comparisonTabId: result.comparisonTabId };
        }
  }, input => this.model.resolveDiskChange(input, "compare"));
  static styles = `${OsAppShellBase.styles}${LIVE_DOCUMENT_STYLES}
    .ote-status-live { margin-inline-start: 12px; opacity: 0.85; transition: opacity var(--os-motion-duration-slow, 300ms) ease; }
    .ote-status-live:empty { opacity: 0; }
    .ote-workspace { display: flex; flex-direction: column; inline-size: 100%; block-size: 100%; overflow: hidden; background: var(--os-surface-0, var(--bs-body-bg)); color: var(--os-text-primary, var(--bs-body-color)); }
    .ote-toolbar { display: flex; align-items: center; gap: 4px; padding: 4px 10px; border-block-end: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); flex-wrap: wrap; }
    .ote-toolbar-group { display: flex; align-items: center; gap: 1px; }
    .ote-toolbar-separator { inline-size: 1px; block-size: 20px; background: var(--os-border-color, var(--bs-border-color)); margin-inline: 3px; flex-shrink: 0; }
    /* WYSIWYG-only toolbar groups — shown/hidden based on mode */
    .ote-toolbar[data-rich-mode="false"] .ote-rich-group { display: none; }
    .ote-toolbar[data-rich-mode="true"]  .ote-code-only-group { display: none; }
    .ote-toolbar[data-no-rich-file="true"] .ote-mode-switcher-group { display: none; }
    .ote-tool-btn { inline-size: 28px; block-size: 28px; border: 0; border-radius: var(--os-radius-sm); color: var(--os-text-primary, var(--bs-body-color)); background: transparent; display: grid; place-items: center; cursor: pointer; transition: background var(--os-t-fast); font-size: var(--os-text-sm); flex-shrink: 0; }
    @media (hover: hover) { .ote-tool-btn:hover { background: var(--os-hover-bg); } }
    .ote-tool-btn[data-active="true"] { background: var(--os-active-bg); color: var(--os-accent, var(--bs-primary)); }
    .ote-tool-btn:disabled { opacity: .35; cursor: not-allowed; pointer-events: none; }

    .ote-editor-container { flex: 1 1 auto; min-block-size: 0; display: flex; overflow: hidden; }
    .ote-cm-wrapper, .ote-tt-wrapper { inline-size: 100%; block-size: 100%; display: none; flex-direction: column; }
    .ote-cm-wrapper[data-active="true"] { display: flex; }
    .ote-tt-wrapper[data-active="true"] { display: flex; }

    .ote-cm-editor { flex: 1 1 auto; min-block-size: 0; overflow: hidden; font-family: var(--app-font-terminal); font-size: var(--app-font-content-size, var(--os-text-base)); }
    .ote-cm-editor .cm-editor { block-size: 100%; display: flex; flex-direction: column; }
    .ote-cm-editor .cm-scroller { flex: 1 1 auto; overflow: auto; }

    .ote-tt-outer { flex: 1 1 auto; min-block-size: 0; overflow-y: auto; }
    .ote-tt-editor { padding: 24px 32px; min-block-size: 100%; outline: none; font-family: var(--app-font-content, inherit); font-size: var(--app-font-content-size, var(--os-text-base)); box-sizing: border-box; max-inline-size: 900px; margin-inline: auto; }
    .ote-tt-editor .ProseMirror { outline: none; min-block-size: 200px; }
    .ote-tt-editor p { margin-block-end: 1em; line-height: 1.7; }
    .ote-tt-editor h1 { font-size: 2em; margin-block: 0.5em 0.3em; border-block-end: 1px solid var(--os-border-color, var(--bs-border-color)); padding-block-end: 0.2em; }
    .ote-tt-editor h2 { font-size: 1.5em; margin-block: 0.5em 0.3em; }
    .ote-tt-editor h3 { font-size: 1.25em; margin-block: 0.5em 0.3em; }
    .ote-tt-editor ul, .ote-tt-editor ol { padding-inline-start: 24px; margin-block-end: 1em; }
    .ote-tt-editor li { margin-block-end: 0.25em; }
    .ote-tt-editor code { background: color-mix(in srgb, var(--os-scrim-color) 25%, transparent); padding: 2px 5px; border-radius: 3px; font-family: var(--app-font-terminal); font-size: 0.9em; }
    .ote-tt-editor pre { background: color-mix(in srgb, var(--os-scrim-color) 35%, transparent); padding: 14px 16px; border-radius: var(--os-radius-sm); overflow-x: auto; font-family: var(--app-font-terminal); margin-block-end: 1em; }
    .ote-tt-editor pre code { background: none; padding: 0; }
    .ote-tt-editor blockquote { border-inline-start: 4px solid var(--os-accent, var(--bs-primary)); padding-inline-start: 16px; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-inline: 0; margin-block-end: 1em; }
    .ote-tt-editor table { border-collapse: collapse; margin-block-end: 1em; inline-size: 100%; }
    .ote-tt-editor th, .ote-tt-editor td { border: 1px solid var(--os-border-color, var(--bs-border-color)); padding: 8px 12px; text-align: start; }
    .ote-tt-editor th { background: color-mix(in srgb, var(--os-scrim-color) 12%, transparent); font-weight: 600; }
    .ote-tt-editor hr { border: none; border-block-start: 1px solid var(--os-border-color, var(--bs-border-color)); margin-block: 1.5em; }
    .ote-tt-editor a { color: var(--os-accent, var(--bs-primary)); text-decoration: underline; }

    .ote-rich-notice { padding: 6px 12px; font-size: var(--os-text-xs); background: var(--os-surface-2, var(--bs-tertiary-bg)); color: var(--os-text-secondary, var(--bs-secondary-color)); border-block-end: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); flex-shrink: 0; }
    .ote-rich-notice[hidden] { display: none; }

    .ote-status-bar { display: flex; justify-content: space-between; align-items: center; padding: 3px 12px; border-block-start: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); flex-shrink: 0; }
    .ote-status-left, .ote-status-right { display: flex; gap: 16px; }

    .ote-mode-switcher-group { display: flex; background: var(--os-surface-3, var(--bs-tertiary-bg)); border-radius: var(--os-radius-md); padding: 2px; gap: 2px; border: 1px solid var(--os-border-color, var(--bs-border-color)); }
    .ote-mode-btn { border: 0; border-radius: calc(var(--os-radius-sm) - 1px); padding: 3px 10px; font-size: var(--os-text-xs); font-weight: var(--os-button-weight); color: var(--os-text-secondary, var(--bs-secondary-color)); background: transparent; cursor: pointer; transition: background var(--os-t-fast), color var(--os-t-fast); white-space: nowrap; }
    .ote-mode-btn:hover { color: var(--os-text-primary, var(--bs-body-color)); }
    .ote-mode-btn[data-active="true"] { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); }
    .ote-mode-btn:disabled { opacity: .4; cursor: not-allowed; }

    .ote-search-panel { display: none; flex-direction: column; gap: 6px; padding: 8px 14px; border-block-end: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); flex-shrink: 0; }
    .ote-search-panel[data-open="true"] { display: flex; }
    .ote-search-row { display: flex; align-items: center; gap: 8px; }
    .ote-search-input-label { min-inline-size: 56px; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-xs); flex-shrink: 0; }
    .ote-search-input { flex: 1 1 auto; background: var(--os-surface-3, var(--bs-tertiary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-field-radius); padding: 4px 8px; color: var(--os-text-primary, var(--bs-body-color)); font-size: var(--os-field-size); outline: none; transition: border-color var(--os-t-fast); min-inline-size: 0; }
    ::highlight(ote-match) { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-accent, var(--bs-white)); }
    .ote-search-input:focus { border-color: var(--os-accent, var(--bs-primary)); }
    .ote-search-opts { display: flex; gap: 2px; flex-shrink: 0; }
    .ote-search-opt-btn { inline-size: 22px; block-size: 22px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; display: grid; place-items: center; cursor: pointer; background: transparent; color: var(--os-text-secondary, var(--bs-secondary-color)); transition: background var(--os-t-fast); padding: 0; }
    .ote-search-opt-btn:hover { background: var(--os-hover-bg); }
    .ote-search-opt-btn[data-active="true"] { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); border-color: var(--os-accent, var(--bs-primary)); }
    .ote-search-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .ote-search-btn { padding: 4px 10px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-button-radius); background: transparent; color: var(--os-text-primary, var(--bs-body-color)); font-size: var(--os-text-xs); cursor: pointer; transition: background var(--os-t-fast); white-space: nowrap; }
    .ote-search-btn:hover { background: var(--os-hover-bg); }
    .ote-search-btn-primary { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); border-color: var(--os-accent, var(--bs-primary)); }
    .ote-search-btn-primary:hover { filter: brightness(1.1); }
    .ote-search-count { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); min-inline-size: 56px; text-align: end; }
    .ote-search-close { inline-size: 20px; block-size: 20px; border: 0; border-radius: var(--os-radius-sm); background: transparent; cursor: pointer; color: var(--os-text-secondary, var(--bs-secondary-color)); display: grid; place-items: center; margin-inline-start: 4px; }
    .ote-search-close:hover { background: var(--os-hover-bg); color: var(--os-text-primary, var(--bs-body-color)); }

    .ote-bottom-drawer { flex-shrink: 0; overflow: hidden; display: flex; flex-direction: column; block-size: 0; transition: block-size var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .ote-bottom-drawer[data-open="true"] { border-block-start: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); }
    .ote-terminal-resizer { block-size: 4px; background: transparent; cursor: row-resize; flex-shrink: 0; transition: background var(--os-motion-duration-fast); }
    .ote-terminal-resizer:hover, .ote-terminal-resizer[data-dragging="true"] { background: var(--os-accent, var(--bs-primary)); }
    .ote-terminal-host { flex: 1 1 auto; min-block-size: 0; position: relative; overflow: hidden; }

    /* ── Slash command palette ── */
    .ote-slash-palette {
      position: fixed;
      z-index: 20000;
      background: var(--bs-secondary-bg, #1e1e2e);
      border: 1px solid var(--bs-border-color, rgba(255,255,255,0.12));
      border-radius: var(--os-radius-sm);
      box-shadow: 0 12px 40px color-mix(in srgb, var(--os-shadow-color) 55%, transparent);
      padding: 6px;
      min-inline-size: 200px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      animation: ote-slide-in var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      backdrop-filter: blur(12px);
    }
    .ote-slash-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 7px 10px;
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      border: 0;
      background: transparent;
      color: var(--os-text-primary, var(--bs-body-color));
      font-size: var(--os-text-sm);
      text-align: start;
      width: 100%;
      transition: background var(--os-motion-duration-fast);
    }
    .ote-slash-item:hover, .ote-slash-item[data-active="true"] {
      background: var(--os-hover-bg, rgba(255,255,255,0.07));
    }
    .ote-slash-item[data-active="true"] { background: var(--os-active-bg, rgba(255,255,255,0.1)); }
    .ote-slash-icon { font-size: var(--os-text-base); inline-size: 22px; text-align: center; color: var(--os-accent, var(--bs-primary)); }
    .ote-slash-label { font-weight: 500; }
    .ote-slash-hint { font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-inline-start: auto; }
  `;

  // Kept between openings by the shared app-state mechanism (app-shell/AppViewState.js).
  static rememberedState = ["_wordWrap"];

  constructor(config) {
    super({
      appId: "org.appmage.TextEditor",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: true,
      supportedExtensions: SUPPORTED_EXTS,
      defaultFolder: "documents",   // the file picker opens here when no file is open (user folders U6)
      fileFilters: [
        { label:"Text and source files", patterns:SUPPORTED_EXTS },
        { label:"Plain text", patterns:["*.txt", "*.md", "*.markdown"] },
        { label:"Web files", patterns:["*.html", "*.htm", "*.css", "*.js", "*.json", "*.xml"] }
      ],
      allowAllFiles: true,
      localStorageKey: "ote-tabs-state",
      defaultTabTitle: "Untitled",
      ...config
    });

    this.cmEditor = null;
    this.ttEditor = null;
    this._renderingTabId = null;
    this.terminalPanel = null;
    this.terminalHeight = 260;
    this.searchMatches = [];
    this.searchIndex = 0;
    this.matchCase = false;
    this.wholeWord = false;
    this.useRegex = false;
    this.destroyed = false;
    this._wordWrap = true;
    this.model = new TextEditorModel({ app: this, richExtensions: [...RICH_EXTS] });
    this._autoSave = readAutoSavePreference();

    this.applyStyles("OsTextEditorApp-style", this.constructor.styles);
  }

  async initialize() {
    this.createShell();
    this.setWindowTitle(this.t("Text Editor"));

    // createShell mounted the component fields before any bound toolbar/menu.

    const workspace = this.el("div", "ote-workspace");
    this.workspaceHost.appendChild(workspace);

    // ── Toolbar ──────────────────────────────────────────────────────────────
    const toolbar = this.el("header", "ote-toolbar");
    this.toolbar = toolbar;
    workspace.appendChild(toolbar);

    const fileGroup = this.el("div", "ote-toolbar-group");
    this.btnOpen    = this.toolBtn("folder",               "Open File (Ctrl+O)",        () => this.openFileSelector());
    this.btnSave    = this.toolBtn("save",                 "Save (Ctrl+S)",             () => this.saveActiveFile());
    this.btnSaveAs  = this.toolBtn("save2",                "Save As…",                  () => this.saveActiveFileAs());
    fileGroup.append(this.btnOpen, this.btnSave, this.btnSaveAs);
    // Open, Save As and the terminal drawer need a native picker / spawn a shell: human-only by design.

    const histGroup = this.el("div", "ote-toolbar-group");
    this.btnUndo = this.toolBtn("arrow-counterclockwise",  "Undo (Ctrl+Z)",             null, { commandId: "text-editor.edit.undo", input: () => this._ownFile() });
    this.btnRedo = this.toolBtn("arrow-clockwise",         "Redo (Ctrl+Y)",             null, { commandId: "text-editor.edit.redo", input: () => this._ownFile() });
    histGroup.append(this.btnUndo, this.btnRedo);

    const styleGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnBold   = this.toolBtn("type-bold",          "Bold",          null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("bold") });
    this.btnItalic = this.toolBtn("type-italic",        "Italic",        null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("italic") });
    this.btnUnder  = this.toolBtn("type-underline",     "Underline",     null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("underline") });
    this.btnStrike = this.toolBtn("type-strikethrough", "Strikethrough", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("strike") });
    styleGroup.append(this.btnBold, this.btnItalic, this.btnUnder, this.btnStrike);

    const codeGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnInlineCode = this.toolBtn("code",        "Inline Code", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("code") });
    this.btnCodeBlock  = this.toolBtn("code-square", "Code Block",  null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("codeBlock") });
    codeGroup.append(this.btnInlineCode, this.btnCodeBlock);

    const headGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnH1 = this.toolBtn("type-h1", "Heading 1", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("h1") });
    this.btnH2 = this.toolBtn("type-h2", "Heading 2", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("h2") });
    this.btnH3 = this.toolBtn("type-h3", "Heading 3", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("h3") });
    headGroup.append(this.btnH1, this.btnH2, this.btnH3);

    const listGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnBulletList  = this.toolBtn("list-ul", "Bullet List",   null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("bulletList") });
    this.btnOrderedList = this.toolBtn("list-ol", "Ordered List",  null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("orderedList") });
    listGroup.append(this.btnBulletList, this.btnOrderedList);

    const insertGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnBlockquote = this.toolBtn("quote", "Blockquote",      null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("blockquote") });
    this.btnHR         = this.toolBtn("hr",    "Horizontal Rule", null, { commandId: "text-editor.format.toggle", input: () => this._formatInput("hr") });
    insertGroup.append(this.btnBlockquote, this.btnHR);

    const alignGroup = this.el("div", "ote-toolbar-group ote-rich-group");
    this.btnAlignLeft   = this.toolBtn("text-left",   "Align Left",    () => this.toggleFormat("alignLeft"));
    this.btnAlignCenter = this.toolBtn("text-center", "Align Center",  () => this.toggleFormat("alignCenter"));
    this.btnAlignRight  = this.toolBtn("text-right",  "Align Right",   () => this.toggleFormat("alignRight"));
    alignGroup.append(this.btnAlignLeft, this.btnAlignCenter, this.btnAlignRight);

    const codeToolsGroup = this.el("div", "ote-toolbar-group ote-code-only-group");
    this.btnWrapToggle = this.toolBtn("text-wrap", "Toggle Word Wrap", null, { commandId: "text-editor.view.word-wrap", input: () => ({ enabled: !this._wordWrap }) });
    this.btnWrapToggle.setAttribute("data-active", String(this._wordWrap));
    codeToolsGroup.append(this.btnWrapToggle);

    this.modeSwitcherGroup = this.el("div", "ote-toolbar-group ote-mode-switcher-group");
    this.btnModeWysiwyg = this.el("button", "ote-mode-btn", this.t("Rich Text"));
    this.btnModeCode    = this.el("button", "ote-mode-btn", this.t("Source Code"));
    this.bindCommand(this.btnModeWysiwyg, { commandId: "text-editor.mode.set", input: { mode: "wysiwyg" } });
    this.bindCommand(this.btnModeCode,    { commandId: "text-editor.mode.set", input: { mode: "code" } });
    this.modeSwitcherGroup.append(this.btnModeWysiwyg, this.btnModeCode);

    const utilGroup = this.el("div", "ote-toolbar-group");
    this.btnSearch   = this.toolBtn("search",   "Find & Replace (Ctrl+F)",   null, { commandId: "text-editor.search.set-open", input: () => ({ open: this.searchPanel.dataset.open !== "true" }) });
    // the toolbar button and Ctrl+` execute the same contract command an agent uses
    this.btnTerminal = this.toolBtn("terminal", "Toggle Terminal (Ctrl+`)",   null, { commandId: "text-editor.terminal.set-open", input: () => ({ open: this.bottomDrawer.dataset.open !== "true" }) });
    utilGroup.append(this.btnSearch, this.btnTerminal);

    toolbar.append(
      fileGroup,  this.sep(),
      histGroup,  this.sep(),
      styleGroup, codeGroup, headGroup, listGroup, insertGroup, alignGroup, this.sep(),
      codeToolsGroup,
      this.modeSwitcherGroup, this.sep(),
      utilGroup
    );

    // ── Find & Replace Panel ──────────────────────────────────────────────────
    this.searchPanel = this.el("div", "ote-search-panel");
    workspace.appendChild(this.searchPanel);

    const findRow = this.el("div", "ote-search-row");
    const findLabel = this.el("span", "ote-search-input-label", this.t("Find:"));
    this.findInput = this.el("input", "ote-search-input");
    this.findInput.type = "text";
    this.findInput.placeholder = this.t("Search…");

    const searchOpts = this.el("div", "ote-search-opts");
    this.btnMatchCase  = this._searchOptBtn("Aa",  "Match Case");
    this.btnWholeWord  = this._searchOptBtn("W",   "Match Whole Word");
    this.btnUseRegex   = this._searchOptBtn(".*",  "Use Regular Expression");
    this.bindCommand(this.btnMatchCase, { commandId: "text-editor.search.options", input: () => ({ matchCase: !this.matchCase }) });
    this.bindCommand(this.btnWholeWord, { commandId: "text-editor.search.options", input: () => ({ wholeWord: !this.wholeWord }) });
    // the regex toggle is the same contract command as the other options, so a human and an agent share one bounded path
    this.bindCommand(this.btnUseRegex, { commandId: "text-editor.search.options", input: () => ({ useRegex: !this.useRegex }) });
    searchOpts.append(this.btnMatchCase, this.btnWholeWord, this.btnUseRegex);

    const findActions = this.el("div", "ote-search-actions");
    this.btnFindPrev = this.button("ote-search-btn", "↑", null);
    this.btnFindNext = this.button("ote-search-btn ote-search-btn-primary", "↓", null);
    this.bindCommand(this.btnFindPrev, { commandId: "text-editor.search.navigate", input: { direction: "previous" } });
    this.bindCommand(this.btnFindNext, { commandId: "text-editor.search.navigate", input: { direction: "next" } });
    this.btnFindPrev.title = this.t("Previous (Shift+Enter)");
    this.btnFindNext.title = this.t("Next (Enter)");
    this.searchCount = this.el("span", "ote-search-count", "");
    const closeBtn = this.button("ote-search-close", "✕", null);
    this.bindCommand(closeBtn, { commandId: "text-editor.search.set-open", input: { open: false } });
    closeBtn.title = this.t("Close (Esc)");
    findActions.append(this.btnFindPrev, this.btnFindNext, this.searchCount, closeBtn);

    findRow.append(findLabel, this.findInput, searchOpts, findActions);

    const replaceRow = this.el("div", "ote-search-row");
    const replaceLabel = this.el("span", "ote-search-input-label", this.t("Replace:"));
    this.replaceInput = this.el("input", "ote-search-input");
    this.replaceInput.type = "text";
    this.replaceInput.placeholder = this.t("Replace…");

    const replaceActions = this.el("div", "ote-search-actions");
    this.btnReplace    = this.button("ote-search-btn", this.t("Replace"),     null);
    this.btnReplaceAll = this.button("ote-search-btn", this.t("Replace All"), null);
    this.bindCommand(this.btnReplace,    { commandId: "text-editor.search.replace", input: () => ({ replacement: this.replaceInput.value, scope: "current", ...this._ownFile() }) });
    this.bindCommand(this.btnReplaceAll, { commandId: "text-editor.search.replace", input: () => ({ replacement: this.replaceInput.value, scope: "all", ...this._ownFile() }) });
    replaceActions.append(this.btnReplace, this.btnReplaceAll);
    replaceRow.append(replaceLabel, this.replaceInput, replaceActions);

    this.searchPanel.append(findRow, replaceRow);

    this.findInput.addEventListener("input",   () => this._scheduleSearch());
    this.findInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.runCommand("text-editor.search.navigate", { direction: e.shiftKey ? "previous" : "next" }, { quiet: true }); }   // no match: the counter says so
      else if (e.key === "Escape") { e.preventDefault(); this.runCommand("text-editor.search.set-open", { open: false }); }
    });
    this.replaceInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); this.runCommand("text-editor.search.set-open", { open: false }); }
    });

    // ── Editor Area ───────────────────────────────────────────────────────────
    const editorArea = this.el("div", "ote-editor-container");
    workspace.appendChild(editorArea);

    this.cmWrapper  = this.el("div", "ote-cm-wrapper");
    this.cmContainer = this.el("div", "ote-cm-editor");
    this.cmWrapper.appendChild(this.cmContainer);

    this.ttWrapper  = this.el("div", "ote-tt-wrapper");
    this.ttOuter    = this.el("div", "ote-tt-outer");
    this.ttContainer = this.el("div", "ote-tt-editor");
    this.ttOuter.appendChild(this.ttContainer);
    this.ttWrapper.appendChild(this.ttOuter);

    editorArea.append(this.cmWrapper, this.ttWrapper);
    // "changed on disk" bar for an outside change that overlaps unsaved edits (shared with every editing app)
    this.changeBar = createChangeBar(document);
    workspace.insertBefore(this.changeBar.element, editorArea);

    // ── Terminal Bottom Drawer ────────────────────────────────────────────────
    this.bottomDrawer = this.el("div", "ote-bottom-drawer");
    const resizer = this.el("div", "ote-terminal-resizer");
    this.terminalHost = this.el("div", "ote-terminal-host");
    this.bottomDrawer.append(resizer, this.terminalHost);
    workspace.appendChild(this.bottomDrawer);

    resizer.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      resizer.setPointerCapture(e.pointerId);
      resizer.dataset.dragging = "true";
      const startY = e.clientY;
      const startH = this.bottomDrawer.offsetHeight;
      const onMove = (ev) => {
        const h = Math.max(80, Math.min(700, startH - (ev.clientY - startY)));
        this.terminalHeight = h;
        this.bottomDrawer.style.blockSize = h + "px";
      };
      const onUp = () => {
        resizer.releasePointerCapture(e.pointerId);
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", onUp);
        resizer.dataset.dragging = "false";
      };
      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", onUp);
    });

    // ── Status Bar ────────────────────────────────────────────────────────────
    const statusBar = this.el("footer", "ote-status-bar");
    const statusLeft = this.el("div", "ote-status-left");
    this.statusPos = this.el("span", "", "Ln 1, Col 1");
    this.statusLive = this.el("span", "ote-status-live", "");
    this.statusLive.setAttribute("aria-live", "polite");
    statusLeft.append(this.statusPos, this.statusLive);
    const statusRight = this.el("div", "ote-status-right");
    this.statusMode = this.el("span", "", "");
    this.statusEncoding = this.el("span", "", this._formatLabel());
    statusRight.append(this.statusMode, this.statusEncoding);
    statusBar.append(statusLeft, statusRight);
    workspace.appendChild(statusBar);

    await loadEditorScripts();
    this._registerHotkeys();

    // Register theme changed observer
    this._themeHandler = () => this.refreshEditorTheme();
    window.addEventListener("themeChanged", this._themeHandler);
    window.addEventListener("appearanceChanged", this._themeHandler);
    this.themeObserver = new MutationObserver(this._themeHandler);
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-bs-theme"] });

    this._updateMenu();
    // Open files are watched from the first restored tab on: a change by the Assistant or another program shows at once.
    this._startLiveDocuments();
    await super.initialize();
    this._bindNewTabHotkey();
  }

  /**
   * Ctrl+N through the shared executor. The base registers `oas-new` during initialize with a direct
   * newUntitledTab() call; this replaces that one scoped identity afterwards, keeping the default shortcut (a remapped binding is
   * read back by the same id). newUntitledTab itself is not overridden, so startup and restore paths and the domain's own
   * document.new implementation never recurse.
   */
  _bindNewTabHotkey() {
    if (!this.config.documentMode) return;
    this.unregisterHotkey("oas-new");
    this.registerHotkey("oas-new", { key: "n", ctrlKey: true }, this.t("New Tab"), () => this.runCommand("text-editor.document.new"));
  }

  agentRichParagraphs(text) {
    return text.split(/\r\n?|\n/u).map(line => ({ type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) }));
  }

  appendAgentPlainText(text) {
    if (typeof text !== "string" || !text.length || text.length > 8192 || text.includes("\0")) {
      throw Object.assign(new Error("Text Editor append requires 1–8192 literal characters without NUL"), { code: "INVALID_TEXT" });
    }
    const tab = this.currentTab;
    if (!tab || this._renderingTabId !== tab.id) {
      throw Object.assign(new Error("Active Text Editor tab is not ready"), { code: "TARGET_NOT_READY" });
    }
    const tabId = String(tab.id);
    if (tab.mode === "code") {
      const editor = this.cmEditor;
      if (!editor?.state?.doc || typeof editor.dispatch !== "function") {
        throw Object.assign(new Error("CodeMirror document is not ready"), { code: "TARGET_NOT_READY" });
      }
      const beforeLength = editor.state.doc.length;
      editor.dispatch({ changes: { from: beforeLength, to: beforeLength, insert: text } });
      if (this.currentTab?.id !== tab.id || this._renderingTabId !== tab.id || this.cmEditor !== editor) {
        throw Object.assign(new Error("Active Text Editor tab or engine changed during append"), { code: "STALE_TARGET" });
      }
      return { tabId, mode: "code", beforeLength, appendedLength: text.length };
    }
    if (tab.mode === "wysiwyg") {
      const editor = this.ttEditor;
      if (!editor?.state?.doc?.content || typeof editor.commands?.insertContentAt !== "function" || typeof editor.getJSON !== "function") {
        throw Object.assign(new Error("TipTap document is not ready"), { code: "TARGET_NOT_READY" });
      }
      const beforeParagraphCount = editor.getJSON().content?.length || 0;
      const paragraphs = this.agentRichParagraphs(text);
      if (editor.commands.insertContentAt(editor.state.doc.content.size, paragraphs) !== true) {
        throw Object.assign(new Error("TipTap declined the append transaction"), { code: "EDIT_FAILED" });
      }
      if (this.currentTab?.id !== tab.id || this._renderingTabId !== tab.id || this.ttEditor !== editor) {
        throw Object.assign(new Error("Active Text Editor tab or engine changed during append"), { code: "STALE_TARGET" });
      }
      return { tabId, mode: "wysiwyg", beforeParagraphCount, appendedParagraphs: paragraphs.length };
    }
    throw Object.assign(new Error("Active Text Editor mode cannot receive plain text"), { code: "EDITOR_MODE_UNSUPPORTED" });
  }

  verifyAgentPlainText(text, result) {
    const tab = this.currentTab;
    if (!result || String(tab?.id) !== result.tabId || tab.mode !== result.mode || this._renderingTabId !== tab.id) {
      throw Object.assign(new Error("Text Editor tab or mode changed before edit verification"), { code: "STALE_TARGET" });
    }
    if (result.mode === "code") {
      const document = this.cmEditor?.state?.doc;
      const current = document?.toString?.();
      return { passed: typeof current === "string" && current.length === result.beforeLength + result.appendedLength
        && current.slice(result.beforeLength) === text && tab.dirty === true,
      tabId: result.tabId, mode: "code", dirty: tab.dirty === true };
    }
    if (result.mode === "wysiwyg") {
      const content = this.ttEditor?.getJSON?.().content;
      const expected = this.agentRichParagraphs(text);
      return { passed: Array.isArray(content) && content.length === result.beforeParagraphCount + result.appendedParagraphs
        && JSON.stringify(content.slice(result.beforeParagraphCount)) === JSON.stringify(expected) && tab.dirty === true,
      tabId: result.tabId, mode: "wysiwyg", dirty: tab.dirty === true };
    }
    return { passed: false, tabId: result.tabId, mode: result.mode };
  }

  async saveAgentActiveDocument(expectedPath) {
    const tab = this.currentTab;
    if (!tab || !tab.path || this._renderingTabId !== tab.id) {
      throw Object.assign(new Error("Text Editor Save requires one loaded path-bound tab"), { code: "TARGET_NOT_READY" });
    }
    if (typeof expectedPath !== "string" || !expectedPath.length || expectedPath.length > 4096) {
      throw Object.assign(new Error("Text Editor Save requires the exact active-tab path"), { code: "INVALID_PATH" });
    }
    if (expectedPath !== tab.path) {
      throw Object.assign(new Error("Text Editor active-tab path differs from approved path"), { code: "STALE_TARGET" });
    }
    const expected = this.serializeEditorState(tab, { strict: true });
    tab.content = expected;
    const tabId = String(tab.id);
    const filePath = tab.path;
    if ((await this.saveFile(tab, { notifyOnError: false })) !== true) {
      if (this.lastSaveError?.code === "ENCODING_CANNOT_HOLD") throw this._encodingRefusal(this.lastSaveError);
      throw Object.assign(new Error("Text Editor write did not succeed"), { code: "SAVE_FAILED" });
    }
    if (this.currentTab?.id !== tab.id || tab.path !== filePath) {
      throw Object.assign(new Error("Text Editor tab/path changed during Save"), { code: "STALE_TARGET" });
    }
    const payload = this.documentPayload(tab, expected);
    const readback = await this.rpc("FileManagerRpc.readFile", { filePath, encoding: payload.encoding });
    if (readback?.content !== payload.content) {
      throw Object.assign(new Error("Saved file read-back does not match editor content"), { code: "SAVE_NOT_VERIFIED" });
    }
    return { tabId, filePath, contentLength: expected.length, readbackMatches: true };
  }

  /** The same refusal, saying what to do about it. */
  _encodingRefusal(error) {
    return Object.assign(new Error(`${error.message}. Nothing was written. Convert the document first: text-editor.document.set-encoding with encoding utf-8.`), { code: error.code, encoding: error.encoding, characters: error.characters });
  }

  /** What the status bar says about the file: its encoding, and its line endings when they are not the usual ones. */
  _formatLabel(format = this.currentTab?.textFormat) {
    return [encodingLabel(format), lineEndingLabel(format)].filter(Boolean).join(" · ");
  }

  /** Converts the active document. With a file: written at once, so the status never says what the file is not. */
  async setDocumentEncoding({ encoding, bom }) {
    const tab = this.currentTab;
    if (!tab || this._renderingTabId !== tab.id) throw Object.assign(new Error("Converting requires one loaded document"), { code: "TARGET_NOT_READY" });
    const next = { encoding, bom: bom ?? encoding.startsWith("utf-16") };
    if (encoding === "windows-1252") next.bom = false;
    Object.assign(next, withLineEnding(next, tab.textFormat));
    const content = this.serializeEditorState(tab, { strict: true });
    try { encodeDocument(content, next); } catch (error) { throw Object.assign(new Error(`${error.message}. Nothing was changed.`), { code: error.code }); }
    const previous = tab.textFormat, file = tab.path;
    if (file) {
      await this.liveDocs?.checkNow(file);
      if (this.currentTab !== tab || tab.path !== file) throw Object.assign(new Error("The active document changed; nothing was converted"), { code: "STALE_TARGET" });
      if (this._conflicts.has(tab.id)) throw Object.assign(new Error("This document has an unresolved change on disk; reload it, keep this version or compare the two first"), { code: "DOCUMENT_CONFLICT" });
    }
    tab.textFormat = next;
    if (tab.path && (await this.saveFile(tab, { notifyOnError: false })) !== true) {
      tab.textFormat = previous;
      this._renderTabStrip();
      throw Object.assign(new Error("The file could not be written; the document keeps its old encoding"), { code: "SAVE_FAILED" });
    }
    this._renderTabStrip();
    return { tabId: String(tab.id), encoding: encodingLabel(next), written: Boolean(tab.path) };
  }

  /**
   * The one Save As executor (agent command and human picker): write the editor's exact content to a path, read it back, then
   * bind the tab. Create-only unless the person agreed to a replacement. The tab object is re-verified after every
   * await; a newer edit made meanwhile is preserved as unsaved, and a replaced or switched tab is never rebound.
   */
  /**
   * Explicit-code mapping of a Save As write failure. Only FILE_EXISTS proves a destination collision (a raw EEXIST
   * is NOT one: it can be a path component that is a file). The shown message comes from this fixed table, never from the
   * incoming error, because another layer may have put a path or an internal name in it.
   */
  _saveAsFailure(error) {
    const MESSAGES = {
      FILE_EXISTS: ["TARGET_EXISTS", "That file already exists; nothing was written"],
      PARENT_NOT_DIRECTORY: ["PARENT_NOT_DIRECTORY", "A part of the destination path is a file, not a folder"],
      PARENT_NOT_WRITABLE: ["PARENT_NOT_WRITABLE", "The destination folder cannot be written"],
      READ_ONLY_FILESYSTEM: ["READ_ONLY_FILESYSTEM", "The destination is on a read-only file system"],
      NO_SPACE: ["NO_SPACE", "There is no space left for the file"],
      NAME_TOO_LONG: ["NAME_TOO_LONG", "The destination file name or path is too long"],
      PUBLISH_UNSUPPORTED: ["PUBLISH_UNSUPPORTED", "This file system cannot publish a new file atomically"],
      // the file exists but the save is NOT confirmed: the tab stays unbound and dirty
      PUBLISHED_CLEANUP_FAILED: ["PUBLISHED_CLEANUP_FAILED", "The file was created but its temporary entry could not be removed; the save is not confirmed"],
      PUBLISHED_NOT_DURABLE: ["PUBLISHED_NOT_DURABLE", "The file was created but could not be confirmed as stored durably; the save is not confirmed"]
    };
    const entry = MESSAGES[String(error?.code || "")];
    if (entry) return Object.assign(new Error(entry[1]), { code: entry[0], ...(String(error.code).startsWith("PUBLISHED_") ? { published: true } : {}) });
    return Object.assign(new Error("Save As failed"), { code: "SAVE_FAILED" });
  }

  async saveAgentDocumentAs(filePath, { replace = false } = {}) {
    const tab = this.currentTab;
    if (!tab || this._renderingTabId !== tab.id) {
      throw Object.assign(new Error("Text Editor Save As requires one loaded tab"), { code: "TARGET_NOT_READY" });
    }
    const sameTab = () => this.currentTab === tab && this.documentTabs.includes(tab) && this._renderingTabId === tab.id;
    const tabId = String(tab.id);
    const content = this.serializeEditorState(tab, { strict: true });
    let bytes;
    try { bytes = encodeDocument(content, tab.textFormat); } catch (error) { throw this._encodingRefusal(error); }
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const expectedSha256 = `sha256:${[...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("")}`;
    if (!sameTab()) throw Object.assign(new Error("Another document is in front now; nothing was written"), { code: "STALE_TARGET" });
    let written;
    try {
      written = await this.rpc("FileManagerRpc.writeFileVerified", {
        filePath, contentBase64: btoa(binary || ""), expectedSha256, createOnly: replace !== true
      });
    } catch (error) {
      throw this._saveAsFailure(error, "Save As");
    }
    if (written?.sha256 && written.sha256 !== expectedSha256) {
      throw Object.assign(new Error("Saved file digest does not match editor content"), { code: "SAVE_NOT_VERIFIED" });
    }
    if (!sameTab()) {
      throw Object.assign(new Error("Text Editor tab changed during Save As; the file was written but the tab was not rebound"), { code: "STALE_TARGET" });
    }
    const payload = this.documentPayload(tab, content);
    const readback = await this.rpc("FileManagerRpc.readFile", { filePath, encoding: payload.encoding });
    if (readback?.content !== payload.content) {
      throw Object.assign(new Error("Saved file read-back does not match editor content"), { code: "SAVE_NOT_VERIFIED" });
    }
    // re-check AFTER the read-back: a switch or replacement here must not bind the destination to another document
    if (!sameTab()) {
      throw Object.assign(new Error("Text Editor tab changed during Save As; the file was written but the tab was not rebound"), { code: "STALE_TARGET" });
    }
    // an edit made while the RPCs ran is newer than the saved bytes: keep it and keep the tab dirty
    const current = this.serializeEditorState(tab, { strict: true });
    tab.path = filePath;
    if (!tab.customTitle) tab.title = filePath.slice(filePath.lastIndexOf("/") + 1);
    tab.originalContent = content;
    tab.diskFormat = tab.textFormat;
    tab.content = current;
    tab.dirty = current !== content;
    this._renderTabStrip?.();
    this.scheduleSaveTabsState?.();
    return { tabId, filePath, contentLength: content.length, readbackMatches: true, editedDuringSave: current !== content };
  }

  verifyAgentSave(result) {
    const tab = this.currentTab;
    if (!result || String(tab?.id) !== result.tabId || tab.path !== result.filePath || this._renderingTabId !== tab.id) {
      throw Object.assign(new Error("Text Editor tab/path changed before Save verification"), { code: "STALE_TARGET" });
    }
    return { passed: result.readbackMatches === true && tab.dirty === false
      && tab.content === tab.originalContent && tab.content.length === result.contentLength,
    tabId: String(tab.id), filePath: tab.path, clean: tab.dirty === false, editedDuringSave: result.editedDuringSave === true };
  }

  /**
   * Literal find stays synchronous (existing contract, existing tests). `regex: true` returns a promise because the pattern is
   * first run in the time-bounded sandbox.
   */
  findAgentText(query, { regex = false } = {}) {
    if (regex) return this._findAgentRegex(query);
    if (typeof query !== "string" || !query.length || query.length > 128) {
      throw Object.assign(new Error("Text Editor search query must be 1–128 characters"), { code: "INVALID_QUERY" });
    }
    const { tab, text } = this._agentFindTarget();
    const boundedPattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    let count = 0;
    while (boundedPattern.exec(text) !== null) {
      if (++count > 10_000) throw Object.assign(new Error("Search would produce too many matches"), { code: "SEARCH_TOO_BROAD" });
    }
    return this._applyAgentFind(query, tab, false);
  }

  async _findAgentRegex(query) {
    if (typeof query !== "string" || !query.length || query.length > 128) {
      throw Object.assign(new Error("Text Editor search query must be 1–128 characters"), { code: "INVALID_QUERY" });
    }
    const { tab } = this._agentFindTarget();
    // the SAME bounded path a human's regex toggle uses: worker offsets, revision-checked, nothing run on this thread
    const before = this._snapshotSearch();
    this.matchCase = false;
    this.wholeWord = false;
    this.useRegex = true;
    this.btnMatchCase?.setAttribute("data-active", "false");
    this.btnWholeWord?.setAttribute("data-active", "false");
    this.btnUseRegex?.setAttribute("data-active", "true");
    this.findInput.value = query;
    this.toggleSearch(true, false);
    await this.awaitSearch(before);
    if (this.currentTab?.id !== tab.id) { this._restoreSearch(before); throw Object.assign(new Error("Active Text Editor tab changed during search"), { code: "STALE_TARGET" }); }
    return { tabId: String(tab.id), query, regex: true, count: this.searchMatches.length, first: this.searchMatches[0] ? { ...this.searchMatches[0] } : null };
  }

  _agentFindTarget() {
    const tab = this.currentTab;
    if (!tab || this._renderingTabId !== tab.id || !this.findInput || !this.searchPanel) {
      throw Object.assign(new Error("Active Text Editor document is not ready"), { code: "TARGET_NOT_READY" });
    }
    const text = tab.mode === "code" ? this.cmEditor?.state?.doc?.toString?.() : this.ttEditor?.getText?.();
    if (typeof text !== "string") throw Object.assign(new Error("Active editor text is unavailable"), { code: "TARGET_NOT_READY" });
    if (text.length > 1_000_000) throw Object.assign(new Error("Document is too large for bounded semantic search"), { code: "SEARCH_TOO_BROAD" });
    return { tab, text };
  }

  _applyAgentFind(query, tab, regex) {
    this.matchCase = false;
    this.wholeWord = false;
    this.useRegex = Boolean(regex);
    this.btnMatchCase?.setAttribute("data-active", "false");
    this.btnWholeWord?.setAttribute("data-active", "false");
    this.btnUseRegex?.setAttribute("data-active", String(Boolean(regex)));
    this.findInput.value = query;
    this.toggleSearch(true, false);
    if (this.currentTab?.id !== tab.id) throw Object.assign(new Error("Active Text Editor tab changed during search"), { code: "STALE_TARGET" });
    // the literal result keeps its original exact shape; `regex` appears only when the pattern mode was requested
    return { tabId: String(tab.id), query, ...(regex ? { regex: true } : {}), count: this.searchMatches.length,
      first: this.searchMatches[0] ? { ...this.searchMatches[0] } : null };
  }

  verifyAgentFind(query, result) {
    if (!result || String(this.currentTab?.id) !== result.tabId || this._renderingTabId !== this.currentTab?.id) {
      throw Object.assign(new Error("Text Editor document target changed before verification"), { code: "STALE_TARGET" });
    }
    // a regex result is verified against the stored, revision-checked offsets: the pattern is never run again here
    if (result.regex) {
      const stored = this.searchMatches[0] ? { ...this.searchMatches[0] } : null;
      return { passed: this._regexMatchesCurrent() && this.findInput?.value === query && this.useRegex === true && this.matchCase === false && this.wholeWord === false
        && this.searchMatches.length === result.count && JSON.stringify(stored) === JSON.stringify(result.first), tabId: String(this.currentTab.id), count: this.searchMatches.length, first: stored };
    }
    this.performSearch(true);
    const first = this.searchMatches[0] ? { ...this.searchMatches[0] } : null;
    return { passed: this.findInput?.value === query && this.searchPanel?.dataset?.open === "true"
      && this.matchCase === false && this.wholeWord === false && this.useRegex === false
      && this.searchMatches.length === result.count && JSON.stringify(first) === JSON.stringify(result.first),
    tabId: String(this.currentTab.id), count: this.searchMatches.length, first };
  }

  toolBtn(icon, title, action, binding) {
    const btn = this.button("ote-tool-btn", `<i class="bi bi-${icon}"></i>`, action);
    btn.title = this.t(title);
    if (binding) this.bindCommand(btn, binding);
    return btn;
  }

  /**
   * Run a contract command for a human action. Human actions are serialized in arrival order: the contract executes one
   * command at a time, so a click or key that arrives while another command is still settling waits its turn instead of being
   * dropped after a short retry window. Failures are logged and return null, never thrown.
   */
  runCommand(id, input = {}, options = {}) {
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.runCommandNow(id, input, options));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  /** A failure is told to the person, unless `quiet`: the caller says it, or nothing was there to do. */
  async runCommandNow(id, input, { quiet = false } = {}) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) return null;
      try { return await this.applicationContract.execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        this.log.warn("Text Editor command failed", { commandId: id, code: error.code, message: error.message });
        this.lastCommandError = error;
        // A refusal to show rich text has its own note; a target that is gone was overtaken by the person's next step.
        if (!quiet && !["STALE_TARGET", "RICH_WOULD_LOSE_CONTENT"].includes(error.code)) this.tellFailure(error);
        return null;
      }
    }
  }

  /**
   * Human Save As: the picker chooses the destination, an existing file needs an explicit confirmation before it may be
   * replaced, and the write then goes through the SAME domain executor the `text-editor.document.save-as` command uses.
   */
  async saveActiveFileAs() {
    const tab = this.currentTab;
    if (!tab || !this.model) return super.saveActiveFileAs();
    this.flushActiveEditorToTab();
    const selectedPath = await this.showFileSelectorDialog("save-file", this.config.supportedExtensions || [], { askReplace: false });
    if (!selectedPath) return null;
    if (this.currentTab !== tab) {
      await this._alert(this.t("The active document changed while choosing a destination; nothing was saved."));
      return null;
    }
    const exists = await this.rpc("FileManagerRpc.getFileMetadata", { filePath: selectedPath }).then(() => true, () => false);
    let replace = false;
    if (exists) {
      // What the yes gives up is the other file; that this document is still the one in front is checked before writing.
      const choice = await this.showDialog("choice", this.t("A file with this name already exists. Replace it?"), {
        title: this.t("Replace file"), isDestructive: true,
        actions: [{ id: "cancel", value: "cancel", label: this.t("Cancel") }, { id: "replace", value: "replace", label: this.t("Replace"), tone: "danger", primary: true }]
      });
      if (choice !== "replace") return null;
      replace = true;
    }
    return this._saveAsChosen(tab, selectedPath, replace);
  }

  async _saveAsChosen(tab, selectedPath, replace) {
    // A question was open until now, and another document may be in front.
    if (this.currentTab !== tab) {
      await this._alert(this.t("The active document changed while choosing a destination; nothing was saved."));
      return null;
    }
    try {
      return await this.model.saveDocumentAs({ filePath: selectedPath }, { replace, document: documentReference(this, tab) });
    } catch (error) {
      this.log.warn("Text Editor Save As failed", { code: error.code, message: error.message });
      if (error.code === "ENCODING_CANNOT_HOLD" && await this.offerUtf8(tab, error)) return this._saveAsChosen(tab, selectedPath, replace);
      if (error.code === "ENCODING_CANNOT_HOLD") return null;
      await this._alert(error.code === "NOT_A_TEXT_NAME"
        ? this.t("“{name}” is a name for another kind of file. Choose a name for a text file, such as notes.txt.", { name: path.basename(selectedPath) })
        : this.unsavedGuard.problemText(tab.title, error));
      return null;
    }
  }

  // Path-bound Save runs the same verified command an agent uses; an untitled tab still needs the human Save As picker.
  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab || !tab.path) return super.saveActiveFile();
    await this.liveDocs?.checkNow(tab.path);
    if (this._conflicts.has(tab.id)) { this._refreshChangeBar(); return false; }   // the bar asks first; Keep Mine then saves
    this._autoSaver.cancel(tab.id);
    this.lastCommandError = null;
    this.lastSaveProblem = null;
    this.lastSaveError = null;
    if (await this.runCommand("document.save", { filePath: tab.path }, { quiet: true }) === null) {
      if (this.lastSaveError?.code === "ENCODING_CANNOT_HOLD") return (await this.offerUtf8(tab, this.lastSaveError)) ? this.saveActiveFile() : false;
      await this._alert(this.lastSaveProblem || this.unsavedGuard.problemText(tab.title, this.lastCommandError));
      return false;
    }
    return true;
  }

  // Clean tabs close through the contract; a tab with unsaved changes keeps the human Save / Don't Save / Cancel dialog.
  async closeTab(id) {
    const tab = this.documentTabs.find(item => item.id === id);
    if (!tab || tab.dirty || !this.applicationContract) return super.closeTab(id);
    return this.runCommand("text-editor.tab.close", { tabId: String(id) });
  }

  closeTabDirect(id) { return super.closeTab(id); }

  selectRelativeTab(offset) {
    if (!this.tabs || this.tabs.length < 2) return;
    return this.runCommand("text-editor.tab.select", { relative: offset > 0 ? "next" : "previous" });
  }

  enableAddTab(callback) {
    super.enableAddTab(callback ? () => this.runCommand("text-editor.document.new") : callback);
  }

  async onTabRenameRequested(tabId, currentTitle) {
    const tab = this.documentTabs.find(item => item.id === tabId);
    if (!tab) return;
    const title = await this.promptDialog(this.t("Rename Tab:"), { title: this.t("Rename Tab"), defaultValue: currentTitle });
    if (title?.trim()) await this.runCommand("text-editor.tab.rename", { tabId: String(tabId), title: title.trim() });
  }

  async openSearch(focusReplace = false) {
    if (await this.runCommand("text-editor.search.set-open", { open: true }) === null) return;
    if (focusReplace) { this.replaceInput.focus(); this.replaceInput.select(); }
  }

  // The contract reads these, so every change that matters to a subscriber tells the domain.
  _renderTabStrip() {
    super._renderTabStrip();
    if (this.statusEncoding) this.statusEncoding.textContent = this._formatLabel();
    this.liveDocs?.sync((this.documentTabs || []).map(tab => tab.path));
    for (const id of [...this._conflicts.keys()]) if (!this.documentTabs?.some(tab => tab.id === id && tab.path)) { this._conflicts.delete(id); this._conflictFormats.delete(id); }
    this.model?.notify();
  }

  _searchOptBtn(label, title) {
    const btn = this.el("button", "ote-search-opt-btn", label);
    btn.title = this.t(title);
    return btn;
  }

  sep() { return this.el("div", "ote-toolbar-separator"); }

  _registerHotkeys() {
    this.registerHotkey("ote-find",     { key: "f", ctrlKey: true }, this.t("Find"),             () => this.openSearch(false));
    this.registerHotkey("ote-replace",  { key: "h", ctrlKey: true }, this.t("Replace"),          () => this.openSearch(true));
    this.registerHotkey("ote-print",    { key: "p", ctrlKey: true }, this.t("Print"),            () => this.printDocument());
    this.registerHotkey("ote-terminal", { key: "`", ctrlKey: true }, this.t("Toggle Terminal"),  () => this.runCommand("text-editor.terminal.set-open", { open: this.bottomDrawer.dataset.open !== "true" }));
  }

  /** Opens the print window for the document on screen. */
  openPrint() {
    if (!this.model.bufferText()?.trim()) throw Object.assign(new Error("The document is empty"), { code: "DOCUMENT_EMPTY" });
    if (this.currentTab.mode === "wysiwyg") this._printPreview({ innerHTML: this.ttEditor.getHTML() }, "pre { white-space: pre-wrap; overflow-wrap: anywhere; }");
    else {
      const page = this.el("div"), text = this.el("pre");
      text.setAttribute("dir", "auto");
      text.textContent = this.model.bufferText();
      page.append(text);
      this._printPreview(page, "pre { margin: 0; font: 10pt monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }");
    }
    return { printWindowOpened: true };
  }

  async printDocument() {
    try { await this.applicationContract.execute("text-editor.document.print", {}); }
    catch (error) {
      this.log.warn("Text Editor could not print", { code: error?.code, message: error?.message });
      this.appClient?.notifier?.toast?.(this.t(error?.code === "DOCUMENT_EMPTY" ? "There is nothing to print in this document." : "The file could not be printed."), { type: "warning" });
    }
  }

  serializeEditorState(tab, { strict = false } = {}) {
    if (!tab) return "";
    try {
      if (tab.mode === "wysiwyg" && this.ttEditor) {
        const html = this.ttEditor.getHTML();
        const ext = this._ext(tab.path || "");
        if (ext !== ".md" && ext !== ".mdx") return html;
        // strict (a save): the document is bounded BEFORE any conversion, so an oversize rich document fails typed without work
        const preflight = strict ? this.markdownCodec.preflightHtml(html) : null;
        const markdown = this.markdownCodec.toMarkdown(html);
        if (strict) {
          // a save must never report clean while the file lost enabled formatting: a modelled mark or block kind that does not
          // survive the Markdown round trip stops the write, typed, before anything is written
          const check = this.markdownCodec.inspectFormattingRoundTrip(html, markdown, { before: preflight });
          if (!check.preserved) {
            throw Object.assign(new Error(`This formatting cannot be saved in Markdown without loss (${check.differences.map(item => `${item.kind}@${item.index}`).join(", ")})`), { code: "SAVE_WOULD_LOSE_FORMATTING" });
          }
        }
        // the front matter is not in the editor (the codec shows the body only): written back exactly as the tab holds it
        return this._richLines(tab, frontMatterOf(tab.content) + markdown);
      } else if (tab.mode === "code" && this.cmEditor) {
        return this.cmEditor.state.doc.toString();
      }
    } catch (e) {
      if (e?.code === "SAVE_WOULD_LOSE_FORMATTING" || e?.code === "SAVE_FORMATTING_UNVERIFIABLE") throw e;   // typed and specific: the caller must see exactly this
      if (strict) throw Object.assign(new Error("Editor content could not be serialized"), { code: "EDITOR_SERIALIZATION_FAILED", cause: e });
      this.log.error("serializeEditorState failed:", e);
    }
    if (strict) throw Object.assign(new Error("Active editor is not ready to serialize"), { code: "TARGET_NOT_READY" });
    return tab.content || "";
  }

  /** Rich text knows no line endings: what it writes for a file that mixes them gets the one most lines have. */
  _richLines(tab, text) { return tab.content?.includes("\r") ? withCommonLines(text, tab.content) : text; }

  _destroyEditors() {
    if (this.cmEditor) {
      try { this.cmEditor.destroy(); } catch (e) {}
      this.cmEditor = null;
    }
    if (this.ttEditor) {
      try { this.ttEditor.destroy(); } catch (e) {}
      this.ttEditor = null;
    }
  }

  _mountEditor(tab) {
    this._destroyEditors();
    this._renderingTabId = tab.id;

    const ext = this._ext(tab.path || "");
    const supportsRich = RICH_EXTS.has(ext);

    if (tab.mode === "wysiwyg" && !supportsRich) {
      tab.mode = "code";
    }

    // Markdown the rich editor cannot represent is never mounted there (its parser would drop it and a later save
    // would write the loss): the tab opens as source code with a visible notice, content and file untouched.
    if (tab.mode === "wysiwyg") {
      const check = this.richModeCheck(tab);
      if (!check.compatible) {
        tab.mode = "code";
        // A fallback, not the person's choice: the tab is saved as rich and checked again when it is next opened, so a file
        // whose table is gone opens rich (a1 on a test VM 2026-12-11: a restored tab stayed in source after the content changed).
        tab.modeFallbackFrom = "wysiwyg";
        this._showRichNotice(check);
      } else {
        delete tab.modeFallbackFrom;
        this._hideRichNotice();
      }
    } else {
      this._hideRichNotice();
    }

    this.cmWrapper.setAttribute("data-active", String(tab.mode === "code"));
    this.ttWrapper.setAttribute("data-active", String(tab.mode === "wysiwyg"));

    const inWysiwyg = tab.mode === "wysiwyg";
    if (this.toolbar) {
      this.toolbar.dataset.richMode = String(inWysiwyg);
      this.toolbar.dataset.noRichFile = String(!supportsRich);
    }

    this.btnModeWysiwyg.setAttribute("data-active", String(tab.mode === "wysiwyg"));
    this.btnModeCode.setAttribute("data-active",    String(tab.mode === "code"));

    const langLabel = tab.path ? this._ext(tab.path).replace(".", "").toUpperCase() : this.t("Text");
    this.statusMode.textContent = `${langLabel}${inWysiwyg ? ` · ${this.t("Rich Text")}` : ""}`;

    if (tab.mode === "code") {
      this._mountCodeMirror(tab, ext);
    } else {
      this._mountTipTap(tab, ext);
    }

    this.updateCursorPos(1, 1);
    this._refreshChangeBar();

    if (this.searchPanel.dataset.open === "true") {
      this.performSearch(true);
    }
    this.model?.notify();
  }

  _mountCodeMirror(tab, ext) {
    this.cmContainer.replaceChildren();

    const {
      EditorState, EditorView, keymap,
      lineNumbers, highlightActiveLine, highlightActiveLineGutter,
      drawSelection, dropCursor, rectangularSelection, crosshairCursor,
      defaultKeymap, history, historyKeymap, indentWithTab,
      oneDark, languages
    } = window.CodeMirror;

    const activeLine = highlightActiveLine();
    const isDark = document.documentElement.getAttribute("data-bs-theme") !== "light";
    this._mountedCodeTheme = isDark ? "dark" : "light";
    const exts = [
      lineNumbers(),
      highlightActiveLineGutter(),
      activeLine,
      drawSelection(),
      dropCursor(),
      rectangularSelection(),
      crosshairCursor(),
      history(),
      // Wrapping is a function source of the exported contentAttributes facet (the same attribute EditorView.lineWrapping
      // sets), re-evaluated on every view update, so it changes without remounting the editor and keeps its history
      EditorView.contentAttributes.of(() => (this._wordWrap ? { class: "cm-lineWrapping" } : null)),
      keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      EditorView.updateListener.of((upd) => {
        if (upd.docChanged) this._onCodeChanged(upd.state.doc.toString());
        if (upd.selectionSet || upd.docChanged) {
          const pos  = upd.state.selection.main.head;
          const line = upd.state.doc.lineAt(pos);
          this.updateCursorPos(line.number, pos - line.from + 1);
        }
      })
    ];

    if (isProse(ext)) {
      this.cmContainer.removeAttribute("dir");
      exts.push(lineDirections(EditorView, activeLine));
    } else this.cmContainer.dir = "ltr";

    if (isDark) {
      exts.push(oneDark);
    }

    if      (ext === ".js" || ext === ".mjs" || ext === ".ts") exts.push(languages.javascript());
    else if (ext === ".html" || ext === ".htm")                exts.push(languages.html());
    else if (ext === ".css")                                   exts.push(languages.css());
    else if (ext === ".md"  || ext === ".mdx")                 exts.push(languages.markdown());
    else if (ext === ".rs")                                    exts.push(languages.rust());
    else if (ext === ".json")                                  exts.push(languages.json());
    else if (ext === ".py")                                    exts.push(languages.python());
    else if (ext === ".sh")                                    exts.push(languages.shell());
    else if (ext === ".yaml" || ext === ".yml")                exts.push(languages.yaml());
    else if (ext === ".xml")                                   exts.push(languages.xml());
    else if (ext === ".toml")                                  exts.push(languages.toml());
    else if (ext === ".ini" || ext === ".conf" || ext === ".desktop") exts.push(languages.ini());

    // Only "\n" parts lines, so the other endings of a file that mixes them stay in the text as they are. Always set: an
    // editor can't change it later, and any open file may come to mix endings. Pasted text gets the usual ending.
    exts.push(EditorState.lineSeparator.of("\n"));
    if (EditorView.clipboardInputFilter) exts.push(EditorView.clipboardInputFilter.of(text => text.replace(/\r\n?/gu, "\n")));

    this.cmEditor = new EditorView({
      state: EditorState.create({ doc: tab.content, extensions: exts }),
      parent: this.cmContainer
    });

    const editor = this.cmEditor;
    focusWhenShown(this.cmContainer, () => { if (this._renderingTabId === tab.id && this.cmEditor === editor) editor.focus(); });
  }

  _mountTipTap(tab, ext) {
    this.ttContainer.replaceChildren();
    this._destroySlashPalette();

    let htmlContent = tab.content;
    if (ext === ".md" || ext === ".mdx") {
      try {
        htmlContent = this.markdownCodec.toHtml(tab.content);
      } catch (e) {
        this.log.warn("markdown parse failed:", e);
      }
    }

    this.ttEditor = new window.TipTap.Editor({
      element: this.ttContainer,
      extensions: [window.TipTap.StarterKit],
      content: htmlContent,
      onUpdate: ({ editor }) => this._onRichChanged(editor.getHTML()),
    });

    // not-a-text-field: the editor's own handler (Up, Down and Enter choose in its open "/" list)
    this.ttEditor.view.dom.addEventListener("keydown", (e) => this._onTipTapKeydown(e));
    // The vendored TipTap bundle has no TextAlign extension: show that instead of offering buttons that silently do nothing.
    const canAlign = typeof this.ttEditor.commands?.setTextAlign === "function";
    for (const button of [this.btnAlignLeft, this.btnAlignCenter, this.btnAlignRight]) {
      if (!button) continue;
      button.disabled = !canAlign;
      button.dataset.label ||= button.title;
      button.title = canAlign ? button.dataset.label : this.t("{label} (not available)", { label: button.dataset.label });
    }

    const editor = this.ttEditor;
    focusWhenShown(this.ttContainer, () => { if (this._renderingTabId === tab.id && this.ttEditor === editor) editor.commands.focus("end"); });
  }

  /** Input of a human format action: the tab it was meant for is captured when the action is enqueued. */
  _formatInput(format) {
    const tab = this.currentTab;
    return tab ? { format, tabId: String(tab.id), ...this._ownFile() } : { format };
  }

  /** Slash palette items: each names the format that text-editor.format.toggle applies, so choosing one is the same
   *  contract command, with the same semantics, as the toolbar button. */
  _slashCommands() {
    return [
      { icon: "bi-type-h1",    label: this.t("Heading 1"),    hint: "H1",  format: "h1" },
      { icon: "bi-type-h2",    label: this.t("Heading 2"),    hint: "H2",  format: "h2" },
      { icon: "bi-type-h3",    label: this.t("Heading 3"),    hint: "H3",  format: "h3" },
      { icon: "bi-list-ul",    label: this.t("Bullet List"),  hint: "",    format: "bulletList" },
      { icon: "bi-list-ol",    label: this.t("Ordered List"), hint: "",    format: "orderedList" },
      { icon: "bi-code-square", label: this.t("Code Block"),  hint: "```", format: "codeBlock" },
      { icon: "bi-quote",      label: this.t("Blockquote"),   hint: ">",   format: "blockquote" },
      { icon: "bi-hr",         label: this.t("Divider"),      hint: "---", format: "hr" }
    ];
  }

  _onTipTapKeydown(e) {
    if (this._slashEl) {
      if (e.key === "ArrowDown")  { e.preventDefault(); this._slashMove(1); return; }
      if (e.key === "ArrowUp")    { e.preventDefault(); this._slashMove(-1); return; }
      if (e.key === "Enter")      { e.preventDefault(); this._slashApply(); return; }
      if (e.key === "Escape" || e.key === " ") { this._destroySlashPalette(); return; }
    }
    if (e.key === "/") {
      requestAnimationFrame(() => {
        if (!this.ttEditor) return;
        const { state } = this.ttEditor;
        const { $from } = state.selection;
        if ($from.parent.textContent === "/") {
          this._showSlashPalette();
        }
      });
    }
  }

  _showSlashPalette() {
    this._destroySlashPalette();
    this._slashIdx = 0;

    const coords = this.ttEditor.view.coordsAtPos(this.ttEditor.state.selection.from);
    const palette = document.createElement("div");
    palette.className = "ote-slash-palette";
    this._slashEl = palette;

    const cmds = this._slashCommands();
    cmds.forEach((cmd, i) => {
      const item = document.createElement("button");
      item.className = "ote-slash-item";
      item.dataset.active = String(i === 0);
      item.innerHTML = `<i class="bi ${cmd.icon} ote-slash-icon"></i><span class="ote-slash-label"></span><span class="ote-slash-hint">${cmd.hint}</span>`;
      item.querySelector(".ote-slash-label").textContent = cmd.label;
      item.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        this._slashIdx = i;
        this._slashApply();
      });
      palette.appendChild(item);
    });

    const left = Math.min(coords.left, window.innerWidth - 220);
    const top  = coords.bottom + 4;
    palette.style.left = `${left}px`;
    palette.style.top  = `${top}px`;
    document.body.appendChild(palette);
  }

  _slashMove(dir) {
    if (!this._slashEl) return;
    const items = this._slashEl.querySelectorAll(".ote-slash-item");
    items[this._slashIdx]?.setAttribute("data-active", "false");
    this._slashIdx = ((this._slashIdx + dir) + items.length) % items.length;
    items[this._slashIdx]?.setAttribute("data-active", "true");
    items[this._slashIdx]?.scrollIntoView({ block: "nearest" });
  }

  async _slashApply() {
    if (!this._slashEl || !this.ttEditor) return;
    const cmds = this._slashCommands();
    const cmd = cmds[this._slashIdx];
    this._destroySlashPalette();
    if (!cmd) return;
    const { state } = this.ttEditor;
    const { from } = state.selection;
    const blockStart = state.selection.$from.start();
    const typed = state.doc.textBetween(blockStart, from);
    // the exact editor, tab and document this slash was typed in: the restore below is only ever valid for that triple
    const editor = this.ttEditor;
    const originTabId = this.currentTab?.id ?? null;
    const originFile = this._ownFile();
    editor.chain().focus().deleteRange({ from: blockStart, to: from }).run();
    const afterDeletion = editor.state.doc;
    const outcome = await this.runCommand("text-editor.format.toggle", { format: cmd.format, ...(originTabId !== null ? { tabId: String(originTabId) } : {}), ...originFile });
    // a refused or unverified command must not silently eat what the person typed, and must never write into another tab, a
    // replaced editor or over an edit made meanwhile
    const sameContext = !this.destroyed && this.ttEditor === editor && editor.isDestroyed !== true
      && (this.currentTab?.id ?? null) === originTabId && editor.state.doc.eq(afterDeletion);
    if (outcome === null && typed && sameContext) editor.chain().focus().insertContentAt(blockStart, typed).run();
  }

  _destroySlashPalette() {
    if (this._slashEl) {
      this._slashEl.remove();
      this._slashEl = null;
    }
  }

  _onCodeChanged(text) {
    const tab = this.currentTab;
    if (!tab) return;
    tab.content = text;
    this.markActiveTabDirty(text !== tab.originalContent);
    this._scheduleAutoSave(tab);
  }

  _onRichChanged(html) {
    const tab = this.currentTab;
    if (!tab) return;
    const ext = this._ext(tab.path || "");
    let content = html;
    if (ext === ".md" || ext === ".mdx") {
      try { content = this._richLines(tab, frontMatterOf(tab.content) + this.markdownCodec.toMarkdown(html)); } catch (e) {}
    }
    tab.content = content;
    this.markActiveTabDirty(content !== tab.originalContent);
    this._scheduleAutoSave(tab);
  }

  /**
   * Whether the tab's Markdown can be shown in the rich editor without losing content. Reads the live source buffer
   * when the tab is mounted in code mode, otherwise the stored content; other file types are not checked here.
   */
  richModeCheck(tab) {
    const ext = this._ext(tab?.path || "");
    // HTML is source-code only. The rich editor keeps a body fragment of a few tags and drops everything else (doctype,
    // head, style, script, attributes, images, tables) and the save writes only that, so no part of an .html file is safe to
    // round-trip until a complete allowlist exists; even a simple fragment stays in source mode.
    if (ext === ".html" || ext === ".htm") return { compatible: false, blockers: [], reason: "html-source-only" };
    if (ext !== ".md" && ext !== ".mdx") return { compatible: true, blockers: [], reason: null };
    const live = this.currentTab === tab && tab.mode === "code" && this.cmEditor ? this.cmEditor.state.doc.toString() : tab.content;
    return this.markdownCodec.richCompatibility(typeof live === "string" ? live : "");
  }

  /**
   * The one refusal path for a switch to rich mode (human button and semantic command alike): shows the inline notice and throws
   * the typed error, so the person sees why even when the error itself is only logged.
   */
  assertRichAllowed(tab) {
    const check = this.richModeCheck(tab);
    if (check.compatible) return;
    this._showRichNotice(check);
    throw Object.assign(new Error(this.richRefusalMessage(check)), { code: "RICH_WOULD_LOSE_CONTENT" });
  }

  /** Fixed wording from a tag-kind list or a reason, in the person's language: never document text. */
  richRefusalMessage(check) {
    const kindOf = tag => {
      if (/^(table|thead|tbody|tfoot|tr|th|td|caption|colgroup)$/u.test(tag)) return this.t("table");
      if (tag === "img" || tag === "picture") return this.t("image");
      if (tag === "svg") return this.t("graphic");
      if (tag === "video") return this.t("video");
      if (tag === "audio") return this.t("audio");
      if (tag === "iframe") return this.t("embedded frame");
      if (tag === "object" || tag === "embed") return this.t("embedded object");
      return tag === "input" ? this.t("task-list checkbox") : tag;
    };
    const kinds = [...new Set((check.blockers || []).map(kindOf))].join(", ");
    if (check.reason === "html-source-only") return this.t("Rich text is not available for HTML files because it would drop their structure and attributes; they stay in source-code mode");
    if (kinds) return this.t("Rich text cannot show this Markdown without losing content ({kinds}); it stays in source-code mode", { kinds });
    return this.t("Rich text cannot be used for this Markdown because it could not be checked; it stays in source-code mode");
  }

  _showRichNotice(check) { this._showNotice(this.richRefusalMessage(check)); }

  _showNotice(text) {
    if (!this.richNotice) {
      this.richNotice = this.el("div", "ote-rich-notice");
      this.richNotice.setAttribute("role", "status");
      // A bar above the editor area (a column like the change bar), not a flex item of the editor row: inside the row it
      // became a full-height column beside the source and squeezed it (launch-brief.md, 2026-12-10).
      const area = this.cmWrapper.parentElement;
      area?.parentElement?.insertBefore(this.richNotice, area);
    }
    this.richNotice.textContent = text;
    this.richNotice.hidden = false;
  }

  _hideRichNotice() {
    if (this.richNotice) this.richNotice.hidden = true;
  }

  setEditorMode(mode) {
    const tab = this.currentTab;
    if (!tab || tab.mode === mode) return;

    const ext = this._ext(tab.path || "");
    if (mode === "wysiwyg" && !RICH_EXTS.has(ext)) return;
    if (mode === "wysiwyg") this.assertRichAllowed(tab);

    // Leaving rich mode, a clean tab keeps the file's own text: the rich editor serializes Markdown in the codec's form
    // (setext headings...), so flushing it would show that form as source and the first keystroke would auto-save every
    // heading rewritten (and the live-document merge would count each one as the person's edit).
    if (tab.mode === "wysiwyg" && !tab.dirty && typeof tab.originalContent === "string") tab.content = tab.originalContent;
    else this.flushActiveEditorToTab();
    tab.mode = mode;
    delete tab.modeFallbackFrom;
    this._mountEditor(tab);
    this.scheduleSaveTabsState();
  }

  triggerUndo() {
    if (this.currentTab?.mode === "wysiwyg" && this.ttEditor) {
      this.ttEditor.commands.undo();
    } else if (this.cmEditor) {
      return this.runCodeHistory("undo");
    }
  }

  refreshEditorTheme() {
    if (!this.cmEditor || !this._renderingTabId) return;
    const theme = document.documentElement.getAttribute("data-bs-theme") === "light" ? "light" : "dark";
    // Appearance refreshes (including unrelated popup updates) are not theme
    // changes. Remounting here would erase the document's real undo history.
    if (theme === this._mountedCodeTheme) return;
    const tab = this.documentTabs.find(item => item.id === this._renderingTabId);
    if (tab?.mode === "code") this._mountEditor(tab);
  }

  triggerRedo() {
    if (this.currentTab?.mode === "wysiwyg" && this.ttEditor) {
      this.ttEditor.commands.redo();
    } else if (this.cmEditor) {
      return this.runCodeHistory("redo");
    }
  }

  runCodeHistory(direction) {
    const key = direction === "undo" ? "Mod-z" : "Mod-y";
    const run = window.CodeMirror?.historyKeymap?.find(binding => binding.key === key)?.run;
    if (typeof run !== "function") throw Object.assign(new Error("Editor history operation is unavailable"), { code: "HISTORY_UNAVAILABLE" });
    return run(this.cmEditor);
  }

  duplicateTab(tabId) {
    return this.runCommand("text-editor.tab.duplicate", { tabId: String(tabId) });
  }

  toggleFormat(type) {
    if (!this.ttEditor) return;
    const c = this.ttEditor.chain().focus();
    switch (type) {
      case "bold":        c.toggleBold().run(); break;
      case "italic":      c.toggleItalic().run(); break;
      case "underline":   c.toggleUnderline?.().run() ?? c.toggleMark("underline").run(); break;
      case "strike":      c.toggleStrike().run(); break;
      case "code":        c.toggleCode().run(); break;
      case "codeBlock":   c.toggleCodeBlock().run(); break;
      case "h1":          c.toggleHeading({ level: 1 }).run(); break;
      case "h2":          c.toggleHeading({ level: 2 }).run(); break;
      case "h3":          c.toggleHeading({ level: 3 }).run(); break;
      case "bulletList":  c.toggleBulletList().run(); break;
      case "orderedList": c.toggleOrderedList().run(); break;
      case "blockquote":  c.toggleBlockquote().run(); break;
      case "hr":          c.setHorizontalRule().run(); break;
      case "alignLeft":   c.setTextAlign?.('left').run();   break;
      case "alignCenter": c.setTextAlign?.('center').run(); break;
      case "alignRight":  c.setTextAlign?.('right').run();  break;
    }
  }

  /**
   * The one place word wrap changes: the toolbar button, the semantic command and toggleWordWrap() all end
   * here. It refuses before changing anything when no source editor is mounted. Idempotent: the value it already has changes
   * nothing. A change flips the flag the mounted editor's attribute source reads and dispatches an empty transaction, so the SAME
   * view (its history, selection, scroll and focus) re-evaluates the class and measures; it then waits for that measure.
   */
  async setWordWrap(enabled) {
    const next = enabled === true;
    const tab = this.currentTab;
    const view = this.cmEditor;
    if (!tab || tab.mode !== "code" || !view) {
      throw Object.assign(new Error("Word wrap applies to the source-code editor; switch to source-code mode first"), { code: "CONTROL_NOT_ACTIONABLE" });
    }
    if (this._wordWrap === next) return { changed: false, wordWrap: next, engine: "code", measured: true };
    this._wordWrap = next;
    this.btnWrapToggle?.setAttribute("data-active", String(this._wordWrap));
    view.dispatch({});
    // the class is applied by the dispatch; the layout is only measured at the next animation frame
    let measured = true;
    if (typeof view.requestMeasure === "function") {
      measured = await Promise.race([
        new Promise(resolve => view.requestMeasure({ read() { return null; }, write() { resolve(true); } })),
        new Promise(resolve => setTimeout(() => resolve(false), 1500))
      ]);
    }
    return { changed: true, wordWrap: next, engine: "code", measured };
  }

  toggleWordWrap() {
    return this.setWordWrap(!this._wordWrap);
  }

  toggleSearch(forceOpen, focusReplace = false) {
    const isOpen = this.searchPanel.dataset.open === "true";
    const open = forceOpen !== undefined ? forceOpen : !isOpen;
    this.searchPanel.dataset.open = String(open);
    this.btnSearch.setAttribute("data-active", String(open));

    if (open) {
      if (focusReplace) {
        this.replaceInput.focus(); this.replaceInput.select();
      } else {
        this.findInput.focus(); this.findInput.select();
      }
      this.performSearch(true);
    } else {
      this._cancelRegexSearch();
      this._markMatch(null);
      this.searchMatches = [];
      this.searchIndex = 0;
      this.searchRevision = null;
      this.searchPhase = "idle";
      this.searchCount.textContent = "";
    }
    this.model?.notify();
  }

  _buildSearchRegex() {
    let q = this.findInput.value;
    // regular expressions are never built or run here: they go to the bounded worker (see _startRegexSearch)
    if (!q || this.useRegex) return null;
    q = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (this.wholeWord)  q = `\\b${q}\\b`;
    const flags = this.matchCase ? "g" : "gi";
    try { return new RegExp(q, flags); } catch { return null; }
  }

  performSearch(reset = false) {
    try { this._performSearch(reset); } finally { this.model?.notify(); }
  }

  _performSearch(reset = false) {
    if (this.useRegex && String(this.findInput.value ?? "").length) { this._startRegexSearch(reset); return; }
    // literal (escaped, linear by construction) is the only synchronous search; anything in flight may no longer apply
    this._cancelRegexSearch();
    this.searchSettled = Promise.resolve();
    const re = this._buildSearchRegex();
    if (!re) {
      this.searchMatches = [];
      this.searchRevision = null;
      this.searchPhase = "idle";
      this.searchErrorCode = null;
      this.searchCount.textContent = "";
      this._markMatch(null);
      return;
    }
    if (reset) this.searchIndex = 0;

    const tab = this.currentTab;
    if (!tab) return;

    if (tab.mode === "code" && this.cmEditor) {
      const text = this.cmEditor.state.doc.toString();
      const matches = [];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        matches.push({ from: m.index, to: m.index + m[0].length });
        if (m[0].length === 0) re.lastIndex++;
      }
      this.searchMatches = matches;
    } else if (tab.mode === "wysiwyg" && this.ttEditor) {
      this.searchMatches = this._proseMirrorSearch(re);
    } else {
      this.searchMatches = [];
    }

    this.searchRevision = { tabId: tab.id, doc: this._currentDocRef() };
    this.searchPhase = "ready";
    this.searchErrorCode = null;
    if (this.searchMatches.length === 0) {
      this.searchCount.textContent = this.t("No results");
      this._markMatch(null);
      return;
    }
    if (this.searchIndex >= this.searchMatches.length) this.searchIndex = 0;
    this._jumpToMatch(this.searchIndex);
  }

  // ---- bounded regular-expression search: worker computes offsets, the page thread only applies them ---------------------

  get regexClient() {
    return this._regexClient || (this._regexClient = new RegexSearchClient());
  }

  /** The single Markdown codec: serialising, live dirty tracking and mounting a Markdown tab all use this one instance. */
  get markdownCodec() {
    return this._markdownCodec || (this._markdownCodec = createMarkdownCodec({ Turndown: window.Turndown, marked: window.marked || (window.TipTap && window.TipTap.marked) }));
  }

  /** Identity of the immutable editor document: it changes on every edit, so it is an exact revision for both engines. */
  _currentDocRef() {
    const tab = this.currentTab;
    if (!tab) return null;
    return (tab.mode === "code" ? this.cmEditor?.state?.doc : this.ttEditor?.state?.doc) ?? null;
  }

  /** True only while the stored matches were computed for exactly this tab and this document revision. */
  _regexMatchesCurrent() {
    const revision = this.searchRevision;
    const tab = this.currentTab;
    return Boolean(revision && tab && this.searchPhase === "ready" && revision.tabId === tab.id && revision.doc !== null && revision.doc === this._currentDocRef());
  }

  _cancelRegexSearch() {
    this.searchEpoch = (this.searchEpoch || 0) + 1;
    clearTimeout(this._searchTimer);
    this._searchTimer = null;
    this._regexClient?.cancel("SEARCH_SUPERSEDED");
  }

  /** Typing: literal search stays immediate; a pattern is debounced and every keystroke supersedes the last request. */
  _scheduleSearch() {
    if (!this.useRegex) { this.performSearch(true); return; }
    this._cancelRegexSearch();
    this.searchMatches = [];
    this.searchRevision = null;
    this.searchPhase = "searching";
    this.searchCount.textContent = this.t("Searching…");
    this._searchTimer = setTimeout(() => { this._searchTimer = null; this.performSearch(true); }, 150);
    this.model?.notify();
  }

  _regexFailureLabel(code) {
    const labels = { INVALID_PATTERN: "Invalid pattern", REGEX_TIMEOUT: "Pattern too slow", SEARCH_TOO_BROAD: "Too many matches or document too large",
      PATTERN_TOO_LONG: "Pattern too long", INVALID_QUERY: "Invalid pattern", REGEX_SANDBOX_UNAVAILABLE: "Regular expressions unavailable", REGEX_SANDBOX_FAILED: "Regular-expression search failed" };
    return this.t(labels[code] || "Search failed");
  }

  _startRegexSearch(reset = false) {
    clearTimeout(this._searchTimer);
    this._searchTimer = null;
    const epoch = (this.searchEpoch = (this.searchEpoch || 0) + 1);
    const tab = this.currentTab;
    const pattern = String(this.findInput.value ?? "");
    if (reset) this.searchIndex = 0;
    this.searchMatches = [];
    this.searchRevision = null;
    this.searchErrorCode = null;
    const docRef = this._currentDocRef();
    let payload = null;
    if (tab && tab.mode === "code" && this.cmEditor) payload = { text: this.cmEditor.state.doc.toString() };
    else if (tab && tab.mode === "wysiwyg" && this.ttEditor) {
      const nodes = [];
      this.ttEditor.state.doc.descendants((node, pos) => { if (node.isText) nodes.push([pos, node.text]); });
      payload = { nodes };
    }
    if (!payload || !pattern) {
      this.searchPhase = "idle";
      this.searchCount.textContent = "";
      this.searchSettled = Promise.resolve();
      return this.searchSettled;
    }
    this.searchPhase = "searching";
    this.searchCount.textContent = this.t("Searching…");
    const settled = this.regexClient.request({ ...payload, pattern, matchCase: this.matchCase, wholeWord: this.wholeWord }).then(result => {
      if (epoch !== this.searchEpoch) return;   // a newer search owns the state
      if (this.currentTab?.id !== tab.id || this._currentDocRef() !== docRef) {
        // the document changed under this result: it is dropped, never applied, and the search is requested again
        this.searchPhase = "stale";
        if (this.searchPanel?.dataset?.open === "true" && this.useRegex) this._startRegexSearch(false);
        return;
      }
      this.searchMatches = result.offsets;
      this.searchRevision = { tabId: tab.id, doc: docRef };
      this.searchPhase = "ready";
      if (this.searchIndex >= this.searchMatches.length) this.searchIndex = 0;
      if (!this.searchMatches.length) this.searchCount.textContent = this.t("No results");
      else this._jumpToMatch(this.searchIndex);
    }, error => {
      if (epoch !== this.searchEpoch || error?.code === "SEARCH_SUPERSEDED") return;
      this.searchMatches = [];
      this.searchRevision = null;
      this.searchPhase = "error";
      this.searchErrorCode = error?.code || "REGEX_SANDBOX_FAILED";
      this.searchCount.textContent = this._regexFailureLabel(this.searchErrorCode);
    }).finally(() => { if (epoch === this.searchEpoch) this.model?.notify(); });
    this.searchSettled = settled;
    this.model?.notify();
    return settled;
  }

  /** What the search looked like before an agent command touched it, so a refused pattern can put everything back. */
  _snapshotSearch() {
    return {
      value: this.findInput?.value ?? "", matchCase: this.matchCase, wholeWord: this.wholeWord, useRegex: this.useRegex,
      open: this.searchPanel?.dataset?.open === "true", matches: this.searchMatches.map(match => ({ ...match })), index: this.searchIndex,
      phase: this.searchPhase ?? "idle", errorCode: this.searchErrorCode ?? null, revision: this.searchRevision ?? null, label: this.searchCount?.textContent ?? ""
    };
  }

  _restoreSearch(snapshot) {
    this._cancelRegexSearch();
    this.findInput.value = snapshot.value;
    this.matchCase = snapshot.matchCase; this.wholeWord = snapshot.wholeWord; this.useRegex = snapshot.useRegex;
    this.btnMatchCase?.setAttribute("data-active", String(snapshot.matchCase));
    this.btnWholeWord?.setAttribute("data-active", String(snapshot.wholeWord));
    this.btnUseRegex?.setAttribute("data-active", String(snapshot.useRegex));
    this.searchPanel.dataset.open = String(snapshot.open);
    this.btnSearch?.setAttribute("data-active", String(snapshot.open));
    this.searchMatches = snapshot.matches;
    this.searchIndex = snapshot.index;
    this.searchPhase = snapshot.phase;
    this.searchErrorCode = snapshot.errorCode;
    this.searchRevision = snapshot.revision;
    this.searchSettled = Promise.resolve();
    this.searchCount.textContent = snapshot.label;
    this.model?.notify();
  }

  /** Wait for the search just requested; throws the typed failure and restores `snapshot` if it did not produce a current result. */
  async awaitSearch(snapshot) {
    const epoch = this.searchEpoch;
    await this.searchSettled;
    if (this.searchEpoch !== epoch || this.searchPhase === "stale" || this.searchPhase === "searching") {
      if (snapshot) this._restoreSearch(snapshot);
      throw Object.assign(new Error("The document changed while the pattern was being searched"), { code: "STALE_TARGET" });
    }
    if (this.searchPhase === "error") {
      const code = this.searchErrorCode || "REGEX_SANDBOX_FAILED";
      if (snapshot) this._restoreSearch(snapshot);
      throw Object.assign(new Error(`Regular-expression search failed: ${code}`), { code });
    }
  }

  _proseMirrorSearch(re) {
    const matches = [];
    if (!this.ttEditor) return matches;
    this.ttEditor.state.doc.descendants((node, pos) => {
      if (!node.isText) return;
      const gr = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
      gr.lastIndex = 0;
      let m;
      while ((m = gr.exec(node.text)) !== null) {
        matches.push({ from: pos + m.index, to: pos + m.index + m[0].length });
        if (m[0].length === 0) gr.lastIndex++;
      }
    });
    return matches;
  }

  _jumpToMatch(index) {
    if (!this.searchMatches.length) return;
    index = ((index % this.searchMatches.length) + this.searchMatches.length) % this.searchMatches.length;
    this.searchIndex = index;
    const match = this.searchMatches[index];
    this.searchCount.textContent = `${index + 1} / ${this.searchMatches.length}`;

    const tab = this.currentTab, typing = this._typingInSearch();
    this._markMatch(null);
    if (tab.mode === "code" && this.cmEditor) {
      this.cmEditor.dispatch({
        selection: { anchor: match.from, head: match.to },
        scrollIntoView: true
      });
      if (!typing) this.cmEditor.focus();
    } else if (tab.mode === "wysiwyg" && this.ttEditor) {
      try {
        this.ttEditor.commands.setTextSelection({ from: match.from, to: match.to });
        this.ttEditor.view.dispatch(this.ttEditor.state.tr.scrollIntoView());
      } catch (e) {}
      if (typing) this._markMatch(match); else this.ttEditor.commands.focus();
    }
  }

  /** While somebody types a word to find, the keyboard stays there: in the document the next letter would replace the match. */
  _typingInSearch() {
    const field = this.searchPanel?.ownerDocument?.activeElement;
    return Boolean(field && (field === this.findInput || field === this.replaceInput));
  }

  /** The rich text shows its selection only when it has the keyboard, so the match gets a mark of its own. */
  _markMatch(match) {
    const marks = globalThis.CSS?.highlights;
    if (!marks || !globalThis.Highlight) return;
    marks.delete("ote-match");
    if (!match) return;
    try {
      const { view } = this.ttEditor, from = view.domAtPos(match.from), to = view.domAtPos(match.to), range = view.dom.ownerDocument.createRange();
      range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset);
      marks.set("ote-match", new globalThis.Highlight(range));
    } catch (error) { this.log.debug("The match could not be marked", { message: error?.message }); }
  }

  findNext() { this._jumpToMatch(this.searchIndex + 1); }
  findPrev() { this._jumpToMatch(this.searchIndex - 1); }

  replaceCurrent() {
    if (!this.searchMatches.length) return;
    if (this.useRegex && !this._regexMatchesCurrent()) {
      // regex matches are only ever applied for the exact document they were computed on
      this._startRegexSearch(false);
      this.searchCount.textContent = this.t("Results are out of date, searching again");
      return;
    }
    const match = this.searchMatches[this.searchIndex];
    const rep = this.replaceInput.value;
    const tab = this.currentTab;

    if (tab.mode === "code" && this.cmEditor) {
      this.cmEditor.dispatch({
        changes: { from: match.from, to: match.to, insert: rep },
        selection: { anchor: match.from + rep.length }
      });
      this.performSearch(false);
    } else if (tab.mode === "wysiwyg" && this.ttEditor) {
      this.ttEditor.view.dispatch(
        this.ttEditor.state.tr.insertText(rep, match.from, match.to)
      );
      this.performSearch(false);
    }
  }

  replaceAll() {
    const rep = this.replaceInput.value;
    const tab = this.currentTab;
    if (this.useRegex) {
      // validated offsets of THIS document only; nothing is recomputed on the page thread, the replacement is literal
      if (!this._regexMatchesCurrent() || !this.searchMatches.length) {
        this._startRegexSearch(false);
        this.searchCount.textContent = this.t("Results are out of date, searching again");
        return;
      }
      if (tab.mode === "code" && this.cmEditor) {
        this.cmEditor.dispatch({ changes: this.searchMatches.map(m => ({ from: m.from, to: m.to, insert: rep })) });
      } else if (tab.mode === "wysiwyg" && this.ttEditor) {
        let tr = this.ttEditor.state.tr;
        for (let i = this.searchMatches.length - 1; i >= 0; i--) tr = tr.insertText(rep, this.searchMatches[i].from, this.searchMatches[i].to);
        this.ttEditor.view.dispatch(tr);
      }
      this._startRegexSearch(true);
      return;
    }
    const re = this._buildSearchRegex();
    if (!re) return;

    if (tab.mode === "code" && this.cmEditor) {
      this.performSearch(true);
      if (!this.searchMatches.length) return;
      this.cmEditor.dispatch({
        changes: this.searchMatches.map(m => ({ from: m.from, to: m.to, insert: rep }))
      });
      this.performSearch(true);
    } else if (tab.mode === "wysiwyg" && this.ttEditor) {
      this.performSearch(true);
      if (!this.searchMatches.length) return;
      let tr = this.ttEditor.state.tr;
      for (let i = this.searchMatches.length - 1; i >= 0; i--) {
        const m = this.searchMatches[i];
        tr = tr.insertText(rep, m.from, m.to);
      }
      this.ttEditor.view.dispatch(tr);
      this.performSearch(true);
    }
  }

  /**
   * Open or close the embedded terminal drawer. Calls are serialised so a repeated toggle never mounts two panels, a panel
   * whose creation finishes after the window was destroyed is destroyed at once with its sessions, and a failed creation leaves
   * the drawer closed with no panel.
   */
  toggleTerminal(forceOpen) {
    const run = (this._drawerChain || Promise.resolve()).catch(() => {}).then(() => this._setTerminalOpen(forceOpen));
    this._drawerChain = run.catch(() => {});
    return run;
  }

  async _setTerminalOpen(forceOpen) {
    if (this.destroyed) throw Object.assign(new Error("The Text Editor window is closed"), { code: "STALE_TARGET" });
    const isOpen = this.bottomDrawer.dataset.open === "true";
    const open = forceOpen !== undefined ? forceOpen : !isOpen;
    if (!open) {
      this.bottomDrawer.dataset.open = "false";
      this.btnTerminal.setAttribute("data-active", "false");
      this.bottomDrawer.style.blockSize = "0px";
      this.model?.notify();
      return { open: false };
    }
    // the drawer opens at once (as before); a failure below puts it back
    this.bottomDrawer.dataset.open = "true";
    this.btnTerminal.setAttribute("data-active", "true");
    this.bottomDrawer.style.blockSize = this.terminalHeight + "px";
    if (!this.terminalPanel) {
      let panel = null;
      try {
        // No cwd given -- PtySessionService.resolveCwd() falls back to the user's own home directory server-side.
        // `embedded` keeps the panel to its own single session, apart from the Terminal app's sessions and saved order.
        panel = await this.createManagedComponent("terminal/TerminalPanel", this.terminalHost, { embedded: true });
      } catch (error) {
        try { panel?.destroy?.(); } catch { /* nothing was created */ }
        this.terminalPanel = null;
        this.bottomDrawer.dataset.open = "false";
        this.btnTerminal.setAttribute("data-active", "false");
        this.bottomDrawer.style.blockSize = "0px";
        this.model?.notify();
        throw Object.assign(new Error("The embedded terminal could not be started"), { code: "TERMINAL_UNAVAILABLE", cause: error });
      }
      if (this.destroyed) {
        // the window was closed while the panel was starting: its session must not outlive it
        try { panel?.destroy?.(); } catch { /* best effort */ }
        throw Object.assign(new Error("The Text Editor window was closed while the terminal started"), { code: "STALE_TARGET" });
      }
      this.terminalPanel = panel;
    }
    this.bottomDrawer.dataset.open = "true";
    this.btnTerminal.setAttribute("data-active", "true");
    this.bottomDrawer.style.blockSize = this.terminalHeight + "px";
    this.model?.notify();
    return { open: true };
  }

  // ── Live documents: outside changes, auto-save, Assistant edits ───────────────────────────────────────────────────────────

  /** tab id -> the file's content on disk that clashes with unsaved edits (lazy: test fixtures build the window bare). */
  get _conflicts() { return this.__conflicts || (this.__conflicts = new Map()); }
  get _autoSaver() { return this.__autoSaver || (this.__autoSaver = new Debouncer(AUTO_SAVE_MS)); }

  _startLiveDocuments() {
    this.liveDocs?.dispose();
    this.liveDocs = new LiveDocumentWatch({
      rpc: (method, params) => this.rpc(method, params),
      socket: this.appClient?.rpcClient?.socket,
      read: filePath => this._readLive(filePath),
      baseline: filePath => this.documentTabs?.find(tab => tab.path === filePath)?.originalContent ?? null,
      onChange: (filePath, content, info) => this.applyExternalChange(filePath, content, info)
    });
    this.liveDocs.sync((this.documentTabs || []).map(tab => tab.path));
    return this.liveDocs;
  }

  /**
   * The file's text now, and in _readFormats how it is stored. The same text in another encoding or with other line endings:
   * the next save follows the file. With other text, applyExternalChange decides.
   */
  async _readLive(filePath) {
    const { text, format } = await this.readTextDocument(filePath);
    this._readFormats.set(filePath, format);
    const tab = this.documentTabs?.find(item => item.path === filePath);
    if (tab && text === tab.originalContent && sameFormat(tab.textFormat, tab.diskFormat)) this._followFile(tab, format);
    return text;
  }

  get _readFormats() { return this.__readFormats || (this.__readFormats = new Map()); }

  /** The tab is stored the way its file is now. */
  _followFile(tab, format) {
    const changed = !sameFormat(tab.textFormat, format);
    tab.textFormat = tab.diskFormat = format;
    if (changed) this._renderTabStrip();
  }

  /** Text of a tab as its file would hold it: the live buffer when mounted, otherwise the stored content. */
  _tabText(tab) {
    const mounted = this.currentTab === tab && this._renderingTabId === tab.id;
    return mounted ? this.serializeEditorState(tab) : String(tab.content ?? "");
  }

  /**
   * The file of an open tab changed (the Assistant, another app, git...). A clean tab takes the new text as an editor
   * transaction, keeping cursor, scroll and undo; unsaved edits that do not overlap are merged; overlapping ones show the
   * Reload / Keep mine / Compare bar and pause auto-save for that tab, so nothing is overwritten silently.
   */
  async applyExternalChange(filePath, disk, { by = "external" } = {}) {
    const tab = this.documentTabs?.find(item => item.path === filePath);
    if (!tab || this.destroyed || typeof disk !== "string") return { applied: false };
    const base = String(tab.originalContent ?? "");
    if (disk === base) return { applied: false };
    const format = this._readFormats.has(filePath) ? this._readFormats.get(filePath) : tab.diskFormat;
    const fileText = withFileLines(disk, format), baseText = withFileLines(base, tab.diskFormat);
    if (fileText === baseText) return { applied: false };   // the same file, only read in another form
    const from = tab.textFormat;
    if (!tab.dirty) {
      tab.originalContent = disk;
      this._followFile(tab, format);
      this._applyBufferText(tab, disk, { by, from });
      this._announceChange(tab, by, "reloaded");
      return { applied: true, outcome: "reloaded" };
    }
    const form = this._mergeForm(tab);
    const mine = this._tabText(tab);
    // When one side mixes line endings the texts are compared as the file holds them; else only their lines count.
    const mixed = [base, mine, disk].some(text => text.includes("\r"));
    const merged = mixed ? mergeText(form(baseText), form(withFileLines(mine, from)), form(fileText)) : mergeText(form(base), form(mine), form(disk));
    if (merged.ok) {
      const own = sameFormat(from, tab.diskFormat) ? format : from;   // an encoding the person chose stays
      let text = merged.text, stored = this._withLinesOf(own, format);
      if (mixed) {
        if (tab.mode === "wysiwyg") text = withCommonLines(text, fileText);
        ({ text, format: stored } = normalizeLines({ text, format: this._withLinesOf(own, null) }));
      }
      tab.originalContent = disk;
      tab.diskFormat = format;
      tab.textFormat = stored;
      this._applyBufferText(tab, text, { by, from });
      this._renderTabStrip();
      this._announceChange(tab, by, "merged");
      this._scheduleAutoSave(tab);
      return { applied: true, outcome: "merged" };
    }
    this._autoSaver.cancel(tab.id);
    this._conflicts.set(tab.id, disk);
    this._conflictFormats.set(tab.id, format);   // the tab keeps its own until the person chose Reload
    this._refreshChangeBar();
    this.model?.notify();
    return { applied: false, outcome: "conflict" };
  }

  get _conflictFormats() { return this.__conflictFormats || (this.__conflictFormats = new Map()); }

  /** `format` with the line endings of `lines`. */
  _withLinesOf(format, lines) {
    if (!format) return withLineEnding(UTF8, lines);
    const { eol: _eol, ...encoding } = format;
    return withLineEnding(encoding, lines);
  }

  /**
   * The form three texts are merged in. A rich Markdown tab serializes in the codec's own form (setext headings, no trailing
   * newline...), so file and buffer differ on lines the person never touched; passing all three through the same codec round
   * trip keeps that normalization from counting as an edit (and from raising a false conflict). Other tabs: as they are.
   */
  _mergeForm(tab) {
    const ext = this._ext(tab?.path || "");
    if (tab?.mode !== "wysiwyg" || (ext !== ".md" && ext !== ".mdx")) return text => text;
    return text => {
      try { return frontMatterOf(text) + this.markdownCodec.toMarkdown(this.markdownCodec.toHtml(text)); }
      catch (error) { this.log.debug("markdown merge normalization failed", { message: error?.message }); return text; }
    };
  }

  /**
   * Put `text` into a tab. Mounted: as ONE editor transaction (minimal changes, so cursor/selection/scroll are mapped and a
   * single undo reverts it), highlighted briefly. Not mounted: stored, shown when the tab is selected.
   * `from`: how the text shown until now was stored. A text that brings its own line endings first gives the shown one its
   * endings, outside the undo history, so an undo takes back the change and not the endings of the whole file.
   */
  _applyBufferText(tab, text, { by = "external", from = null } = {}) {
    const mounted = this.currentTab === tab && this._renderingTabId === tab.id;
    if (!mounted) {
      tab.content = text;
      tab.dirty = text !== tab.originalContent;
      if (tab.dirty) this.keepDraft(tab);
      this._renderTabStrip();
      this.scheduleSaveTabsState();
      return { mode: tab.mode, mounted: false };
    }
    if (tab.mode === "code" && this.cmEditor) {
      const view = this.cmEditor;
      const Transaction = view.state.update?.({})?.constructor;
      if (from?.eol && text.includes("\r")) {
        const endings = [...view.state.doc.toString().matchAll(/\r\n?|\n/gu)]
          .map(({ 0: end, index }) => ({ from: index, to: index + end.length, insert: withFileLines(end, from) }));
        const unrecorded = Transaction?.addToHistory?.of?.(false);
        if (endings.length) view.dispatch({ changes: endings, ...(unrecorded ? { annotations: [unrecorded] } : {}) });
      }
      const changes = textChanges(view.state.doc.toString(), text);
      if (changes.length) {
        const userEvent = Transaction?.userEvent?.of?.(by === "assistant" ? "assistant.edit" : "external.reload");
        view.dispatch({ changes, ...(userEvent ? { annotations: [userEvent] } : {}) });
        this._flashCode(changedRanges(changes));
      }
      tab.content = text;
      this.markActiveTabDirty(text !== tab.originalContent);
      return { mode: "code", mounted: true };
    }
    if (tab.mode === "wysiwyg" && this.ttEditor) {
      // Markdown the rich editor cannot show (a table appeared) reopens the tab as source, with the usual notice
      if (!this.richModeCheck({ ...tab, content: text }).compatible) {
        tab.content = text;
        tab.dirty = text !== tab.originalContent;
        this._mountEditor(tab);
        this._renderTabStrip();
        return { mode: tab.mode, mounted: true };
      }
      const editor = this.ttEditor;
      const ext = this._ext(tab.path || "");
      let html = text;
      if (ext === ".md" || ext === ".mdx") { try { html = this.markdownCodec.toHtml(text); } catch (e) { this.log.warn("markdown parse failed:", e); } }
      const scroller = this.ttOuter;
      const scrollTop = scroller?.scrollTop ?? 0;
      const oldDoc = editor.state?.doc;
      const { from, to } = editor.state?.selection || { from: 1, to: 1 };
      editor.commands.setContent(html, { emitUpdate: false });
      const newDoc = editor.state?.doc;
      tab.content = text;
      this.markActiveTabDirty(text !== tab.originalContent);
      const start = oldDoc?.content?.findDiffStart?.(newDoc?.content);
      if (Number.isInteger(start)) {
        const end = oldDoc.content.findDiffEnd(newDoc.content) || { a: oldDoc.content.size, b: newDoc.content.size };
        const endA = Math.max(end.a, start), endB = Math.max(end.b, start);
        const map = pos => (pos <= start ? pos : pos >= endA ? pos + (endB - endA) : endB);
        const size = newDoc.content.size;
        const clamp = pos => Math.max(1, Math.min(pos, Math.max(1, size - 1)));
        try { editor.commands.setTextSelection({ from: clamp(map(from)), to: clamp(map(to)) }); } catch { /* selection is cosmetic */ }
        this._flashRich(start, endB);
      }
      if (scroller) scroller.scrollTop = scrollTop;
      return { mode: "wysiwyg", mounted: true };
    }
    tab.content = text;
    return { mode: tab.mode, mounted: false };
  }

  _flashCode(ranges) {
    const view = this.cmEditor;
    if (!view?.coordsAtPos || !this.cmContainer?.getBoundingClientRect) return;
    const box = this.cmContainer.getBoundingClientRect();
    const rects = [];
    for (const range of ranges.slice(0, 50)) {
      const a = view.coordsAtPos(range.from), b = view.coordsAtPos(range.to, -1) || a;
      if (a && b) rects.push({ top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), left: box.left, right: box.right });
    }
    flashRects(this.cmContainer, rects);
  }

  _flashRich(from, to) {
    const view = this.ttEditor?.view;
    if (!view?.coordsAtPos || !this.ttOuter?.getBoundingClientRect) return;
    try {
      const box = this.ttOuter.getBoundingClientRect();
      const size = view.state.doc.content.size;
      const a = view.coordsAtPos(Math.min(Math.max(from, 0), size)), b = view.coordsAtPos(Math.min(Math.max(to, 0), size), -1) || a;
      if (a && b) flashRects(this.ttOuter, [{ top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), left: box.left, right: box.right }]);
    } catch { /* highlight is cosmetic */ }
  }

  _announceChange(tab, by, outcome) {
    const name = tab.title || path.basename(tab.path || "");
    const message = by === "assistant"
      ? (outcome === "merged" ? this.t("The Assistant edited {name}; your unsaved edits were kept. Ctrl+Z undoes it.", { name }) : this.t("The Assistant edited {name}. Ctrl+Z undoes it.", { name }))
      : (outcome === "merged" ? this.t("{name} changed on disk; merged with your unsaved edits.", { name }) : this.t("{name} was updated from disk.", { name }));
    this._setLiveStatus(message, 6000);
  }

  _setLiveStatus(message, holdMs = 3000) {
    if (!this.statusLive) return;
    this.statusLive.textContent = message;
    clearTimeout(this._liveStatusTimer);
    this._liveStatusTimer = setTimeout(() => { if (this.statusLive) this.statusLive.textContent = ""; }, holdMs);
  }

  /** The change bar shows the ACTIVE tab's conflict, if any. */
  _refreshChangeBar() {
    const bar = this.changeBar;
    if (!bar) return;
    const tab = this.currentTab;
    if (!tab || !this._conflicts.has(tab.id)) { bar.hide(); return; }
    const name = tab.title || path.basename(tab.path || "");
    bar.show(this.t("{name} changed on disk while you were editing the same lines. Which version do you want?", { name }), [
      { id: "reload", label: this.t("Reload"), primary: true, run: () => this.runCommand("text-editor.disk-change.reload", { document: documentReference(this, tab) }) },
      { id: "keep", label: this.t("Keep Mine"), run: () => this.runCommand("text-editor.disk-change.keep", { tabId: String(tab.id), path: tab.path, diskVersion: this.model.diskVersion(tab) }) },
      { id: "compare", label: this.t("Compare"), run: () => this.runCommand("text-editor.disk-change.compare", { tabId: String(tab.id) }) }
    ]);
  }

  /** reload: take the disk version. keep: keep the buffer; the next save writes it over the disk version. compare: open the disk version beside it. */
  resolveConflict(tabId, choice) {
    const tab = this.documentTabs?.find(item => item.id === tabId);
    const disk = this._conflicts.get(tabId);
    if (!tab || typeof disk !== "string") { this._refreshChangeBar(); return false; }
    if (choice === "compare") {
      this.newUntitledTab(disk);
      const copy = this.currentTab;
      if (copy) { copy.title = this.t("{name} (on disk)", { name: tab.title }); this._renderTabStrip(); }
      return true;
    }
    this._conflicts.delete(tabId);
    const from = tab.textFormat, format = this._conflictFormats.has(tabId) ? this._conflictFormats.get(tabId) : tab.diskFormat;
    this._conflictFormats.delete(tabId);
    tab.originalContent = disk;
    tab.diskFormat = format;
    if (choice === "reload") { this._followFile(tab, format); this._applyBufferText(tab, disk, { by: "external", from }); }
    else { tab.dirty = true; this._renderTabStrip(); this._scheduleAutoSave(tab); }
    this._refreshChangeBar();
    this.model?.notify();
    return true;
  }

  setAutoSave(enabled) {
    this._autoSave = enabled === true;
    try { globalThis.localStorage?.setItem(AUTO_SAVE_KEY, this._autoSave ? "on" : "off"); } catch { /* preference only */ }
    const savesNow = this._autoSave ? (this.documentTabs || []).filter(tab => this._scheduleAutoSave(tab)).map(tab => tab.path) : [];
    if (!this._autoSave) this._autoSaver.clear();
    this._updateMenu();
    this.model?.notify();
    return { autoSave: this._autoSave, savesNow };
  }

  _scheduleAutoSave(tab) {
    if (!this._autoSave || !tab?.path || !tab.dirty || this._conflicts.has(tab.id) || this.destroyed) return false;
    this._autoSaver.schedule(tab.id, () => { this.autoSaveTab(tab.id).catch(error => this.log.warn("Auto-save failed", { code: error?.code, message: error?.message })); });
    return true;
  }

  /**
   * Save one file-backed tab without asking. The file is checked first: an outside change that arrived since the last
   * load/save is merged (or raises the bar) BEFORE writing, so an Assistant edit is never overwritten by a stale buffer.
   */
  async autoSaveTab(tabId) {
    let tab = this.documentTabs?.find(item => item.id === tabId);
    if (!tab?.path || !tab.dirty || !this._autoSave || this.destroyed || this._conflicts.has(tabId)) return false;
    if (this._autoSaving) { this._scheduleAutoSave(tab); return false; }
    this._autoSaving = true;
    try {
      await this.liveDocs?.checkNow(tab.path);
      tab = this.documentTabs?.find(item => item.id === tabId);
      if (!tab?.path || !tab.dirty || this._conflicts.has(tabId)) return false;
      if (this.currentTab === tab && this._renderingTabId === tab.id) {
        try { tab.content = this.serializeEditorState(tab, { strict: true }); }
        catch (error) { this._setLiveStatus(this.t("Auto Save paused: {reason}", { reason: error.message }), 8000); return false; }
      }
      const saved = await this.saveFile(tab, { notifyOnError: false });
      const words = this.lastSaveError?.code === "ENCODING_CANNOT_HOLD"
        ? this.t("Auto Save paused: {encoding} has no place for {characters}. Press Save to choose.", { encoding: this.lastSaveError.encoding, characters: this.lastSaveError.characters.join(" ") })
        : this.t("Auto Save could not write the file");
      this._setLiveStatus(saved ? this.t("Saved") : words, saved ? 1500 : 8000);
      return saved === true;
    } finally {
      this._autoSaving = false;
    }
  }

  /** The active document's file, for a button that runs a command which has to name it. */
  _ownFile() { return this.currentTab?.path ? { path: this.currentTab.path } : {}; }

  /** The Assistant's live edit of an open document (text-editor.document.replace-text). */
  replaceAgentText({ tabId: id, path: filePath, find, replace }) {
    if (typeof find !== "string" || !find.length) throw Object.assign(new Error("find must be the exact, non-empty text to replace"), { code: "INVALID_TEXT" });
    let tab = id ? this.documentTabs.find(item => String(item.id) === id) : filePath ? this.documentTabs.find(item => item.path === filePath) : this.currentTab;
    if (!tab) throw Object.assign(new Error("No open tab has that document"), { code: "TARGET_NOT_FOUND" });
    this.model.requireNamedFile(filePath, tab);
    if (this.currentTab !== tab) this.selectTab(tab.id);
    if (this.currentTab !== tab || this._renderingTabId !== tab.id) throw Object.assign(new Error("The document editor is still loading"), { code: "TARGET_NOT_READY" });
    if (this._conflicts.has(tab.id)) throw Object.assign(new Error("This document has an unresolved change on disk; reload it, keep this version or compare the two first"), { code: "DOCUMENT_CONFLICT" });
    const current = this.serializeEditorState(tab);
    const at = current.indexOf(find);
    if (at < 0) throw Object.assign(new Error("The text to replace is not in the document; read it again and copy it exactly"), { code: "FIND_NOT_FOUND" });
    if (current.indexOf(find, at + 1) >= 0) throw Object.assign(new Error("The text to replace occurs more than once; include more of the surrounding text"), { code: "FIND_NOT_UNIQUE" });
    const next = current.slice(0, at) + replace + current.slice(at + find.length);
    this._applyBufferText(tab, next, { by: "assistant" });
    this._announceChange(tab, "assistant", "reloaded");
    this._scheduleAutoSave(tab);
    this._lastAgentReplace = { tabId: String(tab.id), text: next };
    return { tabId: String(tab.id), path: tab.path, at, replacedLength: find.length, insertedLength: replace.length, autoSave: this._autoSave === true && Boolean(tab.path) };
  }

  verifyAgentReplace(result) {
    const tab = this.documentTabs.find(item => String(item.id) === result?.tabId);
    const expected = this._lastAgentReplace;
    const live = tab && this.currentTab === tab ? this.model.bufferText() : null;
    const codeOk = tab?.mode !== "code" || live === expected?.text;
    return { passed: Boolean(tab && expected && expected.tabId === result.tabId && tab.content === expected.text && codeOk), tabId: result?.tabId ?? null, dirty: tab?.dirty === true };
  }

  updateCursorPos(line, col) {
    this._cursor = { line, column: col };
    this.statusPos.textContent = this.t("Ln {line}, Col {col}", { line, col });
  }

  _updateMenu() {
    const tab = () => this.currentTab;
    this.setMenuModel([
      { labelKey: "New Tab",     icon: "plus-lg",             hint: "Ctrl+N", commandId: "text-editor.document.new" },
      { labelKey: "Open File…",  icon: "folder",              hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Save", icon: "save", hint: "Ctrl+S", disabled: () => !tab(), action: () => this.saveActiveFile() },
      { labelKey: "Save As…",    icon: "save2",                               disabled: () => !tab(), action: () => this.saveActiveFileAs() },
      { labelKey: "Print",       icon: "printer",            hint: "Ctrl+P", disabled: () => !tab(), action: () => this.printDocument() },
      { labelKey: "Convert to UTF-8", icon: "translate", commandId: "text-editor.document.set-encoding", commandInput: () => ({ encoding: "utf-8", ...this._ownFile() }), disabled: () => !tab() || encodingLabel(tab().textFormat) === "UTF-8" },
      { labelKey: "Close Tab",   icon: "x-lg",               hint: "Ctrl+W", disabled: () => !tab(), action: () => this.closeTab(this.activeTabId) },
      { labelKey: "Auto Save", type: "checkbox", commandId: "text-editor.view.auto-save", checked: () => this._autoSave === true, commandInput: () => ({ enabled: this._autoSave !== true }) },
      { type: "separator" },
      { labelKey: "Undo",        icon: "arrow-counterclockwise", hint: "Ctrl+Z", commandId: "text-editor.edit.undo", commandInput: () => this._ownFile() },
      { labelKey: "Redo",        icon: "arrow-clockwise",        hint: "Ctrl+Y", commandId: "text-editor.edit.redo", commandInput: () => this._ownFile() },
      { type: "separator" },
      { labelKey: "Find",        icon: "search",              hint: "Ctrl+F", action: () => this.openSearch(false) },
      { labelKey: "Replace",     icon: "search",              hint: "Ctrl+H", action: () => this.openSearch(true) },
    ]);
  }

  _ext(filePath) {
    const dot = filePath.lastIndexOf(".");
    return dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  }

  destroy() {
    this.destroyed = true;
    this.model?.dispose();
    if (this._themeHandler) {
      window.removeEventListener("themeChanged", this._themeHandler);
      window.removeEventListener("appearanceChanged", this._themeHandler);
      this.themeObserver?.disconnect();
    }
    this.liveDocs?.dispose();
    this._autoSaver.clear();
    clearTimeout(this._liveStatusTimer);
    this._destroyEditors();
    if (this.terminalPanel?.destroy) this.terminalPanel.destroy();
    // the persistent regular-expression worker and any pending debounce die with the window
    clearTimeout(this._searchTimer);
    this._regexClient?.destroy();
    this.terminalPanel = null;

    super.destroy();
  }
}
