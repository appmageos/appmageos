---
title: Office development
description: Current renderer ownership, inactive workspace prototype and lazy private backend boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Current implementation

The app owns its existing root and adapters/ribbons, layout, private vendor
bundles/fonts/worker, synthetic fixtures, linked Markdown and tests. Five existing
Writer callbacks/verifiers become ordinary component command fields; bounded
state observes the real selected tab/adapter. No automation-only model is added.
The older `core/OfficeWorkspaceController` and related workspace UI remain an
unwired prototype, not a second active app or an agent catalog. Their internal
human command dispatcher is not a supported public automation contract. Product
rebuild/review stays deferred; do not activate the prototype during relocation.

OfficeRpc and its genuine persistence helpers are app-private and load on demand.
Shared filesystem, task, identity, document-shell and permission services remain
shared. Runtime RPC validation/authorization and exact source ownership stay
authoritative. Persistent state remains at the existing per-user Office state
paths. Backend I/O uses shared async atomic persistence/locks ([Node API](https://nodejs.org/api/fs.html)).
Recovery IDs are bounded path-safe identities, not arbitrary filesystem paths.

## Files

One rule: Office writes a file only when it holds the complete, successfully loaded content and can
write that format faithfully. Otherwise it offers Save As in a format it can write, and says why.

- `core/OfficeFormats.js` is the only list of what opens and what is written. A new format starts there.
- `OsOfficeApp._writeTab` is the only way to a document file: Save, Save As, the unsaved question and
  the Assistant's save commands all use it. It checks the losses, that the file on disk is still the one
  that was opened, and that nothing changed during the export.
- `core/OfficeDocumentFiles.js` reads (and checks that the whole file arrived) and writes atomically.
- `core/ZipPackage.js` changes single parts of an office file and copies the others byte for byte.
  `sheets/XlsxWorkbook.js` patches the opened workbook with it. A change that can't be written is refused
  when it is made (`SheetsEngineAdapter`), not at save time.
- Writer always exports the whole document (`selective: false`). The editor's default writes only recent
  changes into the bytes it opened, and a repeated export can return the old document.
- `writer/WriterLists.js` gives new lists their own number: the editor always uses 1 for bullets and 2 for
  numbers, whatever these are in the opened file.
- Ribbon formatting goes through the editor's `executeCommand`, never `document.execCommand`.

`tests/browser/writer-formatting/run.sh` proves the Writer commands in the real editor (needs Chrome).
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

## Text document editor

The bundled editor can keep one copy of the document changed last and offer it in the next one, without knowing the file.
`WriterEngineAdapter` turns that off before the editor starts (`window.__deskApp__.isDesktop`) and removes a copy left
from before. `office-no-shared-copy.test.js` checks that a new version of the bundle still obeys this.

It also files a version every ten minutes under the document's name. Every opened document therefore gets a name of its
own, so the version history never lists another document. A recovery copy or a lasting history, when Office gets one,
belongs to one file.
