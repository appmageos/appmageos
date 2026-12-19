---
title: Text Editor App
description: Simple built-in text editor for plain text and markdown.
status: active
date: 2026-06-17
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Text Editor App

## Purpose

Provide a simple default editor for text files, notes, and configuration snippets.

## Agent text-edit contract

The app entry route launches Text Editor; live document tab and engine mode
are internal state, not URL subroutes. A semantic plain-text append operation
must bind the exact active tab and current engine incarnation, accept bounded
literal text rather than HTML or selector source, and use the existing editor
transaction path. CodeMirror receives an end-of-document text change;
TipTap receives structured paragraph/text nodes, never generated HTML.
Verification compares the same tab's post-transaction editor state with the
requested literal content and requires the buffer's dirty state. Editing is
not saving: a path-bound tab still needs the separate `document.save` path
and owning FileManager readback, while an untitled tab still needs a reviewed
Save As destination. A tab or editor replacement during dispatch/verification
is `STALE_TARGET`, not a silently retargeted edit.

## Current package implementation

- Package: `subsystems/web-runtime/apps/text-editor/`, manifest-derived identity/launch.
- Root: `src/client/components/OsTextEditorApp.js extends OsAppShellBase`.
- Actual helper modules: TextEditorModel, MarkdownCodec, bounded RegexSearchRunner.
- Shared filesystem RPC: `FileManagerRpc`; no invented TextEditorRpc.
- Shared SDK command/state fields and lifecycle; no private Feature/CommandRegistry.
- Canonical linked app Markdown and app-owned tests/vendor resources.

## Implemented shell and future composition targets

`src/client/text-editor-layout.js` mounts the root through the normal app loader.
The current root renders its existing toolbar/find/status/editing surfaces and
loads CodeMirror/Turndown only on initialization; shared TipTap/marked stay shared.
The following separately factored surfaces are product-design targets, not a
claim that these classes exist or a prerequisite for this structural migration:

- `EditorSurface`: plain-text editing and selection state.
- `EditorFindBar`: contextual find/replace row.
- `EditorOutlinePanel`: optional document outline for supported formats.
- `EditorPreviewPanel`: optional Markdown preview.
- `EditorStatus`: compact encoding, line ending, cursor, and language status.

Each tab represents a file reference or recovery-backed untitled document. Persist path/resource reference, title, encoding, cursor/scroll position, language mode, preview state, and dirty/recovery-draft reference. Never place unsaved document contents directly in the generic tab session. New windows and startup restoration use the shared contract; close/restore flows preserve dirty-buffer safety.

The single `OsAppMenu` dynamically exposes New File, New Tab, New Window, Open, recent files, Save/Save As, edit commands, find/replace, document formatting, preview/panel controls, profile, startup behavior, and settings. Encoding/language and dirty-state sections can use badges, radio groups, and secondary text.

## Core Architecture: Dual-Engine Editing

To provide a modern, reliable editing experience, the editor dynamically selects its editor engine based on the file format:

1.  **WYSIWYG Engine (Markdown & HTML)**:
    - **Libraries**: TipTap / ProseMirror (for rich visual editing) and Turndown (for converting edited HTML back to clean Markdown on save).
    - **Scope**: Applied to `.md`, `.mdx`, `.html`, and `.htm` files.
    - **Features**: Visual lists, tables, code blocks, task lists, bold/italic markup, and headers.
    - **Undo/Redo**: Handled natively by TipTap's ProseMirror editor history state.

2.  **Code Editor Engine (Programming Code & Plain Text)**:
    - **Library**: CodeMirror 6 (bundled locally as a single browser-ready asset).
    - **Scope**: Applied to `.txt`, `.js`, `.json`, `.css`, `.py`, `.rs`, `.sh`, `.xml`, etc.
    - **Features**: Monospace font, line numbering, auto-indent, bracket matching, folding, and word wrap.
    - **Undo/Redo**: Managed via CodeMirror's `history` extension.

---

## Tab & Hotkey Shortcuts Management

Since the parent `OsAppShellBase` does not support keyboard shortcuts or tab close buttons out of the box, the Text Editor implements a custom tab row and keyboard manager:

*   **Tab Close Buttons**: Each tab renders a close button (`×`). Clicking it checks the tab's dirty status and prompts the user via `AppMageDialog` if there are unsaved changes.
*   **Keyboard Shortcuts**:
    - `Ctrl + T`: Open a new tab (defaults to untitled recovery buffer).
    - `Ctrl + W`: Close the active tab.
    - `Ctrl + Tab` / `Ctrl + Shift + Tab`: Cycle forward/backward through open tabs.
    - `Ctrl + S`: Save the active file.
    - `Ctrl + O`: Open file (spawns `FileSelectorDialog`).
    - `Ctrl + Z` / `Ctrl + Y`: Undo / Redo.

---

## MVP

- Open/save files from a given path (integrated with `FileSelectorDialog`).
- Multi-tab support with recovery-safe draft persistence for unsaved documents.
- Dual-engine editing: WYSIWYG editor for Markdown/HTML, CodeMirror editor for code/text.
- Full Undo/Redo support via toolbar buttons and keyboard shortcuts.
- Tab management hotkeys (`Ctrl+T`, `Ctrl+W`, `Ctrl+Tab`, `Ctrl+Shift+Tab`).
- Unsaved changes dirty indicator.

## Later

- File outline panel (list headers/classes/functions).
- Mermaid diagram rendering inside Markdown preview.
- Markdown preview side-pane in code mode.
- Recent files listing in application menu.
