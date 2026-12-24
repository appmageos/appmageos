---
schemaVersion: 1
id: architecture/specs/assistant-approval-router
title: Assistant approval router
description: How the Assistant's approval requests are stored, delivered to every channel (thread card, desktop notification, future companion/messaging), answered once, expired and recovered after a restart.
guide: architecture
version: 0.1.0
created: 2026-12-03T06:15:09.841Z
updated: 2026-12-03T06:15:09.841Z
tags: [assistant, approvals, permissions, notifications]
links: []
last_updated: 2026-12-06
maturity: preview
---
# Assistant approval router

The design is in
[Assistant context retrieval, permission profiles and run modes](../design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes.md)
§10. The code is `system-ui-server/src/server/ai/approvals/`, and the tests are
`tests/approval-router.test.js`.

## Request record

When a turn pauses on an action that needs the user (`pendingApproval`), the
`AIAgentService` hands it to `ApprovalRouter.request()`. The record is written to
`<userConfigDir>/ai-agent/approval-requests.json` (mode 0600, under a file lock)
**before** any channel sees it:

| Field | Meaning |
| --- | --- |
| `id`, `threadId` | the paused turn's approval id and its conversation |
| `subAgentPath` | which background task asked, e.g. `["nightly-report"]` for a skill; empty for the thread itself |
| `toolName`, `description` | the action, as shown on the card |
| `risk`, `sensitive` | the operation's risk class when one is known |
| `rule`, `source` | the profile rule that matched and why it asks |
| `required` | `true` now; `false` is reserved for optional requests |
| `createdAt`, `expiresAt` | `expiresAt` is set by timed requests, otherwise null |
| `status` | `pending`, `approved`, `denied`, `expired` or `interrupted` |
| `answeredAt`, `channel`, `reason` | who answered (`thread`, `notification`, `timer`, `system`) and why |

Resolved records are kept for 7 days, at most 200.
`AiAgentRpc.listApprovalRequests` returns them.

## Answering: the first answer wins

`router.answer(id, approved, { channel })` changes a `pending` record under the file
lock and returns `{ ok: true }` to exactly one caller. Every later answer, from any
channel, gets `{ ok: false, code: "ALREADY_ANSWERED", request }` and changes nothing.
The agent turn resumes only for the winner:

- **Thread card:** `AiAgentRpc.resumeToolApproval`. A late click returns
  `{ type: "approvalAnswered", approval }`, and the card closes with "Denied from the
  notification".
- **Desktop notification:** a persistent notification with Approve and Deny. The
  actions call `AiAgentRpc.answerApproval` through `OSNotificationService`'s action
  allow-list. The turn resumes in the background.

Every channel then shows the outcome:
- the thread card closes, or shows the resumed turn;
- the notification is replaced by an outcome entry ("Assistant action denied") that
  stays in the notification center without a toast.

## Expiry and restarts

- **Expiry.** A request with `expiresAt` becomes `expired` at that time. Its turn then
  resumes as a refusal (`onExpire`), exactly like Deny.
- **Restarts.** A paused turn lives in memory, so it can't continue after the session
  server restarts. On first use after a restart, `restore()` marks every record still
  `pending` as `interrupted` ("The Assistant restarted before this was answered, so
  nothing ran.") and tells every channel. An interrupted request can't be approved
  later.

## Timed requests

Any tool that can ask the user takes `approval: "optional" | "required"`. The tool
loop reads it and strips it before the tool runs.
- **The agent decides** whether the task can go on without the action. It can never
  make anything run by waiting.
- **The harness decides** whether the request is timed. It is timed only when all of
  these hold:
  - the thread is in auto mode, and hasn't fallen back to asking;
  - the request is marked `optional`;
  - the profile's countdown for the operation's risk class isn't 0.

The countdown is `approvalTimeouts` in the permission profile, in seconds per risk
class:

| Risk class | Default |
| --- | --- |
| read | 60 |
| local-write | 120 (also used when the risk is unknown) |
| destructive | 300 |
| outward | 600 |
| privileged | 600 |

Users change it in Settings → AI Agent → Permissions → "Optional requests in auto
mode".

A timed request carries `required: false`, `timeoutSeconds` and `expiresAt`. The card
shows a live countdown ("Optional: skipped in 1:28 if not answered").

When it expires:
- The router marks the request `expired` (channel `timer`).
- The turn resumes with `{ skipped: true, noResponse: true }`, which is not a user
  deny.
- The activity row reads SKIPPED, with the reason "no response".
- The agent carries on without the action.

The final message lists what was skipped, with **Do these now**. That button sends a
message asking the agent to do those actions again, and each one asks normally.

Polkit and password prompts are system dialogs, so we never time them.

The notification for a timed request is the router's ordinary one. It pops a toast
only when the Assistant window isn't focused.

## Channel interface

A channel is an object:

```js
{
  id: "companion",                  // short, unique
  deliver(request) { … },           // show it; may be async
  resolved(request) { … },          // show the outcome, whoever answered
}
```

Register it with `router.addChannel(channel)`. Delivery failures are logged and never
stop other channels or the turn.

A channel that accepts answers must:
- authenticate the person before calling `router.answer(id, approved, { channel: id })`.
  The built-in channels rely on the session transport. A companion app or messaging
  bridge needs its own pairing check, and must never accept an answer from the
  conversation it is relaying;
- treat `ALREADY_ANSWERED` as final and show it;
- resume the turn through `AIAgentService.answerApproval`, never directly.

No agent-loop code changes when a channel is added.

**Durable jobs:** outside the conversation, requests no longer go straight to a desktop
notification. The router's second channel is `RoutedApprovalChannel`, which hands each request
to the Assistant's notification router: nothing goes out while the person is looking at that
conversation, presence picks the first channel, unanswered requests escalate, sensitive ones
reach only trusted channels, and the answer withdraws the request everywhere. New outside
channels (phone app, WhatsApp, calls) are notification-router channels, not approval-router
channels. See [Assistant durable jobs and notification router](assistant-durable-jobs-and-notification-router.md).

## An approval covers what was shown

- An approval is bound to the full action. A channel that can't show all of it (cut text, a
  changed file) can't approve it: the request says so and opens the Assistant's window, and the
  server refuses a yes from anywhere else. A no is taken from every channel.
- The sentence for writing or changing a file names the file, not the text, so a yes is given only
  where the card shows the text (`showsAll` in `ActionDescription.js`).
- What a sentence leaves out is marked with "…" (`requestSentence`), and a marked request is approved only in
  the full card. The check goes by the name of each input, so a new input or a new tool counts as left out
  until the sentence says it.
- The sentence says every address a request goes to. When they do not all fit it says how many more there are
  ("and 4 more"), and the request is approved only in the full card. A date in another year is said with its year.
- A yes to use a saved secret lasts for the current task.
- A reminder, trigger or job may do what the person approved when they set it up. Anything beyond
  that asks when it fires.

## The Assistant can't answer its own requests

- An answer is taken only from a page of this session, a notification the person pressed, or their
  phone (`pageOnly` RPCs). A program is refused, whoever started it.

- `os_rpc_call` refuses `AiAgentRpc.*`, and any `NotificationRpc.*` call that names
  an `agent-approval-…` notification.
- Shell text naming `AiAgentRpc`, `agent-approval-` or `approval-requests.json` is
  refused.
- `~/.config/appmage/ai-agent` is masked inside the shell sandbox.

## Voice mode

Voice turns no longer refuse actions that need approval:
- Profile allow rules run them directly, as before.
- Anything that must ask pauses like a typed turn and goes to the thread card and the
  notification.
- The voice engine says "I've put a request on your screen…". Approvals are never
  spoken.

The CLI runtimes (Claude Code, Codex) route their approvals through the same router,
via `AgentPermissionService.onPending`.

