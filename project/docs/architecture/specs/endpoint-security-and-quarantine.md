---
title: Endpoint Security and Quarantine
description: Malware scans on request and of restored files, quarantine, signature health and bounded security decisions.
guide: architecture
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

# Endpoint Security and Quarantine

## Decision pipeline

AppMage owns security decisions; ClamAV is a constrained scanner, not the
policy authority. Scans run on demand and on a backup's restored
files. Whole immutable-root or recursive whole-home
on-access scanning is off by default.

Each event is classified by origin, owner, type, size and policy, then sent to
local `clamd` through a Unix socket with size, archive-depth, expansion and
time budgets. Results are `clean`, `malicious`, `suspicious`, `scan-error` or
`deferred`; failure is never clean. AppMage moves content into the root-only
quarantine and records provenance, hashes, engine/signature versions and a
redacted reason. ClamAV never independently deletes files.

Freshclam signature age and update state feed operational capabilities.

Scheduled signature updates depend on what the computer runs from. An update takes about 600 MB of memory while
it runs:

- **Installed system:** the timer updates shortly after the start and again and again after that.
- **AppMageOS on a USB drive with a personal area:** not in the first 15 minutes, and only with 1.5 GB of memory
  free; otherwise the timer tries again after half an hour (`appmage-security-signatures-scheduled`).
- **Live session without a personal area:** no scheduled update. `/var` is in memory there, so the signatures of the
  image are linked, not copied. An update started by a person in Settings > Security, or needed by a scan, runs.

Settings > Security says when signatures aren't updated by themselves. Signatures older than seven days, or none,
are "out of date", and the page never shows "Active" for them. Their age is the build time in the daily database.
Resource pressure lowers concurrency or defers background scans. Blocking
handoff is used for a backup's restored files, which stay in staging until
their scan has ended.

Planned, not in 0.4: scans of files as they arrive (downloads, external drives,
cloud sync, app packages) and scans on a schedule.

Every scan is a universal background job. Detections create durable typed
interaction requests through
[[universal-background-tasks-and-interaction-requests]] rather than letting
ClamAV show UI or choose deletion. Actions are policy-filtered; cancelling a
mandatory ingress scan never implies clean and may leave content blocked.

## Test boundaries

- Unit: policy classification, budgets, verdict mapping, deduplication,
  quarantine metadata and redaction.
- EICAR integration on a scan on request and on restored files confirms quarantine and notification
  without using a real malicious payload.
- Fault injection: missing/stale database, clamd crash/timeout, archive bomb,
  oversized file, disk-full quarantine and restart recovery.
- Security: Unix socket permissions, traversal/hardlink/symlink races,
  cross-user visibility and direct quarantine access.
- Resource: normal browsing/transfers do not stall; concurrency, memory, CPU,
  archive expansion and scan queues remain bounded under storms.
- Interaction: prompts survive logout/overlay failure, reject stale or
  unauthorized answers and correlate the decision to the scan job.
