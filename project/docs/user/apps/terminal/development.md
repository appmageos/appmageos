---
title: Terminal development and tests
description: Package ownership, passive control model and shared PTY rendering lifecycle.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/terminal/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/terminal-app.md`

# Development and tests

The root declares command/state fields through the shared SDK; menus/hotkeys/tab
events enter that same executor. TerminalModel retains the real tab/settings/
approval validation and state logic, not another agent-only operation registry.
Construct it passively, attach the initialized shared TerminalPanel, then expose
readiness. Destroy removes model subscriptions before shared child disposal.

Bounded owned shell input/output validation is shared TerminalSessionAccess,
used by this model and Text Editor without duplicated policy or subscriptions.
TerminalPanel, TerminalSurface, xterm rendering and PTY/session RPC/services are
shared with Files/Text Editor/Machines. Do not copy them into this package or
eagerly import the renderer for metadata discovery. Retain permission/schema
checks and observed shell versus descendant-process distinction.

Run `just test-app org.appmage.Terminal`, `just agent-catalogue --check` and
reserved `just test-terminal-live <instance> <uid>`. The live fixture refuses
existing user windows, owns synthetic tabs and benign shell input, restores
settings and checks cleanup. Existing detached shells must retain both their
membership and saved/live order/selection. A dormant or inconsistent saved
layout refuses setup instead of being overwritten. Bulk-tab and service-restart
modes additionally refuse existing PTYs. Human clipboard and session-restore
modes are separate explicit gates, not implied by a basic migration pass.

`tests/qualification.json` maps the supported jobs to the owning host suite,
real clipboard approvals and installed automatic scenarios. Its `human-paste`
stage asks for two Allow clicks: paste a synthetic line without Enter (110-second
wait), then copy its selected text (40-second wait). Copy replaces a deliberately
different clipboard value; both delivery and original-clipboard restoration are
verified by hash. The stage uses a freshly created shell, never an adopted user
session. It brings forward only its exact native window incarnation. Arrange
the human first, then leave the automatic scenarios alone; they deliberately
open and dismiss other test approval prompts.

The escape-sequence and paste rules in [Usage](usage.md) ("Expected
behaviour") are implemented in the shared `TerminalSurface`: `parseOsc52`,
`sanitizePasteText`, `pasteText`, `handleClipboardSequence`, `confirmOpenLink`
and `handleTerminalKey`. `tests/terminal-clipboard-safety.test.js` checks each
rule. PTY output is decoded with one `StringDecoder` per helper in
`PtySessionService.spawnPtyHelper`, checked by
`system-ui-server/tests/pty-utf8-frames.test.js`.

[Overview](../terminal.md) · [Usage](usage.md)
