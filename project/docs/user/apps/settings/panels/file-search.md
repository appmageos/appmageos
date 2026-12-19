---
title: File Search Settings
description: The file name index that lets the launcher and the Assistant find files and folders by name as you type.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-06
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/file-search.md by just agent-catalogue. Edit that source, not this publication input. -->


# File Search Settings

Open **Settings → Apps → File Search**.

AppMageOS keeps a list of the names of the files and folders in your home
folder (never what is inside them). The launcher shows matching files as you
type, and the Assistant finds a file you name ("open the tax report") without
searching the disk. The list updates the moment a file is saved, renamed, moved
or deleted, and it costs nothing while nothing changes.

## Turning it on or off

The switch at the top turns file search on or off. It is on by default. When it
is off the list is cleared from memory; the launcher then finds files only by a
typed path (`~/Documents/...`), and the Assistant searches folders directly,
which is slower.

The status line shows how many files and folders are listed and when the list
last changed. If it says some folders are not updated live, the system's limit
on watched folders was reached; those folders are still listed, but new files
in them appear only after **Rebuild index**.

**Rebuild index** reads every folder again. You only need it if a file seems to
be missing.

## Choosing folders

- **Included folders**: with none listed, your whole home folder is included.
  Add folders to list only those (they can also be outside your home folder,
  for example a data disk).
- **Excluded folders**: folders that are never listed.
- **Include hidden files**: also list names that start with a dot.

Use **Add folder** to choose a folder, and the **×** next to a folder to remove
it from the list.

Some places are always left out:

- Private places such as SSH and GPG keys, password stores, keyrings and browser
  profiles, even with hidden files included.
- Caches, version-control folders (`.git`), dependency and build folders
  (`node_modules`, `target`, Python virtual environments) and the Trash.
- Cloud drives and network shares.
- Things another search already shows: Studio videos and their project
  folders, Experience projects and the Projects store. They appear once, as a
  video, an experience or a project.
- **Any folder holding a file named `.noindex`**, with everything inside it.
  Create the file to hide a folder from search; delete it to show the folder
  again. Both take effect at once.

## Recent files

**Recent files** remembers the files you open and shows the latest ones in the
Start menu's **Recommended** list, in desktop styles whose Start menu has one
(the Windows-like style). It uses the same recent-files list that GTK and GNOME
apps keep (`~/.local/share/recently-used.xbel`), so files opened there appear
too.

- Hidden files, key, certificate and password files (`id_rsa`, `.pem`,
  `.kdbx`, ...), the private places above, your excluded folders and files that
  no longer exist are never shown.
- Turn the switch off and nothing new is remembered and nothing is shown.
- **Clear history** forgets every file opened so far. The files themselves are
  not touched.
- In the Start menu, right-click a recommended file (or press the Menu key) to
  open it, preview it, open its folder or **Remove from list**.

## For the Assistant and automation

The same settings are `file-index.enabled`, `file-index.showHidden` and
`file-index.recentFiles` (`OSConfigurationRpc.setSetting`). The recent files are
`LauncherRpc.getRecentFiles`, `LauncherRpc.removeRecentFile` and
`LauncherRpc.clearRecentFiles`. Folders and status go through
`FileIndexRpc.getStatus`, `FileIndexRpc.addFolder` / `removeFolder`
(`list: "included"` or `"excluded"`) and `FileIndexRpc.rebuild`.
