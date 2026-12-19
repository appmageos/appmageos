---
title: Using Print Queue
description: Exact printer and job targeting and truthful query outcomes.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/print-queue/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Print Queue

Refresh (the button in the title bar) before choosing a destination or job. Failed CUPS queries are reported
as errors/stale state, never a successful empty queue. Pause/resume targets a
printer name; cancel/retry targets an observed CUPS job ID, not all queues.

Agent state contains at most 128 destinations/jobs with total counts and an
explicit truncation flag, not document contents. The human model retains all
entries; use structured CUPS inspection when the summary is insufficient.
Cancellation is destructive; act only on the intended job. Retry requires a
retained job that CUPS can restart. Queue categories do not prove physical print
completion. Do not mutate another user's job merely to test the app.

The `/print-queue` URL is its launch route. Generated command/state contracts
are authoritative for input bounds and capability discovery; translated labels
are not stable targets. [Back to Print Queue](../print-queue.md).
