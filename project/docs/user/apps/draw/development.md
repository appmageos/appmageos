---
title: Draw development and tests
description: Package-owned component capabilities, drawing model/geometry and installed fixture validation.
guide: developer
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/draw/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and tests

The package owns its manifest, layout, root component, real drawing model,
geometry helpers, Markdown and tests. Seventeen command and three state fields
use the common component lifecycle/executor. Selection geometry remains ordinary
code, not a separate capability registry. File/window/configuration backends and
SDK utilities remain shared. No private vendor library is used by this renderer.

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
Keep untested native dialogs, gestures and printing explicit; migration is not
exhaustive release qualification.

[Overview](../draw.md) · [Usage](usage.md)
