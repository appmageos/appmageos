---
title: Using Scanner
description: Device selection, scan settings and artifact verification.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/scanner/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Scanner

Refresh devices (the Refresh button in the title bar), choose an observed scanner, set 150/300/600 DPI and Color, Gray
or Lineart, then scan. A capture writes a user-owned PNG; verify its saved artifact
through the existing backend status RPC, not merely a dispatched button click.
Do not silently use a different scanner when a selected device disappears.

Semantic state returns at most 128 device rows; scanner.state retains total count
and a truncation flag. Use structured discovery if that summary is insufficient.
The human view keeps all discovered devices. Failed discovery, missing hardware,
concurrent scanning and invalid inputs are explicit outcomes.

Only perform physical capture when the user requested it. Native/hardware tests
must preserve user scans and remove only their owned fixtures. `/scanner` is the
entry route, not a fabricated internal subroute. [Back](../scanner.md).
