---
schemaVersion: 1
id: architecture/specs/scanner-app-agent-control
title: Scanner App Agent Control
description: Component control, shared peripheral backend and physical capture boundaries.
guide: architecture
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

# Scanner control

Scanner owns apps/scanner/: manifest, layout/root, real ScannerModel, linked
Markdown and tests. Removed its Feature/CommandRegistry/AI JSON. Shared SystemRpc
peripheral operations remain common, not copied into a frontend package.

## Execution and state

The window's command fields and state readers mount through the common component
lifecycle/executor, and a person's rows, selectors and buttons use the same execution
path. The scan itself runs in the session server (`helpers/scan-desk.js`), not in the
window: it has a deadline for each page, reports progress and can be cancelled, and it
is listed with the other running tasks. The saved file is checked there before the
window says that it is saved. The commands, the settings a scanner offers and the
errors are described in the app's own
development guide (`subsystems/web-runtime/apps/scanner/docs/development.md`).

One render subscription is cleaned up on disposal. Agent summaries return at
most 128 device rows; total count/truncation live in scanner.state. The human
view/model retain all devices. Schemas/provenance derive from code; translated
labels, DOM position and invented internal URL routes are not targets.

## Evidence and limits

Host tests cover the scan, its files and its failures, the window, component fields,
errors, bounded summaries and cleanup. In October 2026, before the scan moved to the
session server, native default-VM discovery/settings/human-refresh/negative/stale/teardown checks pass.
No physical scanner was discovered; capture correctly rejects with
NO_SCANNER_AVAILABLE. This is migration evidence, not scan qualification.

While a scan runs, the scanner and the settings are fixed, for a person and for an agent. A second
window follows the running scan.

Physical capture is private-document access, and a discovered LAN scanner is not capture
permission. The live test therefore uses SANE's own test scanner only, switched on for the time of
the run. It hasn't been run on an installed system yet. Whether a certain scanner model works
remains a separate check with that hardware.

Run just test-app org.appmage.Scanner, just agent-catalogue --check and, under a
reservation, just test-scanner-live <instance> <uid>. Canonical
user/developer Markdown lives in the app's linked docs directory.
