---
title: Desktop Canvas Files & Icons
description: Managing files, folders, shortcuts, and canvas grid organization on the desktop.
guide: user
version: 0.1.0
last_updated: 2026-10-13
maturity: preview
---

# Desktop Canvas Files & Icons

Managing files, folders, shortcuts, and canvas grid organization on the desktop.



## Open Desktop Canvas Files

Files saved to `~/Desktop` render directly on the interactive desktop canvas.

## Features

- **Grid Snapping**: Drag files anywhere on the desktop canvas; icons snap automatically to a structured grid layout.
- **Direct Launch**: Double-click any document or shortcut icon on the canvas to open it in its default app.
- **Canvas Drag Transfer**: Drag files seamlessly between desktop canvas icons and open File Manager windows.

## Home and Trash shortcuts

Home and Trash open Files by double-click or context-menu **Open**. The context
menu's **Hide from desktop** changes only shortcut visibility; it does not
delete the folder or empty Trash. Agents can discover these two intentional
identities and show them again through `desktop.system-icons.state` and
`desktop.system-icon.visible.set` on the exact current desktop/workspace.
Launch verification proves the exact native window, not that Files has finished
loading its folder. This shortcut slice has installed human/agent test evidence;
arbitrary desktop files, shortcuts and drag transfers still have separate
qualification gates.

