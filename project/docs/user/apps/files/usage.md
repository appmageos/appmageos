---
title: Web-Native File Manager
description: Navigating folders, switching view modes, and working with files.
guide: user
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/files/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Web-Native File Manager

Navigating folders, switching view modes, and working with files.



## Open File Manager

- Click the **Files** folder icon on the dock.
- Press `Super + E`.
- Open **App Launcher → File Manager**.

## Features & Navigation

The Web-Native File Manager provides folder navigation and file operations:

### Navigation Pane
- **Quick Access**: Direct sidebar links to *Desktop*, *Documents*, *Downloads*, *Pictures*, *Videos*, and *Music*.
- **Storage Drives**: Access local and removable storage exposed by the current file service. Integrated `rclone` cloud drives remain roadmap work.

### View Modes
- Toggle between **Grid Icon View** and **Detailed List View**.
- A dual-pane `F3` workflow is not implemented in the current Technical Preview.

## Everyday actions

- **Navigate**: click a folder, use the breadcrumb bar or sidebar, type a path, use back / forward / up (`Backspace` goes to the parent).
- **View**: icon, grid (details) or tree; sort by name, size, type or date; `Ctrl + H` shows or hides dot-files; `Ctrl + P` toggles the preview panel.
- **Tabs**: `Ctrl + T` opens a tab, `Ctrl + W` closes it (the last tab stays open).
- **Create**: right-click &rarr; **New Folder** / **New File**. A name that already exists is refused; it never overwrites.
- **Rename** (`F2`): if the new name exists you are asked before it is replaced.
- **Copy / cut / paste / drag**: if a name already exists in the destination you are asked before it is replaced. Large copies run in the background.
- **Trash**: `Delete` moves to the Trash and can be restored from there. `Shift + Delete` deletes permanently after you confirm. Your home folder and the standard folders (Documents, Downloads, &hellip;) cannot be deleted from the file manager.

## Quick Look

Select a file and press <kbd>Space</kbd> to see it in a large card over everything: pictures, text and code, Markdown,
PDFs, audio, video, archives and folders. The same works on desktop icons, on a file or folder picked out in the
launcher's search results, and on a file in a file picker ("Open…" in any app); there it opens over the launcher or the
picker, and closing it brings you back to the same place. In Quick Look:

- <kbd>Space</kbd> or <kbd>Esc</kbd> closes it; <kbd>←</kbd> <kbd>→</kbd> go to the previous or next file.
- <kbd>Enter</kbd> or **Open** opens the file in its app.
- For a picture, **Copy text** reads the text in it, on this computer, shows it beside the picture and copies it.

<kbd>Ctrl</kbd>+<kbd>Space</kbd> adds the focused file to the selection, or takes it out.

## Agent and Automation Control

Files publishes component-owned command and state helpers through the shared app contract. The toolbar, hotkeys, menu, inline editors, clipboard and drag-and-drop run the same commands an agent would. File-operation verifiers use real filesystem listings, metadata, task results and, where supported, SHA-256 digests rather than click delivery alone. See [Files](../files.md) and [search](search.md).

Discover the generated Files contract for exact command IDs and schemas. It covers
folder/history navigation, view/sort/panel preferences, live tabs and selection,
entry inspection, create/rename/transfer, Trash/restore, named permanent deletion,
search and archives. Static contracts describe capabilities; live state describes
the current window/tab/load and bounded entries.

### Safety rules

- Name collisions are **refused by default**. Replacing needs `onConflict: "replace"`, which the interactive dialogs supply only after you confirm.
- Your home folder, the standard folders and the Trash folder itself can never be deleted, trashed or moved by one command. Emptying the whole Trash is not available to agents.
- Restore refuses to replace an occupied original location.
- Copy and move wait up to 25 seconds for the background task to show its effect; a longer copy still finishes, but the command reports a timeout.

### Not available to agents

Search and archive compress/extract have semantic commands; consult their generated schemas and completion evidence. Opening files/association changes, typing into the embedded terminal, cloud drives/mounts, permission workflows and emptying the whole Trash do not have exhaustive Files semantic-job coverage. Some are supported by shared RPC/UI paths, but this is not a blanket qualification claim. Clicking a tab in the tab strip is handled by the shared window shell.

Showing or hiding the embedded terminal drawer is an agent command (`files.terminal.set-open`) and `files.state` reports its bounded `terminal` state. The drawer starts one shell of its own, in the folder that was open when it first appeared, and ends that shell when the Files window closes; it never adopts your Terminal app sessions. It does not follow later folder changes (`followsFolder: false`): changing folders never types a `cd` into the shell, because a running program would receive it.

## Names that already exist

Files never silently replaces something. Renaming or moving onto a name that already exists is refused and both items stay
as they were; you are asked before anything is replaced. Restoring from the Trash to a place where something with the
same name now exists is also refused, and the item stays in the Trash. If a folder cannot be opened, Files stays in the
folder you were in and your Back and Forward history is unchanged.

## Expected behaviour (the rules the tests check)

These rules are what Files promises. The code and its tests implement them; a test names the rule it checks
(for example "usage: B2").

### Copy, move, rename, Trash and delete

- **B1. The replace question is complete.** Before a paste or a drop, Files reads the destination folder again,
  hidden files included, whatever the view shows. The question names every item that would be replaced (the first
  few by name, then "and N more"). Nothing that the question did not name is ever replaced. If you cancel, nothing
  is copied or moved.
- **B2. Every failure is shown.** A paste, drop, rename, move to Trash, restore or delete that fails, fully or in
  part, shows a message. A refused name, a missing item or a permission error is never only written to a log.
- **B3. Partial results are counted.** When some items of a group succeed and some fail, the message says how many
  succeeded and names the first one that failed with its reason (for example "Moved 2 of 3 items to the Trash.
  "locked" could not be moved (EACCES)."). The folder view is refreshed first, so it shows what really happened.
- **B4. Protected folders.** Your home folder, the folders above it, the standard folders (Desktop, Documents,
  Downloads, Pictures, Music, Videos) and the Trash folders cannot be deleted or moved to the Trash. The file
  service itself refuses this, so the rule also holds for the Assistant and for other apps, not only for the Files
  window.

### Showing names and previews safely

- **S1. Names are text.** A file or folder name is always shown as plain text: in the list, the breadcrumb bar,
  the tabs, dialogs and the Open With menu. A name such as `<img src=x onerror=…>` shows those characters and runs
  nothing.
- **S2. Previews never run the file's code.** Markdown is shown after removing scripts, event handlers and
  `javascript:` links. An HTML file is shown with its markup and styles in a sandbox with scripts turned off and no
  access to Files or the OS; **Source** shows its text. An SVG is shown as a picture, so a script inside it never
  runs. Files served for preview carry a sandbox policy, so even opening one directly cannot reach the OS.

### Selection and keyboard

- `Ctrl + A` selects every item in the folder; `Esc` clears the selection.
- Arrow keys move the focus; `Shift` + arrows extends the selection; `Ctrl + Space` adds or removes the focused item.
- `Enter` opens, `F2` renames, `Delete` moves to the Trash, `Shift + Delete` deletes after you confirm.
- There is no Undo command. Moving to the Trash is the undoable way to remove something: restore it from the Trash.

