---
title: Install a command-line tool
description: Choose where a tool runs and open it in Terminal.
guide: user
version: 0.3.0
last_updated: 2026-12-16
maturity: preview
---

# Install a command-line tool

Choose a tool in **Discover**. For a quick start, use the default Ubuntu Box. For a tool that should have different folder or project access, create a named Linux Box in [Machines](../apps/machines/usage.md) first.

Review the destination before installing. Every program in the same Box can use its shared folders. A new default Ubuntu Box can write to several standard folders, including Documents and Downloads. Review these grants even if you plan to run only one command.

After installation, open **Terminal → New Tab** and select that Box. A stopped Box starts automatically. If a command is missing, check the destination in Library and open a fresh tab. Installing the tool leaves the local shell’s search path unchanged.

See [Terminal](../apps/terminal/usage.md) for tab behavior and [App Center](../apps/app-center/usage.md) for updates, changing destinations and removing sign-in profiles.
