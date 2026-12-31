---
title: Office development
description: Current renderer ownership, file rules and lazy private backend boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/office-0.2-final-architecture-and-componentization-specification.md`

# Current implementation

The app owns its existing root and adapters/ribbons, layout, private vendor
bundles/fonts/worker, synthetic fixtures, linked Markdown and tests. Five existing
Writer callbacks/verifiers become ordinary component command fields; bounded
state observes the real selected tab/adapter. No automation-only model is added.
There is one Office: `components/OsOfficeApp.js` and what it loads. A file that nothing loads
fails `tests/office-every-file-is-used.test.js`.

OfficeRpc and its genuine persistence helpers are app-private and load on demand.
Shared filesystem, task, identity, document-shell and permission services remain
shared. Runtime RPC validation/authorization and exact source ownership stay
authoritative. Persistent state remains at the existing per-user Office state
paths. Backend I/O uses shared async atomic persistence/locks ([Node API](https://nodejs.org/api/fs.html)).

## Files

One rule: Office writes a file only when it holds the complete, successfully loaded content and can
write that format faithfully. Otherwise it offers Save As in a format it can write, and says why.

- `core/OfficeFormats.js` is the only list of what opens and what is written. A new format starts there.
- `OsOfficeApp._writeTab` is the only way to a document file: Save, Save As, the unsaved question and
  the Assistant's save commands all use it. It checks what the file would lose, that the file on disk is still the one
  that was opened, and that nothing changed during the export.
- `core/DocumentLosses.js` compares two files by count and by their words. Every editor adapter answers
  `lossesIn(extension, bytes)`: `{ losses }`, `{ id, message }` for what the format has no place for, or null. An
  adapter without it, or one that fails, counts as a loss. Rules: [Office files keep their contents](/docs/architecture/specs/office-files-keep-their-contents).
- `core/OfficeDocumentFiles.js` reads (and checks that the whole file arrived) and writes atomically.
- `core/OfficeRecovery.js` copies unsaved work aside (IndexedDB) through the same export as a save, one at a
  time with it. A window holds a Web Lock, so another window takes only the copies of windows that are gone.
  It never writes to the person's file.
- A question about losing or replacing work goes through `askAboutDocument`, and a command that does so takes `document`
  (`requireDocument`). Office's mark for "changed since" is `tab.changes`; `markTabDirty` counts also in tabs that aren't in front.
- `core/ZipPackage.js` changes single parts of an office file and copies the others byte for byte.
  `sheets/XlsxWorkbook.js` patches the opened workbook with it. A change that can't be written is refused
  when it is made (`SheetsEngineAdapter`), not at save time.
- Writer always exports the whole document (`selective: false`). The editor's default writes only recent
  changes into the bytes it opened, and a repeated export can return the old document.
- `writer/WriterLists.js` gives new lists their own number: the editor always uses 1 for bullets and 2 for
  numbers, whatever these are in the opened file.
- The Writer editor writes comments only in its partial save, which Office does not use: `writer/WriterComments.js`
  puts them into the file. Take the editor's API from `editorApi` each time; an object kept from earlier saves old comments.
- Rows and columns: `sheets/SheetMoves.js` holds the rules for references (no engine, no file), `sheets/WorkbookMoves.js`
  applies them to the parts of the opened workbook, and `sheets/RowsAndColumns.js` adds both to the engine's own command, so one
  undo takes everything back. A part that can't follow throws `MoveRefusal` before anything changes. A new part of a workbook
  that points at cells belongs in `WorkbookMoves.js`; what it doesn't know is refused.
- `sheets/FormulaMeaning.js` gives the engine every formula in words it knows (`sheets/EngineFormula.js`): table references
  become cell references, only for the calculation; the cell and the file keep the formula as written. What the engine can't
  work out is left out of the calculation, so the cell keeps its value and is marked, never a false `#NAME?`.
- Print: an adapter's `printable()` gives `{ html, css }`, and `OsOfficeApp.printActiveDocument` hands it to the
  shared `_printPreview`. New PDF files come from the print window.
- PDF marks: `pdf/PdfMarks.js` holds highlights, drawings and notes in page points and gives them to pdf.js as its own
  annotations. The same data draws the page, prints it and is written behind the file's own bytes (`saveDocument`), and the
  result is opened again before it reaches the file. `pdf/PdfMarkTools.js` is the pointer and the note card, `pdf/PdfText.js` finds words.
- `writer/WriterCutText.js` measures which text the editor paints outside the paper; `adapter.cutText` and
  `cutText` in `office.state` hold the answer, which is not `checked` from every change until the next measurement.
  `adapter.lastCutText` keeps the last one for the bar. An adapter without it makes no claim.
- `writer/WriterEdits.js` (words, tables, comments, tracked changes, the page) and `sheets/SheetLook.js` (the look of cells, the
  sheets) are the Assistant's changes. They go through the editor, so each can be undone. A change that changes nothing is an
  error (`DOCUMENT_UNCHANGED`, `SHEET_CHANGE_REFUSED`), never a success. `core/OfficePictures.js` reads picture files.
- `vendor/entry-writer.js` has small changes of ours, listed in `vendor/NOTICE.md`.
- Commands that read a document (`office.sheets.read`, `office.pdf.read`, `office.pdf.search`, `office.writer.read`) never declare `returns: "own"`: their answer counts as read from outside.
- `sheets/SheetCells.js` reads and writes blocks of cells for commands. `pdf/PdfText.js` finds words for marks and for the search in the ribbon alike.
- The editor's own words come from `writer/WriterWords.js` in the person's language, also when it changes while a document is open.
- A ribbon wraps; below 760 points its buttons show only their icon, with the name as hint. Nothing hides behind a sideways scrollbar.
- Ribbon formatting goes through the editor's `executeCommand`, never `document.execCommand`.

`tests/browser/editors/run.sh` proves the Writer commands, the keys of a spreadsheet, copied formulas, rows and columns, sorting and filtering, printing, comments, contents the editor can't keep, text outside the paper and the recovery after a crash in the real editors (needs Chrome).
`tests/live/safety.live.mjs` tries on a running system what could cost a person their work: saving over a file Office can't keep whole, the copy, closing with unsaved work, and the recovery after a crash.
`tests/fixtures/foreign` holds files made by other programs, from `tests/generate-foreign-samples.py`.

Vendors still load only when an editor is mounted. Preserve relative font/worker
URLs, original bundle bytes/notices and lazy loading; catalog generation never
imports vendors or app code. Test fixtures/backend source are never public assets.
The Office-only SheetJS import library also lives in this package's
`src/client/vendor/`; Sheets requests it lazily through a package-relative
URL. Mammoth is still there but is no longer loaded. They are not shared global `/vendor/` dependencies. This source-ownership
change does not qualify format-import fidelity or activate the workspace prototype.

Run `just test-app org.appmage.Office` for actual Writer/model/save regressions
plus owned private-persistence and lifecycle checks. Native migration proof must
use owned tabs/documents, protect existing persisted tab state, lock controller
and document versions and clean up before reporting success. Host stubs do not
qualify real import/export/fidelity or replace an installed document round-trip.

Sorting and filtering are Office's own (`sheets/TableTools.js`, `SheetSort.js`, `SheetFilter.js`); the sheet engine has
neither. A sort is one change of cells, so it is one undo. `sortRows` answers the new cells or throws a `SortRefusal`;
`XlsxWorkbook.placesOn` lists what else in the file points at cells. A new kind of thing that belongs to a cell must be added
there, or a sort would leave it behind.

## Text document editor

The bundled editor can keep one copy of the document changed last and offer it in the next one, without knowing the file.
`WriterEngineAdapter` turns that off before the editor starts (`window.__deskApp__.isDesktop`) and removes a copy left
from before. `office-no-shared-copy.test.js` checks that a new version of the bundle still obeys this.

It also files a version every ten minutes under the document's name. Every opened document therefore gets a name of its
own, so the version history never lists another document. A recovery copy or a lasting history, when Office gets one,
belongs to one file.

Presenting a PDF (`pdf/PdfPresentation.js`) draws one page over the window, which goes to the whole screen. The keys of a
presenter remote and of the phone are ordinary keys of the window in front; they and `office.pdf.present` end in the same `act()`.
The browser engine gives the whole screen only after a click or a key, so the result says `wholeScreen`; `_mountEditor` ends a
presentation whose tab is no longer in front.
