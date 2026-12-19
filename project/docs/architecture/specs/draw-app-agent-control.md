---
schemaVersion: 1
id: architecture/specs/draw-app-agent-control
title: Draw App Agent Control
description: Draw package, component-owned capabilities, drawing model/geometry ownership and supported job boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-04T16:30:00.000Z
updated: 2026-10-04T16:30:00.000Z
tags:
  - agent-control
  - built-in-apps
  - draw
links:
  - architecture/specs/built-in-app-agent-manifest
last_updated: 2026-10-14
maturity: preview
---

# Draw App Agent Control

## Status

The app migration moves Draw into `apps/draw/`: manifest, layout/root, real drawing model,
geometry, linked Markdown and tests. Seventeen command/three state fields use
the common SDK/lifecycle; Feature/Registry/AI JSON layers are removed. Human
renderer/document behavior and stable command IDs remain. Current host suite:
**33 pass**, including all twenty generated/runtime schema pairs and actual
registration/disposal. The combined document-app suite passed 126 tests before
the fixture preservation additions; current evidence is recorded separately.

Checkpoint: 26 host tests pass; default VM UID953 independently
passes the live export/document/tab script with full ffmpeg RGBA decoding and
owned fixture pixel verification. A fix removes duplicate shape
commits caused by bubbling pointer-up; installed deployment remains pending.
Historical evidence does not qualify changed source. Select/Move now has stable
element identity and an executor, exercised by current host/installed tests;
this does not add multi-selection, grouping or transform handles.
Pointer cancellation must not commit a shape. See the
[Pointer Events contract](https://www.w3.org/TR/pointerevents/).

## Architecture & Shared Contract

Draw follows the unified execution hierarchy:

```text
structured Command/State
  → OsDrawApp command/state fields / shared ApplicationContract
  → DrawModel + semantic UI binding (bindCommand)
  → DOM presentation (HTML5 2D canvas, toolbars, style pickers, tab bar)
```

Both human interaction (toolbar buttons, style pickers, zoom buttons, tab bar, keyboard shortcuts) and agent automation converge on the exact same domain execution paths:

1. **Real operation model (`DrawModel`)**:
   - Single source of truth for canvas elements, active tool selection, stroke/fill styles, viewport zoom/pan transforms, and undo/redo stacks.
   - Bounded vector element graph (capped at 1,000 elements) and bounded history stacks (capped at 80 steps).
   - Observable via `subscribe()` for reactive UI canvas synchronization.
   - Manages document tabs, active document path, and supports serialization to/from portable JSON format.

2. **Component-owned capabilities**:
   - Metadata sits beside execution/verification callbacks in the root component;
     all twenty frozen runtime schemas match source-derived generated metadata.
   - Pure hit testing/bounds live in `DrawingGeometry.js`, not a feature catalog.
   - State/control verifiers retain their actual scope; persisted graph/pixel
     tests independently check files rather than assuming command admission
     proves every intended visual operation.

3. **Shared lifecycle**:
   - ComponentBase mounts helper fields after construction, carries live scope
     and readiness, and releases capability subscriptions on destruction.
   - Duplicate IDs in the same scope remain errors; no private proxy/registry.

4. **Shared UI & Export/Save Bindings**:
   - Human rendering, previews, pointer commit/cancellation and existing model
     operations retain their implementation; command-bound controls use the
     common `bindCommand`. This migration is not a claim that every DOM control
     has a separate semantic descriptor.
   - Durable PNG exports, JSON exports, and document saves delegate to `FileManagerRpc.writeFileVerified` with SHA-256 digest readback verification.
   - Clean teardown in `destroy()` unsubscribes domain listeners and releases command bindings to prevent resource leaks.

## Supported User Jobs & Semantic Capabilities

| Job ID | Semantic Command / State | Schema Input | Verified Outcome |
| :--- | :--- | :--- | :--- |
| `set-tool` | `draw.tool.set` | object `{ tool }` | Active tool switches to requested tool (`select`, `brush`, `line`, `arrow`, `rect`, `circle`, `triangle`, `text`, `eraser`). |
| `set-style` | `draw.style.set` | object `{ strokeColor?, fillColor?, strokeWidth?, strokeOpacity?, strokeStyle? }` | Domain styling parameters update within validated bounds (strokeWidth 1–40, strokeOpacity 0.1–1.0). |
| `set-zoom` | `draw.zoom.set` | object `{ mode, factor? }` | Viewport zoom factor updates according to mode (`in`, `out`, `reset`, `factor` 0.2–4.0). |
| `pan-canvas` | `draw.canvas.pan` | object `{ panX?, panY?, deltaX?, deltaY? }` | Viewport pan coordinates shift absolute or relative to bounds. |
| `add-element` | `draw.element.add` | object `{ element }` | Geometric or raster vector element is appended, elementCount increases, undo stack records action. |
| `undo` | `draw.undo` | empty object | Previous drawing action is reverted, restored to redo stack. |
| `redo` | `draw.redo` | empty object | Previously undone action is reapplied. |
| `clear-canvas` | `draw.canvas.clear` | empty object | Canvas is completely wiped, elementCount becomes 0, undo step is recorded. |
| `export-png` | `draw.export.png` | object `{ filePath }` | Canvas is rendered to PNG on disk with verified SHA-256 digest proof. |
| `export-json` | `draw.export.json` | object `{ filePath }` | Document elements are serialized to JSON on disk with verified SHA-256 digest proof. |
| `save-document` | `document.save` | object `{ filePath }` | Current document is persisted atomically to disk with SHA-256 digest verification. |
| `new-document` | `draw.document.new` | empty object | New empty drawing tab is created and activated. |
| `open-document` | `draw.document.open` | object `{ path }` | Drawing document is loaded from disk into active tab. |
| `select-tab` | `draw.tab.select` | object `{ tabId?, relative? }` | Switches active workspace tab by ID or delta (-1 / 1). |
| `close-tab` | `draw.tab.close` | object `{ tabId, discardChanges? }` | Closes the specified tab; creates a new default tab if all are closed. |

### Meaningful State Readers

- `draw.state`: Synchronously returns `{ activeTool, strokeColor, fillColor, strokeWidth, strokeOpacity, strokeStyle, zoom, panX, panY, elementCount, undoCount, redoCount, activeTabId, documentPath }`.
- `draw.elements`: Synchronously returns bounded slice of elements `{ elements: [...], total, limit, offset }`.
- `draw.tabs`: Synchronously returns list of open tabs `{ tabs: [...], activeTabId }`.

## Capability Inventory & Honest Gaps

- **Implemented drawing tools**: Brush (freehand path), Line, Arrow, Rectangle, Circle, Triangle, Text label, Eraser; exact element selection/movement shares stable IDs and one undo step with the pointer path.
- **Implemented Viewport Operations**: Zoom in (+0.1), Zoom out (-0.1), Zoom reset (1.0, pan 0,0), arbitrary bounded factor (0.2–4.0), absolute/delta pan.
- **Implemented Persistence & Lifecycle**: Multi-tab document workspace, file open, atomic verified save, JSON document export, PNG raster export.
- **Unavailable Capabilities**:
  - **Multi-Selection & Transformation**: Multi-element group dragging, resizing, or rotation handles are not yet supported.
  - **Layers & Grouping**: Single-layer canvas only; element grouping is not implemented.
  - **Collaborative Whiteboard**: Real-time remote multi-user whiteboard synchronization is not implemented.
  - **Cloud Sync**: Local file writes only; cloud object storage sync requires external file manager transfer.

## Host & Live Verification

- **Host suite**: `just test-app org.appmage.Draw` runs the package's 33
  component/model, schema parity, pointer/geometry, save/export, tab, lifecycle,
  controller, storage restoration and installed-fixture wiring regressions.
- **Installed Live Verification**: `scripts/test/draw-live-contract.mjs` executed via `just test-draw-live <instance> <uid>`.

A fix corrects saved-tab fixture isolation: the generation-locked same-origin
witness privately snapshots the owning cache key before a blank owned launch,
and only that component has persistence disabled. Restore original bytes after
exact native/controller teardown, rejecting concurrent changes and retaining a
private recovery file on failure. Never count a fresh window alone as evidence
of document-cache isolation. Canonical guidance is `apps/draw/docs/index.md`;
the private reviewed test plan stays in `tests/qualification.json`.
