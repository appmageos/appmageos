---
title: Installer
description: Discover availability, inspect installation plans and preserve exact disk authorization boundaries.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/installer/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Installer

`org.appmage.Installer` enters at `/install`; setup steps are internal views,
not URL routes. The singleton native window remains separate from shell overlays. Opening the Installer again brings that window forward; it never opens a second one.
Prefer structured Installer RPCs for availability/plans, then supported semantic
presentation commands, then observable human UI fallback. Never infer permission
to write a disk from the app being visible or a plan being created.

[Workflows and safety](installer/usage.md) · [Ownership and testing](installer/development.md)

Installed systems report unavailable and refuse installer operations. Live/recovery
media, payload readiness, exact stable disk identity and real polkit authorization
are independent requirements. This package migration is not an installation test.
