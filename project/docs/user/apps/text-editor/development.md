---
title: Text Editor development and tests
description: Package ownership, component capabilities, private vendors and real editor lifecycle.
guide: developer
version: 0.2.0
last_updated: 2026-10-21
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/text-editor/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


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

The 2026-10-21 readiness checkpoint passes 123 owning host cases and the expanded
27-job installed automatic scenario, plus the separate mounted controls and
menu/tab/hotkey binding audits. The test inventory includes inherited
`app.tab.new`/`app.tab.select` and document duplication. Canonical document-state and file readback
must agree, not just the shared dispatch verifier. The full scenario restores
saved tabs and baseline PTYs, leaving unrelated user windows untouched.
Unavailable TextAlign controls are tested as disabled/explained, not promised as
supported formatting. Real Save As replacement stays a separate pending gate.

`just test-text-editor-live <instance> <uid> managed-save-as` is the bounded
ordinary-managed-UI proof: picker Cancel, overwrite Cancel, then Replace on an
owned synthetic file with independent file/tab readback. It refuses foreign,
stale, protected or unregistered dialogs; it never invokes a resolver to fake a
button press. On 2026-10-21 it exposed the native bridge attributing Replace to
System instead of Text Editor. The source correction is regression
tested, but this mode must pass after native deployment before that job can be
qualified. Its ownership guards add two host cases (125 total); they do not
turn a scoped diagnostic into full application or release-image qualification.

[Overview](../text-editor.md) · [Usage](usage.md)
