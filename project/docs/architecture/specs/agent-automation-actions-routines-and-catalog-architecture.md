---
title: Agent Automation Actions, Routines, Schedules, and Catalog Architecture
description: Platform contract for discoverable typed actions, deterministic reusable routines, and safe schedules that let humans and AI agents control AppMageOS without brittle ad hoc scripts.
guide: architecture
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
---

# Agent Automation Actions, Routines, Schedules, and Catalog Architecture

## v0.2 delivery boundary

The v0.2 qualification covers first-party app, Experience and OS control for v0.2.
Commands/RPC, semantic app commands/controls, exact Live UI targets,
verification, and installed-agent discovery are required. Routines,
schedules, recording/promotion and a broad human builder remain in this
architecture but are explicitly deferred. An installed catalog may discover
their schemas while capabilities must truthfully report execution unavailable.
No v0.2 gate may treat a typed routine or schedule as a prerequisite for
controlling a built-in app. Agents can compose their own user work using the
available commands and exact Actions without a public Intent registry.

## 1. Decision and terminology

AppMageOS will provide an **Automation Catalog** through `os-cfg automate`.
The catalog contains three deliberately different artifact types:

- An **action** is one typed semantic operation exposed by an application or OS
  service, such as `settings.open-section`, `files.create-folder`, or
  `window.wait-until-visible`. It declares inputs, outputs, preconditions,
  effects, permissions, timeout, retry safety, and verification.
- A **routine** is a versioned declarative composition of actions, approved RPC
  calls, waits, assertions, branches, bounded iteration, and named outputs. It
  performs a deterministic job and produces a structured execution record.
- A **schedule** is a declarative trigger and run policy bound to one exact
  action or routine reference. It controls *when* a job is proposed or run,
  never changes what that job is authorized to do, and has its own history.

“Snippet” is rejected as the platform term because it suggests untyped code
with ambient access. A **procedure** is non-executable Markdown guidance for a
human or agent. The repository's historical workflow directory name remains
for compatibility, but new user-facing Projects data uses `procedures/`.
Automation routines are executable application-control artifacts.

Project procedures describe a user's human/agent process and may reference a
routine, but their Markdown is never executed. Routines automate the user's
own work inside AppMageOS—such as organizing files, preparing a client
workspace, processing media, or publishing the user's application—not the
maintenance lifecycle of AppMageOS itself.

The catalog is a shared platform primitive. The Projects system stores,
documents, versions, tests, and links user/project routines, but it does not
implement their execution engine.

## 2. Goals

1. Let an unfamiliar agent discover how to control every first-party app
   without reading its DOM or guessing RPC payloads.
2. Prefer semantic state operations over simulated mouse and keyboard input,
   while retaining observable UI actions where interaction itself matters.
3. Make successful agent-discovered sequences reviewable, parameterizable,
   testable, and reusable instead of losing them in conversation transcripts.
4. Give humans the same catalog, builder, execution history, and permission
   model as agents.
5. Produce deterministic failures: an unexpected screen or stale state stops
   safely rather than acting on a vaguely matching element.
6. Keep app control composable across UI surfaces, `os-cfg` commands, typed
   RPCs, and event subscriptions without permitting arbitrary shell execution.

## 3. Architecture

```text
App-owned action manifests        System action adapters
          |                    (window, UI, files, projects)
          +----------------------+-------------------+
                                 v
                        AutomationCatalogService
                     schemas, versions, capabilities
                                 |
                    AutomationExecutionService
             authorize -> plan -> execute -> verify -> record
                       /            |             \
              Projects UI     os-cfg automate    Assistant/MCP
```

Both services run in the authenticated per-user runtime. They call registered
services and UI controllers in-process. They do not spawn `os-cfg`; the CLI is
another client of the same RPC surface.

## 4. Catalog namespaces and storage

Catalog identifiers are stable, lowercase, reverse-domain-style names scoped
by owner, for example `org.appmage.settings.open-section`. Aliases may provide
short CLI names but are never stored in routines.

There are three precedence-separated namespaces:

1. `system:` — immutable, tracked actions, routines, and schedules shipped in
   `/usr/share/appmage/automation/`;
2. `user:` — reusable artifacts owned by the current user under
   `$XDG_DATA_HOME/appmage/automation/`;
3. `project:` — repository-specific routines and schedules stored through the Projects
   service under the active project's `automation/` directory.

Only absolute `XDG_DATA_HOME` values are valid. If it is missing or relative,
the per-user services use the process user's `$HOME/.local/share` default;
relative XDG values must never be resolved under the daemon working directory.
Explicit catalog/history root overrides are for trusted host/test configuration
and must also be absolute. The production session unit supplies absolute
UID-scoped XDG paths, so this rule does not relocate installed data.

An explicit fully qualified reference always wins. Short resolution order is
project, user, then system, but shadowing produces a warning and the resolved
ID/digest is recorded. System artifacts are read-only. Runtime locks and
execution state belong under `$XDG_RUNTIME_DIR/appmage/automation/`; disposable
compiled plans and caches belong under `$XDG_CACHE_HOME/appmage/automation/`.

Artifacts are YAML or JSON with a versioned JSON Schema. Files remain the
source of truth; indexes are rebuildable. User/project writes use the same
atomic, revision-guarded file core defined by the Projects architecture.

## 5. Action contract

Each action manifest declares:

- stable ID, version, owner app/component, maturity, and concise description;
- JSON input and output schemas with safe examples;
- required app/surface/service capabilities and supported versions;
- required agent grant and per-operation approval/elevation scopes;
- effect class: `read`, `local-write`, `external-write`, `communication`, or
  `privileged`;
- idempotency and retry classification;
- default and maximum timeout;
- preconditions and postcondition verification;
- cancellation behavior and optional compensation action;
- telemetry redaction policy;
- owning source, tests, runtime guide, and support contact/component.

### 5.1 Action implementations

Actions use the narrowest deterministic adapter available:

1. **Service action** — calls a typed domain service/RPC and verifies returned
   state. Preferred when the UI is only a view of that state.
2. **Semantic UI action** — operates through an app-registered controller and
   stable semantic targets, then verifies UI/application state.
3. **OS action** — uses a typed compositor/session primitive such as launch,
   focus, wait, or close.
4. **Accessibility action** — future adapter for third-party native apps using
   AT-SPI or the applicable sandbox portal.
5. **Raw evaluation/input** — development-only diagnostic escape hatch. It
   cannot be published as a trusted release action or silently promoted.

An action does not duplicate business validation. A service action calls the
same domain method as the UI; a semantic UI action invokes the component's
registered intent handler. Direct mutation of component internals is invalid.

### 5.2 Semantic UI targets

First-party components register durable targets and intents rather than expose
CSS selectors as their public contract. A target contains a semantic ID, role,
current state, supported intents, parameter schema, and readiness generation.
Accessibility roles/names are preferred as the underlying locator, matching
the established reliability practice of user-facing semantic locators. CSS
and DOM structure remain private implementation details.

The controller automatically waits for exactly one ready target. Zero or
multiple matches fail. Every state-changing intent includes a surface instance
ID, app route/state fingerprint, and readiness generation so a routine cannot
act on a stale or replacement document.

## 6. Routine contract

A routine declares metadata, typed parameters, required capabilities,
permissions, expected starting state, steps, named outputs, final assertions,
and compatibility bounds. Supported steps are intentionally finite:

- `action`: invoke a catalog action;
- `parallel`: execute independent actions with a declared concurrency limit;
- `wait`: await a typed event or state predicate with a deadline;
- `assert`: compare structured state without side effects;
- `choose`: branch on a typed prior result;
- `forEach`: bounded iteration over a bounded prior result;
- `set`: bind a JSON value or derived field to routine context;
- `emit`: expose a sanitized named result;
- `call`: invoke an allowlisted, discoverable RPC during migration only.

There is no shell, `eval`, arbitrary JavaScript, unbounded loop, recursive
routine call, implicit network fetch, or dynamically constructed action ID in
a trusted routine. Composition is cycle-checked and expanded to a bounded plan
before execution.

Each step has a stable ID, timeout, retry policy, `when` condition, and failure
policy. The default is stop and compensate completed reversible steps in
reverse order. Optional cleanup can run after failure, but a failed assertion
cannot be reclassified as success.

## 7. Planning and deterministic execution

Execution is two-phase:

1. **Plan** resolves exact artifact versions/digests, parameters, targets,
   capabilities, permissions, expected effects, maximum calls, and time budget.
   It performs no mutation and returns a human/agent-reviewable plan.
2. **Run** binds to that plan digest, obtains required grants/approvals, executes
   through the per-user service, verifies every postcondition, and records the
   result. A changed artifact, capability, or target generation invalidates the
plan instead of being accepted silently.

Plan documents use deterministic, recursively key-sorted JSON before SHA-256
binding, following the invariance objective of RFC 8785. Action parameters are
validated with strict JSON Schema 2020-12 semantics. The first implementation
ships action-only, non-mutating plans; routine plans remain unavailable until
typed substitution and every expanded action input can be validated.

Long operations return a job ID and event stream. Cancellation is cooperative
and bounded. Event subscriptions are preferred over polling. Retries are
allowed only when the action declares them safe or supplies an idempotency key.

An execution record contains actor/grant identity, routine and action digests,
sanitized inputs/outputs, step timing, retry/cancellation state, assertions,
effects, errors, and trace correlation ID. It never contains secrets, full
private document bodies, passwords, tokens, or unredacted keystrokes.
Operation/span naming follows stable low-cardinality semantic conventions so
logs, metrics, and traces correlate without embedding user data.

## 8. Schedule contract and lifecycle

A schedule contains a stable ID/version, title, enabled state, static target
reference and parameters, trigger, overlap policy, missed-run policy,
environmental conditions, validity window, effects, permissions, provenance,
documentation, and tests. Dynamic target IDs and embedded code are forbidden.

Supported triggers are deliberately typed:

- `calendar`: a validated calendar expression plus explicit IANA timezone;
- `interval`: a bounded interval, optional anchor, and bounded jitter;
- `event`: a catalogued local event with a structured predicate and debounce.

Timezone and daylight-saving behavior belong to the calendar engine, not an
agent's prompt. Wall-clock schedules retain the declared local time across DST;
interval schedules use monotonic elapsed time while the user manager is alive.
The scheduler records the resolved fire instant and timezone offset for audit.

Overlap is one of `forbid`, `replace`, or bounded `allow`. Missed runs are
`skip`, `run-once`, or bounded `catch-up`. Network, metering, AC-power, idle,
start, and end conditions can defer or suppress a run. Defaults are conservative:
disabled, no overlap, no catch-up, and no implicit wake-from-suspend.

Enabling a schedule is a mutation requiring effect/permission review. At each
fire, the scheduler resolves the target again, creates a fresh digest-bound
plan, and runs only if capabilities, grants and approvals are still valid. A
schedule never stores an approval token and never upgrades its target's
authority. Failure, cancellation, skipped/deferred runs and target drift are
durable structured outcomes. Disable is immediate; an already-running job is
cancelled only when explicitly requested.

The per-user scheduler is systemd-managed and survives UI/agent exits. Durable
definitions and bounded history remain ordinary user/project files; runtime
leases prevent duplicate firing across service restarts. Import/export retains
the declarative artifact but defaults imported schedules to disabled.

## 9. `os-cfg automate` surface

```text
os-cfg automate capabilities|schema|doctor
os-cfg automate action list|search|describe|plan|run
os-cfg automate routine list|search|show|create|update|validate
os-cfg automate routine plan|run|cancel|history
os-cfg automate schedule list|search|show|create|update|validate
os-cfg automate schedule enable|disable|next-runs|run-now|history
os-cfg automate record start|status|stop|show
os-cfg automate promote <record-id> --to user|project
os-cfg automate test <action-or-routine>
```

Discovery results support capability, app, effect, permission, maturity, and
version filters. `describe --json` returns the complete machine-readable
contract and token-bounded examples. `plan` is always available before `run`.
All execution output uses the same versioned response envelope as
`os-cfg projects`.

The catalog also appears through generic `os-cfg commands` and RPC discovery.
Installed agent documentation routes by goal (“change display settings”), app,
and capability rather than requiring an agent to know an action ID first.

## 10. Recording, authoring, and promotion

Recording captures structured actions, RPC calls, waits, target fingerprints,
and results from an exploratory agent/human session. It does not capture raw
passwords or promote artifacts automatically. Failed guesses and diagnostics
remain visible in the record.

Promotion opens or creates a draft user/project routine with:

- dead and duplicate steps identified, not silently removed;
- literal user data highlighted for parameterization or redaction;
- raw UI evaluation/RPC glue marked as untrusted migration debt;
- inferred preconditions and assertions requiring confirmation;
- schema validation and a generated test scaffold.

An agent may create and revise draft routines through Projects, run them within
the user's current grants, and propose promotion. Publishing into `system:`
requires normal source review, tests, image build integration, and signature/
provenance checks; runtime agents cannot mutate it.

## 11. Application integration contract

Every first-party application must eventually provide:

- an application automation manifest and current capability state;
- semantic targets/intents for essential visible operations;
- service actions for core non-visual operations;
- readiness and state-change events;
- deterministic action tests and representative routine tests;
- concise agent routing documentation and source-map entries;
- explicit unsupported operations and permission/effect classifications.

The AppBuilder component base should provide registration helpers so actions
are defined beside the component/domain method they control and removed when
the component disconnects. Build validation detects duplicate IDs, missing
schemas, orphaned targets, missing tests/docs, and actions whose declared RPC
or target no longer exists.

## 12. Human experience

The Projects application gains an **Automation** area containing catalog
search, action details, a visual/text routine and schedule builder, next-run
preview, plan preview, permission
and effect summary, execution progress, failure evidence, history, test cases,
and promotion/review. The UI edits the same files and schemas available to
agents; it does not produce an opaque proprietary format.

Users can copy a stable `os-cfg automate ...` invocation, link a routine to a
task/document, and inspect exactly which app actions and permissions it uses.
Potential external communication or privileged effects are prominent before
execution.

## 13. Security model

- Discovery is read-only; execution requires the existing scoped agent grant.
- Each action still passes its underlying service authorization and polkit
  boundary. A routine cannot aggregate weak actions into greater authority.
- Plans cannot request approvals on behalf of the user or interact with the
  human-only approval surface.
- Schedules never persist approval tokens. Every triggered run passes current
  grants, policy, capability and underlying RPC/polkit authorization again.
- App manifests are trusted only according to package provenance. User/project
  routines are data, not executable code.
- Remote/fleet execution is a later transport over enrolled-machine identity;
  it must preserve per-device planning, consent, audit, and cancellation.
- Third-party app accessibility control is a separately permissioned adapter,
  never a reason to expose compositor-wide input injection to every action.

## 14. Migration from current mechanisms

Current `os-cfg ui batch` JSON files become legacy action/routine inputs:

1. inventory and add description, ownership, expected surface, fingerprint,
   parameters, timeout, effects, and assertions;
2. replace CSS/eval steps with semantic targets or service actions;
3. wrap unavoidable migration RPC calls in discoverable typed declarations;
4. run old and new contract tests against identical fixtures;
5. retain `ui batch` as a developer compatibility command until no supported
   system routine depends on it.

Historical repository workflow Markdown remains unchanged. A procedure may instruct a human or
agent to run a named routine, but it is not interpreted by the automation
engine and cannot bypass a failed workflow stop condition.

## 15. Delivery stages

### Stage A — catalog and schemas

- Define action, routine, schedule, plan, execution, and catalog schemas.
- Add `os-cfg`/RPC discovery and migrate a few read-only actions.
- Implement catalog validation and source/doc/test ownership checks.

### Stage B — semantic first-party control

- Add the app registration SDK and controller target/intent protocol.
- Implement planning, fingerprinting, waits, assertions, and execution records.
- Migrate representative Settings, Files, window, and Projects operations.

### Stage C — composition and authoring

- Implement bounded routine composition, cancellation, compensation, and jobs.
- Add scheduler leases/history, recording, draft promotion, testing, and the
  human Automation builder.

### Stage D — coverage and integrations

- Require automation manifests for every first-party app's essential jobs.
- Register built-in Assistant tools and optional MCP tools/resources over the
  same services.
- Research and separately gate AT-SPI control for third-party applications.

## 16. Validation gates

Tests must prove schema/version compatibility, deterministic discovery,
duplicate/cycle rejection, plan invalidation, stale surface refusal, exact
target matching, bounded waits/loops/concurrency, retry idempotency,
cancellation, compensation, permission preservation, redaction, immutable
namespace enforcement, external file reconciliation, and equivalent results
through UI, CLI, Assistant, and MCP adapters.

Schedule coverage additionally proves timezone/DST transitions, clock jumps,
suspend/resume, reboot, duplicate-service prevention, overlap policies,
bounded catch-up, disabled imports, expired validity windows, target drift,
revoked grants, offline/power conditions, and durable run history.

Professional UI automation also requires action-specific postconditions; a
successful click or RPC transport response alone is not success. Semantic
locators should be retryable and resolved at action time rather than stored as
stale element handles, consistent with modern locator-based automation
practice.

### Implemented execution boundary (2026-09-14)

The first action executor is intentionally useful and narrow. A code-owned
registry maps an exact system action/version to one adapter and target; catalog
data is never reflected into arbitrary method invocation. The runner accepts
an already reviewed plan, recomputes its canonical digest, checks the current
runtime UID, deadline, action digest/version, target, capabilities, effects,
permissions and call bound, then allows unpermissioned `read` actions and
exact, surface-bound, semantically verified `local-write` UI actions. Other
writes, communication, privileged effects and permissioned actions remain
unavailable. A read-only plan-policy inspection must reuse these dispatch
checks so the built-in Assistant never trusts a caller-supplied `effects`
field for approval classification. Its generic `actions` tool (reached as
`os automate search|describe|plan|run`) may discover,
plan and run reads without approval; a supported `local-write` run requires
fresh parameter-bound human approval even under auto/wildcard tool approval,
and dispatch revalidates the plan after the pause.
It validates returned data against the declared JSON Schema, applies JSON
Pointer redaction, digests verification evidence, and atomically persists a
bounded record in the user's XDG data context. Cooperative cancellation closes
the pre-dispatch race and timeouts actively abort the registered handler.

The digest rules follow [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html):
recursive property ordering, unchanged array ordering and ECMAScript primitive
serialization. Timeout handling follows the abort semantics documented by
[Node.js](https://nodejs.org/api/globals.html#class-abortcontroller). This
slice does not authorize general service writes, execute routines, activate schedules, or
claim that every declared verification kind exists.

`AutomationActionRegistry` is the registration SDK boundary for first-party
services and, later, semantic component hosts. Registration requires immutable
system namespace, ID, version, adapter, target, capability list, implementation
revision and a callable handler. Duplicate exact identities fail; unregister
closures can remove only the entry they created. A fingerprint over normalized
registration metadata is bound into each plan, so handler revision, target or
capability changes invalidate a previously reviewed plan. `execution-doctor`
cross-checks both directions: orphan handlers and catalog actions lacking an
exact runtime handler are failures.

## 17. Related architecture

- [Agent Creator Experience, Packaging, and Sharing](agent-creator-experience-packaging-and-sharing-architecture.md)
- [File-backed Projects and Agent Knowledge Platform](file-backed-projects-and-agent-knowledge-platform-architecture.md)
- [os-cfg as an AI-agent automation platform](../design/subsystems/web-runtime/os-cfg-agent-automation.md)
- [OS UI Controller](../design/subsystems/web-runtime/os-ui-controller.md)
- Workflow System
- [AI Agent Architecture](ai-agent-architecture.md)
