---
title: Universal Background Tasks and Interaction Requests
description: One durable Tasks UI for local and privileged work plus trusted, correlated human-decision requests rendered by the cached system overlay.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Universal Background Tasks and Interaction Requests

## Decision

Every finite AppMageOS operation that can complete, fail or be cancelled appears
in the universal Tasks UI,
regardless of whether execution is owned by the per-user Bun service, Root1,
systemd, rclone, Restic, ClamAV, nftables or a constrained helper. Backend
owners remain authoritative; `TaskRunnerService` becomes the session adapter
and presentation aggregator, not a second job executor for privileged work.

Persistent desired-state services are deliberately excluded. A mounted Cloud
Drive, enabled sync watcher, scheduler or security monitor is represented by
its owning feature's status surface. Only its finite transitions or operations
(mount, reconnect, validation, scan, sync, backup, restore and flush) create
temporary Tasks entries. No healthy persistent service produces a forever-
running progress row.

Tasks and questions are separate contracts. A job reports durable execution
state, progress and available controls. An interaction request pauses or gates
a decision point and declares fixed safe actions; it is not encoded as a fake
job failure or arbitrary dialog.

## Job contract

Fields include opaque `jobId`, owner domain, kind, title/message token,
state/phase, determinate or indeterminate progress, units, safe rate/ETA,
start/update/end time, cancellability/pausability, policy revision, actor and
safe result/error. States are `queued`, `blocked`, `running`, `pausing`,
`paused`, `cancelling`, `cancelled`, `succeeded`, `failed` and
`needs-attention`.

Cancellation is a request. The UI remains `cancelling` until the owner confirms
a terminal state; it never declares success merely because a signal was sent.
Owners define safe cancellation points and escalation deadlines.

Root1 jobs remain in root-owned durable storage and survive logout, Bun restart
and reboot. The per-user adapter subscribes over typed D-Bus, filters visibility
by kernel-derived identity and merges them with session jobs. Reconnect uses
generations plus an authoritative snapshot. Multiple sessions cannot operate
outside their role.

The Tasks overlay shows active work compactly and opens full history/details.
Completion, failure or required attention creates a rate-limited notification
when closed. Hidden work performs no rendering, polling or animation.

The implemented adapter merges Root1 jobs into `TaskRunnerRpc.listTasks` but
does not turn desired-state daemons or mounted Cloud Drives into permanent
rows. Root interaction changes arrive through one D-Bus signal watcher per
session and a socket event; the cached overlay performs no periodic polling.

## Notifications

A stored action (a notification button, a reply target, a trigger) records who created it and runs only with that
creator's rights. Apps supply a title and a text; the system supplies everything else.

`OSNotificationService` keeps the creator in `from`: `system`, `app` (`addAppNotification`: the app's own name, no
buttons) or `bus` (a program on the desktop bus: its buttons only report back to that program). Only a `system`
notification runs an action, takes a reply or opens at a place inside an app. `app-notification-identity.test.js`
goes through every action a button can run.

## Interaction request contract

An owner creates a durable validated request containing `requestId`, origin,
severity, presentation kind, localized message token and safe parameters,
fixed action IDs, default/destructive action, required authority, deadline
policy, related job/object IDs and nonce/generation. Arbitrary HTML,
JavaScript, URLs, shell text and caller styling are forbidden.

Examples include malware detection, destructive disk confirmation, sync
conflict, reauthentication, firewall lockout and restore overwrite. Antivirus
actions might be `quarantine`, `delete`, `keep-blocked` or `ignore-once`;
`ignore-always` exists only when administrator and organization policy permit
it. Cancelling a mandatory removable-drive scan may keep the drive blocked; it
never means clean.

The authenticated session adapter delivers eligible requests. A response has
only request ID, generation and an allowlisted action ID. Root1 re-derives the
responder and authorization, atomically records the decision, advances the
related job and rejects duplicate, stale or cross-user responses.

With no eligible session, the request stays durable and the job enters
`needs-attention` or follows its fail-safe timeout action. Security and
destructive operations never default to allow. Logout, lock, overlay crash and
Bun restart do not dismiss the backend request. Sensitive/admin decisions wait
for an authenticated eligible session.

The Tasks overlay renders pending security/scan decisions with only the
backend-declared actions. It obtains a Settings-bound `interaction.respond`
grant for the selected response, submits request ID plus generation, and
revokes the grant immediately afterward. Resolved requests disappear from the
pending stream and stale or duplicate responses remain rejected by Root1.

## Presentation and transient lifecycle

Requests render as cached components in the existing `system_overlay` modal
lane defined by [[unified-transient-surface-architecture]]. They never create a
new GTK window, WebView, socket path or D-Bus-to-UI backdoor. Root1 publishes
state; the authenticated adapter opens the typed transient request.

The trusted overlay identifies AppMageOS and the origin; uses shared theme,
accent, typography, spacing and motion tokens; supports light/dark, high
contrast, localization, RTL and reduced motion; traps/restores focus; exposes
accessible dialog semantics; and places destructive actions consistently.
Sensitive props and DOM state clear immediately on close.

Warm request-to-visible target is 16–32 ms with no WebKit creation. Existing
generation, modal arbitration, input-region cleanup and compositor animation
contracts apply. A modal suspends interactive overlays without destroying
their cached state.

## Test boundaries

- Schema: shared fixtures reject arbitrary actions/content and malformed progress.
- Lifecycle: reconnect, reboot, logout, lock, resolve, expire and reordered events converge.
- Cancellation: refusal, safe-point delay, timeout, escalation and owner crash never yield false success.
- Authority: forged UID, direct D-Bus, cross-user, stale generation and nonce reuse are denied.
- Security: EICAR exercises quarantine, keep-blocked, permitted/forbidden ignore; cancelled mandatory scans release nothing.
- UI: cached rendering, arbitration, focus, timeout, theme/accent/contrast, localization, RTL, keyboard and screen reader.
- Resource: 1,000 jobs and event storms keep bounded DOM, subscriptions, logs, memory and idle CPU.
- Recovery: overlay/session failure leaves requests and jobs durable for the next eligible session.
