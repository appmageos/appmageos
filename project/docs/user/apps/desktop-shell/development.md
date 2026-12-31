---
title: Desktop Shell Development
description: Ownership and lifecycle of desktop components and shared platform dependencies.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/desktop-shell/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/desktop-shell-app.md`

# Development

`app.json` declares the existing desktop/login/lock entrypoints and component
exports. The common loader resolves them lazily; the shell is not a launcher app
and does not create a second native hosting process. Native Rust, LayerShell,
input regions, keyboard policy and greeter/user separation remain unchanged.

Root and child components live under `src/client/components/`, grouped by surface.
Component-owned `command` and `state` fields use the common managed lifecycle.
Human bindings invoke those same wrappers. Actual stores/rendering helpers remain
ordinary code; do not add Feature/Domain/CommandRegistry layers or parent engines.
Notes editing belongs to its managed widget; Canvas owns placement and persistence.

Use package-local URLs for private children and model assets. Shared bases,
window/controller primitives, theme/presets, charts, voice and avatar catalog data
come from explicit SDK exports. Three/VRM libraries remain pinned shared runtime
vendors; test-only dependencies do not duplicate production vendor bundles.

Run `just test-app org.appmage.DesktopShell`, `just agent-catalogue --check` and
relevant instance-aware desktop live runners under a reservation. Native evidence
and exhaustive release qualification remain separate from source migration.
An update to resident shell code requires explicitly admitted shared/session refresh;
copying files or hiding/showing a cached popup does not reload its module.

[Back to overview](../desktop-shell.md)

## The panel's calendar

`OsCalendarPanel.js` opens at today. The month's days are one Tab stop: the arrow keys move the
day (in a right-to-left language Left goes to the next day), Page Up and Page Down the month.
A dot marks a day with events (`CalendarRpc.getMonthMarkers`). A chosen day lists its events
under the month, all-day ones first; the same day chosen again closes the list. The list comes
from `CalendarWidgetEvents.js`, which the Calendar widget uses too: a month that can't be read
says so and is tried again, it never looks empty. Days follow the computer's time zone, the
first day of the week the choice in Calendar. The Assistant reads events through the Calendar
app's commands, not through this view.
