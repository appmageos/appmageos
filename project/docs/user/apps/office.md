---
title: Office
description: Existing Writer, Sheets, Slides and PDF workspace with exact live document targeting.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Office

Office is the existing shared-window document app, `org.appmage.Office`, entered
at `/office`. Documents/tabs/editor readiness are internal state, not URL routes.
Discover its generated contract; prefer structured file/RPC operations, then
semantic Writer operations, then observable UI fallback. The owning window,
controller/generation and exact document/tab must remain valid through verification.

[Workflows and safety](office/usage.md) · [Implementation and testing](office/development.md)

This package migration is not the planned Office product rebuild. Declared MIME
types and available template buttons do not prove complete fidelity or support.
Window readiness does not imply that its selected editor finished loading.
