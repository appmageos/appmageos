---
title: Text Editor usage and safety
description: Exact document/tab targeting, literal edits and independently verified persistence.
guide: user
version: 0.2.0
last_updated: 2026-12-08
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
for the exact path-bound document. Semantic Save As is create-only; overwriting
an existing destination requires the human picker/confirmation path. Dirty-tab
close refuses unless discarding was explicitly authorized.

Rich editing is intentionally limited: unsupported Markdown structures and HTML
stay in code mode rather than being silently lost. A Markdown file's front
matter (the `---` YAML or `+++` TOML block at its start, such as a Projects
brief's id and dates) is not shown in rich text; edit it in Source Code mode.
A rich save writes it back exactly as it was. Text alignment is unavailable
in the current editor bundle: its three toolbar buttons are disabled and labelled
“not available”; it is not an agent command. Duplicate Tab copies the current
buffer to an independent unsaved document without changing the source file.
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
is overwritten until you choose. Auto Save (File menu, on by default) saves
each file-backed tab about a second after you stop typing, after first taking
in any change on disk, so the file the Assistant reads is your latest text.
Untitled tabs are never auto-saved.

## Files that are not UTF-8

Text Editor writes UTF-8. A file with another encoding, for example an old
Windows text file, opens for reading only, with a note above the text, and
stays as it is. Convert it with another program to change it here.

[Overview](../text-editor.md) · [Development](development.md)
