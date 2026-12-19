---
schemaVersion: 1
id: architecture/specs/scanner-app-agent-control
title: Scanner App Agent Control
description: Component control, shared peripheral backend and physical capture boundaries.
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Scanner control

Scanner owns apps/scanner/: manifest, layout/root, real ScannerModel, linked
Markdown and tests. Removed its Feature/CommandRegistry/AI JSON. Shared SystemRpc
peripheral operations remain common, not copied into a frontend package.

## Execution and state

Four command fields and two state readers mount through the common component
lifecycle/executor. Human rows, resolution/mode selectors and scan/refresh buttons
use the same execution path. The model validates observed identifiers/settings,
filters V4L webcams, guards concurrent capture and verifies saved PNG size/header
through the shared artifact-status RPC.

One render subscription is cleaned up on disposal. Agent summaries return at
most 128 device rows; total count/truncation live in scanner.state. The human
view/model retain all devices. Schemas/provenance derive from code; translated
labels, DOM position and invented internal URL routes are not targets.

## Evidence and limits

Ten host tests pass for model operations, artifact verification,
component fields, human bindings, errors, bounded summaries and cleanup. Native
default-VM discovery/settings/human-refresh/negative/stale/teardown checks pass.
No physical scanner was discovered; capture correctly rejects with
NO_SCANNER_AVAILABLE. This is migration evidence, not scan qualification.

Physical capture is private-document access. Tests default to read-only/settings
operations; pass --scan-fixture only after authorization for a prepared owned
document. A discovered LAN scanner is not capture permission. Real artifacts,
permissions and connected hardware remain independent gates.

Run just test-app org.appmage.Scanner, just agent-catalogue --check and, under a
reservation, just test-scanner-live <instance> <uid> [--scan-fixture]. Canonical
user/developer Markdown lives in the app's linked docs directory.
