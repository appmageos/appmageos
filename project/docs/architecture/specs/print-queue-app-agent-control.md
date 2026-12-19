---
schemaVersion: 1
id: architecture/specs/print-queue-app-agent-control
title: Print Queue App Agent Control
description: Package ownership, component control and truthful CUPS verification.
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Print Queue control

Print Queue owns apps/print-queue/: manifest, layout/root, real model, linked
Markdown and tests. Removed its Feature/CommandRegistry/AI JSON and manual agent
registration. Shared SystemRpc/CUPS operations remain common with Settings.

## Execution and state

Root command/state fields mount through the shared lifecycle/executor. Human
refresh/pause/resume/cancel/retry buttons use those same commands. PrintQueueModel
validates observed destination/job identities and verifies mutations by fresh
backend readback, never optimistic cache removal. Failed CUPS queries and
unobserved/unsafe targets are errors, not empty-queue success.

Generated contracts are authoritative for five commands and three state schemas.
Semantic summaries return at most 128 rows with totals/truncation; human model
data is not truncated. Resolve an exact ready controller/generation/component.
Prefer structured RPCs for backend operations and semantic commands for visible
queue context. No Intent registry or selectors as stable semantic identities.

## Evidence and limits

20 host tests pass for actual CUPS RPC metadata/schema/parser/readback,
component fields/lifecycle, bindings, errors and bounded state. The default-VM
native read-only workflow passes inspection/refresh, mounted human click,
invalid/stale targets and dual-surface cleanup. A later fix removed competing close
paths; ambiguity, native errors and incomplete teardown remain failures.

Physical printing/pause/cancel/retry remain separate authorized hardware tests.
A completed CUPS entry does not prove physical output. Printer configuration
remains Settings work. Do not restamp exhaustive qualification from this read-only
migration result.

Run just test-app org.appmage.PrintQueue, just agent-catalogue --check and, under
a reservation, just test-print-queue-live <instance> <uid>. Canonical Markdown
lives in the app; public pages are generated publication inputs.
