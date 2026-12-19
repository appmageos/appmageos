---
title: Open With
description: Choose a registered application for one file without confusing launch admission with document readiness.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/open-with/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Open With

Choose an application for a file and optionally make it the default for that
MIME type. The chooser uses the shared desktop application registry; external
applications have their own control and readiness model.

Prefer the owning registry RPC when it already expresses the requested job.
Use the chooser's live component commands for user-visible selection and
confirmation. Inspect current applications, exact file identity and permissions
before submitting. Launch success does not prove a document was parsed.

[Usage and safety](open-with/usage.md) · [Development and tests](open-with/development.md)
