---
schemaVersion: 1
id: architecture/design/subsystems/ai-abstraction/assistant-tool-engine
title: Assistant Tool Engine
description: One command set for people and agents (os-cfg and the os tool run the same server-side command packs), five AppBuilder-style direct tools, per-agent profiles, and a cache-stable prompt layout. Voice under 2,000 tokens, text and backend under 4,000.
guide: architecture
version: 0.1.0
created: 2026-12-04T15:11:55.229Z
updated: 2026-12-04T15:11:55.229Z
tags: [assistant, tools, os-cfg, voice, prompt-caching]
last_updated: 2026-12-25
maturity: planned
---
# Assistant Tool Engine

Agreed with the user on 2026-12-04. Replaces the Assistant's 48 direct tools with one command
set shared by people and agents, a handful of AppBuilder-style direct tools, and a prompt layout
that providers can cache.

## Why

Measured on the test laptop (2026-12-04), one voice turn ("what is the time now?"):

| | Value |
|---|---|
| Tools offered | 48 (52,538 characters of definitions, about 13,000 tokens) |
| Prompt per model call | about 20,000 tokens, 0 cached |
| Model calls | 2 (a `date` command, then the answer) |
| First spoken word | 11.3 s (20 s for a goodbye) |

Speech to text and text to speech took under a second. The model calls were the delay, and
the tool definitions were about two thirds of every call. The typed Assistant and the background
agents pay the same.

## Decisions

1. **One command set.** Command packs live in the session server. The agent's `os` tool runs
   them in-process (milliseconds, no process, no socket). `os-cfg` becomes a thin client that
   asks the server to run the same command over its session connection. The agent uses `os`
   directly, and `os-cfg` only inside scripts and terminal work.
2. **One tool, `os`, for every agent** (decided 2026-12-04, replacing a plan for seven direct
   tools). Files, the terminal, the voice card and the phone call are command namespaces too. A
   command that does not perform behind `os` can come out as a tool of its own; none has yet.
3. **Profiles** choose the command grants, the base prompt and the context for each kind of
   agent: voice, text, background, phone. The tool list is the same for all of them.
4. **The prompt never changes within a conversation** except at the end. Tools are fixed per
   profile; per-turn items go in as messages before the user's message.
5. **Kept as they are:** the sandbox, permission profiles, approvals and run modes, the approval
   router, events (tool activity, turn progress, voice card), sub-agents, triggers, memory index.

## One tool

`os({ cmd, args, view })` is the only tool definition any agent sees (about 120 tokens). Each
call is resolved by the command registry (`ai/commands/`) into one of:

- **a result**: help, search, a stored ref, or an error with the command's help. Nothing to approve.
- **operations**: the same internal operations the loop has always decided and run
  (`os_rpc_call`, `read_file`, `run_shell_command`, `spawn_agent`, ...). They go through the
  unchanged pipeline: exclusions, risk, the profile's rules, approval cards, password step,
  remembered rules, events and audit. The tool reply is named `os`.

**Batches.** File reads, listings, searches and changes may run several in one call
(`files read` with several paths, `files edit` with several edits). Each item is checked on its
own; items allowed outright run in order; the first that needs the user or is refused stops the
batch, and the model is told to send it alone, where it gets the normal card. Only an
ask/review decision outside a gate can be covered by a timed allow or an approved plan, exactly
as for a single call. Any other kind of multi-operation command is refused (`NOT_BATCHABLE`).

**Grants come first.** A command outside the profile's grants is refused before any permission
decision, and is not listed in its help. `agent permissions request` and `agent permissions
check` translate `os` commands into the operations they will run, so an approved plan matches
the later calls exactly.

## The `os` tool

```
os({ cmd: "calendar events", args: { from: "today", limit: 5 }, view: { fields: ["title", "start"] } })
os({ cmd: "agent spawn", args: { task: "Summarise my unread mail and draft replies" } })
os({ cmd: "web search", args: { query: "weather in Chennai" } })
os({ cmd: "calendar --help" })
```

- **Command packs.** One module per namespace: each command has a path, a one-line description,
  a zod schema for its arguments, a risk class (`read`, `local-write`, `outward`, `destructive`,
  `privileged`), optional examples, an optional docs topic, and a handler `(ctx, args)`.
  Handlers call RPCs through `ctx.rpc`, which is the in-process router for the agent and the
  session connection's router for `os-cfg`; either way the caller's identity is checked.
- **Generic validation.** `args` are validated against the command's schema. A failure returns
  the field errors and the command's help, so the model corrects itself in one step.
- **Discovery.** `help`, `<namespace> --help`, `<command> --help`, and `search <words>`. Results
  arrive as tool results at the end of the conversation, so the tool list never changes.
- **Compact output** (from AppBuilder `AICmd`): `view.limit`, `view.fields`, `view.search`,
  `view.format`. A large result is stored and returned as a reference (`os read <ref>`).
- **Grants** per profile: command-path patterns (`calendar *`, `agent subagents list`). A command
  outside the grants is neither listed nor run.
- **Approvals** from the risk class through the existing approval flow; profile allow and deny
  rules apply to `os` commands exactly as to `os-cfg` lines today.
- **Conversation identity.** Commands that act for the conversation (stop *my* sub-agent, request
  *my* permissions) receive the thread from the tool loop, never from arguments. From a sandboxed
  script, the existing `os-cfg` broker supplies it.
- **CLI.** `os-cfg <command>` asks the server to run it (`CommandRpc.run`) and prints the result;
  `--help`, `os-cfg commands` and the catalogue's `cli` source come from the packs, so the
  CLI, the agent and the docs cannot drift. Commands that are local to the machine (memory
  snapshots from `/proc`, `homectl`, autologin, transpiling) stay in the CLI.
- **Web APIs** (later) are packs under `api`, generated from an API registry; the server makes the
  call and injects credentials from the keyring; the model never sees a token.

### Namespaces the tools move into

| Today | Command |
|---|---|
| spawn_agent, send_message, followup_task, wait_agents, list_agents, interrupt_agent, stop_agent, resume_agent, close_agent, update_agent | `agent spawn`, `agent subagents message / followup / wait / list / interrupt / stop / resume / close / update` |
| manage_triggers | `agent triggers create / list / cancel` |
| request_permissions, request_sandbox_access, permissions_status, check_permission | `agent permissions request / sandbox / status / check` |
| search_memory, read_conversation, search_conversation_history | `memory search / read / thread-search` |
| web_search, web_fetch | `web search / fetch` |
| secret_list, secret_type, secret_generate | `secrets list / type / generate` |
| grant_file_scope | `files grant` |
| run_privileged | `admin run` |
| os_rpc_call | `rpc call` |
| os_discover | `contracts search / describe`, `docs list / show / search` |
| os_semantic_ui, arrange_windows | `ui …`, `ui arrange` |
| projects_read, projects_write, creator_context | `projects …`, `create context` |
| phone_call | `voip call` |
| actions | `app actions search / describe / run` |
| avatar_control (full) | `avatar …` |
| knowledge (documents, notes) | `knowledge search / fetch / remember` |

Existing `os-cfg` namespaces (calendar, contacts, record, wallpaper, media, chat, machines,
studio, accounts, …) become available to agents as their packs land.

## Profiles

| | Voice | Text | Background | Phone |
|---|---|---|---|---|
| Tools | `os` | `os` | `os` | `os` |
| Grants | `voice *`, calendar, contacts, chat (read), media, record, wallpaper, web, memory, docs, app actions, `ui arrange`, avatar, `files read / list / find`, `agent spawn`, `agent subagents list / message / stop` | all except `agent report`, `voice *`, `call *` | all except `voice *`, `call *` | `call *` only |
| System prompt (measured, incl. reference) | about 1,170 tokens | about 1,180 | about 1,130 | about 150 |
| Tool definition | about 120 tokens | same | same | same |
| **Budget before history** | **under 2,000** | **3,000 to 4,000** | **3,000 to 4,000** | **about 1,000** |

The quick reference lists each granted, frequently used command on one line with an example,
so common commands need no `--help`. It is part of the fixed prompt and is cached.

Rule in every base prompt: *use `os` for anything that does not need a terminal; use `os-cfg`
only inside scripts and terminal work; read `os docs show <topic>` for procedures.*

## Generated reference and deterministic matching

Nothing about what an agent can do is written by hand:

- **Quick reference.** `quickReference(grants)` lists every namespace the profile may use with
  its commands' usage, in pack order. It is generated per profile, byte-identical for the same
  packs, and part of the cached system prompt. Measured: voice about 250 tokens, text about 450.
- **Per-message suggestions** (text and background only). `suggest(message, grants)` scores
  commands by their path, `intents` (phrases people say) and description: fixed weights, light
  stemming, ties broken by path. No embeddings, so the same message always gives the same
  commands. The block is stored with the message (cached afterwards) and never repeats a
  command the conversation has already been shown. Voice gets none.
- **Completeness tests** (`tests/agent-command-matcher.test.js`): every command with arguments
  has an example, and every example is a valid call; every docs link names an installed guide;
  a table of messages to expected commands passes (it fails if the intents are removed).
- **Prompts** (`ai/prompts/AgentPrompts.js`): persona, identity, how `os` works, the profile's
  behaviour, a short permissions summary, then the generated reference with example calls.
  Measured: voice, text and background about 1,170 tokens, phone about 150. The agent.home
  guide and `agents.md` are no longer pasted in; guides are read with `os docs show <topic>`.
  On a phone call the user's persona is left out: the agent speaks to someone else.

Coverage of every command, the rest of os-cfg, generated per-namespace docs and a larger message
table are tracked separately.

## Prompt layout

Following AppBuilder's `AIAgent` and `DynamicContextService`:

```
system prompt (byte-identical every turn of a profile)
durable context   (identity, summary of recent voice calls; changes rarely)
compaction summary
history
ephemeral context (time, Spark's state, recalled memories, permission notes)
user message
```

Each context item is a provider with a token cap and a surface (durable, ephemeral, off). The
tool list is fixed per profile, so a provider's cache holds from the second turn.
AppBuilder's playbook loading adds tools to the list mid-conversation; that is a cache break and
is not copied.

## Voice behaviour

- **Memory like a person:** this call in full; the last few calls as short summaries (updated
  when a call ends); older things through `memory search`; lasting facts (names, preferences,
  ongoing work) as a small durable block. Implemented in `ai/memory/VoiceMemory.js`: the
  Voice conversation (`avatar-live`) sees only the messages tagged with this call's
  `voiceSessionId`, after a `[Voice memory]` block (last 5 call summaries, up to 20 facts).
  When the voice session stops (`PipeWireVoiceSession.stop`: hang-up, goodbye or stop), one
  model call writes the summary and at most 3 new facts to `<agent config>/voice-memory.json`
  (atomic, file-locked). Secrets are excluded by the summary prompt. Memory off (the thread's
  memory setting) means no block and no summary. Deleting or clearing the Voice conversation
  deletes the file (`VoiceMemory.clear`), and a summary still being written then is dropped:
  no screen lists this memory, so it can't stay behind. The block changes only between calls, so it
  stays inside the cached prompt.
- **Large results:** a result over 16,000 characters comes back as an outline (every field,
  each list as its count and first three items, long text cut) plus a ref; `read <ref>` with
  `view.path` reads one part. Reading a ref never stores a new one.
- **Do it or hand it off:** a single command or lookup is done directly; anything with several
  steps, files, waiting, administration or an outward action is `agent spawn`, said in one
  sentence, and voice keeps talking.
- **Questions are answered on the call** (2026-12-09): a question about this computer or the
  user's own things ("what's using the most memory?", "summarise the email from Ana", "what did
  Kiran ask on WhatsApp?") is a read, and reads are free on a call. A voice turn whose first
  action hands such a question to a background agent, before anything was looked up, gets that
  hand-over refused once (`questionHandedOff` in `AgentToolLoop.js`) and is told to run the read.
  Research, comparisons, work on many items, making things and anything later still go straight
  to a background agent. The hand-over is not a refused change, so after one read it may go.
- **Reads say what is so now:** `SystemRpc.getSystemPerformance` and `listProcesses` sample on
  demand (`SystemMetricsService.sampleNow`, reused for 3 s) instead of returning the subscribed
  sampler's last snapshot, which was empty or hours old when Task Manager was closed.
  `getSystemPerformance` also returns `topMemory` / `topCpu`: the five apps (processes grouped as
  Task Manager groups them) using the most.
- **Background agent budget:** a sub-agent's turn is capped at 60 steps (`SUBAGENT_MAX_ITERATIONS`,
  not the 100 of a typed turn; the longest real one, an app build, took 38). Five steps before the
  cap it is told to finish with what it has and say what is left, so the parent gets an answer;
  the parent can follow up to continue. Skill jobs pass their own limit.
- **A no is an answer** (2026-12-09): after the person declines a change, the same change (tool
  plus method, command or entry) is refused in that turn without asking again; one different
  change may still ask, and after a second no nothing more is asked. Four calls after a no the
  turn is told to stop looking and say it was declined; if it keeps calling tools two more
  times, the turn ends with "You declined that (...), so I've left it as it was."
  (`afterDenial`, `DENIAL_FOLLOWUP_STEPS` in `AgentToolLoop.js`). Before this, a declined
  `StudioRpc.projectPatch` was asked ten times while the model read files up to the 100-call
  limit.
- **Timers on a call** (2026-12-09, s04b): a timer is a scheduled wake-up (`agent triggers
  create` with `inSeconds`). Voice grants it, `list` and `cancel` (unlisted; the hints offer them
  when asked). A timed request ("a ten minute timer", "in 5 minutes", "at 3pm", "remind me") is
  led by the catalogue entry whose inputs take a time, when it scores within 0.4 of the best
  (`TIMED_REQUEST`, `TIMED_NEAR` in `AgentCatalogue.js`); "put a timer widget on my desktop" still
  leads with `placeDesktopWidget`.
- **An invented command names its area:** `mail search` is no command, but its first word
  names an owner; `CommandRegistry._unknown` offers the catalogue entries of that RPC class,
  app or command group first (`do rpc:MailRpc.getMessages`), then the closest others.
- **What the Assistant calls the person** (`addressAs` in the user's AI settings: `name` (the
  account name, default), `nickname` or `none`). With a nickname or no name, the account name
  and home path are not in any profile's prompt (`userLine` in `AgentPrompts.js`), the voice
  memory summary is told not to keep the person's name, and kept lines that say it are left out
  of the memory block. Set it in Settings > Assistant, by asking ("call me Kay", "don't use my
  name": `AiAgentRpc.setAddressAs`, callable by the Assistant), or with the recording fixture
  `assistant-address` (no name during takes; restored after).
- **Ending:** `Voice end` carries the goodbye, so a goodbye is one model call; "close", "hide",
  "go away" count as ending.
- **Spark:** his state (off, hidden, on screen, busy) is ephemeral context each turn; voice
  animates him only when he is present and asked, and says he is off rather than failing.

## Finding and fixing misses

- **Command hints per message:** text and background get up to 4 matches (score 3 or more);
  voice gets up to 2 strong ones (score 5 or more), never `voice` or `call` commands (its guide
  covers ending and showing); phone gets none. The matcher is local and deterministic: about
  0.6 ms per message, its index built at startup. Contractions and possessives ("what's",
  "today's") are not terms -- a stray "s" once matched "that's all" and offered `voice end`.
- **Turn trace** (`ai/diagnostics/AgentTurnTrace.js`): one JSON line per turn in
  `$XDG_CONFIG_HOME/desktop-config/agent/turn-trace.jsonl` (inside the home since 0.3, `~/.config/...`; `appmage-user-dirs <uid> --get config` gives it for any account) (mode 600, rotated at 5 MB): words, profile,
  hints given, hint and recall time, every model call (time, tokens), every step with its
  command and error code, delegation, outcome and reply. Setting `turnTrace`: `on`, `off` or
  `auto` (default: on only when `/usr/lib/appmage/development-mode` exists), so production
  records nothing unless the user turns it on.
- **Report:** `just assistant-turn-report <instance> <uid> [--since 2h] [--profile voice]` lists
  turns worth fixing (failed steps, slow, four or more model calls, unused hints, errors) and
  p50/p90 per profile. Every miss becomes a fix plus a row in the message table.
- **Test sets:** `just assistant-voice-probe <instance> <uid> [set.json]` runs
  `assistant-voice-probe-set.json` (voice) or `assistant-text-probe-set.json` (text; each turn
  can name the command it `uses`). Probe threads (`voice-probe-*`, `text-probe-*`) never route
  approvals to the user and never move Spark.

## Targets

| Measure | Before | Target |
|---|---|---|
| Voice prompt (system + tools) | about 20,000 tokens | under 2,000 |
| Text / background prompt | about 20,000 | under 3,000 to 4,000 |
| Cached share from turn 2 | 0 % | over 80 % |
| Model calls, simple voice turn | 2 | 1 |
| First spoken word, simple turn | 4 to 20 s | under 2.5 s (p50), under 4 s (p90) |
| Goodbye closes the card | 0 of 2 | 10 of 10 |
| Do-vs-delegate on the test set | not measured | at least 18 of 20 |

A scripted set of about 20 voice requests runs through the real voice turn path (as text) and
records timing, tokens, cached share, tools and delegation; it runs before and after each step.
`AgentToolLoop: model call` logs each call's prompt shape and duration (added 2026-12-04).

## Order of work

1. Command pack registry and the `os` tool (validation, discovery, view, grants, risk,
   conversation identity); first packs: `agent`, `memory`, `web`, `calendar`, `contacts`,
   `record`, `app`, `ui arrange`, `docs`. *Done.*
2. `files`, `shell`, `voice` and `call` packs over the existing sandbox and file scope. *Done.*
3. Profiles and their base prompts and quick references; the prompt layout and context
   providers (time, Spark, memory, permission notes).
4. Voice memory (call summaries, durable facts). *Done (2026-12-04).*
5. The remaining tools into packs; `os-cfg` as a thin client over `CommandRpc.run`; the catalogue's `cli` source
   generated from the packs; compact help and docs.
6. The `api` namespace for web APIs.

Steps 1 to 3 are measured with the voice test set before the agent is tested live again.
