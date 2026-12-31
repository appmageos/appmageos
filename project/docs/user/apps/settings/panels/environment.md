---
title: Environment & PATH
description: Your own environment variables, and the folders searched for your programs.
guide: user
category: settings
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/environment.md by just agent-catalogue. Edit that source, not this publication input. -->


# Environment & PATH

**Settings › Environment & PATH** is for people who use the Terminal or write programs. It holds your own values; other accounts
don't get them.

- **Folders with your own programs (PATH)**: they are searched from top to bottom, before the folders of this computer. Move a
  folder with the arrows. A folder starts with `/` or `~/`.
- **Environment variables**: a name has letters, digits and `_` only and doesn't start with a digit. A value is one line.

Choose **Save environment**. The changes apply after you sign out and back in. If a name or folder is not allowed, Settings names
it and saves nothing.

Don't keep passwords or keys here: every program you start can read these values.

The Assistant reads them with `SystemRpc.getEnvironmentOverrides` and replaces them with `SystemRpc.saveEnvironmentOverrides`,
which takes all values at once.
