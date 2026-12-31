---
title: AppMageOS Office 0.2 Final Architecture and Componentization
description: Target Office architecture, component ownership, document formats, recovery, PDF and OS integration requirements; not current implementation certification.
guide: architecture
version: 0.2.0
last_updated: 2026-12-24
maturity: planned
---

# AppMageOS Office 0.2

## Final Architecture, UX, Componentization, Formats, Recovery, PDF and OS Integration Specification

> The separate workspace layer (controller, coordinators, `shell/` views, toolbars) and the slides editor described here were
> built but never started, and were removed on 2026-12-23. The current structure is in the app's own development guide.

**Application ID:** `org.appmage.Office`
**Target:** AppMageOS 0.2
**Product class:** Built-in local-first productivity suite
**Runtime:** AppMageOS WebKitGTK application runtime + existing user-server/RPC architecture
**Primary UX:** One Office application window, multiple document tabs
**Internet requirement:** None for normal editing
**Cloud requirement:** None
**Remote conversion:** Forbidden
**Telemetry:** None

---

> **This is a target, not the state of the app.** What Office opens, saves and warns about today is in its
> [usage guide](../../user/apps/office/usage.md) and [development guide](../../user/apps/office/development.md).
> In 0.3.1 Office keeps **no recovery copy** of unsaved work, and the version history of a document covers only the
> time it is open. ODT, DOC, PPTX, PPT and ODP files aren't opened; XLS and ODS files open and are saved only as a new
> XLSX file.

# 1. Product Goal

AppMageOS Office must be a **fully usable everyday office suite**, not an engine demo.

The user should be able to use AppMageOS 0.2 for normal:

* document writing
* spreadsheet work
* presentations
* PDF reading and annotation

without immediately needing LibreOffice or Microsoft Office.

The goal is not perfect feature parity with Microsoft 365.

The goal is:

> A coherent, polished, fast, offline-first productivity workspace with strong modern Office/OpenDocument compatibility and excellent AppMageOS integration.

---

# 2. Core Architecture

Office is one tabbed application composed of specialized engines.

```text
                         org.appmage.Office
                                │
                     OfficeWorkspaceController
                                │
              ┌─────────────────┼──────────────────┐
              │                 │                  │
              ▼                 ▼                  ▼
          Writer            Spreadsheet         Slides
              │                 │                  │
       Casual Docs        Univer Sheets      Univer Slides
        / ProseMirror         0.25.1             0.25.1
              │
              └─────────────────┼──────────────────┐
                                │                  │
                                ▼                  ▼
                              PDF             Format adapters
                                │
                          PDF.js 4.10.38
```

The engines are implementation details.

The user experiences one product:

> **Office**

---

# 3. Hard Architectural Rule — No Monolithic Office Class

The current large `OsOfficeApp` approach must not return.

Implementers must first inspect the architectural/component patterns used in:

* `AdvancedAIWorkspace`
* Mail
* Chat
* other recent AppMageOS modular applications

and follow the same separation philosophy.

`OsOfficeApp` MUST become a thin composition root.

It may:

* initialize dependencies
* create workspace controller
* receive launch context
* mount top-level workspace
* destroy top-level workspace

It MUST NOT contain:

* tab rendering
* file chooser implementation
* Writer toolbar logic
* Sheets logic
* Slides logic
* PDF logic
* format parsing
* printing
* save logic
* dialogs
* recovery logic
* large conditional render methods

---

# 4. Every Logical UI Surface Must Be Its Own Class

This is mandatory.

Do not create:

```text
OsOfficeApp.js
    6,000 lines
```

or:

```text
OfficeToolbar.js
    if writer...
    if sheet...
    if slide...
    if pdf...
```

Instead:

```text
OfficeToolbarHost
    │
    ├── WriterToolbar
    ├── SheetsToolbar
    ├── SlidesToolbar
    └── PdfToolbar
```

The host decides *which component to mount*.

The component itself owns the UX.

The same applies to:

* sidebars
* status bars
* search
* property panels
* dialogs
* engine hosts
* tab items
* home view
* recent files
* recovery UI

---

# 5. Required Client Component Structure

Exact filenames can follow AppMageOS conventions, but responsibilities must remain separated.

```text
components/office/

    OsOfficeApp.js

    core/
        OfficeWorkspaceController.js
        OfficeWorkspaceState.js
        OfficeDocumentSession.js
        OfficeTabManager.js

        OfficeEngineRegistry.js
        OfficeCommandRegistry.js
        OfficeShortcutManager.js

        OfficeFileCoordinator.js
        OfficeDialogCoordinator.js
        OfficeRecoveryCoordinator.js

        OfficeEventCoordinator.js
        OfficeResourceManager.js


    shell/
        OfficeWorkspaceView.js

        OfficeHeader.js

        OfficeTabStrip.js
        OfficeTabItem.js
        OfficeTabContextMenu.js

        OfficeHomeView.js
        OfficeCreatePanel.js
        OfficeRecentFilesPanel.js
        OfficeTemplatesPanel.js

        OfficeMenuBar.js

        OfficeToolbarHost.js
        OfficeSidebarHost.js
        OfficeStatusBarHost.js

        OfficeSaveIndicator.js
        OfficeLoadingOverlay.js
        OfficeRecoveryBanner.js
        OfficeErrorBanner.js


    writer/
        WriterEngineAdapter.js
        WriterEditorHost.js

        WriterToolbar.js
        WriterMenuProvider.js

        WriterOutlinePanel.js
        WriterPropertiesPanel.js

        WriterFindReplacePanel.js

        WriterInsertImageDialog.js
        WriterInsertTableDialog.js
        WriterLinkDialog.js
        WriterPageSetupDialog.js

        WriterStatusBar.js


    sheets/
        SheetsEngineAdapter.js
        SheetsEditorHost.js

        SheetsToolbar.js
        SheetsFormulaBar.js
        SheetsNameBox.js

        SheetsMenuProvider.js

        SheetsPropertiesPanel.js
        SheetsFindReplacePanel.js

        SheetsChartPanel.js
        SheetsDataValidationDialog.js
        SheetsSortDialog.js
        SheetsFormatCellsDialog.js

        SheetsStatusBar.js


    slides/
        SlidesEngineAdapter.js
        SlidesEditorHost.js

        SlidesToolbar.js
        SlidesMenuProvider.js

        SlidesThumbnailRail.js
        SlidesCanvasHost.js
        SlidesNotesPane.js

        SlidesPropertiesPanel.js
        SlidesDesignPanel.js

        SlidesFindReplacePanel.js

        PresenterController.js
        PresenterView.js

        SlidesStatusBar.js


    pdf/
        PdfEngineAdapter.js
        PdfEditorHost.js

        PdfToolbar.js
        PdfMenuProvider.js

        PdfViewport.js

        PdfSidebar.js
        PdfThumbnailPanel.js
        PdfOutlinePanel.js
        PdfSearchPanel.js

        PdfAnnotationToolbar.js
        PdfCommentsPanel.js

        PdfOrganizerView.js

        PdfSignatureDialog.js
        PdfPasswordDialog.js
        PdfPropertiesDialog.js

        PdfStatusBar.js


    dialogs/
        OfficeSaveAsDialog.js
        OfficeExportDialog.js

        OfficeUnsavedChangesDialog.js
        OfficeExternalChangeDialog.js
        OfficeCompatibilityWarningDialog.js
        OfficeSaveFailureDialog.js

        OfficePropertiesDialog.js
```

If any individual class starts owning multiple independent concerns, split it.

---

# 6. Native AppMageOS UX — Mandatory

Office must behave like an AppMageOS application.

Do not fall back to browser primitives.

## Forbidden

Never use:

```javascript
window.alert()
window.confirm()
window.prompt()
```

Never use native browser-style:

```html
<input type="file">
```

as the application's file picker.

Do not use ad-hoc HTML modal implementations when an existing AppMage dialog exists.

Do not use browser `showOpenFilePicker()` directly.

---

# 7. AppMageOS File Chooser — Mandatory

All file selection must use the **existing AppMageOS built-in file chooser/resource picker**.

Implementers must inspect existing applications and reuse the canonical implementation.

Use it for:

* File → Open
* Save As
* Export
* Insert image
* Insert file
* merge PDF
* insert PDF pages
* choose presentation media
* choose spreadsheet import source
* choose signatures from image
* selecting templates

Office must not implement another file browser.

---

# 8. Native Dialogs — Mandatory

All confirmations and prompts use AppMageOS's shared native dialog abstraction backed by the shell/WebKitGTK implementation.

Examples:

```text
Save changes before closing?

Save
Don't Save
Cancel
```

```text
report.docx changed outside Office.

Reload
Save a Copy
Overwrite
```

```text
This workbook contains features that CSV cannot store.

Export Active Sheet
Cancel
```

Use the existing dialog components/services.

Do not duplicate the dialog framework.

---

# 9. Logging — Mandatory

AppMageOS logging infrastructure must be used everywhere.

No new:

```javascript
console.log()
console.warn()
console.error()
console.debug()
```

in application code.

Implementers must inspect how modern AppMage apps obtain and use the existing logger.

Use structured context such as:

```text
component
engine
sessionId
operation
duration
errorCode
```

Never log:

* document bodies
* spreadsheet values
* PDF text
* authentication data
* full user filenames when not necessary

Third-party engine console output should be disabled/configured where their API permits it.

Do NOT globally monkeypatch `console`.

---

# 10. App Launch Model

Office is a shared tabbed application.

If Office is already running:

```text
Files → report.docx
```

must create/focus:

```text
Office
 ├ report.docx
 ├ budget.xlsx
 └ ...
```

not launch another Office process unnecessarily.

Opening the same file twice should focus the existing session.

---

# 11. Tab UX

Each tab contains:

```text
document-type icon

filename/title

dirty indicator

optional save/error status

close button
```

Example:

```text
report.docx ●
budget.xlsx
pitch.pptx
contract.pdf
```

Dirty indication must be subtle but obvious.

---

# 12. Tab Behaviour

Required:

* drag to reorder
* middle-click close if AppMage pattern allows
* right-click context menu
* Ctrl+W close
* Ctrl+Tab next tab
* Ctrl+Shift+Tab previous tab
* preserve tab order
* restore useful session state after restart if enabled

Tab close must consult document dirty state.

---

# 13. Tab Context Menu

Use native/shared context menu implementation.

Actions:

```text
Save

Save As

Close
Close Others
Close Tabs to Right

Reveal in Files

Copy Path

Properties
```

Only valid actions appear.

---

# 14. Office Home

Opening Office without a file shows a polished landing surface.

```text
Office

Create new

[ Document ]
[ Spreadsheet ]
[ Presentation ]

Recent Files

Pinned
```

PDF is primarily opened rather than created.

Optional:

```text
Open PDF
```

quick action.

---

# 15. Recent Files

Recent files must use a dedicated service.

Store:

* resource identity
* display name
* type
* last-opened timestamp
* pin state

Do not store file contents.

Recent item actions:

```text
Open
Pin
Reveal in Files
Remove from Recent
```

---

# 16. Templates

Templates should be local/offline.

Writer:

```text
Blank
Letter
Report
Memo
Resume
```

Sheets:

```text
Blank
Budget
Expense Tracker
Invoice
Schedule
```

Slides:

```text
Blank
Simple
Pitch
Project Update
```

Templates are resources, not hard-coded giant JSON literals in the UI component.

---

# 17. Common Menu Structure

Top-level application menu:

```text
File
Edit
View
Insert
Format
Tools
Help
```

Individual engines contribute relevant entries.

For example:

Spreadsheet may additionally contribute:

```text
Data
```

Slides may expose:

```text
Slide
Presentation
```

Do not display irrelevant commands.

---

# 18. File Menu

Common File menu:

```text
New
    Document
    Spreadsheet
    Presentation

Open...

Recent

Save
Save As...

Export...

Print...

Properties

Close Tab
```

No browser dialogs.

---

# 19. Command Registry

All global actions go through:

```text
OfficeCommandRegistry
```

Examples:

```text
office.new.document

office.new.spreadsheet

office.new.presentation

office.open

office.save
office.saveAs

office.export
office.print

office.undo
office.redo

office.find

office.close
```

Toolbar buttons, menus and keyboard shortcuts trigger commands.

They do not independently implement save/open logic.

---

# 20. Keyboard Shortcuts

Required:

```text
Ctrl+N          New
Ctrl+O          Open

Ctrl+S          Save
Ctrl+Shift+S    Save As

Ctrl+P          Print

Ctrl+Z          Undo
Ctrl+Shift+Z    Redo

Ctrl+F          Find

Ctrl+W          Close Tab

Ctrl+Tab        Next Tab
Ctrl+Shift+Tab  Previous Tab
```

Engine-specific shortcuts remain inside engine command providers.

---

# 21. Engine Contract

Each engine must implement a stable AppMage-facing contract.

Conceptually:

```text
mount()

createNew()

open()

focus()

getCapabilities()

isDirty()

save()

saveAs()

export()

print()

undo()
redo()

find()

getZoom()
setZoom()

createRecoverySnapshot()
restoreRecoverySnapshot()

suspend()
resume()

destroy()
```

Office shell never directly calls:

```text
Univer APIs
ProseMirror internals
PDF.js internals
```

---

# 22. Capability-Driven UI

Example Writer:

```text
editable
print
findReplace
comments
trackChanges
tables
images
headers
footers
```

Example PDF:

```text
editableAnnotations
forms
signature
organizePages

existingTextEditing = false
```

UI derives commands from capabilities.

Never infer features purely from extension.

---

# 23. Writer Engine

Use the tested:

```text
@casualoffice/docs 1.4.2
```

as the Writer editor engine.

This does NOT mean adopting Casual Office Desktop.

Only its Writer engine/component is embedded.

Its current embedded mode is explicitly designed for host applications and can suppress host-owned app chrome while retaining editing menus/toolbar functionality.

---

# 24. Writer Integration Mode

Recommended:

```text
WriterEditorHost
    │
    ▼
React root
    │
    ▼
<DocxEditor chrome="embedded">
```

React remains contained inside Writer.

Do not convert AppMage Office into a React application.

Do not let React own:

* Office tabs
* file dialogs
* AppMage menus
* Office shell
* notifications
* recovery lifecycle

---

# 25. Writer Required 0.2 Features

Writer must support everyday Word-style editing:

```text
paragraphs

headings/styles

font family
font size

bold
italic
underline
strike

font color
highlight

alignment

line spacing
paragraph spacing

indentation

bullets

numbered lists
multilevel lists

tables

merged cells

images

links

page breaks

page margins

page orientation

page size

headers

footers

page numbers

find/replace

spellcheck if stable

undo/redo

word count

print

PDF export
```

---

# 26. Writer Advanced Features

If provided reliably by the engine, expose:

```text
footnotes

endnotes

comments

tracked changes

outline

multi-column sections

bookmarks

text boxes

math/equations
```

Do not reimplement features already correctly supplied upstream.

---

# 27. Writer UI

Writer toolbar should feel familiar and compact.

Logical tabs/groups:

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
highlight

paragraph
alignment
lists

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
page size
orientation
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

# 28. Writer Status Bar

Dedicated component.

Show:

```text
Page 3 of 12

1,427 words

language

zoom
```

Cursor changes should update only relevant status fields.

Never rerender the entire Office shell.

---

# 29. Writer Formats

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

Required:

| Format | Open | Save |
| ------ | ---: | ---: |
| DOCX   |  Yes |  Yes |
| ODT    |  Yes |  Yes |
| TXT    |  Yes |  Yes |
| MD     |  Yes |  Yes |

The engine has a converter for ODT; Office doesn't use it in 0.3.1.

Optional template handling:

```text
DOTX
OTT
```

Open as template/new document rather than overwriting the template by default.

---

# 30. Legacy DOC

Do not claim editable `.doc` support in 0.2 unless a tested high-fidelity conversion path is added.

If Files encounters `.doc` and no adapter passes tests:

show:

> This legacy Word format is not editable in AppMage Office yet.

Do not silently flatten it.

---

# 31. Sheets Engine

Use tested:

```text
Univer 0.25.1
```

modular packages.

All Univer packages must use exactly the same pinned version.

No:

```text
latest
^0.25
mixed 0.24/0.25
```

---

# 32. Required Sheets Plugins

The smoke test demonstrated that Sheets requires the Docs components for editor/formula DI.

The integration must preserve this working plugin registration.

Engine adapter owns the details.

The Office shell does not know or care.

---

# 33. Sheets Required Features

For 0.2:

```text
multiple worksheets

cell editing

formula bar

formula calculation

number formatting

font formatting

fill colors

borders

alignment

wrap text

merged cells

row resize
column resize

insert/delete rows

insert/delete columns

hide/unhide

freeze panes

sorting

filters

find/replace

data validation

conditional formatting

hyperlinks

comments/notes

sheet add
sheet rename
sheet reorder
sheet duplicate

copy/paste

paste special

undo/redo
```

Where the current OSS engine cleanly supports them, also expose:

```text
charts

named ranges

basic pivot functionality
```

Casual Sheets demonstrates that this Univer generation can support a much richer business-spreadsheet surface, including charts, pivots, validation, conditional formatting and dedicated Web Worker import/export.

---

# 34. Sheets Layout

```text
┌───────────────────────────────────────┐
│ SheetsToolbar                         │
├──────────────┬────────────────────────┤
│ Name Box     │ Formula Bar            │
├──────────────┴────────────────────────┤
│                                       │
│             Univer Grid               │
│                                       │
├───────────────────────────────────────┤
│ Sheet Tabs                  Status    │
└───────────────────────────────────────┘
```

Each major area is its own component.

---

# 35. Spreadsheet Workers

Parsing/exporting large workbooks must not block the WebKit main thread.

Workers handle:

```text
XLSX import

XLSX export

ODS import

ODS export

CSV/TSV import
```

Use the patterns validated by current open-source Univer-based implementations, which perform XLSX/ODS/CSV/TSV I/O in Web Workers.

---

# 36. Spreadsheet Formats

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

Required:

| Format | Open | Save |
| ------ | ---: | ---: |
| XLSX   |  Yes |  Yes |
| ODS    |  Yes |  Yes |
| CSV    |  Yes |  Yes |
| TSV    |  Yes |  Yes |

ODS is not written in 0.3.1.

---

# 37. XLS Compatibility

Legacy `.xls` support is feasible through `@e965/xlsx` / SheetJS-compatible tooling.

The underlying parser supports old BIFF Excel formats and ODS alongside modern Excel formats.

For 0.2:

implement:

```text
XLS open
```

and only advertise:

```text
XLS save
```

after round-trip tests pass.

If fidelity is weaker than XLSX:

recommend:

```text
Save As .xlsx
```

without silently changing the original format.

---

# 38. XLSM

If implemented:

* preserve VBA project data
* NEVER execute VBA
* NEVER expose macro execution controls
* warn only if save cannot preserve macro payload

Current open-source Sheets implementations already demonstrate macro passthrough while keeping macros inert.

---

# 39. CSV Behaviour

CSV is a single-sheet format.

If user exports multi-sheet workbook:

native dialog:

```text
CSV supports one worksheet.

Export active worksheet?
```

Never silently discard sheets.

---

# 40. Slides Engine

Use tested:

```text
@univerjs/slides 0.25.1
```

behind:

```text
SlidesEngineAdapter
```

Do not expose Univer data structures to the Office shell.

---

# 41. Slides Must Become a Real Editor

The existing simple slide canvas is not enough.

Required 0.2 capabilities:

```text
create deck

add slide

delete slide

duplicate slide

reorder slides

hide slide

common layouts

text boxes

rich text

images

basic shapes

tables

fill

borders

alignment

arrange objects

bring forward
send backward

background

themes

speaker notes

find/replace

slideshow

present from current slide

PDF export

PNG export
```

---

# 42. Slides UX

```text
┌─────────────────────────────────────────────┐
│ SlidesToolbar                               │
├───────────┬─────────────────────┬───────────┤
│           │                     │           │
│ thumbnail │     Slide Canvas    │ Properties│
│ rail      │                     │ panel     │
│           │                     │           │
├───────────┴─────────────────────┴───────────┤
│ Speaker Notes                               │
└─────────────────────────────────────────────┘
```

Each section independent.

---

# 43. PPTX Format Layer

PPTX must have a real preservation layer.

Do not repeat the existing mistake:

```text
extract text
discard unknown structure
rebuild approximate PPTX
```

The adapter should preserve untouched OOXML package material whenever possible.

A promising current option is `@office-kit/pptx`, which can load existing PPTX files, preserve/re-save the package, edit existing elements and author text/shapes/tables while remaining browser-capable and MIT-licensed. It should receive a small WebKitGTK smoke/round-trip test before becoming the adapter.

---

# 44. PPTX Fidelity Model

When opening:

```text
pitch.pptx
```

the adapter owns:

```text
original OOXML package

editable mapped slide objects

unsupported preserved parts
```

Saving modifies supported sections while leaving unrelated/unsupported material intact whenever possible.

---

# 45. Unsupported PPTX Features

If a deck contains something unsupported:

```text
SmartArt

complex embedded chart

advanced animation

OLE object
```

do not silently delete it.

Preserve the OOXML where possible.

If editing that slide would cause loss, show a subtle compatibility indicator.

---

# 46. ODP Support

ODP is an explicit 0.2 compatibility target, but must be implemented as its own:

```text
OdpFormatAdapter
```

Do not pretend PPTX and ODP are identical.

Current MIT ODF tooling supports ODP package models and round-trip editing.

Required integration gate:

```text
open ODP

render slides correctly

edit text/image/basic shape

save

reopen

verify slide count/layout/content
```

Only after this passes may `org.appmage.Office` register the ODP MIME association.

---

# 47. Presentation Formats

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

Target:

| Format |                    Open |                    Save |
| ------ | ----------------------: | ----------------------: |
| PPTX   |                     Yes |                     Yes |
| ODP    | Yes, after adapter gate | Yes, after adapter gate |
| PPT    |   No editable claim yet |                      No |

Do not register `.ppt` merely to show broken content.

---

# 48. Presenter Mode

Presentation mode is handled by dedicated:

```text
PresenterController
PresenterView
```

Required:

* full-screen
* arrow navigation
* PageUp/PageDown
* Home/End
* Escape exits
* no editing UI

Optional presenter view:

```text
current slide

next slide

notes

elapsed timer
```

---

# 49. PDF Engine

Use the already-passed:

```text
pdfjs-dist 4.10.38
```

for AppMageOS 0.2.

Do not upgrade PDF.js during this implementation unless a blocking issue forces it.

The point of the smoke gate was to establish a known working version.

---

# 50. PDF Viewer Features

Required:

```text
multi-page rendering

thumbnail sidebar

document outline

page navigation

continuous scroll

single page mode

zoom

fit width

fit page

rotate view

text selection

copy

search

print

document properties

password-protected PDF opening
```

---

# 51. PDF Annotation Features

Required where supported by PDF.js:

```text
highlight

free text

ink/drawing

comments

image/stamp

signature

form filling
```

---

# 52. PDF Signature UX

Native AppMage dialog:

```text
Add Signature

Type
Draw
Image
```

Optional:

```text
Remember this signature on this device
```

Saved signature data must remain private user state.

---

# 53. PDF Page Organizer

Dedicated:

```text
PdfOrganizerView
```

with large page thumbnails.

Required:

```text
reorder pages

rotate page

delete page

duplicate page

insert page

insert pages from another PDF

extract pages

merge PDFs

split PDF
```

Use `pdf-lib` or equivalent behind:

```text
PdfDocumentService
```

rather than directly inside UI classes.

---

# 54. PDF Existing Text Editing

Do NOT claim Word-like existing text editing in 0.2.

Allow:

```text
Add Text
```

but not:

```text
Edit arbitrary existing paragraph
```

unless a future engine proves correct reflow/font reconstruction.

This limitation must remain explicit.

---

# 55. PDF Scripting

Embedded PDF JavaScript must not execute.

External actions/URLs go through existing AppMage URL/browser broker.

---

# 56. File Format Registry

Create:

```text
OfficeFormatRegistry
```

No giant:

```javascript
switch(extension)
```

inside `OsOfficeApp`.

Each adapter declares:

```text
extension

MIME

engine

canOpen

canSave

canExport

compatibilityLevel

securityProperties
```

---

# 57. Recommended Adapters

```text
DocxFormatAdapter
OdtFormatAdapter
TextFormatAdapter
MarkdownFormatAdapter

XlsxFormatAdapter
OdsFormatAdapter
XlsFormatAdapter
CsvFormatAdapter
TsvFormatAdapter
XlsmFormatAdapter

PptxFormatAdapter
OdpFormatAdapter

PdfFormatAdapter
```

---

# 58. MIME Registration Rule

Desktop MIME associations MUST be generated from formats that actually pass the compatibility suite.

Do not manually claim:

```text
DOC
PPT
...
```

just because they are Office-like.

If `canOpen === false`, do not register it as Office's default editor.

---

# 59. File Detection

Extension is insufficient.

Use:

```text
extension

declared MIME

magic/container inspection
```

Example:

```text
fake.docx
```

containing an arbitrary binary must not enter OOXML processing blindly.

---

# 60. Office RPC Architecture

Keep a thin:

```text
OfficeRpc
```

because the WebKit client must not gain direct arbitrary filesystem access.

`OfficeRpc` handles:

```text
validation

permission boundary

delegation

response shaping
```

It contains no conversion algorithms.

---

# 61. Backend Service Structure

```text
services/office/

    OfficeService.js

    OfficeFileService.js

    OfficeRecentFilesService.js

    OfficeRecoveryService.js

    OfficeFormatRegistry.js

    OfficePackageGuard.js

    OfficeThumbnailService.js

    OfficeExportService.js

    formats/
        ...

    workers/
        ...
```

Each service owns one responsibility.

---

# 62. OfficeFileService

Only this service handles file lifecycle:

```text
open/read bytes

stat

resource metadata

temporary output

atomic save

rename

revision checking

permission preservation
```

No editor rendering logic.

---

# 63. Built-In File Chooser Contract

`OfficeFileCoordinator` calls the existing AppMage file chooser.

It must supply filter groups such as:

```text
Documents
    DOCX
    ODT
    TXT
    MD

Spreadsheets
    XLSX
    ODS
    XLS
    CSV
    TSV

Presentations
    PPTX
    ODP

PDF
    PDF
```

File chooser UX remains AppMageOS-native.

---

# 64. Safe Save

Never write directly over the original file in-place.

Flow:

```text
serialize

write temporary sibling

flush

validate

atomic replace

update session revision
```

A failed save leaves the last valid original intact.

---

# 65. Save State UI

Dedicated:

```text
OfficeSaveIndicator
```

States:

```text
Saved

Saving…

Unsaved

Save failed
```

Do not use notifications for successful routine saves.

---

# 66. Save Semantics

Existing file:

```text
Ctrl+S
→ original format
→ original file
```

Untitled file:

```text
Ctrl+S
→ native Save As dialog
```

`Ctrl+Shift+S` always:

```text
Save As
```

---

# 67. Export Is Not Save

Example Writer:

```text
Save
→ report.docx

Export
→ PDF / ODT / TXT
```

Slides:

```text
Save
→ pitch.pptx

Export
→ PDF / PNG
```

These concepts must remain separate.

---

# 68. External File Modification

At open/save store:

```text
mtime

size

inode/resource identity

etag/revision if available
```

Before overwriting dirty content, detect external changes.

Native dialog:

```text
This file changed outside Office.

Reload
Save a Copy
Overwrite
Cancel
```

---

# 69. Crash Recovery — P0

Not built in 0.3.1: Office keeps no recovery copy (see the note at the top).

Office is not complete without crash recovery.

Every dirty document gets a recovery snapshot.

Suggested storage:

```text
~/.local/state/appmage/office/recovery/
```

Permissions:

```text
directory 0700
files 0600
```

---

# 70. Recovery Frequency

After edit:

```text
debounce ~2 seconds
```

Maximum dirty checkpoint:

```text
~15 seconds
```

Do not persist every keystroke.

---

# 71. Engine-Specific Recovery

Writer:

```text
OOXML/editor-native state
```

Sheets:

```text
Univer workbook snapshot
```

Slides:

```text
slide model + preservation state
```

PDF:

```text
annotations/page-operation state
```

Do not force everything into one generic JSON format.

---

# 72. Recovery UX

On startup:

```text
Recovered Documents

report.docx
Unsaved changes from 9:16 PM

Recover
Discard
```

Use a proper Office recovery component/native dialog flow.

---

# 73. Dirty Close

Closing dirty tab:

```text
Save changes to report.docx?

Save
Don't Save
Cancel
```

Native/shared dialog.

Never browser `confirm()`.

---

# 74. Save Failure

In 0.3.1 the changes stay in the open document only; the recovery copy named below isn't built.

If filesystem/cloud save fails:

```text
Could not save report.docx.

Your changes are preserved in recovery.

Retry
Save a Copy
Cancel
```

Never lose the current editor state.

---

# 75. Cloud / Remote Drives

Office must treat storage as a resource.

Do not implement:

```text
if GoogleDrive...
if S3...
```

inside Office.

Files/storage abstraction owns cloud semantics.

Office sees:

```text
resource
metadata
revision
read
write
```

---

# 76. File Manager Integration

Required:

```text
double-click supported file
→ open/focus Office tab
```

Tab context menu:

```text
Reveal in Files
```

Opening from Files when Office is already running must reuse the existing Office application.

---

# 77. Drag and Drop

Dragging supported document onto Office Home:

```text
open as tab
```

Dragging image onto Writer:

```text
insert image
```

Dragging image onto Slide:

```text
insert image
```

Intent is context-sensitive.

---

# 78. Mail / Chat Attachments

If an attachment is opened from Mail/Chat:

open as:

```text
temporary/read-only resource
```

Editing should require:

```text
Save a Copy
```

unless the attachment has already been saved to Files.

Office must not mutate Mail/Chat attachment storage directly.

---

# 79. Share Integration

Office exposes generic:

```text
Share
```

through the OS sharing contract.

Potential destinations:

```text
Mail

Chat

Copy
```

Office supplies a saved file/resource.

Office does not call WhatsApp/Mail provider APIs.

---

# 80. Printing

No universal HTML reconstruction printer.

Each engine owns:

```text
print()
```

Writer uses Writer's paginated model.

Sheets uses spreadsheet print/page layout.

Slides uses slide rendering.

PDF uses PDF renderer.

Office shell only routes the command.

---

# 81. Print UX

Use AppMage/native print integration.

Where feasible expose:

```text
page range

orientation

paper size

scale

margins
```

before system print.

---

# 82. Performance / Lazy Loading

Office startup must not load:

```text
React Writer
+
Univer
+
PDF.js
```

simultaneously.

Bundles:

```text
office-core

writer-engine

sheets-engine

slides-engine

pdf-engine
```

Load on demand.

---

# 83. Engine Loading

Open PDF:

```text
load PDF engine only
```

Open DOCX:

```text
load Writer engine only
```

Opening later XLSX:

```text
lazy load Sheets engine
```

---

# 84. Worker Requirements

Heavy parsing runs in workers:

```text
XLS/XLSX

ODS

PPTX

ODP

large PDF rendering/parsing
```

Never parse large ZIP/XML documents synchronously during an input event.

---

# 85. Tab Memory Management

Keep active editor warm.

Inactive editors can remain mounted initially.

Later, under pressure:

```text
recovery snapshot

suspend engine

release expensive rendering state
```

Dirty data must never be discarded.

---

# 86. AppMage Global Task Runner

Normal saves do not belong there.

Use it only for significant operations:

```text
opening huge workbook

exporting 500-page document

merging hundreds of PDF pages

large presentation conversion
```

---

# 87. Security — ZIP Containers

DOCX/XLSX/PPTX/ODT/ODS/ODP are ZIP packages.

`OfficePackageGuard` must enforce:

```text
maximum input size

maximum entry count

maximum expanded size

compression ratio limit

path traversal prevention

nested archive limits

XML size limits
```

Reject ZIP bombs.

---

# 88. XML Security

Use parsers without unsafe external entity expansion.

No network entity loading.

No external DTD resolution.

---

# 89. Remote Resources

Documents may reference remote images/resources.

Do not automatically fetch them.

Require explicit user action where appropriate.

---

# 90. Office Macros

Never execute:

```text
VBA

Office macros

embedded scripts
```

Macro-enabled files may eventually preserve macro bytes only.

---

# 91. Embedded Objects

OLE/embedded executables do not execute.

Show safe placeholder:

```text
Embedded object
```

and only allow explicit opening through OS security policy.

---

# 92. Dependency Security

Parser libraries are untrusted-data processors.

They should receive:

```text
bytes
```

and return:

```text
structured model
```

They must not inherit:

* keyring access
* Accounts Authority
* `os-cfg`
* arbitrary RPC
* unrestricted filesystem access

---

# 93. Dependency Versions

Pin:

```text
@casualoffice/docs 1.4.2

@univerjs/* 0.25.1

pdfjs-dist 4.10.38
```

because those have been physically tested inside AppMageOS.

Additional adapters get exact-version pins after their own gate.

No caret ranges.

---

# 94. Licensing

Maintain:

```text
THIRD_PARTY_NOTICES

SBOM

lockfile

exact dependency licences
```

Do not pull Casual Office server/collaboration dependencies merely because they exist beside the editor source.

AppMage Office remains our application.

---

# 95. App Error Isolation

Each tab has an engine error boundary.

Bad spreadsheet:

```text
spreadsheet tab fails
```

not:

```text
entire Office crashes
```

UI:

```text
This document editor encountered a problem.

Reload Tab
Recover Changes
Close Tab
```

---

# 96. Logging Errors

Use AppMage logger:

```text
engine=writer
operation=open
sessionId=...
errorCode=...
```

Never dump entire third-party stack/data directly into UI.

Developer logs may retain stack traces via logger's normal mechanism.

---

# 97. No Full-Shell Rerendering

Incoming engine state changes must patch only relevant components.

Examples:

```text
dirty change
→ OfficeTabItem + SaveIndicator
```

```text
word count change
→ WriterStatusBar
```

```text
zoom change
→ active ZoomControl
```

Do not call:

```text
renderWorkspace()
```

for every small event.

---

# 98. UI Quality Standard

The final result must not look like:

> four third-party demos placed inside tabs.

Each engine should inherit:

* AppMage theme
* typography
* spacing
* icon system
* dialogs
* context menus
* file flows
* common shortcuts
* status styling

while retaining engine-native editing controls where appropriate.

The user should perceive:

> AppMage Office

not:

> Casual Docs + Univer + PDF.js.

---

# 99. Preserve Upstream Functionality

Do not rebuild upstream formatting controls unnecessarily.

For example:

Casual Docs already has a mature editing toolbar/menu surface.

Embed/configure it intelligently.

Univer already provides extensive sheet functionality.

Expose it cleanly.

AppMage wraps and coordinates these engines; it does not rewrite them from scratch.

---

# 100. Format Compatibility Matrix for 0.2

Target; the formats of 0.3.1 are in the [usage guide](../../user/apps/office/usage.md).

## Strong Primary Formats

```text
DOCX
XLSX
PPTX
PDF
```

## OpenDocument

```text
ODT
ODS
ODP   ← adapter must pass gate
```

## Text/Data

```text
TXT
MD
CSV
TSV
```

## Compatibility

```text
XLS   ← implement/test through spreadsheet adapter
XLSM  ← optional safe macro-preserving support
```

## Do Not Claim Yet

```text
DOC
PPT
```

unless a real high-fidelity editable adapter is implemented and tested.

---

# 101. Writer Acceptance Corpus

Must test at least:

```text
plain document

headings

multiple fonts

lists

nested lists

tables

merged tables

images

headers

footers

page numbers

sections

page breaks

hyperlinks

footnotes

comments

tracked changes

multilingual text

RTL text
```

Workflow:

```text
open

edit

save

close

reopen

compare
```

---

# 102. Sheets Acceptance Corpus

```text
values

formulas

multiple sheets

styles

merged cells

row dimensions

column dimensions

freeze panes

filters

sort

validation

conditional formatting

comments

hyperlinks

named ranges

charts

large workbook
```

---

# 103. Slides Acceptance Corpus

```text
title slide

multi-slide deck

layouts

theme

text boxes

multi-run formatting

images

shapes

tables

groups

backgrounds

speaker notes

hyperlinks

unsupported element preservation
```

---

# 104. ODP Acceptance

Use real ODP files generated by:

* LibreOffice Impress
* OpenOffice Impress

Test:

```text
open

render

edit

save

reopen in AppMage

reopen in LibreOffice
```

Only then register ODP.

---

# 105. PDF Acceptance

```text
normal PDF

200+ page PDF

scanned PDF

forms

annotations

password-protected PDF

bookmarks

multilingual

highlight

signature

ink

page reorder

merge

split
```

---

# 106. Crash Acceptance

For every engine:

```text
edit

kill WebKitWebProcess

relaunch

recover
```

and:

```text
edit

kill user server

restart

recover
```

and:

```text
edit

reboot

recover
```

No editor counts as production-usable before these pass.

---

# 107. Save Failure Acceptance

Simulate:

```text
disk full

permission denied

read-only file

removed drive

remote/cloud disconnect

external modification
```

The user must never lose current work.

---

# 108. Multi-Tab Acceptance

Open:

```text
DOCX
XLSX
PPTX
PDF
ODT
ODS
```

simultaneously.

Verify:

* correct active toolbar
* correct active status bar
* correct Save target
* independent dirty states
* keyboard shortcuts operate only on active tab
* closing one engine does not affect another
* app remains responsive

---

# 109. Implementation Sequence

Phase 1:

```text
refactor modular Office shell
```

Phase 2:

```text
Writer DOCX/ODT integration
```

Phase 3:

```text
Sheets XLSX/ODS integration
```

Phase 4:

```text
atomic saving + recovery
```

Phase 5:

```text
PDF viewer/editor
```

Phase 6:

```text
Slides + proper PPTX layer
```

Phase 7:

```text
ODP adapter
```

Phase 8:

```text
XLS compatibility
```

Phase 9:

```text
Files / Share / Recent / Cloud / Task Runner polish
```

Phase 10:

```text
full compatibility + crash + performance test pass
```

---

# 110. Explicit Instructions to Implementers

Implementers MUST:

1. Inspect modern AppMageOS application architecture first, especially `AdvancedAIWorkspace`, Mail and Chat.
2. Follow existing base classes/services/events rather than inventing parallel infrastructure.
3. Keep every logical component in its own class/module.
4. Use the existing AppMageOS file chooser everywhere.
5. Use existing AppMageOS/native dialog components everywhere.
6. Never use `alert()`, `confirm()` or `prompt()`.
7. Never use raw `<input type=file>` for application file selection.
8. Use AppMageOS logging only.
9. Never use `console.log`/`console.error` in AppMage code.
10. Keep `OsOfficeApp` thin.
11. Keep `OfficeRpc` thin.
12. Keep all third-party engine APIs behind adapters.
13. Use exact dependency versions already smoke-tested.
14. Perform format round-trip tests before claiming support.
15. Do not advertise unsupported MIME formats.
16. Implement recovery before calling the app complete.
17. Use atomic saves.
18. Preserve unsupported Office content whenever practical instead of deleting it.
19. Use workers for heavy document parsing.
20. Build a polished production UI, not smoke-test/demo UI.

---

# 111. Definition of Done for AppMageOS 0.2

Office 0.2 is complete when a normal user can:

### Writer

Create and edit a professional report, letter or document and exchange DOCX/ODT files reliably.

### Sheets

Create and edit a normal business workbook with formulas, formatting, multiple sheets, filters and common spreadsheet features, then exchange XLSX/ODS reliably.

### Slides

Create and edit a normal presentation with slides, layouts, text, images, shapes, notes and presentation mode, and exchange practical PPTX files reliably.

### PDF

Read, search, print, fill, annotate, sign and organize normal PDFs.

### Across every engine

The user can:

```text
open from Files

open several files as tabs

save

save as

export

print

close safely

recover after crash

use native dialogs

use native file chooser

share through OS

work entirely offline
```

without losing data.

---

# 112. Final Product Principle

AppMage Office is not:

> a Univer application

and it is not:

> Casual Office running inside AppMageOS.

It is:

> **AppMageOS's native productivity workspace, using carefully isolated open-source engines for document semantics while AppMageOS owns the application architecture, UX, storage lifecycle, security, recovery and OS integration.**

The final implementation should be indistinguishable architecturally from other high-quality built-in AppMageOS applications.
