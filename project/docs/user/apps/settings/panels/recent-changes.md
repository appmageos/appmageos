---
title: Recent Changes
description: Which settings changed lately, who changed them, and how to take a change back.
guide: user
category: settings
version: 0.4.0
last_updated: 2026-12-24
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/recent-changes.md by just agent-catalogue. Edit that source, not this publication input. -->


# Recent Changes

**Settings › System › Recent changes** lists the last changes to your settings, newest first:
which setting, the value before and after, when, and who changed it.

- **You** is a change you made yourself. **Assistant** is one it made for you in a conversation,
  **An automation** one that a workflow made while nobody was watching, and **An app** one made by
  an app you installed. The system tells this from who asked; an app can't say it was you.
- **Undo** puts the values back that stood there before. A value that was changed again since is
  left alone, and the list says so. An undone change can be made again with **Redo**.
- Moving a slider makes one entry, not one for each step. Changes by the Assistant, an
  automation or an app each get their own entry.

The Assistant reads the list with `OSConfigurationRpc.listSettingsChanges` and takes a change back
with `OSConfigurationRpc.undoSettingsChange`: "what did you change?", "undo that".
