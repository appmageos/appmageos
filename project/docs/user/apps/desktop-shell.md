---
title: Desktop Shell
description: Desktop, panel, overlays, login and lock surfaces in the existing native shell.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/desktop-shell/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Desktop Shell

The shell owns desktop composition, panels, configured applets, desktop widgets,
launcher, quick settings, notifications and avatar presentation. Login and lock
use separate native/authentication contexts even though their source is packaged here.

- [Usage and safety](desktop-shell/usage.md)
- [Development and testing](desktop-shell/development.md)

Discover current commands and states through `os-cfg contracts` and live targets
through `os-cfg ui`. Resolve the actual surface, controller generation and component
scope before acting. Multiple placements are independent targets, not a newest-window rule.
