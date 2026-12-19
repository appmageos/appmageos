---
title: UI and RPC Automation
description: Deterministic operating rules for current UI surfaces, typed actions, routines, schedules, and session RPCs.
guide: developer
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
topic_id: agent.automation
token_budget: 1400
---

# UI and RPC automation

Use RPC/domain commands for state and UI automation for visual behavior. Both
run as the logged-in user and retain underlying approval/elevation checks.

## Current UI path

```bash
os-cfg ui surfaces --compact
os-cfg ui resolve --app-id org.appmage.Settings --view wifi --control wifi.enabled
os-cfg ui act '<resolve JSON>' control wifi.enabled --operation set --value true
```

`act` (alias `semantic`) takes `resolve` JSON.
`surfaces` is required because first-party WebViews register dynamically and
can reconnect. Semantic execution locks the exact window/controller/generation
returned by `resolve`; ambiguity, stale incarnation and non-ready apps fail
explicitly. A low-level dispatch without semantic verifier is not success.
The Assistant's `os ui targets|resolve|act` and `os rpc call` are these
commands; the rest of `ui`/`rpc` is terminal-only.
Live `menus.entries` are a partial fallback: `app.menu.invoke` takes the exact
current entry token, but the callback is only dispatched, not verified. Prefer
named app commands/RPC. Assistant use requires a fresh approval displaying the
server-derived menu path, app/window and revision; `osCfg:auto` and persistent
approval cannot bypass it. A menu/model/target change requires a new resolve
and approval. Never infer success from dispatch alone.
Terminal PTYs have a typed owned-session path: discover a session ID with
`TerminalRpc.listSessions`, use `TerminalRpc.writeInput` for bounded input,
then `TerminalRpc.readOutputSnapshot` for recent output/status. Compare its
`outputRevision` before/after input to detect a new output frame. Output may
contain ANSI escapes and private text; a write admission or output frame is
not proof that the shell command finished successfully. Assistant approvals
show the complete short input, while structured audit records its byte count
only. Longer input stays available to a user-authorized CLI RPC call.

Raw selector batches and `eval` are **development-only**. Development batches
live under `/usr/share/appmage/ui-controller/batches/`; treat them as fixtures
only when their description and expected state match the job. Release images
reject them with `RAW_UI_DISABLED`, even though semantic discovery/control is
available. A batch result records every step; inspect each step, not only the
process exit code.

## Generated contract discovery

```bash
os-cfg contracts search window --limit 10 --json
os-cfg contracts list rpc --limit 25 --json
os-cfg contracts describe rpc:DesktopWindowRpc.listWindows --json
os-cfg contracts app org.appmage.Settings --json
```

The immutable catalog is generated from the installed CLI, `@rpcMethod`
registrations, controller primitives, and reviewed UI batches. Search compact
summaries first and describe only the selected contract. RPC schema expressions
are source-derived guidance; runtime validation remains authoritative.
`agentScope: global` identifies OS-wide discovery, not permission to mutate.
Settings also owns shared `OSConfigurationRpc`/`UpdateRpc` references;
Projects, live UI and Experience are OS/runtime surfaces, not invented
built-ins. Raw eval and privileged/update methods retain their runtime gates.

Selector batches are diagnostic compatibility tools, not semantic contracts.
Semantic controls/app commands declare stable IDs and bounded state; live
targets add readiness and generation. Actions plan, authorize and verify over
these contracts. There is no public Intent registry. Fail on ambiguity or
reconnect; never guess a selector.

## Development-only diagnostic evaluation

```bash
os-cfg ui eval 'return {title: document.title, ready: document.readyState}' \
  --surface desktop --timeout 5000
```

Evaluation has `window`, `document`, and the surface ApplicationClient as
locals. Return JSON-serializable, bounded state. Do not dump the full DOM,
credentials, storage, or unrelated user content. Do not persist CSS selectors
or arbitrary evaluation as a stable automation API.

## RPC path

```bash
os-cfg rpc call DesktopWindowRpc.listWindows '{}'
os-cfg rpc events --filter '<topic>'
```

Prefer a documented category command where one exists. RPC calls require exact
method names and payloads and may require context/elevation. Never guess a
payload or bypass a failed authorization check. Event subscriptions are
preferred to tight polling loops.

## Deterministic sequence

1. Inspect capability and current state.
2. Resolve the exact surface/method.
3. Check preconditions and identity.
4. Perform one bounded operation.
5. Wait on readiness/event with a deadline.
6. Query structured post-state or a precise UI assertion.
7. Stop on ambiguous target, stale state, timeout, or authorization failure.

## Typed catalog discovery

```bash
os-cfg automate capabilities --json
os-cfg automate search theme --json
os-cfg automate describe "$REFERENCE_FROM_SEARCH" --json
os-cfg automate plan system:org.appmage.window.list --parameters '{}' --json > /tmp/window-plan.json
os-cfg automate run /tmp/window-plan.json --json
os-cfg automate history --limit 5 --json
os-cfg automate doctor --json
```

Catalog discovery is installed, digest-checked, and resolves explicit
`system:`, `user:`, and `project:` provenance. Action planning validates JSON
inputs, pins the exact namespace/version/digest, aggregates effects and
permissions, and performs no mutation. Available capabilities come from the
server's explicit handler registry; clients cannot assert them. `run` accepts
the saved plan rather than silently regenerating it, rechecks UID, deadline,
digest, action version, handler target, capabilities, effects and permissions,
then verifies and stores redacted evidence. The current executor allows
registered, unpermissioned `read` actions and exact, surface-bound semantic-UI
`local-write` actions with supported verification. Other writes and
permissioned effects fail closed; inspect execution capabilities before relying
on a plan. Routine execution and schedule activation/firing remain unavailable.
Never infer availability from a schema.

Catalog lists contain compact summaries and default to 10 results. Follow
`nextCursor` only when more candidates are needed, then call `describe` for one
selected action. Do not load every full action contract into model context.

The built-in Assistant has the same `automate` commands (`os automate
search` → `describe` → `plan` → `run`), and its `automate run` goes through the
plan-bound approval card; do not ask for or invent a per-application tool. Planning replaces any
caller-supplied capability claim with the executor's registered capabilities
and handler fingerprint. Read Action runs remain approval-free. A semantic
`local-write` run requires fresh human approval showing the exact validated
plan, live target and complete bounded parameters even under auto/wildcard
policy. The Assistant derives the effect from the executor's read-only
plan-policy inspection, never the plan's caller-supplied `effects` field; the
executor revalidates after the approval pause. A failed execution record is
not a completed user outcome.

Procedures are non-executable guidance. Routine execution and schedule
activation remain unavailable; no schedule may retain an approval.

An eventual UI action is successful only after its declared postconditions
pass. Event delivery, a click, or an RPC response alone is not success. Results
bind the runtime UID and exact surface generation and carry sanitized typed
output plus verification pass/fail evidence; reconnecting or replacing the
surface makes the plan stale.
