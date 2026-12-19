---
title: Calendar
description: Plan local and connected calendar events with human and agent controls.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calendar/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Calendar

Calendar provides month, week, day and agenda views, local calendars, event
editing, search, recurrence and ICS import/export. Connected account operations
depend on the shared calendar engine and the provider's capabilities.

- [Using Calendar](calendar/usage.md)
- [Development and testing](calendar/development.md)

Agents discover the generated application contract for `org.appmage.Calendar`,
launch it through the normal app registry, resolve its exact ready live target
and inspect bounded state before mutation. Prefer structured RPCs for backend
work and component commands when current view/selection matters. A locally
verified write does not prove remote delivery or notification success.
