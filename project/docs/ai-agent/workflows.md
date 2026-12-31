---
title: Workflows
description: Saved OS-command steps that run unattended -- when to write one, its format, and the rules for validating, approving and running it.
guide: developer
version: 0.2.0
last_updated: 2026-12-10
maturity: preview
topic_id: agent.workflows
token_budget: 1300
---

# Workflows

A workflow is a JSON file of steps that runs with nobody watching: the person,
the Assistant (`workflow run`) or its own `schedule` starts it with an event. Its action steps are the same OS commands the `os` tool runs; its control
steps (if, switch, each, repeat, wait, set, ask, agent, notify, stop, script) are
data, not code. Write one when a job repeats; do a one-off job directly.

## The loop

1. Write the JSON. Find each command with `find <words>` / `caps <area>` first.
2. `workflow validate` it. Fix every error: `at` is the step, `expected` what fits.
3. `workflow dry-run` it on its sample event: commands are mocked, and the path
   and each step's resolved input come back. Check the path is the one you meant.
4. `workflow create` saves it (nothing is saved while it has errors).
5. If it changes anything, or reads the person's mail, chats, calls, clipboard,
   Terminal or notifications, the person approves it: `workflow approve <id>`
   (`private` in the answer of `validate` and `create` names what it reads). You
   never approve it yourself. Call that command by itself: in a terminal line, a
   script or a `request_permissions` plan it is refused. Any later change to its steps or schedule needs a
   new approval. Unapproved, it is saved but never runs: say exactly that.
6. `workflow run <id> --event ...`, then `workflow runs` / `workflow run show`.

## Format

```json
{ "name": "File invoices",
  "sample": { "event": { "file": { "path": "/home/me/Downloads/a.pdf", "name": "a.pdf" } } },
  "limits": { "maxSteps": 200, "maxRunMs": 600000, "maxLoop": 50 },
  "steps": [
    { "id": "text", "do": "files read", "args": { "path": "{{event.file.path}}" } },
    { "id": "kind", "agent": "Is this an invoice? Answer yes or no.", "input": "{{steps.text.result}}", "answers": ["yes", "no"] },
    { "if": { "field": "steps.kind.answer", "equals": "yes" },
      "then": [ { "do": "files move", "args": { "from": "{{event.file.path}}", "to": "~/Documents/Invoices/" } },
                { "notify": "Filed {{event.file.name}}" } ],
      "else": [ { "stop": "Not an invoice" } ] } ] }
```

- `"schedule": {"every": "week", "on": "monday", "at": "09:00"}` makes it a
  standing job ("every Monday at 9"): `every` is day, weekday, week (`on` a day
  name) or month (`on` 1-28); `at` is local time. Its run's event is
  `{"schedule": {"at": ...}}`. The approval covers the schedule; `workflow list`
  shows it and the next run; deleting the workflow ends it. Never set a wake-up
  (`agent triggers`) to run a workflow.
- `do` names one command: a pack command (`files move`) or a catalogue id
  (`rpc:Class.method`, `setting:group.key`, `app:<app>:<command>`); inputs go
  in `args`. `onError: "continue"` keeps going after a failure.
- Templates: `{{event.*}}`, `{{context.*}}`, `{{steps.<id>.result}}` (also
  `.ok`, `.error`, `.answer`), `{{vars.<name>}}` (from `set`), `{{item}}`
  inside `each`, `{{run.id}}`. A value that is one template keeps its type.
  A result is what the command returns: a setting read gives
  `{{steps.<id>.result.value}}`; `workflow run show` shows each result.
- Every `event`/`context` field a step reads is declared in `sample`.
- Conditions: `{"field": "...", "equals" | "notEquals" | "contains" |
  "notContains" | "matches" | "gt" | "gte" | "lt" | "lte" | "exists" | "in": value}`,
  combined with `all`, `any`, `not`.
- `each` and `repeat` take a `max`; `wait` is `{"ms": N}` or `{"until": time}`.
- `ask` pauses the run for the person's answer (`workflow resume <runId>
  --answer ...`). `agent` is one model call; `answers` limits its reply.
- Terminal commands are `script` steps; the exact text is what is approved,
  so it holds no templates. A script with a line that needs the person's own
  yes (publishing, installing, trusting a publisher) is refused.
- `thread send` and `thread new` hand data to a conversation (`do` steps).

## Rules

- Administrator (privileged) commands cannot be workflow steps.
- A run reads only the private things its approval names; another one fails as
  `PRIVATE_NOT_APPROVED`. Name such a command itself in the step, not through
  another one. Running such a workflow or opening its run (`workflow run show`)
  brings those things into the conversation, so it may need the person's yes;
  `workflow runs` only says how it ended.
- An older schedule that was never approved for this runs without that part:
  the step's result says `leftOut`, and the person gets a notification.
- An unattended run gets only the approval given for it; exclusions and the
  permission profile's deny rules still apply.
- A run is saved after every step and continues after a restart; a change cut
  off by the restart is not repeated (it fails as `INTERRUPTED`).
- Run history keeps each step's input and result, secrets redacted, for 90 days
  (the last 200 runs of each workflow).
