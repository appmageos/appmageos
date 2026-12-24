---
title: Draw usage and safety
description: Element identity, document tabs, viewport coordinates, clearing and persistence.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/draw/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Resolve the active tab/path before changing the element graph or saving. Element
IDs are document-local and survive save/reload and undo/redo. Select/move uses an
exact element ID and bounded document-coordinate deltas. Screen coordinates
differ from document coordinates when the canvas is zoomed or panned.

Clear Canvas is destructive; the human interface retains its confirmation.
Only clear or discard a dirty tab with user intent. Preserve/checkpoint user
content before destructive operations. Undo history is bounded, not a backup.

Draw opens its own drawings. Any other file, also one made by Excalidraw, is
refused with a message and stays as it was.

Save a document as element JSON, or export PNG for a raster image. Explicit-path
writes use the owning verified file contract and readback; a digest does not by
itself prove every intended visual edit. Verify the saved graph or rendered
pixels according to the requested job. Native file pickers may need a human.

[Overview](../draw.md) · [Development](development.md)
