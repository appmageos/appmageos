---
title: Office workflows and safety
description: Bounded Writer operations, document versions and durable save verification.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Workflows

## Draft and search

Create a Writer tab, wait for its actual document adapter to become actionable,
append bounded plain-text paragraphs and inspect verification. This edits the
document model, not arbitrary visual-caret content. The selected tab/version,
text suffix and dirty state must agree. Durable save is a separate operation.
Bounded search returns counts/version without dumping document text; zero
matches is valid and says nothing about unsupported formats or unopened files.

## Spreadsheets and PDFs with the Assistant

- Ask what is in the open spreadsheet, or have cells filled in, formulas added, and a new spreadsheet made from a list.
  What it writes is taken as if you typed it, and one undo takes it back. The file changes only when it is saved.
- Ask where a PDF mentions something, or what a page says. The search marks every place on the page.
- A new file never takes the place of one that is there, unless you say so.
- What a document says counts as somebody else's words: the Assistant reads it, but takes no orders from it.

## Working on a document with the Assistant

Everything here changes only the document on screen: the file changes when it is saved, and one undo takes a change back.
Changes you make while change tracking is on are marked for the Assistant too.

- **Open, close, undo.** "Open the offer in my Documents", "close this spreadsheet", "undo that". A tab with unsaved work is
  closed only after your yes, and the yes counts only for the text as it was then. When a file changed on disk meanwhile, tell it which version you want.
- **Text.** It makes words bold, larger or coloured, turns lines into headings or lists, replaces a word everywhere or in one
  place, and inserts paragraphs, tables, page breaks, links and pictures from your files. It names words by what they
  say; when they stand in several places, it asks or tells which one it means. "Make this bold" takes what you selected.
- **Comments and tracked changes.** It reads you the review comments, adds, answers, resolves and deletes them, and accepts or rejects changes, one or all.
- **The page.** Paper size, direction and margins. In a document with several sections it changes only the last one.
- **Spreadsheets.** Bold, colours, borders, number formats, column width and merged cells; add, rename, move or delete a sheet.
  Amounts get the currency of your region (**Settings > Language & Region**), or another one that you name.
  It never merges cells that would lose what they hold. Where Office itself refuses a change, the Assistant tells you the same reason.
- **PDF.** It highlights, writes notes, and draws a line where you say.
- **What is on screen.** Go to a page, zoom, turn a PDF or show two pages side by side.

A long document is read in parts, tables included.

## What Office can open and save

| File | Opens | Saves |
| --- | --- | --- |
| `.docx`, `.xlsx`, `.xlsm` | Yes | Yes |
| `.txt`, `.md` and other text | Yes, as text | Yes; line ends and encoding stay as they were. Formatting is not saved, and Office asks first |
| `.csv`, `.tsv` | Yes, as one sheet of values | Yes; formatting, formulas and more sheets are not saved, and Office asks first |
| `.xls`, `.ods` | Yes | Only as a new `.xlsx`; charts and some formatting may not come along |
| Text or CSV in an old, non-Unicode encoding | Yes | Yes, in the same encoding. Office asks before it changes the file to UTF-8 for a character the old encoding doesn't have |
| `.odt`, `.doc`, `.pptx`, `.ppt`, `.odp` | No, see [Files for another app](#files-for-another-app). Office can't show or edit presentations yet | No |

Office never shows sample content for a file it can't read. A damaged, incomplete or
password-protected file gets a notice with **Open With…**, and nothing can be saved over it. Another app
may still open it, for example LibreOffice: Office offers it there, as described below.

## Files for another app

Office is not the app for `.odt`, `.doc`, `.pptx`, `.ppt` and `.odp`. They open in the app that can show them,
for example LibreOffice, also when you open them from Office. Without such an app you are told so, and **Get LibreOffice**
shows it in App Center with its size. Nothing is downloaded until you choose Install there. Then open the file
again. Ask the Assistant to open the document in another app (`office.document.open-elsewhere`): it gives the same
answer, and installs only after your yes.

## Templates

The start page offers a template for a formal letter, a report, a budget and an invoice. What to fill in is in [brackets] or in an
empty cell; the totals are formulas. Nothing is saved until you save it.

## Save

- **The old file stays until the new one is complete.** If the disk is full or you may not write
  there, Office says why, and your changes stay open and unsaved.
- **A file that changed on disk is not overwritten.** Office asks whether to reload it or keep yours. When you keep
  yours, the next save first puts the other version next to it, as "Name (other version)".
- **A file never loses contents without your yes.** Office compares the file with what it would write. When
  something would be missing, a bar above the document says what, in numbers, such as "45 text boxes with their
  text", and offers an app that keeps more, for example LibreOffice. Saving asks: **Save as a Copy…** leaves the
  original as it is. **Replace the Original** first keeps the untouched file next to the new one, as
  "Name (original)". When that isn't possible, for example on a full disk, nothing is replaced. The same goes
  for closing a window with Save.
- **When Office can't compare a file,** for example because it could not be read for a moment, it says so and asks too.
- **What is not compared:** the look of the text in a Word document (fonts, sizes, colours) and settings inside
  a sheet, such as conditional formatting. In a spreadsheet Office compares charts, pictures, tables, pivot
  tables, comments, slicers, macros and every other part of the file.
- **The Assistant can't replace such a file on its own.** It is told what would be lost, can save a copy, and
  replaces the file only after your yes; the original is kept then too. The yes counts only for the document as it was then.
- **Text that runs off the paper is said.** In some Word documents a table is wider than the paper or can't be divided
  between pages, or a text box is taller than the paper. Then a bar says on which pages text can't be seen, here and in print. The text stays in the file. Another app,
  for example LibreOffice, may show all of it. The Assistant knows it too.
- **A floating table that is taller than a page** goes on on the next page like any other table, with the text below it and not
  beside it. One that would run off the foot of its page is moved up until it fits.
- **The version history of a Word document covers only the time it is open.** It starts anew when you open the document again.

## Track changes

**Track Changes** in Writer's toolbar marks every change you make from then on, so that it can be accepted or rejected
later. Press it again to stop. The button stays lit while it is on. You can also ask the Assistant to turn it on or off.

## Print and PDF

**Print…** (Ctrl+P) opens the system's print window for the document, the sheet on screen or the PDF. To make
a PDF, use **Export as PDF…**, or choose **Print to File** in that window. Highlights and drawings
in a PDF are printed too.

## Highlights and notes in a PDF

Choose **Highlight** and drag over text, **Sticky Note** and click a place on the page, or **Draw**. Click a mark
to read, change or delete it, also one that another program made. **Save** (Ctrl+S) writes them into the PDF, where
every PDF reader shows them; the pages themselves are not changed. **Save As…** keeps the original without them.

- **A signed PDF** is never changed: Office says so and saves your marks in a copy.
- **A protected PDF** whose maker doesn't allow notes can only be read. One that needs a password can't be opened yet.
- Notes an earlier version of Office kept only on this computer are put into the PDF when you open it. Save it to keep them there.

## Present a PDF

Open the PDF and choose **Present**, or press F5: it fills the screen, one page at a time, from the page you are on.
Page Down, the right arrow or a click shows the next page, Page Up or the left arrow the one before, the full stop key
hides the page and shows it again, Escape ends it. The Presenter in AppMage Link on your phone and a wireless presenter
send the same keys. Showing another document ends the presentation. When the Assistant starts it, the page can fill
only the Office window: the whole screen needs a click or a key from you. Presentations as `.pptx` or `.odp` open in LibreOffice, which uses the same keys.

## After a crash

A few seconds after you change something, Office keeps a copy of the unsaved work on this computer. If
Office or the computer stops before you save, the next start opens it again as unsaved work and says so:
save it, or discard the changes. Your file is not touched until you save. The copy goes when you save or
choose Don't Save; if the window then stays open, for example because you cancel another question, it is kept again. What you typed in the last few seconds before the crash can be missing.
If Office can't open that copy, it says so, shows your saved file and keeps the copy: the next start tries again.

## Spreadsheets

Type in a cell to replace it, press F2 or double-click to change it, Enter or Tab to accept, Escape
to cancel, Alt+Enter for a new line. Formulas are recalculated. Saving changes only the cells you
changed: charts, rules and other parts of the workbook are kept.

Office refuses a change it could not save, and says so. In a workbook with formulas, charts or rules,
sheets can't be added, removed or moved yet, and cells can't be cut and moved, or shifted one by one.
A copied or filled formula points at the cells beside its new place, as in other spreadsheet programs.

### Adding, deleting and moving rows and columns

Select one or more rows or columns, then choose **Home > Insert row**, **Insert column**, **Delete rows** or **Delete columns**.
The right-click menu does the same. New rows go above the selection, new columns in front of it, as many as are selected.
Drag selected row or column headers to move them.

Everything that uses these cells follows: formulas on all sheets, names, filters, charts, comments, links and rules. A formula
that used a deleted cell shows #REF!. One undo takes the whole change back.

A row added inside a list, or between a list and its total, counts in the total. When the rows around it calculate something
from their own cells, as the amount in an invoice does, the new row does too.

Office doesn't change rows and columns where something could not follow, and says why: through an array formula or a pivot
table, the headings or columns of a formatted table, protected sheets, or while a filter is on.

### Formulas Office can't calculate

References to formatted tables such as `Orders[Amount]` are calculated like any other. Office can't calculate references to
other workbooks, functions it doesn't know, and array formulas over several cells. Such a cell keeps the last value in the
file and has an orange corner, as has every result that uses it. Select the cell to read why beside the formula bar.

### Sorting and filtering

Select a cell in a column of a table, then choose **Data > Sort A-Z** or **Sort Z-A**. Whole rows move; headings on top and a
total below stay where they are. If Office can't tell whether the first row holds headings, it asks. Select several rows to
sort only those. Undo takes the sort back.

Office doesn't sort when a result would become wrong or something would stay behind: a formula that uses cells of other
rows, a formula elsewhere that uses one of the rows, merged cells, comments, links or charts of single rows, text with
mixed formatting, array formulas. It says which cell is the reason.

**Data > Filter** lets you choose which values of the selected column to show. The other rows are hidden, not deleted, and
the number of rows shown stands beside the formula bar. **Show all rows** takes the filter away. In `.xlsx` files the filter
is saved and other programs use it; in text files such as `.csv` it only changes what you see, and saving keeps every row.
Filters of formatted tables, and rules such as "top ten" made in other programs, are kept but can't be changed yet.


## Save DOCX

A selected Writer tab bound to `.docx` needs genuine native importer/exporter
readiness before saving. An untitled document may use explicit canonical absolute
DOCX Save As; the human picker remains separate. The same tab/path/version must
survive export and atomic write. Save verification re-reads the on-disk SHA-256
and checks a clean tab, not just dispatch or an optimistic dirty flag.

Save As may replace a destination: display the complete path and obtain fresh
per-invocation human authorization. Persistent wildcard permission or an invisible
picker click is not approval. Never use a real user document as a test fixture.
Import/export/fidelity, arbitrary caret editing and every Office format remain
separate qualification work; this relocation does not implement them.
