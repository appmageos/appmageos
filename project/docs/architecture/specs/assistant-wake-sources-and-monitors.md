---
schemaVersion: 1
id: architecture/specs/assistant-wake-sources-and-monitors
title: Assistant wake sources and monitors
description: How the Assistant's triggers start with the session and run as its owner, and how monitors stream a command, file or journal unit in the thread's sandbox and wake the agent on a match.
guide: architecture
version: 0.1.0
created: 2026-12-03T06:40:11.639Z
updated: 2026-12-03T06:40:11.639Z
tags: [assistant, triggers, monitors, sandbox]
links: []
last_updated: 2026-12-17
maturity: preview
---
# Assistant wake sources and monitors

The design is in
[Assistant context retrieval, permission profiles and run modes](../design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes.md)
§12.

The code:
- `system-ui-server/src/server/ai/triggers/`: `AgentTriggerRunner` and `AgentMonitor`;
- `AIAgentService.startWakeSources` and `_spawnMonitorSource`;
- `AgentToolRegistry.spawnSandboxed`.

The tests are `tests/agent-monitors.test.js`.

## Starting with the session

Before, the trigger runner started on the first Assistant RPC, because at boot there's
no request context and `requireCurrentUser()` throws. After a reboot, no trigger
fired until someone opened the Assistant.

Now:
- `AIAgentService.initialize` schedules `startWakeSources()`.
- It builds the session owner's context from the process identity (`os.userInfo()`;
  the session server runs as that user). It skips the greeter and system accounts.
- It runs `_ensureTriggerRunner()` inside that context.
- Every firing, monitor start and notification goes through `_runAsOwner`. A live
  request keeps its own context.

So the stored triggers (`<config>/ai-agent/triggers.json`; on the image that's
`~/.config/desktop-config/ai-agent/` for a person since 0.3, `/var/lib/appmage/users/<uid>/config/desktop-config/ai-agent/` for a var-layout account) resume as soon as the
session server is up.

## Firing goes through the run queue

A firing calls `converse(thread, text, { wakeKind, coalesceKey })` and returns once
the item is queued:
- one turn at a time per thread, behind anything the user sends;
- never a concurrent turn.

Each trigger has a coalesce key (`trigger:<id>` or `monitor:<id>`), so a burst that
arrives while a turn runs becomes one waiting item. The trigger records
`lastFiredAt` and `fireCount`.

## Monitors

A monitor is a trigger with `type: "monitor"`. It is stored, listed and cancelled
like any other.

| `config.source` | What runs | Where |
| --- | --- | --- |
| `command` | the command line | a fresh sandbox for the target thread, built from its profile |
| `file` | `tail -n 0 -F -- <path>` | the same, so hidden paths (keys, keyrings, browser profiles) stay hidden |
| `journal` | `journalctl [--user] -u <unit> -f -n 0 -o cat` | outside the sandbox, read-only, from an argument vector; the sandbox has no journal |

Before a source starts:
- the equivalent command line is checked against the hard exclusions;
- it is checked against the thread profile's rules (a deny rule refuses it).

A source that can't start disables the trigger and records `endReason` ("Could not
start: …"), rather than retrying every sweep. Creating a monitor goes through the
`manage_triggers` approval, whose description states exactly what will run, unattended.

Matching:
- `config.pattern` is a JavaScript regular expression, case-insensitive unless
  `caseSensitive`.
- **Rate limit** (`rateLimitMs`, default 60 s, at least 5 s): at most one wake-up per
  window. Matches inside the window are counted and delivered together: up to 5 sample
  lines and "… and N more".
- **End:** after `timeoutMs` (default 1 day, at most 7 days) or when the source exits,
  the agent is told once. The trigger is disabled with `endReason`.
- **Stop:** cancelling the trigger, or the session ending, stops the process and the
  sandbox unit.

Interfaces:
- **`manage_triggers`** (agent): `type: "monitor"` with `source`, `command` / `path` /
  `unit` (+ `userUnit`), `pattern`, `caseSensitive`, `rateLimitMsec` and
  `timeoutMsec`.
- **RPC:** `AiAgentRpc.listTriggers` (read) and `AiAgentRpc.cancelTrigger`
  (local-write).
- **CLI:** `os-cfg agent triggers list` and `os-cfg agent triggers cancel <id>`.

## Verified live (test laptop, 2026-12-03)

A schedule trigger and a command monitor were written to the store, then
`user-session-server@1000` was restarted with nobody using the Assistant:
- **Command monitor:** it started in its own `appmage-agent-*` unit. It matched
  `BOOM-618 detected in ~/Assistant` (the sandbox workspace), and its
  thread replied `monitor-ok-618` quoting the line.
- **Schedule trigger:** it fired on time and the thread replied `wake-ok-618`.
- **Cancelling** the monitor removed its unit.
- **Journal monitor:** a user unit's two matching lines (systemd's "Started …" line
  also contained the pattern) woke the thread twice, 5 s apart: its rate limit.

## Not covered

- Monitors of other users' or system journals beyond what `journalctl` lets the user
  read.
- Network-only sources such as a URL poll. Use a command monitor with `curl` in the
  sandbox, which goes through the profile's network proxy.

