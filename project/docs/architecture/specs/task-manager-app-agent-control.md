---
schemaVersion: 1
id: architecture/specs/task-manager-app-agent-control
title: Task Manager App Agent Control
description: Task Manager package and component-owned commands/state, destructive-operation rules, lifecycle, test matrix and explicit gaps.
guide: architecture
version: 0.2.0
created: 2026-10-03T23:46:53.858Z
updated: 2026-10-04T12:00:00.000Z
tags:
  - agent-control
  - built-in-apps
  - task-manager
links:
  - architecture/specs/built-in-app-agent-manifest
  - architecture/specs/calculator-app-agent-control
last_updated: 2026-10-14
maturity: preview
---

# Task Manager App Agent Control

## Status

The package migration moves the existing implementation into `apps/task-manager/`, with
34 passing host tests and source-derived schema parity. Installed evidence for
this migration is tracked separately; historical qualification below is not
current source-bound proof. In particular, the prior complete run on default/953
does not qualify new source or imply permission to repeat privileged tests.
Release-image qualification remains separate and pending.

## Architecture

```text
OsTaskManagerApp command/state fields -> shared ApplicationContract executor -> TaskManagerModel
```

The owning package contains its manifest, launch layout, root component, real
monitoring/operation model, linked Markdown and tests. There is no app-specific
Feature/CommandRegistry or AI JSON layer. System/process RPCs remain shared;
the SDK re-exports the existing chart helper also used by desktop widgets.
The model reads the shared snapshot already held by the window (no second sampler).
Navigation, table headers, rows, filters, refresh, the inspector close button
and menu retain `runCommand` / `bindCommand` through the same shared executor.
Inspector controls are built once per inspected item and later samples only
patch text (TM3). End task and Force stop remain delegated to `performAction`
so failures still show the human error dialog, and Force stop keeps its native
confirmation supplying `confirmForce`. Six internal views are not URL routes.

Canonical app guidance: `apps/task-manager/docs/index.md`; package host suite:
`just test-app org.appmage.TaskManager`. The shared base owns registration,
readiness and teardown; the model releases its observers when the window closes.

## Supported operations

| Command | Notes |
| :--- | :--- |
| `task-manager.view.open {view}` | Six views; verified by page and tab state. |
| `task-manager.filter.set {view, query}` | <=128 printable chars, four tables; verified by visible row count. |
| `task-manager.sort.set {view, key, direction}` | Keys validated per table. |
| `task-manager.inspect {kind, key}`, `.inspector.close` | Fails with `TARGET_NOT_FOUND` if the item is gone. |
| `task-manager.application.processes.show {applicationId}` | Uses authoritative workload PIDs; retains the subset across refreshes. Shared-runtime windows without attribution reject with `CONTROL_NOT_ACTIONABLE`. |
| `task-manager.refresh` | Verified only if fresh data replaced the old. |
| `task-manager.scope.release` | Back to current-user scope; token must be revoked. Widening needs a human elevation dialog and is not a command. |
| `task-manager.process.stop {key, pid, force?, confirmForce?}` | **Destructive.** Key and pid must match a listed process, pid >= 2, force needs confirmForce. Verified by re-querying `SystemRpc.getSystemMetricsSnapshot` until the process is gone or a zombie. |

States: `task-manager.state` (view, scope, selection, filters, sort, counts, health, headline metrics), `task-manager.list {kind, query?, limit<=100, sortBy?, direction?}` (with the status of the table: ready, not-loaded, error or outdated) and `task-manager.performance` (the figures of Overview and Performance).

State additionally reports bounded `queries.services` and `queries.startup`:
`status` (`not-loaded`, `ready`, `error`), `readAt` and `errorCode`. Retained rows
after a failure are not fresh data. Error messages/private filesystem paths
are not included in this state.

## Human actions and command settlement

The contract runs one command at a time, and `task-manager.process.stop` stays busy until the exit shows up in the next sampler tick (up to ~6 s, `exitWaitMs`). Human clicks and keystrokes go through `OsTaskManagerApp.runCommand`, which serializes them in arrival order behind a promise queue and waits up to 25 s (longer than the slowest command's 20 s deadline) for `COMMAND_BUSY` to clear. Before this, a human action arriving more than 3 s into a stop was dropped with only a log line (seen as an intermittent live failure at the filter-clear step). A failed action does not block the ones queued behind it; a closed window drops them. Regression tests use mock timers to hold a stop busy well past the old 3 s limit.

## Privacy and security

Process command lines and startup `exec` strings are never returned (they often hold secrets). Task Manager sends `expectedKey: pid:starttime` to `SystemRpc.killProcess`. The root-owned helper opens a kernel pidfd, checks the sampled incarnation and signals only that handle, with no numeric-PID fallback on the verified path. Other-user requests retain the elevation token gate and go through the typed Root1 `KillProcessVerified` method and existing polkit/session-agent authorization. Legacy callers without an expected key retain their old behavior; Task Manager never uses that legacy path. Approval policy for destructive agent actions belongs to the agent permission layer, not this contract.

## Test matrix

| Area | Evidence |
| :--- | :--- |
| Unit/shared | `apps/task-manager/tests/task-manager-agent-control.test.js` (34 passing); shared sampler/startup/CLI regressions run separately |
| Domain | Stop identity, PID 1, unconfirmed force, RPC failure, exit verification; refresh/scope verification |
| UI binding | Static commandId check; human stop via dialog then command; TM3 stable inspector |
| Live | `just test-task-manager-live <instance> <uid>`: exact-incarnation owned window and current-user synthetic processes. Current migration evidence is tracked separately; historical runs below remain dated. |
| Lifecycle/error | `STALE_TARGET`, `TARGET_NOT_READY`, listener disposal |

## Explicit gaps

### Independently reproduced installed checkpoint (2026-10-04)

`just test-task-manager-live default 953` passed after full deployment,
including six views, current-user service/startup refresh, filters/sort/inspector,
semantic SIGTERM, real human End task, independent process-incarnation disappearance,
and exact window/controller cleanup. The corrected script owns child PIDs rather
than searching globally by command line. Host contract suite: 27 passing tests.
Focused kernel helper/authorization suite: 3 passing tests; native builder: 8.
Three further runs on another test machine passed. This accepts the tested
current-user checkpoint, not exhaustive all-users/native-confirmation coverage
or release-image qualification.

Services and startup are read-only rows. Failed services queries preserve rows
and reject refresh (`SERVICE_QUERY_FAILED`). The same
rule applies to startup directory/entry read failures and malformed responses, using
`STARTUP_QUERY_FAILED`; its host regression covers failure and recovery.
Stops send the exact `pid:starttime` key so the backend refuses recycled PIDs.
Cross-user termination was subsequently exercised in the complete gate below,
limited to the explicitly authorized owned synthetic fixture.

## Approved scope checkpoint (2026-10-04)

`just test-task-manager-live default 953 scope` passed after a real human
administrator approval. It observed system-scoped service rows, immediately
executed `task-manager.scope.release`, and verified current-user/non-elevated
state. The same run proved SIGTERM and explicitly confirmed SIGKILL on three
owned current-user synthetic processes, actual human End task, bounded reads
of all four tables, fresh event-journal cursors and exact window/controller
cleanup. No other user's process was signalled.

The optional `scope` argument is never used implicitly. The default test is
unattended and current-user only. The closed-controller check exposed a defect:
the server rejects the target, but the direct CLI transport dropped its code.
Typed error preservation has two passing host tests and the installed strict
closed-controller check now passes with a typed target error.

## Verified application drilldown correction

Application inspection must address the same merged rows the user sees,
including window-backed first-party apps. The semantic command
`task-manager.application.processes.show {applicationId}` shares the human
View processes executor, retains the selected workload across sampler ticks,
and returns `CONTROL_NOT_ACTIONABLE` when a shared-runtime window has no
authoritative per-application process attribution. It must not invent PIDs or
terminate shared hosting processes. The 32-test host suite covers merged-row
inspection, unavailable attribution, human executor parity and sampler persistence.
`just test-task-manager-live default 953` passed after deployment: actual human
View processes, nonempty process readback, subset persistence after refresh,
normal navigation reset, owned SIGTERM/SIGKILL and exact cleanup. This is a
verified correction, not a claim of exhaustive app qualification.

## Whose approval it is

An administrator approval that a person gives in a window is for that person's
own actions. The rule is the same in every app and is kept in the shared layer
(`PageActor.js` in the page, `OSElevationService` and `root-approvals.js` in the
session server):

- An agent (the Assistant, an automation, or one that works in a window) asks
  for an approval of its own. The person sees and answers the question. It
  covers that conversation only and ends after 5 minutes at most.
- In Task Manager an agent lists, counts and ends the person's own processes,
  also while the window shows all users. The window's own display and the
  person's clicks use the person's approval.
- An agent ends a process by number and start time (`expectedKey`). Processes
  the desktop needs are refused by the same rule as its services.
- The shared sample stream carries the person's own processes only. Command
  lines are not returned to an agent, and its search count covers only the
  values its list shows.

## Complete qualification modes

`just test-task-manager-live <instance> <uid>` remains unattended and current-user
only. `scope` requests human administrator approval. `native` requires actual
Cancel followed by Force stop on native dialogs; both process outcomes are
checked independently. `complete` combines these and additionally starts one
owned `sleep` fixture under the existing unprivileged UID 65534. While the window shows
all users, the Assistant must neither list nor stop it; the person's approval
stops its exact PID/start-time incarnation, and the grant is released. The fixture is never added to the default test implicitly.

The reviewed inventory and qualification plan map fourteen jobs to shared host
regressions and the installed complete run. Evidence is emitted only after
owned processes, windows/controllers and temporary files are cleaned up.
All supported sort columns/directions and all four filters are exercised.
The native-only run passed; the first complete run verified the cross-user
fixture but correctly failed when the human cancelled both Force Stop dialogs.
`just qualify-app org.appmage.TaskManager --run --instance default --uid 953`
subsequently passed with no findings.
Both host and installed checks passed without skips, all fourteen job mappings
and six installed gates were reported, and cleanup/target identity were verified.
The focused kernel process-identity suite additionally passed all three tests.
Release-image qualification remains separate from installed development proof.
