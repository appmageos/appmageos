---
title: AppMageOS Dialer and VoIP Architecture
description: Canonical architecture for SIP accounts, baresip lifecycle, human and agent media, Dialer UI, and OS integrations.
guide: architecture
version: 1.0.0
last_updated: 2026-12-19
maturity: preview
---

AppMageOS uses baresip's stock `ctrl_dbus` on the per-user session bus as its primary control and event channel. One baresip process serves every enabled SIP account for the logged-in user and remains independent of the Phone application lifecycle. ([GitHub][1])

# AppMageOS Dialer & VoIP Architecture Specification

## Assistant phone calls checkpoint (2026-12-12)

The Assistant's own calls are designed in
[Assistant phone calls](../design/subsystems/voip/assistant-phone-calls.md); where the two differ,
that design is newer. Implemented in P0:

* **Media rules** live in `voip-module/appmage_voip_media.h` and are checked per mode by a C harness
  (`just test-voip-module`). `assist` never puts agent audio on the line (§34): what the agent
  writes is drained and dropped. `agent` never sends the person's microphone.
  `appmage_media_flush <call-id>` drops the agent audio still queued in the TX FIFO.
* **Barge-in** (§44) is decided by words, not the voice detector alone (hold music and IVR prompts
  no longer cut the Assistant off); an interrupt flushes queued audio here and in the FIFO.
  `AgentVoiceSession` paces TX at most ~100 ms ahead, reads the media format asynchronously (no
  synchronous I/O per frame) and resamples with an anti-alias filter plus linear interpolation.
* **One report per call, at its real end**: `VoipService` stores an outcome and the transcript of
  every call the Assistant spoke on (`call_outcomes`, `call_transcripts` in `calls.db`, kept 30
  days, swept daily, deleted with history) and delivers the one summary to the conversation that
  asked. Taking a call over (`detachAgent`) reports nothing; the call goes on.
* **Disclosure**: the Assistant's first words on every call it speaks on say it is the person's AI
  assistant and that the call is transcribed. Said by code, before the model's first turn. Off only
  per line (`agentDisclosure: "off"`), custom text with `agentDisclosure: "custom"`.
* **Dial policy** (Assistant-owned calls only; the person's calls are not limited): never
  emergency numbers, short codes, premium-rate or shared-cost numbers; international only with the
  line's `agentAllowInternational`; only within the callee's local hours (`agentCallingHours`,
  default 08:00-21:00); per-call cap `agentMaxCallSeconds` (600), daily `agentDailyMinutes` (60),
  `agentAttemptsPerNumberPerDay` (2). A closing line is asked 20 s before the cap; the call ends at it.
* **In-call commands** (`call hangup|digits|wait|handoff|consult`, shared CliGroup
  `cli/voip.js`) take the call from the `voip-<callId>` thread and never show an approval card.
  `call handoff` is §52's handoff (Take call / End call on the person's devices, a message is taken
  on timeout); `call consult` asks the person a question (`VoipRpc.answerConsult`, `os-cfg voip reply`).
* **Audio focus**: during a call the Assistant owns, the person's voice session may run beside it;
  taking the call back ends that session.

P1, outgoing calls with briefs:

* **Brief** (`voip/CallBrief.js`): each Assistant call has one: target (a number or SIP address,
  resolved before approval), objective, success criteria, what it may agree to, a `share` list
  from a fixed vocabulary (`name`, `callbackNumber`, `dateOfBirth`, `address`, `email`, `fact`),
  never payment data, ID numbers or codes, voicemail and hold behaviour, retries, duration and
  consult mode. The call agent's prompt is the brief (`PHONE_GUIDE`), with values only for what it
  may share.
* **Plans and approval**: `phone_call` `dial` (one call) and `plan` (up to 5) start a plan in
  `ai/calls/CallPlanRunner.js` (on `VoipService.callPlans`). One approval card per plan, always
  asked, also in Auto, never covered by an up-front approval; locked runs are refused. `replan`
  that only narrows is not asked; a wider one is asked again. Calls run one after another (one
  Assistant call at a time); busy and no-answer are retried as the brief says, without a new card.
  Each outcome is reported to the conversation, then a plan summary.
* **Outcome** (`voip/CallOutcome.js`): the call agent reports it with `call report` before hanging
  up; the call itself wins (unanswered is `no-answer`, a 486 is `busy`). Stored with the brief,
  facts, commitments, follow-ups, the labels actually said and anything kept off the line.
* **Who answered** (`voip/AnswerClassifier.js`): on an outgoing call with a brief the Assistant
  listens up to 3 s first: a person gets the disclosure and the objective; a menu or recording
  (`call digits`, `call wait`) or a hold queue gets nothing until a person comes on, who then hears
  the disclosure first; voicemail waits for the tone (Goertzel `BeepDetector`) and leaves the
  brief's message once, or hangs up. Unsure means a person. `IvrLoopGuard` ends a call whose menu
  repeats a third time as `not-achieved`. Hold reports progress every minute and ends after the
  brief's `ifHold.maxWaitMin`.
* **Speech output filter** (`voip/SpeechGuard.js`): before text-to-speech, sentence by sentence, it
  replaces one-time codes, Luhn-valid card numbers, SSN, 12-digit national ID and tax-ID shapes,
  IBANs, passwords, keyring secret values given to it, and the person's details the brief does not
  share. Each removal is noted on the outcome and shown to the person in a notification.
* **Cheap-model label**: when the words alone leave the answer unsure (a long greeting, an unusual
  menu), the voice model is asked for one word (`human`, `ivr`, `voicemail`, `hold`;
  `AIAgentService.labelCallAnswer`). Its reply is used only if it is one of those and arrives within
  1.5 s; anything else keeps the heuristic, and unsure still means a person.
* **Mailbox** (design §3.3): every Assistant call joins its conversation's sub-agent mailbox as
  `kind: "call"` (`SubAgentManager.registerCall`), id `call-<first 8 of the call id>`, thread
  `voip-<callId>`. Hold progress is a quiet `progress` event; `call consult` is a `question` that
  wakes the conversation, which asks the person and passes only their answer back with
  `send_message` (`VoipService.messageToCall`: the consult's answer, else an instruction the call
  agent hears as coming from its conversation, not the other party). `stop_agent` ends the call as
  `not-achieved`. The result is recorded already delivered (the plan's outcome message is the one
  delivery). A call never resumes: after a restart its entry is `failed`; `resume_agent` and
  `update_agent` are refused (`voip replan` changes a brief).
* **Outcome cards** (Agent app, `callOutcomeCard.js`): a message carrying `callOutcome` renders as
  a card (target, status chip, duration and attempts, summary, facts, what was agreed, what was kept
  off the line, follow-up buttons that only fill the message box), with the plan's "Next: call 2
  of 2" note (`callNote`) under it. Everything from the call is escaped.
* **Loopback simulator** (`scripts/test/voip-sim-party.mjs`, `just voip-sim-party --instance <n>
  <persona>`, `--list`, `--selftest`): a second baresip (run with bun, which the image ships) on
  the instance's own LAN address, not 127.0.0.1, because baresip gives an account no local address
  on loopback; no registrar, no phone network. It answers as a scripted persona (`clinic`,
  `pharmacy` menu, `menu-loop`, `voicemail` with a tone, `hold` then a person, `recording`,
  `injection`), speaks with espeak-ng at 8 kHz (G.711, it has no resampler), sends silence between
  lines (a receiver's speech-to-text closes without audio), reacts to DTMF and to the Assistant's
  turns (voice activity on its recording, or no audio for 1.8 s) and prints a JSON log at the end.
  Fixed after the first runs on a dev VM: the call agent opens as the session's user (its first turn found no user); a late
  ringing event no longer erases the answer (a 90 s call was reported "no answer"); one agent
  session per call (three spoke at once); the disclosure is said whole, with words heard meanwhile
  held and passed on after it; on a call the far end's words are never treated as the Assistant's
  echo; `calls.db` files from before P1 get the `details_json`/`brief_json` columns; the answer
  check waits while the line is still talking, so a greeting cut into words late ("you've reached
  ...") is not taken for a person; a call the far end hung up first gets its report from the
  transcript. A baresip module (`appmage_voip.so`) older than P0 answers `appmage_media_flush`
  with "Operation not supported"; the image needs one built from this tree. A call turn near its
  step budget is told to say only its next line to the other party (`CALL_WRAP_UP_NOTE`), not the
  voice conversation's "hand the rest to a background agent", which was spoken on the line.
* **Contacts named in part**: a call whose number belongs to a contact the person named only by
  the start of its name ("call Da" for a contact whose name starts with those letters) is refused
  before its approval card, so the Assistant asks which contact they mean (`prefixOnlyContact`,
  `target.confirmed` once they say yes). Found when a message cut short matched a contact in the
  turn's `[Named here]` line.

## UI package/control checkpoint (2026-10-14)

Phone source/layout/tests and linked Markdown live in
`subsystems/web-runtime/apps/phone/`. The manifest retains Dialer identity,
singleton reuse, tel/SIP handlers and the normal launch route. VoipService,
VoipRpc, Account/Contacts services and the native call engine remain shared;
closing the UI does not terminate calls or the engine.

Component-owned `phone.view.select` and `phone.state` use the shared SDK,
ordinary generated discovery and exact live targets. Internal panels are not
URL subroutes. Human navigation uses the same field/executor, with actual
rendered selection verification. Call operations continue to prefer structured
VoIP RPCs and canonical call ID readback, not another UI call engine.

App-owned teardown removes exact socket/key handlers, duration/search timers
and its local DTMF context, and refuses late asynchronous rendering. The owned
installed panel test never places calls or modifies accounts; real SIP/audio
and account-backed qualification remain separate from package migration.

**Status:** implementation contract
**Primary telephony engine:** baresip
**Control transport:** baresip `ctrl_dbus`, user/session bus
**Human media:** PipeWire / WirePlumber
**Incoming alert:** local generated WAV selected in Phone Settings; never TTS
**Agent media:** minimal `appmage_voip.so` baresip extension + local Unix PCM transport
**Account authority:** AppMageOS Online Accounts
**Frontend:** Phone built-in application
**Background operation:** always-on per-user VoIP service when configured
**Chat integration:** explicitly out of scope for this implementation
**Agent calling:** mandatory P0 capability

---

# 1. Core Product Decision

AppMageOS does **not** embed SIP inside the Phone application.

The architecture is:

```text
                         Online Accounts
                               │
                   SIP accounts / credentials
                               │
                               ▼
                         VoipService
                 existing per-user OS server
                               │
                   ┌───────────┴───────────┐
                   │                       │
                 D-Bus                 Agent IPC
                   │                       │
                   ▼                       ▼
              baresip daemon       AgentVoiceSession
                   │                       │
        ┌──────────┴─────────┐             │
        │                    │             │
     SIP/RTP              appmage_voip.so ◄┘
        │
        ├── PipeWire → Human
        │
        └── PCM bridge → Agent
```

The Phone app is merely one UI over `VoipService`.

Therefore:

```text
Phone closed
    ↓
baresip remains registered
    ↓
incoming INVITE arrives
    ↓
VoipService receives event
    ↓
AppMageOS incoming-call UI appears
```

Closing Phone MUST NOT:

* unregister SIP accounts
* terminate baresip
* terminate an active call
* stop incoming calls
* stop agent calls

Incoming ringing is owned by `VoipService` through a dedicated PipeWire playback
process and uses a locally generated, non-speech WAV selected by the user (`Classic`, `Pulse`, or `Chime`). Baresip's own `ring_aufile` is disabled so its menu player cannot outlive canonical call state. The generated
asset lives in the private per-user VoIP runtime directory, so ringing never invokes
a paid TTS provider. Answer, decline, establishment, remote close, failure, and service
shutdown all terminate playback explicitly. Once Baresip accepts a local Decline or
Hangup command, that native acknowledgement is the state-transition boundary and the
canonical call ends immediately; a late `CALL_CLOSED` event is idempotent. A remote
hangup ends directly on `CALL_CLOSED` without waiting for Contacts or database work.
There is no termination polling or timer fallback.
The automatic call UI is a compact persistent dialog at the notification edge, not
a panel applet. Exactly one authoritative call surface is visible: when Dialer is
focused, its in-app call UI suppresses the system call surface; when an existing
Dialer window is open but unfocused or minimized, an incoming call raises that
singleton window; and when Dialer is closed, the system call surface appears.
Answering or declining from the system surface does not itself launch Dialer.

---

# 2. Process Model

There is exactly:

```text
ONE baresip process
PER logged-in AppMageOS user
```

regardless of:

```text
1 SIP account
5 SIP accounts
20 SIP accounts
```

Baresip represents the accounts as multiple UAs internally.

Do **not** run:

```text
baresip-account1.service
baresip-account2.service
baresip-account3.service
```

And do not run one agent baresip and one human baresip.

The process is shared.

Baresip supports a configurable maximum number of calls and multiple user agents; the current config exposes `call_max_calls`, and its account module supports adding/removing UAs at runtime. ([GitHub][3])

---

# 3. Service Lifecycle

User unit:

```text
appmage-voip.service
```

Conceptually:

```ini
ExecStart=/usr/bin/baresip -f %t/appmage/voip/baresip
Restart=on-failure
RestartSec=2
```

Exact sandboxing should follow existing AppMageOS user-service conventions.

Important lifecycle rule:

```text
enabled VoIP account count == 0
AND active call count == 0
        ↓
stop baresip
```

Whereas:

```text
enabled VoIP account count > 0
        ↓
baresip must be running
```

The Phone UI has no effect on this decision.

---

# 4. First Account

User adds first SIP account:

```text
Online Accounts
      ↓
SIP account created
      ↓
VoipService sees enabled VoIP capability
      ↓
generate runtime configuration
      ↓
systemctl --user start appmage-voip.service
      ↓
baresip starts
      ↓
UA created
      ↓
REGISTER
      ↓
account becomes Registered
```

---

# 5. Additional Accounts

Adding another account does NOT restart the daemon.

Use runtime account management.

Baresip provides `uanew` and `uadel`, specifically for adding/removing user agents. ([GitHub][4])

Conceptually:

```text
Account added
   ↓
VoipService
   ↓
create UA
   ↓
registration
```

No interruption to existing registrations.

---

# 6. Removing the Last Account

If no active call:

```text
remove UA
delete runtime credentials
stop baresip
```

If an active call exists:

```text
account removal requested
       ↓
mark account pendingRemoval
       ↓
allow current call to finish
       ↓
remove UA
       ↓
stop daemon if no other accounts
```

Do not unexpectedly terminate a conversation because the settings UI changed.

---

# 7. Online Accounts Own SIP Configuration

SIP becomes a proper AppMageOS Online Account type.

Example:

```text
Online Accounts

SIP

Office Line
Registered

Home PBX
Registered

Customer Support
Authentication required
```

Accounts Authority owns:

* account lifecycle
* credentials
* enable/disable
* pause/resume
* service authorization
* agent authorization
* account health

`VoipService` consumes those accounts.

It does not create another account database.

---

# 8. SIP Account Fields

Basic setup:

```text
Display name
SIP address / AOR
Registrar
Authentication username
Password

Transport
    Auto
    UDP
    TCP
    TLS
```

Advanced:

```text
Outbound proxy

Registration interval
Fallback registration interval

DTMF
    Auto
    RTP events
    SIP INFO

Codecs
    Opus
    G.722
    PCMA
    PCMU

NAT traversal
    Auto
    ICE
    STUN
    TURN
    None

STUN server

TURN server
TURN username
TURN password

Media encryption
    Auto
    SRTP
    Required SRTP
    DTLS-SRTP
    None

TLS verification
    On

Custom CA
    optional
```

Baresip already exposes corresponding transport, media encryption, codec, STUN/TURN/ICE, DTMF and account-level configuration mechanisms. ([GitHub][5])

Do not expose every obscure baresip parameter in the normal screen.

Put uncommon options under:

```text
Advanced SIP Settings
```

---

# 9. Credentials

Credentials remain authoritative in:

```text
Accounts Authority
      ↓
Keyring
```

Never store the permanent SIP password in:

```text
~/.baresip/accounts
```

AppMageOS generates any baresip-required account configuration under:

```text
$XDG_RUNTIME_DIR/appmage/voip/
```

Permissions:

```text
0700 directory
0600 files
```

This is volatile user runtime storage.

At logout/reboot it disappears.

No password in:

* process arguments
* application logs
* D-Bus events
* Phone WebView
* call history database

---

# 10. Control Plane

Use:

```text
baresip
   │
ctrl_dbus.so
   │
user session D-Bus
   │
VoipService
```

Not:

```text
Phone UI → baresip
```

And not:

```text
Agent → baresip
```

The baresip D-Bus control interface supports command invocation and emits call/UA events as D-Bus signals. ([GitHub][1])

Only `VoipService` interprets baresip state for AppMageOS.

---

# 11. Control Ownership

Everything calls:

```text
VoipService
```

including:

```text
Phone
Notifications
Contacts
People widget
Global Search
os-cfg
AI agents
desktop shortcuts
lock screen
panel
```

No other AppMage component controls baresip directly.

---

# 12. Why `VoipService` Is Necessary

Baresip thinks in terms of:

```text
UA
AOR
call-id
SIP URI
```

AppMageOS thinks in terms of:

```text
Online Account UUID
canonical Call UUID
Contact UUID
agent session
audio route
OS state
```

`VoipService` translates between them.

---

# 13. Canonical Call Identity

Every call receives an AppMage UUID:

```text
callId
```

Separate from baresip's SIP call ID.

Mapping:

```text
AppMage call UUID
       ↕
baresip call ID
```

Baresip itself exposes persistent call identifiers and `call_find_id()` in its current API. ([GitHub][2])

Everything above VoipService uses the AppMage UUID.

---

# 14. Canonical Call States

```text
NEW

OUTGOING
DIALING
RINGING
EARLY_MEDIA

INCOMING

ESTABLISHED

HELD

TRANSFERRING

ENDING

ENDED

FAILED
```

Additional attributes:

```text
direction
accountId
contactId
peerUri
displayName
mediaOwner
muted
held
secure
codec
duration
agentSessionId
```

---

# 15. Registration State Model

Do not expose merely:

```text
connected = true/false
```

Use:

```text
DISABLED
STARTING

REGISTERING
REGISTERED

OFFLINE
RETRYING

AUTH_REQUIRED
SERVER_UNREACHABLE
DNS_ERROR
TLS_ERROR

DEGRADED

PAUSED
ERROR
```

Each account status should include:

```text
state
reason
sipResponseCode
lastAttemptAt
lastRegisteredAt
nextRetryAt
transport
registrar
networkInterface
```

---

# 16. Phone Account Status UX

Example:

```text
Office SIP

● Registered
sip:alex@example.com

TLS · SRTP
Wi-Fi
Last registered 4 minutes ago

[Call Test]
[Advanced]
```

Failure:

```text
Office SIP

● Authentication required

Registrar rejected the credentials.
SIP 401

[Fix Account]
```

Network failure:

```text
Office SIP

○ Waiting for network
```

Reconnect:

```text
Office SIP

◌ Reconnecting…
Attempt 2
```

Users should never have to inspect baresip logs to know whether their phone is actually reachable.

---

# 17. Network Roaming

Load:

```text
netroam.so
```

Baresip explicitly supports automatic network roaming and describes `netroam` as detecting and applying changes to local network addresses. ([GitHub][6])

Do **not** bind baresip permanently to:

```text
wlan0
```

unless explicitly configured.

Normal default:

```text
net_interface unset
```

so changing:

```text
Ethernet
→ Wi-Fi
→ hotspot
→ another Wi-Fi
```

can be detected.

---

# 18. AppMageOS Network Integration

Do not add another NetworkManager watcher inside VoipService if AppMageOS already has a canonical network/connectivity service.

Implementers MUST locate the existing OS network-event API and subscribe to that.

Relevant events should conceptually include:

```text
network-online
network-offline

default-route-changed

interface-added
interface-removed

connectivity-changed

dns-changed

resume-from-suspend
```

---

# 19. Network Recovery

Network disappears:

```text
OS NetworkService
      ↓
network-offline
      ↓
VoipService
      ↓
accounts → OFFLINE
```

Do not continuously restart baresip.

Do not destroy the UAs.

Do not continuously retry at millisecond intervals.

---

# 20. Network Returns

```text
network-online
      ↓
2–5 second stability debounce
      ↓
allow netroam to refresh addresses
      ↓
reconcile registration state
      ↓
re-register unhealthy UAs
```

Retry policy approximately:

```text
1 sec
2 sec
5 sec
15 sec
30 sec
60 sec
```

with jitter.

Cap at a sensible interval.

Once successful:

```text
REGISTERED
```

---

# 21. Wi-Fi Switching Requirement

Required acceptance behavior:

```text
Wi-Fi A
REGISTERED
    ↓
disconnect
    ↓
Wi-Fi B
    ↓
network settles
    ↓
automatic registration recovery
    ↓
REGISTERED
```

No Phone restart.

No logout.

No manual account toggle.

No baresip restart unless baresip itself becomes unhealthy.

---

# 22. Active Calls During Network Change

Registration recovery and active-call continuity are different problems.

We MUST guarantee:

> registrations recover automatically.

We MUST NOT claim:

> an established RTP/SIP call can always survive moving between unrelated IP networks.

Whether a live call survives depends on SIP server behavior, ICE/NAT, transport and route continuity.

If a call dies because the network disappeared:

```text
ENDED
reason = NETWORK_LOST
```

Call history should say:

```text
Call ended
Network connection changed
```

Then account registration should recover automatically.

---

# 23. Suspend / Resume

On resume:

```text
OS resume
   ↓
network stabilization
   ↓
registration reconciliation
```

Do not assume registrations survived laptop sleep.

Account UI should recover automatically.

---

# 24. Baresip Crash

Systemd:

```text
Restart=on-failure
```

After restart:

```text
baresip starts
   ↓
VoipService reconnects
   ↓
accounts recreated/reloaded
   ↓
registration
```

Phone app need not be open.

---

# 25. VoipService Restart

Important inverse case:

```text
system-ui-server restarts
```

but baresip is still alive.

VoipService reconnects to D-Bus and performs reconciliation:

```text
query UA state
query registrations
query active calls
reconstruct canonical state
```

Do not assume event history was preserved.

Events are signals.

Canonical state must be reconstructable.

---

# 26. No Event-Only State Machine

Wrong:

```text
received CALL_ESTABLISHED
therefore call exists forever
```

Correct:

```text
event
  ↓
update state

manager reconnect
  ↓
query actual baresip state
  ↓
reconcile
```

Events provide immediacy.

Queries provide truth after disruption.

---

# 27. Native Code Budget

There should be exactly one AppMage-specific baresip module:

```text
appmage_voip.so
```

Keep it tiny.

It MUST NOT implement:

* SIP
* SDP
* RTP
* codecs
* ICE
* STUN
* TURN
* TLS
* SRTP
* transcription
* VAD
* AI
* TTS
* Contacts
* account management

Baresip owns telephony.

AppMage's module only solves things baresip cannot expose cleanly enough for our OS.

---

# 28. `appmage_voip.so` Responsibilities

Only:

### A. Call-aware media bridge

Expose decoded/encoded PCM to the AppMage agent subsystem.

### B. Call-ID-safe control helpers

Where stock baresip commands depend on a selected/current call, provide narrow AppMage commands keyed explicitly by baresip call ID.

Examples:

```text
appmage_answer <call-id>
appmage_hangup <call-id>
appmage_hold <call-id>
appmage_resume <call-id>
appmage_mute <call-id> <on|off>
appmage_dtmf <call-id> <digit>
appmage_transfer <call-id> <uri>

appmage_media_mode <call-id> <human|agent|assist>
appmage_media_flush <call-id>
```

The public baresip API already exposes call answer, hangup, hold, DTMF, transfer and call identification primitives. ([GitHub][2])

This keeps native code extremely small.

Muting belongs to the call. The engine keeps a microphone switch for each call, and stock `mute` flips the switch of
whichever call is selected. `appmage_mute` sets it for one call, so a new or second call starts with the microphone on,
and a call taken back from hold is muted or not as it was left. `muted` of a call is what the engine last accepted for it.

---

# 29. Why Add Call-Aware Helpers

Many traditional baresip menu commands operate on a notion of:

```text
current call
```

That is fine for a CLI.

It is not ideal for:

```text
Phone UI
+
AI agent
+
multiple calls
+
asynchronous RPC
```

We want:

```text
hangup(callUuid)
```

to be deterministic.

No global current-call races.

---

# 30. Human Media Path

Normal human call:

```text
Microphone
    │
PipeWire
    │
baresip
    │
encoder
    │
RTP
    ▼
Remote


Remote
    │
RTP
    │
decoder
    │
baresip
    │
PipeWire
    ▼
speaker / headset / Bluetooth
```

Baresip has a native PipeWire audio driver. ([GitHub][6])

No audio enters the Phone WebView.

The same rule applies to local AI voice surfaces. Agent chat and the avatar
companion use a server-owned PipeWire transport (`pw-cat`, 16 kHz mono PCM,
`Communication` media role) connected to the shared `VoiceEngineFactory`.
WebKit receives no microphone or playback stream. It receives only session
status, transcripts, and a sequenced normalized RMS envelope for animation.
The avatar feeds that envelope into its existing lip-sync controller and resets
the level to zero on interruption, speech completion, or session teardown.

```text
PipeWire capture ──► VoiceEngineFactory ──► PipeWire playback
                              │
                              └──► status / transcript / RMS ──► web UI
```

`WebAudioClient` remains an explicit transport for remote AppBuilder clients;
it is not the local AppMageOS desktop transport. SIP agent sessions adapt the
baresip per-call PCM FIFOs into the same voice-engine contract, so local voice,
avatar voice, and phone-agent voice do not implement separate STT/agent/TTS
loops.

---

# 31. Media Ownership

Every call has:

```text
mediaOwner
```

Values:

```text
HUMAN
AGENT
ASSISTED
```

This is an AppMageOS concept.

---

# 32. HUMAN

```text
mediaOwner = HUMAN
```

Audio:

```text
Mic → remote
remote → speaker
```

No agent receives PCM unless separately authorized.

---

# 33. AGENT

```text
mediaOwner = AGENT
```

Audio:

```text
remote
   ↓
baresip decoder
   ↓
appmage_voip
   ↓
AgentVoiceSession
   ↓
STT
   ↓
AI
   ↓
TTS
   ↓
AgentVoiceSession
   ↓
appmage_voip
   ↓
baresip encoder
   ↓
remote
```

Local speaker should normally be silent.

Local microphone should not be transmitted.

---

# 34. ASSISTED

```text
mediaOwner = ASSISTED
```

Normal human audio remains unchanged:

```text
Mic → remote
remote → speaker
```

But the bridge additionally copies:

```text
incoming PCM
outgoing PCM
```

to the agent subsystem.

This enables:

* live transcription
* summaries
* meeting notes
* retrieval
* suggested responses
* action extraction

without AI speaking.

This can become a powerful feature later.

---

# 35. Baresip Filter Integration

Baresip's current audio architecture is:

```text
ausrc
 ↓
audio buffer
 ↓
audio filters
 ↓
encoder
 ↓
RTP
```

and the receive side similarly invokes decode filters before playback. The public filter callbacks receive both an audio context and mutable audio frames. ([GitHub][2])

That is where `appmage_voip.so` taps call audio.

The existing `sndfile` module demonstrates that baresip filters can access both encoded-direction and decoded-direction PCM independently. ([GitHub][7])

---

# 36. Call ↔ Audio Mapping

Native module maintains:

```text
baresip audio*
       ↕
baresip call ID
```

using:

```text
call_audio(call)
call_id(call)
```

from the public API. ([GitHub][2])

Therefore every PCM frame can be associated with the correct call.

This is critical for multiple concurrent calls.

---

# 37. Agent Media Transport

Do NOT use:

* temporary WAV files
* HTTP
* browser WebSocket
* base64
* JSON audio packets

Use:

```text
Unix domain sockets
```

under:

```text
$XDG_RUNTIME_DIR/appmage/voip/agent/
```

Permissions:

```text
0700 directory
0600 sockets
```

Prefer:

```text
SOCK_SEQPACKET
```

for framed PCM transport.

---

# 38. Per-Call Media Channel

Conceptually:

```text
$XDG_RUNTIME_DIR/appmage/voip/agent/<session>.sock
```

The control handshake identifies:

```text
callId
direction
sampleRate
channels
sampleFormat
ptime
```

Audio payload remains binary.

---

# 39. PCM Format

Do not force baresip itself to speak the transcription engine's preferred format.

Bridge reports actual frames:

```text
8000 Hz S16 mono
16000 Hz S16 mono
48000 Hz S16 mono
...
```

depending on the negotiated call.

`AgentVoiceSession` performs normalization.

Reason:

```text
telephony media
≠
AI media format
```

Do not complicate the native module with AI-specific assumptions.

---

# 40. AgentVoiceSession

This belongs in JS/Bun/AppMage AI infrastructure, not baresip.

Responsibilities:

```text
call binding
PCM resampling
VAD
turn detection

streaming STT

agent orchestration

streaming TTS

barge-in

media buffering
```

---

# 41. Incoming Agent Audio

```text
remote PCM
     ↓
AgentVoiceSession
     ↓
VAD
     ↓
streaming transcription
     ↓
partial transcript
     ↓
final transcript
     ↓
agent
```

The agent can therefore begin reasoning before the caller finishes a long utterance if the model supports it.

---

# 42. Outgoing Agent Audio

```text
agent text
    ↓
streaming TTS
    ↓
PCM
    ↓
agent media socket
    ↓
appmage_voip.so
    ↓
baresip
    ↓
encoder
    ↓
RTP
```

No SIP.js or browser WebRTC is involved.

---

# 43. Headless Agent Requirement

This is a **hard acceptance test**.

Agent calling MUST work on a system where:

```text
physical microphone unavailable
physical speaker unavailable
```

Do not declare the media bridge finished merely because it works by replacing microphone samples on a developer laptop.

If necessary, `appmage_voip.so` must also expose a tiny clocked AppMage audio source/player implementation so an autonomous agent call does not depend on physical hardware producing the transmit cadence.

Baresip's public API explicitly allows custom `ausrc` and `auplay` implementations. ([GitHub][2])

This is probably the only slightly non-trivial native portion.

---

# 44. Barge-In

During TTS:

```text
AI speaking
    ↓
remote caller starts talking
    ↓
RX PCM continues arriving
    ↓
VAD detects speech
    ↓
cancel current TTS
    ↓
listen
```

This must not require ending or renegotiating the SIP call.

---

# 45. Agent Can Send DTMF

Required for calls like:

```text
Press 1 for sales
Enter your PIN
```

Agent API:

```text
sendDtmf(callId, "1")
```

Baresip supports RTP telephone events / SIP INFO and exposes `call_send_digit()` in its public API. ([GitHub][2])

---

# 46. Agent Can Initiate Calls

Example:

```text
PhoneAgent
   ↓
VoipService.dial({
    accountId,
    target,
    mediaOwner: "agent"
})
```

Result:

```text
canonical Call UUID
```

Agent receives events:

```text
DIALING
RINGING
ESTABLISHED
ENDED
```

---

# 47. Agent Can Receive Calls

Per-account policy decides eligibility.

Example:

```text
Incoming call
      ↓
VoipService
      ↓
account.agentAccess == true
      ↓
routing policy
```

Possible actions:

```text
human
agent
reject
```

---

# 48. Agent Account Permission

Online Accounts:

```text
Agent access

[ ] Allow AI agents to use this line
```

Default:

```text
OFF
```

Turning it on enables further options.

---

# 49. Agent Incoming Policy

Whether the Assistant may use a line (`agentAccess`) and which calls it answers
(`agentIncomingPolicy`, `defaultAgentId`) is the person's decision, made in
Settings. `UserAccountService` keeps it so for every operation that changes an
account (`refuseOwnAccess` in `helpers/person-only-settings.js`). The
instructions for a call are open to the Assistant.

```text
Incoming calls

● Ask me
○ Human only
○ Allow manual AI answer
○ AI if unanswered
○ AI answers automatically
```

P0 implementation only needs:

```text
Human
Manual AI answer
Agent-initiated answer through authorized API
```

But the data model must support the remaining policies.

---

# 50. Agent Selection

Optional:

```text
Default agent
    Omnix Receptionist
```

or:

```text
No default
```

Do not bake a particular AppMage AI product into VoipService.

Store an agent capability/identifier.

---

# 51. Human → Agent Handoff

During call:

```text
[Let AI Handle]
```

Then:

```text
mediaOwner HUMAN
       ↓
     AGENT
```

Same SIP call.

Same call UUID.

Same remote party.

No redial.

---

# 52. Agent → Human Handoff

Agent can request:

```text
handoffToHuman(callId)
```

OS alerts user:

```text
AI is handing this call to you

John Doe
00:04:18

[Take Call]
```

On acceptance:

```text
mediaOwner = HUMAN
```

---

# 53. Assisted Mode

During a normal human call:

```text
[AI Assist]
```

Enables:

```text
live transcription
notes
suggestions
```

without giving the agent permission to send audio.

This permission should be distinct from:

```text
agentControlCall
```

---

# 54. Framework `PhoneAgent` / `PhoneManager`

Implementers MUST search the existing AppMage framework and identify the exact existing telephony abstraction before renaming or replacing anything.

Do not create a second parallel phone-agent framework.

The existing class that currently wraps SIP.js for Omnix/WorxBots should become transport-independent.

Conceptually:

```text
PhoneAgent
    │
    ▼
TelephonyAdapter
    │
    ├── SipJsTelephonyAdapter
    │
    └── AppMageOsVoipAdapter
```

---

# 55. Preserve Existing SIP.js

Do not break Omnix/WorxBots.

Existing environment:

```text
browser/cloud
    ↓
SIP.js
```

continues to work.

AppMageOS:

```text
PhoneAgent
    ↓
AppMageOsVoipAdapter
    ↓
VoipService
    ↓
baresip
```

Same high-level agent logic.

Different telephony transport.

---

# 56. Telephony Adapter Contract

Something approximately like:

```text
dial()
answer()
reject()
hangup()

hold()
resume()

sendDtmf()

transfer()

getCall()
listCalls()

onCallEvent()

openMediaSession()
closeMediaSession()
```

Media interface:

```text
onRemoteAudio(frame)

writeAgentAudio(frame)

onMediaFormatChanged()
```

Do not expose:

```text
RTCPeerConnection
MediaStreamTrack
baresip call*
```

to PhoneAgent.

---

# 57. PhoneAgent Responsibility

PhoneAgent owns:

```text
AI conversation
STT
TTS
agent behavior
call objective
business workflow
```

It does NOT own:

```text
REGISTER
SIP transport
RTP
codec negotiation
ICE
microphone
speaker
```

---

# 58. Phone App

Primary navigation:

```text
Phone

Favorites
Recents
Contacts
Voicemail
Dialpad
```

Accounts/settings can be accessible through toolbar/settings.

No Chat tab.

---

# 59. Dialpad

```text
┌───────────────────────────┐
│        +91 98765...       │
│                           │
│     1     2 ABC   3 DEF   │
│     4     5       6       │
│     7     8       9       │
│     *     0       #       │
│                           │
│           📞              │
└───────────────────────────┘
```

If multiple outbound accounts:

```text
Call using

Office SIP
Personal SIP
```

Remember default.

---

# 60. Account Selection

Preferred resolution:

1. explicit account
2. contact/number route preference if configured
3. user's default outbound SIP account
4. if ambiguous, ask

Never silently use an arbitrary account.

---

# 61. Contacts Integration

Phone does not maintain contacts.

It consumes Unified Contacts.

Contacts view:

```text
Search contacts…

John Doe
Mary
Donald
...
```

Click:

```text
John Doe

Mobile
+91 ...

Office
+1 ...

[Call]
```

---

# 62. Contact Matching for Incoming Calls

Incoming:

```text
sip:+919876543210@provider
```

normalize target.

Then:

```text
UnifiedContactsService.resolvePhone()
```

If found:

```text
John Doe
```

Else:

```text
+91 98765 43210
```

Do not duplicate the contact into Phone's DB.

---

# 63. Incoming Call UI

Phone app need not exist.

System event:

```text
CALL_INCOMING
```

produces an AppMageOS incoming-call surface.

Example:

```text
                 John Doe

                Office SIP

        Incoming call…

     [Decline]      [Answer]
```

If agent enabled:

```text
[Decline] [AI Answer] [Answer]
```

Do not show AI Answer if account policy forbids it.

---

# 64. Incoming Call Sound

Ringtone belongs to OS-level communication/audio handling, not the Phone WebView.

It must work while Phone is closed.

Use the existing global/background audio architecture rather than an audio element inside Phone.

When:

```text
answered
rejected
caller hangs up
```

ringing stops immediately.

---

# 65. Do Not Let Baresip UI Own UX

Disable/avoid its GTK UI.

Baresip is headless infrastructure.

AppMageOS owns:

* ringtone
* notifications
* incoming overlay
* call screen
* audio routing UI
* missed-call notifications

---

# 66. Active Call UI

```text
John Doe

Office SIP

04:32

[Mute]       [Keypad]      [Audio]

[Hold]       [Transfer]    [Add Call]

[AI Assist]  [Let AI Handle]

             [End]
```

Only display actions actually supported.

---

# 67. Closing Phone During Call

Required:

```text
close Phone window
```

Call continues.

A dynamic OS indicator remains.

---

# 68. Panel Integration

No permanent Phone applet required.

Idle:

```text
nothing
```

Active call:

```text
📞 John · 04:32
```

Click:

```text
John Doe
04:32

[Mute]
[Hold]
[Keypad]
[Audio]
[End]
```

---

# 69. Agent Call Panel State

If AI owns the call:

```text
AI 📞 John · 02:11
```

Click:

```text
AI is handling this call

Live transcript
...

[Take Over]
[End Call]
```

This makes autonomous telephony visible to the user.

---

# 70. Notifications

Missed:

```text
Missed call
John Doe
Office SIP

[Call Back]
```

Incoming notification fallback:

```text
John Doe
Incoming call

[Decline] [Answer]
```

Call-back resolves the original account unless the user changes it.

---

# 71. Lock Screen

Incoming calls may expose:

```text
caller
account label
Answer
Decline
```

Privacy setting:

```text
Show contact
Show number only
Generic incoming call
```

Agent status should not expose transcript on the lock screen.

---

# 72. Do Not Disturb

Phone integrates with the OS notification/attention policy.

Possible policy:

```text
Calls
    Allow
    Favorites only
    None
```

This controls alerts.

It does NOT unregister the SIP account.

---

# 73. Audio Routing

Audio routing belongs to the existing OS audio service.

Phone calls something equivalent to:

```text
AudioService.getCommunicationDevices()

AudioService.setCommunicationInput()
AudioService.setCommunicationOutput()
```

Do not build another PipeWire device manager inside Phone.

---

# 74. Communication Audio Role

Phone should use communication-role streams where possible.

This lets WirePlumber correctly prioritize:

```text
headset
Bluetooth headset
USB audio
speaker
```

---

# 75. Bluetooth

Expected path:

```text
BlueZ
 ↓
WirePlumber
 ↓
PipeWire
 ↓
baresip
```

Phone UI:

```text
Audio

✓ Bluetooth Headset
  Laptop Speakers
  USB Headset
```

Switch should be possible during an established call.

---

# 76. Device Hotplug

Plug headset during call:

```text
PipeWire event
    ↓
AudioService
    ↓
VoipService / Phone UI
```

User can select it.

Do not renegotiate SIP merely because the speaker changed.

---

# 77. Microphone Permission

The Phone WebView never receives raw microphone permission.

The privileged telephony service uses PipeWire through the OS audio policy.

This significantly reduces WebView security exposure.

---

# 78. Call Waiting

Backend should support:

```text
Call A established

Call B incoming
```

UI:

```text
Incoming call from Mary

[Decline]
[End & Answer]
[Hold & Answer]
```

Baresip supports multiple calls and has configurable call-hold behavior. ([GitHub][3])

---

# 79. Multiple Calls

Canonical model supports multiple simultaneous calls immediately.

Even if initial UX optimizes around one active call.

Do not design:

```text
currentCall
```

as the sole global state.

Use:

```text
Map<callId, Call>
```

and optionally:

```text
foregroundCallId
```

---

# 80. Hold

```text
hold(callId)
```

State:

```text
ESTABLISHED → HELD
```

Resume:

```text
HELD → ESTABLISHED
```

---

# 81. DTMF

Keypad during call:

```text
1 2 3 ...
```

sends DTMF through VoipService.

No browser audio tones used as signaling.

---

# 82. Blind Transfer

P0:

```text
Transfer
   ↓
enter number/contact
   ↓
Transfer
```

Use baresip transfer capability.

---

# 83. Attended Transfer

Support in backend contract now.

UI can come after basic transfer is verified against real SIP providers.

State model must permit:

```text
Call A
hold
Call B
consult
transfer A → B
```

---

# 84. Voicemail

If account supports SIP MWI:

```text
Voicemail
```

tab can show:

```text
Office SIP
3 new messages

[Call Voicemail]
```

Do not attempt to build a generic voicemail recording server locally.

Provider voicemail remains provider voicemail.

---

# 85. Recents / Call History

Persistent database:

```text
~/.local/share/appmage/voip/voip.db
```

SQLite WAL.

Tables roughly:

```text
calls
call_events
account_preferences
diagnostic_events
```

Not credentials.

---

# 86. `calls`

```text
id UUID

account_id UUID

baresip_call_id

direction

peer_uri
normalized_number

contact_id NULL

display_name_snapshot NULL

started_at
ringing_at NULL
answered_at NULL
ended_at NULL

duration_ms

result
    completed
    missed
    rejected
    cancelled
    busy
    failed

end_reason

media_owner
agent_session_id NULL

secure_media
codec NULL

created_at
updated_at
```

---

# 87. Contact Snapshot

Keep canonical `contact_id`.

Display should normally resolve current Contact data.

A small historical display-name snapshot may be retained so old call logs remain understandable if the contact is later deleted.

---

# 88. Call History UX

```text
Today

John Doe                         4:22 PM
Incoming · 8 min · Office SIP

Mary                            11:03 AM
Missed · Personal SIP

+91 98...                        9:15 AM
Outgoing · 42 sec
```

Click:

```text
Call back
Open Contact
Copy Number
Details
```

---

# 89. Global Search

Searching:

```text
John
```

may return:

```text
Contact
John Doe

Call
John Doe · Today · 8 min
```

Call-history content comes from VoipService.

---

# 90. `tel:` Integration

OS URL broker should route:

```text
tel:+919876543210
```

to:

```text
VoipService
```

Not directly to Phone's DOM.

If one account:

```text
Phone opens ready to call
```

If several:

```text
Choose line
```

---

# 91. `sip:` Integration

Likewise:

```text
sip:john@example.com
```

should be handled by Phone/VoipService.

Browser pages must not connect to baresip themselves.

---

# 92. Desktop Contact Shortcuts

Existing Contact shortcut:

```text
John Doe
```

context menu:

```text
Call

  Mobile
  Office

Message
Email
Schedule
```

Call uses VoipService.

---

# 93. People Widget

Person:

```text
John Doe
[Call]
```

or right-click:

```text
Call mobile
Call office
```

No duplicate phone state inside the widget.

---

# 94. QuickContactCard

Everywhere:

```text
John Doe

[Message]
[Call]
[Email]
[Schedule]
```

Call routes resolve through Phone/Contacts.

---

# 95. Mail Integration

Click sender:

```text
QuickContactCard
```

then:

```text
Call
```

Mail knows nothing about SIP.

---

# 96. Calendar Integration

Participant:

```text
John Doe
```

can expose:

```text
Call
```

through QuickContactCard.

No direct Calendar→baresip dependency.

---

# 97. Phone RPC

Suggested canonical API:

```text
VoipRpc.getServiceStatus()

VoipRpc.listAccounts()
VoipRpc.getAccountStatus(accountId)

VoipRpc.listCalls()
VoipRpc.getCall(callId)

VoipRpc.dial(...)
VoipRpc.answer(callId)
VoipRpc.reject(callId)
VoipRpc.hangup(callId)

VoipRpc.hold(callId)
VoipRpc.resume(callId)

VoipRpc.setMuted(callId, muted)

VoipRpc.sendDtmf(callId, digits)

VoipRpc.transfer(callId, target)
VoipRpc.attendedTransfer(...)

VoipRpc.getAudioRoutes()
VoipRpc.setInputDevice(...)
VoipRpc.setOutputDevice(...)

VoipRpc.getHistory(...)
VoipRpc.clearHistory(...)

VoipRpc.getVoicemailState(...)

VoipRpc.retryRegistration(accountId)
VoipRpc.testAccount(accountId)
```

---

# 98. Agent RPC

Separate privileged operations:

```text
VoipRpc.agentDial(...)

VoipRpc.agentAnswer(callId, agentId)

VoipRpc.attachAgent(callId, mode)
VoipRpc.detachAgent(callId)

VoipRpc.handoffToAgent(callId, agentId)
VoipRpc.handoffToHuman(callId)

VoipRpc.getAgentMediaState(callId)
```

Web Phone frontend should not receive raw agent media APIs.

---

# 99. Event Bus

Emit:

```text
voip-service-state-changed

voip-account-state-changed
voip-registration-changed

voip-call-added
voip-call-updated
voip-call-ended

voip-incoming-call
voip-missed-call

voip-audio-route-changed

voip-agent-state-changed

voip-network-recovery-changed

voip-voicemail-changed
```

---

# 100. Small Event Payloads

Example:

```json
{
  "callId": "..."
}
```

or:

```json
{
  "accountId": "...",
  "state": "REGISTERED"
}
```

UI re-queries canonical state.

Do not broadcast enormous call objects across every OS surface.

---

# 101. `os-cfg`

Required:

```text
os-cfg voip status

os-cfg voip accounts

os-cfg voip calls

os-cfg voip history

os-cfg voip dial <target> --account <id>

os-cfg voip answer <call-id>

os-cfg voip reject <call-id>

os-cfg voip hangup <call-id>

os-cfg voip hold <call-id>

os-cfg voip resume <call-id>

os-cfg voip dtmf <call-id> 1

os-cfg voip transfer <call-id> <target>
```

Agent-specific:

```text
os-cfg voip agent attach <call-id>
os-cfg voip agent detach <call-id>
```

---

# 102. Permission Model

Separate:

```text
voip.read

voip.dial
voip.answer
voip.hangup

voip.control
voip.transfer

voip.history.read

voip.agent.use

voip.audio.transcribe

voip.audio.inject
```

An AI allowed to inspect account status is not automatically allowed to place calls.

---

# 103. Account-Level Agent Authorization

Both permission levels must pass:

```text
agent has OS permission
AND
SIP account allows agent access
```

So:

```text
voip.agent.use = true
```

does not automatically grant every SIP identity.

---

# 104. Autonomous Outbound Safety

Agent call API always specifies:

```text
accountId
target
agentId
```

Result reports:

```text
Calling +91...
using Office SIP
agent Omnix Receptionist
```

No invisible account selection.

---

# 105. Agent Visibility

Whenever an agent owns an active call, the user should be able to see it in:

```text
panel
Phone
task/agent status
```

Do not allow an AI call to become an invisible background operation.

---

# 106. Transcription Privacy

Default:

```text
call recording = OFF
transcript persistence = OFF unless requested
```

Live PCM for an agent can exist without recording the call.

If transcript storage is enabled, it needs an explicit retention policy.

---

# 107. Agent Disclosure

Support account/agent configuration such as:

```text
AI disclosure

[✓] Announce that this is an AI assistant
```

with configurable introductory phrase.

Different jurisdictions/customers will have different requirements.

Do not bake legal assumptions into the SIP engine.

---

# 108. Recording

Do not make call recording P0.

Backend can reserve:

```text
recordingState
```

for later.

If implemented later it must go through:

```text
permissions
retention
consent policy
security
```

not simply baresip's file dump.

---

# 109. Diagnostics

Phone → Accounts → SIP account → Diagnostics:

```text
Registration
Registered

Registrar
sip.example.com

Transport
TLS

Local interface
wlan0

Network
Online

Last register
20:54:31

Last response
200 OK

Next refresh
21:54

Media encryption
SRTP supported

Agent access
Enabled
```

---

# 110. Active Call Diagnostics

Advanced call details:

```text
State
Established

Codec
Opus 48 kHz

Media encryption
SRTP

RTP local
...

Packet loss
...

Jitter
...

Round-trip
...
```

Only expose values actually available.

---

# 111. Connection Reporting

Account history can retain a bounded diagnostic timeline:

```text
20:31 Registered

20:42 Network lost

20:43 Wi-Fi changed

20:43 Re-registering

20:43 Registered
```

Useful for troubleshooting.

Keep maybe:

```text
last 100–500 events
```

not indefinite logs.

---

# 112. Redacted Logs

Never log:

```text
auth_pass
TURN password
SIP credentials
```

SIP URI may itself contain personal information.

Diagnostic export should offer redaction where appropriate.

---

# 113. `Test Account`

Account screen:

```text
[Test Connection]
```

Test:

```text
DNS
transport
registration
optional SIP OPTIONS
```

It should not place an actual phone call.

Result:

```text
Registration successful
TLS verified
Registrar responded in 112 ms
```

---

# 114. Service Health

VoipService:

```text
daemonState
    stopped
    starting
    running
    degraded
    crashed
    restarting
```

Do not confuse:

```text
daemon running
```

with:

```text
account registered
```

A daemon may be healthy while one SIP account has bad credentials.

---

# 115. Security Hardening

`appmage-voip.service` should have no reason for broad filesystem access.

Aim for:

```text
NoNewPrivileges=yes
PrivateTmp=yes

ProtectSystem=strict

restrict writable paths
to user runtime VoIP area

no Linux capabilities

only necessary
AF_UNIX
AF_INET
AF_INET6
```

while still allowing:

* network
* user D-Bus
* PipeWire
* required certificate paths

Follow existing AppMageOS service-hardening patterns rather than inventing a one-off model.

---

# 116. WebView Isolation

Phone WebView gets:

```text
VoipRpc
```

It does NOT get:

```text
D-Bus
PipeWire
baresip
agent Unix sockets
Keyring secrets
```

---

# 117. No Chat Dependency

For this release:

```text
Phone
≠
Chat
```

Do not add:

* call button inside Unified Chat implementation
* Chat call timeline
* Chat provider-native calling
* WhatsApp calling

Phone operates independently.

Contacts provide the common identity layer.

That keeps scope contained.

---

# 118. Startup Performance

No SIP accounts:

```text
baresip consumes zero runtime resources
```

because it isn't running.

One or more SIP accounts:

```text
one lightweight baresip process
```

irrespective of account count.

Phone app can remain closed indefinitely.

---

# 119. Account Change Without Restart

Normal operations must not restart baresip for:

* adding account
* removing account
* pausing account
* credential refresh where UA recreation is enough

If a particular configuration change genuinely requires a process restart:

```text
active calls?
    yes → defer
    no  → restart
```

---

# 120. Phone UI Performance

Like the other AppMage applications:

* local data first
* no network wait to render history
* targeted DOM updates
* no whole-app rerender for timer ticks
* call duration timer should not trigger expensive redraws
* contact lookup cached appropriately

---

# 121. Phone Application Boot

Opening Phone:

```text
local call history
+
Contacts
+
VoipService current state
```

should render immediately.

Registration may already have been alive for hours.

Opening Phone must not trigger registration.

---

# 122. Default Screen

If no accounts:

```text
Phone

No calling account configured.

Add a SIP account to make and receive calls.

[Add Account]
```

Button routes to Online Accounts.

---

# 123. Account Error Banner

If one account fails:

```text
Office SIP needs attention
Authentication failed

[Fix]
```

But other accounts remain functional.

---

# 124. Missed Call Logic

Incoming call transitions to missed only if:

```text
never established
AND
remote caller ended / timeout
AND
user did not explicitly reject
```

Rejected:

```text
REJECTED
```

not missed.

---

# 125. Phone Numbers

Normalize phone numbers through one shared OS utility.

Do not implement different normalization in:

```text
Contacts
Phone
Chat
```

Canonical contact resolution must tolerate formatting differences.

---

# 126. URI Targets

Support:

```text
+9199...
0091...
sip:user@example.com
user@example.com
```

Provider adapter/account rules decide final SIP URI.

Do not naively concatenate strings throughout the UI.

---

# 127. Default Account Routing

Account may define:

```text
dial prefix
domain
country
```

But routing logic belongs to VoipService.

UI sends semantic target.

---

# 128. Failure UX

Examples:

```text
Couldn't place call
Office SIP isn't registered.
```

```text
Call failed
The destination is busy.
```

```text
Call ended
Network connection was lost.
```

```text
Couldn't connect securely
TLS verification failed.
```

No raw:

```text
EHOSTUNREACH
EINVAL
```

in normal UI.

---

# 129. Low-Level Error Preservation

Canonical error object still retains:

```text
domain
code
sipStatus
nativeCode
diagnostic
```

for troubleshooting.

---

# 130. Agent Error Handling

Agent receives structured failures:

```json
{
  "reason": "ACCOUNT_NOT_REGISTERED",
  "retryable": true
}
```

not a text log to parse.

---

# 131. Agent Media Backpressure

PCM path must have bounded buffers.

Never allow:

```text
slow STT
    ↓
unbounded RAM growth
```

If agent cannot consume PCM:

* drop oldest real-time audio according to policy
* report overrun
* do not block baresip's RTP/audio thread

Realtime telephony is more important than retaining every frame.

---

# 132. Native Audio Callback Rule

`appmage_voip.so` audio callbacks must:

* never perform network requests
* never call AI
* never allocate excessively
* never block waiting for JS
* never wait on disk
* never log every frame

Copy/write into bounded buffers and return quickly.

---

# 133. TTS Underrun

If outgoing agent audio runs dry:

```text
send silence
```

Do not block baresip.

Report:

```text
agent_media_underrun
```

to AgentVoiceSession.

---

# 134. Codec Changes

If negotiated media format changes:

```text
appmage_voip.so
      ↓
MEDIA_FORMAT_CHANGED
      ↓
AgentVoiceSession
```

Agent-side resampler reconfigures.

---

# 135. Call End

When call closes:

```text
close PCM stream
cancel STT
cancel TTS
finish agent session
persist call history
stop active-call notification
remove panel indicator
```

Exactly once.

All handlers must be idempotent.

---

# 136. Implementation Phases

## Phase 1 — Install and Service

* package baresip
* required codecs/modules
* PipeWire
* `ctrl_dbus`
* `netroam`
* ICE/STUN/TURN
* TLS/SRTP
* systemd user service
* lifecycle based on Online Accounts

Prove one SIP registration.

---

## Phase 2 — VoipService

Implement:

```text
daemon lifecycle
D-Bus connection

account mapping
registration tracking

call mapping
canonical call state

network event integration
recovery logic
```

No Phone UI required yet.

---

## Phase 3 — Human Calls

Prove:

```text
dial
ring
answer
reject
hangup

mute
hold/resume
DTMF

audio via PipeWire
```

---

## Phase 4 — Incoming Calls Without Phone

Close Phone completely.

Prove:

```text
incoming SIP call
    ↓
OS receives it
    ↓
notification/overlay
    ↓
answer
```

This is a release gate.

---

## Phase 5 — Phone UI

Implement:

```text
Favorites
Recents
Contacts
Voicemail
Dialpad

active call
incoming call

account status
```

---

## Phase 6 — OS Integration

Implement:

```text
Contacts
QuickContactCard
People widget
desktop Contact shortcut
panel
notifications
lock screen
global search
tel:
sip:
AudioService
```

---

## Phase 7 — `appmage_voip.so`

Implement minimal:

```text
call-ID-safe commands

RX/TX PCM taps

agent PCM injection

headless agent source/player if required
```

Do not add anything unrelated.

---

## Phase 8 — Agent Adapter

Refactor existing:

```text
PhoneAgent / PhoneManager
```

into transport-independent architecture.

Implement:

```text
AppMageOsVoipAdapter
```

Existing SIP.js remains.

---

## Phase 9 — Autonomous Agent

Prove:

```text
agent dial
agent answer

STT
TTS

DTMF

barge-in

hangup
```

---

## Phase 10 — Reliability

Only now test:

```text
Wi-Fi switching
offline/online
suspend/resume
baresip crash
user-server restart
account credential changes
device hotplug
multiple accounts
multiple calls
```

---

# 137. Critical Acceptance Matrix

Do not mark this complete until all of these pass.

### Daemon

```text
0 SIP accounts → no baresip

1 SIP account → one baresip

5 SIP accounts → still one baresip
```

### UI Independence

```text
Phone closed → incoming call works

Phone closed → active call continues
```

### Accounts

```text
add second account → no process restart

disable one account → others remain registered

bad password on one → others remain healthy
```

### Network

```text
internet disappears
→ OFFLINE

internet returns
→ automatic REGISTERED
```

```text
Wi-Fi A → Wi-Fi B
→ automatic registration recovery
```

```text
suspend → resume
→ registration recovery
```

### Engine Failure

```text
baresip crashes
→ systemd restarts
→ registrations recover
```

### Server Failure

```text
VoipService/system-ui-server restarts
→ existing baresip state reconciled
```

### Human Audio

```text
mic
speaker
USB headset
Bluetooth
```

### Calls

```text
outbound
incoming
reject
missed
busy

mute
DTMF
hold
resume

blind transfer
```

### Contacts

```text
incoming number
→ correct Contact

recent call
→ correct Contact
```

### Agent

```text
agent places call
agent receives call
```

### Headless Agent

Disable/unplug mic and speaker.

```text
agent places call
remote hears TTS
agent receives remote PCM
STT works
```

**This test is mandatory.**

### Barge-in

```text
AI speaking
caller interrupts
TTS stops
caller speech transcribes
```

### Handoff

```text
human → AI
AI → human
```

without redial.

### Security

No SIP password in:

```text
logs
DB
frontend
process arguments
persistent baresip config
```

---

# 138. Explicit Anti-Patterns

Implementers MUST NOT implement:

```text
❌ SIP.js inside Phone
```

```text
❌ audio through Phone WebView
```

```text
❌ one baresip per account
```

```text
❌ one baresip for human and another for AI
```

```text
❌ direct Phone → D-Bus
```

```text
❌ direct agent → baresip
```

```text
❌ permanent plaintext baresip passwords
```

```text
❌ Phone app required for registrations
```

```text
❌ restart baresip every time network changes
```

```text
❌ own NetworkManager watcher when OS already exposes connectivity
```

```text
❌ WAV-file transcription pipeline
```

```text
❌ unbounded PCM queues
```

```text
❌ call controls based only on global "current call"
```

```text
❌ another Contacts database
```

```text
❌ another PipeWire device manager
```

```text
❌ replace the existing SIP.js framework path globally
```

---

# 139. Final Architecture

```text
                              APPMAGEOS
                                  │
        ┌─────────────────────────┼─────────────────────────┐
        │                         │                         │
     Contacts                  Phone UI                 AI Stack
        │                         │                         │
        └───────────────┬─────────┴──────────────┬──────────┘
                        │                        │
                        ▼                        ▼
                   VoipService             PhoneAgent
                        │                        │
                        │                 AppMageOS Adapter
                        │                        │
                        └────────────┬───────────┘
                                     │
                       canonical calls/accounts
                                     │
               ┌─────────────────────┴────────────────────┐
               │                                          │
          Session D-Bus                             Agent PCM IPC
               │                                          │
               ▼                                          ▼
          ctrl_dbus.so                              appmage_voip.so
               │                                          │
               └─────────────────────┬────────────────────┘
                                     │
                                   baresip
                                     │
            ┌────────────────────────┼──────────────────────┐
            │                        │                      │
          SIP/TLS                   RTP                 netroam
            │                        │                      │
          PBX /                 ┌────┴────┐          Network changes
        provider                │         │
                                ▼         ▼
                           PipeWire      Agent
                             Human        PCM
```

And the system remains coherent:

```text
ONLINE ACCOUNTS
    owns identity + credentials

VOIPSERVICE
    owns OS telephony state

BARESIP
    owns SIP + RTP

PIPEWIRE
    owns human audio

APPMAGE_VOIP.SO
    bridges only the missing agent/media pieces

PHONE
    presents human UX

PHONEAGENT
    presents AI telephony abstraction
```

## Architectural outcome

This is no longer really a “softphone app.”

We're implementing an **OS telephony subsystem**.

The Phone application happens to be its human frontend.

An agent gets the exact same telephony subsystem through a different authorized surface:

```text
Human
   ↓
Phone
   ↓
VoipService


Agent
   ↓
PhoneAgent
   ↓
VoipService
```

and both converge here:

```text
baresip
```

That gives us **one account registration system, one call state model, one history, one network recovery system, one audio-routing stack, one security model and one telephony engine**.

The headless `appmage_voip.so` agent media path must be proven without a physical microphone or speaker before this implementation is considered complete. ([GitHub][1])

## Implementation validation checkpoint (2026-08-28)

The live development instance has proven Keyring-derived account provisioning, CA-verified SIP/TLS registration, the session D-Bus control channel, Phone UI registration state, and an outbound request reaching Telnyx. The provider returned a traceable final SIP `403` because the test account's outbound-country whitelist allows USA/Canada but not India; this is an account-policy rejection rather than a transport or registration failure.

The canonical dial path uses Baresip's structured `dialdir` command, requires the returned native call ID before reporting success, maps native events back to the preallocated AppMage call ID, normalizes URI transport parameters during reconciliation, and ignores unidentified preliminary incoming offers. Failed commands and final SIP failures are retained in canonical history without leaving active placeholder calls.

Outbound caller identity is distinct from authentication identity. Online Accounts stores an optional E.164 `callerIdNumber` and `callerIdDisplayName`; the Phone account editor validates and exposes both. Baresip retains the provider credential username as the registered AOR, while an additional `regint=0` UA carries the outbound caller identity and reuses `auth_user` for digest authentication. `VoipService` selects that UA per call with `dialdir ... cuser=<caller-id>`. This avoids both spoof-prone implicit caller IDs and providers rejecting registration when a DID is incorrectly substituted for the credential AOR.

The outbound/DID alias is intentionally transport-neutral. SIP trunks may register over TLS but deliver an assigned DID to the advertised contact over UDP; constraining the unregistered DID alias to the registration transport makes Baresip skip an otherwise exact Request-URI user match and return `404 Not Found`. Outbound calls add the configured transport explicitly to the destination URI, so this transport-neutral inbound match does not downgrade provider signaling. Exact DID matching is preferred over a broad `catchall` account so multiple SIP accounts and DIDs remain attributable.

Providers may also remove the leading `+` from an E.164 DID in the inbound Request-URI. Each configured E.164 caller identity therefore provisions two transport-neutral, non-registering inbound aliases—`+<digits>` and `<digits>`—while outbound `cuser` retains the canonical plus-prefixed value. This remains exact DID matching and avoids the ambiguity of a broad catch-all account.

SIP endpoint defaults must be internally consistent before they reach account persistence. TLS uses port `5061` when no provider-specific port is supplied; UDP/TCP use `5060`. The runtime also normalizes the short-lived earlier combination of TLS with `5060` to `5061`, so affected existing accounts recover on the next reconciliation without being recreated. Connection verification and generated baresip accounts must use the same effective endpoint—verification must never succeed against a fallback port while leaving a different saved/runtime port active. Provider presets may override the transport only when that provider documents a different endpoint default (for example, Plivo SIP endpoints use UDP `5060`). TURN configuration must emit the server and its username/password together, and inbound E.164 aliases remain transport-neutral as described above.

The dial path resolves the SIP server from Online Accounts' credential authority first and uses account metadata only as a non-secret fallback. This is required for user-first migrated accounts whose secret record still contains the connection endpoint while their normalized metadata may not yet contain a duplicate `config.server`. A bare telephone number must therefore always become `sip:<number>@<account-server>` before the configured transport is appended; sending `sip:<number>;transport=...` is invalid and fails locally before a provider receives the INVITE.

Provider-permitted human calling is now proven in both directions. Outbound calls have established with real PSTN media, and Hold, Resume, Hangup, immediate event-driven terminal cleanup, and durable history were exercised. Inbound DID routing, Answer, Decline, ringtone termination, and Dialer-independent system call state have also been exercised. Completion still requires live daemon/connectivity recovery, a real second account with concurrent/waiting calls, and the full provider-backed headless agent-media acceptance sequence described above.

## Event-driven call-surface contract (2026-08-28)

The visible application is named **Dialer**. Its stable internal identifier remains `org.appmage.Phone`, and its internal `/phone` component route is retained, so existing pins, `tel:`/`sip:` handlers, notification records, and launch contracts continue to work.

`VoipService` is the only call-state authority. Every call-related UI consumes the sequenced, complete `voip-state-changed` snapshot or obtains the same snapshot once through `VoipRpc.getUiState` after initial connection/reconnection. Mutation hints are not independent state. Dialer, the system call surface, and the panel indicator discard stale sequences and never own a parallel call map.

The system call surface is present independently of the Dialer process. It renders incoming, dialing, ringing, established, held, transferring, and ending calls; provides Answer, Decline, Mute, Hold/Resume, DTMF, audio routing, hangup, and expansion into Dialer; and exposes every concurrent leg with one explicit `foregroundCallId`. Call-waiting transitions use server-side atomic operations: Hold & Answer, End & Answer, and Swap. If the second operation fails, the service attempts to restore the original foreground call. Conference and attended transfer remain hidden unless the native engine advertises call-ID-safe support.

The call surface is a persistent child of `system_overlay`, not a transient menu and not a modal `dialog_overlay`. Transient overlay transitions must never hide it. The native shell accepts a set of disjoint `inputRegions` and unions them into one Wayland region, allowing the call card and avatar to remain independently interactive without the bounding box between them swallowing application input. Incoming Answer/Decline therefore remains visible and clickable while Calendar, Quick Settings, Notification Center, or another application is used.

An unanswered inbound leg is stored with disposition `missed`. Its live incoming notification is removed, and a durable missed-call notification provides Call back and Open Dialer behavior. A user-declined call is `rejected`, not `missed`.

Incoming notification records are fallback/history projections of call state; the dedicated call surface owns live interaction. Terminal call events emit `notification-dismissed`, and Notification Center consumes that event so stale Answer/Decline cards cannot survive a disconnected call. Persistent missed-call records remain explicitly dismissible, while their desktop toast auto-closes. All reusable avatar/agent TTS output is keyed by provider, model, voice, and text in the persistent on-disk `TtsDiskCache`; the SIP ringtone is local Baresip alert audio and makes no TTS provider request.

Settings contains a dedicated **Phone** panel. Online Accounts remains the credential and connection authority; Phone settings edit account-scoped caller identity, call waiting, ring timeout, voicemail enablement, mailbox target, and unanswered-call policy. Provider voicemail remains external: AppMageOS consumes MWI and dials/configures the provider mailbox, but does not create a second local voicemail server.

# 140. Agent Call Intent, Two-Way Account Gating, and Call-Outcome Reporting (2026-08-29)

Two independent, explicit, off-by-default per-SIP-account controls appear in the **Phone** panel and agent surface: the existing Online Accounts `agentAccess.enabled` plus `agentAccess.services` contract authorizes outbound agent use of the VoIP service, while account `agentIncomingPolicy` chooses whether inbound calls ring the human, offer a manual agent action, fall back to the agent, or go directly to the agent. Authorization must be read from the live account record (`VoipService._enabledAccounts()`/`listAgentEligibleAccounts()`), never recreated as a parallel `config.agentAccess` flag and never inferred from `listAccounts()` registration status.

Every agent-placed or agent-answered call carries an explicit, enforced **call intent** -- the specific goal of that call, either passed by whichever thread invoked the `phone_call` tool's `dial` action, or (for an inbound call, where no caller ever declares one) the answering account's `agentIncomingInstructions` free-text field, defaulting to a generic "find out why they're calling and take a message" instruction if that field is empty. The intent is threaded through `VoipService.dial()`/the `CALL_INCOMING` handler → the call record (`call.intent`) → `AgentVoiceSession`'s `systemContext.callIntent` → `CustomRealtimeVoiceEngine.callIntent` → a dedicated, repeated-every-turn "YOUR OBJECTIVE FOR THIS PHONE CALL" system-prompt section (`AIAgentService.converse`'s `options.callIntent`), not a one-time system message the model can drift away from. An outbound call additionally seeds its own opening turn (`CustomRealtimeVoiceEngine.beginOutboundCall`, called from `AgentVoiceSession.open()` once RTP media is confirmed flowing) since the engine otherwise only ever reacts to the other party's speech -- nobody else is going to speak first on a call the agent itself placed.

Each call runs in its own isolated thread (`voip-<callId>`), excluded from the Assistant app's thread list the same way `avatar-live` is (`AIAgentService.listThreads()`) -- neither is a user-visible conversation. The `phone_call` tool records which thread placed an outbound call (`initiatorThreadId`, stored on the call record) and accumulates the call's own transcript onto it (`AgentVoiceSession._wireEngine`'s `transcript` listener, final entries only). When the call ends (`AgentVoiceSession.close()`), its outcome -- state, duration, full transcript -- is delivered back into the *initiator* thread's own persisted history (`AIAgentService.deliverCallSummary`), using the exact same persist/bump-unread/broadcast/notify pattern `SkillJobRunner`'s background-task completion already uses (`AIAgentService._wireSkillEventNotifications`). This OS has no persistent per-thread agent instance to push a live update into mid-call the way AppBuilder framework's `AIAgent.js` does for its own `agent_phone_event`/`forkedAgentCallSummary` system events -- every conversation turn here is a stateless `AIAgentService.converse()` call, nothing stays resident between turns beyond the small per-thread `scope` cache in `AgentToolLoop`. So "the initiator finds out what happened" is necessarily after-the-fact (a real message landing in its own thread, not a live interrupt), and "the initiator can check on it while the call is still going" is a pull (`phone_call(action:"status", callId)`, which now returns the accumulating transcript too), not a push. In practice this is rarely a real limitation -- the initiator almost always wants the outcome once the call is done, not to babysit it turn-by-turn.

Wake-up triggers (`manage_triggers` tool, `AgentTriggerStore.js`/`AgentTriggerRunner.js`, not VoIP-specific but introduced alongside this work and consumed by it) let a thread register `schedule`/`file`/`process`/`event` watchers that resume it later, unattended, via the same stateless `converse()` + notify pattern -- e.g. a trigger on the `voip-call-ended` event, filtered by `callId`, is an alternative to relying solely on `deliverCallSummary` for a specific call the initiator especially cares about.

# 141. Contact Identity, Account Policy, and Performance Contract (2026-09-01)

Caller identity is resolved through the existing unified Contacts service. Carrier and SIP forms are parsed into one phone identity with `libphonenumber-js`: `tel:` and `sip:` wrappers, URI parameters, Unicode digits, an international `00` prefix, national trunk prefixes, and E.164 forms all converge when the configured locale supplies a valid default region. Matching uses exact canonical keys only. Short suffix matching is forbidden because it can select the wrong contact; ambiguous exact matches deliberately return no contact. The canonical call snapshot carries `contactId`, `displayName`, `avatarUrl`, `normalizedPeer`, and match confidence, so incoming, outgoing, history, the system surface, and Dialer consume one resolved identity rather than each performing lookup. This follows Android's use of `PhoneLookup`/normalized-number lookup and the libphonenumber model rather than presentation-string equality. ([Android PhoneLookup][8]) ([Android PhoneNumberUtils][9]) ([libphonenumber][10])

Online Accounts remains desired-state and credential authority. Phone Settings joins those descriptors to `VoipService.listAccounts()` by account UUID and renders the observed AOR, registration state, reason, and default-line selection; it does not display the generic account connectivity probe as SIP registration health. “Test connection” for SIP invokes `VoipRpc.testAccount`, which verifies both endpoint reachability and actual registration. Dialer uses `AccountRpc.getDefaults()` and persists line selection with `AccountRpc.setDefault()`.

Incoming agent ownership is a per-line policy with four values: `human`, `manual-agent`, `agent-if-unanswered`, and `agent-auto`. The legacy `agentReceiveCalls` boolean is read and written only as a compatibility mirror for `agent-auto`. Manual mode adds an authorized “Let agent answer” action; delayed mode uses the configured bounded ring timeout; automatic mode never starts human ringing. An agent-owned call remains the same canonical call and native media leg. Dialer and the system surface expose **Take over**, which detaches the single `AgentVoiceSession` and restores human media; they never create a parallel call or second RTP stream. If call waiting is disabled for the receiving line, a second inbound leg is rejected as busy.

Ringtone choice is per SIP account. The service generates each selected finite WAV once during event-driven account reconciliation in the private runtime directory and selects it by the incoming call's `accountId`. There is no TTS call and no browser audio playback.

The VoIP coordinator has no periodic reconciliation or registration polling loop. Account and network changes arrive through existing OS events; baresip registration/call/MWI changes arrive through D-Bus signals; client state arrives through sequenced socket snapshots. Runtime config and ringtone files use promise-based filesystem APIs. Call-history SQLite runs on the shared `AsyncSqliteDatabase` worker, so database preparation, writes, reads, and cleanup do not block the user-session server event loop. UI duration text uses a single bounded one-second timer only while a connected call is visible and stops immediately when the call or surface ends; it is not an OS-state poll.

The current OS network namespace is IPv4-first, so generated Baresip configuration sets `net_af ipv4` and `dns_getaddrinfo yes`. A stored STUN or TURN endpoint is a candidate, not an instruction: `natTraversal: auto` retains ordinary symmetric RTP and avoids discovery overhead; the `stun` or `turn` module activates only when the account explicitly selects it. This matters on Baresip 4.6, whose STUN DNS-discovery path can return local error 97 even when the system resolver has a valid IPv4 result. Baresip documents the address-family, resolver, and media-NAT settings. ([Baresip configuration][3])

# 142. Verified Implementation State (2026-09-01)

The implementation is installed in the development VM and the live Telnyx account is healthy (`REGISTERED`, SIP `200 OK`, control D-Bus connected). A new outbound call to the configured Indian test number established for 23 seconds with one canonical UUID/native call-ID mapping; Hold and Resume succeeded, Hangup stopped the native call, and the worker-backed history database retained the result. Because Baresip accepted targeted Hangup/Decline commands but did not reliably emit a prompt `CALL_CLOSED`, accepted local commands now complete canonical UI state immediately. Remote `CALL_CLOSED` events bypass Contacts resolution and likewise complete immediately. Earlier live inbound calls reached the assigned DID after exact transport-neutral `+E.164` and digits-only aliases replaced the failing TLS-constrained alias; Answer and Decline were exercised and rejected calls are distinct from missed calls.

The account projection shown by Phone Settings now joins Online Accounts desired state with observed VoIP state. It reports the effective registrar, port, transport, authentication username, caller ID, ringtone, waiting, timeout, voicemail, and agent policy without returning passwords. Editable non-secret caller identity in `account.config` takes precedence over migrated credential-side values, while server/auth secrets remain owned by Online Accounts/Keyring. Agent authorization reuses `account.agentAccess.enabled/services`; there is no parallel VoIP authorization flag.

The subsystem is event-driven at idle: account and connectivity events trigger reconciliation, Baresip D-Bus signals drive registration/call/MWI changes, sequenced socket snapshots drive clients, runtime filesystem operations are asynchronous, and call-history SQLite executes on the existing worker-thread database contract. There is no periodic VoIP reconciliation loop. The only recurring presentation timer is a one-second elapsed-time update while an established call is visible, and it is destroyed with the call surface.

This specification is not yet declaring the entire objective validated. The remaining live qualification matrix is: network loss/recovery and daemon crash recovery; a real second SIP account plus simultaneous call waiting/swap; and an agent-owned provider call proving PCM ingress/egress, STT, LLM, TTS, DTMF, interruption/barge-in, and Take over without a physical audio device. Unit/integration tests prove those contracts and single-session ownership, but they do not substitute for that live media evidence.

[1]: https://github.com/baresip/baresip/discussions/3536 "Baresip ctrl_dbus service guidance"
[2]: https://github.com/baresip/baresip/blob/main/include/baresip.h "Baresip public API"
[3]: https://github.com/baresip/baresip/wiki/Configuration "Baresip configuration"
[4]: https://github.com/baresip/baresip/wiki/Commands-registry "Baresip command registry"
[5]: https://github.com/baresip/baresip/blob/main/docs/examples/accounts "Baresip account examples"
[6]: https://github.com/baresip/baresip "Baresip source repository"
[7]: https://github.com/baresip/baresip/blob/main/modules/sndfile/sndfile.c "Baresip sndfile module"
[8]: https://developer.android.com/reference/android/provider/ContactsContract.PhoneLookup "Android ContactsContract.PhoneLookup"
[9]: https://developer.android.com/reference/android/telephony/PhoneNumberUtils "Android PhoneNumberUtils"
[10]: https://github.com/google/libphonenumber "Google libphonenumber"
