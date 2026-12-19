---
title: Photos
description: View and edit image documents with bounded undo history and verified explicit-path saves.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/photos/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Photos

View images in tabs, adjust their appearance and geometry, and use the paint
workspace. App state distinguishes the current document, workspace, tool,
viewport, selection and edit history; these are not URL routes.

Use shared file/window RPCs where they fully express a job, then the exact live
Photos commands for image editing. Discover schemas from the generated app
contract rather than assuming menu labels are stable IDs. Explicit file paths
avoid native pickers when authorized; overwriting requires user intent.

[Usage and safety](photos/usage.md) · [Development and tests](photos/development.md)
