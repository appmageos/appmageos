---
title: Text Editor usage and safety
description: Exact document/tab targeting, literal edits and independently verified persistence.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/text-editor/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Launch `org.appmage.TextEditor` with the normal registry and optional file path;
resolve an exact live window/controller/generation. Documents/tabs are internal
live records, not artificial URL subroutes. Discover schemas and tab IDs through
generated contracts/current state. Default state is content-free; buffer reads
are deliberate bounded requests, never automatic whole-document ingestion.

Prefer structured filesystem RPC for independent file facts, semantic app
commands for the live unsaved buffer, and raw UI only as fallback. Appending
literal text, formatting, search/replace and history use the mounted editor
engine. Successful edits are not saved files: save verifies backend readback
for the exact path-bound document. Save As by command refuses a name that is taken;
with `replace: true` it replaces that file, and the person is asked first. Dirty-tab
close refuses unless discarding was explicitly authorized. A command that changes the
text of a document with a file names that file in `path`, because Auto Save writes the
change there.

A window or tab that opens has the keyboard in its text: a person types at once.

Rich editing is intentionally limited: unsupported Markdown structures and HTML
stay in code mode rather than being silently lost. A Markdown file's front
matter (the `---` YAML or `+++` TOML block at its start, such as a Projects
brief's id and dates) is not shown in rich text; edit it in Source Code mode.
A rich save writes it back exactly as it was. Text alignment is unavailable
in the current editor bundle: its three toolbar buttons are disabled and labelled
“not available”; it is not an agent command. Duplicate Tab copies the current
buffer to an independent unsaved document without changing the source file.
While you type in Find or Replace the keyboard stays in that field; the match is
shown in the document but never typed over. Click into the text to go on writing.

Regex search runs in a bounded
worker; invalid/slow/broad patterns fail explicitly, with no main-thread fallback.
An embedded terminal owns its own sessions, not the user's Terminal app tabs.
Shell input requires authorization and reports admission, not command completion;
output is opt-in and bounded. Do not log document bodies or terminal output.

## Live documents and Auto Save

An open file follows its disk copy. When the Assistant or another program
changes it and the tab has no unsaved edits, the new text appears in place: the
cursor and scroll stay, the changed lines flash briefly, and Ctrl+Z reverts it
as one step. With unsaved edits on other lines, both versions are merged. When
both changed the same lines, a bar offers Reload (take the file), Keep Mine
(your text is saved over it) or Compare (the file opens in a new tab); nothing
is overwritten until you choose. The Assistant can do the same three
(`text-editor.disk-change.reload`, `.keep`, `.compare`) and asks you before
Reload and Keep Mine, because each gives up one version. Your answer counts for
the document as it was when you were asked: after a new edit Reload does nothing, and after another change of the file Keep
Mine does nothing.
Auto Save (File menu, on by default) saves
each file-backed tab about a second after you stop typing, after first taking
in any change on disk, so the file the Assistant reads is your latest text.
Untitled tabs are never auto-saved.

## Print

**Print** in the menu, or Ctrl+P, opens the print window for the document as it is now, also when it
is not saved. Rich text is printed with its formatting, everything else as plain text with long lines
wrapped. Choose "Print to File" there to make a PDF.

## After a crash

Unsaved text of any size is kept on this computer in the next pause after you type, at the latest
after ten seconds. If the app or the computer stops without asking, the next start brings it back in
its tab, still unsaved, and says so. A file is not touched until you save; if someone changed it since,
Text Editor compares the versions as always. This is the same when you open the app with another file, in a second window, and for unsaved text
from before an update. *Don't Save* gives the text up. If the window then stays open
after all, because you press Cancel at a second question, the text is kept again. If it can't be kept, for
example because the disk is full, the app says so once: save your work then.

## Text encodings

The status bar names the file's real encoding: UTF-8, UTF-8 BOM, UTF-16 LE or
BE, or Windows-1252 (used for any other file, because it keeps every byte). A
save writes the same encoding back, so opening and editing an old file never
damages the rest of it. When you type a character that encoding has no place
for, Auto Save pauses and Save asks whether to save the file as UTF-8 instead;
nothing is written until you agree. Convert to UTF-8 in the menu
(`text-editor.document.set-encoding`) converts the file at once.

## Line endings

A file keeps the line endings it has. A file made on Windows gets Windows line
endings for new lines too, and the status bar then says CRLF. A file that mixes
endings keeps each line's own, and a line you add ends the usual way.

When another program changes the file while it is open, only the changed lines
take its endings. After Keep Mine your text is saved with the endings it had.
Markdown edited as rich text is written with one ending, the one most of its
lines had.

## Save As

The file window starts in the folder of the document and offers its name; a new document starts in Documents.

Save As takes any name for a text file: `notes`, `server.log`, `table.csv` or
`main.c`, also for an empty document. A name that belongs to another kind of
file, such as a picture or an archive, is refused and nothing is written.

[Overview](../text-editor.md) · [Development](development.md)
