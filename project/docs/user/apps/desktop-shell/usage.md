---
title: Desktop Shell Usage
description: Safely discover and operate desktop surfaces and configured components.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/desktop-shell/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage

The desktop contains user-owned files, placements and widget records. Preserve
those records; create isolated fixtures when testing. Panels can contain repeated
applets, and each Notes widget has its own live component scope. Discover that
scope from panel/widget state rather than guessing which placement owns a command.

Cached popups retain their existing lifetime. Visibility is not process identity
or readiness. Commands with transient targets require the currently displayed
transient generation. Closing/replacing a component retires only its own controls.
A click or dispatched request alone does not prove its semantic result.

Shared OS RPCs remain preferred for system operations. UI state describes the
actual visible surface; it does not grant filesystem, process or elevation access.
Login/lock authentication and native confirmations remain real security boundaries.

[Back to overview](../desktop-shell.md)
