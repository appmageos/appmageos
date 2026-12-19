---
title: AppMage Experience Runtime — Architecture & Integration Research
description: Repository-grounded trace of Projects/Tasks/Documents, Actions/automation, the built-in AI agent, avatar, OS audio, and the Rust/GTK4/WebKitGTK shell, plus a recommended architecture for an OS-native realtime 3D/2D Experience Runtime built on Babylon.js.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: concept
document_stage: research
---

# AppMage Experience Runtime — Architecture & Integration Research

**Status: research only. Nothing described in this document has been implemented. This is the pre-freeze architecture review requested before any Experience Runtime code is written.**

Every claim in sections 1–5 is grounded in direct inspection of the repository as of commit `fb8b287` (2026-09-14, "feat: bind automation plans to registered handlers"), performed by five parallel research passes plus direct verification of the shell's Cargo/settings and the existing design specs. File:line citations are given throughout; component/file names are exact.

---

## 1. Executive summary

AppMageOS today has three of the four pillars this proposal depends on, each real but immature, plus one pillar that doesn't exist yet:

- **Projects/Tasks/Documents** (`system-ui-server/src/server/projects/`) is a solid, well-guarded, file-per-record Markdown+YAML store with locking, idempotency, and revision-checked optimistic concurrency, already wired end-to-end through one service boundary (`ProjectWorkspaceService`) to RPC, CLI, and the AI agent's tool registry. **It has no UI at all** and **no support for large binary/versioned assets** — attachments cap at 8MB base64-over-RPC, and the per-project `artifacts/` directory has no write API yet. This is the natural home for persistent game projects, but its asset story needs new work before it can hold scenes/models/textures.

- **Actions/automation** (`system-ui-server/src/server/automation/`) is brand new — three commits landed the same day this research began. The schema is thorough (effect classification, capabilities, permissions, verification, retry/timeout, provenance) and the plan→verify→execute flow is cryptographically sound (content-addressed digests, plan staleness detection, handler-fingerprint pinning). But **the execution engine currently refuses to run anything except `effect:"read"` actions with zero permissions** — it's a read-only preview of a much larger intended system. Only one action exists anywhere (`org.appmage.window.list`). Routines (multi-step compositions) and schedules are schema-only, unimplemented. This is unambiguously the right insertion point for Experience operations, but Experience will be the system's first real mutating-action category, and building it out will force the permission-gating work that hasn't been done yet.

- **The built-in AI agent** (`system-ui-server/src/server/ai/`) is mature and well-factored: a real approval-gated tool loop, persistent SQLite thread history with token-budget compaction, a hardware-tier-aware local model orchestrator, and — genuinely useful for this project — **external CLI coding agents (Claude Code, Codex) are already run as managed subprocesses through the identical approval machinery**, proving the "any capable agent, not just the built-in one" requirement is already partially real. The critical gap: **the agent's tool list is a static, hand-maintained array** (`AgentToolRegistry.TOOL_DEFINITIONS`) that has no awareness of the Actions/automation catalog at all. Declaring Experience operations as Actions does not make them visible to the agent — a purpose-built tool (mirroring how `projects_read`/`projects_write` were done) is required.

- **The avatar** (Three.js + `@pixiv/three-vrm`) is a mature, well-isolated subsystem with a genuinely renderer-agnostic control layer (`AgentAvatarController`) sitting on top of a deeply three-vrm-coupled rendering layer (normalized humanoid bones, `expressionManager`, spring-bone physics, MToon materials). The control/state/integration layer — model registry, position/navigation, lifecycle, frame-scheduler tiering, the full audio-RMS-driven lipsync pipeline — ports to a new runtime essentially unchanged. The rendering layer does not; it is a multi-week rewrite against Babylon's lower-level, non-VRM-native primitives, and the bundled VRM assets' MToon materials may not be usable in Babylon without re-export.

- **OS audio** is PipeWire-native with real category volumes, ducking, and a strict mic-focus arbitration model (`AudioFocusService`), but **has zero positional/spatial audio concept** and **no in-WebView path that is visible to the OS ducking/focus system** — a WebView's own `AudioContext`/`<audio>` output is invisible to `AudioEngineService.getStatus()` and immune to `duckMedia`. A 3D Experience wanting OS-integrated sound must route through `AudioEngineRpc`, not raw WebAudio, which is directly at odds with implementing spatial audio (which is naturally a WebAudio/engine-native feature). This tension needs a real architectural decision, not just an adapter.

- **The Rust/GTK4/WebKitGTK shell** shares almost all ordinary application windows — including the avatar overlay — inside **one long-lived Desktop-mode process** with `panic = "abort"` and **no crash-detection or auto-restart logic anywhere in the codebase**. A crash there takes down the whole desktop session. The shell already has a proven, isolated alternative for exactly this situation: `--app-mode` (`supervisor::run_app_window()`), used today for elevated apps and the Installer, giving a dedicated OS process, `NON_UNIQUE` GTK flags (concurrent instances), and existing `--fullscreen` support. This is the clear, low-cost host for the Experience Runtime. No Babylon/WebGPU work exists in the codebase yet; only `set_enable_webgl(true)` is confirmed enabled in `bridge.rs:108`. **Live-verified on a test laptop (§5.4): WebGPU is a compiled-in but currently-disabled experimental feature** in the installed WebKitGTK 2.52.6, toggleable via the standard `WebKitFeature` API — narrower risk than "unproven," but whether toggling it yields a working, performant adapter on real GPU/driver combinations is still unbenchmarked.

**Bottom line for the two acceptance tests**: "show me a solar system" is achievable with moderate new work — a new `experience` Actions namespace + handler service, a dedicated agent tool, and a `--app-mode`-hosted WebView running Babylon.js — none of which requires touching the avatar, and all of which follows patterns the codebase already uses elsewhere (Projects' service-boundary pattern, Automation's plan/verify/execute pattern, the elevated-app-launch pattern). "Create a racing game project" is achievable on top of the same primitives plus the asset-storage gap in Projects being closed first. Neither test requires resolving the avatar-in-Babylon question, the WebGPU-viability question, or the spatial-audio-vs-OS-ducking tension — those are correctly deferred to later phases (see §9).

---

## 2. Projects/Tasks/Documents — as it exists today

Location: `system-ui-server/src/server/projects/` (`ProjectWorkspaceStore.js` 1291 lines, `ProjectSchemas.js` 180 lines, `ProjectMarkdown.js` 67 lines, `SystemProjectDocumentSource.js` 230 lines), fronted by `services/ProjectWorkspaceService.js` and `rpc/ProjectsRpc.js`.

### 2.1 Data model (`ProjectSchemas.js`, all Zod)

- **Project** (`ProjectDescriptorSchema:28-35`): `id`, `title`, `description?`, `created`/`updated`.
- **Workspace registration** (`:37-46`): the thing actually listed/activated — `id`, `title`, `kind: "managed"|"registered"`, `root`, `projectRoot`, `associatedFolders[]` (≤100).
- **AssociatedFolder** (`:19-26`): pointer to an existing external directory — `access: "read-only"|"read-write"` (advisory only, not enforced at read time).
- **Task** (`TaskFrontmatterSchema:54-70`): `id`, `title`, `status` (`backlog|in-progress|done`, enforced at store layer), `type?`, `priority?`, `parent?`, `dependencies[]` (DAG, cycle-checked), `assignees[]`, `milestone?`, `tags[]`, `archived`.
- **Document** (`:72-84`): `id?` (path-like, nested paths allowed via `/`), `title`, `description?`, `guide?`, `type?`, `version?`, `tags[]`, `links[]`.
- **Milestone** (`:86-94`): `id`, `title`, `status` (`planned|active|complete|archived`).
- **Procedure/Workflow** (`:96-108`): `Workflow` is a literal compatibility alias for `Procedure` (legacy naming). **Both are explicitly `execute:false`** — declarative, non-executable Markdown guidance, never code.
- **Task comment** (`:110-116`): append-only, no update method.
- **Attachment metadata** (`:118-128`, `.strict()`): `filename`, `mediaType`, `size`, `digest: "sha256:<hex>"` — content stored separately, digest re-verified on every read.
- **Activity record** (`:130-139`): append-only audit log entry per mutation.
- **Cross-entity reference** (`:14-17`): `project:<id>/<task|document|milestone|procedure|routine|schedule|artifact>/<id>` or `folder:<folderId>/<path>`.
- **Workspace index** (`:48-52`): one global `activeProject` pointer per data root.

Relationships are structural (Task→Task via `dependencies`, Task→Milestone via a plain field) rather than enforced foreign keys — everything ties to a project implicitly via filesystem location.

### 2.2 Storage — file-per-record Markdown+YAML, deliberately not a database

`ProjectWorkspaceService.capabilities()` states this explicitly: `storage: "markdown-yaml"`, `authoritativeDatabase: false`. No SQLite is used anywhere in this subsystem.

```
$XDG_DATA_HOME/appmage/projects/index.yaml          # WorkspaceIndexSchema
$XDG_DATA_HOME/appmage/projects/<projectId>/
  project.yaml  README.md
  tasks/{backlog,in-progress,done}/*.md              # status = directory location
  docs/**/*.md                                        # nested paths allowed
  milestones/*.md  procedures/*.md  workflows/*.md
  automation/manifest.yaml                             # project-namespace Actions catalog
  artifacts/                                            # reserved, READ-ONLY today (see 2.4)
  attachments/<id>/{metadata.yaml, <filename>}          # sha256-verified binary blobs
  comments/<taskId>/<commentId>.md
  activity/<ts>-<uuid>.json                             # append-only audit log
  activity/idempotency/<sha256(key)>.json
```

Every record file is `---\n<YAML frontmatter>\n---\n<Markdown body>` (`ProjectMarkdown.js:58-67`); a **revision** is `sha256` of the whole file, used for optimistic-concurrency `ifMatch` checks (`ProjectWorkspaceStore.js:1078-1082`). Writes use atomic file replacement, wrapped in a directory-advisory-lock (`#withRepositoryLock`, stale-reclaim after 30s) plus an idempotency layer keyed by caller-supplied `idempotencyKey` (`#withIdempotency`). Every path derived from a user-controlled ID passes through symlink-escape and traversal guards. Size limits: `DEFAULT_MAX_FILE_BYTES = 2MB` per record, `DEFAULT_MAX_ATTACHMENT_BYTES = 8MB` per attachment.

`registerWorkspace()` (`:161-193`) lets any existing directory with a `tasks/` subdirectory become a Projects workspace without copying anything — useful for pointing Projects at an existing git repo.

### 2.3 CRUD, RPC, frontend

Representative flow (Task create, `ProjectWorkspaceStore.js:340-379`): schema validate → status-enum check → acquire lock → idempotency wrapper → dependency-DAG cycle check → serialize → size check → atomic write → append activity record. Update (`:411-453`) **physically moves the file between lane directories** when `status` changes — the directory *is* the status. Document/Milestone/Procedure/Workflow share one generic implementation driven by `ENTITY_CONFIG` (`:50-55`).

`ProjectsRpc.js` exposes ~40 paginated methods (opaque cursor, not raw arrays) under a uniform `{schemaVersion, ok, operation, data|error, warnings}` envelope. `os-cfg` CLI calls this directly (`os-cfg.js:2809`).

**No frontend/client UI exists at all.** A repo-wide grep for project-related React/JS UI components under `src/client/` found nothing beyond incidental substring matches. This subsystem today is server-side + agent-facing + CLI-facing only.

### 2.4 Ownership, events, and what's genuinely missing for a game project

- Scope = OS user (one Projects tree per Linux account), single global active-workspace pointer, no multi-user ACL. Files are `0o600`/directories `0o700`. `projects_read` never needs approval; `projects_write` always does (`osCfg` permission category).
- No `AgentEventBus` involvement — Projects has its own filesystem-watcher event channel (`chokidar` → `appServer.io.emit("projects:changed", ...)`), separate from the durable `activity/*.json` audit log.
- **Assets today**: two mechanisms, neither sufficient for a real asset pipeline. (1) Attachments — base64-over-RPC, 8MB default cap, no streaming, whole payload buffered in memory on every read/write. (2) Associated folders — a pointer to an external directory, not copied/versioned/backed-up with the project. (3) The per-project `artifacts/` directory exists on disk for every managed project but **has no create/update/delete API** — it's referenced only via read-resolution (`project:<id>/artifact/<path>`), apparently intended to be populated by something else (automation) that doesn't exist yet.
- **No version history** beyond the current content-hash (used only for concurrency control, not for listing/restoring prior revisions).
- **No semantic/full-text index** — naive in-memory substring search (`capabilities().semanticSearch: false`).

**Automation integration** (see §3.6): Projects supports a `project` namespace for Automation catalogs — a project can host its own `automation/manifest.yaml` of actions/routines/schedules that shadow user/system-level ones of the same id. This is a storage/namespacing relationship only; no automation action currently reads or writes Tasks/Documents.

**Agent integration**: `AgentToolRegistry.js` has two tools, `projects_read` (no-approval) and `projects_write` (approval-gated), both calling `ProjectWorkspaceService` in-process (not via RPC transport) — the same domain boundary as RPC/CLI. `agents.md` tells the model: "Projects is mandatory for durable work."

---

## 3. Actions/automation — as it exists today

Location: `system-ui-server/src/server/automation/` (`AutomationActionRegistry.js` 68 lines, `AutomationCatalogService.js` 407 lines, `AutomationExecutionService.js` 243 lines, `AutomationSchemas.js` 258 lines), fronted by `rpc/AutomationRpc.js` and the `os-cfg automate` CLI group. Genuinely new: commits `9fc9752` → `3cf07df` → `fb8b287`, all on 2026-09-14.

### 3.1 Action schema

`AutomationActionSchema` (`AutomationSchemas.js:29-55`, Zod `.strict()`): `id` (dotted, `^[a-z0-9][a-z0-9._-]*$`), `version`, `owner{app,component,contact?}`, `maturity`, `description`, `inputSchema`/`outputSchema` (raw JSON-Schema, Ajv2020-validated at runtime), `capabilities: string[]`, **`effect`: `read | local-write | external-write | communication | privileged`**, `permissions: string[]`, `idempotency`, `retry{classification,maxAttempts,backoffMs}`, `timeout{defaultMs,maximumMs}`, `preconditions[]`, `verification[]` (`{kind: return-schema|state|ui-state|event|custom-action}`, min 1), `cancellation: unsupported|cooperative|immediate`, `redaction{inputPaths,outputPaths}` (JSON-Pointer), `implementation{adapter: service|semantic-ui|os|accessibility, target}`, `source[]`, `docs[]`, `tests[]` (min 1 each — **the schema forces every action to cite its own doc and test file**).

The only concrete action anywhere in the repo: `org.appmage.window.list` — `effect: read`, `permissions: []`, `implementation: {adapter: service, target: DesktopWindowService.listWindows}`, `verification: [{kind: return-schema}]`. Indexed in a `manifest.yaml` whose `revision` digest is `sha256(canonicalJson(artifacts))`, checked on load (`AutomationCatalogService.js:353-356`).

Three catalog kinds exist as schemas — **action** (implemented, one instance), **routine** (multi-step composition of action/wait/assert/set/emit/call steps — schema-only, `ROUTINE_PLANNING_UNAVAILABLE` thrown for any attempt to plan one), **schedule** (calendar/interval/event triggers — schema-only, zero instances).

### 3.2 Registration/discovery (commit `fb8b287`)

Two concepts, kept in sync by design: a **catalog artifact** (declarative YAML, namespace-scoped `system|user|project`) vs. a **runtime handler** (in-process JS function bound to `implementation.target`, held in `AutomationActionRegistry`). Registry is in-memory, keyed `"{namespace}:{id}@{version}"`, namespace restricted to literally `"system"` at registration time (first-party handlers only, `AutomationActionRegistry.js:19`). Each registered handler gets a content-addressed `fingerprint`. `AutomationExecutionService` currently hardcodes exactly one built-in handler binding in its constructor — there is no dynamic/boot-time auto-registration yet.

Binding is verified twice: at plan time (`planningEnvironment()` bakes the handler `fingerprint` into the plan as `targetFingerprint`) and at run time (`run()` re-resolves and asserts adapter+target match, `PLAN_TARGET_STALE` on mismatch). `doctor()` (`:202-223`, fb8b287's deliverable) audits catalog↔handler consistency both directions (`HANDLER_VERSION_MISMATCH`, `ORPHAN_HANDLER`, `ACTION_HANDLER_MISSING`, etc.).

### 3.3 Validation

Two layers: Zod for structural schemas (artifact/manifest/plan/execution record, all `.strict()`), Ajv 2020-12 for the action's own `inputSchema`/`outputSchema` (compiled+cached lazily, keyed on content digest). A hand-rolled canonical-JSON serializer underlies every content digest in the system (manifest revision, action fingerprint, plan digest, handler-identity digest) — deterministic, rejects unpaired surrogates/non-finite numbers.

### 3.4 Execution model

Strictly synchronous, one action per plan, no orchestration engine: `run(plan)` validates → resolves+checks handler → gates on effect/permissions (§3.5) → awaits `handler.run({appServer, parameters, signal})` directly. Cancellable via per-execution `AbortController`, respecting the action's declared `cancellation` mode. Timeout-bounded (`min(remainingPlanTimeMs, action.timeout.maximumMs)`). Output capped at 1MiB, validated against `outputSchema` — not streaming. **Not composable**: `run()` executes exactly `plan.actions[0]`; multi-action plans are rejected. Every run (success/failure/cancel) persists as a durable `execution.<uuid>` JSON record.

### 3.5 The "plan" concept and the read-only gate (commit `3cf07df`)

A **plan** is a compiled, cryptographically-pinned, single-use intent object with a 5-minute TTL (`DEFAULT_PLAN_TTL_MS`, explicitly commented as "time to cross a CLI/UI approval boundary"). `AutomationCatalogService.plan()` validates parameters against the action's schema, checks required capabilities against the caller's observed live capabilities, computes a `capabilityDigest`/`targetFingerprint`, and freezes everything into a hashed, ID'd object. **Plans are re-verified independently at execution time**, not trusted from creation — digest, uid, deadline, catalog staleness, capability staleness, and handler-fingerprint staleness are all rechecked.

**The hard gate** (`AutomationExecutionService.js:108-113`):
```js
if (subject.artifact.effect !== "read" || subject.artifact.permissions.length > 0) {
  throw AUTHORIZATION_REQUIRED;  // "only unpermissioned read actions"
}
if (subject.artifact.verification.some(v => v.kind !== "return-schema")) {
  throw VERIFICATION_UNSUPPORTED;
}
```
Today, **only `effect:"read"` actions with zero declared permissions and `return-schema`-only verification can actually execute.** `local-write`/`external-write`/`communication`/`privileged` actions can be cataloged and planned but not run by this build. `capabilities().mutatingEffects` self-reports `false`.

### 3.6 Permission/approval integration: none yet

Zero references anywhere in `automation/` to `AgentPermissionService`, `PermissionPolicyStore`, `ThreadPermissionStore`, or `PersistentApprovalStore` — the agent's approval machinery is completely disconnected from Automation. Authorization today is exactly the hard read-only gate above; nothing more granular exists.

### 3.7 Events, errors, os-cfg/OSPortal, Projects relationship

No event bus usage — progress is entirely poll/pull via `history()`/`show(executionId)`. Errors are typed custom-error classes (`AutomationCatalogError`, `AutomationExecutionError`) with `.code`/`.details`, normalized to `{ok:false,error}` at the RPC boundary; failures are persisted as durable execution records, not just thrown. `os-cfg automate ...` (capabilities/schema/list/describe/plan/execution-capabilities/run/cancel/execution/history/search/doctor) is the real, working front door for humans/scripts. No distinct "OSPortal" surface for automation exists. Projects relationship is namespacing-only (§2.4) — `AutomationCatalogService`'s `project` namespace resolves the active Projects workspace's `projectRoot` and reads its `automation/` subtree; nothing executes against Tasks/Documents.

### 3.8 How the agent invokes Actions today: it can't, cleanly

`AgentToolRegistry.js` **never references** `AutomationCatalogService`/`AutomationExecutionService` (repo-wide grep, zero hits). The only path in is the generic `os_cfg_call_rpc` escape hatch, which is (a) not discoverable — `os_cfg_list_rpc_methods`'s hardcoded ~35-service list omits both Automation services — and (b) always requires manual chat approval regardless of the action's own declared effect/permissions. See §4.7 for the full agent-integration picture and the recommended insertion point.

---

## 4. The built-in AI agent — full request→tool→result trace

Location: `system-ui-server/src/server/ai/`.

### 4.1 Request path

Client (`OsAgentApp.js`) → `AiAgentRpc.chat(threadId, message, {backendId, model})` → `AIAgentService.converse()` — resolves backend, builds system prompt, loads SQLite thread history, drives `AgentToolLoop.startTurn()` (or, for a CLI-runtime-backed thread, calls the external adapter's `executeTurn()` directly — §4.6). Progress streams over Socket.IO events (`agent:stream-delta`, `agent:tool-activity`, `agent:turn-outcome`), independent of the original RPC promise, deliberately so a reconnecting/singleton client window survives.

### 4.2 Backend selection, local AI, cloud AI

`AIBackendManager.resolveBackend()` is the single choke point, merging local backends (local-ai-engine + CLI adapters) and cloud accounts (Online Accounts service) into one list. **Fixed mode** pins a thread to its original backend/model permanently; **auto mode** picks the first healthy capable backend. Local inference (`LocalAIProvider` → `LocalAiOrchestrator`) is treated as one provider among equals, not special-cased — it runs models as per-model `systemd-run --user --scope` transient units, memory-ceilinged by a hardware-tier profile.

**`LocalAiHardwareProfiler.js` reads `/run/appmage/platform-capabilities.json` and derives a T0–T4 hardware tier from RAM/GPU, with per-tier resource budgets (cgroup ceiling, context size, GPU layers, idle-unload seconds).** This is the direct, working precedent for the "hardware-tier-driven rendering quality" concept requested for the Experience Runtime — the mechanism exists today for a different resource (LLM inference), and the same profiler/tier data could drive a Babylon quality-profile selector (LOW/BALANCED/HIGH/CINEMATIC) without inventing a new detection layer.

Cloud providers: OpenAI, Anthropic, DeepSeek, Gemini, Deepgram, each a concrete provider class; API keys resolved env-var → Online Account → legacy keyring.

### 4.3 Conversation memory and system prompt

`SqliteThreadStore` keeps a permanent, FTS5-indexed, append-only `messages` table plus a separate compaction-summary pointer that only the agent-context loader applies (never the user-facing history view) — a user can always scroll to message #1 even on a heavily compacted thread. `HistoryCompactor` triggers on real token budget (from the hardware-tier profile), never splits a `tool_calls`/`tool`-result pair, and only ever appends a folded summary (never rewrites the stable prefix — deliberate prompt-cache stability).

System prompt (`_buildSystemPrompt()`) is built in a **fixed section order** for provider KV-cache reuse: persona → user identity → **`agents.md` bootstrap** (the literal "immutable documentation" injection point — `~/agents.md`/`/etc/skel/agents.md`, a routing table pointing the model at `os-cfg` subcommands for docs/projects/automate/ui discovery, rather than baking those contracts into the prompt) → avatar-control rules → voice/call-intent notes. No RAG/vector retrieval exists anywhere in the codebase; text search reuses the SQLite FTS5 index.

### 4.4 Tool discovery and the tool-call loop

**`AgentToolRegistry.TOOL_DEFINITIONS` is a static, hand-maintained array of 14 tools** — no dynamic enumeration from any registry, catalog, or service directory. `AgentToolLoop` is a clean approval-gated state machine: one tool call per loop iteration (deliberate, keeps the one-pending-approval-at-a-time invariant simple), hard safety-pattern exclusions checked first (never surfaced for approval — outright refused), then a layered approval check (persistent saved rules → tool-level always-approved floor → per-category policy store, system-default then per-thread override). An approval-needing call pauses the loop entirely and returns to the client for a human decision; `resumeApproval()` re-enters with the tool result appended. Voice-mode calls needing approval are auto-refused (no mid-call UI).

### 4.5 Permission/approval architecture

Three-layer, real, and load-bearing: `PermissionCategories` (7 categories: shell, fileWrite, fileDelete, osCfg, avatarControl, phoneCall, triggers — all default to `"approval"` except avatarControl), `PermissionPolicyStore` (system default), `ThreadPermissionStore` (per-user per-thread override), `PersistentApprovalStore` (saved wildcard "always allow" rules). `AgentPermissionService` is the newer centralized evaluator — the same one used by external CLI adapters (§4.6), proving this is a genuinely reusable, adapter-agnostic authorization layer, not agent-specific plumbing.

### 4.6 External agents: already a real, parallel path

`runtimes/CliRuntimeManager.js` + `BaseCliAdapter.js` + `ClaudeCodeAdapter.js` (`CodexCliAdapter.js` structurally parallel, not read in full) run **external CLI coding agents as managed subprocesses**, registered into `AIBackendManager` as ordinary backends (`id: cli:<providerId>:<accountId>`). Each spawn gets an isolated environment (stripped inherited API-key env vars, isolated per-account `HOME`/`XDG_*` profile dir), and — critically — **every tool-use event the external CLI agent emits is routed through the identical `AgentPermissionService.evaluatePermissionRequest()`/approval machinery as the built-in loop**, with the human decision written back to the subprocess over its own stdin protocol. `AIAgentService.converse()` detects a CLI-runtime-backed thread and calls the adapter's `executeTurn()` directly, bypassing `AgentToolLoop` but not bypassing approval.

There is **no separate external-facing "agents call into AppMageOS" API** — only (a) the built-in tool loop, and (b) AppMageOS-spawned/mediated CLI agents. The `os-cfg` design docs explicitly flag "an agent talking to the local session transport directly" and "OSPortal cloud agents controlling fleets remotely" as future, not-yet-built contexts.

### 4.7 Where the Experience Runtime plugs in — and the concrete gap

**Declaring Experience operations as Actions does not automatically make them visible to the agent.** Confirmed by direct grep: `AgentToolRegistry.js` never imports or references `AutomationCatalogService`/`AutomationExecutionService`. The only routes in today are the two generic, non-purpose-built escape hatches (`run_shell_command` → `os-cfg automate ...`, or `os_cfg_call_rpc` → direct service call, the latter not even discoverable through the tool's own listing method). Both exist and would technically work once Experience actions are registered, but neither gives the model structured, self-describing tool schemas, per-operation approval categorization, or discoverability without already knowing exact method names.

**The correct precedent to follow is exactly how Projects was integrated**: a purpose-built tool pair (`projects_read`/`projects_write`) added to `AgentToolRegistry.TOOL_DEFINITIONS`, each with its own permission-category mapping and dispatch table, wrapping the underlying service directly (in-process, not via RPC transport). An Experience Runtime needs the equivalent — e.g. `experience_read`/`experience_write` (or more granular tools) added the same way, calling into `AutomationRpc`'s `plan`/`run` (or the future Experience service directly) rather than depending on the model discovering the automation catalog through `os_cfg_call_rpc`.

---

## 5. Avatar, audio, and Shell — integration surfaces relevant to this work

### 5.1 Avatar (Three.js + `@pixiv/three-vrm 3.5.3`)

Full trace lives in the research appendix; summary here. The avatar is architected in two cleanly separated layers today:

- **Control/state/integration layer** — `AgentAvatarController` (the sole semantic API the agent and Settings talk to; never touches THREE/VRM objects directly, by explicit design), `AvatarModelRegistry`, `AvatarPositionController`, `AvatarRoutineController`/navigation, the frame-scheduler tiering *concept* (5 tiers, `HIDDEN`/`DORMANT` = zero rAF calls at all, cascading 3s/10s/30s auto-freeze timers — this is the resolved fix behind the "auto-freeze regression" memory entry), and the entire audio-RMS-driven lipsync pipeline (native PipeWire capture/playback RMS → socket event → client volume handler → lipsync amplitude). **This layer is genuinely renderer-agnostic already and ports to a new runtime as "just an entity" with minimal change.**
- **Rendering/animation layer** — VRM loading (`GLTFLoader`+`VRMLoaderPlugin`), the entire ~40-animation procedural library (all driven by three-vrm's *normalized humanoid bone space*, `humanoid.getNormalizedBoneNode()`), spring-bone physics (baked into three-vrm's `vrm.update()`, no separable call site), the expression/morph system (`vrm.expressionManager`, a three-vrm abstraction with no Babylon equivalent), and the theme/material system (which writes **MToon-specific shader uniform names** directly — the bundled AppMage VRM models use VRM's MToon toon shader, which Babylon has no built-in support for). **This layer requires a genuine multi-week rewrite, not an adapter**, and the bundled model assets may need re-export before they're usable in Babylon at all.

Lip sync itself is worth flagging precisely: it is **amplitude-only** (RMS-gated synthetic phoneme-cycle math), not real viseme/formant analysis — this is a pre-existing limitation, not something Babylon migration changes either way.

Movement/dragging is fully implemented today (a prior memory note calling this "deferred" is stale) via a native `inputRegion`/`inputRegions` `configure_window` extension in `desktop.rs:814-862` that lets JS declare exactly which sub-rectangle of the always-mapped overlay surface is interactive — the same mechanism an Experience surface would likely need for click-through vs. interactive regions if hosted as an overlay rather than a window.

### 5.2 OS audio

`AudioEngineService`/`AudioEngineRpc` provide real OS-level primitives — one-shot effects, TTS/narration playback, raw PCM streaming, a background-media daemon, Android-style category volumes, and a `duckMedia`/`unduckMedia` ducking system keyed by named reasons — all implemented as PipeWire child-process spawns (`pw-play`/`gst-play-1.0`/`pw-cat`), tagged with `media.role`. `AudioFocusService` is a separate, stricter, priority-ordered arbiter specifically for **microphone/communication** activity (phone call > assistant/avatar voice > external capture > wake word).

Two gaps matter directly for the Experience Runtime:
1. **No positional/spatial audio concept anywhere in the OS audio stack.** PipeWire roles are category/priority, not spatial placement.
2. **A WebView's own in-browser `AudioContext`/`<audio>` output is invisible to the entire OS audio model** — not counted in `getStatus()`, not subject to ducking, not role-tagged. Only calls routed through `AudioEngineRpc` get OS-level behavior.

This creates a real tension the report flags rather than resolves: spatial audio is naturally implemented as an engine-native WebAudio feature (Babylon's own audio engine, built on WebAudio), but the user's stated requirement is that "a 3D scene should be able to emit semantic sound operations... integrat[ing] with [the] existing system." The two are not automatically compatible — an Experience Runtime that wants both positional audio *and* OS-level ducking/focus cooperation needs either (a) a new OS-level spatial-audio primitive (significant new work, likely PipeWire-graph-based per-source panning, unproven), or (b) accepting that Babylon's WebAudio output stays outside OS ducking/focus (simplest, but breaks the "integrate, don't fork" requirement for anything positional), or (c) a hybrid: semantic non-positional cues (narration, music, UI stingers) go through `AudioEngineRpc` as today, while positional/in-scene SFX stay in Babylon's own WebAudio graph, explicitly scoped as a known limitation. Recommend (c) for the first prototype, with (a) as an explicit later-phase research item — see §9.

There is also no `GAME`/`EXPERIENCE` `FocusType` in `AudioFocusService` today; one would need to be added if the Experience Runtime ever wants microphone input (voice commands directed at a running experience).

### 5.3 Shell hosting model

Confirmed from `Cargo.toml` (`gtk4 0.8`, `webkit6 0.3` feature `v2_42`, `gtk4-layer-shell 0.3`) and direct read of `main.rs`, `desktop.rs`, `overlay.rs`, `supervisor.rs`, `toplevel.rs`, `bridge.rs`:

- **In ordinary operation, essentially every app window — including the avatar overlay — lives inside one long-lived Desktop-mode GTK process**, driven by JS `create_window`/`configure_window` postMessage calls into a shared `window_map`. `panic = "abort"` in the release profile means any panic anywhere in that process takes down every open window simultaneously.
- **No crash-detection or auto-restart logic exists anywhere in `supervisor.rs`/`desktop.rs`/`toplevel.rs`.** `supervisor.rs` (despite the name) only does graceful close-teardown, the native window-control bridge, geometry sync, and the elevated-app launch entrypoint — not supervision in the sense of watching for and recovering from crashes.
- **`--app-mode` (`supervisor::run_app_window()`) already gives a dedicated OS process** for a single `ApplicationWindow`+`WebView` pair, `NON_UNIQUE` GTK flags (concurrent instances supported), and already-wired `--fullscreen` support. It's proven in production today for elevated apps and the Installer, specifically to isolate short-lived auth tokens from the shared desktop process — a reusable, low-cost launch pattern (`DesktopAppRegistryService.js:784` already knows how to spawn it).
- WebKitGTK's own per-`WebView` WebProcess sandboxing (`terminate_web_process()`) applies regardless of hosting mode — `--app-mode`'s value is isolating the **native host process** (GTK/Rust bridge code), not the renderer, which is already isolated either way.
- The shell is a Wayland **client** of Wayfire (`subsystems/wayfire-remote`), not the compositor itself; layer-shell surfaces (used for the avatar/menu overlay) are requests to whatever compositor is running.
- **No Babylon/WebGPU integration exists in the codebase.** Only `settings.set_enable_webgl(true)` is confirmed (`bridge.rs:108`); no `enable-webgpu`-equivalent call was found in source. **Live-verified on a test laptop (§5.4): WebGPU is not a missing/unproven capability, it's a compiled-in, currently-disabled experimental feature**, reachable through WebKitGTK's standard feature-toggle API — narrowing, not eliminating, the remaining risk.

**Direct implication for hosting**: the Experience Runtime should be a `--app-mode`-launched, per-experience-session dedicated process (see §6.3) — not a window inside the shared Desktop process (no crash isolation there), and not a persistent always-on singleton process (nothing in the codebase requires that; `NON_UNIQUE` + the existing graceful-close teardown already support per-launch spin-up/teardown cleanly). Automatic crash *recovery* (relaunch-on-death) does not exist anywhere in this codebase today and would be new work regardless of which hosting choice is made.

### 5.4 Live verification on real hardware (a test laptop)

The source-inspection claim above — "WebGPU viability is unverified" — was checked live against the actual running AppMageOS install on a test laptop, via `just run --instance <name> -- ...` and `os-cfg ui eval` against the live `desktop` surface. Two things were confirmed, changing the risk picture:

1. **`navigator.gpu` is `false` in the live shell desktop WebView today** (`os-cfg ui eval 'return {hasGpu: !!navigator.gpu}' --surface desktop`) — confirms the report's runtime claim: WebGPU is not currently exposed to any WebView content on this hardware.
2. **But it is not a build/driver limitation.** The installed library is `libwebkitgtk-6.0.so.4.16.10`, corresponding to **WebKitGTK 2.52.6** (newer than the `2.42` feature baseline `Cargo.toml` pins), with the full WebGPU module compiled in (`GPUAdapter`, `GPUDevice`, `GPUBuffer`, etc. present in the binary's debug-info strings). The binary also exposes a generic **`WebKitFeature`/`webkit_settings_set_feature_enabled()`** API (confirmed in `/usr/share/gir-1.0/WebKit-6.0.gir` — `get_experimental_features`/`get_development_features`/`set_feature_enabled`/`get_feature_enabled`), and the literal feature id string `"WebGPU"` is present in the binary (`WebGPUEnabled` also present as a related internal flag). This is WebKitGTK's standard mechanism for gating features that are implemented but off-by-default.

**Follow-up: the flag was actually flipped and tested live, not just confirmed toggleable.** `configure_app_webview()` in `bridge.rs` was patched to query `Settings::all_features()` (the `"WebGPU"` feature is filed under `development_features()`, not `experimental_features()` — the first attempt against the experimental list silently found nothing, confirmed via a live `python3`+`gi` probe against the running `WebKit-6.0` typelib on the test laptop) and call `set_feature_enabled(&feature, true)`, built via the `appmage-shell-builder` container, deployed to `/usr/bin/shell` on the test laptop, and `appmage-desktop-shell.service` restarted. A debug log line confirmed `is_feature_enabled()` reports `true` on the live `Settings` object for all three configured WebViews (desktop, panel, system_overlay) after the toggle.

**`navigator.gpu` is still `undefined` in the live desktop WebView even with the feature confirmed enabled at the Settings API level.** The likely reason, from further live inspection: WebGPU in this WebKit build is implemented via a dedicated **`WebKitGPUProcess`** (binary present on disk at `/usr/lib/webkitgtk-6.0/WebKitGPUProcess`), distinct from the ordinary `WebKitWebProcess`/`WebKitNetworkProcess` pair already running — and no `WebKitGPUProcess` was observed running after the toggle, in the process list. The machine does have a real Vulkan instance (`vulkaninfo` reports Vulkan 1.4.357) and Mesa EGL/GLESv2 present, so the underlying GPU stack isn't obviously absent — the gap looks like it's in whether/how this build's process model decides to spawn `WebKitGPUProcess` for a WebGPU-only workload (the related `UseGPUProcessForWebGL`/`UseGPUProcessForDOMRendering`/etc. features are separate, still-off toggles that route *other* work to that process; WebGPU may need one of those as a prerequisite, may need the GPU process launch investigated directly, or may be blocked by the same bubblewrap sandboxing this shell already special-cases for camera access — `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` in the unit file only covers the WebProcess sandbox exemption, not necessarily the GPU process's).

**Revised conclusion**: WebGPU is not a missing/unproven capability at the "does the code exist" level — the JS-facing feature flag is real, toggleable, and was confirmed enabled live. But it is **not yet functional on this exact hardware/build/sandbox combination**, and the remaining blocker is one level deeper than a settings flag: getting `WebKitGPUProcess` to actually launch and negotiate a working adapter. That's genuine process-model/sandbox/driver debugging, not a quick spike — Stage 0 (§9) should scope it as such rather than assuming "flip the flag" is sufficient. The code change (`bridge.rs`, enabling the `WebGPU` feature for all app-chrome WebViews) is harmless to leave in place — it had no observed effect beyond the confirmed-but-inert Settings toggle — but is uncommitted, and should be reviewed/reverted or carried forward deliberately, not left as an untracked side effect of this spike.

---

## 6. Recommended Experience Runtime architecture

This section is the proposal. Everything above is fact; from here on is recommendation, clearly marked as such, for review before freeze.

### 6.1 Layered contract (the "no Babylon coupling in Actions" requirement)

```
AI agent / human
   │  (structured intent)
   ▼
AppMage Experience Action  (system-ui-server/src/server/automation, new "experience" namespace)
   │  (validated JSON parameters, plan → verify → execute, per §3)
   ▼
Experience Runtime Service  (new: ExperienceSceneService, single-responsibility, in system-ui-server/src/server/services/)
   │  (in-process call, mirrors ProjectWorkspaceService/AutomationExecutionService pattern)
   ▼
AppMage Scene/Experience Contract  (new: a declarative JSON scene-graph + operation vocabulary —
   │   experience.create, scene.addModel, entity.animate, camera.focus, etc. — engine-agnostic)
   ▼
Engine Adapter  (new: thin translation layer, one implementation per backend)
   ▼
Babylon.js (initial)  ──future──▶  Babylon Lite (optional, WebGPU-exclusive, once benchmarked viable)
   ▼
WebView (WebGL today; WebGPU only after benchmarking) inside a dedicated --app-mode process
   ▼
GPU / Shell (Wayland/Wayfire)
```

The critical design discipline this enforces: **the AI agent, the Actions catalog, and the Projects/Tasks/Documents subsystem never see Babylon API surface.** They see the AppMage Scene/Experience Contract only — a set of JSON-serializable operations (`scene.create`, `entity.animate`, `camera.focus`, etc., exactly per the user's illustrative list) plus a declarative scene-graph representation for persistence. The Engine Adapter is the only component that imports Babylon. This is what makes a future Babylon Lite swap (or, if benchmarking rules it out, staying on plain Babylon.js indefinitely) an internal change with zero blast radius on the agent/Actions/Projects layers — directly satisfying the "must not assume Three.js remains final" and "must not permanently couple to Babylon" requirements simultaneously, by construction.

### 6.2 Actions insertion point (concrete, per §3.8's assessment)

1. Add a new `implementation.adapter` value (e.g. `"experience"`) alongside the existing `service|semantic-ui|os|accessibility` enum in `AutomationSchemas.js` and `AutomationActionRegistry.js` — the existing adapters don't fit a scene/render domain.
2. Define the initial action set as YAML artifacts under a new namespace root, each mirroring `org.appmage.window.list.yaml`'s shape exactly (id, effect, capabilities, verification, docs/tests provenance). Most Experience operations are `effect: "local-write"` (they mutate a running scene, not shared/external state) — **this is the system's first real test of the mutating-action path**, and per §3.5, mutating actions cannot execute today until the permission gate is replaced.
3. **Before Experience actions can run** (not just be planned), the hard `effect !== "read"` refusal in `AutomationExecutionService.run()` needs to become a real per-effect authorization decision wired to `AgentPermissionService`/`ThreadPermissionStore`/`PersistentApprovalStore` — the same approval stack the agent's tool loop and external CLI adapters already share (§4.5, §4.6). This is flagged by the automation-subsystem research as "the single most consequential integration point for any mutating action category" — Experience is simply the category that will force it to get built.
4. Implement `ExperienceSceneService` as its own class (single-responsibility classes), register its handlers via `AutomationExecutionService.registerAction()` — but promote the current hardcoded-constructor registration pattern to real boot-time auto-registration (iterate the system catalog, bind handlers), since the current one-handler-hardcoded-in-the-constructor approach is a placeholder that won't scale past one action.
5. `verification.kind: "state"` needs a real implementation before Experience actions can be more than dry-run/planned — mutating a live scene needs post-condition verification beyond "did the function return the right shape" (`return-schema` is the only kind implemented today).

### 6.3 Shell hosting: dedicated `--app-mode` process per experience session

Per §5.3's isolation findings: launch each active experience as its own `/usr/bin/shell --app-mode --app-id experience-<sessionId> --app-url <url>` process, the same mechanism already used for elevated apps, with `--fullscreen` available for the "fullscreen game mode" requirement out of the box. This is not a persistent singleton — it launches on `experience.create`/`experience.present` and tears down on `experience.close`, via the existing graceful `install_webview_close_teardown` path (mute → revoke device access → bounded JS teardown hook → `terminate_web_process()` → destroy).

**Two explicit new pieces of work this requires that don't exist today**:
- A way for the Rust shell to host the surface as **embedded region / floating overlay / presentation surface**, not just a normal window — `desktop.rs`'s `inputRegion`/`inputRegions` extension (already used by the avatar overlay) is the closest existing primitive for a click-through-aware overlay-hosted experience; a movable/resizable "experience surface" distinct from both a full app window and the avatar's full-screen-anchored overlay is new shell work.
- **Crash detection and automatic recovery** — nothing in `supervisor.rs` watches for or restarts a dead `--app-mode` process. Given the explicit design goal that "a crash or runaway generated experience must not take down the desktop shell," process isolation alone satisfies the *containment* half of that requirement (a crashed experience process cannot touch the shared desktop process) but not the *availability* half (the experience itself just dies) — acceptable for a first prototype, but should be tracked as an explicit follow-up rather than silently assumed solved by isolation.

### 6.4 Audio: hybrid model (per §5.2's tension)

Recommend, for the first implementation: semantic non-positional operations (`sound.play` for narration/music/UI stingers) route through `AudioEngineRpc` exactly as any other OS app would — real ducking, real category volume, real focus cooperation, zero new OS infrastructure. Positional/spatial audio, if and when it's implemented, stays inside Babylon's own WebAudio graph, explicitly documented as outside the OS ducking/focus model until/unless a spatial-audio-aware OS primitive is designed (flagged as a later-phase research item, not solved here). This keeps the first prototype's audio path trivial (reuse `AudioEngineRpc.playSound`/`playVoice` unchanged) while being honest that "true" spatial audio for a racing game's engine SFX is deferred.

### 6.5 Assets: where `AssetResolver`/`AssetManager` belongs

Given Projects' current gaps (§2.4 — 8MB attachment cap, no write API for `artifacts/`, no versioning), an `AssetResolver`/`AssetManager` service belongs as a **new peer service** to `ProjectWorkspaceService` and `ExperienceSceneService` — not inside either. It should resolve, in the priority order the user specified (cached/local → AppMage/OSPortal catalog → approved free sources → AI-generated → user-provided), and its output (resolved GLB/texture bytes + provenance/license metadata) should be what gets written into a project's asset storage. This report explicitly does **not** design that resolver's external-source integration (per the "do not implement external asset acquisition yet" instruction) but flags the concrete blocking prerequisite: **Projects needs a real project-owned, streamable, versioned asset-write path before persistent game projects can store their own models/textures.** The 8MB base64-over-RPC attachment mechanism is unsuitable for this at real-world scale; either `artifacts/` gets a proper create/update/delete API with direct (non-base64) byte transfer, or a separate asset-store subsystem is needed alongside Projects.

### 6.6 Data/control flow — "show me an interactive solar system"

1. User message reaches `AIAgentService.converse()` → `AgentToolLoop` (§4.1–4.4), tools include a new `experience_write` (or similarly named) tool per §4.7's recommendation.
2. Model calls `experience_write({op: "create", ...})` → tool implementation calls `AutomationRpc.plan("experience.scene.create", {...})` then, after any required approval, `AutomationRpc.run(plan)` (§3.5) → `ExperienceSceneService.createScene()`.
3. `ExperienceSceneService` has no active session yet → requests the shell spawn a `--app-mode --fullscreen` (or windowed, per context) process hosting the Experience Runtime WebView (§6.3), passing an initial declarative scene descriptor (a handful of primitive spheres + orbit paths — no GLB fetch required for first paint, satisfying the "no compile/package/install cycle, present something useful immediately" requirement).
4. The Engine Adapter inside that WebView translates the declarative scene into Babylon calls, renders immediately.
5. Follow-up agent calls (`scene.addModel` for a textured Saturn, `entity.animate` for orbital motion, `camera.focus`) go through the same Action → Service → Contract → Adapter path, applied to the *already-running* scene — live mutation, no reload, no new process.
6. `sound.play` for narration routes through `AudioEngineRpc.playVoice` unchanged (§6.4).
7. `experience.close` tears the process down via the existing graceful-close path (§5.3/§6.3).

### 6.7 Data/control flow — "create a 3D racing-game project"

1. Agent creates a Project via the existing `projects_write` tool (§2.3) — no new capability needed here, this already works today.
2. Agent decomposes work into Tasks (existing `projects_write`), creates Documents for design notes (existing).
3. Agent needs to store scene/model/script assets in the project — **blocked today** per §6.5 until Projects gets a real asset-write path; this is the concrete first piece of new Projects work this use case requires, ahead of anything Experience-Runtime-specific.
4. Agent constructs scenes/mechanics via the same `experience_write`/Actions path as §6.6, but targeting persistent scene documents stored in the project's asset tree rather than an ephemeral in-memory scene.
5. Agent launches the game via `experience.present` (fullscreen, `--app-mode`) to test it, observes failures via the verification/`state` mechanism (§6.2 point 5 — needs building), iterates.
6. Reusable game systems (character controller, vehicle physics, HUD, etc.) are explicitly **out of scope for the first prototype** — they'd be built as library code inside the Engine Adapter / Experience Runtime layer over time, informed by real usage, not speculatively designed here.

### 6.8 Engine/backend strategy recommendation

- **Start with Babylon.js only.** It already supports both WebGL (confirmed available today, `bridge.rs:108`) and WebGPU (unconfirmed on this exact WebKitGTK build), has the mature feature set the racing-game/RPG use case needs, and — critically — nothing in this codebase currently proves WebGPU works reliably in this exact WebKitGTK 6.0/2.42 environment. Building on Babylon Lite first would bet the whole prototype on an unverified GPU API path.
- **Benchmark before deciding on Babylon Lite at all.** Whether two Babylon backends are needed at all, or full Babylon.js, correctly configured and kept dormant/event-driven, is lean enough, must be measured rather than assumed, and this report has no data to answer it — nothing benchmarking Babylon's idle/startup footprint exists in this codebase yet. Recommend making "measure Babylon.js idle CPU/RAM/GPU cost when dormant, and cold-start-to-first-frame latency, on real target hardware" an explicit, early prototype-phase task (§9), before committing engineering time to a second backend.
- **The `AppMage Scene/Experience Contract` (§6.1) is what makes this decision reversible.** Because Actions/agent/Projects only ever see the contract, not Babylon, "start with Babylon.js, add Babylon Lite later if benchmarks justify it" carries no architectural risk — it's purely an Engine Adapter implementation swap.

### 6.9 Safety model

Per §3.5/§4.5/§4.6, AppMageOS already has a real, shared, adapter-agnostic permission/approval stack (`AgentPermissionService` + the four permission stores) used identically by the built-in tool loop and external CLI agents. The correct design is **not** a new safety model for Experience — it's routing Experience mutating-actions through this existing stack once the Automation subsystem's hard read-only gate is replaced with real per-effect authorization (§6.2 point 3). For instant experiences, the declarative-scene-plus-structured-Actions model (§6.1) is itself the safety boundary — there is no arbitrary-JS execution surface exposed to the agent in the first prototype at all, since scene mutation happens entirely through typed Action parameters, not injected code. For larger game projects wanting real script/behavior code, that's explicitly deferred (§6.7 point 6) and should get its own sandbox design (informed by whatever container/capability boundary the platform's broader RBAC work lands on) rather than being speculatively designed now.

Regarding **Babylon Flow Graph / glTF `KHR_interactivity`**: worth genuine evaluation once the prototype exists, as a way to keep "fastest safe path is data, not code" true even for richer per-entity behaviors (e.g. "this planet rotates and this button pulses" as a declarative graph rather than a JS callback) — flagged as a §9 follow-up, not designed here since it depends on hands-on Babylon experience this research pass didn't include.

---

## 7. Reuse / adapt / build-new / do-not-build

**Reuse unchanged:**
- `ProjectWorkspaceService`/`ProjectsRpc` for game-project persistence (Tasks/Documents/Milestones) — already solid.
- `AgentPermissionService` + the four permission stores — already adapter-agnostic, proven with external CLI agents.
- `AutomationCatalogService`/`AutomationExecutionService`'s plan→verify→execute machinery, digest/fingerprint pinning, `doctor()` consistency auditing — the pattern is sound, just needs new artifacts and the permission gate opened up.
- `AudioEngineRpc` for all semantic (non-positional) sound.
- `--app-mode`/`supervisor::run_app_window()` shell launch mechanism, including its existing `--fullscreen` support and graceful-close teardown.
- The avatar's control/state/integration layer, if/when the avatar is ever migrated into the runtime (not required for either acceptance test).
- `LocalAiHardwareProfiler`'s tier-detection pattern as the model for a rendering-quality-tier selector.

**Adapt (needs an adapter/wrapper, not a rewrite):**
- Nothing directly maps here yet for Experience specifically — the Engine Adapter (§6.1) is new code by definition, but it adapts *to* Babylon, not *from* an existing AppMageOS component.
- The avatar's rendering layer, *if* ported later — genuinely an adapter-shaped problem (three-vrm normalized-bone/expression concepts → Babylon equivalents), just a large one (§5.1).

**Build new:**
- `implementation.adapter: "experience"` in Automation schemas; the initial Experience Actions artifact set.
- Per-effect authorization wiring in `AutomationExecutionService.run()` (replacing the hard read-only gate).
- `ExperienceSceneService` (or equivalent, single-responsibility) and its Automation handler registration.
- A dedicated `experience_*` agent tool in `AgentToolRegistry.TOOL_DEFINITIONS`.
- The AppMage Scene/Experience Contract itself (declarative scene-graph JSON shape + operation vocabulary).
- The Babylon.js Engine Adapter.
- Shell support for an "experience surface" hosting mode distinct from both a normal app window and the avatar's full-screen overlay (embedded/floating/presentation variants).
- Crash detection/auto-restart for `--app-mode` processes (currently absent for *any* app, not Experience-specific, but Experience is the first use case that needs it stated as a requirement).
- A project-owned, non-base64, versioned asset-write path in Projects (or a peer asset-store service) — blocking prerequisite for the racing-game acceptance test, not the solar-system one.
- `AssetResolver`/`AssetManager` (architecture only, per instructions — no external-source implementation yet).
- `verification.kind: "state"` implementation in Automation (needed before Experience mutations can be verified, not just planned).
- A `GAME`/`EXPERIENCE` `FocusType` in `AudioFocusService`, only if/when microphone input to a running experience is needed.

**Explicitly do not build (per the requested scope and this research's findings):**
- A second, WebGPU-exclusive (Babylon Lite) backend, before benchmarking proves plain Babylon.js's dormant/idle cost is actually a problem.
- Any positional/spatial OS-audio primitive, before the hybrid model (§6.4) is shown insufficient in practice.
- External asset-source acquisition (OSPortal catalog integration, free-asset-source fetching, AI-asset-generation pipelines) — architecture placeholder only.
- A new avatar renderer port — not required for either acceptance test; defer until an actual product reason exists to unify avatar and Experience rendering.
- A general-purpose arbitrary-script sandbox for larger game projects — defer until the platform's broader RBAC/container story is further along.

---

## 8. Acceptance-test readiness summary

| Requirement for "show me a solar system" | Status |
|---|---|
| Structured Action for scene creation | Needs new Actions namespace + permission-gate fix (§6.2) |
| Agent can discover/call it | Needs dedicated tool, not automatic from Actions alone (§4.7) |
| Immediate presentation, no compile step | Achievable — declarative scene JSON + Babylon.js in a pre-warmed WebView |
| Progressive enhancement (primitives → GLB → richer) | Achievable, contract-native (§6.1) if scene contract supports incremental `scene.addModel` calls |
| Shell displays it, isolated from desktop crash risk | `--app-mode` gives this today (§6.3), crash *recovery* not solved |
| Live mutation via follow-up agent requests | Achievable via same Action → Service → Contract path (§6.6 step 5) |
| Sound/narration via existing OS audio | Achievable unchanged via `AudioEngineRpc` (§6.4) |

| Requirement for "create a racing-game project" | Status |
|---|---|
| Persistent Project + Tasks + Documents | Works today unchanged (§2) |
| Project-owned scene/asset storage | **Blocked** — Projects has no write path for real asset trees today (§2.4, §6.5) |
| Scene construction, mechanics, iteration | Same Actions path as solar-system test, once built |
| Test/run/inspect-failures loop | Needs `verification.kind:"state"` implementation (§6.2 point 5) |
| Reusable game systems (character controller, etc.) | Explicitly out of scope for first prototype (§6.7) |

---

## 9. Staged implementation plan

This is a plan, not a schedule — each stage should produce something demonstrable before the next begins, and each is scoped to avoid speculative work the earlier sections flagged as premature.

**Stage 0 — Benchmarking spike (no product code).** Measure Babylon.js idle CPU/RAM/GPU cost (dormant, event-driven, per the stated requirement) and cold-start-to-first-frame latency inside an actual `--app-mode` WebKitGTK WebView on real target hardware, across at least the low end of the existing hardware-tier spectrum (`LocalAiHardwareProfiler`'s T0/T1). Separately, resolve the `WebKitGPUProcess` launch gap found live on the test laptop (§5.4): the `"WebGPU"` `WebKitFeature` toggle alone is confirmed enabled but insufficient — `navigator.gpu` stays undefined because no `WebKitGPUProcess` was observed spawning. This needs real process-model/sandbox investigation (why doesn't the GPU process launch; does it need a companion `UseGPUProcessFor*` feature; does the shell's existing `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` need to cover it too), not just a settings flip, before WebGPU can be benchmarked at all. This directly answers §6.8's open question and should gate whether Babylon Lite is ever pursued.

**Stage 1 — Minimal Actions + Contract + Adapter, no agent integration yet.** Add the `experience` adapter type, one hand-written `scene.create`/`entity.animate`/`camera.focus` action set, `ExperienceSceneService`, the read-only-gate fix scoped narrowly to these specific actions (not a general rewrite yet), the Scene/Experience Contract's initial JSON shape, and a Babylon Engine Adapter that can render a hardcoded solar system from a static contract payload inside a manually-launched `--app-mode` process. Success criterion: `os-cfg automate run` against a hand-built plan produces a rendered, animated scene.

**Stage 2 — Agent integration.** Add the dedicated `experience_write`/`experience_read` tool pair to `AgentToolRegistry`, wired through `AutomationRpc.plan`/`run`, with its own permission category. Success criterion: the first acceptance test passes end-to-end — "show me an interactive solar system" via the built-in agent, live follow-up mutation, narration through `AudioEngineRpc`.

**Stage 3 — Shell hosting polish.** Build the "experience surface" hosting variants beyond a plain fullscreen `--app-mode` window (embedded region, floating/movable overlay), and decide/build a minimal crash-detection-and-relaunch mechanism for `--app-mode` processes generally (benefits every future use of that hosting mode, not just Experience).

**Stage 4 — Projects asset-storage work.** Design and build the project-owned, non-base64, versioned asset-write path (or peer asset-store service) identified in §6.5/§2.4 as the concrete blocker for persistent game projects. This is Projects-subsystem work, largely independent of the Experience Runtime itself.

**Stage 5 — Racing-game acceptance test.** With Stage 4 done, exercise the full Project → Tasks → Documents → persistent scenes → Actions → Experience Runtime loop for "create a small 3D racing game project," including the `verification.kind:"state"` implementation needed to let the agent detect and iterate on real failures rather than only planned/dry-run actions.

**Explicitly deferred beyond this plan** (per §7's "do not build yet" list, tracked as later research items, not stage work): Babylon Lite backend (pending Stage 0 data), spatial/positional OS audio, external asset-source acquisition, avatar-to-Experience-Runtime migration, general script sandboxing for larger projects, Babylon Flow Graph / `KHR_interactivity` evaluation for declarative per-entity behaviors.
