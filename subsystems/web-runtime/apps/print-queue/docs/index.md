---
title: Print Queue
description: Inspect CUPS destinations and jobs through shared human and agent controls.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Print Queue

View printer destinations and pending/retained jobs, refresh their status and
pause/resume a destination or cancel/retry an exact observed job.

- [Usage and safety](usage.md)
- [Development and tests](development.md)

Agents discover `org.appmage.PrintQueue`, launch it through the app registry
and resolve an exact ready window/controller/generation. Prefer structured CUPS
RPCs for backend work; use component commands when the visible queue matters.
Never infer physical output from a successful request or a completed queue entry.
