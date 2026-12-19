---
title: Draw
description: Create and edit tabbed drawings with stable document element IDs and verified file exports.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/draw/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Draw

Create a whiteboard document made of shapes, paths and text. Documents are JSON
element graphs, while PNG exports are rendered pixels. Tabs, selection, style,
tool and viewport are internal state, not application URL routes.

Discover the generated app contract, lock the intended live window/tab, and use
semantic editing operations. File/window RPCs remain the preferred path for jobs
they already express. Do not infer document identity from title alone.

[Usage and safety](draw/usage.md) · [Development and tests](draw/development.md)
