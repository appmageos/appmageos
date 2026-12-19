---
schemaVersion: 1
id: architecture/specs/assistant-sub-agents
title: Assistant sub-agents
description: How an Assistant conversation runs background sub-agents -- durable two-way mailboxes, a scope narrowed from the parent, approvals bubbling to the root conversation, restart behaviour, and voice delegation.
guide: architecture
version: 0.1.0
created: 2026-12-03T07:21:58.495Z
updated: 2026-12-03T07:21:58.495Z
tags: [assistant, sub-agents, permissions, voice]
links: []
last_updated: 2026-12-03
maturity: preview
---
# Assistant sub-agents

The design is in
[Assistant context retrieval, permission profiles and run modes](../design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes.md)
§9.

Code (in `system-ui-server/src/server/`):
- `ai/subagents/SubAgentManager.js`: the mailbox, lifecycle, limits and tools;
- `ai/subagents/SubAgentScope.js`: narrowing of profile, mode and tools;
- `AIAgentService` "Sub-agents" section: policy, tool filter, wake turns, approval labels, RPCs;
- `AgentToolLoop`: offered tools, the voice budget, the untrusted mark;
- `AutoModeReviewer.transcript`;
- `CustomRealtimeVoiceEngine.deliverBackgroundEvents`.

Client: `apps/agent/src/client/components/AgentSubAgentsPanel.js`.

Tests: `tests/agent-subagents.test.js`, 18 tests.

## Model

A sub-agent is a hidden thread, `subagent-<id>`, which is left out of `listThreads`. Its
turns run through the normal run queue (kind `subagent`) and tool loop. The record
lives in `<config>/ai-agent/subagents.json`, written under a file lock. It holds:
- id, name, parent and root thread, depth, task;
- model, backend, thinking level;
- mode, narrowing, tools;
- status: `running`, `waiting-approval`, `waiting-answer`, `idle`, `stopped`, `failed` or
  `closed`;
- the event mailbox, the parent-message inbox, and `ackedSeq` / `inflightSeq`.

Limits (`SUBAGENT_LIMITS`):
- depth 2;
- 4 active per root conversation;
- 8 open per parent;
- the last 120 events kept, and never one the parent hasn't seen.

## Scope: never wider than the parent

`resolvePermissionPolicy(child)` is the parent's policy, resolved recursively, with
`narrowProfile` and `narrowMode` applied:

| Narrowing | Effect |
| --- | --- |
| `deny` / `ask` rules | Added in front. They beat allow rules in `matchRules`. |
| `readOnly` | Keeps only fileRead allow rules; non-read risk classes deny by default. |
| `network` | Only narrower: none < allowlist < all. |
| `hosts` | Only hosts the parent already allows. |
| `mode` | `inherit`, `assisted` or `locked`, and never looser than the parent. `auto` can't be requested; a child runs in auto only by inheriting it. |
| `tools` | An allowlist, intersected with the parent's allowlist. |

The tool loop offers only the allowed tools and refuses any call outside them. A
child gets `report_to_parent`, and gets the sub-agent tools only while its depth is below
the limit. `update_agent` changes the scope from the next step.

## Mailbox

**Child → parent events:** started, progress, message, question, approval_needed,
result, failed, stopped. Each has a per-agent sequence number.

The waking ones are question, result, failed, stopped, and urgent messages. A stop the
parent asked for is stored but silent. Each is delivered:
- to a parent waiting in `wait_agents`, at once;
- to a parent mid-turn, at its next model boundary, as a steer marked `source: subagent`;
- otherwise, as one coalesced run-queue item (`subagent:<thread>`, durable). When it starts,
  it takes every unseen event and acknowledges them after the turn finishes.

So delivery is at least once. A restart between take and acknowledge sends them again.
Nothing at or below `ackedSeq` is ever sent twice.

**Child event text is untrusted.** It is framed as `[SUB-AGENT EVENTS] … not from the
user …` and stored with `source: "subagent"`. In the loop it carries a non-enumerable
`untrustedSource` mark that never reaches a provider. The auto-mode reviewer shows such
messages as `UNTRUSTED SUBAGENT OUTPUT`, and never as `USER`.

**Parent → child:**
- `send_message`: next step if running; it answers an open question or resumes a stopped
  agent; otherwise it is queued and rides on the next turn.
- `followup_task`: starts a turn.
- `interrupt_agent`: aborts the current tool step, plus an optional message.
- `update_agent`: model and thinking level from the next turn, scope from the next step.
- `stop_agent`: keeps state; children are stopped too.
- `resume_agent`: works for stopped, failed and closed agents.
- `close_agent`: messages are then refused with `SUBAGENT_CLOSED`.
- `list_agents`.
- `wait_agents`: ends on an event, a timeout (default 60 s, at most 600 s), or the user
  sending a message.

## Approvals

A child's pending approval goes through the approval router with:
- `threadId` = the child, so it resumes there;
- `rootThreadId`, `subAgentId`, `subAgentPath` (the agent names from the root);
- a description prefixed with `Sub-agent "a › b":`.

The parent gets an `approval_needed` event. It is told, not asked: it can't answer.
The root conversation's panel and the desktop notification both answer through
`AiAgentRpc.answerApproval`, and the first answer wins.

## Lifecycle

- **Restart:** `startWakeSources` runs `restore()`. Running and waiting agents become
  stopped, with a stopped event that wakes the parent. Their approvals are already
  interrupted by the router.
- **Thread closed or deleted:** `deleteThread` closes every agent under it, at all depths.
  Their histories remain.

## Voice

Voice turns get `VOICE_DELEGATION_PROMPT` and a budget of
`VOICE_DIRECT_TOOL_BUDGET` = 2 direct tool calls. A third direct tool call is refused,
with an instruction to use `spawn_agent`. Sub-agent tools don't count against the
budget.

When the parent thread has a live voice session, wakes go to
`CustomRealtimeVoiceEngine.deliverBackgroundEvents`. It waits until the user isn't
speaking and no answer is playing, then speaks the events as their own turn, marked
untrusted, and acknowledges them afterwards.

## Interfaces

- **RPC:** `AiAgentRpc.listSubAgents({ threadId?, includeClosed? })` (read) and
  `AiAgentRpc.controlSubAgent({ agentId, action: stop|resume|close, text? })`
  (local-write).
- **CLI:**
  - `os-cfg agent subagents list [--thread <id>] [--open] [--json]`;
  - `os-cfg agent subagents stop|close <agentId>`, `resume <agentId> [text...]`.
- **UI:** the conversation's sub-agent panel, above the timeline. Each row shows status,
  model and progress, with Stop/Resume and Close. The sub-agents' approval requests
  appear there with Approve/Deny. It updates live from `agent:subagent-update` and the
  approval events.

## Verified live (test laptop, 2026-12-03, real model)

- **Spawn:** the Assistant spawned "docs size check" (read-only).
  - Its `du` pipeline asked for approval.
  - The request reached the root thread as `Sub-agent "docs size check": Run shell
    command: …`, with `rootThreadId` set.
  - It was denied. The sub-agent's result woke the parent, in a turn stored with
    `source: subagent`, and the parent summarised it.
- **Question round trip:** a `followup_task` made the sub-agent ask the parent a
  question. The woken parent answered with `send_message`. The sub-agent replied
  "report for Music", and that result woke the parent again.
- **Restart:** `user-session-server@1000` was restarted while a sub-agent waited on
  approval, with nobody using the Assistant. The sub-agent was marked stopped, and the
  parent was woken and said it can be resumed.
- **Closed agent:** `os-cfg agent subagents close` worked. The parent's `send_message`
  to the closed agent returned `SUBAGENT_CLOSED`.
- **Panel:** in the live Assistant window, the panel showed "Sub-agents · 1 running",
  a "Needs approval" row, and the labelled request. Clicking Deny there refused the
  write, so no file was created.
- **Delete:** deleting the conversation closed all three of its sub-agents.

Not covered live: a spoken voice session. The delivery and the budget are covered by
unit tests.

