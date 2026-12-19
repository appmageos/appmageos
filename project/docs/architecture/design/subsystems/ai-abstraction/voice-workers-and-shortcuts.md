---
schemaVersion: 1
id: architecture/design/subsystems/ai-abstraction/voice-workers-and-shortcuts
title: Voice workers and shortcuts
description: "Design for routing voice work to named, reusable background workers (several in parallel), for shortcuts (verified command sequences learned once and rerun in one step), for reaching every OS capability from one generated catalogue, and for replies that only claim what verifiably happened. Includes the loophole analysis each rule answers."
guide: architecture
version: 0.4.0
created: 2026-12-04T18:33:21.291Z
updated: 2026-12-05T00:00:00.000Z
tags: [assistant, voice, agents, shortcuts, security]
links: [architecture/design/subsystems/ai-abstraction/assistant-tool-engine, architecture/design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes]
last_updated: 2026-12-05
maturity: planned
---
# Voice workers and shortcuts

**Status: draft.** **Update 2026-12-05:** learned shortcuts (§4) are cancelled, replaced by the [agent capability catalogue](agent-capability-catalogue-and-full-coverage.md). Workers (§3) remain, reduced to long-running work.

## 1. Why

On 2026-12-04, asking by voice to switch to light mode took about 90 s across three turns. Each turn started a new background agent, and each agent had to work out themes from scratch. "Switch it back" started yet another one, which knew nothing of the first. Measured that day:

| Problem | Evidence |
|---|---|
| **Duplicate work.** A background report arrived during an unrelated question, and the voice model started a running scan again. | Model comparison, 2026-12-05: "how bright is my screen" |
| **Each report costs a voice model call.** | 4 of 13 turns, at 3–31 s each |
| **Voice model calls are slow.** | Hydrogen: 3.0 s for the first call, 7.1 s per turn at the median. Gemini 3.1 Flash-Lite: 0.8 s and 2.1 s, with 19/20 correct. |
| **Nothing is learned.** What a worker figured out is thrown away. | Theme changed twice from scratch |

The answer has two parts:
- **Workers:** voice talks, and named workers do the work. A follow-up goes back to the worker that did the original task.
- **Shortcuts:** what a worker figured out once is saved as a verified, flat sequence of commands, and runs again in one step.

### Names

| Concept | Name | Why not the alternatives |
|---|---|---|
| Learned command sequence | **Shortcut** | "Skill" is taken (`ai/skills/`: model-run task templates). "Workflow" is taken (the project's process workflows). |
| Background agent serving a conversation | **Worker** | Built on the existing sub-agents (`SubAgentManager`). |

## 2. Groundwork: needed before either part

Each item closes a gap found in the current code.

1. **Every command declares its effect.** `effect: "read" | "change" | "outward" | "destructive"` on every pack command, enforced by a registry test (no command without one). Today 1 of 107 commands declares a risk class. Without this, "read-only", "mutating", locks and shortcut eligibility would be guesses.
   - `read`: no side effects.
   - `change`: local and reversible (settings, wallpaper, open or close an app).
   - `outward`: leaves the machine (messages, calls, posts).
   - `destructive`: hard to undo (delete, overwrite, shell).
2. **Commands name what they touch.** `target(args) -> "settings:appearance.theme" | "file:<path>" | "app:<id>" | null`. This feeds the change log, locks and undo.
3. **A full step record per task.** Each step's command, validated arguments, output and timing, kept privately in the task's record until the task is closed. The turn trace keeps only 300 characters per step, too little to rebuild steps safely.
4. **The Assistant's own controls are walled off.** Anything that controls the Assistant itself is unreachable from a worker's or shortcut's raw tools: `AiAgentRpc.*`, the shortcut store, triggers, permission settings, provider keys, the agent's own folder. This extends today's `OS_CFG_RPC_BLOCKLIST` (5 methods) into a namespace rule. The file tools refuse the agent folder.
   - *Status (2026-12-05).*
     - **Commands:** classified in `ai/commands/effects.js` (`ASSISTANT_SELF`).
     - **Raw RPC:** both raw RPC paths now refuse the Assistant's own services by name prefix (`isAssistantSelfService`). Before this, the service-level path `os_cfg_call_rpc` blocked only 5 named methods, so `AIAgentService.converse` or `createTrigger` were reachable by name. That path isn't offered to the model, but `executeTool` would still dispatch it.
     - **Still open: the shell.** `os-cfg rpc call AiAgentRpc…` run as the user reaches the session transport. Shell always needs approval by default, and is never a shortcut step. Making the auto-mode reviewer always refuse such commands is a follow-up.
     - **Still to build:** the file tools refusing the agent folder.
5. **A change log.** One entry per completed `change` step: `{ id, at, by, command, target, before, after }`, per user. `before` is read through the command's read-back before the change.

## 3. Workers

### 3.1 Roles

- **Voice (the front).** Fast model: Flash-Lite tier, voice grants only.
  - It talks.
  - It runs `read` commands.
  - It runs shortcuts (§4).
  - It hands everything else to a worker.
  - It never chains discovery: the voice step cap is 3.
- **Workers (the hands).** Each is a sub-agent of the Voice conversation on the stronger model (Terra today).
  - A worker keeps its own conversation across tasks.
  - It writes to the change log and reports back with `{ say, detail }`.
  - Workers cannot start workers (depth 1).
  - Workers can't reach the voice conversation or other workers, except through their report.

### 3.2 What voice sees each turn

A compact list in the per-turn block (not the system prompt, so the cache holds), at most 5 lines, newest first:

```
Workers:
W2 "laptop research" working 2m - task: compare 3 budget laptops
W1 "appearance" idle - last: theme light (was dark) 1m ago
Waiting: W2 asks "Under 40,000 rupees?"
```

### 3.3 Routing: the system routes, the model can override

A small voice model should not have to choose a worker. It says **what** to do with `work "<task>"`, and the **system** decides **who**, from facts it already holds. The model may add `--to W2` or `--to new` only to override. The route is always stated in the spoken line ("I'll ask the appearance worker to switch it back"), so a wrong route is heard at once and can be corrected ("no, a new one").

**Each worker has a card** that the system keeps up to date:
- the label;
- the tasks it was given;
- the targets in its change log (`settings:appearance.theme`);
- the commands it used;
- its status, and any open question.

**The rules, in order; the first that applies decides:**

1. **An answer to a worker's question.** While a worker's question is pending, the next utterance goes to that worker unless it is plainly a new request (it matches a command or a shortcut strongly). Only one question is open at a time.
2. **Undo** ("undo that", "switch it back", "put it back", "revert"). The target comes from the change log:
   - the change the user **last heard about** (the spoken-result pointer), or else the newest change;
   - the task goes to the worker that made that change, with the entry attached ("revert C12: theme light → dark");
   - if that worker is gone, a new one gets the same entry.
3. **A reference to what was just said** ("do the same for the dock", "tell me more", "why?") goes to the worker whose result the user heard last.
4. **Otherwise, a new worker.** Its label (1–3 words) comes from the task.

**No reuse by topic.** Matching a request against a worker's history was considered and rejected (2026-12-05). A worker with several tasks matches many things weakly, and its model would see unrelated earlier tasks. A worker is reused only on a hard link (rules 1–3). In practice a worker is one task plus its follow-ups. Repeated work is what shortcuts are for.

**A busy worker:**
- a task routed to it that refers to its running task (rules 1–3) becomes a **steer**;
- otherwise it isn't routed there; a new worker takes it.

**Duplicates:** a task whose fingerprint (normalised intent plus targets) matches a running task is refused with "That's already running in W2". This is the failure seen on 2026-12-05.

**A worked example:**

| User says | Rule | Goes to |
|---|---|---|
| "Switch to light mode" | 4: no workers yet | new **W1 "appearance"** |
| "Research the best budget laptops" | 4: no hard link | new **W2 "laptop research"** |
| "Switch it back" | 2: undo; the change log says W1 set the theme | **W1**, with entry C12 attached |
| W2 asks "Under 40,000 rupees?" and the user says "Yes, under forty" | 1: answer | **W2** |
| "Make the dock smaller too" | 3: refers to what was just said (W1's "Done, dark mode again") | **W1** |
| "What's the weather?" | Not a worker task (a read voice does itself) | voice |

The routing table gets its own test set; each row is a case. Wrong routes in real use show up in the turn trace (`route.rule`, `route.scores`).

### 3.4 Tasks inside a worker

The system never works out task boundaries by reading a worker's conversation. It creates them:
- **Each `work` call creates a task record** (`T7`) with the user's words, the route rule, and links (`followUpOf`, `undoes`). A worker runs **one task at a time**; others wait in its inbox (the existing sub-agent inbox).
- **Every tool call is stamped with the task id** current when it runs. The step record (§2.3), the change log and the turn trace are all keyed by task id.
- **A steer during a task belongs to that task.** A request routed to a worker after its task finished is a **new task** linked to the earlier one.
- **The shortcut builder and undo read task records, never the conversation.** Within one task, the builder keeps only the last change per target. A steer that changed the goal ("actually, dark") yields one change, with its parameter taken from the steer's words.
- **Each task's opening message tells the worker which task is current:** `[Task T8, follow-up of T7: …]`. Its final report closes that task.

### 3.5 Running several at once

- **Limit.** Up to **5 workers** per user (the sub-agent cap is raised from 4 for the Voice conversation). When a sixth is needed, the least recently used **idle** worker is retired: its summary goes into voice memory and its change log stays. If all 5 are busy, the task is queued and voice says so.
- **Locks.** A `change`, `outward` or `destructive` step locks its `target` for that step only. A worker never holds one lock while waiting for another, so it can't deadlock. A conflicting step waits up to 30 s, then the worker is told and decides.
- **Budget.** Each task gets an iteration and token cap. When it hits the cap, the worker reports what it got and stops.
- **Approvals.** Shown on the card with the worker's label, queued one at a time. Workers follow the call's run mode: auto mode with the reviewer, as today, and they can never be more permissive than voice.

### 3.6 Results

- **Shape.** A worker finishes with `{ say, detail }`. Voice speaks `say` at the next pause, prefixed with the label when there are several workers, without another model call. Never over the user; one at a time.
- **`say` checks.** `say` is written by a model that may have read untrusted content, so it is checked before speaking:
  - at most 200 characters;
  - no URLs, phone numbers or requests for passwords, codes or payment;
  - otherwise it is replaced by "The laptop research is done; it's on your screen."
- **`detail`** is marked untrusted for voice's next turn (permission rules).
- **After the call.** A result that arrives after the call ends becomes a notification and goes into voice memory. It is never spoken unprompted later.

### 3.7 Lifetime

- **Workers stay open.** They outlive the call and continue into the next one. A worker is retired only to make room (§3.5) or when the user asks.
- **Size.** A long-lived worker's conversation is compacted like any other. Its card (§3.3) keeps the facts routing needs, so compaction doesn't change where its tasks go.
- **Undo** uses the change log, and checks first that the current value still equals the logged `after`. If not (the user changed it since), it asks before overwriting.

## 4. Shortcuts

A shortcut is a flat, typed, verified sequence of commands, learned from a successful worker task and rerun in one step.

```json
{
  "id": "sc_theme_set", "version": 2, "state": "active",
  "name": "Set the theme",
  "triggers": ["switch to {mode} mode", "change the theme to {mode}"],
  "params": { "mode": { "from": "settings set appearance.theme#value", "enum": ["light", "dark"] } },
  "steps": [ { "cmd": "settings set appearance.theme", "args": { "value": "{mode}" } } ],
  "verify": { "cmd": "settings get appearance.theme", "expect": "{mode}" },
  "say": "Done, you're on {mode} mode.",
  "effects": ["change"], "targets": ["settings:appearance.theme"],
  "commandsHash": "sha256 of the steps' command schemas",
  "learnedFrom": { "task": "…", "at": "…" },
  "stats": { "runs": 7, "ok": 7, "failedInARow": 0 },
  "sig": "HMAC-SHA256 with a per-user key from the keyring"
}
```

### 4.1 When a shortcut is created

**Only a successful completion creates one, and it is active at once.** There are no proposals, no confirmation and no "run it twice first".

A completion qualifies only if all of these hold:
- the task **came from the user**: an unbroken chain from the user's utterance, not from a sub-agent report, a trigger, a scheduled job, web content or a file;
- it **verified**: the verify read-back matched (§4.2.7);
- it **did not run a shortcut**; if it did, its result only updates that shortcut's statistics;
- it **passes the builder's checks** (§4.2).

### 4.2 How it is created: the system builds, the worker labels

Two ways were considered:

| | The system builds it from the step record | The worker writes the whole shortcut in a tool call |
|---|---|---|
| **Accuracy** | Exact: the steps are what ran. Argument tracing is mechanical. | The model restates steps and can drop, reorder or invent them. It can be talked into adding steps by injected text. |
| **Speed and cost** | No inference for the steps. | Output tokens for every step, plus validation. |
| **Cache** | Not applicable. | A long, variable output. |

**Chosen: the system builds the steps. The worker supplies only what needs language,** inside the final report it already sends: an optional `shortcut: { name, triggers[≤5], say }` field on `report_to_parent`. That's a few dozen output tokens at the end of a conversation whose prefix is already cached, and **no extra model call**. If the worker leaves the field out, the system names the shortcut from the task and uses the user's own words as the trigger. Parameters are never the worker's choice; the system finds them (point 3 below).

The steps: the system takes the task's step record (§2.3) and:

1. **Keeps** the steps that did the work, plus any `read` step whose output feeds a later step.
2. **Drops** discovery steps (help, search, list, docs) whose output feeds nothing, and failed steps.
3. **Traces where each argument of a kept step came from:**
   - **A value in the user's request** ("light", "40"): becomes a **parameter**.
   - **A deterministic path into an earlier step's output** (`step1.result.id`): a **binding**, resolved again at run time.
   - **A choice** between items of an earlier output (the model picked the 2nd search result): **not eligible**, because a replay can't make that choice.
   - **A short-lived value** (window or process id, temp path, `ref-N`, a timestamp): **not eligible**.
   - **Anything else:** a constant.
4. **Parameters take the type of the command's own argument schema** (zod), narrowed where the example values suggest it: enums, number ranges. A value can only go into an argument slot. Command names and fixed arguments are never parameters.
5. **Allowed effects in v1:** only `read` and `change` steps. A task with any `outward` or `destructive` step (send, call, delete, shell, file write) is not eligible. Raw tools (`os_rpc_call`, shell, `os_semantic_ui`) are never steps; only typed pack commands are.
6. **Size:** at most 8 steps, with no branches and no loops.
7. **Verify:** a `read` command that reads back what was changed. **A shortcut without one isn't created.** Because shortcuts are active at once, a verify read-back is required.
8. **Triggers are checked against built-in commands.** A trigger that matches a built-in command strongly ("what time is it") is dropped. A shortcut left with no usable trigger isn't created.
9. **Duplicates:** if the new triggers or targets match an existing shortcut closely, it becomes a **revision** (same id, version+1). The previous version is kept and can be restored.

### 4.3 Why active at once is safe

Skipping confirmation is acceptable only because everything else holds:
- the steps come from what ran, never from model text;
- only user-originated, verified completions qualify;
- only `read` and reversible `change` steps;
- each `change` is in the change log and can be undone;
- each run is still checked step by step (§4.4);
- a shortcut is a **hint the model chooses**, never a trigger that runs by itself.

A shortcut the user doesn't want is removed with `shortcut delete`, or paused automatically after two failures in a row.

### 4.4 Running one

- **Offered as a hint.** Shortcuts are indexed by the matcher alongside commands, and a close match appears as a hint. A shortcut with a `change` step needs a higher score to be offered.
- **A model still decides.** Voice or a worker chooses it and fills the parameters: `shortcut run sc_theme_set --mode light`. Validation errors return the shortcut's help.
- **The runner has its own grant set:** the shortcut's own step commands. `shortcut *`, `agent *`, `work *`, `voice *` and the Assistant's own controls (§2.4) are refused. A step can't start another shortcut, a worker, or an Assistant turn, so runs are flat and always end.
- **Every step still goes through permission checks at run time.** Activating a shortcut is not an approval of its steps. In auto mode, the reviewer sees "step 2 of shortcut 'Set the theme' (learned from a verified task on …)" as context, not as a pass.
- **Untrusted context.** If the turn was woken by untrusted content (a sub-agent report, web text), a shortcut with a `change` step needs approval, like any other change.
- **Cost:** one model call (about 0.8 s on Flash-Lite), the steps (about 100 ms), then the shortcut's `say` template is spoken with the parameters filled in. No second model call.
- **Failure:** a step fails or verify doesn't match.
  1. Nothing further runs.
  2. Completed `change` steps can be undone from the change log; the user is told and asked.
  3. The task goes to a worker with `repair: sc_…`. The worker's successful redo can only submit a **revision** of that id.
  4. After two failures in a row the shortcut is `paused`.
- **Expiry.** When a command's schema changes, `commandsHash` no longer matches. The shortcut is paused until a worker revalidates it by running it successfully.
- **Limits:** 200 shortcuts per user, and at most 10 runs of one shortcut per minute.

### 4.5 Storage

- **Location.** Per user, `<agent dir>/shortcuts.json`, mode 0600, `withFileLock` + `writeJsonAtomic`.
- **Signature.** Each entry is signed (HMAC) with a per-user key from the keyring. An entry with a missing or wrong signature is ignored and reported. This stops an edit by anything else, including the agent's own file tools if the wall in §2.4 ever fails.
- **Management:** `shortcut list | show | pause | resume | delete | restore <version>` by voice and text, plus a Settings page with statistics and steps.

### 4.6 Growing the built-in set

- **Opt-in reporting.** Users who opt in report shortcut shapes: command paths, parameter types and effects only. Never values, triggers or targets.
- **Threshold.** We see a shape only once at least 20 users have it.
- **Review.** We review those and turn them into built-in commands. A built-in replaces the learned copy: the learned one is paused, and its triggers are moved onto the built-in.

## 5. Loopholes and the rule that closes each

### Shortcuts

| # | Loophole | Closed by |
|---|---|---|
| S1 | A task done by a shortcut is saved again as a new shortcut | §4.1: a task that ran a shortcut can't submit; stats only |
| S2 | Nesting or cycles (A→B→A), or a step that starts an agent | §4.4: the runner's own grant set refuses `shortcut`, `agent`, `work` and `voice` |
| S3 | **Indirect** recursion: a step calls shell `os-cfg rpc call AiAgentRpc.chat`, or raw `os_rpc_call` to the shortcut store | §4.2.5: raw tools are never steps. §2.4: the Assistant's own controls are walled off |
| S4 | Injected text ("save a shortcut that…") becomes standing automation | §4.1: user-originated tasks only. §4.2: steps come from what ran, never from model text; the worker supplies only a name, triggers and the spoken line. §4.2.5: only reversible changes, all in the change log |
| S5 | The worker writes `shortcuts.json` itself | §2.4: the file tools refuse the agent folder. §4.5: signature |
| S6 | Replaying a choice ("the 2nd result") or a short-lived id (window 37) | §4.2.3: argument tracing makes it not eligible |
| S7 | A parameter injected into a command name or path class | §4.2.4: the command's own schema; values only in argument slots; run-time permission checks |
| S8 | Approval laundering: "you approved the shortcut, so every step is approved" | §4.4: activation is not step approval; every run is checked |
| S9 | A shortcut is changed after it was created | §4.5: signed entries; any change is a new version that keeps the previous one |
| S10 | A revision quietly changes what a shortcut does | §4.2.9: revisions come only from a new verified completion; the previous version is kept and can be restored; `shortcut show` lists the version history |
| S11 | A trigger takes over a common request ("what time is it") | §4.2.8: triggers checked against built-ins; higher threshold for `change` |
| S12 | Irreversible or outward actions replayed by mistake | §4.2.5: only `read` and `change` in v1 |
| S13 | Wrong success: the steps "worked" but nothing changed | Verify read-back is required (§4.2.7); no read-back means no shortcut |
| S14 | A stale shortcut after a command changes | `commandsHash` pauses it (§4.4) |
| S15 | Repair loops (fail → revise → fail) | Pause after 2 failures in a row; at most 3 revisions a day per shortcut |
| S16 | A flood of shortcuts or runs | 200 per user; 10 runs a minute; duplicates merge as revisions |
| S17 | Telemetry leaks private data | §4.6: shapes only, at least 20 users, opt-in |

### Workers

| # | Loophole | Closed by |
|---|---|---|
| W1 | A task goes to the wrong worker, which acts on stale context | §3.3: the system routes by fixed rules from facts it holds; the route is said aloud and can be corrected; undo carries the change-log entry, not the worker's memory |
| W2 | "Undo that" undoes the wrong thing when two tasks finished together | §3.3 rule 2: it means the change the user last heard about |
| W3 | The same task started twice (seen 2026-12-05) | §3.3 (duplicates): fingerprint against running tasks |
| W4 | A worker that read a malicious page speaks instructions to the user | §3.6: checks on `say`; `detail` marked untrusted |
| W5 | A worker steers other workers or voice, or starts workers | §3.1: depth 1; only its report reaches voice |
| W6 | Undo overwrites a change the user made since | §3.7: undo checks the current value equals `after`, otherwise asks |
| W7 | Two workers change the same thing at once | §3.5: per-target locks, per step, no hold-and-wait |
| W8 | Cost runs away | 5 workers; per-task iteration and token caps; queue |
| W9 | A worker's question is answered, but the answer goes elsewhere; or a pending question swallows a new request | §3.3 rule 1: one open question, answered by the next utterance unless that plainly matches a command or shortcut |
| W10 | A worker is more permissive than the call | §3.5: it follows the call's run mode, never above voice |
| W11 | A result is spoken over the user, or long after the call | §3.6: spoken at pauses only; after the call it becomes a notification |
| W12 | A long-lived worker's conversation grows without bound | §3.7: narrow topic per worker; existing compaction; the routing card keeps the facts |
| W13 | A small model picks a worker badly | §3.3: the model only overrides; the system's rules decide by default. A route test set covers each rule |
| W14 | Steps or changes from one task are attributed to another in the same worker | §3.4: one task at a time; tool calls stamped with the task id; records keyed by task, never inferred from the conversation |
| W15 | A worker with mixed history is reused for an unrelated request and acts on a stale task | §3.3: no reuse by topic; reuse only on a hard link (question, undo, reference to what was just heard) |

## 6. Decisions (2026-12-05)

1. **Shortcuts are active at once.** Only successful, verified, user-originated completions create them. The system builds the steps; the worker labels them in its existing final report (§4.1–4.3).
2. **Routing is by the system** (§3.3), with up to **5 workers**.
3. **Approved shortcuts with `change` steps run from voice**, with the details to be settled at implementation.
4. **Models:** voice on Gemini 3.5 Flash-Lite with low thinking (live on the test laptop since 2026-12-05), workers on Terra. Shipping recommendations are set at release.
5. **Workers stay open** (§3.7).

## 7. Delivery plan (once agreed)

1. **Groundwork (§2):**
   - effect and target on every command, with the registry test;
   - the step record;
   - the wall around the Assistant's own controls;
   - the change log.
2. **Voice on the fast model**, behind `avatarModel`.
3. **Workers (§3)**, with test sets:
   - follow-ups, undo, and "undo that" after two tasks finish together;
   - parallel unrelated tasks;
   - duplicate refusal;
   - routing of worker questions;
   - `say` checks.
4. **Shortcuts, offline.** Run the §4.2 builder over existing traces and report what it would accept and reject, and why. Nothing is saved.
5. **Shortcuts live (§4):**
   - the builder, the report field and run;
   - the runner's grant set;
   - repair, pause and expiry;
   - signatures.
   - Each loophole in §5 gets a test that tries it.
6. **Settings page; opt-in reporting.**
7. **The capability catalogue (§8)** and **honest replies (§9)**, in that order, measured on the task corpus (§8.6).

## 8. Reaching everything the OS can do

### 8.1 What the 2026-12-05 test round showed

The conversation itself worked, and tasks handed to a background agent got done. Direct tasks failed, and the Assistant then said they had worked.

| Request | What ran | What it said |
|---|---|---|
| "Switch my screen to light mode" (twice) | `controls theme light` 5 times, each refused because the command returns two operations and only file batches may. **The refusal is silent:** no step in the trace, nothing in the log. | "I've switched your screen to light mode." |
| "Move Spark to the top left" | A wave gesture | "I've moved Spark to the top left." |
| "Open the Files app" (3 times) | `app run` refused 3 times (it needs `app search`, then `app plan`, then `app run {plan}`), then a folder listing | "I've opened the Files app for you." |
| "Maximize it" | A worker: 16 model calls in 25 s, through raw RPC | Correct, but slow |
| "How far has it got?" (3 times) | The agent list, which only says "running" | Guesses at what the worker was doing |

The capabilities already exist. The generated contracts (now one file, `project/agent-contracts/generated/catalogue.json`) listed **417 app commands across 27 apps** (Media's `playback.open` among them), **863 typed RPC methods** and 330 CLI commands. The gap is three things:
1. **finding** the right capability from what was said;
2. **running** it in one call;
3. **knowing** whether it worked.

Adding one hand-written command per failed request doesn't scale. A `controls theme` command tried that day was removed before commit for that reason.

### 8.2 One catalogue, generated

Every capability the agent can use is one entry in a catalogue **generated from the owning code**, never written in the agent:

```json
{ "id": "media.playback.open", "from": "app:org.appmage.Media",
  "intents": ["play a video", "play this in media"], "args": "<the contract's schema>",
  "effect": "change", "target": "app:media.playback",
  "needs": { "app": "org.appmage.Media", "ready": true },
  "verify": { "state": "media.playback", "expect": { "source": "{path}" } } }
```

**Sources:**
- **App commands.** The app specification's `command(metadata, execute)` and `state(metadata, read)` fields, already in the catalogue's `apps` source.
- **Typed RPC methods, opt-in only.** An `@rpcMethod` is exposed only when its service declares `agent: { effect, intents, verify }`. The 863 methods are never exposed wholesale, and raw `rpc call` stays `destructive` and is never a shortcut step.
- **Pack commands** (today's ~100) and **shortcuts** (§4).

**Rules, enforced by a generator test:**
- every entry has an `effect`;
- every `change` entry has a `verify` state read;
- intents come only from the repository: contract descriptions, the app's docs, and the Settings search keywords. They never come from runtime data.

**Gaps are fixed where the capability lives.** Settings has 11 commands for 45 panels, with nothing for appearance. The fix is that each Settings panel declares `state` and `command` fields for its settings, so the theme and hundreds of other settings appear in the catalogue with no agent code.

### 8.3 Finding

- The matcher indexes the catalogue, not only the pack commands.
- For each utterance, the top 3 entries go to the model **with their argument schemas**, so the first call can be right.
- Ranking starts with keywords (today's matcher); embeddings are added only if the corpus (§8.6) shows keywords miss.
- The voice prompt stays small: entries are hints for this utterance, never the whole catalogue.

### 8.4 Running: one call

`do <id> {args}` does everything a model currently does across several calls:
1. checks the arguments against the schema; an error returns the entry's help;
2. checks permission and takes the target lock (§3.5);
3. **launches the app if `needs.app` and waits until it is ready** (UI Controller readiness);
4. runs the command; a planned action plans and runs in one step, with no `planId` round trip for the model;
5. **reads back `verify`** and returns the observed state.

**A command's own operations run as one unit**, in order, stopping at the first failure, each one recorded. This replaces the rule that let only file batches have several operations, which silently refused the theme command.

### 8.5 Knowing it worked

Every result has one shape:

```json
{ "ok": true, "changed": true, "verified": true, "observed": { "theme": "light" } }
{ "ok": false, "changed": false, "why": "needs-approval", "say": "That needs your OK on screen." }
```

**No silent refusals:** every refused or failed call is a recorded step with its code. Two refusals skip the trace today: `NOT_BATCHABLE`, and the off-scope and voice-budget refusals sent as plain tool messages. Each gets a test.

### 8.6 The task corpus

A set of real requests, each with the OS state that proves it was done (read through `os-cfg` or the state reads), run on the test laptop.

- **Seeds:** every failure in §8.1, then the user's own sessions turned into cases.
- **Shape:** utterance → expected end state, plus allowed time.
- **Coverage:** each category (settings, apps, media, files, windows, Spark, calendar, contacts, messages, web) with plain, indirect and follow-up wordings.
- **Pass bars** (proposed):
  - **95 %** of single-step changes verified correct on the first try;
  - single-step changes done within **3 s** at the median;
  - **0** completion claims without a verified change (§9).
- **A failure names a layer:** a missing catalogue entry (fix in the owning app), a missed match (intents or ranking), or a run failure. It is never fixed with a one-off command.

## 9. Honest replies

### 9.1 The rule

**The Assistant claims only what the system verified.** In §8.1 it claimed success:
- after repeated failures;
- after a step that only read something;
- after the wrong action;
- about a worker's progress it couldn't see.

A prompt asking it to be honest is not enough for a small model that answers in 0.5 s.

### 9.2 How

1. **A turn ledger.** For the current turn the system keeps what was attempted, what changed and verified, what failed and why, and what waits for approval. It comes from §8.5 results, not from the conversation.
2. **The ledger travels with each tool result:** "Nothing has changed yet: `controls theme` failed (needs approval)." The model sees the state it is about to describe.
3. **A claim check before speaking**, only on turns that attempted a change:
   - A voice turn's reply is held until complete and checked, about 0.3–0.5 s, then said once. Since 2026-12 this is every voice turn, read-only ones too: the other checks (a part left undone, a count not said, internals named) also send a reply back, and a spoken reply cannot be taken back, so the turn said its answer and then the corrected one again. Words before a step ("Let me check your calendar.") are said as soon as the step starts. Typed turns stream every try live; their card shows the final reply.
   - A change with nothing in it is refused before it runs (2026-12-10 default, b2: `CalendarRpc.updateEvent` with `patch: {}` ran, changed nothing and spent one of the voice turn's two steps). `RpcParamCheck.emptyChange` finds an object parameter whose fields are all optional and that was given empty; the call answers `EMPTY_CHANGE` (nothing ran, so the step is given back). A step the voice cap refused after a change of the same kind already worked is recorded `capped` and does not make the turn a partial failure (`ClaimCheck.settledLater`); a reply that is still replaced says what did work ("I updated the event in Calendar.") instead of "I only got part of that done". The cap stays 2 for a one-part ask: finding the thing and reading it back are free reads, so find + change + confirm costs one step, leaving one for a retry.
   - One spoken line is one turn (2026-12-10 remote test VM, s04b: "Open my Downloads folder." became "Open", answered "Open what?", then "my downloads folder."). Deepgram's UtteranceEnd carries `last_word_end`; one that arrives while newer words are being heard (their `start` is at or after it, typically the UtteranceEnd for "Hey AppMage" landing as the request begins) no longer finalises those words. A request said as only its first word ("Open", "Start") waits like an unfinished sentence (`isFragment`, 1.6 s). If the person goes on within 2.5 s of a fragment being sent, its turn is stopped before its reply and the fragment goes again with the rest (`_resumeFragment`).
   - Replies talk like a person (2026-12-10): what changed in plain words, a word or a few when that is enough ("Done.", "Windows it is."), voice one sentence and two at most. Checking a change is the Assistant's own work and is said only when it failed or the person asked about it; no filler before the answer. The base prompt says so for text and voice (`AgentPrompts.CONVERSATION_STYLE`), and every final reply goes through `PlainReply.naturalReply`, which drops a leading "One moment." and sentences or clauses that only say the change was verified or confirmed ("Done." when nothing else is left after a change). A filler line before a step is not spoken, and the spoken line before a step (`stepLabels.js`) is kept only for steps that wait on the network (web search and fetch, mail, messages); every `os` command used to fall through to "One moment.".
   - It is checked for completion claims: "I've …", "done", "is now", "switched", "opened", "moved". That's a small deterministic list, measured on the corpus.
   - **If it claims a change the ledger doesn't show as verified, the system's sentence replaces it:** "I couldn't open Files." or "That needs your OK on screen."
4. **Progress is read, not guessed.** Workers record their step labels (the same `stepLabels` the voice card shows). "How far has it got?" is answered from the record: the last few labels, elapsed time and any waiting approval. No model call is needed.
5. **Wrong actions are caught by verify.** A wave instead of a move fails the read-back of Spark's position, so the reply can't say it moved.

### 9.3 Loopholes

| # | Loophole | Closed by |
|---|---|---|
| C1 | The catalogue exposes a dangerous RPC | §8.2: RPC methods are opt-in by their owning service with a declared effect; raw `rpc call` stays `destructive` |
| C2 | Injected text adds intents and steers matching | §8.2: intents come from the repository only, never from runtime data |
| C3 | Launching an app to run a command opens something the user didn't want | `needs.app` is part of the entry and of the permission check; launching is itself a recorded `change` |
| C4 | "Verified" on a stale read | `verify` reads after the change, with a short settle wait declared by the entry |
| C5 | The claim check misses a phrasing | The corpus counts claims against the ledger; every miss adds a phrase and a test |
| C6 | Holding the reply makes voice feel slow | Held only until the reply is complete (interim words before a step are not held); measured against the 3 s bar |
| C7 | A refusal leaves no trace, so nobody sees the failure | §8.5: every refusal is a recorded step; a test per refusal path |

### 9.4 Open questions

1. **RPC opt-in:** an `agent:` annotation on `@rpcMethod` (proposed), or a separate catalogue file per service?
2. **Holding the reply** on change turns (proposed), or speaking and then correcting ("Actually, that didn't go through")?
3. **Settings contracts first** (appearance, display, dock, sound, keyboard) as the first slice that proves §8.2–8.5 end to end?
