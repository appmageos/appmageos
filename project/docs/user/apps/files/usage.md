---
title: Web-Native File Manager
description: Navigating folders, switching view modes, and working with files.
guide: user
version: 0.2.0
last_updated: 2026-12-23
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
- **Cloud Drives**: the cloud drives you turned on.
- **Removable Media**: USB sticks, memory cards and external disks, each with an **Eject** button. They appear by themselves a few seconds after you plug them in. Click one to open it, also when it did not open by itself.

### View Modes
- Toggle between **Grid Icon View** and **Detailed List View**.
- A dual-pane `F3` workflow is not implemented in the current Technical Preview.

## Everyday actions

- **Navigate**: click a folder, use the breadcrumb bar or sidebar, type a path, use back / forward / up (`Backspace` goes to the parent).
- **View**: icon, grid (details) or tree; sort by name, size, type or date; `Ctrl + H` shows or hides dot-files; `Ctrl + P` toggles the preview panel.
- **Tree view**: the arrow beside a folder shows what is in it, below it. On the keyboard, the right arrow key opens a
  folder and the left one closes it.
- **Trash**: **Restore** and **Empty Trash** are above the list when the Trash is open.
- **Tabs**: `Ctrl + T` opens a tab, `Ctrl + W` closes it (the last tab stays open).
- **Create**: right-click &rarr; **New Folder** / **New File**. A name that already exists is refused; it never overwrites.
- **Menu without a mouse**: the Menu key or `Shift + F10` opens the right-click menu of the selected files. With nothing selected (`Esc`) it is the menu of the open folder.
- **Rename** (`F2`): if the new name exists you are asked before it is replaced.
- **Copy / cut / paste / drag**: if a name already exists in the destination you are asked before it is replaced. A copy or move runs in the background: the bar at the bottom shows how far it is, with a **Cancel** button. It goes on when you close Files.
- **Between programs**: files copied or cut in Files can be pasted on the desktop, in a mail, in a chat and in other Linux programs, and files copied or cut there can be pasted in Files.
- **Where a drop goes**: into the folder or sidebar place under the pointer, which is outlined, or else into the open folder. On the same disk a drop moves; to or from another disk (a USB stick, a cloud drive) it copies. Hold `Ctrl` to copy or `Shift` to move. A drop on the Trash moves to the Trash.
- **Print**: right-click pictures or text files &rarr; **Print** opens the print window, with each file on a new page. A PDF, an office document or a web page opens in its own app: print it there. `Ctrl + P` stays the preview panel here.
- **Trash**: `Delete` moves to the Trash and can be restored from there. Something on another disk, such as a USB stick, is copied to the Trash in the background and checked before it leaves that disk; the bar at the bottom shows how far it is. `Shift + Delete` deletes permanently after you confirm. Your home folder and the standard folders (Documents, Downloads, &hellip;) cannot be deleted from the file manager.

## Moving to a cloud drive or another computer's folder

A move to another disk removes the original only after the copy is complete and confirmed.

- **Cloud drives** (Settings &rarr; Cloud Drives): a file is first kept on this computer and then uploaded. A move waits for
  that: the bar at the bottom says that it is waiting for the upload, and each original goes only when the service has the
  copy. Without a network it goes on waiting, for up to a day. When you cancel, sign out or switch the computer off before
  the end, the originals stay where they were, and what was already copied is uploaded later by itself.
  While a move waits, a USB stick that it comes from cannot be ejected; cancel the move to get the stick back.
- **Names on a cloud drive**: many services take "Report.pdf" and "report.pdf" for the same file. Files refuses a new name that
  differs from an existing one only in capitals. A file that another computer has just added is seen after one or two minutes;
  until then Files cannot warn about it.
- **Empty folders**: Amazon S3 and Backblaze B2 keep no empty folders. An empty folder inside a moved folder is not kept there.
- **Copies** to a cloud drive end as soon as they are on the drive in Files. The upload goes on after that: the bar at the bottom
  says "Copied, still uploading" until the service has everything. Keep the original, and the computer on, until then. If the power goes in the
  first half minute, such a copy can be lost.
- **Shared folders of other computers and cloud programs you set up yourself**: the server says when it has a file, and
  Files cannot check whether the server has also written it to its disk. For a cloud program that Files cannot ask, a
  move keeps the original and says so. Delete it yourself when you have seen the copy in the service.

## The open and save window

When an app asks for a file or a folder, the window that opens can search the shown folder by name and sort by name,
type, date or size. When you save, or choose a folder, **New Folder** makes one in the shown folder and opens it.

## Previews

Pictures (PNG, JPEG, WebP, GIF, BMP, TIFF) and videos show a small preview in every view. The ordinary icon is
there first; a file that is broken, very large or slow to read keeps it. Previews are made for what is on screen
only, and follow the file when it changes. Files in private places (for example `~/.ssh`), on cloud drives and on
network folders have none.

They are kept on this computer, at most 256 MB; clear them in **Settings** with the other caches. Previews of files
on a USB stick are not kept.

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
- Your home folder, the standard folders and the Trash folder itself can never be deleted, trashed or moved by one command. Emptying the whole Trash is an operation of its own, and the Assistant asks before it.
- Restore refuses to replace an occupied original location.
- Read-only is asked of the folders a command names, not of the folder that is open. A command that would write to a read-only folder, or take something out of one, is refused as a whole and names that folder.
- Copy, move, delete and archive commands answer `state: "completed"` when the work ended while they waited, and `state: "running"` with a `taskId` when it goes on. Running is not done: read the task again before you say so. `files.task.cancel` stops one.

### Beyond the window's own commands

Opening a file, permissions, plugged-in disks, emptying the Trash and typing into the drawer's shell are operations of the
system that the Assistant uses too. Emptying the Trash and typing into a shell are asked about first. Changing the default
app belongs to Open With, cloud drives to Settings.

Showing or hiding the embedded terminal drawer is an agent command (`files.terminal.set-open`) and `files.state` reports its bounded `terminal` state. The drawer starts one shell of its own, in the folder that was open when it first appeared, and ends that shell when the Files window closes; it never adopts your Terminal app sessions. Opening it answers which shell it is, so that the Assistant can type into it and read it; `files.state` names no shell. It does not follow later folder changes (`followsFolder: false`): changing folders never types a `cd` into the shell, because a running program would receive it.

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
  The same holds for a folder or file that does not open, Empty Trash, Compress and Extract. One refused action never
  covers the window. Compress asks before it replaces an archive with the same name; an archive of several items
  gets their folder's name, with a number when that is taken. Extract Here asks when something of the archive is
  already in the folder: keep both (the new one gets a number), replace, skip or cancel. Replace is not offered when
  one of the two is a folder.
- **B3. Partial results are counted.** When some items of a group succeed and some fail, the message says how many
  succeeded and names the first one that failed with its reason (for example "Moved 2 of 3 items to the Trash.
  "locked" could not be moved (EACCES)."). The folder view is refreshed first, so it shows what really happened.
- **B4. Protected folders.** Your home folder, the folders above it, the standard folders (Desktop, Documents,
  Downloads, Pictures, Music, Videos) and the Trash folders cannot be deleted or moved to the Trash. The file
  service itself refuses this, so the rule also holds for the Assistant and for other apps, not only for the Files
  window.

- **B5. No time limit.** A copy or move of any length runs to its end, however many items it has (up to 5000 chosen at
  once). Closing the Files window does not stop it. The progress counts what is on the disk, not what is still in memory.
- **B6. No half files.** An item gets its final name only when it is complete. After a cancel, an error, a full disk or a
  disk that was pulled out, no unfinished file is left under the final name, and leftovers are removed.
- **B7. A move never loses the original.** On another disk the copy is read back and compared first; the original is
  removed only then. If that fails, the original stays and the message says so.
- **B8. The free space is real.** The bar at the bottom shows the free space of the disk the open folder is on, or
  nothing when the disk does not say.
- **B9. One clipboard.** Copied and cut files are on the system clipboard, as a list of files with the usual copy or cut
  mark, so every program can paste them. Text or a picture copied later replaces them. Cut files leave their place and the
  clipboard only when the move succeeded; after a failed or cancelled move they can be pasted again. An installed app can
  copy files, never cut them.

### Plugged-in disks

- **U1.** A disk appears without opening Files again, and disappears when it is pulled out; no tab stays in its folder.
- **U2.** "You can remove it now" is shown only when everything is written and nothing uses the disk. Until then it says
  "Writing the last data. Do not remove it yet."
- **U3.** An eject that is refused says why, and names the program that still uses the disk.

### Showing names and previews safely

- **S1. Names are text.** A file or folder name is always shown as plain text: in the list, the breadcrumb bar,
  the tabs, dialogs and the Open With menu. A name such as `<img src=x onerror=…>` shows those characters and runs
  nothing.
- **S2. Previews never run the file's code.** Markdown is shown after removing scripts, event handlers and
  `javascript:` links. An HTML file is shown with its markup and styles in a sandbox with scripts turned off and no
  access to Files or the OS; **Source** shows its text. An SVG is shown as a picture, so a script inside it never
  runs. A PDF is drawn page by page as pictures, by the same engine as in Office: scripts, forms and links in it do
  nothing. One that is protected with a password or damaged says so. Files served for preview carry a sandbox policy,
  so even opening one directly cannot reach the OS.

### Selection and keyboard

- `Ctrl + A` selects every item in the folder; `Esc` clears the selection.
- Arrow keys move the focus; `Shift` + arrows extends the selection; `Ctrl + Space` adds or removes the focused item.
- `Enter` opens, `F2` renames, `Delete` moves to the Trash, `Shift + Delete` deletes after you confirm.
- `Ctrl + Z` takes back the last rename, move or move to the Trash of this window, then the one before it. The menu
  names what it takes back. It never replaces anything: if the old name or place is taken, you are told and the item
  stays where it is. A step whose item or old folder is gone is dropped, and so is a move back that started and then
  failed; the message says what stayed. After something was replaced, neither that step nor earlier ones can be taken back. Copies, new
  items and permanent deletions cannot be undone. The list ends when the window closes. The Assistant has no undo
  command; it renames, moves and restores by name.

