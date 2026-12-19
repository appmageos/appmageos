---
title: Resources usage and process safety
description: Scoped inspection, identity-checked termination and administrator decisions.
guide: user
version: 0.2.0
last_updated: 2026-12-14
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
administrator approval; agents cannot synthesize that grant. Releasing the
expanded scope revokes the token and returns to current-user monitoring.
The scope button sits in the title bar on Processes and Services; pressing it
to widen opens the administrator approval, and pressing it again releases. The
health status at the end of the title bar refreshes the current view.

Stopping a process is destructive. Obtain authorization and select its current
PID plus sampled identity key; PID alone is unsafe because it can be reused.
Force Stop additionally requires explicit force confirmation. Success means a
fresh sample observes that exact process gone, not merely that a signal was sent.
Never test termination against a real app or another user's process. The native
confirmation remains a human gate.

Lists and text fields are bounded. Process command lines and startup commands
can contain secrets and are not included in semantic listings. Closing the app
releases its metrics consumer, timers, socket handlers, chart resources and
component capability subscriptions.

[Overview](../task-manager.md) · [Development](development.md)
