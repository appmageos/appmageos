---
schemaVersion: 1
id: architecture/specs/assistant-durable-jobs-and-notification-router
title: Assistant durable jobs and notification router
description: Work is owned by the session, not a window. Job grants let a turn, sub-agent or workflow keep acting after its window closes; cut-off work resumes after a restart or the next login; one notification router delivers approvals, questions, results and the Assistant's messages by presence.
guide: architecture
version: 0.1.0
created: 2026-12-06T10:06:11.924Z
updated: 2026-12-26T09:00:00.000Z
tags: [assistant, background-agents, durability, notifications, rpc]
links: []
last_updated: 2026-12-26
maturity: preview
---
# Assistant durable jobs and notification router

Closing the Assistant window, ending a voice call,
logging out or restarting never abandons work. Only the person's own Stop ends a job.
Related: [Assistant approval router](assistant-approval-router.md), the run queue and
turn journal, sub-agents and workflows.

## 1. Job grants (`user-session-server/src/session/JobGrants.js`)

Before job grants, an RPC made by the Assistant went through `appServer.invokeRpc`, which only
accepted the calling connection's live `rpcState`. A sub-agent or workflow still running when
the window that started it closed failed with `RPC_CONTEXT_UNAVAILABLE` (found on a test laptop,
`cr.theme-unreadable`).

A job grant is held per job: `{ jobId, kind, identity, controller, state }`.

- `appServer.jobGrants.run(jobId, fn)` / `scoped(jobId, fn)` runs `fn` with `jobGrant` in the
  request context; `invokeRpc` then routes through `RpcRouter.invokeNested` on a connection-less
  state built from the grant's identity, so permission and schema checks are unchanged.
- **Scope:** the identity is the caller's (even if its connection has closed), else the
  enclosing job's, else (a wake source such as a timer) the session owner's. A narrow app
  identity is never swapped for the owner's. The greeter never gets a grant. Approvals stay in
  the Assistant's tool loop, unchanged: a grant never approves anything.
- **End:** `close(jobId, "finished")` at the job's end; a late continuation then falls back to
  its live connection exactly as before. Any other reason is a stop: in-flight calls are
  cancelled through the grant's signal and later calls fail with `JOB_STOPPED`.

Who holds one:

| Job | Grant | Opened by |
|---|---|---|
| A conversation turn (typed, voice, approval resume, sub-agent child, trigger, workflow wake) | `turn:<threadId>` | `ThreadRunQueue`'s `wrap` (AIAgentService), per queued item |
| A workflow run | `workflow:<runId>` | `OsWorkflowService._drive` |
| A background skill run | `skill:<jobId>` | `AIAgentService.runSkill` (`wrap` into `SkillJobRunner`) |

**Resumed after a restart:** a run restored by `OsWorkflowService.restore()` has no caller, so
its grant would fall back to the owner's identity. `JobGrants.scope()` records the starter's
`{appId, permissions}` as `run.grantScope` when the run starts, and `open(jobId, {scope})`
narrows the grant to it (`JobGrants.narrow`: the stored app id, the intersection of
permissions; never wider). Background skill runs live in memory only (`SkillJobRunner`); they do
not resume after a restart, and they ride their own grant while they run.

Stop: `AIAgentService.stopTurn` closes `turn:<threadId>` as stopped; `OsWorkflowService.cancel`
closes `workflow:<runId>`. `ThreadRunQueue` now runs each item in its own submitter's request
context (`AsyncResource.bind`), not the context of whichever item drained the queue before it.

## 2. Journal and resume

The turn journal (`TurnProgress`, `turn_progress` table) already recorded each step and an
awaited approval. Job grants change what happens after a crash, service restart, reboot or
logout (the home folder is locked by systemd-homed at logout, so the session server stops and
restore runs at the next login):

- **Every cut-off turn continues** (`continuationText`), not only one waiting on an approval.
  It keeps its original request, its steps (a step that was running is now `interrupted`) and a
  resume count. After `MAX_RESUMES` (3) restarts in a row it pauses with a visible note instead
  of looping; "continue" resumes it.
- **A turn cut off before its first step** (a running inbox row with no journal row) is run
  again with a note saying so, up to the same limit.
- **No double actions:** each journaled step carries a fingerprint (`stepFingerprint`: tool +
  exact arguments). The resumed turn may not repeat, unchecked, an *outward* step (mail,
  message, call) that was running when the process died: the tool loop refuses it with
  `MAY_ALREADY_HAVE_RUN` and tells the model to read back whether it happened, or ask.
  Other changes are read back by the model before repeating (the continuation says so).
- **Sub-agents** (`SubAgentManager.restore`) continue instead of being stopped: one whose own
  turn the run-queue restore already continues is left to it; any other active one gets a
  continuation turn. A stop requested before the restart is honoured; after
  `MAX_RESTORE_RESUMES` (3) restarts in a row it is stopped with that reason. The sub-agent
  restore runs after the run-queue restore, so a child is never started twice.
- **Workflow runs** already continued after a restart; they now hold a grant.
- **Approvals** left pending by the old process are still closed as interrupted
  (ApprovalRouter.restore); the continued turn asks again, with a fresh card.

## 3. One notification router (`system-ui-server/src/server/ai/notify/`)

`NotificationRouter` carries everything the Assistant needs the person to see: `approval`,
`question`, `result` and `message`.

Questions and answers of the Assistant reach the person where they are: on the phone when they asked there or are away
from the computer, at the computer when they work at it. An answer still counts only when the person gives it.

- **Asked from a device:** an item of a turn that a phone or browser started (`TurnOrigins`, also the turns of its
  sub-agents and a turn that waited on an approval) goes to that device first, to that one only, and to the desktop
  when it stays open. The conversation's card is at the computer all the same. An Assistant window that happens to be
  open there doesn't count as seen; coming to it afterwards does. An item that may not go to a device (Trust, below)
  follows the rules of the computer.
- **A device that shows the conversation** counts as looking at it, also while the computer is locked: no push, no
  desktop banner. It says so with `AiAgentRpc.reportViewing` over its channel; the computer takes channel and device
  from the connection, never from the request, and forgets it when the channel closes. What only the computer may
  answer (`windowOnly`, a sensitive approval) is shown there all the same.
- **Leaving the desk:** when the person locks the computer or goes idle, an open item that only the desktop has goes
  on to the next channel at once.
- **Nobody reached:** when a delivery wakes no device, the next channel gets the item at once (an addition).
- **Not while looking:** if an Assistant window shows that conversation, visible and focused,
  nothing goes out. A result or message is then simply seen; an approval or question stays
  "in-app" and is delivered the moment they leave it unanswered.
- **Presence** is event-driven: each Assistant window reports its conversation, visibility and
  focus (`AiAgentRpc.reportViewing`, from `AgentPresence.js`), and its connection closing removes
  it. `SessionPresenceSource` adds the session's own state from D-Bus signals: **locked** when
  `os-shell-lock.service` is active (logind's `LockedHint` only while that is unknown), **idle** from logind's
  `IdleHint` (the person's Display session, found with `Manager.GetUser(uid)`; `user/self` does
  not resolve from `user@.service`). `Presence.state()` is `active`, `idle` or `locked`; away
  (idle or locked) reorders channels (the first that reaches them elsewhere first).
- **Held while locked** (`holdWhileLocked`, default on): a desktop banner on a locked screen
  reaches nobody, so local channels wait; on unlock the held items are delivered and, when two
  or more waited, one "While you were away" notification says what (`onReturn`).
  swayidle sets `IdleHint` when the screen turns off, or before suspending when it never does (`PowerPolicy.js`).
- **Escalation:** still open after `escalateAfterSec[urgency]` → the next channel in order.
- **Focus modes and quiet hours:** only local channels (the desktop, whose
  `OSNotificationService` applies the mode itself) and no escalation, unless the item is urgent
  and `urgentBreaksThrough`.
- **Trust:** a sensitive approval (or an administrator action) reaches only trusted channels.
- **First answer wins:** `close(id)` returns true once and withdraws the item from every
  channel it reached (an approval's desktop card becomes its outcome note).
- **Channels** implement `{ id, trusted, local, available?(presence), deliver(item),
  withdraw(item, outcome) }`. Now: `desktop` (`DesktopChannel`) and `device`
  (`DeviceChannel`, the person's phone or browser). Later: WhatsApp, calls.

Wiring: `ApprovalRouter`'s outside channel is `RoutedApprovalChannel`, which hands each request
to the router and closes it there when answered; the thread card channel is unchanged. A reply
routes as `message` for work the person did not just ask for (sub-agent, job, trigger, workflow)
and as `result` for their own request when it took at least 20 s, also after an approval; never for voice (heard),
sub-agent threads (their parent reports) or probes. Opening the conversation withdraws its
results and messages and stops its approvals escalating.

Settings (`notify` in the AI settings, normalised by `normalizeNotifySettings`):
`skipWhileViewing`, `channels` per kind in order, `escalateAfterSec` `{normal, urgent}`
(30 s to 24 h), `urgentBreaksThrough`, `holdWhileLocked`. In Settings → Assistant → Notifications and background
work, and through `AiAgentRpc.getNotifySettings` / `setNotifySettings`.

## 4. Visibility

`AiAgentRpc.listJobs`: turns and workflow runs holding a grant, sub-agents with status and the
reason a stopped one stopped, active workflow runs, and items waiting for the person. Shown in
Settings → Assistant → Notifications and background work, and in the sub-agent panel.

## Performance and correctness

- A turn that routes nothing does no router work; presence is reported only on a real change.
- A grant is a few map operations per job; journal writes are the existing small async ones.
- Tests: `user-session-server/tests/unit/session-runtime.test.js` (grant after the connection
  closes, scope never wider, stop cancels and refuses, owner identity for timers, greeter
  refused), `thread-run-queue.test.js`, `turn-progress.test.js`, `job-resume-guard.test.js`,
  `agent-subagents.test.js`, `workflow-service.test.js`, `notification-router.test.js`,
  `agent-notify-routing.test.js`, Settings `assistant-notify-section.test.js`. Each regression
  test fails on the code before job grants.

Measured on the default dev VM (bun, 2026-12-06, `bench.mjs`):
a notification through the router costs p50 9 µs / p95 33 µs over a direct channel call
(p50 0.5 µs); suppressed while viewing p50 4 µs. A turn's session-end activity
(register + release in `SessionEndService`) costs p50 81 µs / p95 171 µs and spawns nothing for
turns under a second; the logind delay inhibitor (~1 ms to spawn) is taken once work has been
busy for 1 s and kept 30 s after it ends. Against turns of seconds this is not measurable.

## Session end

What will pause or stop at logout/restart/shutdown is one service, `SessionEndService`
(see [Session end](session-end.md)): every Assistant turn, background skill run and workflow run registers there,
and the person gets one dialog listing it (Cancel, Do it anyway, When these finish).

## Not done yet

- An input-idle signal (`ext-idle-notify` in the desktop shell setting logind's `IdleHint`).
- Out of credit / offline backoff with a fallback model is the model health work, not
  re-implemented here.
