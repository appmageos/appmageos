---
title: Endpoint Security and Quarantine
description: AppMage-owned ingress scanning, quarantine, signature health and bounded security decisions.
guide: architecture
version: 0.1.0
last_updated: 2026-08-23
maturity: preview
---

# Endpoint Security and Quarantine

## Decision pipeline

AppMage owns security decisions; ClamAV is a constrained scanner, not the
policy authority. Default scanning occurs at ingress: completed downloads,
removable imports, App Center artifacts, Cloud Drive hydration, inbound Sync
content and backup restore. Whole immutable-root or recursive whole-home
on-access scanning is off by default.

Each event is classified by origin, owner, type, size and policy, then sent to
local `clamd` through a Unix socket with size, archive-depth, expansion and
time budgets. Results are `clean`, `malicious`, `suspicious`, `scan-error` or
`deferred`; failure is never clean. AppMage moves content into the root-only
quarantine and records provenance, hashes, engine/signature versions and a
redacted reason. ClamAV never independently deletes files.

Freshclam signature age and update state feed operational capabilities.
Resource pressure lowers concurrency or defers background scans. Blocking
handoff is used only at ingress points able to preserve a safe staging file.

Every scan is a universal background job. Detections create durable typed
interaction requests through
[[universal-background-tasks-and-interaction-requests]] rather than letting
ClamAV show UI or choose deletion. Actions are policy-filtered; cancelling a
mandatory ingress scan never implies clean and may leave content blocked.

## Test boundaries

- Unit: policy classification, budgets, verdict mapping, deduplication,
  quarantine metadata and redaction.
- EICAR integration at every ingress path confirms quarantine and notification
  without using a real malicious payload.
- Fault injection: missing/stale database, clamd crash/timeout, archive bomb,
  oversized file, disk-full quarantine and restart recovery.
- Security: Unix socket permissions, traversal/hardlink/symlink races,
  cross-user visibility and direct quarantine access.
- Resource: normal browsing/transfers do not stall; concurrency, memory, CPU,
  archive expansion and scan queues remain bounded under storms.
- Interaction: prompts survive logout/overlay failure, reject stale or
  unauthorized answers and correlate the decision to the scan job.
