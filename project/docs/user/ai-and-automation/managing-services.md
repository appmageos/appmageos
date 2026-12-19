---
title: Managing Services & Runtimes
description: Box runtimes for Linux, Android and Windows apps are managed in Machines.
guide: user
version: 0.3.0
last_updated: 2026-12-18
maturity: preview
---

# Managing Services & Runtimes

Linux, Android and Windows (Wine) apps run in your own Boxes. Machines manages each Box and its runtime. App Center installs and removes the apps.

## Boxes

Open **Machines** to see your Boxes. You can start, stop or delete a Box there. Stopping a Box closes all apps in it. See [Machines usage](../apps/machines/usage.md).

From a terminal or an agent, use the same commands:

```bash
os-cfg machines box -h
```

## Host extensions

System extensions are kept for host capabilities only. Review them in [Settings → Subsystems](../apps/settings/panels/subsystems.md).
