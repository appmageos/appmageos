---
title: Photos and Paint Architecture
description: Architecture and performance contracts for the unified Photos viewer, non-destructive editor, and raster Paint workspace.
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: concept
---

# Photos and Paint Architecture

## Purpose

`org.appmage.Photos` is the default raster-image experience for AppMageOS. It
combines a fast viewer, a non-destructive photographic adjustment workspace,
and a familiar Paint workspace in one singleton application. `org.appmage.Draw`
remains a vector whiteboard and diagram editor; it does not provide the raster
engine for Photos.

## Design contracts

- Interactive edits operate on a retained document model. Pointer movement and
  adjustment sliders never serialize the complete image or perform file RPCs.
- The display canvas is a viewport, not the document. Document coordinates are
  transformed through a single zoom/pan mapping and rendering is clipped to the
  visible viewport.
- Photo adjustments remain parameters until flatten/save. The original decoded
  bitmap is not repeatedly rewritten while a slider moves.
- Paint strokes are retained commands while active and committed through
  bounded raster checkpoints. Undo memory has both entry and byte ceilings.
- Image decoding is asynchronous. A generation token prevents late decoding of
  a previous tab from replacing the active document.
- Save/export uses `toBlob()` and binary transport at the document boundary;
  data URLs are not used by the interactive rendering loop.
- The application uses the shared AppMage file capability, theme, menu,
  singleton-window, keyboard and close-confirmation contracts.

## Component model

The client is divided into a shell surface, `PhotoDocument`, `PhotoHistory`,
`PhotoViewport`, and tool controllers. The shell owns workspace navigation and
dialogs. The document owns source pixels, adjustment parameters, paint layers,
selection state and dirty state. The viewport owns device-pixel-ratio sizing,
fit/zoom/pan transforms and compositing. Tools convert pointer coordinates once
and emit document commands.

Library indexing and thumbnail generation are per-user services. They watch
configured image roots through the existing file-watch service and cache
thumbnails below `XDG_CACHE_HOME`; no gallery timer scans the filesystem.
Large-image thumbnail and final transform work may use libvips, whose
demand-driven pipeline avoids retaining every intermediate image in memory.

## Performance budgets

- No idle polling and no animation frame loop while content is unchanged.
- Pointer-to-preview target: under 16 ms at 1080p on the development VM.
- Slider preview coalesces to at most one render per animation frame.
- Device-pixel ratio is capped for preview surfaces; export always uses document
  resolution.
- Undo defaults to 64 commands and 128 MiB of raster checkpoints, evicting the
  oldest complete transaction first.
- Thumbnail decode concurrency is bounded and work is cancelled when a library
  view is replaced.
- Tabs store paths and lightweight editor parameters in browser state, never
  complete source images.

## Format policy

PNG, JPEG and WebP are required read/write formats. BMP, GIF, SVG and AVIF are
read-only until their decoder and animation/security behavior is qualified on
the exact WebKitGTK image. Animated formats open as a still image initially and
must be exported explicitly as a flattened still. JPEG export always warns when
transparency will be flattened.

## Delivery sequence

1. Replace the base64 prototype with the retained document/viewer foundation.
2. Add non-destructive adjustment and transform controls.
3. Add Paint tools, selections, layers and bounded undo.
4. Add event-driven library indexing, thumbnails and metadata.
5. Qualify large images, remote sessions, accessibility and recovery behavior.

The first implementation supports drawing crop bounds. Moving and resizing a
floating selection through eight direct-manipulation handles remains the next
selection milestone; it must create one bounded undo transaction only when the
gesture completes.
