---
title: Photos development and tests
description: Component-owned capabilities, image computation, rendering lifecycle and owned-fixture tests.
guide: developer
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/photos/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and tests

Photos owns its manifest/layout/root, operation model, actual pixel/history
helpers, Markdown and tests. Fourteen command and three state fields use the
common component SDK. Shared registration/readiness/disposal replace the old
Feature/Registry/proxy paths. File/window/configuration services remain shared.

Human controls use the same executor; rendering, tab state, canvas coordinate
math, image decoding, paint history and requestAnimationFrame scheduling retain
their implementations. No metadata generation runs application code. State
reads are bounded, not frame-by-frame canvas serialization. Decode generations
and resize observers are released on close.

Run `just test-app org.appmage.Photos` and `just agent-catalogue --check`.
Under an exclusive test reservation, `just test-photos-live <instance> <uid>`
uses its own nonsquare PNG, exact native/controller target, human bindings,
independent saved-byte readback and cleanup. It refuses an existing Photos
window/controller. An optional input image is copied into owned scratch first.
These tests do not qualify all drawing tools, native pickers or release images;
keep any unsupported verification explicit.

[Overview](../photos.md) · [Usage](usage.md)
