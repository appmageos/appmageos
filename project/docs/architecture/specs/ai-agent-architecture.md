---
title: AppMageOS AI Agent Architecture
description: Built-in Assistant inference, tools, permissions, memory, bootstrap and avatar integration.
guide: architecture
version: 0.2.0
maturity: preview
last_updated: 2026-12-19
---

# AppMageOS AI Agent — Architecture Specification

Status: draft, 2026-08-27. Companion to `agent-avatar-shell-overlay-architecture.md`
(the avatar spec) — that document owns the on-screen character; this document owns the
agent's brain: inference, tools, permissions, memory, skills, and the event bus that
lets background work talk back to a live conversation. Section 1xx there (avatar) now
cross-references section numbers here where the agent drives the avatar.

## 0. What exists today (baseline, verified in-repo 2026-08-27)

Read `AIAgentService.js`'s own header comment first — it already documents, verbatim,
what was deliberately NOT ported from AppBuilder framework's `AIAgent.js` (1694 lines)
and why: no DB, no multi-tenant subscription axis, no `ChatService`/`SkillManagerService`
(Mongo+vector-bound)/`DistributedComputingService` (Redis/BullMQ, multi-node). That
reasoning stands. What this spec adds is the subset of framework capability that (a)
doesn't need a database, (b) doesn't need multiple machines, and (c) is now
required: skills, the event bus, real shell/search/edit tools, thread-scoped
permission policy, multi-thread conversation with cross-thread memory, and history
compaction.

Current shape, for reference while reading the rest of this doc:

- `AIAgentService.js` — one admin-configured agent, single-turn `converse()` driving
  `AgentToolLoop`. No events, no skills, no compaction, one hardcoded thread ("default").
- `AgentToolLoop.js` — model → tool-call → exclusion-check → approval-pause → resume,
  max 8 iterations per turn. Approval is binary and un-cacheable: every write/shell/
  delete/os-cfg call asks every time, no policy layer.
- `AgentToolRegistry.js` — `run_shell_command` (one-shot `execFile`, no persistence),
  `read_file`/`write_file`/`list_directory`/`delete_file`/`grant_file_scope`, `os_rpc_call`/
  `os_cfg_list_rpc_methods`. No search, no targeted edit, no PTY.
- `AgentToolExclusions.js` — permanent glob-based hard blocklist, never overridable.
- `JsonThreadStore.js` — one flat JSON file per thread, 200-message hard-truncate window,
  no summarization, no cross-thread anything.
- `AIInferenceManager.js` / `providers/*.js` — full provider abstraction (openai/
  anthropic/deepseek/gemini), preserved per the original porting brief; untouched by
  this spec except where a provider needs streaming hooked up for skills/voice.

## 1. Event Bus

### 1.1 What AppBuilder has and why it's portable

`framework/server/core/EventManager.js` (56 lines) is a plain in-process pub/sub:
`local.on/off/once`, `fireLocal` (alias `emit`), plus a `server.on/off` passthrough to
`appServer.io` for the rare case a listener wants raw socket-level server events. No DB,
no Redis, no external dependency — a direct, near-verbatim port is correct here; this is
exactly the "don't rebuild what already works" case the user means.

`AIAgent.js` itself subscribes to a handful of named local events
(`tool-event`, `agent_phone_event`, `forkedAgentCallSummary`, `dynamicDataUpdated`) and
reacts by updating in-flight state or injecting synthetic context. `SkillJob.js` fires
`skill_complete` / `skill_input_needed` / `skill_failed` through the same bus when a
background skill job changes state. The bus is the seam between "background work
happened" and "the conversation notices."

### 1.2 AppMageOS port: `AgentEventBus`

New file: `subsystems/web-runtime/apps/system-ui-server/src/server/ai/AgentEventBus.js`.

Near-verbatim port of `EventManager`'s `local` namespace only (`on`/`off`/`once`/`fireLocal`/
`emit`) — drop the `server.on/off` socket passthrough (AppMageOS's socket.io wiring lives
in `SessionServer`/`GatewayServer`, not through this class, and no caller needs it).
Registered as a singleton via the same `appServer.getService("AgentEventBus")` pattern
every other service uses (not a bare module-level singleton — keeps it consistent with
how the rest of this codebase discovers services, and testable via the existing
`appServer.getService` mock pattern already used in this test suite).

Named events this system defines (the fixed vocabulary — no free-form event names,
so subscribers can be typed and this is easy to test exhaustively):

| Event | Payload | Fired by | Consumed by |
|---|---|---|---|
| `skill.completed` | `{ threadId, jobId, skillName, result }` | `SkillJobRunner` | `AIAgentService` (injects a tool-role message into the thread + wakes it), `AiAgentRpc` (pushes a socket notification to the client) |
| `skill.failed` | `{ threadId, jobId, skillName, error }` | `SkillJobRunner` | same as above |
| `skill.progress` | `{ threadId, jobId, skillName, note }` | `SkillJobRunner` | `AiAgentRpc` (live status only, not injected into history — see §2.4) |
| `tool.approvalNeeded` | `{ threadId, approvalId, toolName }` | `AgentToolLoop` | `AiAgentRpc` (socket push so the Assistant app / avatar can surface the approval card even if the app window isn't focused) |
| `avatar.stateChanged` | `{ enabled, state }` | `AgentAvatarLayer`/`AvatarLifecycleController` (client-side; see §avatar spec) | agent's avatar-control tool, for read-back consistency |

This table is the actual contract — adding a new event means adding a row here first,
not inventing a string inline. Keeps the bus auditable and 100%-coverable (every row is
a test case: fired correctly, delivered to the right subscriber, no leaks).

### 1.3 Test coverage requirement

`AgentEventBus` gets its own unit test file mirroring `agent-tool-exclusions.test.js`'s
convention (this codebase's own precedent for 100%-covered safety-adjacent modules):
register/fire/unregister, `once` fires exactly once and cleans itself up, firing an
event with no listeners never throws, a listener that throws never breaks other
listeners for the same event (matches `EventManager`'s own try/catch-per-listener,
worth preserving verbatim — one bad subscriber must never take down the bus).

## 2. Skills

### 2.1 What to port vs. what to leave behind

Port the *shape*, not the infrastructure:

- Named unit = prompt template + restricted tool subset + its own turn/cost budget +
  optional specific model override (`SkillSchema`'s `engineConfig`).
- Runs as a background job with an explicit state machine: `pending → running →
  waiting_for_input | completed | failed`, checkable and cancelable
  (`SkillJob.run()`'s loop, `handleInput()` for resuming a paused job — port this loop
  structure close to verbatim, it's already correct and this is exactly the kind of
  logic the user does not want reinvented and re-debugged).
- Agent-level access gating: `skillAccessMode: 'all' | 'whitelist' | 'blacklist'` +
  `allowedSkills`/`blockedSkills` (`SkillRun.js`'s enforcement block) — port verbatim,
  it's a straightforward array-membership check with zero DB dependency already.

Leave behind: Mongo-backed skill CRUD, VectorDB semantic skill search/indexing
(`_indexSkill`, `VECTOR_COLLECTION`), multi-tenant `subscriptionId`/`isGlobal` scoping,
`ComputerControlEngine` (a second engine type never relevant here). At AppMageOS's
scale (one admin, a handful of skills) a flat JSON file the agent lists directly is
enough — no embedding search needed, and it removes an entire DB dependency the
porting brief already ruled out.

### 2.2 AppMageOS shape

- `subsystems/web-runtime/apps/system-ui-server/src/server/ai/skills/SkillDefinition.js`
  — schema (zod, matching this codebase's existing zod usage in RPC files): `name`,
  `description`, `promptTemplate`, `allowedTools: string[]`, `maxTurns`, `model?`
  (defaults to the agent's configured model). Stored as one JSON file per skill under
  `/var/lib/appmage/ai-agent/skills/*.json` (system-wide, admin-managed, same
  provisioning convention as `AIAgentSettingsStore.js`'s directory).
- `subsystems/web-runtime/apps/system-ui-server/src/server/ai/skills/SkillJobRunner.js`
  — the ported `SkillJob` run-loop: turn cap, wall-clock timeout, cost-limit-by-token-
  estimate (reuse the same per-1M-token cost-table idea, but sourced from
  `models.config.js` instead of a hardcoded GPT-4o-mini rate — that table already
  exists and already has the right shape for this), pause/resume, event-bus firing on
  every state transition (§1.2's table). In-memory job map (`Map<jobId, SkillJob>`) —
  matches `AgentToolLoop`'s existing "per-conversation state lives only in memory"
  precedent (`pendingApprovals`/`fileScopes`), not a new persistence decision.
- **The generic skill** (a generic skill the agent can run with arbitrary
  instructions): one built-in
  skill, `general_task`, with no `promptTemplate` restriction beyond a short framing
  ("You are completing one delegated sub-task. Be thorough, then report a concise
  result.") and `allowedTools: ["*"]` (meaning: the same tool set the parent
  conversation has, honoring the same permission policy — see §3). This is the
  "delegate an arbitrary multi-step task to a sub-agent so the main thread's context
  doesn't balloon" capability, always available, not admin-configured per-skill.
- New tools on `AgentToolRegistry`: `run_skill(skillName, goal, args)` → starts a job,
  returns `{ jobId }` immediately (never blocks the parent turn — matches
  `SkillRun.js`'s `status: "started"` contract exactly), `skill_status(jobId)`,
  `list_skills()` (replaces semantic search with a flat list — fine at this scale),
  `cancel_skill(jobId)`.

### 2.3 Where skill results land

When a job fires `skill.completed`/`skill.failed`, `AIAgentService` appends a
`{ role: "tool", name: "run_skill", content: <result summary> }` message to the
**originating thread's** history (not the job's own internal turn history, which stays
private to the skill's sub-loop) and, if that thread has no turn in flight, immediately
starts a new one so the main agent actually reacts to the result instead of the
notification sitting unread until the user's next message. This is how the agent
gets notified about background jobs: the event bus is the transport,
this is the policy for what happens on receipt.

### 2.4 Test coverage

Skill job state machine gets the same treatment as `AgentToolLoop`'s existing tests:
every transition (turn cap hit, timeout hit, cost limit hit, pause request, input-needed,
completion, failure-mid-turn) as an explicit test case, plus the whitelist/blacklist
gating (allowed, blocked, default-all) and the generic `general_task` skill's tool-set
resolution.

## 3. Permission gating (thread overrides global)

Two policy levels, evaluated in this order for every tool call `AgentToolLoop` is about
to surface for approval:

1. **Hard exclusion list** (`AgentToolExclusions.js`) — absolute, no policy at any level
   can override it. Unchanged by this spec.
2. **Thread-level policy**, if the current thread has one set.
3. **Global policy** (admin-configured default), if no thread-level override exists.
4. Falls back to today's behavior (always ask) if neither is set.

Policy shape (`AgentPermissionPolicy`, stored per-thread in the thread's own JSON file
next to its message history, and once globally in `AIAgentSettingsStore.js`'s existing
settings blob):

```
{
  shell:        "ask" | "auto-approve" | "deny",
  fileWrite:    "ask" | "auto-approve" | "deny",
  fileDelete:   "ask" | "auto-approve" | "deny",
  osCfg:        "ask" | "auto-approve" | "deny",
  avatarControl:"ask" | "auto-approve" | "deny"   // added by §avatar-integration below
}
```

Per-category rather than one blanket toggle, because "trust this thread with file
writes" and "trust this thread to run shell commands" are very different risk levels —
collapsing them into one switch would force an all-or-nothing choice the user
explicitly didn't want ("give agents autonomy but also control as needed case by
case"). `AgentToolLoop._needsApproval()` becomes: check exclusion (absolute) → resolve
effective policy (thread, else global, else "ask") → for "deny", refuse the same way an
exclusion refuses (synchronous, fed back to the model, no human turn); for
"auto-approve", execute immediately (same code path a currently-approved call takes);
for "ask", unchanged today's behavior. `read_file`/`list_directory`/`os_cfg_list_rpc_methods`
keep their existing no-approval-when-in-scope carve-out regardless of policy (that's a
safety floor, not a policy knob).

Settings surface: the existing per-provider "Manage Provider Keys" pattern showed the
value of *not* cramming unrelated concerns into one panel — permission policy gets its
own small section in the Agent settings panel (global defaults only; thread-level
overrides are set in-chat, in the Assistant app, next to where the approval cards
already render, not from Settings).

## 4. Tool set additions

### 4.1 Persistent shell (replaces one-shot `execFile`)

`PtySessionService` already exists and already backs the Terminal app — reuse it
directly rather than building a second PTY implementation. One PTY session per thread
(created lazily on first `run_shell_command` call in that thread, torn down when the
thread's tool scope is cleared / on an explicit `close_shell` tool call), so `cd`,
exported env vars, and long-running/interactive processes persist across calls exactly
like a real terminal tab would. Tools: `run_shell_command` (writes input, returns
output captured since the last read — same approval/exclusion gating as today,
unchanged), `read_shell_output(jobId, sinceCursor)` for polling a long-running command
without blocking the turn, `send_shell_input` (for an interactively-prompting command),
`close_shell`. The hard exclusion list (`AgentToolExclusions.js`) checks the *command
being sent*, not the shell session itself — unchanged semantics, just a persistent
transport.

### 4.2 Search tool

`search_files(query, path?, glob?)` — ripgrep-backed (already a reasonable dependency
to introduce; if `rg` isn't guaranteed present on every AppMageOS install, fall back to
a plain recursive `fs` walk + regex, but prefer `rg` when available for speed on large
trees). Read-only, no-approval (same class as `read_file`/`list_directory`), same
file-scope enforcement as every other file tool.

### 4.3 Edit tool

`edit_file(path, oldText, newText)` — a targeted find/replace (oldText must match
exactly once, mirroring the common "anchor + replace" pattern rather than a full diff/
patch format, which would be more powerful but much more code to get right and test
exhaustively; this is the 80% case done simply). Same approval class as `write_file`
(always asks / follows policy, never auto-approved by the read-only carve-out). Falls
back to a clear error telling the model to use `write_file` instead when the anchor
text doesn't match exactly once — never guesses.

## 5. Multi-thread + cross-thread memory + history compaction

### 5.1 Multi-thread

Remove the `threadId = "default"` hardcoding in `OsAgentApp.js`. Thread list lives in
the same per-user config dir `JsonThreadStore` already uses
(`~/.config/appmage/ai-agent/threads/`), with a small index file
(`threads/index.json`: `[{ id, title, createdAt, lastMessageAt }]`) so the Assistant
app can render a thread list without scanning the directory. New `AiAgentRpc` methods:
`listThreads`, `createThread`, `renameThread`, `deleteThread` — thin wrappers, no new
architectural surface.

### 5.2 Cross-thread memory (settings-controlled)

A separate, small, explicitly-curated store — **not** the full transcript of every
thread bleeding into every other one, which would be both a privacy surprise and a
prompt-cache disaster. Shape: `~/.config/appmage/ai-agent/shared-memory.json`, a flat
list of short `{ text, addedAt, sourceThreadId }` facts, capped (e.g. 50 entries,
oldest-evicted) — deliberately not a vector store or anything requiring embeddings.
The agent gets a `remember(fact)` / `recall()` tool pair (recall is read-only,
no-approval; remember always asks, since it's a durable cross-thread side effect).
Two settings: a global toggle ("agent may use cross-thread memory: on/off") and a
per-thread toggle ("this thread may read/contribute to shared memory: on/off"),
thread-level again overriding global, matching §3's precedent exactly rather than
inventing a second policy shape.

### 5.3 History compaction

Today's `JsonThreadStore` hard-truncates at 200 messages — oldest silently dropped,
no summary, so the agent can "forget" something a user said 201 messages ago with zero
warning. Replace with: once a thread's history exceeds a token-budget threshold (not a
raw message count — count via each provider's own token-estimation, already something
`AIInferenceManager`'s rate-limit-by-token logic can inform), collapse the oldest
contiguous block into one summarization pass (one extra model call, using the
conversation's own configured provider/model, prompted specifically to preserve
concrete facts/decisions/open threads and discard small talk) and store the result as
a single synthetic `{ role: "system", content: "[Earlier conversation summary]: ..." }`
message prepended to the retained window. Store the raw pre-compaction messages
untouched on disk in a `threads/<id>.archive.jsonl` file (append-only) so nothing is
ever truly lost, only summarized out of the live prompt — the archive is there for a
possible future "search my old conversations" tool, not loaded into context by default.

**As built (2026-12-03).** History lives in SQLite (`SqliteThreadStore`);
the full display history in `messages` is never removed. Compaction stores one summary
plus `compacted_through_seq` on the thread row, so the model sees
`[summary, messages after that seq]`, and adds a display-only `role: "compaction"`
marker row that the model never receives.

- **Trigger.** 75% of the active model's real context window: the model catalog
  (`ModelProfiles` over `models.config.js` / `LocalModelCatalog`), or for
  `local-ai-engine` the runtime context its hardware tier allows. A model nobody knows
  gets a 24k floor. The budget is recomputed from each turn's own model, so a thread
  that switches model is measured against the new window.
- **Measurement.** The provider's own usage. `AgentToolLoop` sums usage over a turn's
  model calls and takes the last call's prompt + completion as the context size; it is
  stored as `threads.context_tokens`. Gemini's streamed usage is now reported too.
  Between turns (right after compaction) the size is estimated: the message text
  (tool calls and results included, ~4 chars/token) plus `context_overhead_tokens`,
  the system prompt and tool definitions the last measurement showed beyond the
  messages.
- **Summary.** One structured prompt (`SUMMARY_INSTRUCTIONS`) with sections for
  Decisions, Approvals and denials, Verified outcomes (exact values), Open tasks and
  Facts. The transcript includes tool calls, clipped tool results and tool activity
  outcomes (denied, refused). A transcript over ~120k characters is summarized in
  chunks, then merged with one more call. A failed summary leaves the context as it was.
- **Manual Compact.** `AiAgentRpc.compactThread` keeps only the last 6 messages and
  refuses with `THREAD_BUSY` while a reply runs. `AiAgentRpc.getContextUsage` drives the
  meter in the Agent app's thread bar, and `agent:context-changed` fires after every
  turn and every compaction.
- The `.archive.jsonl` file described above was not needed: nothing leaves `messages`.

This is also where **prompt-cache discipline** matters most: the summary message must
only be *regenerated* when a new compaction actually triggers, not reformatted or
touched on unrelated turns — once written, it's a stable, unchanging prefix element
exactly like the system prompt, until the next real compaction event replaces it
wholesale. Same discipline for the cross-thread memory block (§5.2): render it as one
stable block, only re-rendered when its content set actually changes, not on every
turn — this is the lightweight, DB-free version of AppBuilder's
`AgentContextAssembler` tiering (durable/ephemeral sections, content-hashed to detect
real changes) mentioned in discussion; no Mongo, no token-budget-per-section
bookkeeping, just "don't touch a stable prefix block unless its source data changed."

### 5.4 Test coverage

Compaction: threshold-not-reached (no-op), threshold-reached (summary generated,
archive appended, live window shrinks correctly), compaction-of-compaction (a second
compaction correctly summarizes-over-a-summary rather than duplicating it), and the
archive file's append-only-ness. Cross-thread memory: cap eviction, per-thread toggle
overriding global correctly in both directions, `recall()` never leaks when the global
toggle is off even if a specific thread's toggle is on (global gates the feature
existing at all; thread toggle only matters once the feature is on — this ordering
needs an explicit test, it's an easy place to get the precedence backwards).

## 6. `agents.md` and the operating manual

Ship `~/agents.md` as the compact router for third-party file-aware agents.
The built-in Assistant instead receives the installed, bounded `agent.home`
topic in `AgentToolLoop` on a tool-driven turn, cached after first successful
read of immutable guidance. Do not inline both guides:
that duplicates project/OS rules, costs context, and creates divergent
instructions. If `agent.home` is unavailable, fall back asynchronously to
the current user's `agents.md` and then `/etc/skel/agents.md`, bounded to the
same small bootstrap size through a no-follow regular-file read; do not
ingest a symlink target or block a turn with `readFileSync`. Managed
CLI coding adapters read `~/agents.md` from their working directory and do
not consume AIAgentService's system prompt. Assistant tools, approval classes,
scope and project rules remain in focused discoverable topics rather than a
monolithic per-turn prompt.

## 7. Avatar integration (cross-reference into the avatar spec)

This section is the agent-side half of what the avatar spec's Phase 3/4/5 need on the
agent side; the avatar spec owns the on-screen mechanics, this owns the tool/event
surface driving them.

- **`avatar_control` tool**: `get_avatar_state()` (read-only, no approval — enabled,
  current model, current animation/expression), `set_avatar_enabled(bool)`,
  `set_avatar_model(id)`, `play_avatar_animation(name)`, `set_avatar_expression(name)`.
  Approval class: its own row in the policy table (§3, `avatarControl`), defaulting to
  `auto-approve` — this is harmless UI state, not a safety-relevant action, and
  requiring an in-chat approval card for "wave hello" would make the avatar feel
  unusably bureaucratic. The hard exclusion list has no bearing here (nothing here
  touches shell/files/disk).
- **Idle → listening → speaking → gesturing** state machine, driven by real events
  (message received, reply streaming, tool call in flight) and by the `avatar_control`
  tool; idle routines (breathing/glance/weight-shift, already built) continue running
  underneath regardless of which named state is active — they are the resting
  animation, not a competing state.
- **Lipsync**: amplitude-driven viseme blending off the TTS audio's volume envelope
  (RMS-driven blend across a couple of VRM expression blendshapes — `aa`/`ih`/closed),
  not phoneme-accurate (no provider here returns phoneme timing) but convincing at a
  glance and cheap. True viseme-accurate lipsync is out of scope until/unless a local
  phoneme model is worth adding.
- **Voice without opening the Assistant app**: a lightweight push-to-talk (wake-word
  later) loop tied to the avatar/applet, talking to the exact same `AIAgentService`
  backend, logged into a **dedicated thread** (§5.1) — so
  the Assistant app, when opened, shows/continues that conversation rather than
  starting a second, disconnected one. This thread is otherwise ordinary — no special
  memory rules beyond whatever the user's cross-thread-memory toggle says.
- **More avatar models**: source 2-4 additional VRM samples from `madjin/vrm-samples`
  (same license terms already verified for `AvatarSample_A`), including at least one
  non-human/stylized option so "AI representing itself" isn't limited to a generic
  anime-girl default.

## 8. Explicit anti-patterns (mirrors the avatar spec's §166 convention)

- ❌ Rebuilding the event bus, skill-job loop, or permission-gating logic from a blank
  page when a working, already-debugged shape exists to port — port it, adapt only
  what genuinely doesn't apply (DB/vector/multi-tenant/multi-node pieces), and keep the
  rest of the structure recognizable so a future bug report in either codebase is easy
  to cross-reference.
- ❌ A single blanket "trust this thread" toggle collapsing shell/write/delete/os-cfg
  into one switch.
- ❌ Cross-thread memory that's actually "read every other thread's transcript" instead
  of a small curated fact list.
- ❌ Regenerating a stable prompt-prefix block (summary, shared-memory block, system
  prompt) on every turn instead of only when its source data changed.
- ❌ Skills requiring a database or vector store to exist at all at this codebase's scale.
- ❌ Gating `avatar_control` behind the same friction as a shell command.
- ❌ Silent message-count truncation with no summary and no archive (today's behavior;
  this spec replaces it).

## 9. Definition of done

- `AgentEventBus` exists, is used by skill jobs and tool-approval flow, 100% branch
  coverage on its own tests.
- Skills: file-based definitions, `general_task` generic skill always available, job
  runner with full state-machine test coverage, whitelist/blacklist gating tested in
  both directions.
- Permission policy: per-category, thread overrides global, exclusion list still
  absolute and untouched, settings UI for global defaults, in-chat UI for thread
  overrides.
- Shell tool is PTY-backed via `PtySessionService`, one session per thread, persists
  cwd/env across calls.
- Search and edit tools exist, same scope/approval rules as their siblings.
- Multi-thread conversation works in the Assistant app; cross-thread memory is capped,
  toggleable at both levels, correctly gated when global is off.
- History compaction triggers on token threshold (not raw count), archives raw history,
  never re-touches a stable summary/memory block on unrelated turns.
- `~/agents.md` shipped for third-party agents; Assistant tool turns load the
  `agent.home` router once, falling back to `agents.md` only if needed.
- `avatar_control` tool exists, defaults to auto-approve, avatar idle/listening/
  speaking/gesturing state machine wired to real conversation events, amplitude-driven
  lipsync working with at least one TTS provider once TTS is actually wired (tracked
  separately — TTS wiring itself is still a real gap, see §0's baseline), voice-without-
  app path logs into its own dedicated thread, 2-4 additional VRM models sourced and
  registered.

## Every message to the model names its source

Only what the person typed or said in this conversation is their request. Everything else that reaches
the model (a page, a file, a program's output, a job's or trigger's report, another agent, the other side
of a call) is marked with where it came from (`markMessage`, `markUntrusted` in `AgentToolLoop.js`), and a
message without a mark counts as not the person's. Checks that ask "did the person want this?" read only
the person's words (`personsWords` in `permissions/Destinations.js`); for a reminder or job those are the
words given when it was set up, kept beside it, never read out of its text.
