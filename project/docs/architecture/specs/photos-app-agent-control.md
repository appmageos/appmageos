---
schemaVersion: 1
id: architecture/specs/photos-app-agent-control
title: Photos App Agent Control
description: Photos package, component-owned capabilities, image-model ownership and supported job boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-03T23:46:52.118Z
updated: 2026-10-04T05:30:00.000Z
tags:
  - agent-control
  - built-in-apps
  - photos
links:
  - architecture/specs/built-in-app-agent-manifest
last_updated: 2026-10-14
maturity: preview
---

# Photos App Agent Control

## Status

The package migration moves the existing implementation into `apps/photos/`, with
component-owned commands/state and the shared SDK/lifecycle. The package owns
its layout, root, real operation/pixel/history models, Markdown and tests.
The Feature/Registry/proxy/AI JSON layers are removed. This migration also fixes a
reproduced duplicate controller connection.
Current host suite: **31 pass**; installed migration evidence is tracked separately.
Historical test-laptop qualification below does not qualify changed source. Omitted
operations remain explicit gaps, not fixes implied by a directory move.

## Architecture & Shared Contract

Photos follows the unified desktop agent-control execution architecture:

```text
structured Command/State
  → OsPhotosApp helper fields / shared ApplicationContract
  → PhotosModel + semantic UI binding (bindCommand)
  → DOM presentation (navigation rail, header toolbar, adjustments/tools cards, canvas viewport)
```

Human controls (rail buttons, toolbar icons, adjustment sliders, paint tools, keyboard shortcuts) and agent automation execute through the identical domain engine:

1. **Real operation model (`PhotosModel`)**:
   - Single source of truth for active workspace (`view`, `edit`, `paint`), raster paint tool, primary/secondary colors, brush stroke width, non-destructive adjustments, viewport zoom mode/factor, geometric transforms, selection marquee, and document metadata.
   - Manages bounded undo/redo history using `BoundedPhotoHistory`, enforcing entry count and memory byte limits.
   - Propagates changes to subscribers and fires delegate callbacks without polluting direct DOM manipulation.
   - Preserves dirty state upon save failure or cancellation, guaranteeing truthful document persistence metrics.

2. **Component-owned capabilities**:
   - Fourteen `command` and three `state` fields describe strict bounded input
     beside the existing execution/verification callbacks.
   - Build-time extraction does not execute those callbacks. A regression
     compares all seventeen generated schemas with the frozen runtime schemas.
   - Verification retains its actual scope: editor/model state for editing
     controls, independent byte-digest readback for explicit-path persistence.
     This is not a claim of pixel verification for every drawing operation.

3. **Shared lifecycle**:
   - ComponentBase registers after construction, carries exact component/live
     scope and readiness, and disposes registrations/subscriptions on close.
   - The real UiController rejects duplicate IDs within the same scope.
   - No app-owned registry, second proxy connection or manual attach remains.

4. **Shared UI & Human Parity**:
   - Interactive DOM elements (navigation rail buttons, zoom presets, transform buttons, adjustment reset, crop actions, undo/redo buttons) are bound via `bindCommand` from `ComponentBase`.
   - Dynamic region updates release owned bindings cleanly via `releaseCommandBindings`.

## Supported User Jobs & Semantic Capabilities

| Command ID | Input Schema | Verified Outcome |
| :--- | :--- | :--- |
| `photos.workspace.set` | `{ workspace: "view" \| "edit" \| "paint" }` | Active workspace switches with verification. |
| `photos.zoom.set` | `{ mode: "fit" \| "fill" \| "actual" \| "custom", factor? }` | Viewport zoom mode and scale factor update within 0.05x-32x bounds. |
| `photos.transform` | `{ kind: "rotation" \| "flipX" \| "flipY", amount? }` | Geometric transform applies to canvas and pushes undoable history. |
| `photos.adjustment.set` | `{ property, value }` | Non-destructive filter updates within property-specific bounds. |
| `photos.adjustments.reset` | `{}` | All adjustments revert to default neutral baseline. |
| `photos.tool.set` | `{ tool }` | Active raster tool switches (`brush`, `eraser`, `eyedropper`, etc.). |
| `photos.brush.set` | `{ primaryColor?, secondaryColor?, strokeWidth? }` | Brush palette and stroke width (1-80px) configure cleanly. |
| `photos.crop.apply` | `{}` | Active selection trims document bounds; requires unrotated baseline. |
| `photos.selection.cancel` | `{}` | Clears active selection marquee. |
| `photos.paint.clear` | `{}` | Clears raster paint layer while preserving underlying photo. |
| `photos.undo` | `{}` | Undoes last adjustment, transform, crop, or paint operation. |
| `photos.redo` | `{}` | Redoes previously undone operation. |
| `photos.save` | `{ filePath?, replace? }` | Writes the picture whole and reads its SHA-256 back. An original photo or any other existing file is replaced only with `replace: true`. |
| `photos.export` | `{ filePath?, replace? }` | Writes a copy in the format of the ending (PNG, JPEG, WebP, BMP), or a new file in Pictures when no path is given, with the same proof. |

### Meaningful State Readers

- `photos.state`: Synchronously returns `{ workspace, tool, zoomMode, zoom, rotation, flipX, flipY, hasImage, dimensions, primaryColor, secondaryColor, strokeWidth, hasSelection, selection, isDirty, canUndo, canRedo }`.
- `photos.adjustments`: Synchronously returns current non-destructive filter values `{ brightness, contrast, saturation, grayscale, sepia, blur, hue }`.
- `photos.history`: Synchronously returns `{ canUndo, canRedo, undoCount, redoCount, bytes }`.

## Capability Inventory & Honest Gaps

### Closure plan (2026-10-04)

Extend the existing component helpers, operation model and delegates, not another
agent handler or metadata registry.
Document open and tab lifecycle use the existing shell file/tab helpers.
Raster gestures use bounded source-image coordinates with explicit tool/path
or text inputs; human pointer previews and semantic completion share the same
raster helpers and history commit. Selection, pan and compare expose only the
small state needed for deterministic verification. Verify edits through decoded
saved pixels/dimensions, not command dispatch or dirty flags alone. Keep missing
coverage explicit until these installed flows pass.

Canvas pixel APIs operate independently of the display transform; source-image
coordinates therefore remain distinct from viewport/pointer coordinates.
References: [Canvas pixel readback](https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D/getImageData)
and [pixel restoration](https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D/putImageData).

- **Implemented Features**: Workspaces, viewport scaling modes, 90-degree rotations, horizontal/vertical flips, 7 non-destructive image adjustments with live preview and compare, raster tool selection, brush customization, selection marquee dismissal, crop execution, paint clearing, bounded undo/redo history, and durable save/export with verified readback.
- **Omitted UI Operations (Known Gaps)**:
  - `open`: Interactive file-picker dialog flow (<kbd>Ctrl</kbd>+<kbd>O</kbd> / toolbar Open button).
  - `saveAs`: Interactive file-picker dialog flow for choosing new destination path and file format.
  - `selectionCreation`: Interactive mouse/touch dragging marquee rectangle across canvas coordinates.
  - `paintStrokes`: Pointer event streams for raster drawing (pencil/brush stroke paths, flood fill coordinate click, eraser paths).
  - `shapes`: Interactive placement and bounding box resizing for line, rectangle, and ellipse shapes.
  - `text`: Interactive on-canvas text box placement, keyboard text typing, and font rasterization.
  - `pan`: Interactive viewport drag-panning when image exceeds stage bounds.
  - `compare`: Press-and-hold gesture on Compare button to temporarily view original unedited canvas buffer.

## Host & Live Verification

- **Host suite**: `just test-app org.appmage.Photos` runs the package's 31
  image/model, actual-component, schema parity, lifecycle, shared binding,
  durable-save/failure and fixture-safety tests.
- **Image model tests**: `apps/photos/tests/photo-editor-model.test.js`
  (viewport projection, coordinate normalization, filter clamping, history limits,
  flood-fill boundary and bounded serialization/rendering).
- **Shared Binding Tests**: `tests/command-binding.test.js` (verifies human/semantic shared executor parity, duplicate binding guards, and dynamic region disposal).
- **Installed checkpoint**: `just test-photos-live <instance> 1000` uses native-window and UI-controller preflight, an owned UUID/new launch and exact ready controller/generation. It tests actual Edit/Fit/Reset buttons, semantic state, invalid input and stale generation. A synthetic non-square 32x16 PNG rotates to 16x32; saved/exported files are independently checked for dimensions and SHA-256. Success is emitted only after the exact native window and controller disappear and owned files are removed. Interactive paint/crop/pickers/download completion are not covered by this run.
