---
title: Scanner Development
description: Component fields, model, shared peripheral RPCs and test boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/scanner/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development

The root under `src/client/components/` owns rendering and plain-JavaScript
command/state fields. `ScannerModel` retains device/settings validation,
concurrency and artifact verification. Rows, selectors and buttons use the same
shared executor as agents. Rendering has one model subscription, not duplicated
agent-only callbacks. No Feature/CommandRegistry/AI JSON.

Scanner uses shared `SystemRpc` peripheral operations, not a private backend.
Run `just test-app org.appmage.Scanner` and `just agent-catalogue --check` on the
source tree. Under an instance reservation, `just test-scanner-live <instance>
<resolved-uid>` checks installed discovery/settings, UI bindings, negatives and
cleanup. A real scan requires authorized physical hardware; its missing-hardware
result cannot qualify scan success. [Back](../scanner.md).

The native test is read-only/settings-only by default. Pass `--scan-fixture`
only after explicit authorization for a prepared owned physical document; a
discovered LAN scanner is not automatic permission to capture its contents.
