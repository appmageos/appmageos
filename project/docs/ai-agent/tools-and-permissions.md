---
title: Tools and Permissions for the Built-in Assistant
description: Current Assistant tools, approval categories, hard exclusions, and safe operating boundaries.
guide: developer
version: 0.3.0
last_updated: 2026-12-12
maturity: preview
topic_id: agent.permissions
token_budget: 1700
---

# Tools and permissions (built-in Assistant agent)

## Tools available today

- `run_shell_command` — runs a command in a real terminal session (bash with a TTY, on
  the Terminal app's PTY stack). The session is listed in the Terminal app as
  "Assistant", so the user can watch or take over. `cd` and env vars carry across calls
  in the same thread. The tool returns when the command finishes, or after `yield_ms`
  (default 15 s) with `running: true` and a `job_id`; the command keeps running as a
  background job, and the thread is woken when it finishes. While one job runs, the next
  command gets its own session (up to 4 per thread).
- `shell_read_output`, `shell_write_stdin`, `shell_kill_job`, `shell_list_jobs` — read a
  job's output, type text or keys (enter, ctrl-c, arrows, ...) into it, stop it (Ctrl-C,
  then the session is closed), list jobs. Typing follows the `shell` permission; the
  others need no approval. The Assistant never types passwords: a job waiting on a
  password prompt reports `waitingForSecret` and the user types it in the Terminal app.
  Agent input pauses while the user is typing in the same session. Stop all and
  deleting the thread end its jobs.
- `read_file`, `list_directory`, `write_file`, `delete_file`, `grant_file_scope` — scoped
  to the user's home directory plus any path explicitly granted via `grant_file_scope`.
- `search_files` — read-only recursive text search (ripgrep-backed) within the current
  file scope.
- `edit_file` — anchored find/replace on an existing file (not a unified diff format):
  give the exact text to find and its replacement; fails loudly if the anchor text isn't
  found or isn't unique, rather than guessing.
- `os_discover` — approval-free observed OS facts, routed guide lookup, and
  exact live semantic-target discovery. Finding commands, app commands and RPC
  methods is the catalogue's job: `find <words>`, `caps <app or group>`, then
  `do <id>`. Each message may already carry the best matches under "May fit".
- `os_semantic_ui` — approval-gated app command/control execution. First resolve
  an exact controller instance/generation with `os_discover`; a dispatched
  operation with no verifier is reported as unverified, not completed.
- `os_cfg_call_rpc`, `os_cfg_list_rpc_methods` — legacy broad in-process
  service-method access; this does not replace generated RPC schema/runtime
  validation. Prefer domain Commands, `os_discover`, typed Actions and the
  exact semantic UI path when available.
- `projects_read` — approval-free task, document, comment, milestone, workflow,
  attachment, activity, search, and diagnostic access through the in-process
  Projects service. It selects the active workspace when `projectId` is omitted.
- `projects_write` — approved task/document/workflow/attachment mutations through
  that same service. It automatically identifies the Assistant thread as the actor;
  callers should still pass revision and idempotency guards in `options`.
- `avatar_control` — see `avatar.md`.
- `phone_call` (`os voip call`) — the Assistant's own call, through VoipService. The SIP
  account needs agent access enabled in Settings → Phone (a second gate approval
  doesn't bypass); dialing states the call's objective (`intent`), enforced in that
  call's own prompt. Each call runs in its own thread; its outcome and transcript come
  back to the thread that placed it. See `voip-architecture.md` §140.
- `manage_triggers` — create/list/cancel a wake-up trigger (`schedule`, `file`,
  `process`, or `event`) that resumes a thread later, unattended, without the user
  sending another message. Firing one is a normal turn with full (approval-gated) tool
  access, in the same conversation or a fresh one.
- `web_search`, `web_fetch` (`web search|fetch`) — untrusted results.
- `general_task` (a skill, not a tool call directly — see below) — run an arbitrary
  open-ended instruction with the same tool access as the parent conversation.

## The hard exclusion list is absolute

A fixed set of destructive/dangerous shell command patterns and filesystem paths (see
`AgentToolExclusions.js` in the source repo if you have it) are refused unconditionally —
no user, thread override, or approval can permit them. If a request would require one,
say so plainly and suggest the user do it themselves outside the agent, rather than
trying alternate phrasings to route around it.

## Approval and permission categories

Every tool call other than pure read-only listing/search either runs immediately or
pauses for the user to approve/deny it in-chat, based on a permission policy with seven
categories: `shell`, `fileWrite`, `fileDelete`, `osCfg`, `avatarControl`, `phoneCall`,
`triggers`. Each category has a global default (admin-configurable in Settings) and can
be overridden per conversation thread (e.g. a user can mark "always allow shell" for one
specific thread without changing the system-wide default). `avatarControl` defaults to
auto-approved system-wide since it can't do anything destructive; the others (including
`phoneCall` and `triggers` — both reach a real person or run the agent unattended later,
so neither is safe to leave silent by default) default to approval-required. The hard
exclusion list above is checked first. `projects_write` and `os_semantic_ui` use
`osCfg`; `os_discover` and `projects_read` never need approval. A
voice-mode conversation auto-refuses (rather than pausing on) any tool call that would
otherwise need approval, since there's no way to approve something mid-call — see
`voip-architecture.md` §140 and the Fixed entries under this date in `CHANGELOG.md`.

### RPC calls by risk class

`os_rpc_call` (and the legacy `os_cfg_call_rpc`) also look up the generated risk class of
the method they name (see the "Risk classes" section of the agent capability contract
generation spec):

- `read`: runs without asking, even when `osCfg` asks.
- `local-write`: follows the `osCfg` policy.
- `destructive`: asks, unless the user saved an allow rule for it.
- `outward`, `privileged` and `sensitive`: ask every time; no saved rule or `auto`
  policy turns that off.

An unknown method falls back to `osCfg`, and the runtime refuses it anyway.

An `os` command is the os-cfg command of that name, run by its risk. Its file
and folder inputs go to the profile's file rules like `read_file`/`write_file`
(the keyring never). The Assistant signs its changes as its thread (no `--actor`).

## Permission profiles and run modes

The categories above are only the last fallback. The thread's **permission profile**
(allow/ask/deny globs over `command`, `fileRead`, `fileWrite`, `rpc`, `url`, `app`,
plus defaults per risk class) and its **run mode** decide first. The user sets both
in the thread header; the Assistant cannot.

- **assisted**: an unmatched action asks.
- **auto**: an unmatched action goes to a reviewer model, which allows, asks or
  blocks it. A block comes back to you as the tool's result.
- **locked**: anything that would ask is refused.

If a call is refused or blocked, give the user its `permission.reason`; don't
rephrase the call to get around it. Only the user can change the profile or mode.

## Asking once, up front

When several steps would each ask, ask once with
`agent permissions request`: `items` lists the exact calls to come. For one
thing the task creates and then changes many times (a Studio video), list it
in `resources` as kind and id. The card covers only changes to what this task
creates: no existing one, deletes, shell, other apps, recording or sharing.
Commands outside the sandbox or as root are decided each time they run.

## Skills

A skill is a longer-running, structured task definition (turn/timeout/cost caps,
pause/resume) rather than a single tool call. `general_task` is always available and
takes free-form instructions. When a skill finishes (or a background job it started
completes), the agent is notified asynchronously through the internal event bus rather
than the user having to ask "is it done yet?" — if you are running a skill and it
reports it will notify on completion, don't poll; wait for that notification.
