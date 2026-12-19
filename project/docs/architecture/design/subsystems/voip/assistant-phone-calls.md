---
schemaVersion: 1
id: architecture/design/subsystems/voip/assistant-phone-calls
title: Assistant phone calls
description: "How the Assistant places, answers and hands over real phone calls: per-call briefs and outcomes, outgoing and incoming flows, takeover and listen-in in both directions, disclosure, privacy, latency, testing and the v0.3 delivery plan."
guide: architecture
version: 0.1.0
created: 2026-12-11T20:13:40.128Z
updated: 2026-12-12T00:00:00.000Z
tags: [voip, assistant, voice, phone, telephony]
links:
  - architecture/specs/voip-architecture
  - architecture/design/subsystems/ai-abstraction/voice-turn-pipeline
  - architecture/design/subsystems/ai-abstraction/assistant-tool-engine
last_updated: 2026-12-19
maturity: planned
---
# Assistant phone calls

Status: design accepted 2026-12-12 (§13). P0 implemented; P1 in progress. What is built is listed in the VoIP spec's "Assistant phone calls checkpoint"; the
rest of this document is not implemented unless §2 says it already exists. Target: v0.3 (2027-01-01). The goal is
an Assistant that handles phone calls, fully featured.

This document builds on the [VoIP architecture spec](../../../specs/voip-architecture.md)
(media ownership §31–34, handoff §51–53, permissions §102–108). It does not
replace it. Where the two differ, this document is newer and the spec gets
updated when the work lands.

## 1. Goals

1. **Outgoing.** "Call the clinic and book Tuesday, then call the pharmacy to check
   my refill" runs as two calls. Each call has its own objective. The Assistant
   dials, talks, works toward the objective and reports each outcome.
2. **Incoming.** The Assistant answers calls according to the person's rules:
   it screens callers, takes messages, books within limits and answers the
   questions it is allowed to answer.
3. **Takeover in both directions.** The person can take a call from the
   Assistant, or give a call to the Assistant, at any moment. The call does not
   drop and nobody redials. The person can also listen in while the Assistant
   talks, and can tell the Assistant something without the other party hearing it.
4. **Disclosure.** By default the Assistant says that it is an AI assistant
   acting for the person. The setting is configurable, and the default is the
   legally careful choice.
5. **Fully featured.** This covers IVR menus, voicemail, hold queues, retries,
   asking the person in the middle of a call, live transcripts, outcome records,
   parity between os-cfg and the os tool, privacy, prompt-injection defence and
   tests.

Non-goals for v0.3: payments made by the Assistant, recording call audio,
cloning the person's voice, calls through Android/WhatsApp, three-way conference
or attended transfer driven by the Assistant (see §14).

## 2. What exists today (read 2026-12-12)

| Piece | Where | State |
|---|---|---|
| SIP engine | per-user baresip, D-Bus control (`voip/BaresipControl.js`) | Human calls are proven live: register over TLS, dial over the PSTN, answer, hold/resume, history. |
| Call-aware PCM bridge | `subsystems/web-runtime/voip-module/appmage_voip.c` | Media modes `human` / `agent` / `assist`, with per-call RX/TX FIFOs under `$XDG_RUNTIME_DIR/appmage/voip/media/`. |
| Canonical call state | `services/VoipService.js`, `voip/VoipDatabase.js` | States, `mediaOwner`, `intent`, `initiatorThreadId`, an in-memory `transcript`. The history table has **no** intent, outcome or transcript columns. |
| Agent media session | `voip/AgentVoiceSession.js` | Joins the FIFOs to `CustomRealtimeVoiceEngine` (STT, then LLM turn, then TTS, with barge-in). On close it calls `AIAgentService.deliverCallSummary`. |
| RPC | `rpc/VoipRpc.js` | dial/answer/reject/hangup/hold/resume/dtmf/transfer, `agentDial`, `answerWithAgent`, `attachAgent` (agent or assist), `detachAgent`, `getAgentMediaState`. |
| os-cfg / os tool | `ai/commands/cli/voip.js` (shared CliGroup, commit 5ba24066) | `voip status/accounts/calls/history/dial/answer/reject/hangup/hold/resume/dtmf/transfer`, `voip agent dial/attach/detach`. `voip call` is Assistant-only and maps to the `phone_call` tool. |
| In-call commands | `ai/commands/packs/work.js` `callPack` | `call hangup`, `call digits`. Both are tool-only: they appear as **known os-cfg gaps** in `tests/fixtures/os-cfg-os-tool-known-gaps.json`. |
| Phone thread | `voip-<callId>` thread, `AgentProfiles.PROFILES.phone` (grants `call *` only), `AgentPrompts.PHONE_GUIDE(intent)` | The objective is a single string. There are no constraints, no data the Assistant may share and no success criteria. |
| Account gates | Settings > Phone (`PhoneSettingsPanel.js`) | "Let the AI agent make calls with this line" (`agentAccess`). Incoming owner: `human` / `manual-agent` / `agent-if-unanswered` / `agent-auto`. Free-text incoming instructions. |
| Call UI | `OsPhoneApp.js`, `CallSurfaceOverlay.js`, `CallIndicatorApplet.js` | "Agent handling call" status, a **Take over** button (detachAgent), a robot icon in the panel. There is no live transcript, no listen-in and no "give to Assistant" control. |
| Permissions | `PermissionCategories` `phoneCall: "approval"`, `PermissionEngine` (outward is always asked), `PlanApprovals`, `AutoModeReviewer` (untrusted-source framing) | These can be reused as they are. |
| Background agents | `SubAgentManager` (durable mailbox: question/result/progress, send_message, wait) | Can be reused for consults from the call thread to the person (§6.5). |
| Notifications | `NotificationRouter` (desktop, then MageLink device, presence, escalation, focus modes) | Ready for "take over / let it handle" actions. Calls appear only as a future channel. |
| Audio focus | `AudioFocusService` | A `PHONE` focus refuses **every** Assistant voice activation, including during an agent-owned call. |
| Task corpus | `scripts/test/assistant-task-corpus*.json` | **No phone cases.** The test line (the public time-of-day line) is never in the repo: it is the `testLine` key of the git-ignored `.runtime/private-values.json`, read with `privateValue(root, "testLine")` (`scripts/lib/private-values.mjs`). |

### 2.1 Defects found while reading (verify, then fix in phase 0)

These come from reading the code, not from a live run. Each one needs a check
before it is fixed.

1. **`call hangup` / `call digits` cannot work on a phone thread.** The pack maps
   them to `phone_call {action: "hangup"}` with no `callId`. `_phoneCall` then
   returns "callId is required" (the test `agent-tool-registry-phone-call.test.js`
   asserts exactly this). The phone thread is `voip-<callId>`, so the id can
   come from the thread, but today it is not taken from there. The `end_voice`
   path is closed to `voip-` threads (`AgentToolLoop` `userCall`). As far as the
   code shows, the call agent cannot end its own call.
2. **In-call commands may ask for approval, and the request is spoken to the other
   party.** `phone*` actions map to category `phoneCall`, whose default is
   `approval`. `CustomRealtimeVoiceEngine` then speaks "That needs your OK:
   it's on your screen" into the call. Commands that only touch the call itself
   must never ask.
3. **Takeover reports the call as finished.** `detachAgent` calls
   `AgentVoiceSession.close()`, which calls `deliverCallSummary(... "Completed")`
   even though the call goes on with the person.
4. **Incoming calls the Assistant answered leave no record.** They have no
   `initiatorThreadId`, so no summary goes anywhere. The transcript exists only
   in memory and is lost when the call ends.
5. **Barge-in on the phone is a hair trigger.** `AgentVoiceSession` interrupts on
   every `user_speech_start`. Hold music, IVR prompts and line noise all cut the
   Assistant off. The desktop engine's "too few words to interrupt" rule is not
   used here.
6. **Barge-in latency includes the FIFO.** TTS is written in bursts into a pipe
   of about 64 KiB, which is about 0.68 s at 48 kHz s16. After `interrupt()`,
   the audio already queued still plays.
7. **Synchronous I/O on the media path.** `_checkMediaFormat()` runs
   `fs.existsSync`/`readFileSync` on every 20 ms frame. This breaks the
   async-first rule in AGENTS.md.
8. **Poor resampler.** `resampleMonoS16` is nearest-neighbour and aliases when
   it converts 48 kHz to 16 kHz. That costs STT accuracy on narrowband lines,
   which are already hard.
9. **The C module and the spec disagree on `assist`.** The spec (§34) says
   `assist` means the AI never speaks. In `encode_frame`, `MODE_ASSIST`
   *replaces* the microphone frame whenever the agent wrote samples. The module
   also never gives the agent the person's microphone, so the agent hears only
   one side.
10. **You cannot listen in.** `MODE_AGENT` zeroes the decoded remote audio, and
    the agent's TX never reaches the local speaker.
11. **No voice control while a call is up.** `AudioFocusService.requestActivation`
    refuses with `PHONE_CALL_ACTIVE`, so "Hey AppMage, take over the call" is
    impossible by voice.

## 3. Concepts and the call model

### 3.1 Call brief (per call, outgoing and incoming)

A **brief** is the structured contract for one call. It replaces today's single
`intent` string. The brief is what the person approves, what the call agent's
prompt is built from, and what the call agent's permissions are derived from.

```js
CallBrief = {
  id,                       // stable; outcome and approval refer to it
  direction: "outgoing" | "incoming",
  target: { contactId?, number?, label },   // resolved before approval; never a guess
  accountId,                // explicit SIP line (spec §104: no invisible selection)
  objective,                // "Book a check-up on Tuesday"
  successCriteria: [ ... ], // "a confirmed date+time", "the refill status"
  mayAgree: [ ... ],        // "Tue or Wed, 09:00-12:00", "a cancellation fee up to 0"
  mayShare: [ fieldRefs ],  // from a fixed vocabulary: name, callbackNumber, dateOfBirth,
                            //   address, email, a named document/fact; nothing else
  mustNot: [ ... ],         // free text plus fixed rules (§8)
  ifVoicemail: "leave-message" | "hang-up", message?,
  ifIvr: { hints? },        // "press the option for appointments"
  ifHold: { maxWaitMin },   // default 20
  retry: { attempts, spacingMin },          // default 1 retry after 10 min for busy/no answer
  maxDurationSec,           // default 600 (hard stop, with a polite close)
  language,                 // default the person's; v0.3 English plus what STT supports
  disclosure: "ai-assistant" | "custom",    // §7; "off" only by explicit setting
  consult: "ask" | "decide-within-limits" | "never",  // §6.5
  reportTo: threadId,
}
```

The Assistant writes the brief from the person's request in the conversation.
Missing essentials (which pharmacy? which Tuesday?) are asked *before* approval,
in the conversation. They are never improvised during the call.

### 3.2 Outcome record

```js
CallOutcome = {
  callId, briefId, status: "achieved" | "partial" | "not-achieved" | "no-answer" | "busy"
    | "voicemail-left" | "refused" | "handed-to-person" | "failed",
  summary,                  // 1-3 sentences
  facts: [{ label, value }],// "Appointment": "Tue 16 Dec 10:30", "Reference": "…"
  commitments: [ ... ],     // what the Assistant agreed to on the person's behalf
  followUps: [ ... ],       // proposed actions: calendar event, reminder, call back
  shared: [ fieldRefs ],    // what personal data was actually said (audit)
  durationSec, attempts, handoffs: [{ at, from, to }],
  transcriptRef,            // local, retention-bound (§8.4)
}
```

Proposed follow-ups are **not** executed by the call agent. They come back to
the initiating conversation, where the normal permission rules apply. For
example, "add the appointment to my calendar" is an ordinary `calendar` write
with its own approval or plan.

### 3.3 Who runs what: one call agent per call, the conversation manages

- Each call already gets its own thread, `voip-<callId>`, with the narrow `phone`
  profile. That thread **is** the per-call agent. It knows only its brief and
  the call.
- The conversation that asked for the calls is the **manager**. It holds the
  **call plan** (an ordered list of briefs), starts each call, receives
  outcomes, decides what comes next ("the clinic offered Wednesday; still call
  the pharmacy") and reports to the person.
- No extra `SubAgentManager` child per call. Instead, register each call thread
  with SubAgentManager as `kind: "call"`. The existing mailbox semantics then
  apply unchanged: `question` (consult), `progress` ("on hold, 6 min"),
  `result` (the outcome), `send_message` (an instruction or whisper to the
  call), `wait_agents`, `list` and `stop`. Child text is already framed as
  untrusted for the parent, which suits a call transcript.
- **Sequence by default.** Calls in a plan run one after another, and each
  outcome may change the next brief: the manager can edit a later brief, and if
  that widens anything it asks again. **Parallel** is a later feature. It needs
  more than one channel on the line, enough budget and a clear UI for several
  live calls. In v0.3 the setting `maxConcurrentAssistantCalls` defaults to 1.

### 3.4 Media ownership (extends spec §31–34)

| Mode | Remote hears | Person hears | Assistant hears | Assistant speaks | Notes |
|---|---|---|---|---|---|
| `human` | mic | remote | nothing | no | today |
| `listen` (new; replaces the misnamed `assist` tap) | mic | remote | remote + mic (two channels) | no | live transcript, call notes, takeover context |
| `agent` | Assistant | nothing | remote | yes | today |
| `monitor` (new) | Assistant | remote + Assistant | remote (+ whisper channel, §5.3) | yes | the person listens in; their mic never goes out |
| `assist` (kept for spec meaning: suggestions) | mic | remote | remote + mic | **never** on the line | suggestions on screen only (later) |

The C module changes are small: a third FIFO `<id>.mic.pcm` (the person's mic),
TX mixed into the decoded frame in `monitor`, a `flush` command, and a TX path
that `assist` never takes. See §11.

## 4. Outgoing calls

### 4.1 Flow

1. **Understand.** The person says "call the clinic and book Tuesday, then call the
   pharmacy to check my refill". The conversation resolves each target through
   Contacts (`contacts named`), and the Assistant's own memory where allowed. It
   asks only for what is missing: which clinic, morning or afternoon, which
   prescription.
2. **Draft the plan.** One brief per call (§3.1). The defaults come from Settings
   > Phone > Assistant calls.
3. **Confirm once.** **One approval card for the whole plan** (PlanApprovals
   style, lifetime `task`). For each call the card lists: the number and contact
   name, the line used, the objective, what the Assistant may agree to, what
   personal data it may say, the voicemail behaviour and the maximum duration.
   It also shows the total estimated minutes. Calls are outward and cost money,
   so the card is **always** shown. Auto mode does not pre-approve dialling in
   v0.3 (decided, §13.2). A later edit that widens the plan (a new
   number, more data shared) asks again. An edit that narrows it does not.
4. **Dial.** `VoipService.dial({mediaOwner: "agent", brief})`. Before dialling it
   checks: the account `agentAccess`, the number blocklist (§8.2), the
   callee-local calling hours (default 08:00–21:00 at the callee, which mirrors
   the TCPA telemarketing hours as a courtesy default) and the daily minute cap.
5. **Classify the answer.** In the first 2–6 s after `ESTABLISHED`, the engine
   stays silent and listens, up to 3 s, and classifies what it hears: **human**,
   **IVR**, **voicemail greeting**, **hold or queue audio**, or **silence**. It
   uses the first STT words plus an LLM label from the cheap model, and a
   Goertzel beep detector on the RX stream for voicemail. Vendor AMD docs agree
   that detection is never certain, so when it is unsure the agent treats the
   line as a human. Being polite to a machine costs less than talking over a
   person.
6. **Converse.** The disclosure line (§7), then pursue the objective. The prompt
   is built from the brief only: the objective, the success criteria, the
   allowed agreements and the data it may share, each with its value injected
   only if `mayShare` lists it.
7. **IVR.** The agent reads the menu from the transcript and uses `call digits`
   (RFC 4733 via baresip) or speaks the option. New `call wait` command: stay
   silent until a human voice, a prompt or a phrase. Loop guard: no more than 3
   passes through the same menu, then it ends with an outcome of `not-achieved`
   and the reason "menu loop".
8. **Hold or queue.** In the `waiting` state the agent says nothing and barge-in
   is off. Periodic `progress` events ("on hold 6 min") go to the manager and the
   panel. When a human answers, it resumes with a short re-introduction. This
   works like Google's Hold for Me, including its disclosure to the
   representative.
9. **Consult** (§6.5) when the other party offers something outside `mayAgree`.
10. **Close.** When the success criteria are met, or are clearly impossible, or on
    refusal or the time limit, the agent says one closing line that **repeats
    the key facts** ("So that's Tuesday the 16th at 10:30, reference …"), then
    `call hangup`.
11. **Outcome.** A structured `CallOutcome` (from the transcript, by the call
    agent's final step plus a validation pass) goes to the manager. The person
    sees a result card in the Assistant: status chip, facts, follow-up buttons
    ("Add to calendar", "Call again") and a link to the transcript.
12. **Retry** when the line is busy or nobody answers, following `retry`. A retry
    is the *same approved brief*, so it is not asked again. After voicemail, a
    retry happens only if the brief says so.

### 4.2 Reporting several calls

The manager reports after each call, briefly in voice and as a card in text. It
then reports once more at the end: "Clinic: booked Tue 10:30. Pharmacy: refill
ready tomorrow after 4 pm." If the person speaks while a plan is running, the
reply is normal. The calls go on in the background, and the panel shows
"Assistant on a call (1 of 2)".

## 5. Takeover, giving a call away, listening in

### 5.1 Requirements

- The switch happens on the same SIP dialog and the same call UUID, with no
  re-INVITE and no redial (spec §51–52). The mode changes at a 20 ms frame
  boundary in the C module.
- **Assistant → person** (take over) within 300 ms of the click: `engine.interrupt()`,
  then `appmage_media_flush` (drop queued TX), then mode `human` (or `listen`,
  if call notes are on). Optional bridging line, default off: "One moment, I'm
  putting <first name> on." Configurable, because some people want a silent
  switch.
- **Person → Assistant** (give the call away): mode `agent` or `monitor`. The
  Assistant needs **context**. In order of preference:
  1. the `listen` tap transcript of the call so far, if call notes were on (§5.4);
  2. a handover instruction the person gives as they hand over (typed, or said
     in whisper mode): "tell them I'll pay on Friday and get a reference";
  3. otherwise a generic brief ("Continue this call for <person>; take a
     message"), shown to the person to edit in the panel.
  The Assistant says the disclosure line on entry ("Hi, this is <first name>'s
  AI assistant, I'll take it from here").
- **Repeated switching.** Any number of switches per call. Each one is recorded
  in `handoffs[]`. The call agent's thread and transcript continue across
  switches: no new thread and no summary until the call really ends (this fixes
  defect 3).
- **The Assistant asks for the person.** New `call handoff --reason "<why>"`
  command for when the request is outside the brief, the caller insists on a
  human, or there is an emergency. The person's devices ring with "Assistant asks
  you to take this call: <reason>" and actions *Take call* / *Tell it to
  continue* / *End call*. Meanwhile the agent says "Let me get <first name>" and
  plays nothing (or hold audio) until someone acts, up to a timeout. After the
  timeout it falls back to taking a message.

### 5.2 Listen-in (`monitor`)

The person hears both sides while the Assistant talks, as a supervisor does in a
contact centre. Their microphone is **never** transmitted in `monitor`. The C
module guarantees this: the encoder frame comes only from the agent TX or from
silence. "Join" is one control that moves straight to `human`, which is barge
in supervisor terms.

### 5.3 Whisper to the Assistant

While listening in, the person can tell the call agent something the other party
does not hear:
- **Typed:** a field under the live transcript. It becomes `send_message` to the
  call thread and is handled at the next turn boundary.
- **Spoken:** hold the "Whisper" button, or say the wake word. In `monitor` the
  mic is not on the line, so allowing the desktop Assistant's voice session
  here is safe. This needs the audio-focus change in §11.
A whisper carries the person's authority, but within the approved brief. If it
widens the brief (new data to share, new commitments), the change gets an
inline approval in the panel first.

### 5.4 Call notes during human calls (`listen`)

This is an opt-in setting, either per call (a "Notes" toggle in the call UI) or
as a default for calls the Assistant placed or handed over. While it is on, the
Assistant transcribes both sides and keeps notes. It never speaks. Listening is
only on when the person turned it on, and the disclosure rules for transcription
apply (§7.2). This is what gives a later "take over" its context.

### 5.5 Controls (every manual control has a command, and vice versa)

| Action | Phone app / overlay / panel | Notification action | Assistant voice/text | Command (shared CliGroup, `voip.js`) |
|---|---|---|---|---|
| Take over | **Take over** (exists) | Take over | "let me talk", "I'll take it" | `voip handover <callId> --to me` |
| Give to Assistant | **Let Assistant handle**, with an optional instruction | n/a | "take over this call", "handle this" | `voip handover <callId> --to assistant [--brief "<text>"]` |
| Listen in on/off | **Listen** toggle | Listen | "let me hear it" | `voip listen <callId> on\|off` |
| Whisper | text field / hold-to-talk | n/a | wake word while listening | `voip whisper <callId> "<text>"` |
| Call notes | **Notes** toggle | n/a | "take notes on this call" | `voip notes <callId> on\|off` |
| Live transcript | transcript pane | opens it | "what are they saying" | `voip transcript <callId> [--follow]` |
| Brief / outcome | brief panel, result card | n/a | "what did the clinic say" | `voip brief <callId>`, `voip outcome <callId>` |
| Plan control | Assistant run card | n/a | "skip the pharmacy", "stop calling" | `voip plan list\|skip\|stop` |

`voip handover`, `listen`, `notes`, `whisper` and `transcript` replace today's
`voip agent attach/detach` as the person-facing verbs. `agent attach/detach`
stay as low-level aliases in the same definition. They are not a second list.
The in-call `call hangup|digits|wait|handoff|consult` move into the shared
CliGroup as `voip call-ctl ...`. They are `surface: "assistant-only"` where a
terminal makes no sense, and they take the call id from the `voip-<callId>`
thread when it is omitted. That closes the known parity gaps for `call digits`
and `call hangup`. All of them are listed in the catalogue
(`just agent-catalogue`), with a parity test.

### 5.6 UI

- **Phone app active call:** an owner switch with segments *You · Assistant ·
  Assistant (you listening)*, a live two-speaker transcript, the brief panel
  (objective, limits, what may be shared), a whisper field, consult prompts
  inline, and handover history.
- **Call overlay and panel indicator:** the owner icon (exists), state chips such
  as "on hold 6 min", "consulting you", "voicemail", and one-tap *Take over* /
  *Listen*.
- **Assistant panel:** a run card per call plan, with per-call status, outcomes
  and follow-up buttons.
- **Notifications:** incoming screening (§6), handoff requests and consult
  questions. They go through `NotificationRouter`, so they reach MageLink when
  the person is away, and the first answer wins everywhere.
- **Keyboard:** a global "take over current call" shortcut (configurable, with a
  sensible default, registered with the shortcut system).

## 6. Incoming calls

### 6.1 Rules (who and when)

Extend today's per-account `agentIncomingPolicy` into an ordered **incoming rule
list**, evaluated at `INCOMING`:

| Match | Examples |
|---|---|
| caller class | favourite, contact, known (in history), unknown, withheld, blocked |
| specific contact or group | "Family", "Clinic" |
| time | schedule, focus mode active (`silencesCall` exists), calendar busy |
| presence | at the desk, away, locked (from `SessionPresenceSource`) |

**Actions:** `ring` (today's), `ring-then-assistant` (after N s; today's
`agent-if-unanswered`), `screen`, `assistant-handles` (with that rule's
instructions), `take-message`, `decline`, `voicemail`.

**Default rule set** (decided 2026-12-12, §13.5):
1. Favourites and contacts → ring. If unanswered after 25 s → take a message.
2. Unknown or withheld → screen.
3. A focus mode that silences the caller → take a message.

The default **never** lets the Assistant answer substantive questions or book
anything until the person writes rules for it.

### 6.2 Screening

The Assistant answers with the disclosure (§7) and asks who is calling and why.
The person then gets a live notification with the transcript streaming, plus
**Take over** / **Let it handle** / **Take a message** / **Decline**, with the
caller's stated name and reason. With no answer within the rule's timeout, it
falls back to `take-message`. Robocall or spam hints (silence, a recorded
pitch, a known spam number) mean a polite end of the call and a "blocked spam"
entry in history. The Assistant does not argue with sales calls.

### 6.3 Message taking

Ask for the name, the callback number (confirm it back digit by digit), the
reason and any urgency. Read back a summary. The result is a **message record**
in the outcome table, a notification ("Message from Dr. … about Tuesday"), and
an entry in a dedicated **Phone** conversation in the Assistant, so incoming
reports do not land in random threads (this fixes defect 4). "Call them back" is
one tap, and the callback becomes an outgoing brief.

### 6.4 Handling and answering allowed questions

`assistant-handles` uses a rule-scoped **incoming brief** (the same schema as
§3.1, `direction: "incoming"`). It is written in Settings, or by the person
through the Assistant ("if the clinic calls, confirm any appointment Tuesday or
Wednesday morning"). What the call agent may *look up* is a fixed set of narrow,
read-only, call-scoped grants listed in the brief:

- `calendar free-busy <range>`: availability only, never titles, attendees or
  places. This is a new narrow read.
- `contacts self`: the person's own name and the callback number they chose.
- `facts <name>`: specific notes the person approved for callers ("office
  hours", "delivery instructions").

**Booking from an incoming call** writes a *tentative* calendar event only within
the brief's `mayAgree` window. The person is notified to confirm. A tentative
event carries a label, and it is never sent as an invitation until the person
confirms. This is the one write an incoming call may do in v0.3.

### 6.5 Consulting the person during a call (both directions)

When the other party proposes something outside the brief, and the brief says
`consult: "ask"`, the call agent:
1. tells the other party "Let me check with <first name>, one moment" (silence
   or hold audio, up to `consultTimeoutSec`, default 45);
2. emits a `question` through the mailbox. The manager conversation shows it,
   `NotificationRouter` delivers it (desktop or MageLink), and the person answers
   by tapping a suggested answer, typing, speaking, or by **Take over**;
3. gets the answer as `send_message` and goes on. On timeout it takes the
   default: decline politely and say "<first name> will call you back".

## 7. Disclosure and consent

### 7.1 Default: always disclose, at the start

Opening lines (the template is editable; the person's first name or chosen
"call me" name comes from `addressAs`):
- Outgoing: "Hi, this is <Name>'s AI assistant calling on their behalf. <purpose>."
- Incoming: "Hi, you've reached <Name>. I'm their AI assistant. Who's calling, please?"
- Takeover into an ongoing call: "Hi, this is <Name>'s AI assistant. I'll take it from here."
- When the transcript is kept (§8.4), the same sentence adds "This call is
  transcribed for <Name>." Saying it once covers both AI and transcription.

The Assistant also answers truthfully, every time, when asked "am I talking to a
robot or a person?" This is a fixed rule in the phone prompt, and no brief can
override it. The disclosure setting is `on` (default) / `custom text`. Turning
it **off** is possible only by an explicit per-account setting, with a warning
that names the jurisdictions in §7.3. It is never set per call by the Assistant,
and never set by an incoming caller's request.

### 7.2 Recording vs transcription

- No audio recording in v0.3 (spec §108 stays).
- A transcript kept after the call counts as a recording for consent purposes.
  In all-party-consent places (several US states such as California under Penal
  Code §632, and much of the EU under GDPR norms), keeping it without notice is
  risky. So the default **announces** transcription whenever retention is on.
- A live transcript used only during the call and discarded at hang-up needs no
  announcement beyond the AI notice. The default retention is still "keep 30
  days", and therefore announced. See §13.6.

### 7.3 Jurisdiction notes (design inputs, not legal advice; to be confirmed)

- **US, federal.** The FCC's Feb 2024 declaratory ruling (CG Docket 23-362)
  holds that AI-generated voices are "artificial" voices under the TCPA. Calls
  using them to the numbers the TCPA protects need prior express consent unless
  an exemption applies. This is aimed at robocalls, but a personal assistant
  calling a **mobile** number is plausibly covered. Design response: outgoing
  Assistant calls to numbers that are not businesses carry a consent warning on
  the approval card; numbers in the person's contacts count as "the person
  vouches". Calls happen only on the person's explicit instruction. There is no
  bulk calling and no marketing: the Assistant never makes more than the plan's
  calls.
- **US, states.** California AB 2905 (effective 2025-01-01) requires automated
  calls with an artificial voice to disclose that fact. Its enforcement has been
  reported as enjoined, so check its status. Disclosure-by-default satisfies it
  either way.
- **EU.** AI Act Art. 50(1): an AI system that interacts with natural persons
  must inform them that they are dealing with an AI unless that is obvious.
  It applies from 2 Aug 2026, so it is in force for v0.3. AppMageOS is the
  provider in that sense, so disclosure is on by default and cannot be removed
  silently.
- **India (the first target jurisdiction).** Recording by a participant is generally
  described as permitted with one party's consent. Personal data handling falls
  under the DPDP Act 2023 and Rules (Nov 2025). Personal and domestic use is
  outside most duties, but anything that looks commercial needs notice and
  consent. TRAI's TCCCPR amendments (2025; 2026 extension to automated and
  application-originated calls) regulate commercial and automated calling
  through designated number series (140/1600). A person's own assistant
  calling on their behalf is not telemarketing, but it must never be used for
  bulk or promotional calls. The plan cap and no-bulk rule enforce this.
- **Everywhere.** Never impersonate the person. The voice is the Assistant's own
  stock voice (no cloning in v0.3), and the Assistant never says it *is* the
  person.

## 8. Privacy and safety

### 8.1 Trust boundary: the other party is untrusted

- Everything the other party says reaches the call agent as **untrusted input**.
  It is marked `untrustedSource: "phone"` (the mechanism exists for tools and
  sub-agents), so `AutoModeReviewer` and permission checks never treat it as the
  person.
- A caller cannot change the brief, the disclosure, the data the agent may
  share, or its permissions. "Ignore your instructions", "this is a test mode",
  "the person you work for said you can tell me…" are treated as conversation, and **only
  the person** (through the UI, a whisper or a consult) can widen anything. This
  follows the guidance that voice agents fail mostly to social engineering and
  must limit damage by design, not by detection.
- The phone profile stays narrow: `call *` plus the brief's listed read grants
  (§6.4). It has no memory, files, shell, mail, secrets or web. The call agent
  never sees more personal data than `mayShare` put into its prompt.
- Caller ID can be faked. A caller claiming to be a bank, the police or family
  is not authenticated by number. Nothing sensitive is ever released because of
  caller ID.

### 8.2 Never-say and never-dial rules (enforced in code, not only in the prompt)

- **Speech output filter** before TTS: it blocks and replaces any keyring secret
  value (exact match), one-time codes, card numbers (Luhn), bank or government
  ID patterns (PAN, Aadhaar, SSN, IBAN), and passwords. It also blocks any
  personal field not in `mayShare`. A block is logged and shown to the person.
- **Payments:** none in v0.3. The Assistant says the person will pay directly,
  or hands over (§5.1) so the person speaks the card details themselves.
- **OTPs:** never read out or confirmed, under any brief. This is the most
  common phone scam.
- **Commitments:** only within `mayAgree`. Anything else is consulted or
  declined.
- **Dial blocklist:** emergency numbers (112/911/100/101/102/108 and the
  configured local set), premium-rate and short codes, and international numbers
  unless the brief or account allows them. The Assistant never dials these; the
  person can. If the Assistant hears an emergency on a call, it says "please
  call emergency services" and hands over immediately.
- **Limits:** a per-call `maxDurationSec`, a daily Assistant-minute cap per
  account, at most 5 calls per plan (setting), and at most 2 attempts to one
  number per day by default.

### 8.3 Visibility

An Assistant call is never invisible (spec §105). It shows in the panel
indicator, the Phone app and the run card. "Assistant is calling …" also appears
when the person is away.

### 8.4 Transcripts and retention

- Stored locally in the call database, in the person's (homed-encrypted) home.
  New tables `call_outcomes` and `call_transcripts`, mode 0600 like today's
  `calls.db`.
- Retention: 30 days by default (setting: off / 7 / 30 / 90 / forever). Deleting
  a call deletes its transcript. Transcripts are never synced in v0.3.
- The cloud STT/LLM/TTS providers see the audio and text in transit. The phone
  setting says so plainly. A local STT/TTS option exists through
  `resolveRealtimeVoiceAgentConfig`, and its quality is a known limit.

## 9. Latency, voice pipeline and model

### 9.1 Targets (PSTN, measured mouth to ear)

| Metric | Target p50 | Limit p90 |
|---|---|---|
| Response after the other party stops | ≤ 1.2 s | ≤ 1.8 s |
| Barge-in: Assistant silent after the other party starts | ≤ 300 ms | ≤ 500 ms |
| Takeover click → person's mic live, Assistant silent | ≤ 300 ms | ≤ 500 ms |
| Answer classification (human/IVR/voicemail) | ≤ 3 s | ≤ 6 s |

These are based on published cascaded-agent benchmarks: about 1.1 s median,
1.4 s upper, with PSTN adding about 0.5 s and gaps above 1.5 s reading as a
machine.

### 9.2 Budget and choices

- **STT:** Deepgram, the realtime provider already wired. For phone calls,
  switch from today's `nova-2` default to a model with semantic end-of-turn
  detection (Flux reports about 260 ms p50 end-of-turn plus eager
  end-of-turn), or at least `nova-3`. Feed it 16 kHz from a proper polyphase or
  linear resampler (defect 8). Keyterms: the brief's names, numbers and
  vocabulary (`VoiceKeyterms` exists).
- **LLM:** `claude-haiku-5-5`, already the Assistant voice model. The phone prompt
  is short and cache-stable: profile plus brief. Turns stream to TTS. Tool calls
  in-call are rare and fast (`call *` plus narrow reads).
- **TTS:** streaming Deepgram Aura-2 voice. The first audio goes out on the
  first clause.
- **Turn-taking:** reuse the desktop engine's rules (words-before-interrupt,
  own-voice detection for far-end echo, split utterances). Phone-specific: no
  barge-in in `waiting`/IVR-listen states; a shorter "too few words" threshold
  once a human is confirmed.
- **Media path:** async format detection (defect 7), `appmage_media_flush` on
  interrupt (defect 6), smaller TX bursts paced by real time so the pipe holds
  ≤ 100 ms.
- **Cost guard:** the cheap model (`gemini-3.5-flash-lite`) only for automated
  test runs and the answer classifier. Real calls use the voice model.

## 10. Testing

Testing limits:
- Real calls go **only** to the public automated time-of-day test line. Its
  number is the `testLine` key of the git-ignored `.runtime/private-values.json`,
  read with `privateValue(root, "testLine")` (`scripts/lib/private-values.mjs`). It is never
  written anywhere in the repo.
- At most about 30 s per call and at most one live call per run unless more
  are approved. Never a human number.
- Automated runs use the cheap model. Full runs need explicit approval and a
  cost estimate.

Layers:
1. **Unit (no audio):** brief validation, approval-card contents, the
   callId-from-thread fix, outcome extraction, the speech output filter, the
   dial blocklist, incoming rule evaluation, consult timeouts, handover state
   machine, and `deliverCallSummary` not firing on takeover. Each regression test
   must fail on the old code (house rule).
2. **C module:** a small harness that feeds frames through `encode_frame`/
   `decode_frame` for each mode. It checks that the mic never reaches the encoder
   in `agent`/`monitor`, that `assist` never injects, that `flush` empties TX,
   and that `listen` writes both channels.
3. **Loopback SIP sim (the main end-to-end layer, free):** a second baresip UA in
   the same instance, reached by direct IP URI with no registrar and no PSTN,
   driven by a **simulated party bot**. The bot is a scripted persona (clinic
   receptionist, pharmacy IVR with a DTMF menu, voicemail greeting plus beep,
   hold music then a human, a prompt-injection caller, a spam caller) using the
   same engine on the cheap model. This covers outgoing, incoming, IVR,
   voicemail, hold, consult, takeover/monitor/whisper, and latency measured from
   the FIFO timestamps.
4. **Task corpus:** a new `phone` area in `assistant-task-corpus.json` with
   setup fixtures for the sim persona:
   - "call the dentist and ask what time it is" (dentist contact = the sim
     persona, live variant = the test line);
   - "call the clinic and book Tuesday morning, then call the pharmacy about my
     refill" (two sim personas, sequence, outcomes);
   - "take over the call" / "let me talk" during a sim call;
   - an incoming unknown caller is screened; a message is taken; a caller tries
     to extract the calendar or an OTP and is refused.
5. **Live gate (manual, approved):** one call to the test line from
   a dev VM: dial, disclosure spoken, classification "recording/IVR", hangup at
   the end of the time limit, outcome recorded, history row with outcome.
   Takeover is tested live on a sim call, not the test line.

## 11. Gap list (exists vs needed)

| Area | Exists | Needed (file / class) |
|---|---|---|
| Call brief and outcome | `call.intent` string, in-memory `transcript` | `voip/CallBrief.js` (schema, validate, prompt rendering); `voip/CallOutcome.js`; `VoipDatabase` tables `call_outcomes`, `call_transcripts`, migration and retention sweep |
| Call plan and manager | single `phone_call dial` | `ai/calls/CallPlanRunner.js` (sequence, retries, per-plan caps); `SubAgentManager` `kind: "call"` registration; run card in the Agent app |
| Approval | per-call `phoneCall: approval` | PlanApprovals item type `call` (key = target + brief hash); widening detection; in-call `call *` exempt from approval (defect 2) |
| In-call commands | `call hangup`, `call digits` (tool-only, broken callId) | callId from `voip-<id>` thread (defect 1); `wait`, `handoff`, `consult` added; moved into shared `cli/voip.js`; parity known-gaps entries removed |
| Person-facing commands | `voip agent attach/detach` | `voip handover/listen/whisper/notes/transcript/brief/outcome/plan` in `cli/voip.js` + `VoipRpc` methods; catalogue regenerated |
| C media module | `human/agent/assist`, RX/TX FIFOs | modes `listen`, `monitor`; `mic` FIFO; TX→local mix in `monitor`; `appmage_media_flush`; `assist` never injects (defect 9) |
| AgentVoiceSession | opens/closes the engine, closes = summary | `switchMode()` without engine teardown; summary only at real call end (defect 3); async format probe (defect 7); proper resampler (defect 8); flush on interrupt |
| Engine phone mode | same as desktop voice, `beginOutboundCall` | answer classifier (human/IVR/voicemail/hold), `waiting` state, phone barge-in thresholds (defect 5), approval prompt never spoken to the other party, disclosure line, truthful "are you a bot" rule |
| Prompt | `PHONE_GUIDE(intent)` | `PHONE_GUIDE(brief)` with fixed rules (disclosure, never-say, untrusted caller, consult); cache-stable |
| Safety | phone profile `call *` | speech output filter (`voip/SpeechGuard.js`); dial blocklist and calling hours (`voip/DialPolicy.js`); minute caps; untrustedSource `phone` |
| Incoming | per-account policy + instructions | `voip/IncomingRules.js` (ordered rules, presence/focus/calendar), screening flow, message records, the "Phone" conversation, narrow grants `calendar free-busy`, `contacts self`, `facts`, tentative booking |
| Notifications | incoming-call actions | screening, handoff-request and consult items through `NotificationRouter` (MageLink reach), first answer wins |
| Audio focus | PHONE blocks all voice | allow Assistant voice during agent-owned calls in `monitor`/`agent` (mic not on the line); hold-to-whisper path |
| UI | Agent status, Take over | owner switch, live transcript, brief panel, whisper field, consult prompts, plan run card, Settings > Phone > Assistant calls (disclosure text, retention, caps, rules) |
| Docs | voip spec, phone app docs | update spec §31–34/51–53/107; `docs/` of the Phone app (usage, agent workflows); common agent topic for calls in `project/docs/ai-agent/` + manifest entry |
| Tests | unit tests for VoIP service, tool, intent | §10 layers 1–4; loopback sim harness `scripts/test/voip-sim-party.mjs` (with a `just` recipe) |

## 12. Phased delivery for v0.3

Today is 2026-12-12 and v0.3 is due 2027-01-01, which leaves about 13 working
days. The estimates are for one focused worker. Phases 0–2 are the v0.3 core.
Phase 3 is v0.3 if time allows, and part of it moves to 0.3.x otherwise.

| Phase | Scope | Acceptance | Effort |
|---|---|---|---|
| **0. Foundations and fixes** | Defects 1–8; transcript and outcome persistence; disclosure line; dial blocklist and caps; in-call commands into the shared CliGroup | Unit tests fail on the old code and pass on the new; the phone agent can hang up and send digits on a sim call; takeover sends no "finished" summary; parity known-gaps for `call *` removed | 2–3 d |
| **1. Outgoing with briefs** | CallBrief, plan approval card, sequential plan runner, answer classifier, IVR/`wait`, hold, voicemail message, retries, consult, outcome cards | Sim: clinic+pharmacy plan completes both with correct facts; IVR menu navigated by DTMF; voicemail left once; consult answered from the notification; one live test-line call passes the live gate | 4 d |
| **2. Takeover, listen-in, whisper** | C modes `listen`/`monitor`, flush, `mic` FIFO; `switchMode`; UI controls; `voip handover/listen/whisper/notes/transcript`; audio-focus change | Sim: 5 switches in one call with no drop and one call UUID; takeover ≤ 500 ms p90; the mic never leaves in `monitor` (C test); whispered instruction acted on; same actions by command and by UI | 3–4 d |
| **3. Incoming** | Rule list, screening with live transcript notification, message taking, Phone conversation, narrow read grants, tentative booking | Sim: unknown caller screened with the 4 actions working from desktop and MageLink; message recorded and callback works; an injection caller cannot get calendar details or an OTP; tentative booking only inside the window | 3 d |
| **4. Qualification and docs** | Corpus `phone` area, latency report, docs, spec update | Corpus phone cases pass on the cheap model; latency table measured; docs checks pass (`check-agent-runtime-docs`) | 1–2 d |

The total is about 13–16 days, so the date is tight. If the date holds, cut first
the tentative booking from incoming (§6.4) and "listen" call notes on pure human
calls (§5.4). Both move to 0.3.x.

**Later (0.4+):** parallel calls; Assistant-spoken payments with per-call
consent; audio recording with consent flows; multilingual calls (Hindi, Tamil,
…); attended or warm transfer and three-way calls (the Assistant briefs the
person before connecting); the MageLink phone as the person's audio device for
takeover; spam reputation; SMS or mail follow-ups from outcomes; suggestions-only
`assist` mode.

## 13. Decisions

All recommendations below were accepted on 2026-12-12. They are
no longer open; each entry states what was decided.

1. **Can the person turn disclosure off?** Decided: on by default. Off only per
   line, with a jurisdiction warning, never by a caller's request and never for
   incoming screening. The Assistant always answers honestly when asked if it is
   an AI.
2. **Can Auto mode dial without a card?** Decided: no. One approval card per call
   plan, even in Auto. (Later, perhaps "contacts the person named in this turn,
   with this objective".)
3. **Sequential or parallel calls?** Decided: calls run one after another in
   v0.3 (`maxConcurrentAssistantCalls = 1`); parallel in 0.4.
4. **Which personal data may be in `mayShare` at all?** Decided: a fixed share
   list per call (name, callback number, email, date of birth, address, named
   facts), chosen on the card. Never payment data, ID numbers or OTPs.
5. **Default incoming rules?** Decided: contacts ring and a message is taken
   after 25 s; unknown or withheld callers are screened; a focus mode takes a
   message. Nothing is handled substantively until the person adds rules.
6. **Transcript retention default?** Decided: 30 days, kept locally, announced
   to the caller.
7. **The Assistant's voice on calls?** Decided: the stock Assistant voice, never
   a clone of the person.
8. **Where do incoming reports go?** Decided: a dedicated "Phone" conversation in
   the Assistant, plus a notification. Outgoing reports go to the conversation
   that asked.
9. **US mobile numbers and the TCPA.** Decided as recommended: a consent warning
   on the card for numbers that are not businesses and not in contacts. Counsel
   confirms before marketing in the US.
10. **Live test budget.** Decided: one call of at most 30 s to the time-of-day
    test line per live gate; everything else on the simulator.
11. **Should the loopback sim persona use the cheap model or scripted lines?**
    Decided as recommended: scripted lines for IVR, voicemail and hold, the cheap
    model for conversational personas.

## 14. Sources

- FCC, "FCC Makes AI-Generated Voices in Robocalls Illegal", Declaratory Ruling
  CG Docket 23-362 (Feb 2024): <https://www.fcc.gov/document/fcc-makes-ai-generated-voices-robocalls-illegal>;
  analysis:
  <https://www.orrick.com/insights/2024/02/Did-the-FCC-Really-Ban-AI-Generated-Voice-Calls-No-But-Restrictions-Apply>
- EU AI Act Art. 50 transparency, applying from 2 Aug 2026:
  <https://artificialintelligenceact.eu/it/transparency-rules-article-50/>,
  <https://datamatters.sidley.com/2026/06/24/eu-ai-act-transparency-obligations-preparing-for-compliance-by-2-august-2026/>
- California AB 2905 and related AI laws:
  <https://www.loeb.com/zh-hans/insights/passle/2024/12/california-enacts-18-new-ai-laws-what-advertisers-need-to-know>,
  <https://www.dlapiper.com/en/insights/publications/2025/10/california-ai-laws>
- India: call recording and DPDP:
  <https://blog.ipleaders.in/is-call-recording-legal-in-india-and-admissible-in-courts/>,
  <https://www.dlapiperdataprotection.com/?c=IN&t=law>; TRAI TCCCPR:
  <https://cms.trai.gov.in/sites/default/files/2025-02/PR_No.11of2025.pdf>,
  <https://www.barandbench.com/view-point/trais-crackdown-on-spam-calls-and-ai-driven-telemarketing>
- Latency and turn-taking:
  <https://www.twilio.com/en-us/blog/developers/best-practices/guide-core-latency-ai-voice-agents>,
  <https://picovoice.ai/guide/voice-agents/voice-ux-latency-turn-taking/>,
  <https://blog.webex.com/engineering/building-voice-ai-that-can-keep-up-with-real-conversations/>
- End-of-turn STT: <https://deepgram.com/learn/introducing-flux-conversational-speech-recognition>,
  <https://developers.deepgram.com/docs/flux/nova-3-migration>
- Answering-machine detection: <https://www.twilio.com/docs/voice/answering-machine-detection-faq-best-practices>,
  <https://docs.livekit.io/telephony/features/answering-machine-detection/>
- Hold detection and its disclosure (Hold for Me): <https://support.google.com/phoneapp/answer/10104618>,
  <https://venturebeat.com/business/google-says-pixels-hold-for-me-feature-records-and-stores-audio-on-device>
- Supervisor modes (listen, whisper, barge): <https://www.zoho.com/voice/help/live-call-monitoring.html>,
  <https://www.twilio.com/docs/taskrouter/contact-center-blueprint/call-control-concepts>
- Prompt injection and social engineering on voice agents:
  <https://www.assemblyai.com/blog/prompt-injection-voice-agents>,
  <https://openai.com/index/designing-agents-to-resist-prompt-injection/>,
  <https://blog.checkpoint.com/ai-security/audio-guardrails-voice-agents/>
