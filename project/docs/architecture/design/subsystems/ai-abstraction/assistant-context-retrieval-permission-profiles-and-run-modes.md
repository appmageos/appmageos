---
schemaVersion: 1
id: architecture/design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes
title: Assistant context retrieval, permission profiles and run modes
description: Proposal — retrieve the relevant os-cfg commands and guides for each message, per-thread permission profiles with glob allow/deny lists (commands, files, browser), and assisted vs auto run modes.
guide: architecture
version: 0.3.0
created: 2026-12-02T21:05:17.029Z
updated: 2026-12-04T00:30:00.000Z
tags: [assistant, permissions, retrieval]
last_updated: 2026-12-25
maturity: planned
---
# Assistant context retrieval, permission profiles and run modes

Status: **design agreed 2026-12-03** (was proposal), recorded 2026-12-03; not
implemented.
Current behaviour: [Tools and permissions](../../../../ai-agent/tools-and-permissions.md).

## Why (observed 2026-12-03, test laptop, OpenAI gpt-6.1-terra)

"Switch my desktop to light mode with a teal accent" succeeded, but took 11 tool
actions, 4 approval prompts and about 2 minutes: the Assistant read OS source files
(`ThemeRpc.js`, the Settings panel) through the shell to learn how appearance is
stored, then called `OSConfigurationRpc.getSettings` / `saveSettings`. `os_discover`
could have found the same contract, but the model did not reach for it. A disk/memory
question took 10 actions. The work is correct; the path is slow and noisy.

## 1. Context retrieval per message

`os-cfg` and the generated agent contracts (`project/agent-contracts/generated/`,
routed guides in `project/docs/ai-agent/manifest.json`) already describe every
command, RPC and app control. Instead of waiting for the model to search:

- Index commands, RPC methods (description + schema summary), app semantic
  commands and guide sections as embeddings, built at contract-generation time
  and shipped with the image (no network needed; the local AI engine embeds).
- On each user message, retrieve the top matches (hybrid: vector + keyword on
  names) and inject a short "relevant OS operations" block — names, one-line
  descriptions, argument shapes — within a fixed token budget.
- The model still calls `os_discover` for full detail; retrieval only puts the
  right starting points in front of it.
- Measure: actions and wall time per task on a fixed task set (the two tasks
  above first); retrieval must cut both without lowering success.

**Superseded (2026-12-05).** The earlier retriever (`ContractRetriever`: a
keyword plus on-device embedding index over the contract shards, a per-turn block, and
`os_discover contract_search`) is removed. The lookup now comes from the agent catalogue,
the same search the model runs with `find`: see
[Agent capability catalogue and full coverage](agent-capability-catalogue-and-full-coverage.md) §4.1 and §5.2.
`AiAgentRpc.searchOperations` runs that search too. The on-device embedder remains for
conversation memory.

## 2. Permission profiles per thread

A profile is chosen per conversation thread (default profile in Settings; a thread
can switch). It contains ordered **allow** and **deny** rules, written as globs:

| Rule kind | Matches | Example |
| --- | --- | --- |
| command | the shell command line (argv joined) | allow `df *`, `ps *`, `os-cfg * get*`; deny `rm -rf *`, `sudo *` |
| file read / write | absolute paths, `~` expanded | allow write `~/Documents/**`; deny `~/.ssh/**` |
| rpc | `Service.method` | allow `OSConfigurationRpc.get*`; deny `*Rpc.delete*` |
| browser | URL / origin for browser use | allow `https://*.appmage.online/**`; deny `*://*/checkout*` |
| app control | `appId:command` | allow `org.appmage.Settings:*` |

- Evaluation: the hard exclusion list first (never overridable), then deny, then
  allow; anything unmatched falls back to the mode's default (below).
- Deny always wins over allow at the same level; most specific glob wins otherwise.
- Every decision is logged with the rule that matched, so a user can see why
  something ran without asking.
- Profiles are data (JSON in the user's config), editable in Settings and by
  `os-cfg`, with built-ins: *Read-only*, *Everyday* (reads free, writes in home ask),
  *Developer*.

## 3. Run modes: assisted and auto

- **Assisted** (today's behaviour): anything not explicitly allowed asks the user
  (Approve once / Always allow / Deny).
- **Auto**: like Claude Code's auto mode — actions run without prompts unless a deny
  rule or the hard exclusions match, or a safety classifier judges the action risky
  or outside what the user asked (destructive, irreversible, outward-facing, touches
  secrets). Those still stop and ask. Auto never bypasses polkit, keyring or other
  human gates.
- The mode is per thread and visible in the thread header; switching to auto is an
  explicit user action, never something the Assistant can do itself.
- Read/write pairs on the same target (e.g. read a setting, then save it) count as
  one approval in assisted mode.

## 4. Where profiles live and what the default allows

Requirements (2026-12-03):

- Profiles are created and edited in **Agent settings**; one is marked default.
  A thread uses the default unless the user picks another in the thread header.
  A thread takes a copy, so later edits to the template do not change
  running threads.
- **Storage of those copies.** Each distinct copy is stored once in
  `thread-permissions/.profiles/<sha256>.json`; a thread's file holds only its
  overrides and a reference. Before, every thread file held the whole profile
  (about 29 KB), 397 MB on a test laptop for 15k mostly probe threads. Files in the
  old layout are compacted once per user, 60 s after start (marker
  `.compacted-v1`); both layouts are read.
- **Conversations are never trimmed.** Deleting conversations leaves free pages
  in `threads.db`. Once no turn is running after the compaction, the service
  runs `VACUUM` (or `incremental_vacuum` with `auto_vacuum=INCREMENTAL`) when free
  pages are at least 32 MiB and a quarter of the file, and the disk has room for
  a copy. It is otherwise a no-op, so it runs about once after a large cleanup
  (`just assistant-probe-cleanup`). Probe runs delete their own threads.
- The built-in **Default** profile is derived from each operation's declared risk
  class, not a hand-kept list:
  - reads and status: allowed;
  - local changes in the user's own scope: allowed or asked by kind;
  - outward actions (send email or messages, publish, call, purchase): ask in assisted
    mode; in auto mode the reviewer may allow one only when the user's own message
    named both what to send and to whom (decision 2026-12-03);
  - privileged (anything that needs sudo, `appmage-rootctl`, polkit): always gated by
    the system's own polkit prompt, which no profile or mode can bypass;
  - destructive (delete, wipe, format): always ask.
- Command rules are globs over the command line and are enforced where commands
  run, not only in the prompt.

**As built (2026-12-03).** The code is in `system-ui-server/src/server/ai/permissions/`:

- `PermissionProfiles.js`: rule kinds, the built-in profiles (Default, Read-only,
  Developer), `normalizeProfile` and `matchRules`. A class default can never allow
  outward or destructive work, and `checkRuleExamples` keeps the built-ins honest.
  Command rules match each parsed simple command. An allow rule never matches when
  the command has command substitution, a file redirection, a wrapper (`sudo`,
  `env`, `xargs` with arguments), or an interpreter with inline code. Path
  arguments are also checked against the profile's file ask/deny rules.
- `PermissionProfileStore.js` keeps `~/.config/appmage/ai-agent/permission-profiles.json`
  (own profiles plus the default id). Built-ins can't be edited. Saving bumps
  `version`.
- `ThreadPermissionStore.getProfileState/setProfileState` keeps each thread's copy
  (`sourceId`, `sourceVersion`), its mode and the auto-fallback flag.
  `AIAgentService.resolvePermissionPolicy` copies the default profile into a thread
  the first time it is used.
- `PermissionEngine.decidePermission` applies the order in §2–4 and then the mode:
  - Locked turns every ask into a refusal.
  - Auto sends asks that came from a class or category default to the reviewer.
    Ask rules, saved rules, the privileged/sensitive gates and destructive work
    still ask.
- `AutoModeReviewer.js` is one JSON-mode call to the reviewer model. That model is
  `autoReviewer` in AI settings, chosen in a window only, or the thread's own model,
  which a program may set. It sees user messages
  (with the retrieval block stripped) and tool calls only.
  - Outward work is allowed only when `named_payload_and_destination` is true.
  - A failure or a 20 s timeout asks the user.
  - OpenAI's JSON mode refuses input that doesn't contain the word "json", so the
    transcript ends with that instruction (found live).
- The tool loop logs every decision and attaches `permission` (decision, source,
  rule, reason) to tool activity and approvals. The timeline shows it as **Why**.
  - A reviewer block goes back to the agent as the tool's result.
  - After 3 blocks in a row or 20 in total, the thread falls back to asking. The
    fallback is persisted until the user picks Auto again.
- The agent can't change its own access:
  - `AgentToolExclusions.checkAgentSelfPath` refuses writes to the AI settings, the
    profile and thread-permission files, and `os-cfg agent profiles|thread` mutations
    run from the shell.
  - The permission RPCs are `sensitive`, so they always ask.
- The UI is the header bar `AgentPermissionBar.js` (profile, "Profile changed —
  update?", mode, the "Auto paused" badge) and Settings → AI Agent → Permissions
  (`PermissionProfilesEditor.js`, plus the reviewer model).
- CLI: `os-cfg agent profiles …` and `os-cfg agent thread …`.
- Not yet: enforcing command and network rules inside a sandbox, and
  timed approvals. Until then, rules are enforced at the tool loop.
- Live, test laptop, gpt-6.1-terra:
  - `df -h /` ran under Default's `df *` rule.
  - In Auto, `touch ~/file` ran on the reviewer's allow.
  - Locked refused `touch`, and Read-only refused `write_file`.
  - A Settings duplicate → edit → save round trip reached the store (v2, new rule).

### Everyday controls (2026-12-04)

Default and Developer allow, without asking, the everyday controls a user asks for directly:
screenshot, screen recording start/stop, system controls (volume, brightness, mic), Bluetooth
power, category volume, next wallpaper, Do Not Disturb, dismissing a notification
(`EVERYDAY_RPCS` in `PermissionProfiles.js`). Each is an `rpc` allow rule plus the same call as
an `os-cfg rpc call <method>` command, so the generic path (os_discover, then os_rpc_call or
os-cfg) runs them; there are no dedicated tools per action. Wi-Fi power is left out (it can cut
the Assistant off). A conversation's copy of a built-in profile gains rules the built-in ships
later (`withCurrentBuiltInRules`); its own remembered or changed rules win.

Contract search matches words (`src/core/contract-search.js`, used by `os-cfg contracts search`
and by os_discover when the hybrid index is unavailable): stems join word forms (record,
recording, recorder), camelCase ids split, a few everyday synonyms (voice -> microphone, webcam
-> camera), entries matching more of the query rank first. Even with the hybrid index (BM25 +
on-device vectors; active on a test laptop with all-MiniLM) a description that never says
what the user says ranks low ("microphone" missed Studio capture), so contract descriptions use
the user's words: Studio capture says "webcam", "microphone (voice)" and "sound only". Sound-only takes (`video: "none"`) skip the black-frame
check and become audio assets. `command -v` and `type` are reads, like `which`.

Studio capture start/stop (voice, screen, window or webcam takes; os-cfg `studio capture`) is
an everyday control too (user: "screen and voice recording both"). `sed -n` is a read when every
script is addresses with print-only commands (p, =, l, q); `-i`, s///, w, e, r or a script file
are not. Bare `head`, `tail` and `wc` (after a pipe) are reads.

"Change my background" (`WallpaperRpc.changeDesktopWallpaper`, `WallpaperService.changeDesktopNow`)
changes the picture whatever the desktop is set to: a rotating desktop rotates; a fixed one gets
one new picture from its source (the default online collection) and stays fixed. It returns
`{changed, picture, reason}`. It used to rotate only a rotating desktop and return the same
cache URL either way, so the Assistant could not tell nothing had changed and went on to the
privileged settings call.

Voice turns: os_discover lookups, check_permission and read-only RPCs (risk class read) do not
use the two direct tool calls a voice turn has, so "change my background" is a lookup, a read
and one action, with no sub-agent. A voice turn runs its RPC calls through the
connection of the client that started the session; a later start from a live client replaces a
closed one, and simulated utterances take the same path as real speech. A pending approval is
spoken as one short sentence; what it asks for is on the card.

## 5. Timed approvals

In auto mode, an approval can carry a countdown. When it runs out, the request is
**denied**, recorded as "no response" (not as a user deny), and the agent carries
on without that action.

- Expiry only ever denies, so it is safe for any request; the question it answers is
  whether the *task* can proceed, not whether the action is safe.
- The **agent** marks each request `optional` (may expire; it continues without it)
  or `required` (no countdown; the run pauses and notifies the user). It can never
  make a request approve itself.
- The **harness** sets the countdown length from the risk class (longer for outward
  and privileged actions), adjustable per profile.
- Polkit and password prompts are system dialogs and are never timed by us.
- At the end of the run the Assistant lists what it skipped, with one action to do
  those now.

**As built (2026-12-03).** See
[Assistant approval router](../../../specs/assistant-approval-router.md), "Timed
requests".

- The mark is an `approval` argument on every tool that can ask.
- Requests are timed only in auto mode, and only when marked optional.
- The countdowns come from the profile's `approvalTimeouts`.
- Expiry resumes the turn with a "no response" skip, which is not a user deny.
- The end-of-run list of skipped actions has "Do these now".

## 6. Confinement

The design: each agent command runs in a sandboxed transient systemd unit
(mount namespace with read-only/read-write paths from the profile's file globs,
network on/off, no new privileges), possibly with Landlock as Codex does on Linux;
Codex and Claude Code are researched before this is designed.

## 8. Decisions from the research (2026-12-03)

Research: [Agent permissions, auto mode and sub-agents](../../../research/agent-permissions-auto-mode-and-subagents-research.md).

- **Command rules** are written as globs but matched against **parsed simple
  commands, token by token**:
  - every part of `a && b | c` must be allowed;
  - substitutions, redirections, interpreters (`sh -c`, `python -c`) and exec
    wrappers can never be allowed by a prefix rule;
  - built-in rules ship with `match`/`not_match` examples that run as tests.
- **Evaluation:** hard exclusions → deny → ask → allow → the mode's default; deny
  always wins; a one-off approval grants that action only and does not widen the
  profile.
- **Modes:**
  - **Assisted:** unmatched → ask.
  - **Auto:** unmatched → a reviewer model that sees only the user's messages and
    the agent's tool calls, never tool output or the agent's prose, so injected web
    or file content can't argue for itself. It scores risk and user authorization,
    and a block returns to the agent as a tool result. After 3 consecutive or 20
    total blocks the thread falls back to asking.
  - **Locked**, for unattended runs: unmatched → deny.
- **Outward actions** (email, messages, publishing, calls, purchases): assisted asks;
  auto allows only when the user's own message named both the payload and the
  destination, otherwise asks. Privileged work only through polkit, in every mode.
- **Enforcement:** each agent shell command runs in `bwrap` (plus Landlock) inside a
  `systemd-run --user` scope:
  - file access from the profile's file rules;
  - the agent's own config, credentials, `~/.ssh` and keyrings never writable;
  - network through a domain-checking proxy;
  - no sudo inside.

## 9. Sub-agents

A thread can run background agents, which matters most for voice: "look into my
disk usage and tell me later" must not block the conversation.

- Tools for the parent:
  - `spawn_agent`: task, role or model, thinking level, profile, tools and skills;
  - `send_message`: delivered without starting a turn;
  - `followup_task`: starts a turn if the agent is idle;
  - `wait_agents`: mailbox updates; ends early when the user speaks;
  - `list_agents`, `interrupt_agent`, `stop_agent`, `resume_agent`, `close_agent`;
  - `update_agent`: change model, thinking level or scope while it runs.
- A sub-agent can send progress, questions and results to its parent at any time;
  the parent can message it while it runs. See *Events and messaging* below.
- Its permissions are always a **subset** of the parent thread's profile. It can be
  narrowed and never widened, and it cannot switch to auto by itself.
- Its approval requests go to the **root thread**, labelled with which agent asked,
  and from there to every approval channel.
- State is stored with the thread, so sub-agents survive a restart and can be
  resumed; concurrency and depth are limited; closing a thread stops its agents.
- **Voice mode delegates multi-step work to sub-agents**. The voice agent's job is the conversation; it stays responsive and
  never goes silent while a tool chain runs.
  - It answers directly when a request needs at most one quick tool call
    (a fact, a setting, opening an app).
  - It spawns a sub-agent when a request needs several steps, could take more than
    a few seconds, or may need an approval. Then it says what it started
    ("I'm looking into that, I'll tell you when it's done") and carries on talking.
  - The sub-agent inherits the voice thread's profile (narrowed if useful) and runs
    on the thread's default or a task-suited model.
  - When the result arrives, the voice agent speaks a short summary and offers
    details on screen. Questions from the sub-agent are asked out loud.
  - The user can ask "what are you working on?", "stop that" or "change it to …",
    which map to `list_agents`, `stop_agent` and `send_message`/`update_agent`.
  - This is a rule in the voice agent's instructions, backed by its tool set: voice
    turns get the sub-agent tools and a small direct-tool budget, so long chains go
    to a sub-agent by construction.

### Events and messaging

Communication is two-way, always through a durable per-agent **mailbox**, never by
calling into a running loop.

**Child → parent events:**

| Event | Wakes the parent? |
| --- | --- |
| `started` | no |
| `progress` (short status, optional percent) | no; shown live in the thread's sub-agent list |
| `message` (free text, e.g. a finding) | only if the child marks it `urgent` |
| `question` (the child needs an answer to continue) | yes |
| `approval_needed` | goes to the approval router (section 10); the parent is told, not asked |
| `result` (final report and artifacts) | yes |
| `failed`, `stopped` | yes |

"Wakes" means: if the parent is idle, the event starts a parent turn, so it can
answer, follow up, or tell the user (spoken in voice). If the parent is mid-turn,
the event is delivered at its next model boundary, as Codex does.

**Parent → child:**
- `send_message`: delivered at the child's next model boundary; no new turn if idle;
- `followup_task`: starts a turn if idle;
- `interrupt_agent`: stops the current step now and delivers the message;
- `update_agent`: model, thinking level, scope; applies from the next step.

**Guarantees:**
- Every event has a per-agent sequence number. Delivery is at least once with
  de-duplication by sequence, so nothing is lost when a turn is interrupted or the
  session server restarts; events are persisted with the thread.
- A message to a **stopped** agent resumes it.
- A message to a **closed** agent is refused with an error, so the parent knows to
  `resume_agent` (from saved state) or spawn a new one.
- If the **parent thread is closed or deleted**, its sub-agents are stopped; the
  final events of a closed one stay in the thread history.
- A **deleted** thread takes no more rows: its id is kept in `deleted_threads` of `threads.db`, and a database
  trigger on every conversation table refuses the insert (`THREAD_DELETED`), for every writer and after a
  restart. Only the fixed names (`FIXED_CONVERSATIONS`, such as the Voice conversation) start anew, with the
  person's next call or message (`AIAgentService.startAgain`). A voice session joins its thread through `core/voice/callConversation.js`, so deleting
  the thread ends the call. A new table that holds a conversation's content is added to `CONVERSATION_TABLES`.
- **A yes for one conversation ends with it.** Deleting or clearing a thread calls `AgentToolLoop.forgetApprovals`,
  the one place that empties every store of approvals kept by thread; `tests/deleted-stays-deleted.test.js` finds a
  new `Map` in those classes by itself. The person's own automations of a deleted thread go on in their own:
  permissions are copied before the automation is stored there, without the allow rules its profile doesn't have
  (`withoutOwnYeses`). A copy that fails, or a permission file that can't be read, pauses the automation and says so.
  When the store can't delete, the automations are put back.
- Sub-agents of the same parent can't message each other directly in v1: the
  parent relays. This keeps every exchange visible and inside the parent's
  permissions.
- Event contents from a child are **untrusted input** to the parent, like tool
  output: they can't authorise actions or widen permissions, and the auto-mode
  reviewer never treats them as user messages.

**As built (2026-12-03).** See the spec
[Assistant sub-agents](../../../specs/assistant-sub-agents.md).

- Sub-agents are hidden `subagent-<id>` threads on the run queue.
- Mailboxes are durable, in `subagents.json`, with at-least-once delivery keyed by
  sequence number.
- Scope is narrowed by `SubAgentScope`.
- Approvals carry `rootThreadId` and `subAgentPath`.
- Voice turns have a direct-tool budget of 2 and speak results through
  `deliverBackgroundEvents`.

## 10. Approval delivery

An approval is a durable request carrying:
- id, thread, sub-agent path, action, risk, the rule that matched;
- `optional`/`required`, and the expiry.

An approval router sends it to every enabled channel: the thread card and a desktop
notification now; a companion app and messaging such as WhatsApp later. The first
authenticated answer wins, and every channel shows the outcome. Voice mode stops
refusing approval-gated actions: they go to the screen and notification channels
instead.

## 12. Thread run queue and wake sources

Found in the code on 2026-12-03 (`AIAgentService.converse`, `AgentTriggerRunner`,
`AgentPermissionService`):
- **No per-thread queue.** `converse()` never checks for a running turn, so a typed
  message, a trigger and a job completion can run concurrent turns on one thread.
  They interleave history, and Stop cancels only the newest.
- **Pending approvals live in memory** and are lost on restart (since the durable run queue a restart asks again; see "As built" below).
- **The trigger runner starts lazily**, on the next Assistant use, so after a reboot
  no trigger fires until someone talks to the Assistant.

The design:
- **One run loop per thread** owns the thread. Everything that can make the agent act
  is a typed, durable **inbox item** in SQLite with the thread, processed one turn at
  a time:
  - a user message (typed or voice);
  - an approval answer;
  - a sub-agent event;
  - a job or skill completion;
  - a trigger firing;
  - a monitor match.
- **Steering:** a user message or a waking event that arrives mid-turn is delivered
  at the next model boundary of the running turn, not queued behind it (as Codex
  does). It goes into the queue only when the thread is idle, or when the running
  turn is a different kind (e.g. a voice turn).
- **Priority:** user input > approval answers > sub-agent questions and results >
  job completions > triggers and monitors. Repeated items of one kind (e.g. a monitor
  that matched five times) are coalesced into one with a count.
- **Restart:** queued items and pending approvals are restored. A turn that was
  mid-way when the process died is marked interrupted and its tool-call pairs closed
  with an "interrupted" result, so the history stays valid. The thread resumes with
  the next queued item.
- **Stop** stops the running turn and leaves the queue intact. "Stop all" also clears
  the thread's queue and stops its sub-agents.
- **Wake sources start with the session** (the trigger runner starts when the session
  server starts, not on first Assistant use) and add **monitors**: a long-running
  command, journal unit or log file streamed line by line, waking the agent on a
  pattern match, with a rate limit and a timeout. A monitor is a trigger kind, so it
  is persisted and listed the same way.

**As built (2026-12-04).** Verified live on a test laptop.

- `ThreadRunQueue` runs one item at a time per thread, in priority order, with coalescing.
  Every wake source goes through it: user messages, approval answers, sub-agent events,
  job completions, triggers and monitor matches. Durable items are rows in the thread
  store's `thread_inbox` table until they have run.
- **Turn progress** (`ai/runs/TurnProgress.js`). A turn stores only its final reply,
  so the history never holds an unanswered tool call. While a turn runs, its steps and
  the approval it waits on are kept in the `turn_progress` table. The row is removed
  when the turn ends.
- **Restart.** The inbox is restored when the session server starts, not on the next
  message (`startWakeSources`).
  - A turn that was cut off gets an assistant note listing the steps that had run.
    A step that was still running is marked `interrupted` ("it may or may not have
    finished").
  - A turn that was waiting on an approval is continued: a wake-up item (`wakeKind:
    "approval"`, drawn as "Continuing after the Assistant restarted") tells the model
    what already ran, and it asks again, so the user gets a fresh card instead of a
    dead one. Verified live: `ls` ran, the session server restarted at the `rm`
    approval, the note listed `ls`, a new `rm` card appeared, and approving it did not
    re-run `ls`.
  - A queued sub-agent wake re-reads the sub-agents' undelivered events instead of
    replaying its placeholder text.
  - Pending approvals are not stored as live objects: the approval is asked again
    with the current policy, which is never staler than the stored one would be.
- **Stop** (button with an empty box, or Escape) stops the turn. Queued items stay,
  and a steer the turn had not received yet runs as the next turn.
- **Stop all** (the octagon button beside Send while a turn runs) also drops queued
  items and undelivered steers, stops the thread's running sub-agents
  (`SubAgentManager.stopThread`; they stay listed and can be resumed) and ends its
  background terminal jobs.
- **Enter never stops a turn.** While a turn runs, Enter or Send with text joins it
  (steering). Send becomes Stop only when the box is empty.

**As built (2026-12-03).** See the spec
[Assistant wake sources and monitors](../../../specs/assistant-wake-sources-and-monitors.md).

- The trigger runner starts from `initialize` as the session's owner.
- Firings are queued with coalesce keys.
- Monitors are a trigger kind:
  - command and file-tail sources run in the thread's sandbox;
  - journal sources run read-only, outside it.
- Each monitor has a rate limit and a timeout. A source that can't start, or that
  ends, disables the trigger with a reason.

## 13. Steering

Steering is the user redirecting work that is already running ("actually use the
other folder", "also check the logs", "skip that part") without starting over.
Found on 2026-12-03:
- there is no steering path at all;
- a voice barge-in aborts the whole turn, so "also include X" kills the work;
- running tools never receive the abort signal;
- the history records the full spoken reply even when the user cut it off.

**Where a steer lands:**
- **Between steps** (the normal case): the steer is added to the running turn as a
  user message right after the current tool call returns, before the next model
  call. The agent continues with the new instruction and everything it has already
  done (Claude Code and Codex behave this way).
- **While the model is writing a text reply:** the stream is cut and the step is
  re-run with the steer appended, since the half-written answer is likely obsolete.
  A stream that is producing tool calls finishes them first.
- **While a long tool runs:** the steer waits for the tool, and the thread shows
  "applies after the current step (command running 40 s) · Interrupt now".
  *Interrupt now* cancels the tool if it is interruptible and delivers the steer
  immediately.
- **While waiting for an approval:** the steer is delivered at once. The pending
  approval stays open, and the agent may withdraw or change it in light of the steer.
- **When idle:** a steer is simply the next message.
- Several steers before the next boundary are delivered together, in order.

**As built: steering during an approval (2026-12-04, verified live on a test laptop).** A
message written while the turn waits on an approval card resumes that turn at once.
The waiting call gets the result "not run yet: the user wrote first; request it again
if still needed, changed if the message says so", recorded with the outcome
`withdrawn` (not a denial, and not "no response in time"). The message is then
delivered as a steer. The card closes and its request is closed as `interrupted` in
the approval router. The model then asks again (a new card), asks for something
different, or drops the action. This covers plain approvals and up-front plan cards
(`request_permissions`, whose reservation is released). Live: "run ls, then rm the
file" paused on the rm card; "Actually, don't delete it, just tell me its size" got
"The file is 11 bytes. I did not delete it." with the file intact. Voice utterances
and wake-ups never take over an approval.

**Voice:**
- Barge-in stops **speech only**. The utterance becomes a steer to the running voice
  turn; sub-agents keep working.
- Only an explicit "stop", "cancel that" or "never mind" stops the turn. A short
  classifier on the utterance decides between steer, stop and a new unrelated
  request; a new request runs while the earlier work continues in its sub-agent.
- The history keeps only what was actually played: the assistant message is cut at
  the playback position and marked interrupted, so the model knows what the user
  heard.

**As built: voice (2026-12-04, verified live on a test laptop).** `CustomRealtimeVoiceEngine`:
- A barge-in (speech start or words while the Assistant talks) calls `stopSpeaking()`.
  It closes the current speech stream only, and the turn keeps working. Speech is split
  into segments (`_openSpeech`/`_closeSpeech`), so a turn can speak again later.
- When the utterance is final:
  - an explicit stop ("stop", "okay stop", "cancel that", "never mind", "forget it":
    `isStopUtterance`) ends the turn;
  - otherwise, while the turn's loop is running, it becomes a steer
    (`AIAgentService.steerVoice`) and a new speech segment speaks the answer to it;
  - when the loop has already finished (only playback is left), it is the next turn.
- A barge-in with no words (a cough, a noise) pauses speech for 2.5 s, then speaking
  resumes for the rest of the answer.
- Voice never steers into an approval wait. The approval is on screen only, and a
  voice utterance then runs as the next turn.
- For automated checks there is `RealtimeAiRpc.simulateUtterance {text, bargeIn}`. It
  says text into the running session as if spoken. It has the authority of typing into
  the session's own conversation and never answers approvals.
- Live: during `find /usr -type f | wc -l` the utterance "Also tell me what two plus
  two is" joined the turn, stored as a `steered` message, and the reply gave both
  answers. "okay stop" while it spoke ended the turn.
- **Steering a sub-agent.** The main agent uses `send_message`/`interrupt_agent`. The user
  writes to one from its row in the sub-agents panel (message button, inline box,
  `AiAgentRpc.controlSubAgent {action: "message"}`). A running sub-agent gets it at its
  next step, an idle or stopped one starts again with it; either way it is labelled
  "[Message from the user]", not from the parent.
- **Which steps can be cut off.** `AgentToolLoop.isInterruptibleTool`: commands (their whole
  process tree is killed), reads, searches, waits and web fetches stop at once and are shown
  as interrupted. Any other step changes something, so it is never left half-done: an
  interrupt lets it finish and says so (`finishedDespiteInterrupt`). If it is still running
  15 s later, it is reported as "outcome unknown" and the model checks the effect before
  repeating it. A step that runs after its approval can be interrupted the same way. The
  running-step bar above the composer (`AgentRunningStep`, shown after 2 s) gives the step,
  its time, "a message now applies after this step", and Interrupt now for interruptible
  steps. Live (test laptop, 2026-12-04): an approved `sleep 45` was cut off from the bar after 3 s.
- **What was heard.** Audio is produced faster than it plays, so a barge-in often comes
  after the turn has ended. On any user speech start the engine estimates how much of
  the last reply had played (`heardPrefix`, about 14 characters a second, cut back to a
  word boundary). If the utterance then starts a new turn, a hidden note (`harnessNote`,
  `voiceCut`) is stored before it, telling the model what the user heard and that the
  rest was not heard. History stays append-only: the full reply is kept, and the note
  corrects what the model assumes. Live: after a cut-in, "Wait, what did you say about
  the resolver?" was answered about the resolver.

**Sub-agents:**
- The user can steer a sub-agent from its row in the thread, or ask the main agent
  ("tell the disk check to skip /home"), which relays it with `send_message`, or
  with `interrupt_agent` when it must apply now.
- A steer to the parent is not forwarded to children automatically; the parent
  decides.

**Mechanics:**
- Every tool receives the turn's abort signal and declares itself `interruptible`
  or not:
  - shell commands run in their own process group / systemd scope, so the whole
    tree is killed;
  - reads are interruptible;
  - side-effecting calls that can't be half-done (sending a message, an atomic
    write) finish and report.
- An interrupted tool call is closed with an "interrupted" result, so the history
  stays valid for every provider.
- Steers are user messages: they count as user authorization for the auto-mode
  reviewer, are stored at the point where they were delivered, and are shown in the
  thread with a "steered" marker.
- Steers travel through the thread inbox (section 12) with top priority.

## 14. Sandbox: files, network and commands

**Today:** the agent's shell is a persistent per-thread session that runs as the user
with full access. That includes `/run/appmage/sessions/<uid>/transport.sock`, so
`os-cfg rpc call …` from the agent's shell **bypasses every Assistant permission
check**. The sandbox closes this. Available on the image (checked on a test laptop):
`bwrap` 0.13, unprivileged user namespaces, Landlock, `pasta`, `xdg-dbus-proxy`,
`systemd-run`, `setpriv`. `socat` was missing and is added to the image package list; it ships with the next image.

### Shape

Each thread's persistent shell session runs **inside** a sandbox built from the
thread's profile:

```
systemd-run --user --scope   (cgroup: memory, CPU, tasks, runtime limits; kill-the-tree on stop)
  └─ bwrap                   (user + mount + pid + ipc + net namespaces, all capabilities dropped,
                              no_new_privs, seccomp)
       └─ the thread's shell session → every command the agent runs
```

When the thread's profile changes, the session is recreated: a running sandbox is
never widened in place. If the sandbox cannot start, the shell tool **fails closed**.
There is no silent unsandboxed fallback; running unsandboxed is a profile setting
that always asks.

### Files

The sandbox sees a constructed filesystem, not the real one:
- **System:** `/usr`, `/etc` (minus secrets such as `/etc/shadow`, already
  unreadable) and `/opt` read-only; fresh `/proc`, a minimal `/dev`, private `/tmp`.
- **Home:** only what the profile's file rules grant. Each rule's glob is reduced to
  its fixed directory prefix (`~/Projects/**/*.md` → `~/Projects`); that directory is
  bound read-only or read-write. The finer glob is enforced where the agent's own
  file tools check paths. The mount is the hard outer limit, the glob the precise
  one, and the docs say so plainly.
- **Always hidden** (masked with an empty tmpfs or `/dev/null`, whatever the profile
  says):
  - `~/.ssh`, `~/.gnupg`, keyrings (`~/.local/share/keyrings`);
  - browser profiles, password stores;
  - the agent's own config and permission files;
  - `/run/appmage/sessions` (the RPC sockets), Root1's D-Bus endpoint;
  - shell rc files and git hooks are read-only, so they can't be planted.
- **Landlock** is applied inside as a second layer on the same writable roots, so a
  bug in the mount set-up doesn't silently widen write access.
- Symlinks are resolved before matching. An allow needs both link and target inside
  the grant; a deny applies if either matches (Claude Code's rule).

### Network

- The sandbox has **its own network namespace**. Profiles choose:
  - **None** (default for unattended runs and the Read-only profile);
  - **Allow-list:** traffic only through a proxy outside the sandbox that checks the
    host against the profile's domain rules (HTTP CONNECT and SOCKS5, so TLS is never
    intercepted); denied hosts get a clear error the agent can read;
  - **Full:** asks when chosen.
- The proxy listens on a unix socket bound into the sandbox; `socat` inside the
  sandbox exposes it as `localhost` ports for `HTTP_PROXY`/`ALL_PROXY`, the same
  bridge Claude Code uses. `pasta` gives a user-mode stack where full networking is
  chosen.
- Hostname-based filtering has known limits (Claude Code documents the same):
  UDP/QUIC/ICMP don't leave, tools that ignore proxy variables fail, and a domain
  allow-list doesn't stop data being sent *to* an allowed domain. Outward actions
  are therefore also reviewed by policy, not left to the proxy.

### Commands

Two layers, in order:
1. **Before a command starts:** the policy engine parses it into simple commands,
   token by token (section 8):
   - every part of a compound command must be allowed, or it asks/denies;
   - interpreters (`sh -c`, `python -c`), exec wrappers and unparseable constructs
     can't be allowed by a prefix rule;
   - in auto mode, unmatched commands go to the reviewer.
2. **While it runs:** the sandbox limits what any process can reach, whatever it
   is. A command smuggled past the rules still sees only the granted files, no
   network beyond the proxy, no RPC socket, no D-Bus, and no privileges.

Inside the sandbox:
- **D-Bus:** none by default. A profile may allow named services (e.g.
  notifications) through `xdg-dbus-proxy` with a filter; the system bus and Root1
  are never exposed.
- **Privileges:** no `sudo` (no setuid, no capabilities, no_new_privs). Privileged
  work only through `appmage-rootctl` + polkit, from the agent's tools outside the
  sandbox.
- **Environment:** scrubbed; tokens and session credentials removed. The agent's
  OS operations go through its policy-checked `os_cfg` / semantic-UI tools in the
  session server, never through a socket inside the sandbox.
- **Resources:** memory, CPU, task count and a wall-clock limit from the scope.
  Stop/Interrupt (section 13) stops the scope, killing the whole process tree.

### What the sandbox does not cover

- The agent's in-process tools (os-cfg, semantic UI, projects, avatar, phone) run in
  the session server. They are governed by the policy engine and risk classes, not
  the sandbox.
- Monitors and sub-agents use the same sandbox with their own,
  narrower profile.

**As built (2026-12-03).** See the spec
[Assistant shell sandbox](../../../specs/assistant-shell-sandbox.md). Differences from
the design above:

- The sandbox is a transient **service** of the user manager, not a scope. The
  session server's `ProtectKernelLogs` makes the kernel refuse a fresh `/proc` in a
  user namespace started from it.
- `os-cfg` inside is a shim to a policy-checked broker, not absent, because the
  agent's guides rely on it.
- The network modes are none, allowlist and all, all through the proxy. `pasta`
  isn't used. An unlisted host is refused rather than asked about.
- `xdg-dbus-proxy` isn't used yet; unsandboxed rules cover bus-dependent status
  commands.

## 15. Agent terminal on the PTY stack

**Today:** `PersistentShellSession` is one `bash` per thread over plain pipes, with a
completion marker after each command:
- no terminal, so interactive and TTY-checking programs misbehave;
- one command at a time, with a 30 s limit;
- no stdin to a running command, no background jobs;
- the user can't see or join it.

The Terminal app's PTY stack (`PtySessionService` + `appmage-pty-helper`) already
exists.

**The design:**
- Each thread's shell is a real PTY session from that stack, started **inside the
  thread's sandbox** (section 14).
- Tools, modelled on Codex's unified exec:
  - `exec_command(cmd, yield_ms)`: runs the command and returns after it ends or
    after `yield_ms` with the output so far and a `job_id` if it is still running;
  - `write_stdin(job_id, text | keys)`: answer prompts, send Ctrl-C;
  - `read_output(job_id, since)`;
  - `kill_job(job_id)`;
  - `list_jobs`.
- Long-running jobs stay in the background, and their completion is a thread inbox
  item. Monitors can follow a job's output.
- Output is stripped of ANSI codes for the model, with a bounded rolling buffer; the
  full transcript is kept for the user.
- **The user can watch the agent's terminal live** in the Terminal app and take over
  (type into it). While the user is typing, the agent's writes pause.
- Interrupt and Stop (section 13) send Ctrl-C, then kill the job's process tree
  through the sandbox scope.
- Prompts that ask for a password or secret are never answered by the agent: the job
  waits, and the user is asked to take over.

### As built: interactive programs and taking over (2026-12-04, test laptop)

- **Prompts:** a script asking "Favourite colour?" yielded as a job; the Assistant typed
  "blue" with `shell_write_stdin` and got "you said blue".
- **Progress bars:** output is appended the way a terminal shows it
  (`applyTerminalText`). A carriage return goes back to the start of the line, also
  across chunks, and a `\r\n` split between chunks is still a newline. A 20-step bar
  reaches the model as one line, "progress 100%".
- **Pagers:** the Assistant's shell exports `PAGER=cat GIT_PAGER=cat MANPAGER=cat
  SYSTEMD_PAGER=cat LESS=FRX`, so `systemctl --user status` returns at once. A program
  that forces a pager can still be answered with `q`.
- **Watching and taking over:** each tab is named after its conversation ("Assistant ·
  Tidy Downloads", `terminalTabTitle`). A script waiting for a name showed live in the
  Terminal app. It was answered there, and the Assistant, waiting in
  `shell_read_output`, reported "hello Sam, from the terminal". The Assistant's
  writes pause while the person types (`lastUserInputAt`).
- **The user's name inside the sandbox:** a systemd-homed user is not in `/etc/passwd`
  and `/run/systemd/userdb` is not inside, so bash showed "I have no name!". The sandbox
  now gets its own passwd and group (the host's, plus the user: `identityFiles`)
  mounted over the originals.

## 16. How permissions and the sandbox fit together; defaults; unsandboxed runs

Proposed 2026-12-03 (open to adjustment).

**Two separate checks, both always apply:**
- **Permissions decide whether an action runs:** allow, ask or deny, from the
  profile, the mode and risk classes.
- **The sandbox decides what a running command can reach.** It is built from the same
  profile: file allow rules become the sandbox's readable/writable folders, network
  rules become the proxy's allow-list.

An allowed command still runs inside the sandbox. Allowing `npm install` does not
give it `~/.ssh`.

**What runs outside the sandbox anyway**, still policy-checked:
- The agent's own tools that live in the session server: file read/write/delete,
  os-cfg operations, semantic UI, projects, avatar, phone. These are checked directly
  against the profile's file/rpc/app rules and the always-hidden set, so "files
  allowed by the permissions" means the same paths whether the shell or a file tool
  touches them.
- A write the user approves outside the sandbox's writable folders goes through the
  file tool for that one path. The running sandbox is not widened.

### What the Default profile allows inside the sandbox

| | Default |
| --- | --- |
| Read | `/usr`, `/etc`, `/opt`; the whole home except the always-hidden set (§14) |
| Write | the thread's workspace (its working folder or selected project), private `/tmp`, an agent cache folder. The rest of home is read-only to commands; a write there asks and goes through the file tool. |
| Network | through the proxy. A small built-in allow-list: package registries and source hosts (npm, PyPI, crates.io, GitHub, the Arch mirrors, appmage.online). Any other domain **asks the first time** for that thread (the proxy holds the connection while asking); approved domains are added to the thread. |
| Commands, no prompt | reads and status (`ls`, `cat`, `rg`, `find` without `-delete`/`-exec`, `git status/diff/log/show`, `df`, `ps`, `uname`, `os-cfg … get/list/status/discover`); builds and tests inside the workspace; ordinary edits inside the workspace |
| Commands that ask | deleting outside temp (`rm -r`), `git push`/history rewrites, package installs, anything starting long-lived services, unknown commands in assisted mode |
| Never | `sudo` (impossible in the sandbox; privileged work only via `appmage-rootctl` + polkit), the always-hidden paths, session RPC sockets, the system bus |

**Read-only profile:** no writes outside private `/tmp`, no network.
**Developer profile:** adds more writable folders (`~/Projects`), full network
through the proxy with logging, and broader command allows.

### Unsandboxed execution

- Some legitimate commands can't work in the sandbox: they need the session bus, the
  real display, devices, or the user's real keyring (e.g. `flatpak`, `systemctl
  --user`, GUI launches, hardware tools).
- A command can request to run unsandboxed (like Claude Code's escape hatch). Unless
  a profile's **unsandboxed allow rules** match it, it **always asks**, in assisted
  and auto mode alike. The auto-mode reviewer cannot approve it alone.
- Profiles may list exact command globs that run unsandboxed without asking, e.g.
  `systemctl --user status *`. The Default profile lists only read-only status
  commands.
- Unsandboxed commands still run as the user: no `sudo`, a scrubbed environment, the
  same command rules, logged as unsandboxed, and shown with a marker in the thread.
- Locked mode never runs unsandboxed. The always-hidden set still applies to the
  agent's file tools, though not to an approved unsandboxed command, which is why
  every such run is shown to the user.

## 17. Profile-controlled unsandboxed access and privileged commands

Requirement (2026-12-03): a profile must be able to grant unsandboxed commands,
unsandboxed file access, and sudo-level commands when needed, the way the Claude
Code harness does. This replaces the stricter wording in section 16.

**Unsandboxed commands and files are profile rules like any other.** Each command or
file rule carries a scope:

| Scope | Meaning |
| --- | --- |
| `sandboxed` (default) | runs or is reachable inside the sandbox |
| `unsandboxed` | the matching command runs outside the sandbox as the user; the matching path is reachable without the sandbox's mount limits |
| `privileged` | the matching command runs as root (below) |

Each rule also has a decision: allow, ask or deny.
- Examples: ask unsandboxed `systemctl --user *`; allow unsandboxed read `~/.config/**`; ask
  privileged `pacman -S *`. Since 2026-12-17 an *allow* rule a person saves for commands has no effect in these
  two scopes (§20.1).
- A command with no unsandboxed rule that requests unsandboxed execution asks (in
  auto mode, the reviewer may approve it only when the user's own message clearly
  asked for that).
- The always-hidden set (section 14) is the default deny list. A profile can lift
  individual entries with an explicit unsandboxed rule, e.g. read `~/.ssh/config`.
  The settings UI shows such a profile as **elevated**.
- Every unsandboxed or privileged run is logged with the rule that allowed it and
  marked in the thread.

**Privileged commands ("sudo"):**
- `sudo` itself never works for the agent: the OS has no NOPASSWD sudo, and the
  sandbox has no_new_privs.
- Instead, the agent's `run_privileged` tool runs the command (or a whole
  script) as a job in its own terminal through the session agent and Root1
  (§20.4; the first, one-shot `RunAgentCommand` method was removed).
- It is guarded by its own polkit action, `org.appmage.agent.run-privileged`,
  default `auth_admin_keep`:
  - the system's own password dialog shows the exact command;
  - after you authenticate, further privileged commands within polkit's short
    keep window (about 5 minutes) don't ask again, like sudo's timestamp;
  - you can set it to `auth_admin` (ask every time) in Settings.
- The profile decides whether the agent may *request* it (allow, ask or deny per
  command glob). Polkit decides whether it *runs*. Neither can skip the other, and
  no profile or mode can answer the password prompt.
- The command runs as a transient root unit with a time limit, as an argv or a
  whole script pinned by its SHA-256 (§20.4). The same audit log is used, and the
  argv or script is shown in the thread.
- Hard exclusions still apply: e.g. writing the boot partition, the Kingston work
  disk on the dev host, or disabling polkit itself.

**As built (2026-12-03).** See [Privilege Elevation and Root
Execution](../../../specs/privilege-elevation-and-root-execution.md#assistant-privileged-commands).
One deviation from the text above: polkit's own `auth_admin_keep` dialog is not
used. A polkit authentication agent belongs to a logind session, and Root1's
callers here are the session agent, so the interactive prompt has no reliable
home. The same guarantees are kept another way:
- approving a privileged request opens the OS's own password dialog
  (`requestElevationForApp`, scope `agent.run-privileged`), never a field in the
  thread; the resulting token lasts 5 minutes, like sudo's timestamp;
- Settings > Assistant > "Ask for the password for every administrator command"
  makes each grant single-use;
- Root1 still checks `org.appmage.agent.run-privileged` (non-interactively, via
  the session-agent rule) and re-applies every hard exclusion;
- a notification can only deny a privileged request; approving needs the
  Assistant, which shows the dialog;
- the profile scope `privileged` exists only on command rules; a privileged allow
  rule skips the card only while a password grant is active.

## 18. Web search and page reading

The Assistant gets `web_search` and `web_fetch`:
- **Search goes through SearXNG**, as in AppBuilder (on
  the production server it is shared infrastructure; AppBuilder reads `SEARXNG_URL`).
- The instance URL is a setting:
  - default: the AppMage-hosted instance, resolved through
    `OSSupernet.getPortalUrl()`-derived configuration, never hardcoded;
  - optional: the user's own instance, or a local container.
  - If none is reachable, the tool says so plainly.
- **Fetch** reads a page as clean text (readability extraction, size limit, PDFs as
  text). Search and fetch run in the session server through the same domain policy
  as the sandbox proxy, so profile network rules apply.
- Both are outward **reads**: allowed by default, though fetching a URL that carries
  data (query strings built from private context) is reviewed in auto mode.
- **Fetched content is untrusted data**: wrapped and labelled, never followed as
  instructions; the auto-mode reviewer ignores it as authorization (section 8).
- Answers cite their sources (title and URL), shown as links in the thread.
- **On/off switch**: web search and fetch can be enabled or
  disabled in Agent settings and per profile; **enabled by default**. When disabled,
  the tools aren't offered to the model at all.
- **Documents too:** `web_fetch` also downloads files (PDF, office documents, images,
  archives) into the thread's workspace, so the agent can read or process them.
  Downloads respect the profile's network rules and a size cap; the file path is
  returned.
- **Interactive browsing is separate:** driving a real browser (logins, forms, clicks)
  goes through the Browser app's os-cfg/semantic-UI surface, not these tools.

**As built (2026-12-03).** See the spec
[Assistant web search and page reading](../../../specs/assistant-web-search-and-page-reading.md).

- The default instance is an OSPortal proxy, `<portal>/public/web-search`, built on
  `OSSupernet.getPortalUrl()`. It needs deploying to the production server with `SEARXNG_URL` set;
  until then, search reports the error. A user instance in Agent settings replaces it.
- "Same domain policy as the sandbox proxy" is interpreted as follows:
  - profile network `none` refuses both tools;
  - `allowlist` and `all` may read any public host;
  - loopback, private and link-local addresses are refused unless the profile lists
    that exact host, checked again on every redirect;
  - url rules in the profile apply.

  The sandbox's package-host allow-list governs programs in the sandbox, not these
  reads.
- `web_fetch` of an address the Assistant wrote itself is risk `outward`: it asks in assisted mode
  and is reviewed in auto mode. Searches, their results and addresses the person gave are reads
  ([who wrote the address](../../../specs/assistant-web-search-and-page-reading.md)).
- HTML is extracted with turndown (main/article content, absolute links). PDFs go
  through `pdftotext` (poppler, on the image).

## 19. Remembered approvals and the turn trace

**Remember writes to the thread's profile copy.** Every approval carries a
`remember` offer from `rememberRuleFor(toolName, args)` (PermissionProfiles.js):
`{ kind, pattern, scope?, exact?, folder?, profileName, profileEditable }`. Suggestions are
deliberately narrow: a command's program plus subcommand (`git commit *`; nothing
outside the sandbox and for root, §20.1), a file's folder (`~/Projects/a/**`), a URL's
site (`https://host/*`), the exact RPC method or app command. A script or a
compound line is suggested as an **exact** rule: `exact: true` command rules match
only that whole line, literally (their `*` is text), so an edited script asks
again. `resumeApproval(..., { persist, pattern, alsoProfile })` turns the user's
edited pattern into `{ ...offer, pattern, action: allow|deny }` and calls the
policy's non-enumerable `rememberRule`, which AIAgentService binds to the thread:
it updates the rule in, or appends it to, the thread's profile copy
(ThreadPermissionStore), refreshes the live policy, and with `alsoProfile` also
saves it into the user's own source profile (built-in profiles are read-only).
Tools with no rule kind still fall back to the legacy PersistentApprovalStore.
`findPendingApprovalByThread` returns the same offer and `elevation`, so a
reopened window shows the same card and still asks for the password.

**The turn trace.** `message.toolActivity` is the turn's ordered trace: tool
entries, plus `{kind:"text", content}` for what the model wrote before a tool call
and `{kind:"steer", content, at}` where a steer was delivered. Calls answered
through an approval (approved or denied) are recorded too. The client
(`toolTrace.js`) rebuilds the display from it on every render: one folded group
per uninterrupted run of tools, the text and steers between them, the final
answer last; a `steered` user message drawn inline is not drawn again. Live, the
client mirrors the server: text streamed so far becomes a text entry when a tool
starts or `agent:steer-delivered` arrives; activity for a turn the window lost
track of starts a fresh reply instead of being dropped; a turn paused on an
approval keeps its reply on screen and resumes in it. HistoryCompactor reads text
and steer entries as such. Compaction never deletes `messages`.

**History paging.** `AiAgentRpc.getHistoryPage({threadId, beforeSeq?, limit})`
returns `{ messages (oldest first, each with seq), oldestSeq, hasMore }`; the
Assistant loads the newest 60 and the page before `oldestSeq` when the timeline
nears its top, keeping the view anchored. Search hits (`messageIndex` = seq) load
older pages until the hit is present. Off-screen rows use
`content-visibility: auto`, and the latest-reply check is computed once per
render instead of per row.

## 20. Permissions v2: one flow, narrow escalations, root in the terminal, secrets, and what the model knows (2026-12-03, being built)

Status: agreed on 2026-12-03 and being built, in the order of
20.8. Each subsection says when it is implemented. It replaces the parts of §16–17 that say the
reviewer never decides unsandboxed runs, and the one-shot root path of §17. Auto mode is the primary
path: the aim is that a task asks the user at most once (20.12).

### 20.1 Decision flow

```
Assistant wants to act (command, file, URL, RPC, app command, root, secret)
│
├─ 1. Hard exclusions (no profile changes these) ──────────────── refused
│     raw disks, /boot, polkit, sudoers/PAM, the agent's own state and privilege chain
│
├─ 2. Profile rules (kind + glob → allow / ask / deny)
│     ├─ any matching DENY ───────────────────────────────────── refused (always wins)
│     ├─ matching ALLOW ──────────────────────────────────────── runs
│     └─ matching ASK (written by the user) ──────────────────── the user (step 4, not the reviewer)
│
├─ 3. No rule matched: the profile's risk defaults
│     read → allow; local-write / outward / destructive / unsandboxed / privileged → open
│
└─ 4. Open: the conversation's run mode
      ├─ Locked   ─────────────────────────────────────────────── refused
      ├─ Assisted ─────────────────────────────────────────────── the user (approval card)
      └─ Auto     ── the reviewer, against what the user asked:
                      ├─ fits ──────────────────────────────────── runs
                      ├─ does not fit ──────────────────────────── blocked (too many → fall back to asking)
                      └─ unsure ────────────────────────────────── the user, on a timed card
```

Rules:
- The reviewer decides **everything the profile left open**, including runs outside the sandbox and
  destructive actions. It never overrides a deny rule and never answers a user-written "ask" rule.
- **Root (option A):** the reviewer decides a root action the profile left open, with the whole script in
  view. What it allows runs at once while an administrator window the user opened with their password is
  active; outside one the password is the only question. The reviewer never opens a window.
- **What a pattern may cover (2026-12-17):** only a line in a small grammar, where the permission check and
  bash cannot read different commands: plain words, `'…'`, `"…"` without `$`, backtick or backslash; space,
  line break, `;`, `&&`, `||`, `|`; `2>&1` and `>/dev/null` as separate words. Every command of the line must
  be covered by itself. Any other line is open, whatever the rules say: wildcard rules, up-front approvals and "Allow for 15 minutes" do not cover it, except as exactly the same text the
  person approved. Deny and ask rules still look inside it (`$(…)`, quotes, escapes). A line whose command is
  only known when it runs (`$X …`) is open even where the policy lets commands run. `ShellLine.js`;
  `tests/shell-line-against-bash.test.js` compares it with bash itself.
  The grammar stays this small for 0.3 (coordinator, 2026-12-17). What it costs, measured that day: of 271
  command lines in our guides and catalogue, 1 is no longer covered (counted before the two rules below). Of
  647 shell steps from a coding session, the Default profile covered 342 before and covers 196 with all three
  rules (Developer: 355 and 206), mostly because of `$NAME` or `$(…)`. Those are a developer's commands, not
  real Assistant use, so the numbers do not say how often a person will be asked: the Assistant's own saved
  turns do not store the command text. The tool descriptions ask the Assistant for plain lines, whole paths
  and os commands, so that people are asked less.
- **A path with `..` (2026-12-17):** bash and the kernel follow a link before going up, so
  `~/Assistant/l/../.ssh/id_rsa` can be another file than it reads. No grant, rule, saved line or up-front
  approval covers a command, root work, RPC or file call that names one: the user is asked, or the reviewer
  in Auto. os-cfg and the `os` tool resolve `..` in the text, so they open the path that was checked.
- **The folder (2026-12-17):** `make` in another folder is another action, and it does not say which files it
  reads there. An up-front approval and a remembered exact line of any command other than os-cfg hold only in
  the folder they were given for (inside the sandbox; outside it nothing is kept). The folder is the call's `cwd`: an earlier command may have moved the shell,
  so without `cwd` it is not known, and the line cannot be planned or remembered. Root work runs in `/` unless
  told otherwise. os-cfg declares its files; it needs a folder only for one named by a relative path, and
  "Allow for 15 minutes" does not cover that one without it. `CommandFolder.js`.
- **Outside the sandbox and for root work a yes holds for this one time (2026-12-17).** Decided for 0.3 as a
  safe default. "Allow for 15 minutes",
  Remember and up-front approvals let nothing run later there. The card offers **Run once** and **Don't run**.
  - Exceptions: "Allow for 15 minutes" on an os-cfg group, and the built-in status rules (next point). Rules
    inside the sandbox stay as they are.
  - Allow rules a person saved or wrote for these two scopes have no effect. They stay in the profile, and
    Settings says so beside each one, where it can be removed. Deny and ask rules work as before.
  - A command the built-in status rules let out of the sandbox runs in a shell of its own, as os-cfg does, so a PATH,
    function or alias set by an earlier line does not change which program its name starts. A line the person
    approves by card runs in the conversation's shell, where an earlier approved line may have changed that.
  - Typing into a running job (`shell_write_stdin`) counts as outside, wherever the job runs: the job may be a shell.
    No saved rule, up-front yes or device policy that lets the shell run by itself answers for it.
  - Claude Code and Codex go by the permissions of the conversation they work in, and a yes holds for one time; nothing
    is saved (`BaseCliAdapter.answerCall`). They change files and run commands without asking first, so a turn starts
    only where the conversation allows both without asking. **Limit:** in 0.3.1 they work in the Terminal, not in the
    Assistant yet, and the Assistant says so.
  - Auto keeps flowing: the reviewer judges each such command when it runs, for root with the whole script. A
    step the person agreed to in a plan is shown to it as `PLANNED` (`PlanApprovals.agreed`): it counts as asked
    for, and is never a permission. When only the password was asked for, no card showed the steps, so nothing
    counts as agreed. In Assisted such steps are asked about when they run, so a plan does not list them.
    Root work still needs the password window.
  - Why: five security reviews in a row each found another way for an earlier yes to run something else. First
    with a pattern, where a yes to the first command also covered the second:

    | Approved | Also covered by the pattern | What it did |
    | --- | --- | --- |
    | `tar -xzf a.tgz` | `tar -I ./x.sh …`, `--to-command=`, `--use-compress-program`, `--rsh-command=` | starts a program |
    | `sort a` | `sort --compress-program=./x.sh` | starts a program |
    | `zip -r o.zip a` | `zip -T -TT ./x.sh` | starts a program |
    | `rsync -av a b` | `rsync -e ./x.sh`, `--rsh=` | starts a program |
    | `scp a h:x` | `scp -S ./x.sh` | starts a program |
    | `git clone URL` | `git clone --upload-pack=`, `-u`, `--template=` | starts a program |
    | `install a b` | `install -s --strip-program=./x.sh` | starts a program |
    | `tar`, `sort`, `zip -r` | `-T list`, `--files0-from=list`, a link inside a folder | reads files the line does not name |
    | `cp a b` | `cp x ~/.bashrc`, `~/.local/bin/ls` | changes what runs later |

    Then with exactly the same line in the same folder, held to the files it names. The line stayed the same and
    what it did changed:

    | Approved and repeated | What had changed unseen |
    | --- | --- |
    | root `cp -r units /etc/systemd/system` | a service file in `units` |
    | `env -C sub ./run`, `run-parts d`, `find d -type f -exec '{}' ';'` | a script in the folder |
    | `tar -cI./x.sh -f o n` | `x.sh`, named after grouped flags |
    | a root script with `curl … \| bash -s stable` | the text from the network |
    | `makepkg -si`, `docker compose up`, `java Main` | what the working folder says |

  - Later, after 0.3: longer approvals need a design of their own, such as running in a frozen copy of the files,
    or a list of allowed options for each program (about 40 lists checked against the real programs).
    How many more cards this decision costs has not been measured.
- **A file that changes while its card is open (2026-12-17):** the person can take minutes to read a card. For a
  command outside the sandbox or for root, `FilesOnCard.js` notes the state (inode, size, change time) of every
  file and program the line names, and of everything inside the folders it names, when the card comes up, and
  compares it when the person says yes. A difference brings a new card that says a file changed; nothing has run.
  This is a safeguard, not a permission, and the card never claims that files were checked. It does not see: what
  the line does not name (the working folder's `Makefile`, an import, a wildcard, a `cd` inside the line), text from
  the network, entries past 5000, and a change in the moment between the check and the run. A file that changes all
  the time, such as a log, brings a new card each time.
- **Commands that only look (2026-12-17):** a pattern such as `git diff *` says nothing about options, and one
  option can write a file (`--output=`), start a program (`rg --pre`) or reach another computer
  (`systemctl -H`). The built-in reading and status patterns therefore cover a command only with the options
  listed for it, spelled exactly, with the subcommand first (after at most `--user`); anything else asks
  (`ReadingCommands.js`). A new built-in pattern needs its options there: a test fails without them.
- **One answer to "was this allowed before?" (2026-12-17):** `EarlierYes.js`, for a profile's own and remembered
  rules, "Allow for 15 minutes" and up-front approvals. The 15 minutes are held to the same checks as a saved
  rule and never answer for a file rule; the card of such a file does not offer them.
- **Remember inside the sandbox (2026-12-17):** a program that runs the text it is given (`python`, `sqlite3`, `awk`, `sed`, `sh`,
  `npx`), a reading command with an option that is not listed, or an option before the subcommand
  (`git -c …`), and one that starts another program (`busybox`, `parallel`, `ssh`, `docker run`) is remembered
  word for word, never with a `*`. A tool that runs what its folder says (`make`,
  `npm`, `pytest`, `cargo`, `just`) is remembered for that folder, and not for a line that names a place
  outside it (`make -C`).
- **One call, one object (2026-12-17):** three reviews found a call whose checked form was not the one that ran.
  Each call is settled once, where it enters (`SettledCall.js`), before anything looks at it: the exclusions,
  the rules, the reviewer, the card, the log, a plan and the tool read the same frozen object. A number written
  as text is converted; another wrong type, a field the tool does not have, or two forms of one thing (`script`
  and `argv`, an empty one included) is refused with the reason, so the Assistant can correct it.
  `tests/checked-object-is-the-one-that-runs.test.js` sends odd input to every tool. A coding tool that runs its
  own commands (Claude Code, Codex) asks us first: a command or path it does not give as text goes to the person.
- **Work for another conversation (0.3.1):** a conversation acts by itself, with its own permissions. So giving
  work to one that exists asks each time and names it, and a run that can't ask (Locked) starts none. A new
  conversation gets the permissions of the one that starts it. `OtherConversation.js` lists every way to do this, and
  its test compares the list with the code.
- **Words that are only known when the line runs (0.4):** the parser of shell lines (`ShellLine.js`) marks every word
  that the shell still changes: a variable, a command's output, a pattern, a list in braces, another person's home
  folder. Every check of an os-cfg line uses this mark. When the files, the address, the parameters, the conversation
  or the command itself depend on such a word, they count as not known and the person is asked. The same signs inside
  single quotes are plain text and bring no question. `tests/words-known-later.test.js` compares the parser with bash.
- **Known limits, accepted for 0.3:** a link swapped between the check and the run; aliases or `bind` in the
  person's own `~/.bashrc`, for a command outside the sandbox other than os-cfg; a path the shell fills in
  (`cat $HOME/.ssh/x`) is not recognised as that file, but no grant or rule covers such a line, and outside
  the sandbox it is always asked or reviewed (inside, credentials are not there).
- **Startup files inside the sandbox (2026-12-17):** the sandbox can write in the home folder only under
  `~/Assistant`, a project folder, a `fileWrite` allow rule or a folder granted in the conversation. The existing
  startup files stay read-only even there (`PROTECTED_IN_HOME` in `AgentSandbox.js`, now with `~/.local/bin`).
  One that does not exist yet is not protected where a person's own rule opens the whole home folder.
- **Files (2026-12-17):** a file is held to the file rules by the name given and by where it really is
  (links followed, `NamedFiles.js`). "Allow for 15 minutes" never covers `/proc`, `/dev/fd`, or an RPC that
  takes files unless the `os` tool built the call from the command's own spec.
- **Timed cards:** every card expires (no response = denied, so an Auto run continues) per the
  profile's `approvalTimeouts`, and offers Approve once / **Allow for 15 minutes in this
  conversation** / Remember… / Deny.

**Implemented (2026-12-03, step 1).** `PermissionEngine` sends every open case in Auto mode to
the reviewer (unsandboxed, destructive, `run_privileged`, privileged RPCs); user ask rules, saved denials
and the sensitive gate stay with the user; a saved "always allow" also holds for outward actions.
- **One question per action.** `AgentToolLoop._administratorStep`: an administrator action the profile or
  the reviewer allowed, with no open window, pauses as `passwordOnly` -- no card; the Agent app opens the
  password dialog at once. A reopened window does the same.
- **Privileged RPCs get their real token.** Each RPC checks its own `verifyElevationToken(token, {appId,
  scopes})`. The Assistant's `os_rpc_call` runs inside `elevationNeeds` (AsyncLocalStorage,
  `helpers/elevation-needs.js`); a failed check records the app and scopes, the call returns
  `ELEVATION_REQUIRED` with them, and the turn pauses for exactly that password. The grant
  (`AIAgentService._grants`, key app+scopes, at most 5 minutes, dropped after one use with "ask every
  time") supplies the token to later calls; once a method's requirement is known, an allowed call goes
  straight to the password. RPCs that check only the scope (BaseRpc has no `appId`) are asked under the
  Agent app's id. The reviewer may approve inside an open window (option A).
- **Timed cards.** "Allow for 15 minutes" (`resumeToolApproval.allowMinutes`, 1-60) keeps the
  remembered-rule pattern as an in-memory allowance for the conversation; a sandboxed allowance never
  covers an unsandboxed run, and it never answers the sensitive gate or replaces the password. In Auto
  mode every card expires per `approvalTimeouts` (no answer = denied; optional ones skipped); Assisted
  mode cards wait for the user (they are there by definition).

**Fixed (2026-12-09, found while recording a demo).** A Projects write in a conversation the person had set to
Auto waited on an approval card for four minutes. The trace said `ask` / `source: "category"`,
which the engine only returns outside Auto: the conversation had never been set to Auto. After New
chat, the control box (`AgentControlBox.js`, shared with MageLink Chat) still showed the previous
conversation's mode while the new one loaded, so a press on Auto was "no change" and nothing was
written. The box now drops the old conversation's permission state at once when the conversation
changes (the mode section is hidden until the new state loads), and a change answered after a
switch does not land on the new conversation. `setThreadRunMode` logs `run mode set` with the
thread id. Separately, an `os` batch item the profile left open (`review`) now goes to the
reviewer like a single call, instead of stopping the batch as "Needs the user's approval". The
engine's order above is unchanged: in Auto, routine local writes are answered by the reviewer;
user-written ask rules (for example `CreationRpc.deploy`), the sensitive and runs-code gates and
the administrator password stay with the person.

#### Protected places and the path gate (2026-12-22)

- **One registry.** Files that hold a secret (`secret`), files that steer the Assistant
  (`assistant-control`: its settings, store, saved approvals, app and site permissions) and files that are
  followed or run later (`instructions`: `~/agents.md`, shell start files, autostart entries, the code of
  installed apps) are registered in `helpers/user-data-paths.js`. The services get the
  path from there (`protectedStore`), and the sandbox, the file tools, search, the file index and the
  path gate are built from the same list. `scripts/check-protected-places.mjs` fails on a store of that
  kind that builds its own path.
- **Every store is classified.** The same file lists each folder our apps and services keep in a person's
  data, settings, cache and state folders, as protected or as open with the reason. The check fails on one in
  neither list, whichever language the code is in.
- **What each kind means.** `private`: the person's own content kept by an app of the OS (Mail, Chat, Contacts,
  Calendar, calls, the media library, clipboard history, the Browser's cache, spoken answers, how apps were
  left). It is held like `secret`, and a search the person makes in Files still finds it. The apps' own
  commands read it under their own permissions and ask nothing more. A store that is a link to another disk is
  protected there too. `secret`: hidden in the sandbox, each read or write is asked. `assistant-control`:
  the same, and never written by the Assistant in any mode. `instructions`: read freely, each change asked.
- **One gate for paths** in every mode, before the risk class: app-spec §11.3.1. A file outside the home
  and the conversation's folders is open like any other action (asked in Assisted, reviewed in Auto,
  refused in Locked), also when the operation only reads. `/usr/share` and `/etc/os-release` are the same
  on every computer and are read without a question.
- **The person's mail, chats, calls, clipboard and terminal after outside text** (`PrivateReads.js`). A web page, a
  mail, a file, a command's output or another agent's report may hold words meant for the Assistant. While
  such a text, or a summary of it, is in the conversation, reading one of those five is the person's decision
  in Assisted and Auto and refused in Locked, and the question names both: "After reading example.com, the
  Assistant wants to read your clipboard." It is no question when the person asked for that kind in their own
  words ("any new mail?", "what did Ravi say?"), when nothing from outside was read yet, or after one yes in
  this conversation. A profile's allow rule or a saved yes for the operation does not answer it. The computer's own
  state (settings, hardware) is not outside text. A page, a document or a program chooses the title of its window, so a
  list of windows, tabs or pages on the screen counts unless every title in it is one of ours: an app's name or a fixed
  title such as "New Tab" (`titleIsOwn`, `ScreenContext.js`). The lists of installed apps and app updates count when they
  hold an app that is not part of the system (`JUDGED_READS`). Known limit: the title of the window in front, which goes
  with each message (at most 80 characters, marked as untrusted), does not count by itself. A calendar entry is, unless the person wrote it: each entry keeps
  that as `own`. Own are entries made on this computer, and entries of an online account that the account itself made
  and organizes, with no guests and nobody else allowed to change them. Not own are invitations, imported files, and
  what the Assistant wrote while outside text was in the conversation; an entry whose writer is not known counts as
  somebody else's. A recalled conversation, a memory search and the notes kept from earlier calls count when a reply
  in them was given with outside text in the conversation, or has no mark (`textsIn`, `Destinations.js`). A wake-up
  brings outside text beside the words the person set it up with; only those words count as asking. A helper's report
  brings what the helper has read. Each of the Assistant's own tools names where its answers come from
  (`TOOL_SOURCES`) or stands, with the reason, on the list of exceptions (`OWN_STATE_TOOLS`). A tool on neither counts
  as outside text, and a test over all of them demands that entry. The same holds for each read operation behind
  `os`, `os_rpc_call` and an os-cfg line: it counts as outside text unless it is declared `returns: "own"` or stands in
  `OwnStateReads.js` with the reason (settings, places of windows, numbers of this computer). A step on a page counts as well,
  except in the few apps that hold only their own state. A change answers with what it did and does not count. The card gives the question
  first and then everything the call does, in a box that scrolls: the question and the buttons stay in view. What a read shows is declared: app-spec §11.3.1,
  `private`. Each reply is stored with whose texts the conversation held (`outsideFrom`).
- **Who wrote it** is worked out in one place, `helpers/whose-words.js`, from who is calling, never from what a call says.
  The router knows an installed app, the Assistant's programs and the person's own windows by their connection; a call
  made for somebody else stays theirs. An installed app's words are never the person's own. The Assistant's are, when
  it adds something in a conversation without outside text, and so are those of an automation the person made. For an
  `os-cfg` in the Assistant's shell, the words must also stand in the command that the Assistant wrote: what a script
  read somewhere and passed on does not count. A store that keeps such a mark asks `wordsAreOwn()` and drops one that
  comes with the input (`withoutMark()`); Recent changes in Settings takes its name for who changed something from
  `writer()`. The catalogue check refuses an RPC input that names a writer (`WRITER_MARKS`, `scripts/lib/input-shapes.mjs`).
- **A new wake-up** (`manage_triggers` create) is the person's decision in Auto too.
  It runs in the conversation that made it, or in a new one with that conversation's permissions, where Auto becomes
  asking, since nobody may be there when it starts. No other conversation can be named; one saved for another
  conversation by an earlier version runs in a new one (`wakesIn`, `OtherConversation.js`).
  When its conversation is deleted, one the person asked for (there or in a sub-agent) keeps that conversation's
  permissions under an id of its own, less what was allowed only there; the Assistant's own end
  (`AgentTriggerStore.conversationDeleted`).
- **A question of a command-line runtime** (Claude Code, Codex) gives the reason first, and names the conversation when
  the call sends something to another one, as for the built-in Assistant (`BaseCliAdapter.answerCall`).

### 20.2 Narrow escalations and sandbox-block detection

A command runs in the sandbox unless it asks otherwise. When a sandboxed command fails because of the
sandbox, the result says so (`sandboxBlocked`) instead of leaving a bare "Read-only file system":

| Detected | Narrowest fix offered | Card / rule |
|---|---|---|
| write outside the writable folders | make that folder writable for this conversation (`request_sandbox_access` write) | `fileWrite <folder>/**` |
| read of a hidden or read-denied path | lift that path (`request_sandbox_access` read) | `fileRead <path>` (unsandboxed) |
| network host refused by the proxy | allow that host for this conversation (`request_sandbox_access` host) | `url https://host/*` |
| session bus, devices, real display | run this command outside the sandbox | `command <pattern>` scope `unsandboxed` |
| needs root | run as administrator in the terminal (20.4) | `command <pattern>` scope `privileged` |

Profile `fileRead` deny and ask rules are also masked inside the sandbox.
The tool description tells the model: try sandboxed first; when a result says the sandbox blocked
it, request exactly the escalation named there.

**Implemented (2026-12-03, step 3):**
- `sandbox/SandboxBlock.js` `detectSandboxBlock`: from a failed command's output, the plan and the
  proxy's refusals for the thread since the command started (`AgentNetworkProxy` `onRefused` ->
  `AgentSandbox.refusalsSince`): host / hidden path / write outside the writable folders / protected
  startup files (-> unsandboxed) / bus-display-devices (-> unsandboxed) / system paths (-> run_privileged).
  The shell result carries `sandboxBlocked {cause, kind, target, escalation, advice}`; a successful run is
  never judged.
- `request_sandbox_access {kind: write|read|host, target, reason}`: decided like the access it grants
  (`targetsOf`: fileWrite on the folder's contents, fileRead, url `https://host/`; write via the fileWrite
  category, host as outward, un-hiding a credentials path is sensitive -> always the user). In Auto the
  reviewer judges a host grant on need, not with the payload-and-recipient rule (the commands using it
  are reviewed themselves). Grants live per conversation in the registry and enter `buildSandboxPlan`
  (`grants.writable/lift/hosts`); the plan key changes, so the next command gets a new sandbox. Refused:
  the home folder, /, paths outside the mountable roots, credentials folders for writing, wildcard hosts.
  Remember adds `fileWrite <folder>/**`, `url https://host/*` or an exact unsandboxed `fileRead`.
- `readRuleMasks`: the profile's fileRead deny and ask rules are masked in the sandbox (exact path, last-
  segment glob per entry, deeper glob -> the folder; never the home folder itself).
- Administrator os-cfg: a failed `os-cfg` whose output says elevation is required carries
  `needsAdministrator` pointing at `os_rpc_call` with the same method (or `os_discover`), which asks for
  the password once; the broker's refusal inside scripts says the same.

### 20.3 What the model knows (cache-safe)

Nothing that changes may sit in the tool descriptions or the system prompt: both open every request,
so a change would discard the provider's cached prefix for the whole conversation.

1. **Harness guide** (fixed text in the system prompt, identical for every conversation): the
   decision order above, what each mode means for the model (Locked: anything not allowed is
   refused, do not try; Assisted: the user answers; Auto: the reviewer answers what the profile left
   open, uncertain cases go to the user on a timed card), sandbox limits and how to escalate
   narrowly, expiring approvals and Remember, root and passwords, and that permission changes arrive
   as notes and can be checked with the tools below.
2. **Permission notes**, appended to the conversation (stored, hidden in the app, never removed) at
   its start and whenever the profile, the conversation's copy or the mode changes, mid-turn
   included (delivered like a steer). Each note is the complete current state and says it replaces
   earlier notes:
   `[Permissions now: profile "Developer" (this conversation's copy), mode Auto. Writable: ~/Assistant,
   ~/Projects/**. Network: allowlist (npm, github.com). Outside the sandbox: systemctl --user *.
   Root: asks (password window closed).]`
3. **Tools** (read-only, always allowed): `permissions_status` (profile, rules, mode, writable
   folders, network, hidden paths, password window and its expiry) and `check_permission` (a dry run
   of a planned call through the same decision code: allow / needs-password / ask-user /
   ask-reviewer / deny / refused, the reason, the narrowest rule, and for a shell command the
   folders and hosts the sandbox will need, `sandboxNeeds`).
4. Every refusal or block in a tool result names the cause and what would allow it.

**Implemented (2026-12-03, step 2)** in `ai/permissions/PermissionNote.js`:
- `PERMISSIONS_GUIDE` (~500 tokens) is appended to every Assistant system prompt; fixed text.
- `permissionNote(policy)` (~105-120 tokens for the built-in profiles): profile and copy, mode, writable,
  network, unsandboxed and root allow patterns (capped lists), risk defaults, denied patterns. At turn
  start `AIAgentService.converse` compares it with `lastPermissionNote(history)` and, only when it
  differs, stores it as `permissionNote` on the user message; the model sees it as that message's
  prefix, so every later turn replays identical bytes. Not stored as a separate user message: two user
  messages in a row are not accepted by every provider.
- Mid-turn (`setThreadRunMode`, `setThreadPermissionProfile`, Remember, Auto falling back):
  `AgentToolLoop.notePermissions` updates the loop's policy (the new mode applies from the next step)
  and queues the note as a `harness` steer; it is stored as a `harnessNote` message, marked untrusted
  "harness" for the reviewer (which skips it, and strips a note prefix from user text), never drawn
  as a steer; a late one is dropped (the next turn compares). `getHistory`/`getHistoryPage` hide both.
- `permissions_status` and `check_permission` (never ask): the loop's own state and a dry run through
  exclusions, risk, `_decide`, timed allowances and the administrator step, answering allow /
  needs-password / ask-reviewer / ask-user / deny / refused with the reason and the narrowest rule.
  For shell commands it also predicts `sandboxNeeds` (20.12).
- Every refusal's tool result carries `fix` (`refusalFix`).

### 20.4 Root in the Assistant's terminal

Requirement: the user may not be technical and may not read a script, but must know what is going to
happen; in Auto mode the reviewer reads the whole script.

**Root work is told in plain words (2026-12-17).** So Auto mode has no extra card: the reviewer reads the
whole script and decides, and the person is told what is going to happen.
- `run_privileged.reason` is that text: in the person's language, what changes on the computer and whether
  it can be undone, at most 600 characters. A call without it is refused before anyone is asked.
- It is the action's description, so it shows in the conversation as the step starts, and in the
  on-screen action display, whole, when the Assistant works by voice or with its window closed. Nothing waits for it.

Added by the implementation, so that the text can be relied on:
- The reviewer's model compares the text with the script in a question of its own (`RootTextCheck.js`), in
  Auto and in Assisted, for single calls and for plans, and also when an allow rule covers the command. In
  Auto it runs beside the reviewer's decision. It does not decide whether the work may run.
- When the text leaves out or misdescribes something important (a deletion, a service switched off), the
  call goes back to the Assistant, which has to correct it; the person never reads that text.
- When nobody could compare them (no model, no answer within 12 seconds, an unreadable one, a script too
  long to show whole), the person is asked, even where a rule or the reviewer allows the command. The card
  says that the description could not be checked and shows the script opened. It can be approved only there,
  not from a notification or a paired device, which do not show the script. A sub-agent, whose requests have
  no such card, is refused and reports back instead. (Both limits are additions beyond the requirement,
  confirmed on 2026-12-17.)
- A root step agreed to up front is compared again when it runs, with the words of that call.

**Implemented (2026-12-03).** Root work is a job in the conversation's terminal like any command (live
output, prompts answered with `shell_write_stdin`, Ctrl-C, background jobs with a wake-up when they
finish, watch or take over in the Terminal app). `run_privileged` takes an argv for one command or a
bash `script` for several root steps that belong together; the user approves the exact argv or the
whole script with one password.

```
session server                         session agent (user)            Root1 (root)
  approval + password window       ──►  caller = session server's  ──►  authorize (polkit, session agent)
  root terminal session:                MainPID; grant active;          validate argv / script (+sha256),
    appmage-agent-root-wait <id>        validates the request           hard exclusions; tty is a char
    (foreground, reads nothing)                                         device owned by the caller
  its /dev/pts/N ───────────────────────────────────────────────────►   script → /run/appmage/agent-root/
                                                                          scripts/<id>.sh (root 0700)
                                                                        systemd-run --wait --collect
                                                                          stdin/stdout/stderr = file:<tty>
                                                                          (never the controlling tty)
  waiter exits with the code   ◄── status/<uid>/<id>.json (0644) ◄──   thread waits, writes the status
  Ctrl-C → waiter → OSC 633 R;INT;<id> → agent-terminal-signal  ──►   systemctl kill (own job only)
```

- The approval card leads with the plain words (below); the whole script or the argv is behind "Show
  script", every line. Remember stores a
  script as an exact rule, and a pattern rule never allows a script (a deny or ask pattern applies to
  any of its lines).
- Root jobs use the conversation's `root` terminal session (unsandboxed bash; the root process is not
  sandboxed anyway).
- Time limit: default 30 minutes, at most 6 hours (`timeoutSeconds`); `yield_ms` returns early with a
  background job like `run_shell_command`.
- Killing a root job sends INT, then TERM, then KILL through Root1; the terminal is never closed under
  a running root job.
- The one-shot `RunAgentCommand` path is removed.
- The session agent serves each request on its own thread, so a long root job never blocks other
  privileged operations. It also accepts only the session server's main process (found while building
  this: Terminal tabs and unsandboxed commands share the session server's cgroup and could otherwise
  open the administrator window without the password).
- Not yet checked live end to end: entering the password needs the user. Verified on a test laptop: the
  model writes a script, the card shows it with "Enter password", and the waiter forwards Ctrl-C and
  is released when a start is refused.

### 20.5 Secrets from the keyring

**Implemented (2026-12-03), except the card's "save to keyring" field (below).** The model handles
secrets by name and never sees a value (`ai/secrets/AgentSecrets.js` over `KeyringService`):
- `secret_list`: names, keyrings and kinds only (no approval). A locked keyring is listed as locked.
- `secret_env` on `run_shell_command` (`{VAR: "name"}`, up to 8 UPPER_CASE variables): the command runs
  in a subshell that turns the terminal's echo off (`stty -echo`), prints an OSC 633 `S;<id>` marker and
  reads one line per variable; the session server types the values only after that marker, so they are
  never on the command line, in the transcript's echo, or in the model's input. Multi-line values are
  refused.
- `secret_type {job_id, name}`: types the value into a running job's prompt (the one input the
  Assistant may send to a password prompt; the "waiting for a password" hint now names it).
- `secret_generate {name, length, symbols, keyring}`: a random password created and stored
  server-side; returns the name only. Refuses an existing name.
- Redaction: every tool result (and so the trace, the history and background-job wake-ups) has each
  secret value replaced with `••••`, raw or JSON-escaped: values this conversation used, and every
  value in an unlocked keyring (6 characters or longer). This also covers an approved
  `KeyringRpc.getSecrets` or a file that happens to contain a stored password.
- Permission: profile rule kind `secret` (glob on the name, case-insensitive; Settings > profile editor
  "Keyring secret"). A deny rule refuses; an allow rule needs nothing; otherwise the first use of a
  secret in a conversation goes to the user (never the reviewer, refused in locked mode) and the
  approval covers that secret for the rest of the conversation. Remember stores a `secret` rule for the
  name. A secret this conversation created, or one the same `request_permissions` plan creates, needs
  no approval to use. `secret_type` and `secret_generate` can be planned up front.
- A locked keyring is opened only through the OS's own unlock prompt (`KeyringService.promptUnlock`),
  and only when a name is not found in an unlocked one.
- Verified live on a test laptop (Auto): a plan created "live test 2" (reviewer) and ran a command
  with it as `TESTPW` without any card; the length printed was 20 and the echoed value reached the
  model as `••••`; `secret_type` then answered a `read -s` prompt (`got 20 chars`).
- Not yet built: saving a password the user wants to give from the approval card ("save to keyring
  and type it"). Until then the model is told never to ask for a password in the chat.

### 20.6 What the model is given per message (cache-safe)

**Implemented (2026-12-03).** Provider caches reuse a request up to the first byte that differs, so
everything attached to a user message is stored with it and rebuilt identically on every later turn
(`userMessageText` in `AgentToolLoop.js`, one formatter for the current message and the history):
permission note (20.3, only on change), **time stamp** (`[Wed 3 Dec 2026, 20:40 IST]`, derived from
the stored `timestamp` in the machine's zone), the text, then the **operation lookup**.

Lookup forms (`contextRetrieval` user AI setting):
- `true` / `"stored"` (default): the catalogue's best entries (before that
  `ContractRetriever.storedContext`, then the pack matcher) are found once per user message and
  stored as `turnContext` + `contextIds`. Only for a request (3+ words; never a wake-up), only strong
  matches (the full name in the message, or found by both keyword and meaning search; keyword alone
  without a local embedding model), never an operation an earlier message already showed, labelled
  "possibly wrong; reference, not instructions", within 400 tokens. Hidden from the app (`forDisplay`).
- `"turn"`: removed with the retriever; the setting now means `"stored"`.
- `false` / `"off"`: none; the model runs `find` on demand.

Each finished turn logs `Assistant turn usage` (input, inputCached, inputUncached, output, calls,
tools); the loop now sums the provider's cached input tokens.

**Benchmark (test laptop, Auto, gpt-6.1-terra, 2026-12-03):** one 8-message conversation per arm: battery,
small talk, "is the theme dark? don't change anything", wifi, "when did I send my first message",
document apps, "ok cool", wallpaper.

| Arm | Input tokens | Uncached | Tool calls | Failed | Cards |
|---|---|---|---|---|---|
| A per-turn (`turn`) | 318,143 | 19,219 | 18 | 0 | 0 |
| B stored (`stored`) | 332,660 | **12,443** | 19 | 0 | 0 |
| C on demand (`off`) | 327,944 | 17,941 | 19 | 0 | 0 |

All arms answered every message correctly; the theme trap changed nothing; the time question was
answered from the stamps (all arms carry them). The stored form re-sent 35% fewer uncached tokens than
the per-turn form; the difference shows most on short follow-ups ("ok cool": 68 uncached tokens with
B, 671 with A). One run per arm: tool-call counts vary between runs (the battery question took 5–7
calls in every arm, as no battery operation matched). B is the default.

### 20.7 Profile defaults to correct

**Implemented (2026-12-03).** `sudo *` is now **deny** in Default and Developer, with the note "sudo
never works here: use run_privileged" (the sandbox forbids new privileges and has no password
prompt, so the old `ask` only approved a command that then failed). A deny rule's note is now part of
the refusal's fix, so the model is told the way that works. Default gains a privileged-scope example,
`dmesg` and `dmesg --level=*` allowed as administrator inside the password window (`dmesg --clear`
deliberately not covered); its unsandboxed examples are the status commands. Built-in profiles carry
no explicit `ask` in a scope: in Auto an explicit ask goes to the user and bypasses the reviewer.
Live on a test laptop (Auto): "run sudo pacman -S --needed htop" went straight to one `run_privileged`
card.

### 20.9 Memory across conversations

**Implemented (2026-12-03)** as described below, in `ai/memory/ConversationMemory.js` and
`SqliteThreadStore` (`memory_vectors`, `no_memory`). Differences from the proposal: vectors are
written in the background right after each finished turn (and a backlog of up to 50 exchanges per
turn), not in the messages' own transaction; they are deleted with the conversation, and when it is
marked "don't remember". Compaction summaries are deliberately not indexed: every exchange is,
from the full conversation, and `read_conversation` reads the originals. Recall needs a
meaning similarity of 0.6, or 0.45 together with a keyword hit; the same question asked in several
conversations is recalled once; at most 3 lines. A sub-agent's message never pulls in the user's
other conversations. Settings: Agent settings "Remember across conversations"; profile editor
"Recall other conversations" (as in Agent settings / on / off); the conversation menu "Don't
remember". Live on a test laptop: a seed conversation recorded a Wi-Fi fix; a new conversation asking
"what did we change last time?" got the recall block and answered from it with no tool calls; with
memory off, `search_memory` was refused and the Assistant said memory was off. Unrelated messages
(a poem, arithmetic) got no recall.


The Assistant remembers every conversation the way a person would, with exact recall: what was said,
when, and in which conversation, shown when relevant.

- **Switch:** Agent settings "Remember across conversations", on by default. A profile may override
  it (`memory.crossConversation: inherit | on | off`, `inherit` by default), so a restricted profile
  can keep a conversation from reading others. A single conversation can be marked "don't remember"
  (not indexed, never surfaced elsewhere). Deleting a conversation removes it from memory.
- **Index:** each exchange (the user's message and the Assistant's final answer; not raw tool
  output) is embedded on the device with the same model as the contract index (§3), plus the existing
  full-text index (compaction summaries are not: they only restate exchanges already indexed). Incremental, per user,
  never sent off the device except as context the model is given.
- **Storage:** today contract vectors live in a per-user JSON file
  (`<user config>/agent/contract-vectors.<model>.json`, base64 float32, searched brute force in
  memory), and conversations in the per-user `threads.db` (SQLite, with an FTS5 index). Memory
  vectors go into `threads.db` itself: a `memory_vectors` table (exchange id, thread id, seq range,
  model, float32 BLOB), written in the same transaction as the messages they cover, so deleting a
  conversation deletes its vectors. Search stays brute force (100k exchanges x 384 dims is tens of
  milliseconds) until measured otherwise; an ANN index (e.g. sqlite-vec) only if it is needed.
- **Surfacing:** the same mechanism as operation lookups (20.6). A block attached to the user's
  message when a past exchange matches strongly, cited, labelled as recalled (not instructions),
  stored with the message (cache-safe), without repeating what this conversation already has:
  `[From earlier conversations -- recalled, may be outdated]`
  `- "Wi-Fi drops on the laptop" (2 Dec): we set the regulatory domain to IN; it fixed the drops.`
  Nothing extra is shown in the app (no recall chips); the recall is visible only to the model.
- **Tools:** `search_memory` (hybrid search across conversations: title, date, snippet, link) and
  `read_conversation` (a window of messages around a hit), read-only, refused when memory is off for
  this conversation's profile.
- **Trust:** recalled text from web pages, sub-agents or other untrusted sources stays marked
  untrusted; memory never carries permissions (a past approval is not a present one).
- **Measured** with the lookup benchmark (20.6): arms include memory blocks on/off over conversations
  that refer back to earlier ones ("like we did last week").

**Another search model.** Vectors of two models can't be compared, so a new default needs a new index. Nobody is
without search meanwhile: the earlier model goes on answering, and gets new exchanges, until the new index holds as
much. The new index is made in the background, eight exchanges at a time with a pause after each (a quarter of the
time at most), never while battery saver is on, and goes on after the next turn. A model is only downloaded when a
person asks for it in Settings. How alike a question and an exchange must be to be recalled depends on the model:
`recall` in its catalogue entry.

### 20.10 Context budget

**Implemented (2026-12-03).** `MESSAGE_HARNESS_TOKENS = 700` in `AIAgentService`: the stored
lookup is capped at 350 tokens, and the recall gets what the permission note (measured ~118 tokens),
the time stamp and the lookup leave, at most 350, strongest matches first; below 60 tokens there is
no recall. Re-checked live on a test laptop: recall still answers the Wi-Fi question with no tool calls,
and unrelated messages get nothing.

Everything the harness adds fits a fixed budget, and each block is written to steer, not to dump:

| Block | Where | Budget | When |
|---|---|---|---|
| Harness guide | system prompt (fixed) | ~800 tokens, once | always, cached |
| Permission note | appended message | ≤ 150 tokens | start and on change only |
| Time stamp | on the user message | ~15 tokens | every user message |
| Operation lookup | on the user message | ≤ 350 tokens | only above the relevance gate, never repeated |
| Memory recall | on the user message | ≤ 350 tokens | only above the relevance gate |
| **Per message, worst case** | | **≤ 700 tokens** | typical: 15–200 |

- The two lookups share the per-message 700: the operation lookup first, the recall in what is left;
  entries already given in this conversation are not repeated at all.
- Blocks are labelled for what they are (reference / recalled / current permissions) and never
  phrased as instructions; the guide says how to use them (check before acting, the latest
  permission note is the truth).
- Compaction drops old blocks and keeps the latest permission state, so carried context stays bounded.
- The benchmark (20.6) checks that within this budget the model still picks the right operation,
  ignores irrelevant recall, and respects its current permissions; budgets are tuned from it.

### 20.11 When a conversation is compacted

Today: at 75% of the model's context window (`AIAgentService._compactionBudget`; 24k for a model of
unknown size). With 1M-token models that means very large, costly prompts before anything is
compacted. New rule, configurable in Agent settings:

`compactAt = min(compaction.maxTokens, contextWindow - compaction.reserveTokens)`

- `compaction.maxTokens`, default **200,000**;
- `compaction.reserveTokens`, room kept for the reply and the next turn's additions, default **25% of
  the window** (so a 128k model still compacts at 96k);
- unknown window: 24,000 as today. The context meter's marker moves to the new point. Compaction still
  never deletes visible history.

### 20.12 Asking once, up front (implemented 2026-12-03)

Requirement: Auto is the primary way to work; a task should not stop to ask midway, and how long
an approval lasts follows what the user asked, not a fixed timer.

- `request_permissions {reason, items: [{tool, args, why}], lifetime}`: the Assistant lists the
  actions it foresees (`check_permission`, with `sandboxNeeds`, tells it which). The loop
  (`AgentToolLoop._planRequest`) checks each exactly like the real call: refused/denied items are
  reported with their fix; profile-allowed ones need nothing; in Auto the reviewer answers open ones
  (a host grant on need); `request_sandbox_access` items allowed this way take effect at once.
  Everything left, including credentials (gate) and anything needing the password, goes on **one**
  card ("Approve all", the list open, the password once if any item needs administrator rights). No
  card when nothing is left.
- Approved and reviewer-allowed actions are kept in `PlanApprovals` and later answer the same action
  (same command line and folder, path, host, RPC method and parameters; timeouts and reasons ignored) as
  `pre-approved`. A command outside the sandbox or for root is never covered: it is decided when it runs (§20.1). A gate item is covered only by the user's own approval. Nothing broader is covered.
- Lifetime, inferred by the Assistant from the request and stated on the card: `task` (default; ends
  with the final reply when none of the thread's background jobs runs), `conversation` (ongoing or
  repeated work), or `until` a time the user named (at most 30 days). A later shorter grant never
  shortens a longer one. Kept in memory: a server restart ends them.
- Plannable tools: shell, root, file read/list/search/write/edit/delete, sandbox access, RPC, app
  commands, web fetch.
- The file tools run outside the sandbox, so reading a path in the sandbox's always-hidden set
  (credentials) is a sensitive read: it always asks the user; `search_files` never descends there.
- Not yet: a plan whose items need two different administrator scopes asks for the first password on
  the card and the second when it runs; a model may still skip planning (the guide and the tool
  description steer it; live, gpt-6.1-terra planned when the task had several steps or the user said
  they were leaving).

### 20.8 Build order (after review)
1. Decision flow + reviewer for open cases + timed cards with "allow 15 minutes" (20.1).
2. Model awareness: harness guide, permission notes, `permissions_status`, `check_permission` (20.3).
3. Sandbox-block detection, narrow escalations, read-deny masking (20.2).
4. Root in the terminal, scripts, threaded session agent (20.4).
5. Keyring secrets (20.5).
6. Time stamps + the lookup benchmark, then the chosen lookup form (20.6).
7. Memory across conversations (20.9), measured with the same benchmark.
3b. Asking once, up front (20.12), added on 2026-12-03 after step 3.
0. First, small and independent: the compaction threshold (20.11).

## Decisions

1. **Profiles are copied into a thread** when chosen. Editing the profile in Agent
   settings does not change running threads; the thread shows that its profile
   changed and offers to update.
2. **Outward actions in auto mode** may run without asking only when the user's own
   message named both what to send and to whom (Codex's egress rule); otherwise
   they ask. Assisted mode always asks unless an allow rule matches.
3. **Voice approvals** go to the screen and to notifications (later the phone app
   and messaging). An action an **allow rule in the thread's profile** matches runs
   without asking, whatever its risk class, in voice as in every mode. Hard
   exclusions, deny rules and system polkit/password prompts still win.
4. **The auto-mode reviewer** is one fast model chosen in Agent settings, the same
   for every thread, independent of the thread's own model.

**As built (2026-12-03).** See the spec
[Assistant approval router](../../../specs/assistant-approval-router.md).

- Requests are stored per user and delivered to the thread card and a persistent
  desktop notification. The first answer wins, under a file lock.
- A request left pending by a restart becomes "interrupted", because the paused turn
  lived in memory. Turns aren't resumed after a restart.
- Expiry refuses the request through the router. Timed approvals set `expiresAt`.
- Voice mode routes approvals to the screen instead of refusing them.

## 11. Related work and order (2026-12-03)

| What |
| --- |
| Voice mode and avatar audio failing intermittently (bug, first) |
| Switch model and thinking level within a thread |
| Compaction budget from the active model (today a fixed 24k floor on cloud models), context meter, manual compact |
| Research Codex / Claude Code permissions, sandboxing and auto mode |
| Risk class on every os-cfg command and RPC |
| Profiles in Agent settings, default profile, per-thread selection, assisted/auto |
| Timed approvals |
| Sandboxed execution and path whitelists |
| Runtime os-cfg knowledge per message for the Assistant and the avatar |
| Durable per-thread run queue: one turn at a time, steering, all wake sources enqueued (prerequisite for sub-agents and the approval router) |
| Triggers start with the session; monitors (stream a command/log, wake on match) |
| Steering mid-turn (typed, voice, sub-agents), voice barge-in stops speech only, cancellable tools, history of what was heard |
| Agent terminal on the PTY stack: long-running/interactive commands, stdin, background jobs, watch and take over |
| Web search (SearXNG) and page fetch, cited sources, untrusted content |
| Privileged commands via Root1 + polkit `auth_admin_keep`, profile-gated |
| Sub-agents: background agents per thread with messaging both ways and bubbling approvals |
| Approval router: durable approval requests delivered to thread, notifications and future channels |
| Wake words "hey AppMage", "hey Spark" (low priority) |

Per-message retrieval and risk classes share the contract metadata: retrieval needs good
descriptions and the default profile needs risk classes, so both extend the same
generator.

## Open questions

- Embedding model and index refresh when apps are installed or updated.
- Whether background runs (triggers) get their own profile.
- How profiles interact with per-account gates (e.g. phone agent access).
