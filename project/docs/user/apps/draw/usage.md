---
title: Draw usage and safety
description: Element identity, document tabs, viewport coordinates, clearing and persistence.
guide: user
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/draw/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Resolve the active tab/path before changing the element graph or saving. Element
IDs are document-local and survive save/reload and undo/redo. Select/move uses an
exact element ID and bounded document-coordinate deltas. Screen coordinates
differ from document coordinates when the canvas is zoomed or panned.

Clear Canvas asks first. What you agree to counts for the drawing as it was when you were asked: if it
was changed or closed meanwhile, nothing is done and Draw says so. The Assistant passes back the
`document` it read in `draw.tabs`, to `draw.canvas.clear` and to `draw.tab.close` with
`discardChanges: true`; when the drawing is another one by then, the answer is `STALE_TARGET`.
Only clear or discard a dirty tab with user intent. Preserve/checkpoint user
content before destructive operations. Undo history is bounded, not a backup.

## Save

If another window or app changed the file since it was opened, Save asks:
Replace, Save As, or Cancel. `document.save` is refused then with
`FILE_CHANGED`.

Save keeps the drawing editable. A name typed without an ending is saved as
`.excalidraw`. A new tab always starts empty. An agent saves a new drawing with
`draw.document.save-as`, which never replaces a file, and one that has a file with
`document.save`.

## What Draw opens

Draw opens its own drawings. A file made by Excalidraw opens as a new unsaved
copy: its rectangles, diamonds, ellipses, lines, arrows, pen strokes, text
and upright pictures are converted, and Draw names what it could not show. The
original is never written; saving the copy asks for a name. Any other JSON is
refused and left as it is.

A drawing can hold 10,000 shapes. A file with more opens and saves whole, but no
more can be drawn in it.

## Move around

Two fingers on a touchpad or the mouse wheel move the view; with **Shift** the wheel
goes sideways. Pinch, or hold **Ctrl** and turn the wheel, to zoom at the pointer. The
**+** and **-** keys zoom too. Holding **Space** and dragging, or dragging with the
middle button, moves the view as well. **Ctrl+Y** or **Ctrl+Shift+Z** does an undone
step again.

## Change a shape

Choose **Select** (V) and click a shape. A frame shows it is selected.

- Drag it to move it. Drag a corner to resize it: the opposite corner stays. A
  circle or a text keeps its proportions. The shape follows the pointer.
- Colour, fill, width, opacity and style in the toolbar show the selected
  shape's and change it. With nothing selected they are for the next shape.
- **Ctrl+D** makes a copy beside it. **Delete** or **Backspace** deletes it.
  The same two are in the toolbar and the menu.

Each is one step for Undo. One shape is selected at a time. An agent uses
`draw.element.move`, `.resize`, `.duplicate`, `.delete`, and `draw.style.set`
with the `elementId`, read from `draw.elements`.

## Pictures

**Insert picture** puts a PNG, JPEG, WebP or GIF file into the drawing. **Ctrl+V**
pastes a copied picture, picture files copied in Files, or text. The new element is
selected, so it can be moved and sized at once; a picture keeps its proportions.

The drawing keeps its own copy, so it opens anywhere and the original file is never
touched. A side longer than 2,000 pixels is scaled down, and a JPEG loses its camera
details, such as the place. A drawing can hold about 8 MB of pictures; Draw says so
when one more does not fit. A file that names a picture by an address shows an empty
frame: Draw loads nothing from the network.

**Ctrl+C** copies the selected shape; paste it into any drawing. An agent uses
`draw.picture.insert`, `draw.element.copy` and `draw.paste`.

## Background

Every drawing has a background colour (**Background** in the toolbar,
`draw.background.set`). It is part of the drawing: saved with it, undone with
it, and used by every export and print.

## Export and print

**Export PNG** and **Export JSON** ask where to save, then say where the file
went. A PNG holds the whole drawing at its own size, whatever part is in view
and at whatever zoom, on its background, without the grid. A drawing wider than
16,000 pixels is scaled down to fit. **Print** (**Ctrl+P**, `draw.print`) opens the
print window with the same picture.

`draw.export.png` and `draw.export.json` without a `filePath` write to the
Pictures or Documents folder under the drawing's name, never over an existing
file, and return the path. A `filePath` must end in the right ending.

## After a crash

Unsaved changes are kept on this computer about a second after you make them. If the
app or the computer stops without asking, the next start brings each unsaved drawing
back in its tab, still unsaved, and says so. The file itself is not changed until you
save. *Don't Save* gives the changes up for good. Undo starts anew after a crash.

If the changes can't be kept, for example because the disk is full, the app says so
once. Save your work then: a crash could lose it.

[Overview](../draw.md) · [Development](development.md)
