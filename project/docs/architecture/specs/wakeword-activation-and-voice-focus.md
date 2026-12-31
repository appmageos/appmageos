---
title: AppMageOS Wake-Word Activation and Voice Focus Architecture
description: Canonical architecture for OS-level wake-word listening, AudioFocus coordination, VAD-gated streaming Sherpa ONNX inference, and Assistant/Avatar activation.
guide: architecture
version: 0.2.0
last_updated: 2026-12-28
maturity: preview
---

# AppMageOS Wake-Word Activation and Voice Focus

**Status:** Implementation Specification
**Version:** 0.1
**Scope:** Assistant, Avatar, panel applet, voice/audio ownership, wake-word runtime
**Default:** Wake-word activation enabled, with the Assistant route enabled

## 1. Objective

AppMageOS shall provide low-overhead, entirely local wake-word activation for the Assistant and Avatar.

Wake-word activation must:

* consume effectively negligible CPU while the environment is silent;
* never create duplicate Assistant/Avatar voice sessions;
* never repeatedly launch or focus an application because the wake phrase was detected multiple times;
* pause wake inference during calls and active voice interactions without pretending that the physical microphone is exclusively owned;
* automatically resume afterward when appropriate;
* remain disabled while the desktop is locked or suspended;
* never interfere with SIP calls;
* never allow a wake-word race to terminate or replace an existing voice session;
* use the existing Assistant and Avatar voice implementation rather than creating another STT/TTS path;
* process wake-word audio locally and never send the continuously monitored audio to an AI/cloud service.

Wake-word listening is a low-priority background audio consumer.

It must always yield to an explicit communication or voice activity.

---

# 2. Existing Architecture Being Extended

Current AppMageOS architecture relevant to this implementation:

```text
Standalone native user service
        │
        └── appmage-wakeword-server / WakeWordManager
                    │
                    └── local microphone + VAD + streaming keyword decoder

system-ui-server / Bun
        │
        ├── DesktopAppRegistryService
        ├── RealtimeVoiceService
        ├── PipeWireVoiceSession
        ├── VoipService / baresip
        └── NEW AudioFocusService
```

Assistant and Avatar currently route voice through `RealtimeVoiceService`, whose `PipeWireVoiceSession` uses 16-kHz, 16-bit mono audio. The existing service already permits only one local realtime voice session, but currently achieves this by stopping the existing session before starting another.

That replacement behavior must NOT be used as collision handling for wake-word requests.

---

# 3. Core Architectural Decision

Introduce two components with different responsibilities.

## 3.1 Native `WakeWordManager`

Location:

```text
Standalone Rust user service (`appmage-wakeword-server`)
```

The detector deliberately runs outside the desktop shell process. It is a
per-session, unprivileged systemd user service connected to the session server
over a mode `0600` Unix socket in `$XDG_RUNTIME_DIR`. Keeping neural inference
out of the shell isolates detector failure and CPU scheduling from compositor
and WebKit responsiveness.

Responsibilities:

* lightweight PipeWire microphone capture;
* PCM rolling buffer;
* WebRTC VAD;
* streaming Sherpa ONNX Zipformer keyword spotting;
* detector state machine;
* local debounce;
* detection IDs;
* responding to suspend/resume requests;
* pausing capture before voice activation as a power and anti-retrigger policy;
* reporting detector health/status.

It must run outside the GTK/GLib UI thread.

WebKit JavaScript must never receive the continuous raw microphone stream.

Bun must never perform the continuous wake-word inference loop.

The root Python D-Bus service must not participate in wake-word audio processing.

## 3.2 `AudioFocusService`

Location:

```text
system-ui-server / Bun user service
```

This is a lightweight state/policy coordinator, NOT an audio processor.

It is the canonical authority for mutually incompatible AppMageOS voice
activities. It is not the authority for physical microphone use: PipeWire is
multi-client and may fan the same source out to several capture streams.

Initial participants:

```text
WAKE_WORD
ASSISTANT_VOICE
AVATAR_VOICE
PHONE_HUMAN
PHONE_AGENT
```

It should be designed so future participants can include:

```text
VOICE_RECORDING
SCREEN_RECORDING_WITH_MIC
VIDEO_CALL
OTHER_COMMUNICATION
```

No PCM passes through `AudioFocusService`.

It coordinates application policy only. A separate PipeWire capture observer
is the authority for the privacy indicator.

---

# 4. Fundamental UX Rule

The persisted setting and runtime state are separate.

Example:

```text
Wake word setting: ON
Runtime: PAUSED — phone call active
```

NOT:

```text
Wake word setting: OFF
```

A temporary interruption must never rewrite the user's configuration.

Therefore:

```text
configuredEnabled = user's intent
runtimeState       = what detector is currently doing
```

If the user explicitly switches Wake Word OFF while it is temporarily paused, it stays OFF after the interrupting activity ends.

If the user switches Wake Word ON during an active call, the configuration becomes enabled immediately but runtime displays:

```text
Wake word
On · Paused during call
```

When the call ends, listening starts automatically.

---

# 5. Runtime State Machine

`WakeWordManager` shall have explicit lifecycle state.

```text
DISABLED
    │
    │ user enables
    ▼
STARTING
    │
    ▼
LISTENING
    │
    ├── focus unavailable ───────► SUSPENDED
    │                                │
    │                                │ focus available
    │                                ▼
    │                             COOLDOWN
    │                                │
    │                                ▼
    │◄────────────────────────── LISTENING
    │
    └── wake detected
             │
             ▼
        ACTIVATING
             │
             ├── activation succeeds
             │         │
             │         ▼
             │     SUSPENDED
             │     reason=voice-session
             │
             └── activation rejected/fails
                       │
                       ▼
                    COOLDOWN
                       │
                       ▼
                   LISTENING
```

Fatal detector initialization problems may enter:

```text
ERROR
```

Examples:

* model corrupt;
* PipeWire permanently unavailable;
* detector worker cannot initialize.

Recoverable environmental conditions should use `SUSPENDED`, not `ERROR`.

Examples:

* microphone temporarily unavailable;
* microphone muted;
* call active;
* another capture user active;
* screen locked.

---

# 6. Audio Focus Policy

Wake word has the lowest communication priority.

Initial priority ordering:

```text
SYSTEM LOCK / SUSPEND / LOGOUT
          ↓ highest authority

PHONE_HUMAN / PHONE_AGENT
          ↓

ASSISTANT_VOICE / AVATAR_VOICE
          ↓

FOREIGN MICROPHONE/CAPTURE SESSION
          ↓

WAKE_WORD
          ↓ lowest
```

Ordinary audio playback does NOT take wake-word focus.

Examples that must NOT automatically disable wake detection:

* music playing;
* YouTube/video playback;
* notification sounds;
* normal application audio;
* game audio.

Otherwise the user could not wake the Assistant while consuming media.

---

# 7. Phone Call Behaviour

## Incoming call: ringing only

Wake-word listening remains active.

A ringing phone has not yet taken communication microphone ownership.

## Incoming call accepted by user

Before call media becomes active:

```text
VoipService
   → acquire PHONE_HUMAN focus
   → wake listener receives SUSPEND
   → WakeWordManager stops inference
   → WakeWordManager pauses inference and closes its capture stream
   → phone media proceeds
```

## Incoming call auto-answered by agent

Same sequence, using:

```text
PHONE_AGENT
```

Wake-word listening must be suspended before agent call media starts.

## Outgoing call

Acquire phone focus when connection/media setup begins, preferably before microphone media is opened.

## Connected call on hold

Wake-word remains suspended.

Holding a call does not end the telephony communication context.

## Call ends

```text
VoipService releases PHONE_* focus
        ↓
short post-call cooldown
        ↓
WakeWordManager resets buffers/model state
        ↓
reopen microphone
        ↓
LISTENING
```

Recommended initial resume cooldown:

```text
500–1000 ms
```

Use approximately 750 ms initially and keep it internal/configurable.

The wake detector must NEVER process buffered call audio after the call ends.

Its PCM ring buffer must be cleared before resume.

---

# 8. Assistant / Avatar Voice Behaviour

Assistant and Avatar voice sessions are mutually exclusive.

Wake-word inference is paused during either voice session. This is not a
hardware limitation: PipeWire can serve both streams concurrently. Pausing is
deliberate because it saves inference work and prevents Assistant or Avatar
speech from retriggering the detector.

Sequence after a valid wake word:

```text
LISTENING
   ↓
wake detected
   ↓
ACTIVATING
   ↓
stop detector inference
   ↓
close/release wake microphone stream
   ↓
request ASSISTANT_VOICE or AVATAR_VOICE focus
   ↓
activate target
   ↓
existing RealtimeVoiceService starts
   ↓
SUSPENDED(reason=voice-session)
```

Wake listening does NOT continue while the Assistant/Avatar voice session is active.

This prevents:

* hearing the Assistant's own TTS;
* retriggering itself;
* repeated application launches;
* multiple STT streams.

When voice mode terminates:

```text
release voice focus
   ↓
cooldown
   ↓
reset detector
   ↓
resume wake listener
```

---

# 9. Repeated Wake Words / Idempotency

This is mandatory at multiple layers.

Example input:

```text
Hey AppMage
Hey AppMage
Hey AppMage
```

must produce exactly:

```text
1 application activation
1 voice-session start
0 duplicate windows
0 voice-session restarts
```

Only:

```text
LISTENING
```

may accept a detector result.

The instant the first accepted detection occurs:

```text
LISTENING → ACTIVATING
```

All subsequent detections are discarded.

Every accepted detection receives an immutable:

```text
activationId
```

for example a UUID/ULID.

That identifier follows the request through:

```text
WakeWordManager
→ activation coordinator
→ app activation
→ Assistant/Avatar
→ voice-session startup
```

Each layer must treat the same `activationId` idempotently.

Detector debounce alone is NOT considered sufficient protection.

---

# 10. Harden `RealtimeVoiceService`

Current behaviour that blindly stops the active voice session before starting another must be changed.

New semantic model:

```text
startVoiceSession({
    owner,
    activationId,
    ...
})
```

Behaviour:

### Same activation already STARTING

Return existing state.

Do nothing.

### Same activation already ACTIVE

Return existing session.

Do nothing.

### Same owner already ACTIVE

If request is semantically equivalent:

```text
no-op
```

Do not restart STT/PipeWire/TTS.

### Different owner already ACTIVE

Return:

```text
AUDIO_FOCUS_BUSY
```

Do NOT terminate the existing owner.

### Higher-priority explicit preemption

Only activities whose policy explicitly permits preemption may replace another owner.

The primary initial example is:

```text
accepted phone call
```

Phone acquisition can gracefully terminate Assistant/Avatar voice first.

A random wake event can NEVER preempt an existing communication activity.

---

# 11. App Activation Contract

`DesktopAppRegistryService` already provides singleton Assistant application activation.

Wake-word support must extend that existing activation route rather than invent a second application launcher.

Introduce a launch/activation intent concept equivalent to:

```js
{
  id: "org.appmage.Agent",
  intent: {
    type: "voice",
    source: "wake-word",
    activationId: "..."
  }
}
```

Exact naming can follow existing RPC conventions.

It must work for BOTH:

### Assistant not running

```text
create singleton Assistant window
→ initialize
→ consume voice activation intent
→ start voice mode exactly once
```

### Assistant already open in text mode

```text
reuse existing singleton
→ focus/present existing window
→ deliver voice activation intent
→ enter voice mode
```

### Assistant already in voice mode

```text
no-op
```

It must NOT:

* create another window;
* restart voice mode;
* terminate/recreate the realtime session merely because the window was activated again.

Current singleton window behaviour must remain intact.

---

# 12. Avatar Activation Contract

Avatar activation follows the same activation ID and voice-focus rules.

The wake detector must not simulate:

```text
mouse click
double click
DOM event pretending to be UI input
```

Introduce/reuse a programmatic Avatar voice activation contract.

Conceptually:

```text
activateAvatarVoice({
    source: "wake-word",
    activationId
})
```

If Avatar voice is:

```text
IDLE      → begin voice
STARTING  → no-op
ACTIVE    → no-op
STOPPING  → reject/busy until fully stopped
```

If Avatar itself is disabled:

```text
do not make the Avatar unexpectedly appear
```

The configured Avatar wake route becomes runtime-unavailable until Avatar is enabled again.

Its configuration may remain preserved.

---

# 13. Multiple Wake Targets

The architecture shall support more than one wake-word model/route.

Conceptually:

```text
WakeRoute {
    enabled
    target
    modelId
    phrase
}
```

Targets initially:

```text
assistant
avatar
```

The stable trigger IDs and default configurable phrases are:

```text
hey_appmage   ("Hey AppMage")   -> assistant
hey_assistant ("Hey Assistant") -> assistant
hey_avatar    ("Hey Spark")     -> avatar
```

Avatar activation is intentionally generic. `hey_avatar` resolves to the
currently selected enabled avatar at activation time. An avatar's mutable
display name, theme, or model identity must never become a trigger ID. The
phrase mapped to `hey_avatar` may be changed independently without retraining
or duplicating a wake model.

"Hey Spark" is only the default *phrase* of `hey_avatar`; there is no
`hey_spark` trigger ID. A stored `hey_avatar` phrase equal to the old default
"Hey Avatar" is read as "Hey Spark"; any other phrase the user typed is kept.

**Per-phrase switches and the active grammar.** `wakeWord.phraseEnabled`
holds one boolean per trigger ID (default true). `activeWakePhrases()` in
`WakeActivationService.js` sends the daemon only the phrases that are switched on
*and* whose target route is enabled (the avatar route defaults to off, so "Hey
Spark" is not listened for until the user enables it). With no active phrase the
daemon is told `enabled: false`.

The configured phrases are the **whole** decoder grammar: `spotter_config()` passes
them as sherpa-onnx `keywords_buf` and the daemon uses the plain `create_stream()`.
Before this change it called `create_stream_with_keywords()`, which sherpa-onnx
*appends* to the keywords loaded from `keywords.txt` (verified in upstream
`keyword-spotter-transducer-impl.h`), so all ten bundled entries (including the
bare words "assistant" and "avatar") were always live, whatever Settings said.
`keywords.txt` remains in the model directory only as reference tokenization.

A CamelCase word is also listened for split into its parts (`phrase_variants()`:
"Hey AppMage" adds "HEY APP MAGE" under the same trigger ID), because people say a
brand name as its parts.

**Measured reliability (2026-12-03, test laptop).** `just wake-eval` /
`scripts/wake-eval-samples.py --engine os-tts` renders each phrase with 12 neural
voices (Deepgram Aura: US/UK/IE, female and male) at two tempos, plus 18 confusable
negatives ("hey spike", "hey sparrow", "I need some assistance", ...); 576 clips,
48 positives per phrase. `appmage-wakeword-server --eval` scores them through the
real VAD + spotter pipeline, or the spotter alone with `"raw": true`.

| config (threshold / keywords score) | Hey AppMage | Hey Assistant | Hey Spark | false accepts (432 negatives) |
| --- | --- | --- | --- | --- |
| pipeline 0.30 / 2.8 (default) | 0% | 38% | 31% | 1.9% |
| pipeline 0.12 / 2.8 | 0% | 40% | 48% | 4.2% |
| spotter only 0.30 / 2.8 | 0% | 50% | 50% | 1.4% |
| spotter only 0.20 / 2.8 | 2% | 62% | 79% | 3.0% |

Findings: "Hey Spark" is as reliable as "Hey Assistant" (better at lower
thresholds). "Hey AppMage" is essentially never detected with either spelling:
the bundled GigaSpeech KWS model does not know "Mage" as spoken, so it needs a
model with that word (custom keyword training) before it can meet the bar. The VAD
gate costs 10-30 points of recall against the spotter alone and is the next thing to
tune. Synthetic voices stand in for human recordings; espeak-ng voices score ~0% for
every phrase and are only a smoke test.

Future targets must not require redesign of `WakeWordManager`.

Phrase changes are validated as 2–6 English words, tokenized with the shipped
SentencePiece vocabulary, and used to create the streaming decoder grammar at
runtime. Two enabled routes must NOT use an identical phrase when they resolve
to different targets.

Settings validation must reject this.

If two distinct keywords fire in the same decoding interval, only one activation can win because `LISTENING → ACTIVATING` is atomic.

Use the first valid decoder result if simultaneous keyword output must be resolved.

---

# 14. Persisted Configuration

Use the existing per-user AI settings authority.

Conceptual schema:

```json
{
  "wakeWord": {
    "enabled": true,
    "keywordPhrases": {
      "hey_appmage": "Hey AppMage",
      "call_nova": "Hey Nova"
    },
    "keywordRoutes": {
      "hey_appmage": "assistant",
      "call_nova": "avatar"
    },
    "routes": {
      "assistant": {
        "enabled": true,
        "modelId": "..."
      },
      "avatar": {
        "enabled": false,
        "modelId": "..."
      }
    }
  }
}
```

Exact schema should follow the existing `ai.json` / settings conventions.

`enabled` is the master user preference.

Route settings describe where recognised wake phrases go.

The master wake-word preference and Assistant route default to ON. The Avatar
route defaults to OFF. A persisted user opt-out must reach the native service
before it opens a microphone stream after login.

`WakeWordRpc.updateConfig` replaces `keywordPhrases` and `keywordRoutes` as a
single runtime grammar. JavaScript may therefore add, rename, or remove up to
eight validated phrases without rebuilding the native service. Trigger IDs are
stable routing keys; avatar display names may generate or update an avatar
phrase while still routing through the generic `avatar` activation contract.

The same RPC permits bounded runtime tuning of confidence threshold, cooldown,
VAD mode, speech/hangover frames, RMS gate, input gain, capture source, debug
logging, and the activation chime. The Rust socket boundary repeats the safety
clamps. The compatible acoustic model and arbitrary filesystem model paths stay
locked so untrusted settings cannot load an incompatible model.

Do not expose raw ML thresholds as a normal user setting initially.

Threshold/model tuning belongs in bundled model metadata.

If sensitivity control is needed later, expose human concepts such as:

```text
Low
Normal
High
```

rather than numeric classifier values.

---

# 15. Assistant Panel Applet

Add a quick control to the existing Agent/Assistant overlay:

```text
Wake word                     [ ON/OFF ]
```

This is the fast master control.

It manipulates the SAME persisted wake-word state used by Settings.

No duplicate panel-only state is allowed.

Display concise runtime information beneath or beside it when relevant:

```text
Wake word
Listening
```

or:

```text
Wake word
Paused · Call active
```

or:

```text
Wake word
Paused · Microphone in use
```

or:

```text
Wake word
Microphone unavailable
```

or simply:

```text
Wake word
Off
```

Do not turn the toggle visually OFF for temporary suspension.

The panel must distinguish:

```text
configured OFF
```

from:

```text
configured ON, temporarily unavailable
```

The existing panel already uses `OSConfigurationRpc` for Avatar state, which makes the same persisted-settings + change-notification pattern appropriate here.

---

# 16. Settings UX

## Agent / Assistant Settings

Add:

```text
VOICE ACTIVATION

Activate Assistant via wake word       [toggle]

Wake phrase
<configured bundled phrase/model>

Runs locally on this device.
Your microphone audio is not sent to an AI service
until voice mode starts.
```

Default:

```text
ON
```

## Avatar Settings

Add:

```text
VOICE ACTIVATION

Activate Avatar via wake word          [toggle]

Wake phrase
<configured bundled phrase/model>
```

Default:

```text
OFF
```

If Avatar is disabled, show the route as unavailable rather than silently activating the Avatar.

Example:

```text
Activate Avatar via wake word
Unavailable while Avatar is disabled
```

The route's previous configuration may remain stored.

## Master state

The Assistant panel's quick Wake Word toggle controls the subsystem master state.

Settings route configuration remains preserved when the master is temporarily switched off.

---

# 17. Shared Microphone and Foreign Capture

The microphone is a PipeWire source, not a lock owned by one application.
PipeWire/WirePlumber may connect that source to several active capture streams
at once. Therefore browser calls, third-party conferencing, recording, Avatar,
Assistant and wake detection must not fail merely because another client has
the microphone open.

AppMageOS-owned communication activities use `AudioFocusService` to pause wake
inference intentionally. Foreign capture is observed for privacy reporting,
but does not automatically suspend wake detection. Otherwise any recording
application could silently disable wake activation and applications that keep
an idle capture node open would make the feature unreliable.

Future policy may optionally pause wake inference for a confirmed active
foreign communication stream, but it must be based on running PipeWire node
state and media-role metadata, be visible to the user, and never be presented
as a device-ownership requirement.

Concurrent capture must work for:

* browser video calls;
* third-party conferencing applications;
* voice recording;
* camera applications recording microphone audio.

Normal playback does not cause suspension.

---

# 18. Lock Screen

Wake-word listening is disabled at runtime whenever the user session is locked.

V1 has no:

```text
Allow wake word on lock screen
```

option.

On lock:

```text
stop inference
close microphone
clear ring buffer
SUSPENDED(reason=locked)
```

On unlock:

```text
verify configuredEnabled
verify no higher-priority focus owner
cooldown/reset
reopen microphone
LISTENING
```

No pre-lock audio may survive into the unlocked detector.

### The Assistant doesn't listen while the screen is locked

- **One source.** `DesktopWindowService.onSessionLock` tells the lock (true, false, null while it can't be read) to
  `AudioFocusService`, which holds its `locked` inhibitor until it hears a clear false. When nothing can tell, that is
  an error in the log and the Assistant's voice stays off.
- **Wake word, twice.** `WakeActivationService` gives the wake-word server a `locked` inhibitor of its own: it closes
  the microphone and drops its models. A wake event that arrives anyway is refused (`SESSION_LOCKED`) before any
  chime, sentence or window. The wake-word server also listens only while the session server that configured it is
  connected.
- **A conversation at the computer.** `RealtimeVoiceService.start` refuses with `SESSION_LOCKED` while the screen is
  locked or its state can't be read, whoever asks (wake word, key, launcher, avatar, RPC, `os-cfg`); so does a page's
  own voice transport. Locking ends a running one: recording stops at once, nothing more goes to the speech service,
  the pill goes. After unlocking one quiet notification says why.
- **Work goes on.** What the Assistant was already asked is finished silently and saved in the conversation. A question
  it asks waits until the screen is unlocked. A dictation in its window stops too; what was said before the lock is
  written down after unlocking.
- **Calls with people** are not affected.
- **From a paired phone** (AppMage Link) a conversation goes on: it uses the phone's own microphone and loudspeaker.
  What makes it one is the device channel it runs on (`RemoteVoice`), never a field of a request. It says nothing aloud
  and shows nothing at the computer, and ends with its connection.
- **Automatic lock.** Each finished sentence of the person in an open conversation at the computer counts as activity
  (`appmage/wake-screens`). The wake word's listening doesn't, so the screen goes off and locks as usual once nobody
  speaks.
- **Another account.** Each account's session has its own lock and its own wake-word server. Switch user ends the
  session at the computer, and with it its session server and its listening.

---

# 19. Suspend / Resume

Before system suspend:

```text
stop microphone capture
stop inference
clear ring buffer
```

The detector must not hold shutdown/suspend unnecessarily.

After resume:

```text
wait for PipeWire/session readiness
re-read relevant runtime conditions
reopen default microphone
reset classifier state
cooldown
LISTENING
```

only if the persisted feature is still enabled.

Hot-plugged/default-device changes must not require logging out or toggling Wake Word off/on.

---

# 20. Microphone Muted / Missing

Do not rewrite configuration.

Examples:

```text
Wake Word: ON
Runtime: Paused · Microphone muted
```

and:

```text
Wake Word: ON
Runtime: Waiting for microphone
```

When a usable device appears or mute clears, resume automatically.

Repeated device-open failures should enter a visible degraded/error state without affecting the rest of the desktop shell.

Failure of `appmage-wakeword-server` must NEVER take down or restart the desktop
shell or session server.

---

# 21. Wake Detection Pipeline

When runtime state is `LISTENING`:

```text
PipeWire microphone
     ↓
16 kHz mono PCM
     ↓
333 ms pre-roll ring
     ↓
WebRTC VAD
     ↓ only when likely speech exists
incremental Sherpa ONNX keyword decoding
     ↓
keyword beam threshold/debounce
     ↓
wake activation
```

The ring buffer prevents the VAD gate from chopping the beginning of the wake phrase.

When no speech is detected:

```text
Sherpa inference must not run continuously.
```

This is the primary idle-power optimization.

---

# 22. Wake → Voice Handoff

V1 should use a clear two-stage interaction:

```text
User: "Hey AppMage"
        ↓
wake detected
        ↓
wake microphone released
        ↓
Assistant/Avatar voice session starts
        ↓
voice session reports READY/LISTENING
        ↓
short audible/visual ready indication
        ↓
user speaks command
```

Do not assume that speech immediately following the wake phrase can already be carried into the existing realtime STT session.

For example:

```text
"Hey AppMage, tell me the weather"
```

may lose the post-wake words during microphone ownership transfer in V1.

Therefore an earcon/visual acknowledgement should indicate when normal command capture is ready.

Future optimization may support PCM handoff/pre-roll into `RealtimeVoiceService`, but that is explicitly outside the first implementation unless it proves straightforward.

---

# 23. Race: Call Begins While Wake Is Activating

This must be deterministic.

Example:

```text
T0 Wake word detected
T1 ACTIVATING starts
T2 incoming call accepted
```

Phone focus wins.

Sequence:

```text
PHONE_HUMAN acquire requested
→ invalidate pending wake activation
→ cancel Assistant/Avatar activation if voice has not started
→ release wake audio
→ phone becomes owner
```

If Assistant voice already started but the call is then explicitly answered:

```text
phone preempts Assistant voice gracefully
```

WakeWordManager remains suspended until the phone session ends.

The pending wake phrase must NOT suddenly activate after the call ends.

Use generation/activation IDs so stale asynchronous callbacks are discarded.

---

# 24. Race: User Disables Wake Word During Detection

Immediately increment/invalidate the detector generation.

Any outstanding detection belonging to the previous generation becomes invalid.

Example:

```text
generation 41: wake detected
user disables wake
generation → 42
late activation callback for generation 41 arrives
→ DROP
```

The app must not subsequently appear.

---

# 25. Race: Settings Change While Suspended

Example:

```text
wake enabled
phone call starts
wake pauses
user disables wake
phone call ends
```

Result:

```text
DISABLED
```

not listening.

Example:

```text
wake disabled
phone call active
user enables wake
```

Result while call remains active:

```text
SUSPENDED(reason=phone-call)
```

After call ends:

```text
LISTENING
```

No manual re-toggle required.

---

# 26. Recording / Privacy Indicator

Microphone privacy state is a system invariant. The orange microphone icon is
visible whenever the user's PipeWire graph contains at least one running audio
capture stream. This includes local wake listening; consequently, with wake
word enabled and actively listening, the orange icon remains visible.

The source of truth must be PipeWire/WirePlumber registry state, not
`AudioFocusService`, app-maintained booleans, process-name matching, or parsed
human-readable `wpctl status` output. The observer maintains active capture
nodes by stable PipeWire node ID and emits both a count and sanitized details:

```text
nodeId
applicationName
mediaName
mediaRole
purpose: wake-word | assistant | avatar | call | recording | unknown
localOnly
```

The panel derives its boolean state only from `activeCaptureCount > 0`.
Unknown third-party clients still light the icon and appear as "Unknown
application"; missing metadata must never suppress the indicator.

The icon's accessible label and privacy popover distinguish:

```text
local wake listening
```

from:

```text
recording
```

and:

```text
active cloud voice session
```

The panel uses two visual states:

* passive local wake detection only: calm cyan microphone, no pulse;
* any other capture, alone or alongside wake detection: orange pulsing microphone.

Orange therefore always means an application is actively consuming microphone
audio beyond the local wake detector. Color is supplementary; the accessible
label and tooltip always state the consumers.

Examples:

```text
Microphone in use — Wake-word detection (local)
Microphone in use — Avatar voice
Microphone in use — Browser and Wake-word detection (local)
```

When Avatar enters listening mode, `PipeWireVoiceSession` creates a running
capture stream with communication metadata. The global observer lights the
icon from that stream; Avatar code must not toggle the icon directly. Wake
capture will normally already be paused by voice focus, so the source list
transitions atomically from wake-word detection to Avatar voice. A brief
handoff must not flicker: apply a short display-only off-delay (100–250 ms),
while turning the icon on immediately.

The same rule covers Assistant, VoIP, browsers, recording applications and all
future clients without adding per-application indicator integrations.

## 26.1 Capture metadata

Every AppMageOS-owned stream must set stable PipeWire properties, including a
descriptive `application.name` and `node.name`. The privacy observer classifies
these properties; it must not infer Assistant versus Avatar from whichever
process happens to launch `pw-cat`. Third-party streams without useful metadata
remain visible as unknown applications.

## 26.2 Default sources, USB and Bluetooth

Normal applications, Audacity included, open an independent PipeWire stream and
share the selected source. They require no AppMageOS-specific integration.
WirePlumber selects and links the default source and remembers explicit user
selection. USB and Bluetooth hotplug are graph changes and must refresh the
privacy source list immediately.

Active Assistant, Avatar, VoIP and recorder streams use the current default
source. If that is a Bluetooth headset microphone, WirePlumber may temporarily
switch the device from A2DP playback to an HFP/HSP or LE Audio duplex profile
while capture is active, then restore the previous profile afterward.

Passive wake capture has different policy: when a built-in or USB microphone is
available, it should remain pinned to that non-Bluetooth source even when a
Bluetooth headset becomes the default communication device. This prevents an
always-enabled wake stream from holding the headset permanently in its
lower-quality duplex profile. On wake activation, release passive capture,
start the voice session on the current default source, then return to the
passive source after the session ends.

If Bluetooth is the only available microphone, wake detection may use it, but
Settings must disclose that continuous listening can keep the headset in duplex
mode and increase battery use. Device removal must stop capture, clear buffered
audio, resolve policy again and reopen the selected source without retaining a
stale PipeWire node ID.

The Assistant panel applet should expose the wake state.

Wake-word audio itself:

* is not persisted;
* is not uploaded;
* is not written to logs;
* must not appear in debug dumps;
* must not be accessible to the root D-Bus service;
* consists only of a short in-memory rolling PCM buffer.

Clear the buffer whenever:

* listener stops;
* call starts;
* voice mode starts;
* user locks screen;
* system suspends;
* device changes;
* wake word is disabled.

---

# 27. Failure Policy

Wake word is an optional convenience feature.

Failure must degrade gracefully.

It must NEVER prevent:

* desktop startup;
* Assistant text use;
* manual Assistant voice use;
* Avatar use;
* SIP calls;
* system logout;
* suspend;
* lock screen.

If the wake worker fails:

```text
wake feature → ERROR
desktop → continues normally
```

Panel/Settings can expose:

```text
Wake word unavailable
```

with useful logs emitted through the normal AppMageOS logging system.

Do not repeatedly restart a failing detector in a tight loop.

Use bounded retry/backoff for recoverable PipeWire/device failures.

---

# 28. Performance Requirements

When wake word is OFF:

```text
0 microphone stream
0 VAD work
0 keyword inference
wake models need not remain loaded
```

When wake word is ON and environment is silent:

```text
microphone capture
ring-buffer write
WebRTC VAD only
```

Sherpa inference must be gated off.

The keyword path must be streaming/incremental. Recomputing features for an
entire rolling window on every VAD-positive tick is prohibited. Decoder state
is retained and only newly arrived frames advance inference. VAD must use a
conservative calibrated threshold and hangover, and ambient noise must not
keep full keyword inference permanently active. The model uses one CPU thread.

Initial acceptance target on representative laptop hardware:

```text
< 0.5% of one logical CPU core average while silent
```

This target applies to the combined detector path, including
`appmage-wakeword-server`, its PipeWire capture helper, and inference threads.
Acceptance must use a real microphone in a quiet room for at least 60 seconds
after model warm-up; zero-filled PCM alone is insufficient. Diagnostics must
expose frame, VAD-positive, inference, detection, and capture-restart counters.

The end-to-end suite must prove that each configured phrase responds with its
stable trigger ID and does not alias another route. Renaming or duplicating one
model under misleading phrase-specific model IDs is invalid.

with no measurable desktop responsiveness regression.

Also measure package/battery power because continuous microphone hardware activation may cost power even when CPU utilization is tiny.

---

# 29. Model Files

Wake-word runtime/model assets belong to the immutable OS image.

Conceptually:

```text
/usr/share/appmage/models/wakeword-sherpa/
```

or the closest existing AppMageOS vendor-data hierarchy.

User configuration stores only:

```text
model ID / validated phrase configuration / route configuration
```

not arbitrary executable paths.

Detector initialization validates model existence/version before activating.

Corrupt or incompatible model:

```text
runtime ERROR
```

without crashing shell.

---

# 30. Logging

Never log raw audio.

Useful structured events:

```text
wake.manager.started
wake.manager.stopped
wake.manager.suspended
wake.manager.resumed
wake.detected
wake.activation.started
wake.activation.completed
wake.activation.cancelled
wake.activation.duplicate_ignored
wake.model.error
wake.audio.device_changed
audiofocus.acquired
audiofocus.released
audiofocus.preempted
```

`wake.detected` may include:

```text
modelId
target
confidence
activationId
```

but never PCM.

---

# 31. Required Tests

## Duplicate detection

Inject five valid detections within 500 ms.

Expected:

```text
1 activation
1 voice-session start
```

## Assistant already open in text mode

Expected:

```text
existing window reused
voice mode starts once
```

## Assistant already in voice mode

Expected:

```text
no launch
no focus churn
no session restart
```

## Avatar already speaking/listening

Expected:

```text
duplicate ignored
```

## Human SIP call active

Expected:

```text
wake capture closed
keyword decoder inactive
wake phrase ignored
```

## Agent SIP call active

Same.

## Incoming call answered during wake activation

Expected:

```text
phone wins
wake activation cancelled/preempted
```

## Call ends

Expected:

```text
wake listener resumes automatically
```

provided configuration remains enabled.

## Enable Wake Word during call

Expected:

```text
toggle ON
runtime remains paused
automatic resume afterward
```

## Disable Wake Word during call

Expected:

```text
remains disabled after call ends
```

## Microphone unplug

Expected:

```text
detector pauses/degrades
desktop remains healthy
```

Replug:

```text
automatic recovery
```

## Screen lock

Expected:

```text
mic released
no inference
```

Unlock:

```text
automatic safe resume
```

## Suspend/resume

Same lifecycle requirement.

## External mic consumer

Expected:

```text
wake listener yields
resumes when released
```

## Music playback

Expected:

```text
wake listener continues
```

## Detector/model failure

Expected:

```text
wake ERROR only
desktop remains operational
```

---

# 32. Implementation Stages

## Voice session identity and failure handling (2026-12-03)

Voice mode "worked sometimes and silently stopped" because of four defects, each now
covered by `system-ui-server/tests/voice-session-reliability.test.js`:

| Defect | Effect | Fix |
| --- | --- | --- |
| Voice events (`agentResponse`, `agent:voice-level`, `voice_session_ended`) went to every window with no session id | the Agent app and the avatar reacted to each other's sessions | every event carries `voiceSessionId`; `ServerVoiceClient` acts only on its own (the end event needs an exact match) |
| `stopVoiceSession`/`interruptVoiceSession`/`setVoiceMuted` acted on whatever session was running | one owner could stop another's conversation | clients pass their `voiceSessionId`; a stale id gets `NOT_CURRENT_SESSION` and nothing happens |
| The avatar widget ignored the session ending server-side | it stayed on "Listening…" and, thinking it was listening, ignored later wake words and clicks | it follows `ServerVoiceClient`'s `stop` event and resets ("Call Ended · Click to talk again") |
| Lost speech-to-text connection or dead `pw-cat` capture only logged/broadcast | session kept the microphone focus and the paused wake word while deaf | STT reconnects 3× with backoff (500 ms, 1 s, 2 s), holding ~3 s of audio, then ends the session; capture is respawned once, then the session ends with reason `capture-failed`; a fatal engine error ends it with `engine-error` |

Also: Deepgram audio sent while its socket is still connecting is held and sent on
open (the first words used to be dropped). `RealtimeAiRpc.getVoiceSessionStatus`
reports the running session; clients check it after a transport reconnect, since the
end event may have been missed.

Verified live on a test laptop (2026-12-03):
- spoken question → real transcript → model → spoken answer;
- the mic killed twice → the session ends, then restarts cleanly;
- the Deepgram TLS socket killed mid-session (`ss -K`) → reconnect, and the next
  question was answered;
- 8 close/reopen cycles with no leaked processes;
- a stop naming an old session is refused.

## Stage 0 — Audio ownership foundation

Before wake inference:

1. Introduce `AudioFocusService`.
2. Integrate `RealtimeVoiceService`.
3. Integrate `VoipService`.
4. Change voice-session startup from "replace whatever exists" to explicit ownership/idempotency.
5. Add activation IDs.
6. Add state/focus tests.

This stage is required even without wake words because it fixes an existing collision hole between local voice and SIP.

## Stage 1 — Direct voice activation contract

1. Extend Assistant singleton activation with voice intent.
2. Support existing-window activation intent delivery.
3. Add idempotent `OsAgentApp` voice startup.
4. Add programmatic Avatar voice activation.
5. Test duplicate activation extensively.

No wake model yet.

Test these APIs by firing synthetic wake activation events.

## Stage 2 — WakeWordManager

1. Add native Rust worker.
2. Add microphone capture.
3. Add ring buffer.
4. Add WebRTC VAD.
5. Add streaming Sherpa ONNX keyword spotting.
6. Add detector state machine.
7. Add suspend/resume control.
8. Add activation IDs.
9. Add health/status reporting.

## Stage 3 — OS lifecycle

Integrate:

* audio focus;
* phone sessions;
* lock/unlock;
* suspend/resume;
* microphone changes;
* foreign microphone capture where available.

## Stage 4 — Settings + Panel UX

Add:

* persisted master setting;
* Assistant route setting;
* Avatar route setting;
* Agent panel Wake Word toggle;
* runtime status;
* privacy explanation;
* error state.

## Stage 5 — Performance and reliability qualification

Measure:

* idle CPU;
* wake inference CPU;
* memory;
* package power;
* false activations;
* false rejections;
* activation latency;
* repeated phrase handling;
* call collisions;
* suspend/resume;
* microphone hotplug;
* shell stability.

Do not call the feature production-ready until these pass.

---

# 33. Non-Goals for V1

Do not implement:

* wake detection while screen is locked;
* arbitrary user-trained wake words;
* cloud wake-word detection;
* storing continuous microphone audio;
* simultaneous Assistant + Avatar voice sessions;
* wake detection during calls;
* barge-in while Assistant/Avatar voice mode is already active;
* arbitrary numeric sensitivity UI;
* sending the wake phrase itself to the AI;
* post-wake PCM handoff unless implementation proves trivial;
* root-service microphone processing.

---

# 34. Final Behavioural Contract

The user's mental model must be extremely simple:

```text
Wake Word OFF
→ AppMageOS does not listen.

Wake Word ON
→ AppMageOS locally listens for the configured phrase.

Call/recording/voice session starts
→ AppMageOS quietly pauses wake listening.

Activity ends
→ AppMageOS quietly starts listening again.

Assistant/Avatar wakes
→ wake listener gets out of the way
→ exactly one normal voice session starts.

Repeated wake phrase
→ nothing duplicates.

Screen locks or machine sleeps
→ listening stops.

User returns
→ listening resumes automatically if still enabled.
```

The feature should feel like part of the operating system rather than another application permanently holding the microphone.

## 2026-12-04: back to the earlier listening setup; microWakeWord under evaluation

The 3 Dec change (commit 6331dd37: configured phrases only via `keywords_buf`, "Hey Spark",
per-phrase switches, `--eval`) is rolled back in the daemon, the settings store, the wake RPC
and the Settings panel. The earlier behaviour was chosen, which wakes reliably on
"Hey/OK Assistant", until a better model is proven. The daemon again appends the configured
phrases to the bundled `keywords.txt`, so its single words ("assistant", ...) are live.
"Hey AppMage" with the bundled GigaSpeech model is measured at 0-6% (best respelling "Hey Apmage"
31-39% at permissive thresholds), so it is not offered as working.

Kept: `scripts/wake-eval-samples.py`, `scripts/wake-eval-score.py` and `just wake-eval` (they need
a daemon with `--eval`; the rolled-back daemon has none).

Next: microWakeWord (a small streaming model trained per phrase on synthetic speech, built for
always-on use on microcontrollers) is being evaluated for "Hey AppMage": licences of the code and
training data, held-out accuracy, false accepts per hour, CPU against this daemon. It replaces
the keyword spotter only if it passes.

## microWakeWord detection for "Hey AppMage" (2026-12-04)

"Hey AppMage" is detected by a trained microWakeWord streaming model, not by the
sherpa keyword spotter. On held-out synthetic speech the spotter caught 1 of 324 clips.

- **How it runs.** `appmage-wakeword-server` (`src/mww.rs`) loads every `<id>.json`
  manifest in `/usr/share/appmage/models/wakeword-mww/` (ESPHome format, plus
  `keyword_id` and `covers`). It feeds every 10 ms of audio through the TFLite-Micro
  audio frontend, which `build.rs` compiles from `csrc/`. It runs the model once per
  3 feature frames and detects when the mean of the last 5 outputs passes
  `probability_cutoff`. Overrides: `APPMAGE_WAKEWORD_MWW_DIR`, `APPMAGE_WAKEWORD_TFLITE`.
- **What sherpa still does.** The ids a model covers (`hey_appmage`, `hey_app_mage`,
  `appmage`, `app_mage`) are left out of sherpa, which keeps "Hey Assistant" and the
  avatar phrase. When every phrase is covered, sherpa is not loaded.
- **Loaded together.** The microWakeWord and sherpa models are loaded and unloaded under
  one lock. Without it, an unload from the not yet owned capture loop could fall between
  the two halves of the first load, leaving "Hey AppMage" unheard until the next reload.
- **Cost.** About 0.2 % of one core, always on, with no speech gate. Sherpa uses
  13–15 % during speech.
- **Results** (measured with recordings, not yet with many people). At cutoff 0.76 the model
  hears 95.3 % of held-out wake phrases, 84.0 % with competing talk, and wakes falsely twice per
  10 hours of speech, music and talk without a break. At 0.84 it is once per 10 hours, with
  92.9 % and 79.4 %. The full table is in `scripts/wakeword-training/README.md`.
- **Fallback.** The interpreter is opened with `dlopen` from
  `/usr/lib/appmage/wakeword/libtensorflowlite_c.so`. If the library or a model is
  missing, the daemon logs `wake.mww.unavailable` and uses sherpa for every phrase.
- **The library is built from source (2026-12-16).** The prebuilt one from
  pymicro-wakeword (no licence) is gone. `scripts/build-os.sh` builds
  `libtensorflowlite_c.so` from pinned TensorFlow 2.17.1 source (the old library's version)
  in a pinned container (`mkosi.custom-packages/tflite-c/`, `just tflite-c`), XNNPACK on,
  external delegates off, and installs its licence texts and `provenance.json` in
  `/usr/share/licenses/appmage-tflite-c/`. Detections on the test audio match the old
  library; smoothed scores differ by up to 0.034 (details in the recipe README).
  `outputs_are_bit_exact_with_the_reference` in `src/mww.rs` pins the outputs.
- **Training (2026-12-28).** The model is trained only on inputs that allow commercial use and
  redistribution of the result, by `scripts/wakeword-training/`. Testing with real voices and
  rooms, and custom phrases, are open.
- **Wake word is opt-in.** `ai.wakeWord.enabled` is off by default. Until it is on, the
  session never connects to the daemon's socket and detections go nowhere.

## The computer's own sound (2026-12-28)

Nothing the computer itself plays (a video, music, a call, the Assistant's voice) wakes it,
and a person can still wake it while something plays.

- **Which source the wake word reads.** While a stream that is not paused plays into the
  default output, the daemon records from `echo-cancel-source`; otherwise from the default
  source, and the canceller does not run. A source the person chose in
  `ai.wakeWord.audioSource` is left alone.
- **How it follows.** `src/playback.rs` waits on `pactl subscribe` (no polling) and looks
  at the sink inputs when a stream or the default output changes. The canceller is used at
  once and released 3 s after the last sound, so a row of chimes does not move the
  microphone back and forth. Without `pactl` the daemon reads the default source.
- **The move loses nothing on the wire.** The new recorder is started beside the old one,
  which is read until the new one delivers.
- **No second check.** A detector on the played sound, to veto what it also hears there,
  was not needed: the lab measured no wake with the canceller alone.
- **Cost.** Quiet: as before. While something plays: the canceller (about 4 % of one core
  more in the lab; 3.3 % on a laptop).
- **Measure.** `just voice-aec-lab --wake <clips>` runs the real daemon against the lab
  speaker and microphone. The lab room is a plain delayed copy of the speaker: real
  speakers, walls and microphones are harder, and are checked on hardware.

