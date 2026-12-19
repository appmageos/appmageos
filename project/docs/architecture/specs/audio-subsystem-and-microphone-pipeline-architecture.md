---
title: AppMageOS Audio Subsystem, Acoustic Echo Cancellation & Microphone Architecture
description: Comprehensive platform architecture specification covering the unified audio engine, PipeWire WebRTC echo cancellation, single volume source of truth, category controls, and priority media ducking.
guide: architecture
version: 0.1.0
last_updated: 2026-12-06
maturity: preview
document_stage: production
---

# AppMageOS Audio Subsystem, Acoustic Echo Cancellation & Microphone Architecture

## 1. Architectural Mission & Core Principles

AppMageOS provides a native, modern audio architecture built on **PipeWire**, **WirePlumber**, and hardware-accelerated **GStreamer/SPA** modules. It is engineered from the ground up to solve the historical pain points of desktop Linux audio (audio stream dropouts on virtual workspace switches, volume desynchronization, mic echo bleed into voice recognition, and jarring volume overlap between music and notifications).

### Core Invariants

1. **Single Source of Truth for Master Volume**: The PipeWire hardware sink (`@DEFAULT_AUDIO_SINK@`) managed via WirePlumber is the absolute authority for output volume. Volume levels are persisted by WirePlumber in `~/.local/state/wireplumber/default-routes` across reboots and sleep cycles. No UI application or client library may ever overwrite or reset the system volume to 100% on startup.
2. **Decoupled Background Media Daemon**: Audio streams never run inside the WebKitGTK DOM or `<audio>` elements. WebKitGTK unmaps rendering surfaces when switching Wayfire virtual workspaces, which causes browser-embedded playback to pause or terminate. All media playback runs in the persistent native daemon (`AudioEngineService`) using native `gst-play-1.0` or `pw-play` with `fakesink`, completely immune to window lifecycle, workspace paging, or UI navigation.
3. **Centralized Acoustic Echo Cancellation (AEC)**: Echo cancellation runs natively in the PipeWire daemon using AVX2 SIMD-accelerated WebRTC AEC (`libspa-aec-webrtc`). Audio played through the speakers is subtracted from the microphone capture at the driver layer before reaching speech-to-text (STT) or the voice assistant, enabling natural, neural barge-in while music or speech is playing.
4. **Single-Stage Microphone Gain & Privacy**: Physical microphones have a single analog-to-digital converter (ADC) and physical preamp stage. Microphone sensitivity is managed as a unified hardware gain on `@DEFAULT_AUDIO_SOURCE@` rather than fragmented into artificial per-app or per-category gain stages. Hardware mute triggers instant zero-RMS frame dropping to guarantee total privacy.
5. **Intelligent Priority Audio Ducking**: Background media automatically attenuates ("ducks") to a calibrated volume floor during phone calls (15%), assistant voice interactions (25%), and notification chimes (45%), restoring ("unducking") smoothly when the priority stream finishes.

---

## 2. PipeWire Acoustic Echo Cancellation & Microphone Pipeline

```
 +-------------------------------------------------------------------------+
 |                         PipeWire Audio Graph                            |
 |                                                                         |
 |   +------------------------+                                            |
 |   | Physical ALSA Playback |                                            |
 |   | (Speakers / Headset)   | <-------+                                  |
 |   +-----------+------------+         |                                  |
 |               |                      |                                  |
 |       [Monitor Stream]               | Audio Stream                     |
 |               |                      |                                  |
 |               v                      |                                  |
 |       +---------------+              |                                  |
 |       | echo-cancel-  |              |                                  |
 |       |     sink      |              |                                  |
 |       +-------+-------+              |                                  |
 |               |                      |                                  |
 |               v (Reference)          |                                  |
 |      +-----------------+             |                                  |
 |      | libspa-aec-     |             |                                  |
 |      | webrtc (AVX2)   |             |                                  |
 |      +--------+--------+             |                                  |
 |               ^                      |                                  |
 |               | (Raw Capture)        |                                  |
 |       +-------+-------+              |                                  |
 |       | appmage_echo_ |              |                                  |
 |       | cancel_capture|              |                                  |
 |       +---------------+              |                                  |
 |               ^                      |                                  |
 |               |                      |                                  |
 |   +-----------+------------+         |                                  |
 |   |  Physical ALSA Capture |         |                                  |
 |   |  (Microphone Hardware) |         |                                  |
 |   +------------------------+         |                                  |
 |                                      |                                  |
 |       +-----------------+            |                                  |
 |       | appmage_echo_   |            |                                  |
 |       | cancel_source   |            |                                  |
 |       | (Cleaned Mic)   |            |                                  |
 |       +-------+---------+            |                                  |
 +---------------|----------------------|----------------------------------+
                 |                      |
                 v                      |
      [pw-cat --record]                 |
                 |                      |
     +-----------v-----------+          |
     | PipeWireVoiceSession  |          |
     | (Assistant & Avatar)  | ---------+ [pw-cat --playback]
     +-----------+-----------+
                 |
                 v
        [Deepgram Realtime STT]
```

### A. PipeWire Drop-in Configuration (`60-echo-cancel.conf`)

`/etc/pipewire/pipewire.conf.d/60-echo-cancel.conf` (same file in `/usr/share/factory/etc/...`
for factory materialization). The file itself explains each setting; in short:

| Node | Kind | What it is |
| --- | --- | --- |
| `echo-cancel-sink` | `Stream/Input/Audio` (monitor) | The reference: the monitor of the **default sink**, i.e. everything the speakers play. Not a sink: nothing plays into it. |
| `echo-cancel-capture` | `Stream/Input/Audio` | The default microphone, raw. |
| `echo-cancel-source` | `Audio/Source` | The clean microphone. Voice mode (`PipeWireVoiceSession`) and calls (baresip `audio_source`) record from it by name. |

- **`monitor.mode = true`**: every sound is in the reference (the Assistant's voice, chimes,
  notifications, media, calls), and playback never passes through the canceller: no added
  latency for media or video. Voice playback and baresip play to the default sink.
- **On demand.** The capture and reference streams are passive: the canceller never wakes the
  microphone or the speakers. It works only while the microphone runs for a capture and the
  default sink is playing. With nothing playing, the sink suspends and it does nothing.
- **Mono, 48 kHz.** 16 kHz was tried: the canceller stopped cancelling in the lab.
- **Not a smart filter.** Making it a WirePlumber smart filter would put it in front of every
  capture, including the always-on wake word, so it would run whenever anything played. The wake
  word reads the plain microphone and is paused during voice sessions (`AudioFocusService`).
- The reference follows the default sink, and the capture follows the default source. A remote
  viewer's speaker and microphone are cancelled the same way.

**Before this change**, the reference was a virtual `echo-cancel-sink` (`Audio/Sink`) that only
the voice session played into. Every other sound reached the microphone uncancelled. The
canceller also ran all the time the wake word held the microphone, at about 5% of one core,
with nobody using its output.

**Measured** (2026-12-06):

| | Before | After |
| --- | --- | --- |
| Lab, `just voice-aec-lab`: Assistant voice in the clean mic vs the user's voice | -91 dB | -91 dB |
| Lab: a notification played while listening, clean mic vs user | **-9 dB** (heard) | -91 dB |
| Lab: the user after 8 s of silence (sink suspended) | -30 dB (passes) | -30 dB (passes) |
| Lab: first audio after starting to record the clean source (median of 8) | 162 ms | 167 ms |
| Test laptop: canceller CPU while working | ~5% of one core (stereo), all the time the wake word ran | 3.3% of one core (mono), only while something plays |
| Test laptop: xruns on the clean source while recording, 10 s | 30 | 0 |
| Added latency for media/video playback | 0 (never routed) | 0 (never routed) |
| Assistant voice playback path | pw-cat, then the canceller's sink (+1 quantum, ~21 ms) | pw-cat to the speakers |

The lab is a PipeWire 1.6.12 and WirePlumber 0.5.19 graph in Docker: a speaker, a microphone,
and a "room" loopback that carries the speaker into the microphone 40 ms later. Its echo is
digital and linear, so it shows which sounds are cancelled, not how well a real room cancels.
`just voice-aec-audit --instance <name>` lists the live graph's gaps: sound outside the
reference, and captures reading the plain microphone.

### B. Microphone Sensitivity & Architectural Invariants

#### Why Per-Category Microphone Sliders Are Impractical
In consumer audio UX, users sometimes question why there are multiple volume sliders (Media, Calls, Alarms) but only a **single microphone slider**. The engineering rationale is hardware-enforced:
1. **Physical Analog Preamp**: A microphone is an analog transducer feeding an ADC. Gain is applied at the hardware pre-amp level (`@DEFAULT_AUDIO_SOURCE@`). Introducing artificial digital gains for different apps creates digital clipping, noise floor amplification, and distorted dynamic range.
2. **Asymmetric Consumption**: While media, alarms, speech, and ringtones simultaneously produce sound that must be balanced, *only one high-priority service typically captures microphone audio at any given moment* (either the Voice Assistant or a phone call). Music and notifications do not capture audio.
3. **Industry Standard**: Android, iOS, macOS, Windows, and GNOME strictly employ a single master input slider + instant mute toggle in quick settings, deferring per-app management to privacy access permissions.

#### Hardware Mute & Frame-Level Privacy
- Setting `micMute: true` in Quick Settings or via the hardware mic mute key executes `wpctl set-mute @DEFAULT_AUDIO_SOURCE@ 1`.
- `SystemRpc` broadcasts `system-controls-changed` with `{ type: "micMute", value: true }`.
- `subsystems/web-runtime/apps/system-ui-server/src/server/core/voice/PipeWireVoiceSession.js` dynamically receives the event:
  - Immediately drops incoming PCM chunks at the stdout boundary.
  - Emits zero-RMS frames (`0.0`) so UI speech visualizers and avatars instantly freeze.
  - Guarantees zero byte transmission to speech recognition providers while muted.

---

## 3. Android-Style Category Volume Controls

AppMageOS provides 4 discrete audio volume categories. They
persist in the existing user-owned `OSConfigurationService` setting
`audio-categories` (the active user's `desktop-config/audio-categories.json`).
The obsolete shared `/var/lib/appmage/settings/audio-categories.json` is not a
writable session preference destination. A valid legacy file may be read at
startup only when no user-owned category setting exists; it is never overwritten.
All new category changes use the existing strict locked/atomic settings update
and readback, preserve other categories, and return an error on persistence
failure rather than publishing an in-memory success. Category setters serialize
their effects; media sink writes must await successful process exit. This is
existing-control qualification, not a new audio API or capture/ducking redesign.

Categories:

```json
{
  "media": 75,
  "notification": 80,
  "communication": 90,
  "voice": 85
}
```

### Category Definitions

| Category | Identifier | PipeWire Role Tag | Applications & Services | Destination Sink / Scaling |
| :--- | :--- | :--- | :--- | :--- |
| 🎵 **Media** | `media` | `Music` | Music, Video Player, Internet Radio, Podcasts | Sets `@DEFAULT_AUDIO_SINK@` master volume directly |
| 🔔 **Notifications & Ring** | `notification` | `Notification` / `Alert` | Calendar alerts, chat pings, incoming call ringtones | Scales `AudioEngineService.playSound` playback volume |
| 📞 **Calls** | `communication` | `Communication` | VoIP calls (`VoipService`), SIP, WebRTC calls | Sets stream volume on baresip / WebRTC endpoints |
| 🎙️ **Voice Assistant** | `voice` | `Voice` | Deepgram TTS, Kokoro/Piper TTS, Avatar voice responses | Scales `PipeWireVoiceSession` playback (`--volume`) |

### Synchronization & UI Presentation

1. **Quick Settings (`OsQuickSettings.js`)**:
   - Features the primary master volume slider.
   - An expandable category button (`#toggle-volume-categories`) reveals sliders for Media, Notifications, Calls, and Voice Assistant.
   - Subscribed to `system-controls-changed` WebSocket events for live, multi-window synchronization.
2. **Settings > Sound (`AudioPanel.js`)**:
   - Exposes master output volume, input volume, hardware device dropdowns, and the complete "Sound Categories & Volumes" card.

---

## 4. Priority Audio Ducking Engine

To prevent jarring volume overlap and ensure voice interactions and incoming calls are intelligible, `AudioEngineService` provides an automated, stack-based audio ducking engine.

### Ducking Hierarchy & Targets

```
           +---------------------------------------------+
           |       Active Background Media Playback      |
           |             (100% Master Volume)            |
           +---------------------------------------------+
                                  |
               +------------------+------------------+
               |                                     |
    [Incoming/Active Call]                [Voice Assistant Invoked]
     Ducks media to 15%                      Ducks media to 25%
               |                                     |
               +------------------+------------------+
                                  |
                       [Notification Alert]
                        Ducks media to 45%
                                  |
                                  v
           +---------------------------------------------+
           |   wpctl set-volume -p <mediaPid> <minRatio> |
           |          Stream Attenuation Only            |
           +---------------------------------------------+
```

### Implementation Details in `AudioEngineService.js`

```javascript
duckMedia(reason, duckRatio = 0.25) {
  if (!this.duckReasons) this.duckReasons = new Map();
  this.duckReasons.set(reason, Math.max(0.0, Math.min(1.0, duckRatio)));
  this._applyMediaDucking();
}

unduckMedia(reason) {
  if (!this.duckReasons) return;
  this.duckReasons.delete(reason);
  this._applyMediaDucking();
}

_applyMediaDucking() {
  if (!this.mediaProcess || this.mediaProcess.killed || !this.mediaProcess.pid) return;

  let targetRatio = 1.0;
  if (this.duckReasons && this.duckReasons.size > 0) {
    for (const ratio of this.duckReasons.values()) {
      if (ratio < targetRatio) targetRatio = ratio;
    }
  }

  const effectiveVol = (this.mediaVolume * targetRatio).toFixed(2);
  spawn("wpctl", ["set-volume", "-p", String(this.mediaProcess.pid), effectiveVol], {
    stdio: ["ignore", "ignore", "ignore"],
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() || 1000}`
    }
  });
}
```

### Why PID-Targeted Attenuation (`wpctl -p`) Is Critical
- Attenuating via `wpctl set-volume -p <PID>` adjusts only the PipeWire audio stream belonging to the background media player.
- **Zero Master Slider Drift**: The user's system volume slider in Quick Settings remains unchanged.
- **Zero Global Muting**: Other sound streams (the assistant's reply, the caller's voice, the notification tone) play at their calibrated full category volume without being attenuated.

---

## 5. Audio Focus & Session Coordination

Audio capture and playback concurrency is coordinated by `AudioFocusService` to avoid hardware device contention:

```
Priority Level 4: PHONE (VoIP / Inbound Calls)
       │
       ▼ Preempts
Priority Level 3: ASSISTANT_VOICE (Interactive Voice Session)
       │
       ▼ Preempts
Priority Level 2: EXTERNAL_CAPTURE (App Voice Recording, Screen Recorder)
       │
       ▼ Preempts
Priority Level 1: WAKE_WORD (Always-On Local Wake-Word Detector)
```

- When an incoming phone call is answered, `AudioFocusService` preempts `ASSISTANT_VOICE` with reason `PREEMPTED_BY_PHONE`.
- When `PipeWireVoiceSession` starts, wake-word detection temporarily yields capture to prevent double-listening.
- When `PipeWireVoiceSession` exits, wake-word detection resumes on the plain default microphone.

---

## 6. Live Stream Teardown & Navigation Contracts

### Internet Radio Pause & Resume
- Live HTTP/Icecast/HLS streams cannot be paused using standard `SIGSTOP` or stream freeze without causing server-side TCP connection timeouts and pipe errors.
- **Clean Teardown Contract**:
  - Calling `pauseTrack()` on a live stream (`isLive: true`) issues `SIGTERM` to the decoder process and tears down the network socket.
  - The playback status remains explicitly `"paused"` and `currentStreamUrl` is preserved.
  - When `resumeTrack()` is called, a fresh socket and decoder worker are instantiated from `currentStreamUrl`.
- **Dynamic Navigation Disabling**:
  - In `MediaPlaybackBar` and Quick Settings, the `Previous` and `Next` buttons are automatically disabled (`opacity: 0.35`, `pointer-events: none`, tooltip `"Not Available for Live Radio"`) when listening to a live station with no playlist queue.

## Assistant voice calls: full duplex (2026-12-04)

The Assistant's voice session (`PipeWireVoiceSession` + `CustomRealtimeVoiceEngine`) sends the echo-cancelled mic to speech-to-text **all the time**, also while the Assistant speaks. Earlier it held the mic back from STT while it spoke and for a drain afterwards (half duplex). Measured on a test laptop, that made calls feel stuck: everything said over a reply, or right after it, was lost (17 of 25 frames held back every 3 s while it spoke). Breaking in also needed a loudness gate that a laptop mic seldom reached.

How its own voice is kept out:

1. **The echo canceller** (above) removes most of it at the driver layer.
2. **Echo window.** The engine tracks when its queued audio stops being heard, plus `ECHO_TAIL_MS` (1.2 s) for buffering and canceller latency. Inside that window, Deepgram's "speech started" alone does not count as the user talking; only words do.
3. **Echo text filter.** A transcript made of the Assistant's own words from the last 30 s is dropped (`isEchoOf`):
   - short transcripts must match all of its words;
   - longer ones must match at least 70 %.
4. **Back-channels.** "mm-hmm", "yeah", "okay", "I see" (at most three such words) while it speaks are listening, not an interruption (`isBackchannel`).
5. **Anything else stops its speech.** The utterance then steers the running turn; only an explicit "stop" ends the turn.

What the card shows:

| State | What's happening | How it looks |
|---|---|---|
| Listening | Waiting for the user | Breathing orb |
| Thinking | The model is writing its reply | Spinner |
| Working | A step is running | Dashed amber orb; the step's name, e.g. "Searching the web…" (`core/voice/stepLabels.js`) |
| Speaking | Its reply is playing | Bars |

While thinking or working, the card says the user can still talk to add or change something. A chip shows how many background agents are running, in every state. The status comes from real playback, not from TTS output, so "speaking" ends when the audio does.

Before the first slow step, if the model has said nothing yet, the engine speaks one short line from the same table ("Let me look that up."), so the wait is never silent.

Diagnostics: the session logs `Voice mic` every 3 s with these fields:

- frames sent to STT and frames held back;
- average and maximum mic level;
- loud frames;
- whether playback is active.

`DeepgramProvider` logs how many empty results came before each transcript.

**Building the user's utterance (2026-12-04).** Deepgram's final results are consecutive pieces of one utterance, not a growing transcript. The engine joins them (`joinSpeech`) and sends the utterance on Deepgram's end of speech.
- **A final piece without end of speech** waits `PIECE_FLUSH_MS` (1 s), and any new words reset that wait.
- **A sentence that plainly goes on** ("Can you", "change my wallpaper to"; see `isUnfinished`) waits `UNFINISHED_HOLD_MS` (1.6 s) for the rest.

Before this, the engine kept only the latest piece and sent it 300 ms after any piece. Sentences arrived cut ("Cool. Can you"), and their second half came as a separate turn or steer.

**Steering.** Words said while a turn works are added to it (`steerVoice`), and the model reads them on its next call. If the model was writing its final answer, the loop makes one more call. When the words cut the spoken reply short, a hidden note first tells the model what was actually heard (`voiceCutNote`).
