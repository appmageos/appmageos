---
title: Open With development and tests
description: Package ownership, component helpers, registry readback and isolated fixture testing.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/open-with/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/open-with-app-agent-control.md`

# Development and tests

This package owns its manifest, layout, root component, real chooser model,
Markdown and tests. Six command and two state fields use the common SDK and
executor. Human buttons, checkbox and keys use that same path. Rendering and
translations are unchanged; semantic IDs are independent of localized labels.
The shared base owns registration/readiness/disposal. The model owns selection,
association/launch readback and subscriptions, not a separate agent registry.

Desktop registry/window/configuration RPCs remain shared OS services. There is
no private backend, duplicated registry or separate sampler.

Run `just test-app org.appmage.OpenWith` and `just agent-catalogue --check`.
Under an exclusive instance reservation, `just test-open-with-live <instance>
<uid>` checks owned chooser controls, human bindings, cancellation and cleanup.
The explicit `submit` mode opens a synthetic document in Text Editor, verifies
loading separately, snapshots/restores defaults and editor tabs, and refuses a
pre-existing editor. No real user file is used. Source move and host success do
not imply installed, arbitrary third-party or release-image qualification.

[Overview](../open-with.md) · [Usage](usage.md)
