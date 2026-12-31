---
title: Resources usage and process safety
description: Scoped inspection, identity-checked termination and administrator decisions.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/task-manager/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Use Overview or Performance for metrics, and the other views for their tables.
The title bar shows the current view as its title and holds one search that
filters the current table (hidden on Overview and Performance); sort by the
supported columns. The GPU card shows the graphics card's own memory and, after
it, the part of main memory that graphics may use (shared). Select a live row to inspect it;
an application's process subset remains tied to that workload as samples update.
Shared-runtime windows without authoritative process attribution are refused.

Current-user monitoring is the default. Expanding to all users requires real
administrator approval; agents cannot synthesize that grant. The approval is
for the person's own actions: an agent lists and ends the person's own
processes, also while the window shows all users. Releasing the
expanded scope revokes the token and returns to current-user monitoring.
The scope button sits in the title bar on Processes and Services; pressing it
to widen opens the administrator approval, and pressing it again releases. The
health status at the end of the title bar refreshes the current view.

When no new numbers arrive for a while, the status says that they aren't up to date and
Resources keeps asking; it clears by itself with the next ones.

With the keyboard: Tab reaches a table's headings and its rows, the arrow keys, Home and End
move between rows, Enter sorts or opens the details, and Delete asks and then ends the app or
task. A right click on a row opens its details too.

**Services** can be started, stopped and restarted when they are your own; stopping and
restarting ask first, and services the desktop needs have no buttons. **Startup** shows what
starts when you log in: a row can be taken out there, and the button above the list opens
Settings to add or change something.

**End app** in the details of an application asks its windows to close, so an app with
unsaved work can ask about it. Processes of the app that are still running a few seconds
after its last window closed are then told to end. If a window stays open, nothing is
stopped: Resources says so and, for an app with processes of its own, offers **Force
stop**, which loses unsaved work. Apps that run inside the desktop (most AppMage apps)
share its processes, so only their windows are closed. The desktop itself, system
services, Boxes and containers can't be ended here.

A process the computer can't run without (sign-in, home folders, the system bus, an installation or
update at work) is not stopped, not even for an administrator. Resources says so.

Stopping a process is destructive. Obtain authorization and select its current
PID plus sampled identity key; PID alone is unsafe because it can be reused.
Force Stop additionally requires explicit force confirmation. Success means a
fresh sample observes that exact process gone, not merely that a signal was sent.
Never test termination against a real app or another user's process. The native
confirmation remains a human gate.

An empty services or startup list means there are none only when its status is `ready`;
`not-loaded` and `error` mean nobody knows, and `outdated` that no new numbers arrive. The
search in the window also looks at the command line under a process's name, so its count can
be higher than that of a list read with the same words.

`task-manager.performance` gives the figures of Overview and Performance: every logical
processor, memory and swap, pressure, disk and network speed, graphics cards, temperatures,
fans, power and batteries. What the hardware doesn't say is `null`.

Lists and text fields are bounded. Process command lines and startup commands
can contain secrets and are not included in semantic listings. Closing the app
releases its metrics consumer, timers, socket handlers, chart resources and
component capability subscriptions.

[Overview](../task-manager.md) · [Development](development.md)
