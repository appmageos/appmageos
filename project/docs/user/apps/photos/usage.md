---
title: Photos usage and safety
description: Image workspaces, document identity, saving and honest verification limits.
guide: user
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/photos/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Open a supported image and confirm its active tab and dimensions before editing.
View, Edit and Paint are internal workspaces. Zoom/pan are viewing state;
adjustments, rotations/flips, crop and paint affect exported image data. Undo history is bounded by
entry count and memory; an evicted operation cannot be recovered through Undo.

## Looking through a folder

The arrow keys, **Page Up** and **Page Down**, or the two arrows in the toolbar show
the previous and next picture of the same folder, in name order; after the last comes
the first. The new picture takes the tab's place. A picture with unsaved changes keeps
its own tab. **+** and **-** zoom, **Ctrl+0** shows the actual size. The Assistant uses
`photos.picture.step`.

## The folder view

**Folder** in the rail shows all pictures of a folder as small previews in name order: the folder of the
open picture, or your Pictures folder when none is open. Photos also starts with your Pictures folder when it is
opened without a picture and there are pictures in it. A folder opened with Photos is shown the same way.
**Choose folder** shows another one. The view follows the folder when files come, go or change. A file that
can't be shown small keeps its icon. View, Edit and Paint
lead back to the picture; its unsaved changes are untouched meanwhile.

| To | Do |
| --- | --- |
| Open a picture | Double-click it, or press **Enter** |
| Select one | Click it, or move to it with the arrow keys, **Home** and **End** |
| Select more | **Ctrl**+click adds or takes out one; **Shift**+click, or **Shift** with the arrow keys, selects everything in between; **Space** adds or takes out the one with the outline |
| Select all, or none | **Ctrl+A**, **Escape** |
| Move the selected ones to the Trash | **Delete**. It asks first when one of them is open with unsaved changes |
| Take the last deletion back | **Ctrl+Z**, or **Undo** in the bar |

A picture that can't be moved to the Trash stays and stays selected, and the app says how many. Taking back
never replaces a file that has come into the old place.

The Assistant uses `photos.folder.show`, `photos.folder.close`, `photos.folder.open`, `photos.folder.select`,
`photos.folder.trash` and `photos.trash.restore`, and reads `photos.folder`.

## Slideshow

**Slideshow** (**F5**) fills the screen with the pictures of the folder, one after another, five seconds each, and
starts again after the last. It begins with the selected picture, or the open one; with several selected it shows
only those. The buttons appear when the pointer moves.

| To | Do |
| --- | --- |
| Show the next or previous one | **→** **←**, **Page Down** **Page Up** |
| Pause and go on | **Space** |
| End it | **Escape** |

It shows the saved files and changes nothing. A picture that can't be read is passed over; when none can be read
it ends and says so. When the system refuses the full screen, it fills the window. The Assistant uses
`photos.slideshow.set` and reads `photos.slideshow`.

## Do something with a picture

In the menu: **Copy** (Ctrl+C) and **Print** (Ctrl+P) take the picture as it looks now,
changes included. **Set as desktop background** and **Show in Files** use its file, so a
changed picture must be saved before it can be the background. **Move to Trash**
(Delete) shows the next picture afterwards; it asks first when changes would be lost.
Take a file back from the Trash in Files. Sharing with another app is not there yet.

The Assistant uses `photos.copy`, `photos.print` (the person chooses the printer),
`photos.background.set`, `photos.show-in-files` and `photos.trash`, which needs the open
picture's own `filePath`.

## Crop

In **Edit**, choose **Select crop** and drag over the part to keep, then **Apply crop**
or **Enter**. **Escape** gives the choice up. It works on turned and flipped pictures
and on pictures of any size, and is one step for Undo. The Assistant marks the area
with `photos.crop.select`, in pixels of the picture as it is shown.

## Paint

**Brush** and **Pencil** draw while you drag; a click leaves a dot. **Eraser** takes away only
what was painted, never the picture. **Pick color** takes the colour of the picture as you see
it. **Text** stands upright also on a turned picture, and grows with **Size**. Each stroke,
shape, fill or text is one step for Undo; a stroke that changes nothing is none. Hold
**Compare** in **Edit**, with the pointer, **Space** or **Enter**, to see the picture without
its adjustments and paint.

The Assistant paints with `photos.paint.add`: strokes, lines, rectangles, ellipses, fills and
text, in pixels of the picture as it is shown, with a colour and width of their own; your brush
stays as it was. `photos.color.pick` reads a colour and `photos.original.show` compares.
`photos.zoom.set` with `center` moves a zoomed picture, as you do by dragging it.

## Saving

An edited picture stays unsaved until it is really in a file. Closing the tab or
the window, logging out, restarting and shutting down all ask first, and a save
that failed keeps the picture, its name, its place and every edit, and says why.

- **The original photo is yours to replace.** The first Save over a photo you
  opened asks: *Save a copy…*, *Replace* or *Cancel*. After you chose Replace, or
  saved under a new name, later saves of that tab write without asking.
- Save on a picture nobody edited writes nothing: the file keeps every byte.
- If another window or app changed the file since it was opened, Save asks before
  it undoes that change.
- A file is replaced whole and read back, so a full disk or a crash leaves the
  file that was there. Pictures of any size are saved in your home folder.
- *Export copy…* asks for a place and a format, writes a copy as the picture
  looks now, and leaves the open document as it is.

For the Assistant: `photos.save` and `photos.export` ask nothing. They refuse to
replace an original (`ORIGINAL_NOT_REPLACED`) or any other existing file
(`FILE_EXISTS`) unless `replace: true` is given; pass it only when the person wants
that file replaced. Without `filePath`, `photos.export` makes a new file in
Pictures and returns its path.

## Formats

| Kind | Opens | Saves |
| --- | --- | --- |
| PNG, WebP | yes | yes, with transparency |
| JPEG, BMP | yes | yes; clear parts become white |
| GIF, SVG, AVIF, ICO | yes (a moving GIF shows its first picture) | no: save the edited picture as a new file |

The ending of the name decides the format, and the file really is of that kind.
Any other ending is refused before anything is written. What is saved is what the
stage shows: paint, adjustments, crop, turns and flips. A file that can't be read
is named on the stage and is never changed.

An edited JPEG keeps the camera's notes (date, place, camera). The small preview
inside them is removed, because it would still show the picture before the edit.
Saving as another kind leaves these notes out.

## A question is about one picture

When you agree to lose or replace something, that counts for the picture as it was when you
were asked. If it was edited, renamed or closed meanwhile, for example by the Assistant,
nothing is done and Photos says so. A picture edited while its file goes to the Trash keeps
its tab and its changes.

For the Assistant: `photos.state` and `photos.tabs` give each picture's `document`. Pass it
back with `replace: true`, with `discardChanges: true` (`documents` for `photos.folder.trash`)
and to `photos.adjustments.reset` and `photos.paint.clear`. When the picture is another one by
then, the command answers `STALE_TARGET` and does nothing: read the state again.

## Several pictures at once

Each tab keeps its own edits, zoom and undo steps while another one is in front.
Drop pictures on the window to open each in its own tab; a file that is no picture is
named. The Assistant uses `photos.open`, `photos.tab.close` and reads `photos.tabs`.
`photos.state` says what the window shows, also when a file can't be shown.

Undo steps of hidden tabs share one memory limit; when it is full the oldest steps
go first, never the edits. A new tab has no picture: open one, or choose Paint for
a white sheet.

## Brush colours

`photos.brush.set`, `photos.paint.add` and the colour picker accept a six-digit hex colour
(`#rrggbb`). A three-digit `#rgb` is expanded, and both are stored in lower case.
Any other value, such as a colour name, a CSS function or markup, is refused with
`INVALID_COMMAND_INPUT`, and the brush (colour and width) stays unchanged.
File names are shown as text.

Installation tests use temporary images and do not
modify the user's photo documents. External file fixtures are copied before use.

## After a crash

Unsaved changes are kept on this computer about a second after you make them. If the
app or the computer stops without asking, the next start brings each unsaved picture
back in its tab, still unsaved, and says so. The file itself is not changed until you
save. *Don't Save* gives the changes up for good. Undo starts anew after a crash.

If the changes can't be kept, for example because the disk is full, the app says so
once. Save your work then: a crash could lose it.

[Overview](../photos.md) · [Development](development.md)
