---
title: Open With usage and safety
description: Application selection, file-type defaults, keyboard behavior and honest verification.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/open-with/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

The chooser is a small dialog window (close is its only window button). Its
header names the file and its type; the apps that open the type are tiles, best
first, with the current default pre-selected and marked Default. An app matches
when it declares the file's type or one of its parent types: a `.log`
(`text/x-log`), YAML, TOML, a systemd unit or a `.desktop` file is a kind of
`text/plain`, so the Text Editor opens it. More apps lists, with a search box,
only apps that take a file argument; App Center, Settings and the Assistant are
never offered for a file. Arrow keys move between apps (mirrored in right-to-left
languages), Enter or a double-click opens with the app, Escape cancels. The
chooser itself is never a selectable target.

When no app here opens the file, the chooser says so. For office documents it offers
LibreOffice: **Get LibreOffice** shows it in App Center, with its size and Install.
If App Center does not open, the chooser says so and stays.
Nothing is downloaded before you choose Install. After that, open the file again: it
opens there at once. An office document is stored as an archive, but it is never
offered to Files as one.

"Always open .log files with Text Editor" changes future opens for the entire
MIME type, not just this file, and is offered only for an app that opens that
type; picking another app unticks it, and a forced attempt is refused before
anything opens. Only enable it when requested. The default is saved after a
successful observed launch and independently reread. A failure keeps the chooser
open with a message saying what happened (for example: the file opened but the
choice could not be kept). A saved choice is listed in Settings > Default Apps
under "Your choices for other file types", where it can be changed or forgotten. Successful
submit defers closing until its verifier has settled; Cancel's close is verified
externally by observing the exact window/controller disappear.

For first-party apps, separately verify the intended document through the target
app's own state. An observed new/reused window or process is weaker evidence.
Do not assume third-party XDG apps expose this component control contract.

[Overview](../open-with.md) · [Development](development.md)
