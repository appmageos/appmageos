---
title: Draw development and tests
description: Package-owned component capabilities, drawing model/geometry and installed fixture validation.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/draw/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/draw-app-agent-control.md`

# Development and tests

The package owns its manifest, layout, root component, real drawing model,
geometry helpers, Markdown and tests. The command and state fields all
use the common component lifecycle/executor. Selection geometry remains ordinary
code, not a separate capability registry. File/window/configuration backends and
SDK utilities remain shared. No private vendor library is used by this renderer.

`DrawingFormat.js` decides what a file is before it is opened: our own
(`{"type":"appmage-draw","version":1,"background","elements"}`, or the older
`{"elements"}`), Excalidraw's (converted), or neither (refused). Raise the
version only when an older Draw would lose something by saving the file.
`DrawingRenderer.js` paints elements for the window and for exports, so both
always look the same. `tests/export.test.js` decodes the exported file and checks
its pixels. A toolbar button has either a click handler or a command, never both.

Keep canvas previews/rendering as ordinary methods; only semantic operations
need command metadata. Document element IDs, pointer commit/cancellation,
undo grouping, tab context and bounded state are important invariants. Do not
turn translated labels or DOM positions into stable control IDs.

Run `just test-app org.appmage.Draw` and `just agent-catalogue --check`.
Under an exclusive reservation, `just test-draw-live <instance> <uid>` uses an
owned fresh window and temporary documents, verifying commands, human bindings,
selection/movement, tab lifecycle, saved JSON and independently decoded PNG
pixels before cleanup. It refuses existing Draw windows/controllers.
The fixture privately snapshots the exact saved-tab key before making the
owned window blank, disables persistence only in that component, and restores
the original bytes with a compare-and-restore guard after closing. A concurrent
change refuses restoration and retains a private recovery file. Other profile
keys and real documents must not be modified.
`tests/live/everyday.live.mjs` does the everyday jobs as a person and as the Assistant and looks
at the file on the disk (`just test-apps-live --instance <n> --app org.appmage.Draw`). The file
dialog and the print window itself take a real person: both are named as not run.

[Overview](../draw.md) · [Usage](usage.md)
