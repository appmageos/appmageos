---
title: Office workflows and safety
description: Bounded Writer operations, document versions and durable save verification.
guide: user
version: 0.2.0
last_updated: 2026-12-24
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

## What Office can open and save

| File | Opens | Saves |
| --- | --- | --- |
| `.docx`, `.xlsx`, `.xlsm` | Yes | Yes |
| `.txt`, `.md` and other text | Yes, as text | Yes; line ends and encoding stay as they were. Formatting is not saved, and Office asks first |
| `.csv`, `.tsv` | Yes, as one sheet of values | Yes; formatting, formulas and more sheets are not saved, and Office asks first |
| `.xls`, `.ods` | Yes | Only as a new `.xlsx`; charts and some formatting may not come along |
| Text or CSV in an old, non-Unicode encoding | Yes | Only as a new file |
| `.odt`, `.doc`, `.pptx`, `.ppt`, `.odp` | No: Office says so and leaves the file alone | No |

Office never shows sample content for a file it can't read. A damaged, incomplete or
password-protected file gets a notice with **Open With…**, and nothing can be saved over it.

## Save

- **The old file stays until the new one is complete.** If the disk is full or you may not write
  there, Office says why, and your changes stay open and unsaved.
- **A file that changed on disk is not overwritten.** Office asks whether to reload it or keep yours.
- **Word documents with form fields** or other parts the editor can't keep: Office asks before the
  first save. Use Save As to keep the original.

- **Unsaved work is lost if Office or the computer stops unexpectedly.** Office keeps no recovery copy yet, so save often.
- **The version history of a Word document covers only the time it is open.** It starts anew when you open the document again.

## Spreadsheets

Type in a cell to replace it, press F2 or double-click to change it, Enter or Tab to accept, Escape
to cancel, Alt+Enter for a new line. Formulas are recalculated. Saving changes only the cells you
changed: charts, rules and other parts of the workbook are kept.

Office refuses a change it could not save, and says so. In a workbook with formulas, charts or rules,
rows, columns and sheets can't be added, removed or moved yet. Sorting, filtering and hiding
gridlines are not available yet.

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
