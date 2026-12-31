---
title: Unified Remote Streaming Architecture
description: Architecture and implementation specification for the AppMageOS appmage-streamd service, unifying WebRTC streaming across shadow sessions, private sessions, desktops, individual windows, and SPICE/QEMU virtual machines while integrating with the existing OSPortal signaling, authorization, and browser client infrastructure.
status: active
author: architecture-team
date: 2026-09-04
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: concept
---

# Unified Remote Streaming Architecture

## Delivery qualification

LAN/internet quality work is tracked separately. Implementation is not live
qualification: frame latency, cursor alignment, relay connectivity and
fallbacks require measured receiver evidence before release.

The input transport uses one ordered reliable consumer (256 pending messages)
and a replaceable motion slot. Motion sequences older than a newer motion or
applied click are rejected. Only motion events may use the unreliable channel.
Reliable overflow closes the channel explicitly and initiates client recovery;
applied key/button state is released on disconnect. The browser retains queued
releases during ordinary SCTP backpressure and discards old-session work during
reconnect. Source resize/authentication lock isolation remains pending.

Browser STUN/TURN URLs are normalized for GStreamer: `stun://host:port` and
`turn[s]://escaped-user:escaped-password@host:port?transport=udp|tcp`.
Timestamp usernames and base64 credentials require percent-escaping. Rejected
relay configuration fails explicitly rather than silently disabling TURN.
Credential-bearing URLs and input payloads must not be logged.

Run `just test-streaming` for native regression tests in the pinned builder.
These tests do not establish WAN performance or replace real browser tests.

Trial resource profiles use canonical `cores`, `memory`, and `disk` fields.
The legacy `cpu` spelling is accepted at configuration boundaries; omitted
fields default to two cores, 4 GiB memory and 20 GB disk. Saved resource
profiles are restored on service initialization. Previously, the `cpu`/`cores`
mismatch silently omitted Incus `limits.cpu`, leaving trials with one vCPU.

SPICE framebuffer extraction awaits the GLib thread using a oneshot channel;
the frame pump has at most one extraction outstanding and skips missed ticks.
This removes a synchronous wait from the Tokio executor, but does not eliminate
framebuffer copies or solve every possible GLib/main-loop stall.

The virgl provider uses `virtio-vga-gl` with `egl-headless` and SPICE `gl=off`.
QEMU's [egl-headless implementation](https://raw.githubusercontent.com/qemu/qemu/master/ui/egl-headless.c)
reads GL scanout back into a primary console surface for 2D listeners. This
permits GPU guest rendering without a SPICE DMA-BUF importer, but is not a
zero-copy pipeline. Missing render nodes/backends retain software fallback;
conflicting explicit display overrides fail rather than being overwritten.
AMD `amdgpu` and Intel `i915`/`xe` render nodes are eligible for virgl. A live
RX 560 later blocked QEMU in the kernel's `amdgpu_info_ioctl` after previously
working correctly on the same boot. This is treated as host GPU degradation,
not proof that AMD acceleration is universally unsafe: recovery requires a
host reboot because a D-state ioctl cannot be killed. A future bounded host
health gate must drain and quarantine the affected node without silently
downgrading all healthy AMD hosts to software rendering.

The host graphics policy is allowlist-based; adding a GPU does not implicitly
enable acceleration:

| Host driver / deployment | VM graphics path | Policy |
| --- | --- | --- |
| `amdgpu` | `virtio-vga-gl` + `egl-headless` | Eligible, with host-health recovery required |
| `i915` or `xe` | `virtio-vga-gl` + `egl-headless` | Eligible |
| `nouveau` | Incus software framebuffer | Deliberately not qualified |
| NVIDIA cloud GPU with proprietary driver | Explicit `physical`, `mdev`, or provider-supported SR-IOV passthrough profile | Must be configured and qualified; it is not enabled by the virgl driver allowlist |
| Missing or unidentified render driver | Incus software framebuffer | Fail-safe fallback |

Before enabling an NVIDIA cloud node, record `incus version`, QEMU version,
`incus info --resources`, the bound host driver, available mediated/SR-IOV
profiles, IOMMU isolation, and the guest NVIDIA driver. Then validate cold boot,
in-guest reboot, concurrent sessions, SPICE display/audio/input, encoder choice,
and forced VM teardown. Do not add `nvidia` to
`STABLE_VIRGL_DRM_DRIVERS`: NVIDIA acceleration is a distinct passthrough/vGPU
policy and must fail loudly if its requested profile is unavailable.

Public-trial recovery must not invoke authenticated shadow-session RPCs.
Until authorized trial-token renewal is implemented, an interrupted trial
reports that the trial page must be reloaded. Cursor drift remains unqualified;
no empirical pixel multiplier is applied to conceal a downstream mismatch.

An Incus in-guest reboot replaces the QEMU process and its SPICE Unix server
while retaining the same socket pathname. A connected `SpiceSession` does not
follow that replacement server automatically. Streamd records whether the main
channel has opened; if that previously healthy channel closes while the stream
session remains active, a GLib-thread watchdog disconnects and reconnects the
same `SpiceSession`. Its channel destruction/creation handlers swap all
generation-bound display, input, playback and record pointers while WebRTC and
the GStreamer pipeline remain alive. Initial connection failures are not
mistaken for reboot recovery, and stopping the stream disables the watchdog.

`SpiceVmSource` requests `SPICE_MOUSE_MODE_CLIENT` on every opened Main-channel
generation, not only after a later mouse-mode notification. This is required
because a replacement QEMU process starts a fresh mouse-mode negotiation. The
browser then owns the single low-latency local pointer and SPICE hides the guest
pointer. Until `SpiceCursorChannel` shape events are actually forwarded over
WebRTC, the source must advertise `cursor: false`; capability declarations may
not promise an unimplemented metadata path or trigger an additional client
cursor.

### VM absolute-pointer isolation

AppMageOS VM provisioning sets SPICE `agent-mouse=off` for software and virgl
displays. The shipped clipboard agent uses Xwayland (`DISPLAY=:0`), so its
reported monitor geometry must not determine Wayfire pointer coordinates.
[QEMU documents](https://www.qemu.org/docs/master/system/invocation.html)
that this option disables mouse forwarding through vdagent; the existing
absolute tablet device handles input instead. Other agent functions remain
enabled. This policy is scoped to AppMageOS guests, not arbitrary guest OSes.

SPICE viewer display targets now affect encoding only: they no longer call
`spice_main_channel_update_display` to request guest monitor changes. Input
continues to normalize against the actual primary surface, which may change
during boot. The tablet policy requires a new VM/QEMU process, not just a
browser refresh or guest soft reboot. This is a targeted drift fix awaiting
user verification; shadow/private coordinate injection is unchanged.

## 1. Purpose

AppMageOS will implement a single, modular, high-performance remote streaming engine:

```text
appmage-streamd
```

`appmage-streamd` is the low-level realtime media and input engine for AppMageOS remote access.

It replaces the current Python media worker incrementally and becomes the common transport engine for:

- shadow sessions;
- private sessions;
- full desktop/output streaming;
- individual Wayland window streaming;
- SPICE/QEMU virtual machines;
- future additional realtime visual/audio sources.

The service integrates directly with the existing OSPortal remote-access infrastructure rather than introducing a parallel signaling server, browser client, authentication system, or `/try`-specific streaming stack.

The architectural principle is:

> Higher layers decide **what may be streamed and why**. `appmage-streamd` decides **how an authorized source is transported interactively over WebRTC**.

---

## 2. Goals

The implementation MUST provide:

1. one reusable WebRTC transport implementation;
2. one generic source abstraction for all streamable targets;
3. low idle CPU and bounded realtime latency;
4. bidirectional audio;
5. keyboard and pointer input;
6. cursor support;
7. dynamic display targeting and resize;
8. capability negotiation;
9. coexistence with the current Python implementation during qualification;
10. direct integration with the existing OSPortal signaling and browser client;
11. direct SPICE/QEMU VM streaming without a viewer window;
12. architecture ready for individual-window streaming;
13. architecture ready for `/try` without leaking `/try` policy into the daemon or VM image;
14. no busy polling;
15. no unbounded media queues;
16. no MJPEG in the production path.

---

## 3. Non-Goals

`appmage-streamd` MUST NOT own:

- OSPortal user identity;
- subscription policy;
- fleet policy;
- VM allocation;
- VM creation/destruction;
- `/try` host selection;
- `/try` quotas;
- `/try` warm pools;
- `/try` cleanup policy;
- UI routing;
- billing;
- organization policy;
- user/session provisioning policy;
- machine enrollment.

Those remain in higher-level services.

The daemon also MUST NOT contain `/try`-specific logic.

---

## 4. Existing Architecture to Preserve

The current working remote-access system already provides important infrastructure that MUST be reused.

### 4.1 OSPortal control plane

OSPortal currently owns:

- authenticated remote-session requests;
- machine authorization;
- session records;
- browser session tokens;
- worker signaling credentials;
- TURN credentials;
- WebRTC signaling relay;
- machine control dispatch;
- remote-session lifecycle orchestration.

The existing signaling endpoints and browser protocol are the compatibility baseline.

### 4.2 Existing browser client

The current OSPortal browser client already provides:

- `RTCPeerConnection`;
- video rendering;
- audio playback;
- resize observation;
- fullscreen;
- keyboard handling;
- pointer handling;
- pointer coalescing;
- WebRTC statistics;
- input RTT telemetry;
- signaling integration;
- DataChannels.

The new daemon MUST integrate with this client instead of creating another browser implementation.

### 4.3 Existing machine-side control plane

The existing AppMageOS machine-side stack owns:

- remote-session descriptors;
- systemd unit lifecycle;
- private-session creation;
- PAM authentication;
- Wayland session targeting;
- machine-agent integration;
- root-only operations.

These responsibilities MUST remain above the stream engine unless a responsibility is inherently realtime media transport.

---

## 5. Current Remote Streaming Pipeline

The existing implementation is conceptually:

```text
Browser
   │
   ├── OSPortal signaling
   │
   └── WebRTC media + DataChannels
            │
            ▼
      Python media worker
            │
      ┌─────┴─────┐
      │           │
   PipeWire     input.sock
      │           │
   Wayfire      native input daemon
```

The existing implementation already contains good design choices that MUST be preserved:

- VP8 video;
- Opus audio;
- leaky bounded video queues;
- pointer motion on an unordered non-retransmitted DataChannel;
- keyboard/buttons/control on a reliable ordered DataChannel;
- normalized pointer coordinates;
- realtime input acknowledgements;
- STUN + TURN;
- browser-side display-target signaling.

---

# Part I — Final Target Architecture

## 6. High-Level Architecture

```text
                         OSPortal
          identity / policy / authorization / orchestration
                            │
                            │ signaling
                            ▼
                    appmage-streamd
                            │
                 RemoteStreamSession
                            │
                one WebRTC transport
                            │
          ┌─────────────────┼──────────────────┐
          │                 │                  │
          ▼                 ▼                  ▼
 ShadowSessionSource  PrivateSessionSource  SpiceVmSource
          │                 │                  │
      Wayfire +          Headless            QEMU
      PipeWire           Wayfire             SPICE

                            │
                            └──── future ───► WayfireWindowSource
```

The browser side becomes conceptually:

```text
RemoteStreamClient
        │
        ├── shadow desktop
        ├── private desktop
        ├── full desktop/output
        ├── individual application
        └── VM
```

The underlying client protocol should remain source-agnostic wherever capabilities allow.

---

## 7. One Binary, Multiple Security Scopes

The architectural unit is one binary:

```text
appmage-streamd
```

This does NOT require one omnipotent process.

The same binary SHOULD support separate systemd instances according to source ownership.

### 7.1 User-scoped instance

Used for:

- shadow sessions;
- private sessions;
- user-owned desktop/output sources;
- future user-owned Wayfire window streams.

Runs as the target user and accesses only:

- that user's Wayland display;
- that user's PipeWire graph;
- that user's session D-Bus;
- that user's runtime directory.

### 7.2 System/device-scoped instance

Used for:

- device-owned VMs;
- infrastructure VMs;
- `/try` VMs;
- future device-level sources.

Runs as a dedicated restricted service user.

It MUST have only the permissions required to access authorized VM SPICE sockets and required media devices.

It MUST NOT gain general access to user home directories or arbitrary user sessions.

---

# Part II — Core Service Design

## 8. `appmage-streamd`

`appmage-streamd` owns:

- stream source connection;
- media adaptation;
- WebRTC peer lifecycle;
- encoding;
- audio output transport;
- audio input transport;
- input transport;
- cursor transport;
- display-target propagation;
- realtime stats;
- source capability negotiation;
- low-level stream lifecycle;
- signaling connection to the existing OSPortal worker signaling endpoint.

It MUST NOT own high-level session policy.

---

## 9. Core Modules

Recommended logical modules:

```text
appmage-streamd/
├── daemon/
│   ├── service
│   └── shutdown
├── session/
│   ├── manager
│   ├── session
│   ├── state
│   └── capabilities
├── source/
│   ├── source
│   ├── shadow
│   ├── private
│   ├── spice
│   └── wayfire_window        # later
├── media/
│   ├── pipeline
│   ├── video
│   ├── audio
│   ├── encoder
│   ├── buffer_pool
│   └── backpressure
├── webrtc/
│   ├── transport
│   ├── peer
│   ├── signaling
│   ├── data_channel
│   └── stats
├── input/
│   ├── protocol
│   ├── wayland
│   └── spice
├── audio/
│   ├── capture
│   ├── injection
│   └── pipewire
├── cursor/
├── clipboard/
└── control/
```

Exact filenames may follow repository conventions, but responsibilities MUST remain separated.

No monolithic `streamd.rs`.

---

## 10. Generic `StreamSource`

Every streamable source implements one common logical contract.

Conceptually:

```rust
trait StreamSource {
    fn id(&self) -> &str;
    fn capabilities(&self) -> SourceCapabilities;

    async fn start(&mut self) -> Result<()>;
    async fn stop(&mut self) -> Result<()>;

    async fn apply_display_target(&mut self, target: DisplayTarget) -> Result<()>;
    async fn handle_input(&mut self, event: InputEvent) -> Result<()>;
    async fn handle_clipboard(&mut self, event: ClipboardEvent) -> Result<()>;
}
```

Media should preferably be exposed through bounded event/channel/source abstractions rather than requiring literal methods returning complete frames.

The final concrete Rust API may differ.

---

## 11. `SourceCapabilities`

Capabilities MUST be explicitly negotiated.

At minimum:

```text
video
audioOut
audioIn
keyboard
pointerAbsolute
pointerRelative
cursorMetadata
dynamicResize
clipboard
multiMonitor
```

Optional future capabilities may include:

```text
fileTransfer
touch
pen
gamepad
HDR
highRefreshRate
```

The browser and OSPortal MUST use capabilities rather than source-type assumptions.

---

## 12. `RemoteStreamSession`

Each active remote stream is represented by:

```text
RemoteStreamSession
```

It owns:

- session ID;
- source;
- source capabilities;
- WebRTC transport;
- signaling connection;
- DataChannels;
- stats;
- lifecycle state;
- negotiated codecs;
- display target;
- permission/capability mask.

Suggested state machine:

```text
creating
connecting-source
ready
negotiating
connected
reconnecting
closing
closed
failed
```

All transitions MUST be event-driven.

---

## 13. Multi-Session

`appmage-streamd` MUST support multiple concurrent sessions.

Example:

```text
appmage-streamd
├── shadow session A
├── private session B
├── SPICE VM C
└── SPICE VM D
```

One stream MUST NOT block another.

The implementation MUST avoid global locks around media processing.

---

# Part III — WebRTC Transport

## 14. WebRTC Is the Canonical Remote Transport

All remote streaming uses WebRTC.

WebRTC provides:

- browser-native media;
- low latency;
- ICE;
- direct peer-to-peer paths where possible;
- TURN fallback;
- DTLS-SRTP;
- congestion control;
- audio/video;
- bidirectional audio;
- DataChannels.

No alternative production transport is introduced for `/try`, VMs, or window streaming.

---

## 15. Reuse Existing OSPortal Signaling

`appmage-streamd` MUST connect to the existing worker signaling endpoint used by the current media worker.

The existing flow remains:

```text
Browser
   │
   │ /remote/session/:sessionId
   ▼
OSPortal AgentGateway
   ▲
   │ /agent/remote-worker/:sessionId
   │
appmage-streamd
```

Preserve existing:

- `worker-ready`;
- `offer`;
- `answer`;
- `ice-candidate`;
- `display-target`;
- disconnect signaling.

Protocol changes MUST be versioned and backward compatible.

---

The worker sends a WebSocket ping every 20 seconds. The relay's public address is behind a proxy that cuts a connection
after about 125 seconds of silence, and a session says nothing on this connection while its video runs directly between
the two computers.

### A shared screen that nobody watches

The computer closes a shared screen that nobody has watched for ten minutes, by itself and also without a connection to
the portal. A phone that is gone cannot close its session, and a screen must not stay shared because of that.

- **Watching** means that a viewer's connection is up, however quiet the screen is. The relay's word that a browser went
  only casts doubt on it, because the picture may take another way than the browser's line to the relay. A doubted
  viewer is there while something comes from it, and the ten minutes run from its last sign. Coming back within the ten minutes
  continues the session; a reconnect request starts them anew.
- **The time counts across restarts of the worker.** It is kept in the session's folder (`viewer-seen`, or the
  descriptor before the first viewer). `appmage-remote-sessionctl` asks at every start, so a worker that keeps failing
  does not keep a session open either.
- **Setting the clock changes nothing** for a running worker: it counts by the time since the computer started and
  corrects the note. After the computer slept, a viewer has at least one minute to come back.
- **The end is Root1's normal close** (`RemoteSessionClose`), so that the units, the folder, the entry in the list and
  the sign go together. The worker ends with status 2, and its unit's `ExecStopPost` has the session closed. If that
  fails six times, the session stays listed with its sign.
- **A private desktop never ends for this:** it holds a person's open programs. A touchpad session ends after two minutes
  ([Remote Desktop Architecture](supernet/remote-desktop-architecture.md)).

### The sign on the computer

While a remote session shows a person's desktop, that desktop's panel shows it, whoever opened the session: an eye while
somebody watches, a cast icon otherwise. When it is not known whether somebody watches, the words say that the session
is open, never that nobody is watching. The button opens a question with the time the session started and ends it.
Root1 decides which sessions these are (`RemoteSessionsHere`: the account that the root-owned descriptor names) and lets
that person end them without a password. The lock screen shows the same words without a button.
The login screen may read, before anybody has signed in, only that a session shows it and whether that session can also
control it (`RemoteSignRpc.getLoginSign`, `remote-login-sign-changed`: `{showing, kind}`). A person must be able to see
that somebody may be watching before they type a password; no id, link, name, account or address goes out, and there is
no button. When the answer is not known, the page keeps what it showed and asks again every 5 seconds.
The session server looks every 5 seconds whether the sessions' folder has an entry, and asks Root1 only then.

The sign appears within seconds after a session opens (the session server looks every 5 seconds) and comes back by itself
after the shell was restarted. It does not depend on a panel. The viewer can choose any monitor, so every monitor has the
sign: a monitor whose own panels do not certainly show it (no panel, no status area, a panel that hides itself, a
full-screen window or an Experience over the whole monitor) shows the same sign in a small surface of its own at the top
edge, above every window (`RemoteSignSurfaces.js` decides, `RemoteSessionSign.js` is the panel's applet with a
label). It closes when the panel of that monitor shows the sign again. In doubt it is shown.
Each of these surfaces stays with its own monitor through a new scale, a replug and another main monitor
(`outputs.rs`, `moves_to`). The compositor keeps them above every other surface, also after a click on an Experience, and
below the lock screen (`wayfire-remote`, `sign-layer.hpp`). It does this only for a layer surface of the shell's own
process, whatever a program calls its window. While the session is locked these surfaces take no input,
also when the lock program is away for a moment (`under-lock.hpp`). `scripts/test/multi-monitor/signs.py` checks all of it.

A session's folder is what keeps the sign, so Root1 removes it only when the session's programs have really ended: it
asks them to stop, ends them by force after 8 seconds (a private desktop after 30), and reads from systemd and the
control groups that nothing is left. If even force fails, the session stays listed, its sign stays, and the log says so. The same holds while logind
gives no clear answer about the session's login; that logind does not know it is a clear answer. The portal is told that
such a session could not be closed.
A folder whose programs have all ended by themselves shows no sign; a reconnect starts them, and the sign, again.

**Limit:** the sign is not protected against other programs of the same account. An ordinary program that runs in the
person's own session could draw over the sign or imitate it. An installed app cannot cover it with its windows. Later
the compositor will give only the system's own shell the right to place surfaces above windows; until then the sign tells
about remote sessions, but it is no proof against a harmful program that already runs in the account.

Whether somebody watches comes from the status line of the worker's unit (`link=connected|retrying|refused viewer=yes|no`),
which Root1 reads. It accepts exactly these words; without them it is not known. Any process of the unit can write the
line, so it is for showing only and never decides anything.

## 16. STUN / TURN

Reuse the current OSPortal ICE infrastructure.

Preferred connection:

```text
browser ↔ appmage-streamd
```

directly through ICE.

If direct connectivity fails:

```text
browser ↔ TURN ↔ appmage-streamd
```

No media should transit OSPortal application servers unless TURN is required.

OSPortal remains signaling/control, not a mandatory media relay.

---

## 17. Media Layout

Outgoing:

```text
video source
   ↓
video encoder
   ↓
WebRTC video track

audio source
   ↓
Opus
   ↓
WebRTC audio track
```

Incoming:

```text
browser microphone
   ↓
WebRTC audio track
   ↓
source-specific AudioIn backend
```

Input:

```text
browser DataChannels
   ↓
source-specific input backend
```

---

## 18. Video Queue Policy

All realtime video queues MUST be bounded.

The invariant is:

> stale video frames are less valuable than current frames.

Therefore if downstream cannot keep up:

```text
drop stale frames
```

NOT:

```text
queue frames and increase latency
```

At most a small bounded number of frames may be in flight.

Prefer latest-frame semantics.

---

## 19. Audio Queue Policy

Audio continuity is more important than video frame completeness.

Audio queues MUST still be bounded, but the system should preserve continuous low-latency audio rather than aggressively dropping samples.

A/V timestamps MUST remain monotonic and synchronized.

---

## 20. Codec Baseline

Initial mandatory codec support:

```text
Video: VP8
Audio: Opus
```

These preserve compatibility with the current OSPortal remote client.

Future encoder selection may support:

```text
H.264
VP9
AV1
```

based on actual browser and hardware capability.

---

## 21. Encoder Selection

Implement:

```text
EncoderSelector
```

It MAY choose among:

- VA-API;
- NVENC;
- V4L2;
- software encoder.

Hardware encode is an optimization, not a prerequisite for correct operation.

The service MUST automatically fall back to software encoding.

---

# Part IV — Existing Session Sources

## 22. `ShadowSessionSource`

A shadow source attaches to an already-running local AppMageOS graphical session.

### Video

```text
running Wayfire
   ↓
XDG ScreenCast portal
   ↓
restricted PipeWire stream
   ↓
appmagepipewiresrc / native replacement
   ↓
GStreamer
   ↓
WebRTC
```

### Audio output

```text
session default sink monitor
   ↓
PipeWire/Pulse compatibility
   ↓
Opus
   ↓
WebRTC
```

### Audio input

New Rust path:

```text
browser microphone
   ↓
WebRTC
   ↓
appmage-streamd
   ↓
bounded Opus decode/resample branch
   ↓
session-scoped PipeWire null sink monitor exposed as a remapped microphone source
   ↓
existing AppMageOS audio graph
```

Every incoming `webrtcbin` source pad must be linked. A source-specific consumer
gets first refusal; the common transport drains any remaining track through a
bounded leaky queue and `fakesink`. An unsupported or temporarily unavailable
microphone destination must degrade microphone input only and must never
propagate `NOT_LINKED` into the bundled RTP transport or stop video/input.

The stream daemon MUST NOT duplicate AppMageOS:

- echo cancellation;
- microphone arbitration;
- media ducking;
- call audio policy;
- wakeword handling;
- agent voice handling;
- avatar voice handling.

It only injects the remote microphone into the correct session graph.

### Input

Input is directed to the existing Wayfire session.

### Cursor

The shadow capture asks the ScreenCast portal for `cursor_mode` Embedded, so
the pointer and its shape (arrow, resize, text, busy) are painted into the
frames. Hidden mode is not used: physical GPUs run a hardware cursor plane
(`appmage-compositor-prepare`, capture-backend spec "Cursor"), which never
reaches a capture, so a hidden-mode remote desktop on real hardware had no
cursor at all (test laptop, 2026-12-15); only software-cursor VMs showed one. With
Embedded, wlroots locks software cursors on the output while the capture runs.
xdg-desktop-portal-wlr offers Hidden and Embedded only (`AvailableCursorModes`
= 3), so there is no metadata path and the source advertises `cursor: false`.
The viewer's local pointer marker is a latency aid drawn over the video, not a
replacement for the remote cursor.

### Resize

Shadow mode MUST NOT alter the physical monitor resolution.

Resize changes encoder target/scaling only.

---

## 23. `PrivateSessionSource`

A private session represents an independent headless user session.

High-level lifecycle remains owned by the existing remote-session control plane.

`appmage-streamd` only streams the session.

### Pre-login

Preserve the existing behavior:

- browser connects before Linux authentication;
- remote login UI is rendered client-side;
- credential payload travels only over the encrypted WebRTC auth DataChannel;
- credentials are relayed locally to the existing PAM/session supervisor;
- credentials never pass through OSPortal application services.

### Post-login

Once the private Wayfire session exists:

```text
headless Wayfire
   ↓
portal / PipeWire
   ↓
appmage-streamd
   ↓
WebRTC
```

Input targets the private Wayland display.

Microphone targets that private session's PipeWire graph.

### Resize

Private sessions MAY resize their headless output.

The resize mechanism remains a session/source responsibility rather than a WebRTC responsibility.

---

# Part V — SPICE VM Streaming

## 24. `SpiceVmSource`

`SpiceVmSource` directly connects to the QEMU/Incus SPICE Unix socket.

No native viewer window is created.

No Wayfire capture is required.

No MJPEG is used.

No WebKit intermediary is used.

Pipeline:

```text
QEMU / Incus VM
        │
        ▼
      SPICE
        │
        ├── DisplayChannel
        ├── PlaybackChannel
        ├── RecordChannel
        ├── InputsChannel
        └── CursorChannel
                │
                ▼
          SpiceVmSource
                │
                ▼
        RemoteStreamSession
                │
                ▼
          WebRtcTransport
                │
                ▼
             Browser
```

---

## 25. SPICE Video

Baseline path:

```text
SPICE DisplayChannel
        ↓
primary framebuffer
        ↓
damage/invalidate callbacks
        ↓
bounded reusable frame buffers
        ↓
GStreamer appsrc
        ↓
encoder
        ↓
WebRTC
```

The service MUST NOT continuously push unchanged frames merely because a configured framerate is 30 or 60 FPS.

SPICE invalidation/damage events MUST drive frame production.

Damage may be coalesced to a maximum configured framerate.

---

## 26. SPICE Frame Lifetime

Never hand an asynchronously mutable SPICE framebuffer directly to an encoder without a valid ownership/lifetime strategy.

Initial implementation SHOULD use a small bounded reusable buffer pool.

Avoid per-frame heap allocation of full-resolution buffers.

---

## 27. SPICE DMA-BUF Path

Future/optimized path:

```text
SPICE GL scanout
        ↓
DMA-BUF
        ↓
GStreamer DMABUF buffer
        ↓
hardware encoder
        ↓
WebRTC
```

This SHOULD be implemented only after the baseline framebuffer path is correct.

Requirements include correct handling of:

- file descriptor ownership;
- stride;
- format;
- modifier;
- synchronization;
- dimensions;
- buffer lifetime.

Zero-copy MUST be measured and proven rather than assumed.

---

## 28. SPICE Audio Out

```text
VM audio
   ↓
SPICE PlaybackChannel
   ↓
PCM
   ↓
GStreamer
   ↓
Opus
   ↓
WebRTC
   ↓
browser
```

Do not route VM audio through host PipeWire merely to recapture it.

---

## 29. SPICE Microphone In

```text
browser microphone
   ↓
WebRTC audio
   ↓
decode/resample
   ↓
SPICE RecordChannel
   ↓
VM microphone
```

The guest then handles microphone/audio behavior through its normal audio stack.

For AppMageOS guests, existing guest-side:

- AEC;
- voice mode;
- VoIP;
- microphone tracking;
- wakeword;
- media ducking;
- avatar voice integration

remain unchanged.

---

## 30. SPICE Input

Browser input MUST go directly to SPICE.

```text
browser
   ↓
DataChannels
   ↓
SpiceInputBackend
   ↓
SPICE InputsChannel
   ↓
VM
```

Do not route remote VM input through:

```text
host Wayfire
→ viewer window
→ SPICE
```

---

## 31. SPICE Cursor

SPICE cursor data MUST be handled explicitly.

Preferred architecture:

```text
CursorChannel
   ↓
cursor shape + hotspot + visibility + position
   ↓
DataChannel / lightweight metadata
   ↓
browser cursor overlay
```

Benefits:

- lower perceived cursor latency;
- cursor movement does not force video re-encode;
- correct remote pointer behavior.

A composited cursor may remain a fallback.

---

## 32. SPICE Resize

Browser sends `display-target`.

`SpiceVmSource` attempts guest display resize where supported.

If dynamic guest resize is unavailable:

- keep stream connected;
- scale/letterbox appropriately;
- preserve correct input-coordinate mapping.

No resize failure should destroy the stream.

---

# Part VI — Input Protocol

## 33. Preserve Existing DataChannels

Preserve the current split.

### `appmage-pointer`

High-rate pointer motion:

```text
unordered
maxRetransmits = 0
```

Stale pointer positions are disposable.

### `appmage-input`

Reliable ordered events:

- key down/up;
- mouse buttons;
- wheel;
- control messages;
- focus state.

### `appmage-clipboard`

Reliable ordered clipboard events.

### `appmage-auth`

Reliable ordered private-session authentication exchange.

---

## 34. Input Compatibility

Existing browser message schemas SHOULD remain unchanged wherever possible.

Source backends translate those generic messages into:

```text
Wayland virtual input
```

or:

```text
SPICE InputsChannel
```

The browser should not need source-specific input code.

---

## 35. Input Acknowledgement

Preserve input acknowledgement telemetry.

The service SHOULD continue returning:

```text
inputSequence
clientSentAt
```

so the browser can measure realtime input RTT.

---

# Part VII — Audio

## 36. Bidirectional Audio Is First-Class

Every source advertises:

```text
audioOut
audioIn
```

independently.

The WebRTC layer does not assume every source supports both.

---

## 37. Desktop Audio Out

Reuse/port existing session-monitor capture behavior.

Prefer native PipeWire integration where practical, but preserve current behavior first.

Do not regress:

- low-delay Opus;
- stereo;
- session-specific audio;
- browser autoplay behavior.

---

## 38. Desktop Microphone In

The current Python media worker does not fully implement browser microphone forwarding.

The Rust engine MUST add this capability.

The target path is:

```text
browser getUserMedia()
   ↓
WebRTC incoming audio track
   ↓
appmage-streamd
   ↓
PipeWire virtual source / remote microphone node
   ↓
target AppMageOS session
```

This node must integrate with the existing AppMageOS audio policy rather than bypass it.

---

## 38A. Trial VM reboot and terminal-state classification

An in-guest reboot is recoverable. Incus/QEMU remains running while spice-gtk
destroys and recreates display, input, playback and record channel objects.
`SpiceVmSource` must release a retained channel only when the corresponding
`channel-destroy` pointer matches its current generation, then accept the
replacement `channel-new` objects without renegotiating the browser WebRTC peer.

Trial VMs must not use the Incus `ephemeral` flag. Incus deletes an ephemeral
instance whenever it stops, and the stop phase observed during an in-guest
reboot can therefore destroy the VM before its restart. Trial VMs are ordinary
non-ephemeral instances whose deletion is exclusively owned by the centralized,
idempotent OSPortal lifecycle reconciler.

The OSPortal try-pool service owns terminal policy in one reconciliation path.
For each online host it obtains one authoritative instance inventory and applies
these rules:

- `running`, `started` or `ready`: preserve the trial and clear a prior unhealthy observation;
- inventory/agent failure: preserve the trial because state is unknown;
- `missing`, `stopped` or an error state: record the first observation and only
  terminate after the configured VM-failure grace period remains exceeded.

This grace protects transient agent/component-state races. It does not replace
the separate browser reconnect grace, lease expiry or idempotent cleanup policy.
Poweroff/crash cleanup is not complete until infrastructure absence has been
verified; a database terminal flag alone is insufficient evidence.

# Part VIII — Clipboard

## 39. Clipboard

The existing protocol is retained.

The Rust implementation SHOULD replace polling-based clipboard monitoring with event-driven Wayland data-control integration.

No periodic `wl-paste` polling.

Clipboard size and permissions MUST remain bounded.

---

# Part IX — OSPortal Integration

## 40. Existing Browser Client Is Canonical

Do not add another test client.

Extend/refactor the current OSPortal remote client into a source-capability-aware client.

Conceptually:

```text
RemoteStreamClient
```

The client should handle:

- desktop;
- private session;
- shadow session;
- VM;
- future individual application.

Different screens may wrap it with different UX, but the WebRTC/control implementation remains one code path.

---

## 41. Existing Signaling Is Canonical

Do not add:

- local HTTP server;
- embedded WebSocket signaling server;
- VM-specific signaling server;
- `/try` signaling server.

`appmage-streamd` connects to the same OSPortal worker signaling infrastructure as the current media worker.

---

## 42. Authentication

OSPortal remains the authority for public/browser remote-session authorization.

Reuse the existing concepts:

- browser session token;
- worker signaling token/JWT;
- short-lived TURN credentials;
- session ID;
- server-side source authorization.

`appmage-streamd` MUST NOT implement a second user-account authentication system.

---

## 43. Worker Authorization

The daemon receives only an already-authorized stream descriptor from the trusted machine-side control plane.

A browser MUST NOT be allowed to specify:

- local Wayland display;
- local PipeWire node;
- filesystem SPICE socket;
- arbitrary process/window;
- arbitrary source path.

Those are resolved and authorized above the media plane.

---

# Part X — `/try` Integration

## 44. `/try` Is Orchestration, Not Streaming

`/try` infrastructure is a separate control-plane feature.

It manages:

- host-node registry;
- host health;
- capacity;
- VM pools;
- VM creation;
- VM reset;
- warm instances;
- image/channel selection;
- session TTL;
- trial rate limiting;
- abuse controls;
- cleanup;
- VM destruction/recycling.

None of those responsibilities enter `appmage-streamd`.

---

## 45. `/try` Host Node Model

A `/try` streaming host is conceptually:

```text
Try Host Node
├── Incus/QEMU
├── VM pool
├── VM lifecycle manager
├── appmage-streamd
└── outbound access to OSPortal signaling
```

The host manager says:

```text
stream this authorized VM
```

and the streaming service does exactly that.

---

## 46. `/try` Flow

```text
user opens /try
      ↓
OSPortal /try control plane
      ↓
select host node
      ↓
allocate/reset VM
      ↓
create authorized remote-stream session
      ↓
host control plane starts/assigns SpiceVmSource
      ↓
appmage-streamd connects to existing OSPortal signaling
      ↓
browser receives short-lived trial stream token
      ↓
existing RemoteStreamClient connects
      ↓
WebRTC browser ↔ appmage-streamd
```

No `/try` code is required in the AppMageOS guest image.

The guest is a normal AppMageOS VM.

---

## 47. `/try` Ephemeral Authorization

Trial authorization MUST be:

- short-lived;
- scoped to one stream session;
- scoped to one VM/source;
- capability-scoped;
- revocable by the `/try` control plane.

Possible capabilities:

```text
view
audioOut
audioIn
keyboard
pointer
clipboard
```

OSPortal may issue this through the existing remote-session token model.

No separate trial signaling protocol is required.

---

# Part XI — Future Individual Window Streaming

## 48. `WayfireWindowSource`

After the generic compositor capture primitive is ready, implement:

```text
WayfireWindowSource
```

Target:

```text
Wayfire toplevel
   ↓
native capture / DMA-BUF
   ↓
appmage-streamd
   ↓
hardware/software encoder
   ↓
WebRTC
```

The source MUST plug into the same:

```text
RemoteStreamSession
WebRtcTransport
RemoteStreamClient
```

used by desktops and VMs.

---

## 49. Window Audio

Future individual-application audio SHOULD capture only the application's PipeWire nodes when practical.

Do not capture the whole desktop sink when the requested source is one application.

This is future work and MUST NOT block the first streamd release.

---

## 50. Window Input

Input coordinates become relative to the streamed toplevel.

The future Wayfire capture/input primitive should provide a source-local input contract.

Again, no new WebRTC implementation.

---

# Part XII — Performance and Resource Rules

## 51. No Polling

Forbidden in realtime paths:

```text
while true + sleep
periodic screenshots
continuous framebuffer push when unchanged
clipboard polling
busy source-state checks
```

Allowed timers are only for:

- genuine timeouts;
- reconnect backoff;
- token expiry;
- periodic statistics;
- health deadlines.

---

## 52. Event-Driven Sources

Sources should wake only on meaningful events.

Examples:

```text
PipeWire buffer ready
SPICE display damage
SPICE audio packet
Wayland input event
GStreamer bus event
WebRTC event
signaling frame
```

---

## 53. Idle Efficiency

A static screen with no audio SHOULD require very little media work.

The daemon should retain the last frame and wait for source changes.

No frame production solely to maintain an arbitrary configured FPS.

---

## 54. Bounded Memory

All media queues and frame pools MUST have explicit maximum sizes.

A stalled peer MUST NOT create unbounded memory growth.

---

## 55. CPU Optimization Order

Optimize in this order:

1. remove polling;
2. eliminate redundant process hops;
3. bounded/reusable frame buffers;
4. damage-driven frame delivery;
5. remove unnecessary pixel conversion;
6. hardware encoder selection;
7. DMA-BUF zero-copy.

Do not prematurely make the DMA-BUF path a correctness dependency.

---

## 56. No Python in Final Media Hot Path

Once qualified, the default Rust path must have no Python in:

- frame capture;
- media queues;
- WebRTC;
- input routing;
- SPICE frame handling.

Python remains only as temporary fallback during migration.

---

# Part XIII — Rust Runtime Integration

## 57. Rust

Implement `appmage-streamd` in Rust.

Rationale:

- safe long-running service;
- strong ownership semantics;
- mature GStreamer bindings;
- WebRTC bindings;
- async networking;
- easier lifecycle management;
- easier session isolation;
- easier testing.

---

## 58. GLib + Tokio

SPICE and GStreamer use GLib/GObject semantics.

Do not arbitrarily move GLib objects across Tokio workers.

Use a deliberate runtime design.

Recommended:

```text
Tokio runtime
    │
    │ bounded commands/events
    ▼
GLib MainContext
    │
    ├── SPICE
    └── GStreamer callbacks where required
```

The exact threading model MUST be documented and tested.

No callback may block on slow network or encoding work.

---

# Part XIV — Migration from Python

## 59. Parallel Qualification

The existing Python implementation remains available.

Configuration:

```text
REMOTE_STREAM_ENGINE=python
REMOTE_STREAM_ENGINE=rust
```

or equivalent existing configuration mechanism.

Initial default:

```text
python
```

during development.

After parity:

```text
rust
```

in development builds.

After production qualification:

```text
rust
```

globally.

---

## 60. Do Not Delete Python Immediately

During qualification:

```text
Python implementation
    = rollback/reference path

Rust implementation
    = new candidate path
```

Once Rust passes all regression tests, the Python service MAY be disabled by default.

Deletion occurs only after extended validation.

---

## 61. Translation Principle

Port proven behavior rather than redesigning it unnecessarily.

Preserve:

- signaling schemas;
- browser DataChannels;
- pointer normalization;
- input acknowledgements;
- private-session auth behavior;
- OSPortal session tokens;
- TURN credentials;
- display-target behavior.

Improve only known technical weaknesses.

---

## 62. Known Existing Weaknesses to Fix

The Rust implementation SHOULD eliminate:

1. missing browser-microphone forwarding;
2. clipboard subprocess polling;
3. continuous SPICE prototype frame emission;
4. stale PipeWire-node cleanup issues;
5. unnecessary Python/Bun/C process fragmentation in the hot path;
6. unnecessary input socket serialization where direct integration is safe.

---

# Part XV — Test Plan

## 63. Stage 0 — Environment Audit

Before implementation, record:

- Rust version;
- GStreamer version;
- GStreamer WebRTC plugins;
- SPICE client library version;
- Rust SPICE binding compatibility;
- current PipeWire version;
- Wayfire version;
- available encoders;
- current OSPortal signaling environment;
- TURN configuration;
- current remote client version/protocol;
- nested VM SPICE socket location;
- actual SPICE channels exposed by the test VM.

No assumptions.

---

## 64. Stage 1 — Existing OSPortal Signaling Compatibility

New Rust worker MUST connect to the existing:

```text
/agent/remote-worker/:sessionId
```

flow.

Verify:

- worker authentication;
- `worker-ready`;
- browser offer;
- worker answer;
- ICE exchange;
- direct candidate;
- TURN fallback;
- browser disconnect;
- worker reconnect.

No source migration yet.

---

## 65. Stage 2 — Shadow Video

From the existing OSPortal client:

- request shadow session;
- receive desktop video;
- switch workspaces;
- move windows;
- play animation/video;
- confirm no freezing.

---

## 66. Stage 3 — Shadow Input

Verify:

- A–Z;
- numbers;
- Shift;
- Ctrl;
- Alt;
- Super where permitted;
- arrows;
- Enter;
- Escape;
- Backspace;
- function keys;
- mouse motion;
- mouse buttons;
- wheel;
- drag;
- modifier reconciliation;
- input RTT acknowledgements.

---

## 67. Stage 4 — Shadow Audio

Verify:

```text
session media
→ browser speakers
```

Test:

- music;
- browser audio;
- agent speech;
- notifications;
- VoIP/call audio if appropriate.

Do not change the guest/session audio policy.

---

## 68. Stage 5 — Remote Microphone

Verify:

```text
browser microphone
→ WebRTC
→ appmage-streamd
→ target PipeWire session
```

Then test actual AppMageOS consumers where practical:

- recorder;
- agent voice mode;
- VoIP;
- microphone activity indicators.

AEC and ducking remain AppMageOS audio-stack responsibilities.

---

## 69. Stage 6 — Private Pre-Login

Verify:

- browser receives pre-login state;
- `appmage-auth` DataChannel opens;
- credentials never travel through OSPortal application services;
- PAM authenticates locally;
- private session starts.

---

## 70. Stage 7 — Private Desktop

Verify:

- headless Wayfire video;
- audio;
- microphone;
- keyboard;
- mouse;
- resize;
- fullscreen;
- reconnect;
- logout back to login state.

---

## 71. Stage 8 — SPICE VM Video

Development topology:

```text
physical host laptop browser
       │
       │ OSPortal signaling + WebRTC
       ▼
AppMageOS development VM
       │
       │ appmage-streamd
       ▼
nested QEMU / Incus VM
       │
       └── SPICE
```

The physical host browser MUST see:

- UEFI;
- bootloader/UKI;
- Plymouth;
- greeter;
- desktop;
- desktop motion;
- video playback where practical.

No MJPEG.

No native viewer window.

---

## 72. Stage 9 — SPICE Input

Verify:

- keyboard;
- pointer absolute;
- pointer buttons;
- wheel;
- drag;
- pointer capture if required;
- resize coordinate mapping;
- cursor alignment.

Input goes directly through `SpiceInputsChannel`.

---

## 73. Stage 10 — SPICE Audio Out

Inside the nested VM:

- play system audio;
- play media.

Verify browser playback.

Measure latency and continuity.

---

## 74. Stage 11 — SPICE Microphone

From the physical host browser:

```text
host microphone
→ WebRTC
→ appmage-streamd
→ SPICE RecordChannel
→ nested VM
```

Verify the nested guest receives usable microphone audio.

For an AppMageOS nested guest, test a normal guest microphone consumer.

---

## 75. Stage 12 — SPICE Reboot

While browser remains connected:

```text
desktop
→ guest reboot
→ UEFI
→ Plymouth
→ greeter
→ desktop
```

The stream SHOULD survive if QEMU/SPICE remains available.

---

## 76. Stage 13 — QEMU Stop/Start

If the VM process disappears:

- source transitions cleanly to disconnected/failed;
- daemon does not crash;
- resources are released;
- higher-level orchestration may re-resolve/reconnect later.

---

## 77. Stage 14 — Resize

For shadow, private, and SPICE sources test:

- small browser;
- large browser;
- aspect-ratio changes;
- fullscreen;
- exit fullscreen;
- DPR changes if possible.

Verify:

- no pointer drift;
- no crash;
- source policy obeyed;
- no unnecessary WebRTC teardown.

---

## 78. Stage 15 — Reconnect

Test:

- browser refresh;
- temporary signaling loss;
- temporary ICE disruption;
- worker reconnect.

Session/source lifetimes must follow higher-level policy, not accidental socket lifetime.

---

## 79. Stage 16 — Multi-Session

At minimum test:

```text
one shadow session
+
one SPICE VM
```

simultaneously.

If resources permit:

```text
two SPICE VM streams
```

Verify isolation and stability.

---

## 80. Stage 17 — Stress Connect/Disconnect

Perform at least:

```text
20 repeated connections/disconnections
```

Verify:

- stable RSS;
- no leaked WebRTC peers;
- no leaked GStreamer pipelines;
- no leaked PipeWire streams;
- no leaked SPICE sessions;
- no orphan session state.

---

## 81. Stage 18 — Network Degradation

Where practical simulate:

- 50 ms latency;
- 100 ms latency;
- packet loss;
- constrained bandwidth.

Pass criteria:

- no unbounded queue;
- stale video dropped;
- audio remains usable;
- stream recovers.

---

## 82. Stage 19 — TURN

Force a relay candidate and prove operation through the mesh edge's TURN
(`appmage-mesh-network.md` §6.6; coturn is retired).

Do not qualify only on LAN/direct ICE.

---

## 83. Stage 20 — Long-Running Stability

Run a long-lived stream.

Record:

- RSS;
- CPU;
- queue depths;
- dropped frames;
- errors;
- reconnections.

No monotonic memory growth is acceptable.

---

# Part XVI — Performance Qualification

## 84. Required Measurements

Measure Python and Rust paths under equivalent conditions.

At minimum:

```text
idle CPU
static-screen CPU
active desktop CPU
SPICE desktop CPU
video playback CPU
RSS
bandwidth
FPS
input RTT
audio latency
video dropped frames
queue depth
```

Do not use estimates as pass results.

---

## 85. Idle Target

The architectural goal is near-idle behavior when:

- screen is unchanged;
- audio is silent;
- no input is occurring.

Exact CPU thresholds must be based on measured hardware and source type rather than assumed in the specification.

---

# Part XVII — Logging and Observability

## 86. Structured Logging

Use AppMageOS standard logging.

No ad-hoc production `println!()` logging.

Every log record SHOULD include where relevant:

```text
sessionId
sourceType
sourceId
peer state
stream state
```

Never log:

- passwords;
- browser tokens;
- worker JWTs;
- TURN credentials;
- auth DataChannel payloads.

---

## 87. Metrics

Expose internal session statistics sufficient for diagnostics:

```text
resolution
FPS
bitrate
codec
frames received
frames encoded
frames dropped
audio packets
RTT
packet loss
jitter
queue depth
ICE candidate type
source state
peer state
```

Browser `getStats()` remains useful and SHOULD continue to be surfaced by OSPortal.

---

# Part XVIII — Security

## 88. Trust Boundary

OSPortal and the machine control plane authorize what may be streamed.

`appmage-streamd` must not trust browser-supplied local resource identifiers.

---

## 89. Credentials

Private-session OS passwords MUST continue to travel only through the encrypted WebRTC auth DataChannel to the local session authentication mechanism.

They MUST NOT pass through:

- OSPortal RPC;
- OSPortal signaling payload logs;
- machine control commands;
- streamd logs.

---

## 90. `/try` Security

A trial token grants access only to:

- one trial session;
- one authorized VM source;
- a short time window;
- explicitly granted stream capabilities.

Termination of the trial MUST revoke the stream authorization.

---

# Part XIX — Systemd and Deployment

## 91. Service Model

The existing per-session systemd model may initially be reused to reduce migration risk.

The implementation MAY later consolidate concurrent sessions inside one persistent daemon instance where this improves efficiency without weakening isolation.

Do not force process consolidation before functional parity.

The key invariant is:

> one streaming architecture and one binary, not necessarily one process under every security context.

---

## 92. Build

`appmage-streamd` is built as part of AppMageOS.

Release systems MUST NOT fetch Cargo dependencies at runtime.

All runtime dependencies must be present in the immutable OS image or approved extension packaging.

---

# Part XX — Implementation Sequence

## 93. Phase 0 — Audit and Freeze Compatibility

- verify current protocol;
- verify signaling;
- verify systemd;
- verify OSPortal client;
- verify current shadow/private behavior;
- verify SPICE test VM.

---

## 94. Phase 1 — Rust Service Skeleton

Implement:

- daemon lifecycle;
- session manager;
- source trait;
- WebRTC transport abstraction;
- signaling client;
- capability model;
- structured logging.

No source migration yet.

---

## 95. Phase 2 — OSPortal Compatibility

Connect to existing worker signaling.

Prove WebRTC negotiation using an existing-compatible source/test pattern without adding a new webserver or browser client.

---

## 96. Phase 3 — Shadow Source Parity

Port current shadow:

- video;
- audio;
- input;
- resize;
- clipboard where feasible.

Keep Python fallback available.

---

## 97. Phase 4 — Bidirectional Desktop Audio

Add browser microphone injection into the existing AppMageOS PipeWire graph.

Verify real guest/session consumers.

---

## 98. Phase 5 — Private Session Parity

Port private-session streaming while preserving:

- PAM supervisor;
- auth DataChannel;
- headless Wayfire lifecycle;
- reconnect behavior.

---

## 99. Phase 6 — `SpiceVmSource`

Implement:

- SPICE session lifecycle;
- display;
- damage-driven video;
- audio out;
- audio in;
- input;
- cursor;
- resize.

Use CPU framebuffer baseline first.

---

## 100. Phase 7 — Multi-Session Qualification

Prove multiple concurrent source types.

---

## 101. Phase 8 — Rust Default in Development

Set development builds to use Rust by default.

Keep Python rollback.

---

## 102. Phase 9 — Performance Optimization

Apply:

- reusable buffers;
- reduced conversions;
- hardware encoder selection;
- DMA-BUF SPICE path where proven.

---

## 103. Phase 10 — `/try` Integration

Higher-level `/try` code:

- selects host;
- allocates VM;
- authorizes source;
- creates stream session;
- reuses OSPortal client/signaling.

No changes to guest image or generic streaming architecture are required.

---

## 104. Phase 11 — Wayfire Window Source

After compositor capture primitive is available:

- implement `WayfireWindowSource`;
- reuse same stream transport;
- reuse same OSPortal client.

---

## 105. Phase 12 — Python Retirement

Only after prolonged production qualification:

- disable Python permanently;
- remove obsolete Python worker;
- remove obsolete Bun wrapper;
- remove obsolete separate input daemon if fully superseded;
- remove obsolete SPICE prototype bridge.

---

# Part XXI — Acceptance Criteria

## 106. Architecture

Implementation is accepted only if:

- there is one generic stream source model;
- there is one WebRTC transport implementation;
- OSPortal signaling is reused;
- OSPortal browser client is reused;
- `/try` does not introduce a second streaming system;
- `/try` code is absent from streamd;
- SPICE code is isolated to its source adapter;
- desktop code is isolated to desktop/session source adapters;
- media queues are bounded;
- no lifecycle polling exists;
- Python remains rollback-capable during qualification.

---

## 107. Shadow Session

Must pass:

- video;
- audio out;
- audio in;
- keyboard;
- pointer;
- resize behavior;
- fullscreen;
- reconnect;
- clipboard if supported.

---

## 108. Private Session

Must pass:

- pre-login;
- auth DataChannel;
- PAM;
- desktop transition;
- video;
- audio;
- microphone;
- input;
- resize;
- reconnect;
- logout/re-login.

---

## 109. SPICE VM

From the physical development host browser through OSPortal:

- see UEFI;
- see boot;
- see Plymouth;
- see greeter;
- see desktop;
- hear VM;
- send microphone into VM;
- type;
- use pointer;
- use wheel;
- drag;
- see correct cursor;
- resize;
- fullscreen;
- reconnect;
- survive guest reboot.

No MJPEG.

No viewer window.

No Wayfire hop.

---

## 110. Efficiency

Must demonstrate:

- static screen does not continuously produce frames unnecessarily;
- queues remain bounded under load;
- CPU use is lower than or competitive with current Python path;
- memory remains stable;
- one session cannot starve another;
- no event-loop/media-thread starvation.

---

# Part XXII — Future End State

The intended mature AppMageOS remote architecture is:

```text
                       OSPortal
          identity / authorization / orchestration
                          │
                      signaling
                          │
                          ▼
                  appmage-streamd
                          │
                one WebRTC engine
                          │
        ┌─────────────────┼─────────────────┐
        │                 │                 │
        ▼                 ▼                 ▼
     Desktop           Window             VM
       │                 │                 │
 Shadow/Private       Wayfire            SPICE
       │                                   │
       └──────────── future sources ───────┘
```

And:

```text
/try
```

is simply a higher-level VM allocation and authorization workflow using that same remote streaming system.

No trial-specific media daemon.

No trial-specific browser viewer.

No trial-specific signaling server.

No trial-specific guest image modifications.

---

# 111. Final Decision

AppMageOS standardizes on:

> **`appmage-streamd`: a generic, source-driven, low-latency WebRTC streaming engine integrated with the existing OSPortal control plane and browser client.**

SPICE VM streaming is a first-class source.

Shadow and private remote sessions converge on the same engine.

Individual Wayland-window streaming joins later through the same source contract.

`/try` remains a separate orchestration layer and consumes this infrastructure without contaminating it.


## Streaming latency, volume, and thread ownership contracts

Raw video may discard stale frames before encoding. Encoded frames and RTP
packets must not pass through leaky queues: dropping reference frames or H.264
fragments locally can prevent decoding until a subsequent keyframe. The video
transport queue is bounded to 100 ms and applies backpressure to the raw-frame
queue. SPICE appsrc queues are explicitly bounded, use pipeline running-time
timestamps, and skip overdue pump ticks. Display damage is coalesced at 30 FPS;
unchanged SPICE and PipeWire screens send only a one-second heartbeat. PipeWire
damage still wakes capture immediately; the heartbeat must never synthesize a
continuous duplicate-frame stream.

The modern VA H.264 path uses `vapostproc` for color conversion and scaling into
NV12 VA memory. Live resizing preserves the caps memory features and format.
This avoids CPU scaling/conversion but does not claim end-to-end zero-copy:
PipeWire capture and SPICE framebuffer acquisition currently copy source pixels.
All sources use the shared encoder policy, including explicit software choices.
OpenH264 live bitrate updates use bits/second; VA and NVENC use kilobits/second.

WebRTC DataChannels are registered on the same GLib context that sends replies.
The callback that announces a channel can run on a WebRTC worker, so registering
into its thread-local map loses authentication responses and input acknowledgments.
The runtime-plugin integration regression must run on a dev instance with
`webrtcbin`, in addition to the Docker unit suite.

Shadow capture (also used after private login) records a named sink monitor.
Monitor audio normally precedes sink volume adjustment. A per-stream `volume`
element follows the captured sink's volume and mute through `pactl subscribe`;
queries are asynchronous, bounded, and event-driven. PulseAudio channel volume
values use a cubic mapping to linear gain. Sinks declaring
`monitor.channel-volumes=true` already apply that adjustment and must not be
attenuated twice. Missing volume state mutes outgoing audio until it recovers.
Stopping capture cancels the subscription process. This controls transmitted audio,
not the receiving machine's global speaker volume.

References: [GStreamer queue](https://gstreamer.freedesktop.org/documentation/coreelements/queue.html),
[GStreamer appsrc](https://gstreamer.freedesktop.org/documentation/app/appsrc.html),
[PipeWire monitor volume](https://docs.pipewire.org/page_man_pipewire-props_7.html).

Qualification remains open: hardware/software playback, private login
handoff, SPICE guest input/audio, and receiver latency must be exercised live;
unit tests alone do not establish end-to-end streaming performance.
