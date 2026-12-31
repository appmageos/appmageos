---
schemaVersion: 1
id: architecture/specs/office-files-keep-their-contents
title: "Office files keep their contents"
description: Office never replaces a file with one that holds less without a deliberate yes; it counts what would be lost, offers a copy or another app, and keeps the original when it is replaced.
guide: architecture
version: 0.1.0
created: 2026-12-25T00:00:00.000Z
updated: 2026-12-25T00:00:00.000Z
tags: [office, data-loss, assistant, app-center]
links: []
last_updated: 2026-12-25
maturity: preview
---
# Office files keep their contents

A document that Office can show may hold things its editor can't write back. Office never replaces such a
file without the person knowing exactly what would be missing, and the original is never the price of a save.
This holds for documents, spreadsheets and presentations, and for every way a file is written.

## 1. What counts as a loss

- **Counted, not guessed.** The file is compared with what Office would write for it: text boxes, words, comments,
  notes, tables, pictures, charts, diagrams, shapes, embedded objects, formulas, pivot tables, macros, tracked changes, form
  fields, fields, sections, links and bookmarks; everything else by how often it occurs. If 113 text boxes become 2, then 111 are lost.
- **The text itself is compared**, word by word. "The text stays" is said only when that was checked. A
  text box whose words are elsewhere in the new file loses its frame, not its text.
- **Not known is not "nothing".** A comparison that fails or never ran, a file that can't be read, and an editor
  without a comparison all count as a loss.
- **Not readable is not "gone".** Only the clear answer that there is no file lets Office write a new one in its place.
  `FileManagerRpc.getFileMetadata` gives that answer with the code `ENOENT`, and every other failure as itself.
- **What the person removes on purpose is not a loss.** A Word document is compared right after opening, before
  any change. A workbook is compared when it is saved, by all parts of the file, because Office has no command to
  remove one, except a sheet. A deleted sheet is no loss, and it hides no other loss. (Office deletes a sheet
  only in a workbook where no sheet has a chart, picture or other part of its own.)
- **Not compared:** the look of runs of text in a Word document (an export joins equal runs), and what stands inside
  a sheet's own part, which Office changes cell by cell and otherwise copies. The user guide says so.
- **Saving again changes nothing more.** However often a Word file is saved and opened again, page and column breaks stay
  where they are, also several inside one paragraph, and no empty line is added (`tests/browser/editors/breaks.mjs`). A
  paragraph with a break inside is written as the paragraphs before and after it; the second gets no new list number.
- **A break the editor can't keep is told like any other loss.** Page and column breaks and line breaks are counted, each on
  their own. The editor drops some of them, for example in fields, in content controls inside a line and in table cells.
- **What the person sees is what the file says.** A heading looks like one as soon as it is chosen, and the file defines the
  style when it had none. Spacing, indents, borders and shading that were changed are written, a space of 0 too
  (`tests/browser/editors/styles.mjs`).
- **An empty file has nothing to lose.** Content that Office puts back into it is saved without a question; a damaged file
  that isn't empty keeps its warning.
- Details nobody misses (spelling marks, old page positions) are not reported. A warning at every file is not read.

## 2. What the person sees

- After opening, a bar above the document names the losses and an app that keeps more (§4).
- Saving asks, with the losses as a list:
  - **Save as a Copy…** is the main button. The original stays as it is.
  - **Replace the Original** first writes the untouched original beside it as "Name (original)", under a free name.
    If that fails (full disk, no permission), nothing is replaced and the reason is said.
  - Cancel, closing the question, or any unknown answer writes nothing. The question comes again at the next save.
- The file on disk is checked again after the question. If another window saved meanwhile, nothing is overwritten.
- **Keep Mine**, for a file that changed on disk, puts the other version beside the file as "Name (other version)" before
  the save replaces it. If that fails, nothing is replaced. The same choice comes for a file nobody could read at opening.
- Save As tells once what the copy won't have. Choosing the original's own name, or another name of the same
  contents, is replacing the original.
- Once the file holds what is on screen, nothing more can be lost from it, and Office stops asking.

## 3. One place writes

`OsOfficeApp._writeTab` is the only code that writes a document's file: Save, Save As, closing a tab or a window,
session end and the Assistant all pass the same check. Copies for recovery after a crash go to Office's own
storage, never to the file. They carry the losses along; a copy without them is compared with the file.

**The Assistant** is refused with `DOCUMENT_WOULD_LOSE_CONTENT` and the list; nobody is asked on its behalf. It can
save a copy (`notKept` in the result), open the file elsewhere, or use `office.document.save` with
`onLoss: "replace"` and the `document` the refusal names. That input is declared as a loss, so it needs the person's yes; the yes counts
only for that document as it was (`STALE_TARGET` otherwise), and the original is
kept (`keptOriginal`). `office.state` gives `wouldLose` before anything is tried.

**Its changes to a document** (`office.writer.*`, `office.sheets.*`, `office.pdf.*`) follow these rules:

- They change what is on screen, never the file; only a save writes it. Each is one step of undo.
- They go through the same editor and the same rules as a person's: tracked changes are marked, and what
  the editor refuses a person is refused, with the same reason.
- Success is said only when the document differs from before. A change the editor didn't take is `DOCUMENT_UNCHANGED`.
- Words are named by what they say. When a request for one place finds several, it fails and gives their number.
- Closing a tab with unsaved work and choosing a version of a file that changed on disk lose something, so they need the person's yes.
- A yes to lose or replace something counts for one document as it was when the question came. Each tab in `office.state` has a
  `document` with its text, file and tab; `office.tab.close` (`discardChanges`), `office.document.choose-version` (`file`),
  `office.document.save` (`onLoss: "replace"`) and `office.document.save-as` (`onConflict: "replace"`) take it back and are refused with `STALE_TARGET` when anything of it changed or
  another tab is in front. The same holds for the person's own Discard Changes: what was typed meanwhile stays, and Office says so.
- When the person goes on typing during a save, the file is written and the answer is `DOCUMENT_CHANGED_WHILE_SAVING`: the
  newer changes are not in it. It is never called a failed save.

## 4. Another app for the file

- For a file Office can't open or would damage, it offers an app that is installed, otherwise the suggested one
  (LibreOffice). That button opens its page in App Center. Nothing is downloaded before the person chooses Install.
- The registry names a suggested app only when no app here opens the type. The app that asks can leave itself out
  (`exceptAppId`), which is how Office gets the offer for a `.docx`.
- When App Center can't show or install the app now, it names the app, says why (offline, network sign-in, source not
  ready, not in the catalogue) and offers Try again. `appcenter.state` gives the Assistant the same reason.
- A saved choice for an app that no longer opens the type is not used, and Settings shows it as not working.

## 5. Text that runs off the paper

Text that is in the file but can't be seen must be said, because nobody can notice it. Word documents can hold tables
that don't fit on the paper.

- **Measured, not guessed.** `writer/WriterCutText.js` measures the pages as the editor paints them, after every change
  of the layout: each piece of text whose place is outside its page counts. Pages that are not on screen are painted
  for this and emptied again, a few milliseconds at a time, so that typing is not held up.
- **Said in the bar** above the document: on which pages, that the text is still in the file, that print misses it too,
  and the app that may show it, with the same button as for a loss (§4). OK closes it until the file is opened again.
  When the file would also lose contents, one bar says both.
- **Not known is not "all visible".** `office.state` gives the Assistant
  `cutText: { checked, pages, pageCount, characters, openIn, inAppCenter }`. While `checked` is false, nothing is claimed.
  It is false from every change of the document until the pages are measured again; the bar keeps its last message meanwhile.
- What a row with an exact height hides is not counted: the file asks for that, and every program does it.
- **What Writer lays out itself** (our changes to the editor, `vendor/NOTICE.md`): a table row taller than a page goes on
  on the next page, divided between two lines. A floating table wider than the text stands in the margins, as far as
  the paper goes. Text goes beside a floating table only where there is an inch of room, else below it. Such a table that
  the file fixes further down the page stays there, and the text goes on on the next page.
- **What stays:** a table wider than the paper, a floating table with room beside it that is taller than its page, and a row
  taller than a page that holds a floating picture, a list sign without a place of its own or a cell merged over several rows.
  For these the bar comes.

## 6. Tests

`office/tests/office-losses.test.js` covers the comparison and every way to write, with a full disk, no permission,
Cancel, two windows and closing. `tests/browser/editors/losses.mjs` proves it with the real editor.
`tests/browser/editors/cut.mjs` does the same for §5: every word of its documents must be on paper exactly once.
`tests/browser/editors/everyday.mjs` and `tests/office-everyday.test.js` cover the Assistant's changes, `breaks.mjs` the breaks.
`tests/live/everyday.live.mjs` does the eight everyday jobs on a running system, by hand and by the Assistant, and reads the saved files.
