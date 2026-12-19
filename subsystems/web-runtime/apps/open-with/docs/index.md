---
title: Open With
description: Choose a registered application for one file without confusing launch admission with document readiness.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Open With

Choose an application for a file and optionally make it the default for that
MIME type. The chooser uses the shared desktop application registry; external
applications have their own control and readiness model.

Prefer the owning registry RPC when it already expresses the requested job.
Use the chooser's live component commands for user-visible selection and
confirmation. Inspect current applications, exact file identity and permissions
before submitting. Launch success does not prove a document was parsed.

[Usage and safety](usage.md) · [Development and tests](development.md)
