---
title: Draw Vector Editor Architecture
description: Architecture, performance contracts, interaction model, and delivery plan for the AppMageOS retained-vector editor.
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: concept
---

# Draw Vector Editor Architecture

## Decision

`org.appmage.Draw` will be replaced, not incrementally extended. The existing
component is a viewport-sized Canvas 2D sketchpad backed by loosely typed
records. Its Select tool has no implementation, shape completion can run twice
through bubbling pointer handlers, undo is incomplete, export captures the
viewport rather than document bounds, and the model has no stable transforms,
groups, layers, pages, connectors, or migrations.

Draw remains distinct from Photos/Paint. Photos owns raster viewing and pixel
editing. Draw owns vector illustration, diagrams, whiteboards, wireframes, and
technical canvases.

The editor will use an AppMage-owned retained scene engine with DOM-based OS
chrome. Embedding the complete Excalidraw or tldraw UI is rejected for the core
implementation: both are valuable compatibility and product references, but
their React UI/runtime, design system, persistence assumptions, and dependency
surface would duplicate AppBuilder and weaken OS theme, accessibility, remote
session, singleton, and file-capability contracts. tldraw explicitly exposes a
provider/component override architecture, demonstrating the amount of runtime
surface an embedding must adopt; Excalidraw remains the interchange target,
not the internal model. See [tldraw UI components](https://tldraw.dev/sdk-features/ui-components)
and [Excalidraw developer documentation](https://docs.excalidraw.com/).

## Product surface

The desktop layout has five coordinated surfaces:

1. A compact vertical tool rail for Select, Hand, Draw, Line, Arrow, Shape,
   Connector, Text, Note, Frame and Image.
2. A contextual top bar for the selected tool or objects. It contains only
   frequent commands and collapses into an overflow menu at narrow widths.
3. An infinite canvas that receives pointer, pen, wheel and keyboard input.
4. A right inspector for geometry, appearance, typography, connector and
   export properties. It becomes a sheet on compact windows.
5. A left document panel for pages, layers, assets and reusable symbols. It is
   closed by default and becomes a sheet on compact windows.

Floating zoom, fit, minimap and page controls sit over the canvas without
reducing its layout area. The application uses document tabs because each tab
is a separately saved vector document. A shared launch window accepts new
documents as tabs; explicit New Window creates another shared instance.

## Required capabilities

### Selection and transforms

- Click, marquee, Shift multi-select, select-all and cycle through overlaps.
- Eight resize handles, rotation handle and draggable pivot.
- Move, rotate, scale, skew and numeric geometry editing.
- Shift preserves aspect ratio; Alt transforms about center; Ctrl temporarily
  suppresses snapping. Modifiers are derived from the live pointer event.
- Group/ungroup, lock/unlock, hide/show, duplicate and delete.
- Bring forward/backward, align, distribute and equalize dimensions/gaps.
- Selection outlines and handles render in an interaction overlay and never
  mutate document geometry until the command commits.

### Creation and editing

- Rectangle, ellipse, polygon, star, line, polyline, freehand and Bézier pen.
- Orthogonal and straight connectors anchored to shape ports. Moving a shape
  reroutes attached connectors deterministically.
- Editable text with font family, size, weight, alignment, line height and
  wrapping. Text editing uses a positioned DOM editor for IME and accessibility.
- Stroke/fill palettes, opacity, dash, caps, joins, gradients and shadows.
- Frames/artboards, pages, layers, nested groups and reusable symbols.
- Copy/cut/paste, duplicate, drag/drop images, clipboard SVG and style copying.
- Grid, rulers, guides, smart alignment lines, object/point snapping and
  configurable snap strength.

### Navigation and output

- Infinite pan, cursor-centered zoom, fit selection, fit page and zoom to 100%.
- Minimap for large documents and named page/frame navigation.
- Native `.appmagedraw` read/write; SVG, PNG and PDF export; SVG and
  `.excalidraw` import/export through explicit adapters.
- Export uses document or selection bounds and never includes editor grid,
  selection chrome or viewport-only overlays.
- Autosave/recovery writes debounced versioned snapshots through the existing
  file capability; pointer movement performs no RPC or serialization.

## Document model

The canonical document is versioned and independent of rendering:

```json
{
  "format": "org.appmage.draw",
  "version": 1,
  "document": { "id": "doc", "title": "Untitled" },
  "pages": [{ "id": "page-1", "name": "Page 1", "rootIds": [] }],
  "nodes": {},
  "assets": {},
  "symbols": {},
  "settings": { "grid": {}, "units": "px" }
}
```

Every node has a stable UUID, `type`, parent/page relationship, z-order,
visibility/lock state, a local affine transform, local geometry, style and
type-specific data. Children store order explicitly. Connectors reference
stable node IDs and named ports, never array indices. Assets are content
addressed and referenced by ID. Unknown fields survive load/save so newer
documents do not lose data when opened by an older editor.

Schema migrations are pure `vN -> vN+1` functions with fixtures. Excalidraw
records are translated at import/export and never leak into the internal scene
model. The old `{elements:[...]}` prototype format gets a one-time importer.

## Commands and history

All mutations go through typed commands such as `CreateNodes`, `TransformNodes`,
`SetStyle`, `ReorderNodes`, `GroupNodes` and `DeleteNodes`. A transaction stores
minimal before/after patches and affected IDs, not a serialized copy of the
entire document. Pointer gestures update ephemeral preview state and commit one
transaction at pointer-up. Compatible slider/keyboard changes coalesce within
a short transaction window.

History has both entry and byte ceilings, supports redo invalidation, and can
checkpoint the document periodically without retaining unbounded snapshots.
Autosave listens to committed revisions rather than pointer events.

## Rendering and performance

Rendering is demand driven with three layers:

- a cached background/grid layer;
- the retained scene layer;
- a cheap interaction overlay for previews, snapping, selection and handles.

A dirty-region scheduler requests at most one animation frame and becomes idle
when nothing changed. World-to-view matrices are computed once per frame.
Hit-testing first queries a spatial index, then performs type-specific geometry
tests in reverse paint order. Offscreen nodes are culled using world bounds.
Freehand input is simplified after capture and Bézier paths cache their
`Path2D`. Text measurement, connector routing and spatial-index rebuilds are
incremental and revision keyed.

The baseline target is 60 Hz manipulation at 1080p for 2,000 ordinary nodes,
interactive navigation for 10,000 nodes, under 100 ms document open for 2,000
nodes after asset decode, and zero CPU usage from the editor while idle. The
design must not require `OffscreenCanvas` or WebGPU because support must be
qualified on the exact WebKitGTK image; workers are optional acceleration, not
a correctness dependency.

Remote sessions use the same demand-driven frames and avoid high-frequency DOM
reconstruction. Pointer samples may be coalesced, but final pointer-up geometry
is never dropped. Large inspectors and layer trees patch changed rows rather
than rerendering wholesale.

## Accessibility and input

The canvas is paired with an accessible object/layer tree. Selected object
properties are native labelled controls. All commands are available through
menus or command search, not only keyboard shortcuts or right-click. Keyboard
users can traverse objects, nudge, resize, rotate, reorder and edit geometry.
Pen pressure is optional; mouse and touch remain complete input paths. Text
editing supports IME through the DOM overlay. Focus rings, control sizes,
motion, localization and RTL follow the built-in app contract.

## Security and persistence

- No dynamic third-party scripts or remote editor runtimes.
- File access uses existing scoped RPCs and authenticated user identity.
- Imported SVG is parsed through a strict allowlist: scripts, event handlers,
  external resources, foreign objects and unsafe URLs are rejected.
- Embedded images have decoded-pixel and file-size limits.
- Export never evaluates document strings as code.
- Clipboard and drag/drop inputs are treated as untrusted.

## Delivery gates

1. Foundation: schemas, migrations, geometry, matrices, commands, bounded
   history, viewport, renderer and spatial hit-testing.
2. Core editor: selection/transforms, shapes, pen, text, styles, snapping,
   clipboard and reliable save/recovery.
3. Diagram system: connectors/ports, groups, alignment/distribution, frames,
   pages and layers.
4. Interchange: old-format migration, SVG/PNG/PDF and Excalidraw adapters.
5. Qualification: accessibility, touch/pen, light/dark, RTL, remote desktop,
   large-document benchmarks and crash recovery.

No gate ships with a visible command that has no working implementation.
