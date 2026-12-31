---
title: Text Editor development and tests
description: Package ownership, component capabilities, private vendors and real editor lifecycle.
guide: developer
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/text-editor/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/text-editor-app-agent-control.md`

# Development and tests

Root component fields declare schemas/availability/verifiers through the shared
SDK executor. Human toolbar/menu/hotkey work uses the same callbacks; real model
methods retain editing/search/save validation. Construct passive state before
helper subscriptions; editor engines/scripts load only on initialization.
Destroy releases model subscriptions, editor engines, regex/debounce resources
and the owned terminal drawer. Do not introduce Feature/CommandRegistry or AI JSON.

CodeMirror and Turndown are package-private, lazy prebundled scripts. Shared
TipTap/marked remain shared with Mail/Files/Assistant. This migration relocates
existing bundles without upgrading versions or changing editor parsing/history.
CodeMirror is byte-identical; the Turndown move only adds a final newline.
TerminalSessionAccess and TerminalPanel/Surface/PTY services remain shared.

Run `just test-app org.appmage.TextEditor`, `just agent-catalogue --check` and
reserved `just test-text-editor-live <instance> <uid>`. Tests must use the actual
root/shared executor, independently verify file writes, reject stale/ambiguous
targets, and restore exact saved tabs/settings while cleaning owned files/PTYs.
Protected native prompts remain explicit human gates. Ordinary file pickers and
Replace may use registered managed surfaces; prove the installed path and exact
source app/window plus controller/transient generations before interaction.
Migration does not restamp historical jobs or release-image qualification.

What a person can do in the editor is listed in `tests/qualification.json`, each job with a host check and a
live check; a test keeps the plan and the two live scripts in step. `just test-text-editor-live <instance> <uid>`
tries every job. `tests/live/everyday.live.mjs` tries the everyday ones as a person, as the Assistant, with a
failure and after opening the editor again: `just test-apps-live --instance <instance> --app org.appmage.TextEditor`.
Unavailable text alignment is shown as disabled, not promised as supported formatting.

A command that changes the text of a document with a file takes that file's `path` and refuses another one, because
Auto Save writes the change to it: append, replace, undo, redo, formatting and the encoding. The buttons pass it.

`just test-text-editor-live <instance> <uid> managed-save-as` tries only the Save As window: Cancel there, Cancel at
the question whether to replace, then Replace on a file of its own, read back from the disk.

[Overview](../text-editor.md) · [Usage](usage.md)
