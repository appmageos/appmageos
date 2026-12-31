---
title: "AppMageOS Office 0.2: Complete Architecture, Engine Integration, File Fidelity, Recovery, PDF & UX Specification"
description: Complete architecture and engine integration specification for AppMageOS Office 0.2 suite.
status: approved
author: architecture-team
date: 2026-08-26
guide: architecture
version: 0.2.0
last_updated: 2026-12-24
maturity: planned
document_stage: specification
---

# AppMageOS Office 0.2

## Complete Architecture, Engine Integration, File Fidelity, Recovery, PDF & UX Specification

> The separate workspace layer (controller, coordinators, `shell/` views, toolbars) and the slides editor described here were
> built but never started, and were removed on 2026-12-23. The current structure is in the app's own development guide.

**Application:** `org.appmage.Office`  
**Target:** AppMageOS 0.2  
**Architecture:** Unified Office shell with independent document engines  
**Runtime:** Existing AppMageOS user-server + WebKitGTK application architecture  
**Primary principle:** One Office application, multiple specialized engines  
**Network requirement:** None for ordinary editing  
**Cloud requirement:** None  
**Telemetry:** None  
**Collaboration:** Explicitly deferred; architecture must not prevent it later  

---

> **This is a target, not the state of the app.** What Office opens, saves and warns about today is in its
> [usage guide](../../user/apps/office/usage.md) and [development guide](../../user/apps/office/development.md).
> In 0.3.1 Office keeps **no recovery copy** of unsaved work, and the version history of a document covers only the
> time it is open. ODT, DOC, PPTX, PPT and ODP files aren't opened; XLS and ODS files open and are saved only as a new
> XLSX file.

# 1. Product Goal

AppMageOS Office must become a genuinely useful everyday productivity suite by 0.2.

It is not intended to reproduce every feature of Microsoft Office.

It must reliably provide:

```text
Documents
Spreadsheets
Presentations
PDF
```

inside one coherent AppMageOS application.

The user must be able to:

```text
double-click a file in Files
        ↓
Office opens
        ↓
file becomes a tab
        ↓
edit
        ↓
Ctrl+S
        ↓
original file safely updated
```

with:

* strong file fidelity
* crash recovery
* offline operation
* native AppMageOS file integration
* correct dirty state
* native file dialogs
* safe printing/export
* multiple simultaneous documents
* deep Files/Share/Cloud integration
* low runtime overhead

---

# 2. Architectural Decision

Office is NOT built around one universal editor engine.

The permanent architecture is:

```text
                     org.appmage.Office
                            │
                    Office Workspace
                            │
       ┌────────────────────┼────────────────────┐
       │                    │                    │
       ▼                    ▼                    ▼
     Writer              Spreadsheet          Slides
       │                    │                    │
 Casual Docs /          Univer Sheets       Univer Slides
 ProseMirror             0.25.x              + PPTX layer
 OOXML model
       │
       └────────────────────┬────────────────────┘
                            │
                            ▼
                           PDF
                            │
                         PDF.js
                       + PDF tools
```

Every engine implements the same AppMageOS-facing contract.

The Office shell never needs to understand the internal representation of Word, Sheets, Slides or PDF.

---

# 3. Research-Validated Engine Choices

## Writer

Use the current open-source Casual Docs / `docx-editor` lineage.

Architecture:

```text
DOCX
 ↓
OOXML parser
 ↓
document model
 ↓
ProseMirror
 ↓
paginated layout painter
 ↓
OOXML serializer
 ↓
DOCX
```

This differs fundamentally from the existing AppMage implementation:

```text
DOCX
 ↓
Mammoth
 ↓
HTML
 ↓
Univer
 ↓
custom DOCX reconstruction
```

The current path is inherently lossy and MUST be retired.

Casual Docs preserves OOXML-specific structure and currently handles:

* paragraphs/runs
* formatting
* styles
* lists
* tables
* merged cells
* hyperlinks
* footnotes/endnotes
* headers/footers
* sections
* page layout
* images
* drawings
* comments
* tracked changes
* bookmarks
* content controls

It also exposes a browser-side editor suitable for embedding.

Use a pinned vendored source revision rather than depending on the external project remaining API-compatible forever.

---

# 4. Spreadsheet

Use **Univer OSS 0.25.x**, initially pinning all packages to the same tested release.

Do NOT use:

```text
@univerjs/umd 0.4.2
```

again.

Use modular packages.

Univer remains the spreadsheet engine because this is its strongest and most mature surface.

Architecture:

```text
XLSX / ODS / CSV
       ↓
Import Worker
       ↓
IWorkbookData
       ↓
Univer Sheets
       ↓
IWorkbookData
       ↓
Export Worker
       ↓
XLSX / ODS / CSV
```

Parsing/export MUST happen in Web Workers wherever practical.

Never block the Office WebView main JS thread parsing a 20 MB workbook.

---

# 5. Presentation

Use Univer Slides behind an AppMage adapter.

However, never let the rest of Office depend directly on Univer Slides APIs.

Architecture:

```text
PPTX
 ↓
PptxAdapter
 ↓
canonical slide snapshot
 ↓
Univer Slides
 ↓
canonical slide snapshot
 ↓
PptxAdapter / PptxGenJS
 ↓
PPTX
```

The PPTX adapter should follow the proven Casual Slides strategy:

* parse OOXML PresentationML
* map editable portions into `ISlideData`
* retain unsupported/unmapped XML/resources where practical
* write updated editable pieces back
* preserve untouched unsupported content

This is essential.

Do NOT implement:

```text
read some text boxes
→ forget everything else
→ create entirely new PPTX
```

as the long-term round-trip strategy.

---

# 6. PDF

PDF is a fourth engine inside Office.

Use:

```text
PDF.js
```

for:

* rendering
* page navigation
* text selection
* search
* annotations
* forms
* signatures
* printing

Use a structural PDF manipulation layer for:

* rearranging pages
* inserting pages
* removing pages
* extracting pages
* merging documents
* splitting documents

`pdf-lib` may initially provide these structural operations, isolated behind `PdfDocumentService`.

Do NOT use `pdf-lib` to pretend ordinary PDF text is Word-like editable text.

It cannot do that correctly.

---

# 7. Application Boundary

The permanent boundary is:

```text
Office Shell
    │
    ├── Office UI
    ├── tab/session management
    ├── file lifecycle
    ├── command routing
    └── engine routing
            │
            ├── WriterEngineAdapter
            ├── SheetsEngineAdapter
            ├── SlidesEngineAdapter
            └── PdfEngineAdapter
```

No Office shell component may contain code such as:

```javascript
if (mode === 'sheet') {
    univer.doSomething();
}
```

or:

```javascript
if (mode === 'pdf') {
    pdfjs.doSomething();
}
```

That belongs in the engine adapter.

---

# 8. Hard Componentization Rule

The existing pattern used successfully in Mail, Chat and AdvancedAIWorkspace must be followed.

**Every logically independent UI surface MUST have its own component/class.**

Do NOT build another giant `OsOfficeApp.js`.

`OsOfficeApp` becomes an application composition root only.

It should:

* create the workspace
* connect dependencies
* accept startup context
* attach top-level lifecycle
* destroy the workspace

It should NOT:

* render editor toolbars
* manage individual tab DOM
* parse files
* implement save
* print documents
* instantiate Univer directly
* manipulate PDF.js directly
* contain Writer commands
* contain spreadsheet logic

---

# 9. Recommended Client Layout

```text
src/client/components/office/

    OsOfficeApp.js

    core/
        OfficeWorkspaceController.js
        OfficeWorkspaceState.js

        OfficeTabManager.js
        OfficeDocumentSession.js

        OfficeCommandRegistry.js
        OfficeShortcutManager.js

        OfficeEngineRegistry.js
        OfficeResourceManager.js

        OfficeEventCoordinator.js

    shell/
        OfficeWorkspaceView.js
        OfficeHeader.js
        OfficeTabStrip.js
        OfficeTabItem.js

        OfficeHomeView.js
        OfficeRecentFilesView.js
        OfficeTemplateGallery.js

        OfficeMenuBar.js
        OfficeToolbarHost.js
        OfficeStatusBar.js

        OfficeSaveIndicator.js
        OfficeRecoveryBanner.js
        OfficeErrorBanner.js

    writer/
        WriterEngineAdapter.js
        WriterEditorHost.js

        WriterToolbar.js
        WriterFormattingToolbar.js
        WriterInsertToolbar.js

        WriterOutlinePanel.js
        WriterFindPanel.js
        WriterPropertiesPanel.js

        WriterStatusBar.js

    sheets/
        SheetsEngineAdapter.js
        SheetsEditorHost.js

        SheetsToolbar.js
        SheetsFormulaBar.js
        SheetsNameBox.js

        SheetsSidePanel.js
        SheetsFindPanel.js
        SheetsStatusBar.js

    slides/
        SlidesEngineAdapter.js
        SlidesEditorHost.js

        SlidesRibbon.js
        SlidesThumbnailRail.js
        SlidesCanvasHost.js
        SlidesNotesPane.js

        SlidesPropertiesPanel.js
        SlidesFindPanel.js

        PresenterController.js
        PresenterView.js

        SlidesStatusBar.js

    pdf/
        PdfEngineAdapter.js
        PdfEditorHost.js

        PdfToolbar.js
        PdfPageViewport.js

        PdfSidebar.js
        PdfThumbnailPanel.js
        PdfOutlinePanel.js
        PdfSearchPanel.js

        PdfAnnotationToolbar.js
        PdfSignatureDialog.js

        PdfOrganizerView.js
        PdfPropertiesDialog.js

        PdfStatusBar.js

    dialogs/
        OfficeOpenDialog.js
        OfficeSaveAsDialog.js
        OfficeExportDialog.js

        OfficeUnsavedChangesDialog.js
        OfficeExternalChangeDialog.js
        OfficeCompatibilityWarningDialog.js

    shared/
        OfficeZoomControl.js
        OfficeColorPicker.js
        OfficeFontPicker.js
        OfficePageNavigator.js
        OfficeShareMenu.js
```

Names may be aligned to current project conventions, but **the separation itself is mandatory.**

---

# 10. Maximum Responsibility Rule

A component owns one coherent responsibility.

Example:

`OfficeTabStrip`

owns:

```text
tab strip
tab selection
tab ordering
close controls
```

It does NOT own:

```text
file saving
engine creation
document loading
```

`OfficeTabManager` owns tab/session state.

It does NOT render tabs.

---

# 11. Third-Party Framework Isolation

Casual Docs uses React.

AppMageOS does not need to convert the entire Office UI to React.

Instead:

```text
WriterEditorHost
       │
       ▼
React root
       │
       ▼
<DocxEditor>
```

The React tree exists only inside the Writer host element.

`WriterEngineAdapter` controls:

```text
mount
load
save
command execution
snapshot
destroy
```

React must not become a dependency of `OsOfficeApp`.

---

# 12. Engine Interface

All editors implement a common abstract contract.

Conceptually:

```text
OfficeEngineAdapter
-------------------

mount(container, session)

createNew(options)

open(resource)

getCapabilities()

isDirty()

markSaved()

serializeRecoveryState()

restoreRecoveryState()

save()

saveAs(target)

export(format)

print()

undo()
redo()

find(query)

getZoom()
setZoom()

focus()

suspend()
resume()

destroy()
```

Engine-specific methods remain behind additional typed capability interfaces.

---

# 13. Engine Capabilities

Example:

```json
{
  "kind": "writer",

  "editable": true,

  "save": true,
  "saveAs": true,

  "print": true,

  "undo": true,
  "redo": true,

  "find": true,

  "zoom": true,

  "comments": true,

  "trackChanges": true,

  "exportPdf": true,

  "insertImages": true
}
```

PDF might expose:

```json
{
  "kind": "pdf",

  "editable": true,

  "annotations": true,

  "organizePages": true,

  "forms": true,

  "signatures": true,

  "ordinaryTextEditing": false
}
```

The UI derives available actions from capabilities.

---

# 14. Document Session Model

Every open tab corresponds to one:

```text
OfficeDocumentSession
```

Suggested structure:

```json
{
  "id": "uuid",

  "engineKind": "writer",

  "resource": {
    "resourceId": "...",
    "path": "/home/user/Documents/report.docx",
    "displayName": "report.docx",
    "mimeType": "...",
    "extension": "docx"
  },

  "title": "report.docx",

  "dirty": false,
  "loading": false,
  "saving": false,

  "readOnly": false,

  "sourceRevision": {
    "mtime": "...",
    "size": 12345,
    "etag": null
  },

  "recoveryId": "uuid",

  "lastSavedAt": "...",
  "lastModifiedAt": "..."
}
```

The session object contains metadata.

It does NOT contain the entire editor document model.

The engine owns that.

---

# 15. Stable Session IDs

Tabs use AppMage session UUIDs.

Never use file paths as tab IDs.

The same file can be:

* renamed
* moved
* reopened
* stored on cloud storage

without corrupting UI identity.

---

# 16. Workspace UX

Large-window layout:

```text
┌───────────────────────────────────────────────────────────────┐
│ Office      report.docx | budget.xlsx | pitch.pptx | manual.pdf
├───────────────────────────────────────────────────────────────┤
│ File  Edit  View  Insert ...                                 │
├───────────────────────────────────────────────────────────────┤
│                  Engine-specific toolbar                     │
├───────────────────────────────────────────────────────────────┤
│                                                               │
│                      Active editor                            │
│                                                               │
├───────────────────────────────────────────────────────────────┤
│ status                                          zoom 100%     │
└───────────────────────────────────────────────────────────────┘
```

The top-level shell stays visually stable while switching document types.

---

# 17. Tabs

Each tab shows:

```text
icon
filename
dirty indicator
close
```

Examples:

```text
📝 proposal.docx ●
▦ budget.xlsx
▣ pitch.pptx
PDF contract.pdf
```

Use proper AppMage icons, not emoji.

---

# 18. Tab Context Menu

Right-click:

```text
Save
Save As

Close
Close Others
Close Tabs to Right

Reveal in Files
Copy Path

Move to New Window       [future/optional]
```

---

# 19. Opening Existing File Twice

If the same resource is already open:

```text
Files → report.docx
```

must focus the existing tab.

Do not create two independent editing sessions against the same physical file by accident.

Use canonical resource identity.

---

# 20. Office Home

Blank Office launch displays:

```text
Good evening

Create new

Document
Spreadsheet
Presentation

Open
PDF

Recent
────────────────────────

report.docx
budget.xlsx
pitch.pptx
```

The home is a component, not an editor.

---

# 21. Templates

Initial packaged templates:

Writer:

```text
Blank
Report
Letter
Memo
```

Sheets:

```text
Blank
Budget
Expense Tracker
Schedule
```

Slides:

```text
Blank
Simple Presentation
Pitch
```

Templates are ordinary local template resources.

No online template dependency.

---

# 22. Writer Architecture

Use an OOXML-preserving document model.

Do NOT retain the current Mammoth conversion path as the canonical editor.

Primary workflow:

```text
DOCX bytes
    ↓
Casual Docs parser
    ↓
preserved document model
    ↓
ProseMirror editing state
    ↓
paginated layout
```

Save:

```text
ProseMirror
    ↓
document model
    ↓
OOXML serializer
    ↓
DOCX
```

---

# 23. Writer 0.2 Required Features

P0:

```text
paragraph text

bold
italic
underline
strikethrough

font family
font size
font color

alignment

line spacing

paragraph spacing

indentation

headings/styles

bullets
numbered lists
multilevel lists

hyperlinks

tables

merged table cells

images

page breaks

headers
footers

page numbers

page size

page margins

portrait/landscape

find/replace

undo/redo

word count

print

PDF export
```

---

# 24. Writer Strongly Desired Features

If inherited cleanly from the chosen editor:

```text
footnotes
endnotes

comments

tracked changes

document outline

multi-column sections

text boxes

bookmarks
```

Do not reimplement these if the engine already supplies them.

Expose them cleanly.

---

# 25. Writer UI

Writer should feel familiar without copying Microsoft's UI exactly.

Suggested top tools:

```text
Home
Insert
Layout
Review
View
```

Home:

```text
font
size

bold
italic
underline
color

alignment
lists
indentation

styles
```

Insert:

```text
image
table
link
page break
header/footer
page number
```

Layout:

```text
margins
orientation
page size
columns
```

Review:

```text
spellcheck
comments
track changes
```

View:

```text
outline
page width
zoom
```

---

# 26. Writer Status Bar

Show:

```text
Page 3 of 12

1,427 words

English

100%
```

Each value should update independently.

Do not rerender the whole footer on cursor changes.

---

# 27. Writer File Formats

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

0.2:

```text
DOCX       Open + Save
ODT        Open + Save, if adopted converter passes tests
TXT        Open + Save
Markdown   Open + Save
```

Do NOT claim:

```text
DOC
```

until a tested binary Word compatibility engine exists.

---

# 28. Spreadsheet Architecture

Use current modular Univer 0.25.x.

Every `@univerjs/*` dependency MUST be exactly version-aligned.

Do not mix:

```text
0.24
0.25
latest
```

packages.

---

# 29. Sheets Worker Architecture

Heavy import/export:

```text
Office WebView
      │
      ▼
SpreadsheetImportWorker
      │
   ExcelJS
      │
      ▼
IWorkbookData
```

and:

```text
IWorkbookData
      │
SpreadsheetExportWorker
      │
      ▼
XLSX
```

ODS/CSV/TSV adapters can use `@e965/xlsx` where appropriate.

This package is Apache-2.0 and is already used successfully for ODS handling in Casual Sheets.

---

# 30. Do Not Duplicate Workbook State

The canonical active workbook lives in Univer.

Do NOT keep:

```text
full workbook JSON in React/AppMage component state
+
full workbook inside Univer
```

simultaneously.

Use references/snapshots only when needed for:

* save
* recovery
* suspension

---

# 31. Sheets Required 0.2 Features

At minimum:

```text
multiple worksheets

cell editing

formulas

formula bar

number formats

font formatting

fills

borders

alignment

merge cells

row/column sizing

hide/unhide

freeze panes

sorting

filtering

find/replace

conditional formatting

data validation

hyperlinks

comments/notes

named ranges where supported

sheet rename

sheet reorder

sheet duplicate

insert/delete rows

insert/delete columns

copy/paste

undo/redo
```

---

# 32. Spreadsheet Compatibility Tests

XLSX test corpus must include:

```text
formulas
multiple worksheets
merged cells
borders
custom number formats

row height
column width

hidden rows
hidden columns

freeze panes

filters
sorting

data validation
conditional formatting

hyperlinks
comments

named ranges

sheet visibility

images

charts where supported
```

No “XLSX complete” label without these tests.

---

# 33. Spreadsheet File Formats

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

0.2:

```text
XLSX        Open + Save
ODS         Open + Save
CSV         Open + Save
TSV         Open + Save
```

Optional:

```text
XLSM
```

ONLY if macros are preserved safely.

Macros MUST NEVER execute.

If preservation cannot be guaranteed, do not register XLSM.

---

# 34. CSV Semantics

Opening CSV creates a single sheet.

Saving a multi-sheet workbook to CSV requires warning:

```text
CSV can contain only one worksheet.

Export active worksheet?
```

Never silently discard additional worksheets.

---

# 35. Slides Architecture

Use:

```text
Univer Slides
+
AppMage Slides adapter
+
PPTX preservation layer
```

Pin Univer version.

Do not expose Univer data structures outside Slides adapter.

---

# 36. PPTX Import

Importer must parse:

```text
ppt/presentation.xml

slides

relationships

slide layouts

masters

themes

media

shapes

text

pictures

groups

tables

hyperlinks
```

as support grows.

Use:

```text
JSZip
+
fast XML parser
```

or equivalent audited dependencies.

Parsing happens in a worker.

---

# 37. Unknown PPTX Content

If an element isn't editable yet:

**do not throw it away.**

Preserve raw underlying PresentationML/resources where feasible.

This includes examples such as:

```text
notes
comments
advanced diagrams
unknown shape properties
unsupported animation definitions
```

The preservation layer must be designed from day one.

---

# 38. Slides 0.2 Editing Goal

Do NOT target PowerPoint parity.

Target:

> familiar, practical presentation editing.

Required:

```text
new presentation

slides

thumbnail rail

add slide
remove slide
duplicate slide

reorder slides

basic layouts

title/content placeholders

text boxes

font formatting

images

basic shapes

fill
border

background

alignment
arrange
bring forward/send back

speaker notes

slideshow

present from current slide

PDF export
PNG export
```

---

# 39. Slide Layout

Main layout:

```text
┌────────────────────────────────────────────────────┐
│ Ribbon                                             │
├───────────────┬──────────────────────────┬─────────┤
│               │                          │         │
│ thumbnails    │      slide canvas        │ props   │
│               │                          │         │
├───────────────┴──────────────────────────┴─────────┤
│ Speaker notes                                      │
└────────────────────────────────────────────────────┘
```

Every area is its own component.

---

# 40. Presenter Mode

Presentation mode must:

* show slide full-screen
* support arrow/page navigation
* Escape exits
* hide editing chrome
* prevent accidental editing

Optional presenter view:

```text
current slide
next slide
speaker notes
timer
```

---

# 41. PDF Engine Architecture

PDF must be an actual Office engine, not an iframe pointing at another application.

Architecture:

```text
PdfEditorHost
      │
      ├── PdfPageViewport
      ├── PdfSidebar
      ├── PdfAnnotationToolbar
      └── PdfOrganizerView
              │
              ▼
            PDF.js
```

Structural mutations go through:

```text
PdfDocumentService
```

---

# 42. PDF 0.2 Required Viewing

```text
open PDF

page rendering

thumbnail sidebar

outline/bookmarks

page number

zoom

fit width

fit page

rotate view

continuous scrolling

single-page mode

text selection

copy text

search

print

password prompt
```

---

# 43. PDF 0.2 Editing

Use current PDF.js annotation editor support for:

```text
highlight

free text

drawing/ink

image/stamp

comments

signature
```

Also support interactive form filling.

---

# 44. PDF Signature

Signature flow:

```text
Add Signature

Type
Draw
Image
```

Allow explicit option:

```text
Remember this signature on this device
```

Saved signatures belong to user-private AppMageOS state.

Do not sync them to arbitrary cloud services automatically.

---

# 45. PDF Page Organizer

`PdfOrganizerView` displays large page thumbnails.

Operations:

```text
drag reorder

rotate page

delete page

duplicate page

insert blank page

insert pages from another PDF

extract selected pages

merge PDF
```

Structural editing can initially use `pdf-lib` behind a strict adapter.

---

# 46. PDF Limitation — Existing Text

Ordinary existing PDF page text is NOT directly editable in 0.2.

Do not show:

```text
Edit Text
```

and fake it with overlays.

PDF.js/pdf-lib cannot reliably transform arbitrary existing PDF text flows.

Instead offer:

```text
Add Text
```

as annotation/content addition.

Future advanced PDF content editing is separate R&D.

---

# 47. PDF Encryption

PDF.js may display password-protected PDFs.

`pdf-lib` does not safely modify encrypted PDFs.

Therefore:

```text
Encrypted PDF
     ↓
Viewer works
     ↓
structural editing disabled
```

Display:

> This protected PDF can be viewed, but page editing is unavailable.

Do not bypass encryption with `ignoreEncryption`.

---

# 48. PDF JavaScript

PDF-embedded JavaScript MUST NOT execute.

Disable scripting features in PDF.js.

AppMageOS Office is a document viewer, not a PDF script runtime.

---

# 49. File Format Registry

Replace giant extension conditionals with:

```text
OfficeFormatRegistry
```

Each adapter declares:

```json
{
  "extension": "docx",
  "mimeTypes": ["..."],

  "engine": "writer",

  "canOpen": true,
  "canSave": true,

  "canExport": true,

  "fidelity": "native",

  "priority": 100
}
```

---

# 50. Format Adapter Interface

Conceptually:

```text
OfficeFormatAdapter
-------------------

detect(resource)

validate(resource)

import(resource)

export(session, target)

getCompatibilityWarnings()

getCapabilities()
```

---

# 51. Recommended Format Adapters

```text
DocxFormatAdapter
OdtFormatAdapter
TextFormatAdapter
MarkdownFormatAdapter

XlsxFormatAdapter
OdsFormatAdapter
CsvFormatAdapter
TsvFormatAdapter

PptxFormatAdapter

PdfFormatAdapter
```

---

# 52. MIME Registration

For 0.2, desktop associations MUST reflect actual tested support.

Recommended:

```text
DOCX
ODT
TXT
MD

XLSX
ODS
CSV
TSV

PPTX

PDF
```

Remove until supported:

```text
DOC
XLS
PPT
ODP
```

Do not advertise formats that produce an error after double-click.

---

# 53. OfficeRpc Must Become Thin

Current architecture places conversion logic directly in `OfficeRpc`.

That must stop.

`OfficeRpc` should contain only:

```text
schema validation
authorization/session validation
service delegation
response shaping
```

No Mammoth conversion.

No Excel loops.

No PptxGenJS rendering.

---

# 54. Backend Structure

Recommended:

```text
src/server/services/office/

    OfficeService.js

    OfficeFileService.js
    OfficeFormatRegistry.js

    OfficeRecoveryService.js
    OfficeRecentFilesService.js

    OfficePackageGuard.js

    OfficeResourceService.js
    OfficeThumbnailService.js

    formats/
        DocxFormatAdapter.js
        OdtFormatAdapter.js

        XlsxFormatAdapter.js
        OdsFormatAdapter.js

        CsvFormatAdapter.js

        PptxFormatAdapter.js

        PdfFormatAdapter.js

    workers/
        OfficeWorkerManager.js
```

Existing project conventions may alter paths, but responsibilities remain separated.

---

# 55. OfficeService

Owns application-level operations:

```text
openResource

createDocument

saveSession

saveAs

export

close

getRecentFiles

getRecoverySessions
```

It coordinates services.

It does not parse formats itself.

---

# 56. OfficeFileService

Owns:

```text
read file metadata

open/read bytes

safe writing

rename

stat/revision checking

file existence

temporary output

atomic replacement
```

No editor logic.

---

# 57. Large Binary Transfer

Do not Base64 multi-megabyte Office files inside JSON RPC messages if avoidable.

Use the existing AppMage binary/resource transport facility.

If none exists, implement:

```text
opaque resource handle
+
authenticated local streaming endpoint
```

Example:

```text
resource://office/<uuid>
```

or existing equivalent.

The browser frontend receives an opaque handle, never arbitrary filesystem access.

---

# 58. Filesystem Security

The frontend must not be able to request:

```text
/etc/shadow
/home/other-user/...
```

because it supplied a path.

Only files selected through:

* Files app launch context
* AppMage file picker
* validated existing document session
```

may be opened.

---

# 59. Safe Save

Never:

```text
truncate original
write new bytes
```

directly.

For normal local storage:

```text
serialize
    ↓
write temporary file in target directory
    ↓
flush
    ↓
validate output
    ↓
atomic rename/replace
```

A failed save must leave the previous file intact.

---

# 60. Preserve Permissions

Replacing an existing document should preserve appropriate:

```text
mode
ownership
```

where possible.

Do not unexpectedly turn a private document world-readable.

---

# 61. Cloud / Mounted Storage

AppMageOS already supports cloud storage/drives.

Office should treat Files resources abstractly.

If the opened resource is backed by:

```text
local disk
cloud mount
remote object provider
```

the editor UX remains identical.

The Files/resource layer owns provider-specific save semantics.

Office must not contain:

```javascript
if (googleDrive) ...
if (s3) ...
```

---

# 62. External File Change Detection

Record source revision on open/save:

```text
mtime
size
inode/resource revision
etag if available
```

Before overwriting dirty content:

```text
current revision != loaded revision
```

means potential external change.

Show:

```text
report.docx changed outside Office.

Reload
Save a Copy
Overwrite
```

Never silently destroy someone else's update.

---

# 63. Autosave vs Recovery

Not built in 0.3.1: Office keeps no recovery copy (see the note at the top).

These are separate concepts.

For 0.2:

**Recovery autosave is mandatory.**

Automatic writing back to the source file may remain optional.

Every dirty document periodically creates a recovery snapshot.

---

# 64. Recovery Directory

Suggested:

```text
~/.local/state/appmage/office/recovery/
```

Each session:

```text
<uuid>/
    metadata.json
    snapshot
    preview.png        optional
```

Permissions:

```text
0700 directory
0600 files
```

---

# 65. Recovery Metadata

```json
{
  "sessionId": "...",

  "engineKind": "writer",

  "sourceResource": "...",

  "displayName": "report.docx",

  "sourceRevision": {},

  "createdAt": "...",
  "updatedAt": "...",

  "dirty": true
}
```

---

# 66. Recovery Frequency

Recommended:

```text
after ~2 seconds idle following modification
```

with maximum checkpoint interval around:

```text
15 seconds
```

Do not write every keystroke.

---

# 67. Recovery Must Be Engine-Native

Writer saves its editor/document recovery snapshot.

Sheets saves `IWorkbookData`.

Slides saves slide snapshot + preserved resources.

PDF saves annotation/page-operation state or safe modified bytes.

Do not convert everything into a generic Office JSON model.

---

# 68. Recovery Startup

On Office launch:

```text
Recovered documents
```

if unsaved sessions exist.

Example:

```text
Quarterly Report
Unsaved changes · 18 minutes ago

[Recover]
[Discard]
```

---

# 69. Successful Save

After source save succeeds:

```text
source revision updated
dirty false
recovery checkpoint updated/cleared
```

Do not clear recovery before successful durable file replacement.

---

# 70. Unsaved Close

Closing dirty tab:

```text
Save changes to report.docx?

Save
Don't Save
Cancel
```

Do not terminate engine before choice completes.

---

# 71. Save Semantics

`Ctrl+S`

Existing source:

```text
save in original format
```

Untitled:

```text
Save As
```

`Ctrl+Shift+S`:

```text
Save As
```

Export is separate.

---

# 72. Export Semantics

Example Writer:

```text
Export

PDF
DOCX
ODT
TXT
```

Spreadsheet:

```text
XLSX
ODS
CSV
PDF
```

Slides:

```text
PPTX
PDF
PNG images
```

PDF:

```text
Save Copy
```

---

# 73. Compatibility Warnings

Only warn when data may actually be lost.

Example:

```text
CSV supports one worksheet only.

Only the active sheet will be exported.
```

Avoid generic scary warnings on every save.

---

# 74. Command Architecture

Use:

```text
OfficeCommandRegistry
```

Commands:

```text
office.new
office.open

office.save
office.saveAs
office.export

office.print

office.undo
office.redo

office.find

office.zoomIn
office.zoomOut
office.zoomReset
```

Engine-specific commands register dynamically.

---

# 75. Keyboard Handling

`OfficeShortcutManager` converts keyboard events into commands.

It does not perform actions itself.

Example:

```text
Ctrl+S
   ↓
office.save
   ↓
active engine adapter
```

---

# 76. Core Shortcuts

```text
Ctrl+N         New
Ctrl+O         Open

Ctrl+S         Save
Ctrl+Shift+S   Save As

Ctrl+P         Print

Ctrl+Z         Undo
Ctrl+Shift+Z   Redo

Ctrl+F         Find

Ctrl+W         Close Tab
```

Engine-specific keyboard shortcuts may override only where appropriate.

---

# 77. Menus

Menus are capability-driven.

Example PDF does not display:

```text
Insert Table
```

Writer does not display:

```text
Formula Bar
```

The common shell asks the active adapter for menu contributions.

---

# 78. Toolbar Host

`OfficeToolbarHost` does not know how to render Writer/Sheets/Slides tools.

It mounts:

```text
WriterToolbar
SheetsToolbar
SlidesRibbon
PdfToolbar
```

according to active session.

---

# 79. Status Bar Host

Same:

```text
WriterStatusBar
SheetsStatusBar
SlidesStatusBar
PdfStatusBar
```

No 500-line conditional footer.

---

# 80. Engine Lifecycle

When tab opens:

```text
create session
    ↓
load engine bundle lazily
    ↓
mount adapter
    ↓
open document
```

Libraries not required for the selected document type must remain unloaded.

Opening a PDF must not load Univer.

Opening a DOCX must not load PDF.js.

---

# 81. Lazy Bundles

Separate chunks:

```text
office-core

writer-engine
sheets-engine
slides-engine
pdf-engine
```

This is mandatory for startup performance.

---

# 82. Memory Management

Introduce:

```text
OfficeResourceManager
```

Track active editor instances.

Basic policy:

* active tab always mounted
* recently active tabs may remain warm
* inactive heavy tabs may be suspended under memory pressure
* suspended session retains recovery/editor snapshot
* reopening restores it

Do not discard dirty data to reclaim memory.

---

# 83. Engine Suspension

Contract:

```text
snapshot
    ↓
unmount rendering engine
    ↓
preserve session
```

Resume:

```text
remount
    ↓
restore snapshot
```

Implement only after core functionality works if necessary, but keep contract now.

---

# 84. Worker Usage

Use dedicated workers for:

```text
XLSX parsing
XLSX export

ODS parsing/export

PPTX parsing
PPTX serialization preparation

PDF.js rendering worker

heavy previews/thumbnails where practical
```

Never put multi-megabyte XML parsing synchronously inside UI event handlers.

---

# 85. Global Task Runner

Routine editing/saving does NOT appear there.

Use existing Global Task Runner for genuinely long operations:

```text
Opening 120 MB workbook

Exporting 300-page PDF

Importing large PPTX

Merging 800-page PDF
```

---

# 86. Task Progress

Engine workers report:

```text
phase
progress
cancelability
```

Example:

```text
Opening budget.xlsx

Reading workbook...
74%
```

User may keep using other Office tabs when feasible.

---

# 87. File Open UX

Opening supported resource from Files should not show Office Home first.

It opens directly into editor.

Flow:

```text
Files
  ↓
double click
  ↓
Office existing instance
  ↓
new tab
  ↓
document
```

---

# 88. Drag and Drop

Dropping supported file over Office:

```text
Open report.docx?
```

or directly open when clearly intended.

Dropping an image onto a Writer/Slides canvas inserts it.

These intents must be distinguished.

---

# 89. Recent Files

Use:

```text
OfficeRecentFilesService
```

Store only metadata:

```text
resource identity
display name
type
last opened
pin state
```

Do not store document contents.

---

# 90. Missing Recent File

If resource disappeared:

```text
File no longer exists
```

offer:

```text
Remove from Recent
```

Do not throw stack traces.

---

# 91. Files Integration

Office tab context menu:

```text
Reveal in Files
```

calls existing Files service.

Do not implement a mini file browser.

---

# 92. Mail Integration

Office attachments opened from Mail should support:

```text
Open
```

as a temporary/read-only resource.

Editing then offers:

```text
Save a Copy
```

unless attachment already exists as normal Files resource.

Do not mutate Mail attachment storage behind Mail's back.

---

# 93. Chat Integration

Future/0.2 if Share contract already exists:

```text
File → Share → Chat
```

passes the saved file resource to the existing OS Share flow.

Do not embed Chat APIs in Office.

---

# 94. Sharing

Generic:

```text
Share
    Mail
    Chat
    Copy
```

uses an OS-level sharing contract.

Office supplies:

```text
resource
mime type
display name
```

---

# 95. Printing Architecture

Retire the current idea that every format should be reconstructed into simplistic HTML by one generic Office class.

Each engine owns printing.

Writer:

```text
paginated Writer renderer
```

Sheets:

```text
sheet print/page-layout service
```

Slides:

```text
slide print/export pipeline
```

PDF:

```text
PDF.js
```

The shell only calls:

```text
activeAdapter.print()
```

---

# 96. Print Preview

Where practical:

```text
File → Print
```

shows page preview and:

```text
orientation
paper size
margins

page range

scale
```

before invoking native print dialog.

---

# 97. Export PDF

Every supported engine can eventually expose:

```text
exportPdf()
```

but implementation remains engine-specific.

Do not create one “convert everything to HTML and print it” engine.

---

# 98. Package Security

DOCX/XLSX/PPTX/ODT/ODS are ZIP-based container formats.

Treat them as hostile.

Before processing:

```text
OfficePackageGuard
```

checks:

* maximum file size
* maximum ZIP entries
* maximum decompressed size
* maximum compression ratio
* path traversal
* duplicate dangerous entries
* recursive package abuse
* XML size
* entity expansion behavior

Reject ZIP bombs.

---

# 99. XML Security

Parsers must disable unsafe external entities.

OOXML relationships pointing to remote content must not automatically cause network fetches.

---

# 100. External Images

A DOCX can reference externally hosted content.

Do not silently fetch it.

Show controlled placeholder or require user action.

This avoids tracking/privacy leakage.

---

# 101. Macros

Office 0.2 MUST NOT execute:

```text
VBA
Office macros
embedded scripts
```

under any circumstance.

If macro-enabled formats are later supported:

```text
macro content may be preserved
```

but never executed.

---

# 102. Embedded Objects

OLE/embedded executables must never launch automatically.

Represent unsupported objects as:

```text
Embedded object
[Open externally]
```

only if safe handling exists.

---

# 103. Hyperlinks

All document hyperlinks are untrusted.

Open through AppMageOS Browser broker.

Reject/handle safely:

```text
javascript:
data:
file:
```

according to OS URL policy.

---

# 104. Images

Imported images:

* validate MIME
* size-bound decode
* reject malformed content
* use safe rendering path

SVG must not gain script access to Office page.

---

# 105. PDF Security

PDF settings:

```text
disable embedded scripting
disable arbitrary external launches
safe URL broker
bounded rendering resources
worker isolation
```

---

# 106. Privacy

No Office document contents leave the machine merely because Office opens them.

No:

```text
analytics
telemetry
remote converter
cloud office server
```

required.

This is a core product characteristic.

---

# 107. Dependency Policy

Every third-party engine is:

```text
version pinned
lockfile pinned
license recorded
SBOM-visible
```

No CDN.

No remote runtime loading.

---

# 108. Third-Party Source Strategy

Recommended:

```text
third_party/
    casual-docs/
```

or equivalent package/vendor structure.

Pin a tested commit/tag.

Retain required MIT/Apache attribution.

Do not track another project's `main` branch at runtime.

---

# 109. Univer Version

Start with:

```text
0.25.1
```

or the latest 0.25.x version proven by integration tests.

Do NOT jump to Univer 1.0 beta for AppMageOS 0.2.

Upgrade deliberately later.

---

# 110. Univer Integration Mode

Use **Plugin Mode**, not old UMD bundle.

Reason:

AppMageOS requires:

```text
strict package control
lazy loading
custom UI
custom runtime composition
memory lifecycle
```

which aligns with plugin-mode use.

---

# 111. Intl.Segmenter

At editor initialization:

```javascript
if (!Intl.Segmenter) {
    load bundled polyfill
}
```

No CDN.

AppMage's current WebKit should support it, but use feature detection.

---

# 112. PDF.js Version

Use current pinned `pdfjs-dist` 6.x after AppMageOS WebKit smoke tests.

If any unsupported modern syntax/runtime issue appears:

use PDF.js's supplied legacy build.

Do not downgrade the entire application blindly.

---

# 113. Native WebKit Validation Gate

Before integrating deeply, run four isolated smoke pages inside AppMageOS WebKitGTK:

```text
Casual Docs editor

Univer Sheets

Univer Slides

PDF.js viewer/editor
```

Verify:

```text
load
typing
selection
clipboard
keyboard shortcuts
canvas rendering
worker support
file round-trip
printing
```

This should be Phase 0 and take hours, not days.

---

# 114. Why This Is Low Risk on WebKitGTK

The chosen document + spreadsheet combination is already shipped by Casual Office inside a Linux Tauri system-WebView application whose Linux runtime uses WebKitGTK.

Therefore the fundamental runtime path has real precedent.

Still perform the AppMage-specific smoke test because:

```text
their WebKit build != our WebKit build
their CSS/runtime != ours
```

---

# 115. Accessibility

Office must support:

```text
keyboard-only operation
visible focus state
accessible toolbar labels
menu keyboard navigation
screen reader labels where engine permits
```

Engine canvas accessibility limitations must be documented honestly.

---

# 116. Themes

Use AppMageOS theme variables.

Do not hardcode separate full Office themes.

Adapters translate AppMage theme tokens into engine theme/config.

Switching light/dark should not reconstruct the entire document if avoidable.

---

# 117. Error Boundary

Each engine host gets its own error boundary.

If Slides crashes:

```text
presentation tab fails
```

not:

```text
all Office tabs destroyed
```

Display:

```text
This presentation editor encountered a problem.

[Reload Tab]
[Recover]
```

---

# 118. Engine Error Isolation

A failing PDF should not destroy Writer instances.

A bad XLSX should not prevent Office opening another file.

Per-session errors are mandatory.

---

# 119. Logging

Log structured events:

```text
engine
session id
operation
duration
failure code
```

Never log full document text/content.

---

# 120. Performance Metrics

Development instrumentation should measure:

```text
Office cold startup

engine bundle load

document parse

time-to-first-render

save serialization time

memory per active tab
```

Do not optimize based only on subjective feel.

---

# 121. User Performance Targets

Reasonable 0.2 goals:

Blank Office:

```text
interactive rapidly
```

New blank Writer/Sheet:

```text
editor ready without noticeable long stall
```

Normal 1–5 MB file:

```text
visible within a few seconds
```

Large files:

```text
progressive UX / task progress
```

Exact numerical gates should be established after baseline measurement on the Dev VM.

---

# 122. Targeted DOM Updates

Follow the browser performance lesson:

**Never rerender the complete Office shell because one field changes.**

Examples:

dirty state changes:

```text
update tab dirty marker
```

not:

```text
render all tabs
```

save status:

```text
patch OfficeSaveIndicator
```

not full workspace.

---

# 123. Events

Use structured events:

```text
office:session-opened
office:session-closed

office:active-session-changed

office:dirty-changed

office:save-started
office:save-completed
office:save-failed

office:external-change

office:recovery-created

office:engine-error
```

Subscribers update only relevant components.

---

# 124. Backend RPC Surface

Recommended:

```text
OfficeRpc.openResource

OfficeRpc.createResource

OfficeRpc.getResourceMetadata

OfficeRpc.saveResource
OfficeRpc.saveResourceAs

OfficeRpc.getRecentFiles

OfficeRpc.listRecoverySessions
OfficeRpc.getRecoverySession
OfficeRpc.deleteRecoverySession

OfficeRpc.registerRecoverySnapshot

OfficeRpc.checkExternalRevision

OfficeRpc.getFormatCapabilities
```

Format-specific large conversions may use dedicated worker/resource paths rather than huge RPC JSON payloads.

---

# 125. File Detection

Do not trust extension alone.

Use:

```text
extension
MIME
magic/container inspection
```

Example:

A file named:

```text
document.docx
```

that is actually an executable/invalid ZIP should be rejected.

---

# 126. Source-of-Truth Rule

There is no single universal Office internal model.

Each engine owns its strongest model.

```text
Writer → OOXML-aware document model

Sheets → IWorkbookData / Univer

Slides → ISlideData + preservation envelope

PDF → PDF bytes + PDF.js annotation state
```

This is intentional.

Do not force all formats into one AppMage JSON schema.

---

# 127. No Proprietary User Format Required

AppMageOS 0.2 does not need:

```text
.amdoc
.amsheet
.amslide
```

as visible formats.

The user's real files remain canonical interchange resources.

Recovery snapshots may use internal formats.

---

# 128. Native New Documents

New Writer:

initial engine-native empty document.

New Spreadsheet:

empty workbook.

New Presentation:

empty slide deck.

Until first Save, they are to be kept in recovery storage (not built in 0.3.1).

---

# 129. Search

Office Home search:

```text
recent filename search
```

Inside editor:

engine-specific content search.

Global AppMageOS search integration can later index filenames and optionally safe extracted metadata.

Do not create an uncontrolled full-document indexing project for 0.2.

---

# 130. AppMageOS Backup Integration

Office recovery state is important per-user application state and should be eligible for existing backup policy.

Actual documents live in Files/cloud storage and are handled by those systems.

Office should not create a second backup implementation.

---

# 131. Notifications

Routine saves:

no notification.

Errors:

```text
Could not save budget.xlsx.
Your changes are preserved locally.
```

Background long export complete:

```text
Presentation exported
pitch.pdf
```

Use normal AppMageOS NotificationService.

---

# 132. OS Share Integration

Office should implement generic:

```text
share current document
share exported PDF
```

through existing OS sharing facilities.

Never couple directly to Mail/Chat provider implementations.

---

# 133. `os-cfg` Future Contract

Later:

```text
os-cfg office open <resource>

os-cfg office recent

os-cfg office convert <source> --to pdf

os-cfg office export <session> ...
```

Editing arbitrary document internals through agent commands is future work.

Do not delay Office 0.2 for it.

---

# 134. Collaboration

Explicitly NOT required for 0.2.

The chosen engines already have paths toward Yjs/CRDT collaboration.

Do not integrate collaboration infrastructure now.

No:

```text
Hocuspocus server
Redis
rooms
sharing backend
```

for initial Office.

AppMageOS 0.2 target is excellent local-first editing.

---

# 135. Migration From Current Office

Do not modify the current giant app endlessly.

Migration plan:

### Phase 0 — Preserve

Tag current implementation.

Keep it available for comparison/tests.

---

### Phase 1 — Create modular shell

Refactor:

```text
OsOfficeApp
```

into:

```text
composition root
+
OfficeWorkspaceController
+
OfficeTabManager
+
shell components
```

without yet replacing all engines.

---

### Phase 2 — Writer Replacement

Remove:

```text
Mammoth → HTML → Univer Docs
```

Implement:

```text
WriterEngineAdapter
+
Casual Docs
```

Validate DOCX round-trip.

Only after Writer passes, remove old Writer converter.

---

### Phase 3 — Sheets Replacement/Upgrade

Remove UMD 0.4.2.

Install modular Univer 0.25.x.

Implement:

```text
SheetsEngineAdapter
+
workers
```

Port and improve current ExcelJS mappings.

---

### Phase 4 — PDF

Add:

```text
PdfEngineAdapter
```

with viewing first.

Then:

```text
annotations
forms
signature
page organization
```

PDF is comparatively isolated and should not destabilize Office.

---

### Phase 5 — Slides

Replace existing skeleton with:

```text
SlidesEngineAdapter
+
modern Univer Slides
+
proper PPTX adapter
```

Use the preservation approach.

---

### Phase 6 — Recovery

Do NOT wait until the end if possible.

Crash recovery should exist before heavy compatibility testing.

---

### Phase 7 — OS Integration

Connect:

```text
Files
Cloud storage
Recent
Share
Notifications
Task Runner
Backup
```

through existing service contracts.

---

# 136. Development Priority for AppMageOS 0.2

Exact order:

```text
1. WebKit smoke-test chosen engines

2. Modular Office shell

3. Writer
   DOCX open/save

4. Spreadsheet
   XLSX open/save

5. Crash recovery

6. PDF viewer
   + annotations/forms/signatures

7. Presentation editor
   + PPTX practical round-trip

8. ODT / ODS / CSV / TXT / MD

9. Print/export

10. OS integration polish

11. compatibility corpus

12. performance pass
```

---

# 137. Writer Acceptance Tests

Required corpus:

```text
simple paragraphs

multi-font document

headings

nested lists

tables

merged tables

images

headers/footers

page numbers

page breaks

sections

hyperlinks

footnotes

comments

tracked changes

RTL/multilingual document
```

For each:

```text
open
render
edit
save
reopen
compare
```

---

# 138. XLSX Acceptance Tests

Required:

```text
simple values

formulas

styles

merged cells

multi-sheet

row/column dimensions

filters

freeze panes

data validation

conditional formatting

comments

hyperlinks

named ranges

images

large workbook
```

Same:

```text
open
edit
save
reopen
```

---

# 139. PPTX Acceptance Tests

Required:

```text
title slide

multi-slide deck

themes

layouts

text boxes

images

shapes

groups

tables

backgrounds

speaker notes

hyperlinks

unsupported object preservation
```

No claim of high fidelity until these pass.

---

# 140. PDF Acceptance Tests

Test:

```text
normal PDF

100+ page PDF

scanned/image PDF

forms

existing annotations

password protected

multilingual text

signatures

highlight

free text

ink

image stamp

page reorder

merge/split
```

---

# 141. Crash Recovery Tests

For every engine:

```text
make edits
kill WebProcess
restart Office
recover

make edits
kill user server
restart
recover

make edits
reboot
recover
```

No editor is “usable” until this works.

---

# 142. Save Failure Tests

Simulate:

```text
disk full

read-only file

permission failure

removed drive

cloud disconnect

external file modification
```

Expected:

```text
user changes remain preserved
clear actionable error
```

Never lose edits because output write failed.

---

# 143. Multi-Tab Tests

Open simultaneously:

```text
DOCX
XLSX
PPTX
PDF
```

Switch repeatedly.

Verify:

* correct toolbars
* dirty states independent
* shortcuts target active document
* save targets correct file
* no cross-engine state leak
* closing one doesn't destroy others

---

# 144. Unsupported Format UX

Opening `.doc`:

```text
This Word 97–2003 format is not supported yet.

[Open With Another App]
[Cancel]
```

Not:

```text
Something went wrong.
```

---

# 145. Definition of “Usable Office 0.2”

Office is ready when a normal user can reasonably:

### Writer

write a report/letter/document and exchange DOCX with ordinary Office users.

### Sheets

create/edit a typical business spreadsheet and exchange XLSX.

### Slides

create/edit a normal presentation and exchange practical PPTX files with documented limitations.

### PDF

view, search, print, annotate, sign, fill forms and organize ordinary PDFs.

And all four support:

```text
safe open
save
save as
close
recovery
recent files
native Files integration
offline use
```

---

# 146. Explicit Anti-Patterns

Implementations MUST NOT do any of the following.

### ❌ Giant OsOfficeApp

No component containing Writer + Sheets + Slides + PDF logic.

### ❌ Giant OfficeRpc

No backend RPC class containing every conversion.

### ❌ Univer for everything

Univer is the spreadsheet engine and provisional Slides engine.

It is not the Office architecture.

### ❌ Mammoth as Writer persistence

Remove lossy HTML round-trip.

### ❌ Provider/server dependency

No remote document conversion.

### ❌ Base64 giant files over normal JSON RPC

Use proper local resource/binary transfer.

### ❌ Main-thread XLSX/PPTX parsing

Use workers.

### ❌ One generic print implementation

Engines print according to their own document models.

### ❌ Advertise unsupported MIME types

Desktop associations reflect reality.

### ❌ Macro execution

Never.

### ❌ Arbitrary PDF JavaScript

Never.

### ❌ Custom file browser

Use Files/resource picker.

### ❌ Custom cloud provider logic

Use existing Files/cloud abstraction.

### ❌ Separate recovery model in each random component

Use OfficeRecoveryService with engine-specific snapshots.

### ❌ Full DOM rerenders for tiny state changes

Use targeted updates.

### ❌ Reimplement upstream editor features unnecessarily

Use the engine's tested capabilities.

---

# 147. Final Architecture

```text
                           AppMageOS
                               │
                Files / Cloud / Launcher / Share
                               │
                               ▼
                       org.appmage.Office
                               │
                     OfficeWorkspaceController
                               │
          ┌────────────────────┼─────────────────────┐
          │                    │                     │
   OfficeTabManager      Command Registry      Resource Manager
          │
          ▼
    Document Sessions
          │
          ├──────────────────────────────────────────────┐
          │                     │                        │
          ▼                     ▼                        ▼
 WriterEngineAdapter      SheetsEngineAdapter     SlidesEngineAdapter
          │                     │                        │
          ▼                     ▼                        ▼
 Casual Docs             Univer Sheets             Univer Slides
 ProseMirror                0.25.x                + PPTX preservation
          │                     │                        │
          └─────────────────────┼────────────────────────┘
                                │
                                ▼
                       PdfEngineAdapter
                                │
                              PDF.js
                       + structural tools

                                │
                                ▼
                         Office Services
                                │
           ┌────────────────────┼──────────────────┐
           ▼                    ▼                  ▼
     OfficeFileService   RecoveryService   FormatRegistry
           │
           ▼
      AppMageOS Files
           │
      ┌────┴────────────┐
      ▼                 ▼
 Local Storage     Cloud / Drives
```

The Office shell owns the **experience**.

Each engine owns its **document semantics**.

The Files layer owns **storage**.

Recovery owns **user safety**.

Format adapters own **compatibility**.

No layer assumes responsibilities belonging to another layer.

---

# 148. Architectural Principle to Preserve Forever

AppMageOS Office should never again be described internally as:

> “the Univer app.”

It is:

> **AppMageOS's unified productivity workspace, composed from the strongest lightweight open-source engines available for each document domain.**

That gives us freedom to replace:

```text
Writer engine
Slides engine
PDF manipulation layer
```

later without changing:

```text
Office UX
tabs
Files integration
recovery
sharing
save lifecycle
OS contracts
```

That separation is the foundation that makes the Office application maintainable.
