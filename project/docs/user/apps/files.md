---
title: Files
description: Browse folders, inspect entries and manage user files with human and agent controls.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/files/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Files

Files is the visual folder browser. Prefer the owning filesystem RPC for work
that does not need a window; use semantic commands when the user's visible
folder, tab, selection or search should change. Raw UI interaction is a fallback.
Generated contracts provide the current command/state schemas, not this guide.

- [Navigation, file operations and safety](files/usage.md)
- [Search and verification](files/search.md)
- [Component ownership and development](files/development.md)

Resolve one exact live window and its generation before acting. A changed tab,
folder or search identity can invalidate an operation; never silently select
another window. File services use the authenticated user's permissions. Neither
app launch nor discovery authorizes access to another user's files or writing
immutable OS paths.
