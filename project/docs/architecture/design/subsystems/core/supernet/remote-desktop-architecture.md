---
title: Remote Desktop Architecture
description: AppMage-native WebRTC, PipeWire, and Wayfire remote desktop architecture for local shadowing and multi-user virtual sessions.
status: active
author: architecture-team
date: 2026-07-13
guide: architecture
version: 0.3.0
last_updated: 2026-12-26
maturity: concept
---

# Remote Desktop Architecture

## Decision

AppMageOS remote desktop is a first-class display target. The target
architecture is an AppMage-native WebRTC media plane
backed by Wayfire/wlroots sessions, PipeWire media routing, and standard
Wayland remote-control concepts.

Compatibility remote-desktop bridges are not part of the implementation
foundation because they do not faithfully run the AppMageOS wlroots/layer-shell
desktop.

## Goals

- Show the real AppMageOS desktop locally and remotely.
- Support local shadow sessions and independent multi-user remote sessions.
- Adapt resolution and interaction model dynamically to browser viewport,
  fullscreen state, mobile orientation, and touch input.
- Carry video, desktop audio, microphone input, clipboard, and input events.
- Forward physical keyboard codes and explicit press/release state. The browser
  client reconciles modifiers before dependent keys and releases all held input
  on focus loss. Fullscreen requests the Keyboard Lock API; host-reserved keys
  that the browser or operating system withholds remain available through the
  explicit special-key controls.
- Avoid open inbound public-network ports; control and signaling remain
  outbound through OSPortalAgentManager. This path does not require Supernet.
- Isolate sessions so one broken media pipeline cannot crash the desktop core,
  OSPortal agent, or another user's remote session.

## Non-Goals

- Do not build a video codec, jitter buffer, congestion controller, or NAT
  traversal stack from scratch. WebRTC owns those concerns.
- Do not bind AppMageOS remote desktop to GNOME/Mutter/GDM. GNOME Remote
  Desktop is mature, but its remote-login model is compositor-specific.
- Do not make the Bun user-session server a root process.
- Do not run high-rate media processing in Bun.

## Research Basis

- XDG RemoteDesktop portal defines permissioned remote input, clipboard, and
  pairing with ScreenCast streams:
  <https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html>
- XDG ScreenCast portal exposes selected desktop content as PipeWire streams:
  <https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html>
- PipeWire portal access control is the standard mechanism for permissioned
  multimedia graph access:
  <https://pipewire.pages.freedesktop.org/pipewire/page_portal.html>
- `wayvnc` validates the wlroots approach: it attaches to wlroots sessions,
  creates virtual input devices, and supports headless sessions, but it is VNC
  and does not provide audio:
  <https://github.com/any1/wayvnc>
- `xdg-desktop-portal-wlr` currently implements Screenshot and ScreenCast, not
  a complete RemoteDesktop input stack:
  <https://github.com/emersion/xdg-desktop-portal-wlr>
- GNOME 46 introduced remote login and GNOME 47 added persistent remote
  login sessions, demonstrating that independent Wayland remote login is a
  valid model, but GNOME's implementation is Mutter/GDM-specific:
  <https://release.gnome.org/46/> and <https://release.gnome.org/47/>

## High-Level Architecture

```
Browser / OSPortal Remote Display
  - WebRTC video/audio playback
  - microphone capture
  - keyboard/pointer/touch/clipboard data channels
        |
        | HTTPS/WSS RPC + WebRTC SDP/ICE signaling
        v
OSPortal + OSPortalAgentManager
  - user authorization
  - session records and reconnect tokens
  - signaling relay
  - machine policy
        |
        | persistent outbound agent control channel
        v
AppMageOS user-session-server (Bun, unprivileged control plane)
  - RemoteSessionService RPC facade
  - validates local user/session policy
  - calls typed rootd methods for privileged lifecycle
        |
        | system D-Bus, typed methods, polkit/root-owned policy
        v
appmage-dbus-server (root-owned core mechanism)
  - creates/closes remote seats and session units
  - owns virtual output/input device privileges
  - starts systemd-supervised per-session media workers
        |
        | systemd units + per-user runtime environment
        v
Wayfire + AppMageOS shell session
  - local physical session, or remote headless session
  - PipeWire graph for video/audio
  - appmage-remote-sessiond media worker
```

## Portal Event And Refresh Contract

OSPortal machine heartbeats are state notifications, not polling triggers. The
registry emits one subscription-scoped `machine-status-changed` event with the
updated machine projection. Client components must observe these rules:

- A component retains one named handler per transport event. Registering an
  anonymous handler from a render method is prohibited.
- Route-scoped handlers are registered by `onShow`, removed by `onHide`, and
  removed again by `destroy` as an idempotent final cleanup.
- Machine list and detail views apply the machine projection carried by the
  event. They do not issue a follow-up `MachineRpc.get` or `MachineRpc.list`
  for every heartbeat.
- Views that genuinely need an aggregate refresh coalesce notifications while
  one RPC is in flight. A slow request must never create parallel refreshes.
- Rendering is transport-side-effect free. A render may replace DOM and bind
  DOM-local controls, but it may not add socket, timer, observer, or global
  document listeners.

This contract prevents a render/listener feedback loop from multiplying fleet
queries. Regression tests in OSPortal verify handler retention, cleanup, render
purity, and in-flight refresh coalescing. Operational validation should compare
OSPortal and MongoDB CPU plus MongoDB query counters across at least two
heartbeat intervals before a remote-client change is accepted.

## Process Boundary

`RemoteSessionService` belongs to the AppMageOS core control plane, but it must
not run the entire Bun server as root. Root authority stays in `appmage-dbus-server`,
which already owns typed privileged operations over system D-Bus and polkit.

The split is:

| Component | Privilege | Lifetime | Responsibility |
|---|---:|---|---|
| `RemoteSessionService` | user | user-session-server lifetime | RPC facade, policy validation, session state projection |
| `appmage-session-agent` | target user | systemd user-manager lifetime | holds short-lived desktop elevation grants and brokers allowlisted privileged requests |
| `appmage-dbus-server` `RemoteSession.*` methods | root | boot | create/close sessions, systemd units, device privileges, audit |
| `appmage-remote-sessiond` | target user plus limited caps | one process per remote session | PipeWire/WebRTC/input realtime media plane |
| OSPortalAgentManager | portal host user | portal runtime | signaling relay, session registry, machine command dispatch |

### Sessions outlive their control processes (2026-12-04)

A live session belongs to its media worker (`appmage-remote-media@<id>`), not to
the process that created it. Stopping or restarting `appmage-machine-agent`
(an update, `just sync`, a crash) or the user-session-server does not close
sessions: `RemoteSessionService.destroy()` only logs how many it leaves, the
agent's registry under `/run/appmage/machine-agent/remote-session-registry`
survives because the unit sets `RuntimeDirectoryPreserve=yes`, and the next
instance adopts the sessions from it. Ending a session is always explicit
(`closeSession`: the viewer, OSPortal, detach). Before this, every agent restart
closed every session and wiped the registry, so a viewer could never rejoin.

The signaling relay (OSPortalAgentManager `AgentGatewayService`) reports a
worker or browser leaving only when the socket that closed is the current one
for that session. A restarted worker connects before its predecessor's close
is seen; reporting that stale close made the browser reconnect, which restarted
the live worker, in a loop every ~5 s until systemd's start limit ended the
session.

A reconnect restarts the session's media worker: each browser peer needs its
own `webrtcbin`. Answering a new peer on the old one produced an answer without
viable candidates (the viewer hung in `negotiating-media`), and rebuilding the
whole pipeline in-process does not work either: in one process the second
`appmagepipewiresrc` times out negotiating ("Portal PipeWire stream did not
negotiate") and the second `pulsesrc` cannot connect, even with a fresh portal
ScreenCast session (measured 2026-12-04). `appmage-streamd` therefore exits
(status 75, systemd restarts it) if a different peer's offer — a different DTLS
fingerprint — ever reaches a worker that served another; a renegotiation on the
same peer, such as turning the microphone on, keeps it.

Rejoin plumbing is in place for the follow-up that swaps only `webrtcbin` while
capture and encoders keep running: the manager can send `rejoin: true`
(`REJOIN_RUNNING_WORKER`, off), Root1 then keeps a running worker
(`media-rejoined`) except a pre-login private one, and the reconnect hands Root1
a fresh signaling token for the descriptor either way.

Worker signaling tokens last 7 days (browser tokens stay at 10 minutes): a
worker reconnects to the relay with the token it was started with, and a
10-minute token locked every session older than that out after any relay
interruption. The media unit restarts with growing delays (1 s up to 30 s,
`RestartSteps=6`) and has no start limit, because a lost relay never ends a
session. Someone closes it, or nobody watches it for too long (see
[A shared screen that nobody watches](../appmageos-unified-remote-streaming-architecture.md#a-shared-screen-that-nobody-watches)).

AgentManager keeps sessions in memory only. When a machine agent connects, the
manager asks it for its live sessions (`get-status` → `remoteSessions`) and
adopts them. Its session list names the machines it has synced since their
agents connected (`syncedMachineIds`), and OSPortal treats a session as stale
only on such a machine. Before this, any AgentManager restart made OSPortal
close every live session as `agent-manager-state-lost`.

The viewer runs one reconnect at a time and backs off (0, 1, 2, 4, 8, then
every 15 s) until a connection succeeds; it keeps the video element hidden
until the first frame arrives.

The desktop learns the agent's OSPortal link from
`/run/appmage/machine-agent/connected`; `OSSupernet` checks it every 3 s and
emits `pro-status-changed` on a change, and the quick menu's OSPortal detail
fetches fresh status when it opens.

The image-build gate requires `appmage-remote-sessiond`,
`appmage-remote-sessionctl`, and `appmage-remote-login-session.py` to retain
executable modes. A presence-only check is insufficient: systemd reports
`203/EXEC`, and both shadow and private sessions remain at “waiting for remote
server,” when any of these modes are stripped during a rebuild.

## Shadow And Private Login Semantics

The two session modes have deliberately different authorization contracts:

- `shadow` requires an explicit subscription-scoped portal-user to Linux-user
  assignment. It attaches to that user's already active Wayland session.
  The request names that one user; without a name it is refused. The computer reads who is
  signed in at its own screen (logind, `seat0`) when it decides, and decides again at every
  start of the stream (`appmage_dbus_server/remote_state.py`, `shared_screen`):

  | At the screen | Request with `allowLoginScreen` | Without it |
  |---|---|---|
  | the named user | their desktop | their desktop |
  | nobody | the login screen | refused |
  | someone else | refused | refused |

  A refusal carries a code, and the viewer shows the words in its person's language:
  `SOMEONE_ELSE_AT_SCREEN`, `NOT_AT_SCREEN`, `NO_SCREEN` (nothing is running to share),
  `SCREEN_USER_REQUIRED` (no name in the request) and `SCREEN_UNKNOWN` (logind did not answer).

  A shared login screen becomes the named user's desktop when they sign in and this computer has their yes to the viewer
  ([shared login screen](../../../../specs/device-permissions.md#3-remote-desktop)); until then nothing is shown. When anyone else
  signs in, the session ends at once. A private remote desktop is not "at the screen".
- `virtual` authorizes access to the machine but carries no target Linux
  username in the OSPortal request. The streamed login surface accepts any
  regular local account, and Linux PAM remains the sole authority for that OS
  identity.
- Portal administrators can reach every machine in their subscription, but
  cannot bypass PAM, unlock a systemd-homed account, or select a private
  session identity without valid OS credentials.

Desktop privilege elevation follows the same identity boundary. Shadow mode
reuses the selected user's existing user-session server and per-user privilege
agent; the viewer receives no separate grant. A private desktop starts normal
user services only after its own PAM/logind login and uses that user's agent.
Portal authorization, WebRTC credentials, and remote-session control messages
never count as OS elevation. See
[Privilege Elevation and Root Execution](../../../../specs/privilege-elevation-and-root-execution.md).

Physical login remains owned by the boot `greetd` instance and
`/etc/pam.d/greetd`. Private login uses `/etc/pam.d/appmage-remote`; both paths
ultimately execute `/usr/local/bin/appmage-start-session`, so AppMage desktop
initialization has one maintained entry point.

Physical sessions continue through UWSM. Private sessions launch Wayfire
directly under their PAM/logind session and are supervised by
`appmage-remote-session@.service`. The launcher notes that Wayfire's process in the
runtime folder, and `appmage-log-out`, which every Log out runs, ends it; for any
other desktop it runs `uwsm stop`. UWSM deliberately binds compositors to a
foreground VT, while a headless private session has no VT. The launcher makes
this distinction from `APPMAGE_REMOTE_SESSION_ID`, leaving the physical
greetd/UWSM path unchanged.

### Target session-broker model

The current browser-rendered private login is a bootstrap implementation, not
the final session-selection model. The target is a durable session broker that
keeps one WebRTC connection alive while it attaches capture, audio, and input
to a greeter or desktop endpoint. Media-worker lifetime must not be coupled to
the lifetime of any compositor it observes.

Session modes retain distinct meanings:

| Mode | Existing eligible session | No eligible session |
|---|---|---|
| `shadow` | Attach to the selected physical/local session, subject to assignment and consent policy. | With `allowLoginScreen`, attach to the physical greeter. When the named user signs in, the same remote connection continues with their desktop. |
| `private` | Reconnect the requesting identity to its existing private remote session. It must not silently attach to a physical session. | Present a greeter owned by the private seat, authenticate with PAM, and create an independent headless session. |

The broker therefore selects an endpoint, not merely a username:

```text
remote connection
  -> authorize requested mode
  -> inventory greeter, physical, and private logind sessions
  -> select or create the eligible endpoint
  -> bind capture + desktop audio + input
  -> observe lock/login/logout/session replacement
  -> atomically rebind the same WebRTC peer to the next endpoint
```

Lock and unlock stay inside the selected session. Logout returns shadow mode
to the physical greeter and private mode to its private-seat greeter or closes
it according to policy. Disconnect does not imply logout. Reconnect locates
the durable session by authenticated identity and mode rather than by display
number, socket name, resolution, or client address.

The physical greeter and a private-seat greeter may reuse the same AppMageOS
login-shell UI and PAM policy, but they are different compositor instances and
security domains. A private request must never expose another user's physical
greeter/session merely because no private desktop exists. Likewise, shadow
must not create a hidden concurrent desktop.

This follows the useful separation in established RDP systems: Windows RD
Connection Broker maintains and reconnects user sessions, while Windows
session shadowing is an explicit operation on an active session. XRDP's
`sesman` similarly authenticates, searches for a matching existing session,
and otherwise creates one; its allocation policy can also require separate
sessions. AppMageOS adopts those session-management principles without using
RDP as its media transport.

References:

- Microsoft Remote Desktop Services roles and RD Connection Broker:
  <https://learn.microsoft.com/en-us/windows-server/remote/remote-desktop-services/overview>
- Microsoft session shadowing semantics:
  <https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/shadow>
- XRDP features and session manager:
  <https://github.com/neutrinolabs/xrdp>
- XRDP `sesman` allocation and disconnected-session policy:
  <https://github.com/neutrinolabs/xrdp/blob/devel/sesman/sesman.ini.in>

### Handoff invariants

- WebRTC, its data channels, and the browser-visible session identity survive
  greeter-to-desktop and desktop-to-greeter transitions.
- The broker pauses or replaces media tracks during handoff; it does not ask
  the browser to create a new remote session.
- Capture, audio, and input switch as one generation. Events tagged for an old
  generation are rejected after the switch.
- Credentials travel only over the encrypted authentication channel to PAM and
  are never sent through OSPortal RPC, signaling, descriptors, or logs.
- The control plane may recover or terminate a session, but interactive
  handoff commands and acknowledgements use the established reliable WebRTC
  control channel.
- A broker or media-worker restart reconstructs state from logind plus a
  root-owned durable session record; compositor socket names are discovery
  results, not stored identity.
- Local lock, logout, user-switch, and compositor failure are explicit broker
  state transitions with bounded timeouts and a safe greeter or disconnected
  fallback.

### Viewer roles and multi-viewer policy

> **Release status:** The role and multi-viewer model below is post-Technical
> Preview 0.1 target architecture. Preview 0.1 supports one interactive viewer;
> read-only viewing, multi-viewer fan-out, production clipboard synchronization,
> and microphone forwarding are deferred.

Session placement (`shadow` or `private`) is independent of viewer authority.
Every attachment has one of these roles:

- `observe`: video and permitted desktop audio only. The browser does not open
  input, clipboard-write, authentication, microphone, or session-control
  capabilities.
- `control`: interactive input and the policy-approved clipboard/audio
  capabilities in addition to observation.
- `owner`: a control attachment allowed to lock, log out, end, or transfer the
  private session. Shadow viewers do not become owners of the observed OS
  session merely by controlling it.

Multiple observers may attach to a physical or private desktop when policy and
user consent allow it. A session has at most one active control lease by
default; additional viewers remain read-only until control is explicitly
transferred. This avoids interleaved keyboards and pointers. Administrative
policy may permit collaborative control later, but it is not a Preview
requirement.

The endpoint owns one capture clock. The preferred implementation encodes once
per negotiated quality class and fans encrypted RTP to authorized peers; it
must not start a full-rate capture and software encoder for every observer.
Per-viewer WebRTC congestion control still applies, so a slow observer must not
increase latency or reduce quality for the controller. The first safe cut may
use one peer/encoder per viewer behind a strict viewer limit, but that is an
explicit scalability limitation rather than the final topology.

Consent and authorization are separate checks. Policy determines who may ask;
the active user may still need to approve observation or control. The UI must
show a persistent local indicator and the viewer roster, and must allow the
active user or an authorized owner to revoke one viewer without terminating
the desktop. Audit records include requester, target session, role, consent,
connect/disconnect time, control transfers, and policy source.

Windows RDS provides the same fundamental distinction: shadowing can be
view-only or full-control, with or without user consent according to policy.
AppMageOS adopts that authorization model, while defining its own multi-viewer
media topology and WebRTC transport.

## Private Login And Media Handoff

Private login keeps credentials outside OSPortal and AgentManager:

```text
browser OspRemoteDisplay
  -> WebRTC DTLS appmage-auth data channel
  -> appmage-agent pre-login media worker
  -> /run/appmage/remote-sessions/<id>/auth.sock
  -> root-owned appmage-remote-login-session
  -> appmage-remote-pam-session (linux-pam)
  -> pam_systemd/logind user session
  -> headless appmage-start-session
```

The initial worker sends a low-rate synthetic video track so WebRTC and its
encrypted data channels exist before an OS user does. The browser renders the
actual login controls locally over that track. Username and password are sent
only through the DTLS data channel; signaling relays see SDP, ICE, and opaque
encrypted packets, never credentials.

After successful PAM authentication:

1. the supervisor waits for the private compositor's real `wayland-*` socket
   and starts the XDG portal services with that display in their activation
   environment;
2. the supervisor records the authenticated UID/GID in the root-created
   descriptor and transfers the private runtime directory to that user;
3. the login worker returns an authentication result and exits;
4. systemd starts input and media workers under the authenticated identity;
5. the browser retains its signaling WebSocket, creates a fresh peer
   connection, and negotiates the real PipeWire desktop/audio streams;
6. `pam_open_session` remains active for the desktop lifetime and
   `pam_close_session` runs only after the headless session exits.

**A private desktop starts on a computer without 3D graphics too.** Before the
session starts, `appmage-remote-pam-session` makes a small buffer on each
graphics card, as the person and in a process of its own with a limit of five
seconds. The compositor gets the first card that gives one. If none does, it
draws with the processor (`WLR_RENDERER=pixman`). A card that can be opened says
nothing: the card of a virtual machine without 3D opens and then refuses every
buffer. `tests/root1/test_remote_renderer.py` holds this.

Authentication is rate-limited per remote session. Passwords are never placed
in process arguments, descriptors, environment variables, logs, databases, or
portal RPC payloads. The native helper reads the secret from an inherited pipe
and wipes its buffer after PAM consumes it.

This keeps root lifecycle in core while avoiding a monolithic root Bun process
or a single media process shared by all sessions.

## Why A Per-Session Native Worker Still Exists

The media worker is not an extra business service. It is the realtime data
plane for one remote desktop session. It exists because:

- PipeWire frame/audio callbacks are high-rate and latency-sensitive.
- WebRTC peer connections require native media integration and timing.
- Input injection uses libei/uinput/evdev-level interfaces.
- A crash should terminate one remote desktop, not the whole OS agent.
- systemd can supervise, resource-limit, and collect logs per session.

The worker must expose no broad control API. It accepts a signed session
descriptor from rootd, connects to OSPortalAgentManager for WebRTC signaling,
and exits when the session closes.

### Portal and worker lifetime contract

AppMageOS owns this remote-desktop path; GNOME Remote Desktop, GDM remote
login, RDP compatibility bridges, and Selkies are not runtime dependencies.
The supported data plane is the per-session AppMage WebRTC worker. Its capture
source must consume the restricted PipeWire remote returned by the XDG
ScreenCast portal directly. `wf-recorder`, raw-frame FIFOs, disabled damage,
and forced system-memory capture are diagnostics only and are prohibited in
the supported Preview path.

An isolated August 2026 POC established that Wayfire 0.11, wlroots 0.20.2,
`xdg-desktop-portal-wlr` 0.8.2, and PipeWire 1.6.8 correctly provide the
standard capture substrate in the rebuilt VM. A native libpipewire consumer
connected through the portal-issued restricted FD and received its first
1536x864 `memfd` frame in approximately 61 ms. An idle desktop delivered only
damage-driven refresh frames rather than a forced 30-FPS full-frame stream.
Direct desktop-audio capture of the PipeWire sink monitor started in
approximately 31 ms at 48-kHz stereo.

The same portal node fails when selected through GStreamer's stock
`pipewiresrc` `fd`/`path` properties with `target not found`. The rebuild
regression was therefore localized to that consumer/targeting integration,
not Plymouth, the Wayfire capture protocol, portal authorization, PipeWire
itself, or GPU frame production. AppMageOS now ships
`appmagepipewiresrc`, a bounded native libpipewire GStreamer source that opens
the portal-issued restricted remote and feeds latest-frame-wins buffers into
the existing encoder/WebRTC graph. VM testing also exposed PipeWire memfd
buffers whose advertised mapped pointer faults on read; the source maps each
supplied memfd explicitly and caches that mapping for the stream lifetime.
The source also fixes its GStreamer pad caps to PipeWire's selected raw format.
Allowing downstream negotiation to relabel a 1920x1080 BGRx buffer as I420
produced the characteristic green/magenta line pattern even though capture and
WebRTC were both running. The regression test therefore converts one native
frame to PNG and verifies a real 1920x1080 image, not merely buffer arrival.

The Technical Preview VM uses software encoding because its virgl renderer
advertises video processing but no hardware encode entry point. Hardware
encoding remains capability-gated follow-up work and must not be advertised
for Preview 0.1.

The browser target includes device-pixel ratio and is normalized to bounded
`nativeWidth`/`nativeHeight`. Rootd applies that exact pixel target to the
Wayland output before confirming the change through OSPortalAgentManager. The
client continues to use one aspect-correct `object-fit: contain` step while
the video track reports the newly negotiated native frame dimensions.

An existing desktop portal is session infrastructure, not a disposable worker.
Creating or closing a shadow session must never restart
`xdg-desktop-portal.service` or `xdg-desktop-portal-wlr.service`: doing so
closes every portal session and invalidates the PipeWire remote held by an
active WebRTC worker. Shadow workers attach to the already-running portal for
the local Wayland session. A newly authenticated private session may restart
its own user's portal only after publishing that private compositor's
`WAYLAND_DISPLAY` to the user manager.

The media unit lives until an explicit remote-session close. An unexpected
signaling WebSocket EOF is a failure, even when the WebSocket close handshake
is clean, and must cause systemd to restart the worker with bounded backoff.
This makes short AgentManager or network interruptions recoverable. The
pre-login private worker must deliver its successful DTLS authentication result
before the supervisor replaces it with the authenticated PipeWire worker; the
browser then resets its peer connection when it receives the replacement
worker's readiness frame.

Private-seat persistence ends the desktop identity, not the remote seat, on
logout. When the PAM-owned compositor exits, the login supervisor stops the
authenticated input worker, rewrites the existing descriptor to
`awaiting-credentials`, returns its runtime directory to `appmage-agent`, and
replaces desktop capture with the pre-login media worker. It retains the remote
session ID and signaling credentials so a connected viewer is renegotiated and
a later reconnect reaches the login form instead of bypassing authentication.
Because a reconnect creates a new browser peer and ICE generation, the
manager's machine-side validation probe replaces an existing pre-login media
worker before returning fresh browser credentials. Replaying `worker-ready`
against an old `webrtcbin` is insufficient: it may answer a second offer
without gathering viable candidates for the new peer, leaving the viewer in
`negotiating-media` indefinitely.

## Implementation Cut

The first implementation is Bun-first for orchestration and native-tool-backed
for media. It is not a throwaway protocol path.

`RemoteSessionService` in the Bun user-session server becomes the durable
session orchestrator. It owns the AppMage API contract, state machine, policy
projection, display target normalization, reconnect tokens, and command
translation from AgentManager. It does not encode video, parse RTP, or run as
root.

`appmage-dbus-server` remains the privileged mechanism. It creates systemd units,
validates target users, prepares session descriptors under `/run/appmage`, and
starts or stops session workers. The current rootd Python service is sufficient
for the first cut because the methods are coarse typed operations and the
latency-sensitive work is outside rootd.

`appmage-remote-sessiond` starts as a small Bun executable or script invoked by
systemd per session. Its first job is process supervision around GStreamer,
signaling, health checks, and data channel bridging. Once the AppMage contract
is stable, only the media/input worker internals need to move to Rust if Bun
subprocess orchestration becomes a performance or reliability limit.

The initial media implementation uses GStreamer pipelines rather than custom
codec/WebRTC code:

```text
PipeWire video/audio source
  -> GStreamer encode/payloader elements
  -> webrtcbin
  -> browser RTCPeerConnection

browser microphone track
  -> webrtcbin
  -> GStreamer decode/audio conversion
  -> PipeWire virtual source or session audio injection
```

This keeps the amount of new AppMage code focused on session semantics instead
of rebuilding media primitives.

## Current Dependency Analysis

The current image package set already contains the main runtime foundation:

| Capability | Current status | Notes |
|---|---|---|
| PipeWire runtime | Present | `pipewire`, `pipewire-pulse`, `pipewire-libcamera`, `wireplumber` are in `mkosi.conf`. |
| PipeWire headers/libs in image cache | Present | `libpipewire` is present in the base tree package cache. |
| GStreamer core | Present | `gstreamer` and `gst-plugins-base` are present. |
| WebRTC element | Present | `gst-plugins-bad` provides `libgstwebrtc.so`; `libnice` is present for ICE. |
| Audio/video codecs | Partially present | `gst-libav`, `openh264`, `x264`, and VP8 support are present; hardware encode still needs device validation. |
| Wayland screen capture substrate | Validated | `xdg-desktop-portal-wlr` supplies a restricted PipeWire remote; `appmagepipewiresrc` consumes it directly. |
| Input emulation | Present as libraries | `libei` is present; compositor-side EIS support still needs validation. |
| Input fallback | Requires implementation | uinput fallback requires rootd-created device permissions and scoped cleanup. |
| Dynamic virtual output | Requires validation | Wayfire headless output creation/resizing must be tested; fallback is restart-on-resize for first cut. |
| Browser-side WebRTC | Present | OSPortal can use standard `RTCPeerConnection` and data channels. |

Known non-blockers:

- We do not need a compatibility remote-desktop bridge for the target path.
- We do not need to write a codec, ICE stack, jitter buffer, congestion
  controller, or RTP packetizer.
- Bun can safely own the first control-plane implementation because media
  compression and transport stay in GStreamer/WebRTC.

Remaining validation work:

- Exercise the validated capture element through complete fresh shadow and
  private WebRTC sessions, including reconnect and reboot.
- Confirm dynamic output resize mechanics. If runtime resize is not exposed,
  first cut restarts only the virtual Wayfire output/session on viewport class
  changes while keeping the session record and reconnect flow stable.
- Confirm libei/EIS availability in the active compositor stack. If Wayfire does
  not expose EIS yet, use rootd-scoped uinput for first cut.
- Define TURN relay policy. WebRTC can connect peer-to-peer when NAT allows it;
  enterprise mode must be able to force a TURN relay.

## Class And Service Structure

### AppMageOS Bun Services

`RemoteSessionService`
: Public AppMageOS service used by AgentConnectionService and local RPC. Owns
  the state machine and stable API.

Key methods:

```javascript
requestSession({
  sessionId,
  mode,
  username,
  displayTarget,
  policy,
  signalingToken,
  agentManagerUrl
})

closeSession(sessionId)
resizeSession(sessionId, displayTarget)
listActive()
handleSignal(sessionId, signal)
```

`RemoteDisplayTarget`
: Pure helper for normalizing browser viewport descriptors into session output
  policy. It clamps dimensions, computes encode size, tracks orientation, and
  decides whether a resize requires renegotiation.

`RemoteSessionRegistry`
: In-memory plus on-disk registry under `/run/appmage/remote-sessions`. It
  records session id, mode, user, rootd unit names, display target, media state,
  reconnect state, and last error.

`RemoteRootClient`
: Thin D-Bus client for `org.appmage.Root1`. It serializes descriptors as JSON
  and calls `RemoteSessionCreate`, `RemoteSessionClose`, `RemoteSessionResize`,
  and `RemoteSessionList`.

`RemoteSignalingBridge`
: Bridges fallback AgentManager command frames to local session workers. The
  default WebRTC path uses AgentManager signaling WebSockets:
  `/remote/session/<sessionId>` for browsers and
  `/agent/remote-worker/<sessionId>` for workers.

### AppMageOS Privileged Rootd Methods

Only the machine agent, which acts on what the account allows, opens and manages
sessions without a question. A program of an administrator is asked for the
administrator's password. The person whose desktop a session shows can always end
it, without a password; Root1 compares the caller with the account it recorded.

`RemoteSessionCreate(jsonDescriptor)`
: Validates user/mode/quota, writes a root-owned descriptor, creates runtime
  directories, starts or reuses the Wayfire session unit, and starts
  `appmage-remote-sessiond`.

`RemoteSessionClose(sessionId)`
: Stops media and, for non-persistent virtual sessions, stops the associated
  Wayfire session unit.

`RemoteSessionResize(sessionId, jsonDisplayTarget)`
: Updates the descriptor and either applies dynamic output resize or marks the
  session for controlled media/session restart.

`RemoteSessionList()`
: Returns rootd-known session state for reconciliation after user-session-server
  restart.

### Per-Session Worker

`appmage-remote-sessiond`
: First implemented as a Bun executable that supervises native pipelines.
  Later replaceable by Rust without changing the external contract.

Modules:

```text
sessiond/main.js
sessiond/SessionDescriptor.js
sessiond/SignalClient.js
sessiond/GstWebRtcPipeline.js
sessiond/PipeWireDevices.js
sessiond/InputChannel.js
sessiond/UInputBackend.js
sessiond/ClipboardChannel.js
sessiond/StatsReporter.js
```

Responsibilities:

- read `/run/appmage/remote-sessions/<sessionId>/descriptor.json`;
- connect to AgentManager worker signaling with a short-lived token;
- create WebRTC offer/answer through GStreamer `webrtcbin`;
- forward ICE candidates;
- launch and monitor the selected GStreamer pipeline;
- receive browser data channel messages for input and clipboard;
- emit stats and health to `RemoteSessionService` through AgentManager.

### OSPortal Browser Components

`OspRemoteDisplay`
: Uses browser-native `RTCPeerConnection`.

`RemotePeerController`
: Owns peer connection, media elements, ICE, data channels, reconnect, and
  fullscreen lifecycle.

`DisplayTargetObserver`
: Uses `ResizeObserver`, fullscreen events, orientation changes, DPR changes,
  and touch/pointer media queries to emit `DisplayTarget` updates.

`RemoteInputController`
: Converts pointer, keyboard, wheel, touch, and composition events into the
  AppMage input data-channel protocol.

`RemoteClipboardController`
: Handles explicit clipboard sync and permissions.

## State Machine

```text
requested
  -> rootd-creating
  -> session-starting
  -> media-starting
  -> signaling
  -> connected
  -> reconnecting
  -> closing
  -> closed
```

Failure states:

- `failed-session`: Wayfire/AppMageOS session did not start.
- `failed-media`: GStreamer/WebRTC worker failed.
- `failed-signaling`: AgentManager signaling channel failed.
- `failed-policy`: local or portal policy denied the request.
- `failed-input`: video remains connected but remote control is disabled.

## Session Modes

### Local Shadow Session

Shares the currently visible AppMageOS desktop.

Use cases:
- User wants to control the same desktop from a browser.
- Support/admin user attaches to a user's visible session with permission.
- Mobile device becomes a second controller/viewer for the local desktop.

Properties:
- No new Wayfire instance.
- Captures the active local Wayfire output.
- Injects input into the existing local session only as
  [Device permissions](../../../../specs/device-permissions.md#3-remote-desktop) allows.
- Local and remote users see the same desktop state.

### Virtual Remote Session

Creates an independent AppMageOS desktop for a user.

Use cases:
- Multiple simultaneous users.
- Persistent browser desktop that survives disconnection.
- Mobile/tablet remote workspace with a viewport independent from local HDMI.

Properties:
- New PAM/logind session for the target user.
- A separate logind session scope and uniquely named D-Bus, PipeWire, and
  `WAYLAND_DISPLAY` endpoints. Sessions for the same UID share
  `/run/user/<uid>` and the user manager, so session-private objects include the
  logind or AppMage remote-session id in their names.
- The privilege agent and its grant are currently shared by the same UID's user
  manager. Concurrent same-UID private desktops therefore remain unsupported;
  session-ID-scoped agents are required before that policy can change.
- New Wayfire instance using a headless/wlroots-compatible output.
- AppMageOS shell starts normally inside that session.
- Resolution tracks the connected browser display target.

### Input-Only Session

A phone used as a touchpad and keyboard shows no picture, so it opens a session of mode `input`
instead of `shadow`: the desktop is not captured, no encoder runs and no sound is sent. The phone
connects sooner and the computer does no work for a picture nobody sees.

- **Who may open one:** whoever may open a `shadow` session of that desktop. It is the same
  `create-remote-session` command with `mode: "input"` and the `username` signed in at this
  computer. Root1 decides by the same rule as for a shared screen (`remote_state.py`), again at every
  start of the worker, and never allows the login screen: the named user must be the one signed in at
  the screen.
- **What it carries:** the `appmage-input` and `appmage-pointer` data channels, with the messages
  described in the MageLink design (`magelink-connector-app.md`) §9.1. No video, sound, microphone, camera
  or clipboard. `worker-ready` says so (`video`, `audio`, `clipboard`, `cameraIn`: false).
- **Beside other sessions:** opening or closing a `shadow` or `virtual` session leaves input
  sessions alone, and an input session never closes, resizes or replaces one of those.
- **Its end:** the computer is not told which phone asked, so a phone that comes back after losing
  its session gets a second one. The one it left ends by itself: a worker with no viewer for two
  minutes stops for good, and its input broker and session directory go with it. The time counts
  across worker restarts. It also ends when the desktop it serves is gone.
- **Announced, never assumed:** every heartbeat has `sessionModes`, such as
  `["shadow", "virtual", "vm", "input"]`. `input` is in it only when the installed worker says that
  it can (`appmage-streamd --session-modes`). A portal that doesn't find `input` there refuses the
  request, which also covers older computers and a computer that went back to an older version. A
  computer refuses a mode it doesn't know (`REMOTE_SESSION_MODE_UNSUPPORTED`).
- **Limit (an addition):** at most four input sessions per user. Opening a fifth closes the oldest,
  so a phone that reconnects in a loop can't fill the computer with workers.

## Dynamic Display Contract

Dynamic resolution is day-one behavior.

The browser sends a `DisplayTarget` descriptor before media startup and whenever
the viewport changes:

```json
{
  "cssWidth": 1472,
  "cssHeight": 828,
  "devicePixelRatio": 1.25,
  "orientation": "landscape",
  "fullscreen": false,
  "touch": true,
  "pointer": "coarse",
  "maxVideoWidth": 1920,
  "maxVideoHeight": 1080,
  "preferredFps": 60
}
```

`RemoteSessionService` converts this into a `RemoteOutput` policy:

- Use CSS dimensions for layout and pointer coordinates.
- Use device-pixel-ratio and bandwidth only to choose encode scale, not to
  force oversized remote desktops.
- Prefer exact viewport size for virtual sessions.
- Prefer letterboxed scaling for local shadow sessions unless the local user
  explicitly allows output resize.
- Reconfigure virtual outputs on orientation/fullscreen changes.
- Trigger WebRTC renegotiation only when required; prefer sender parameter
  updates and compositor output resize for ordinary viewport changes.

The browser sends a settled `display-target` signaling frame after normal and
fullscreen layout transitions. AgentManager forwards it to the media worker
for encoder caps and also dispatches `resize-remote-session` over the machine
control channel. For private sessions, rootd resolves the active headless
output with `wlr-randr --json` and applies the CSS viewport as a custom mode.
Shadow sessions remain letterboxed and never change the local monitor mode.
After a browser fullscreen transition, the client releases stale pressed
state, waits for top-layer layout to settle, restores focus, and then publishes
the new target so pointer coordinates and output geometry change together.

## Media Plane

### Video

The Wayland screencast source is damage-driven. The native source maintains a
single latest-frame slot: when encoding falls behind, an unconsumed stale
frame is replaced instead of queued. This bounds latency and retains current
animation motion at the negotiated frame rate. An idle desktop intentionally
uses almost no capture bandwidth; its last decoded WebRTC frame remains on
screen without manufacturing full-frame updates.

Source:
- Preferred long-term source: PipeWire stream exported from the Wayfire output
  through a wlroots/portal-compatible capture path.
- If portal mediation is unavailable in a controlled remote session, rootd may
  grant the worker direct access to the per-session PipeWire node.

Transport:
- WebRTC `RTCPeerConnection`.
- Codec selection is delegated to WebRTC. Preferred order is hardware-accelerated
  H.264/AV1/VP9 when available, with VP8 as baseline compatibility.
- Browser and native worker use adaptive bitrate, keyframes, jitter buffering,
  and packet loss recovery from the WebRTC stack.
- Browser readiness is driven by the video element's first rendered-frame or
  `playing` event. Periodic WebRTC statistics are diagnostics and must not keep
  a visible "waiting for video frames" overlay above video already being
  rendered.

### Desktop Audio Output

Source:
- PipeWire monitor stream for the remote session's default sink.
- Each virtual session has its own PipeWire graph, so audio cannot leak between
  users.
- The worker must resolve the default sink with `pactl get-default-sink` and
  capture `<sink>.monitor`. An unqualified `pulsesrc` is forbidden because it
  may resolve to a physical microphone and create an audible feedback loop.

Transport:
- WebRTC audio track, Opus.

### Microphone Input

Source:
- Browser `getUserMedia({ audio: true })`.
- Microphone forwarding is off by default and requires a distinct user action.
- The browser requests echo cancellation, noise suppression, and automatic gain
  control when supported. Disconnecting or disabling microphone forwarding must
  stop the local capture track immediately.

Sink:
- WebRTC audio track received by `appmage-remote-sessiond`.
- Worker publishes a per-session virtual PipeWire source, selected as the
  default input for that remote session or exposed as an explicit device.

## Input Plane

Input travels over a WebRTC data channel:

```json
{
  "type": "pointer-motion-absolute",
  "x": 418.2,
  "y": 302.8,
  "targetWidth": 1472,
  "targetHeight": 828,
  "buttons": 1,
  "modifiers": []
}
```

Implemented input backend:
- `appmage-remote-inputd` is a native Wayland client scoped to the exact
  compositor named by the authenticated session descriptor.
- It uses wlroots `zwlr_virtual_pointer_v1` and
  `zwp_virtual_keyboard_v1`; input therefore reaches the selected private
  Wayfire session instead of a global `/dev/uinput` device.
- The virtual keyboard maintains an XKB state and sends depressed, latched,
  locked, and effective-layout masks after each key transition. Raw key events
  without the corresponding `zwp_virtual_keyboard_v1.modifiers` update are not
  sufficient for Ctrl, Alt, Shift, Super, AltGr, or lock-key behavior.
- The broker owns one `input.sock` per remote session and runs as the
  authenticated desktop user under `appmage-remote-input@.service`.
- The private-session supervisor persists the exact `WAYLAND_DISPLAY` after
  Wayfire starts. Workers must consume that value and must not guess among a
  user's Wayland sockets.
- libei/EIS remains the future preferred backend once the selected compositor
  exposes an EIS server with equivalent per-session targeting.

Input requirements:
- Pointer, wheel, keyboard, touch, multi-touch, and text composition.
- Mobile gestures must map to AppMageOS shell actions where appropriate.
- The browser derives input from the rendered video-content rectangle, not the
  outer player box, so `object-fit: contain` letterboxing is excluded. It sends
  CSS-local `x`/`y`, that rectangle's `targetWidth`/`targetHeight`, and explicit
  `normalizedX`/`normalizedY` values derived from the same single layout
  measurement. Measuring the numerator and denominator separately is forbidden
  because a fullscreen resize can occur between the two reads.
- High-rate pointer motion uses an unordered, non-retransmitted
  `appmage-pointer` RTC data channel so stale coordinates cannot queue. Buttons,
  wheel, and keyboard transitions remain reliable and ordered on
  `appmage-input`. The input unit runs at a higher scheduler priority than the
  media unit so software encoding cannot starve control delivery.
- **A button is pressed where its message says.** The two channels have no common order, so a tap's
  press can arrive before the motion that led to it, and motion older than a button is dropped. So
  `appmage-streamd` first moves the pointer to the `normalizedX`/`normalizedY` of every
  `pointer-button`. A button without them (a touchpad's) works where the pointer is. The viewer also
  sends the place of a button, a wheel turn, a scroll or a pinch ahead of it on `appmage-input`, which
  repairs computers with an older `appmage-streamd`.
- `appmage-remote-inputd` normalizes those values through
  `zwlr_virtual_pointer_v1_motion_absolute`. Shadow mode must not forward CSS
  pixels to Wayfire `stipc/move_cursor`, whose coordinates are compositor-space
  pixels; doing so makes the real and remote cursor diverge whenever the viewer
  is scaled or fullscreen.
- The fullscreen viewer explicitly occupies `100vw` by `100vh`; the video then
  uses `object-fit: contain` to consume the largest aspect-correct viewport
  area. Entering fullscreen must not retain the embedded card dimensions.

Private- and shadow-session reconnection is validated against the machine before issuing
new browser credentials. Agent-manager memory or an OSPortal database record is
not sufficient evidence that the worker survived a machine reboot or image
rebuild. If machine-side validation reports `Remote session not found`, the
manager drops the stale record and the viewer requests a fresh session
instead of waiting indefinitely for a worker that cannot reconnect.

Reconnect is a distinct lifecycle command, not a resize probe. Rootd restarts
only the session's single-peer media worker before the manager issues fresh
browser and ICE credentials; it preserves the compositor, authenticated login,
input unit, and session identity. A page reload therefore reconnects the active
shadow or private session rather than creating a competing worker. For the
Technical Preview, one controlling shadow session is permitted per physical
desktop. A second client receives an explicit already-controlled error. The
multi-observer read-only fan-out described above is enabled only after viewer
leases and per-viewer media authorization are implemented.

Agent-manager session-command subscriptions are part of the same lifecycle
contract. `RemoteSessionManagerService` retains the exact handler registered
for each global DCS channel and awaits `unsubscribe()` from `destroy()`. This is
required for framework hot reload: anonymous handlers left on the local Redis
event bridge cause one portal request to create multiple machine workers, while
the browser receives credentials for only one and the others remain orphaned.
After a process restart or any service reload, one
`osportal.session.request` must therefore produce exactly one session ID, one
machine command, and one paired signaling worker.

Display resizing is an atomic compositor-and-capture transition. Rootd first
applies the requested CSS geometry to the headless Wayland output with
`wlr-randr --custom-mode`, then restarts only that session's media worker so a
fresh portal stream and raw-video format are negotiated together. The browser
uses the subsequent `worker-ready` event to build a new peer connection. Rootd
compares the current output mode first so the renegotiated viewer target does
not create a restart loop. Shadow sessions never resize the physical user's
output; their stream is scaled independently for the browser target.

Production capture uses AppMageOS's bounded `appmagepipewiresrc` with the
isolated portal PipeWire file descriptor and returned target node. The stock
GStreamer `pipewiresrc` is retained only as an isolated diagnostic probe: it
does not satisfy the rebuilt VM's restricted-node and continuous-buffer
lifecycle contract and must not replace the validated production source
without an explicit architecture decision and full regression test. The
capture worker retries output discovery for up to three seconds because
wlroots may temporarily reject `wlr-randr --json` while a custom mode is being
committed. Once the input data channel is open, OSPortal
may render a distinct local dot cursor for immediate feedback while leaving the
compositor cursor visible as the authoritative remote position. The two
cursors must be visually distinct so ordinary WebRTC rendering latency is not
mistaken for coordinate drift.

The screencopy pipeline always encodes with the captured Wayland output's
aspect ratio. It must not set the raw-video caps from the browser panel's aspect
ratio with `videoscale add-borders=true`: that produces padding inside the
encoded frame, which is invisible to the browser's video-content-rectangle
calculation and causes absolute pointer coordinates to drift horizontally or
vertically. The encoded frame contains only the scaled desktop; OSPortal owns
the single `object-fit: contain` letterboxing step. Both Shadow and Private
viewers rebuild their peer connection when a supervised media worker restarts.
- The client treats the input channel as unavailable until its RTC data channel
  reaches `open`; a working video track alone must not imply remote control.

### Deferred Input Production Work

The beta input baseline provides absolute pointer motion, buttons, conventional
wheel events, physical keyboard events with XKB modifier state, focus-loss
release, and explicit special-key chords. It is not yet the complete input
device implementation.

Deferred work is tracked separately and includes precision-touchpad delta
normalization, horizontal scrolling, browser gesture arbitration, multi-touch,
stylus data, relative pointer lock, extra mouse buttons, mobile keyboards,
IME/composition, non-US layout negotiation, and strict input priority under RTC
backpressure. The validation matrix must cover real devices and supported
browsers; synthetic unit tests alone are insufficient. In particular, browser
`WheelEvent` values may be expressed in pixels, lines, or pages and must not be
forwarded as one unqualified scale.

## Client Controls

- The remote framebuffer consumes the entire available session viewport when
  controls are collapsed.
- Session controls are a compact overlay at the top of the framebuffer. A
  narrow top-edge reveal target opens it without changing framebuffer
  geometry, and the user can pin it; the pin preference persists locally.
- Toolbar visibility must never trigger a display-target update. Viewport
  changes are settled and deduplicated before resize signaling so browser
  chrome and fullscreen transitions cannot create renegotiation loops.
- Audio settings separate remote speaker playback from microphone forwarding.
  Both controls show their actual state; microphone permission is never
  requested as a side effect of connecting.
- Fullscreen, clipboard, audio, and disconnect actions use icon buttons with
  tooltips and remain keyboard accessible.
- The captured canvas cancels the browser context menu, tracks depressed keys
  and buttons, and releases them on blur, visibility loss, or disconnect.
- Fullscreen requests keyboard lock when available. Explicit Escape, Alt+Tab,
  Super, and Ctrl+Alt+Delete actions cover keys browsers may reserve.
- Pointer motion is coalesced to at most once per browser animation frame and
  dropped while the RTC channel is backpressured. Button and keyboard events
  are never queued behind redundant pointer motion.
- Session open and close are idempotent. Only one display instance may own the
  active session for a machine, and duplicate close requests for one session
  share one RPC operation.

## Clipboard

Clipboard travels on a separate reliable WebRTC data channel.

The beta baseline exposes a manual browser-to-remote text action and attempts
remote-to-browser text writes. This is not considered complete clipboard
synchronization: browser clipboard APIs may require a secure context, explicit
permission, focus, and a fresh user gesture, and the current client does not
surface all failures. Production work is tracked separately.

Rules:
- Text transfer must remain usable through explicit actions when automatic
  synchronization is prohibited by browser policy.
- Permission and transfer failures are visible to the user and never silently
  presented as success.
- Bidirectional synchronization uses content hashes and origin markers to avoid
  feedback loops and stale replay after reconnect.
- UTF-8 text, HTML, and URI-list are distinct, policy-controlled MIME types.
- File transfer is a follow-up feature and must be policy-gated.
- Local shadow sessions require explicit local permission for clipboard sync.
- Virtual sessions use the target user's clipboard namespace.

## Signaling

OSPortal/AgentManager remain the signaling and authorization plane.

1. Browser calls `RemoteSessionRpc.requestSession`.
2. OSPortal validates user authorization and subscription policy.
3. AgentManager sends `create-remote-session` over the persistent OS agent
   control channel.
4. `RemoteSessionService` calls `appmage-dbus-server.RemoteSessionCreate`.
5. rootd starts/reuses the local or virtual Wayfire session and launches
   `appmage-remote-sessiond`.
6. Browser and worker exchange SDP/ICE through AgentManager.
7. Media flows peer-to-peer when possible; TURN relays it when required.

AgentManager owns the ICE-server contract for each session. It returns
browser-compatible `RTCIceServer` entries and sends the equivalent worker TURN
configuration in the signed `create-remote-session` command. Browser and worker
addresses may differ when they reach the same relay through different network
views, such as a browser using the host address while a QEMU guest uses
`10.0.2.2`. Production credentials must be short-lived TURN REST credentials;
static credentials are permitted only for an isolated development relay.

Until the TURN consumers move to the edge (below), coturn is part of the hosted
portal infrastructure, not an AppMageOS host service and not an
independently managed OSPortal process. Local development uses host
networking because TURN must expose its negotiated UDP relay range; production
uses a coturn deployment with public DNS, TLS, and the
same shared-secret credential contract. OSPortalAgentManager receives
`COTURN_SECRET`, mints one-hour HMAC-SHA1 TURN REST credentials scoped to the
remote session id, and never returns the shared secret to either peer.

coturn is being retired. The TURN module of
`appmage-edge`, with credentials from `appmage-signer`, replaces it for every
consumer: remote desktop, device channels and voice/telephony. There is no
coturn fallback: if a browser-matrix case fails, the edge is fixed
([appmage-mesh-network](../../../../specs/appmage-mesh-network.md) §6.6, PAR-9,
P2-AC11, Q19). coturn is removed from the hosted infrastructure with the mesh cutover
(P4-AC3, P4-AC13).

Supernet (the AppMage mesh) is independent of remote-session enrollment, agent
control, WebRTC signaling, and the WebRTC media path. Enterprise policy may
force WebRTC through TURN, but not through the mesh. Remote desktop inside an
account moves onto the mesh later (mesh spec §6.7, P3-AC6); it is not part of
the cutover.

## Rootd API Shape

Add typed methods to `org.appmage.Root1`:

```text
RemoteSessionCreate(json descriptor) -> json result
RemoteSessionClose(session_id) -> json result
RemoteSessionResize(session_id, json display_target) -> json result
RemoteSessionList() -> json result
RemoteSessionReconnect(session_id) -> json result
RemoteSessionsHere() -> json result
MachineRemoved() -> json result
```

`RemoteSessionsHere` lists the open sessions that show the caller's own desktop, for the sign on the computer. `MachineRemoved` clears the
enrolment and closes every remote session
([Agent Connection Protocol](agent-connection-protocol.md)). Input is not granted by a call of its own: it follows
the answer of the computer ([Device permissions](../../../../specs/device-permissions.md#3-remote-desktop)).

Descriptor example:

```json
{
  "sessionId": "uuid",
  "mode": "virtual",
  "username": "appmage",
  "displayTarget": {
    "cssWidth": 1472,
    "cssHeight": 828,
    "devicePixelRatio": 1.25,
    "touch": true
  },
  "signalingToken": "short-lived-jwt",
  "policy": {
    "audioOutput": true,
    "microphone": true,
    "clipboard": true,
    "persistent": true
  }
}
```

rootd validates:
- caller authorization via polkit/action policy;
- target user exists and is allowed for the portal identity;
- session mode is permitted;
- no quota is exceeded;
- all file paths and unit names are generated, not caller-supplied.

The server of a session is always the one this computer enrolled with; Root1 reads it from the enrolment and ignores
an address in the request. A computer in no account takes no remote session (`Error.NotEnrolled`).

## Systemd Units

Virtual sessions use generated transient units:

```text
appmage-remote-session@<sessionId>.service
appmage-remote-media@<sessionId>.service
appmage-remote-input@<sessionId>.service
```

Responsibilities:
- Session unit owns Wayfire/AppMageOS shell lifecycle.
- Media unit owns `appmage-remote-sessiond`.
- Input unit owns the compositor-scoped keyboard and pointer broker. It uses
  wlroots virtual keyboard/pointer protocols when the compositor exports them
  and otherwise uses Wayfire's local `ipc` + `stipc` interface. Private
  headless Wayfire sessions must load both plugins. The unit keeps
  `/run/user/<uid>` visible because both compositor backends are Unix sockets
  below that directory; `ProtectHome=yes` is invalid for this unit because it
  masks `/run/user` as well as home directories.
- Both units include session id, user uid, and mode in structured logs.
- Resource controls are set per session: CPUWeight, MemoryMax, IOWeight, and
  RuntimeMaxSec for non-persistent sessions.

## Persistence And Reconnect

Persistent virtual sessions survive browser disconnect.

The client exposes three distinct operations:
- **Disconnect** closes only the browser peer connection and leaves the private
  desktop running.
- **Reconnect** obtains fresh short-lived browser and TURN credentials and
  attaches a new peer connection to the existing session.
- **End private desktop** closes media and input workers, terminates the
  Wayfire/PAM/logind session, removes runtime descriptors, and closes the
  portal audit record.

PAM moves the authenticated helper and compositor into a logind session scope,
which is outside the wrapper unit's cgroup. Teardown therefore identifies the
session by its `appmage-remote/<sessionId>` TTY and explicitly calls
`loginctl terminate-session`; stopping only the wrapper unit leaves a false
active-user conflict and is not a valid logout implementation.

Private sessions share the target UID's systemd user manager. Before starting
desktop services after authentication, the login supervisor must run
`systemctl --user daemon-reload`, clear failed units, import the new private
`WAYLAND_DISPLAY`, and only then start portals and the shell. Otherwise an old
private compositor logout can leave restart limits exhausted against a dead
Wayland socket.

State kept by rootd/session service:
- session id;
- user;
- mode;
- current display target;
- media worker state;
- created systemd units;
- reconnect token id;
- last connected time.

Reconnect starts a new WebRTC peer connection to the existing session. It must
not restart Wayfire unless the session unit died.

AgentManager currently owns live signaling state in memory. A manager restart
invalidates those peers; OSPortal must mark pre-restart records interrupted or
reconcile them against rootd's `RemoteSessionList` before offering reconnect.
Production completion requires generation-based startup reconciliation so
stale audit rows can never remain `active` after control-plane state loss.

## Security Model

- No broad shell-command root API.
- No media worker accepts unauthenticated control messages.
- All session descriptors are short-lived and signed by AgentManager.
- Input injection is denied until session state is `connected` and authorized.
- Who may see and control a shared screen, and when the person at the computer is
  asked: [Device permissions](../../../../specs/device-permissions.md#3-remote-desktop).
- The worker sends its relay token in a header, never in an address, and no
  program it starts holds its screen capture.
- OSPortal resolves portal-user-to-Linux-user assignments on the server. A
  browser-supplied username is never authoritative, and administrators may
  target only OS identities assigned to the selected machine.
- Subscription administrators manage those mappings from the machine detail
  page's **Machine Access** section. Each enabled portal user has one explicit
  Linux username. Saving updates machine visibility and remote-target policy
  together; it does not create a Linux account or bypass PAM. Administrators
  can manage every machine in their subscription, never machines belonging to
  another subscription.
- Private login is created by the machine agent through a native PAM helper.
  The target desktop and media worker run as the authenticated UID; no
  browser-supplied identity and no `runuser` shortcut can bypass PAM.
- Microphone access requires browser permission and OSPortal policy.
- Logs must never include SDP secrets, ICE credentials, JWTs, clipboard content,
  or keystrokes.

## Machine-Level Remote Login

Private login must work before any desktop user logs in. A dedicated
`appmage-machine-agent.service` therefore owns the enrolled machine control
channel under an unprivileged system account. It may request only allowlisted
rootd operations and does not host desktop RPC services.

1. AgentManager authorizes portal identity, machine assignment, and mode.
2. The machine agent asks rootd to start a headless AppMage greeter and media
   worker.
3. Credentials travel inside the encrypted WebRTC data channel to the
   root-owned login supervisor; OSPortal and AgentManager never receive them.
4. PAM authenticates and activates `systemd-homed`, then starts
   `appmage-start-session` in a real logind session scope.
5. rootd binds that session's media and input endpoints to the durable remote
   session record and retires the greeter worker.

Enrollment identity moves from `/var/lib/appmage/users/<uid>/` to a
root-provisioned machine credential readable only by the machine-agent account.
User-session runtimes must then stop creating duplicate machine connections.

The machine control plane is now implemented as a small Bun process rather
than another AppBuilder server. `appmage-machine-agent.service` runs as the
dynamic `appmage-agent` system account, reads mode `0600` credentials from
`/var/lib/appmage/machine-agent/`, and reuses the remote-session registry and
signaling classes. Its command allowlist contains only status and remote
session lifecycle operations. rootd provisions credentials atomically through
`RemoteAgentEnroll`, migrates the former per-user credential once through
`RemoteAgentMigrate`, and removes it through `RemoteAgentClear`. A public
enrollment marker causes user-session agents to yield control, preventing two
WebSocket owners for one machine.

The machine agent is enabled in the generated OS image under
`multi-user.target`; enabling it only from the development sync path is not
sufficient. On every boot, an enrolled machine agent publishes
`/run/appmage/machine-agent/enrolled` from its systemd-owned runtime directory
before opening the control channel. User-session agents use that marker to
delegate control. The marker is intentionally ephemeral while enrollment
credentials remain durable in `/var/lib/appmage/machine-agent/`: this prevents
stale delegation after de-enrollment and recreates the ownership assertion on
each boot. The image, full-sync, and live runtime paths must preserve this
single-owner invariant.

Development synchronization must produce the same filesystem result as a
generated image. Machine-agent binaries and units are copied into the writable
development `/usr`; polkit rules use their vendor path under `/usr/share`, and
PAM configuration is staged in `/usr/share/factory/etc` then applied by
`appmage-etc-sync`. A full sync handles any active subsystem sysext before
restarting rootd, polkit, and the machine agent. rootd also reconciles durable enrollment at startup by starting the
machine agent when its root-provisioned credential exists. This idempotent
recovery covers late development synchronization without creating another
owner for the control channel.

The pre-login control channel, PAM handoff, and authenticated worker
replacement are implemented. Production readiness still requires completing
the validation matrix below, persistence/reconnect semantics, resource limits,
and multi-client load testing.

## Implementation Plan

1. **Documented design and API contracts.**
2. Replace old compatibility command handling with
   `create-remote-session`, `remote-session-signal`, `resize-remote-session`,
   and `close-remote-session`.
3. Add `RemoteSessionService`, `RemoteDisplayTarget`, `RemoteSessionRegistry`,
   `RemoteRootClient`, and `RemoteSignalingBridge`.
4. Add rootd typed `RemoteSession*` methods and polkit actions.
5. Add systemd templates for `appmage-remote-session@.service` and
   `appmage-remote-media@.service`.
6. Create Bun `appmage-remote-sessiond` worker skeleton with signaling and a
   GStreamer synthetic video/audio test pipeline.
7. Replace synthetic video with PipeWire capture from the AppMage session.
8. Add dynamic display target handling and virtual output resize or controlled
   restart fallback.
9. Add input data channel with compositor-scoped wlroots virtual
   keyboard/pointer backend. **Implemented.**
10. Add desktop audio output.
11. Add microphone input to PipeWire virtual source.
12. Add clipboard and persistent reconnect. **Disconnect/reconnect/end
    lifecycle implemented; control-plane restart reconciliation remains.**
13. Remove the compatibility remote-desktop bridge from the default path.
14. Run enrollment/control through the dedicated machine agent and narrow
    remote-session polkit action. **Implemented.**
15. Add the headless greetd/PAM authentication exchange and replace the
    `runuser` virtual-session launcher. **Implemented with native PAM and a
    browser-rendered pre-login surface.**

## Validation Matrix

| Scenario | Required Result |
|---|---|
| Local VM display login | AppMageOS desktop remains visible locally |
| Browser shadow session | Browser sees and controls the local AppMageOS desktop |
| Two remote users | Each gets an independent AppMageOS desktop |
| Local + remote same user | Policy determines shadow vs virtual session; no accidental takeover |
| Mobile portrait | Virtual session resizes and shell remains usable |
| Mobile landscape/fullscreen | Output resizes without scrollbars or oversized canvas |
| Audio output | Session audio plays in browser only for authorized viewer |
| Microphone | Browser mic appears as input device in the remote session |
| Reconnect | Persistent session resumes without restarting Wayfire |
| Worker crash | Only that remote session disconnects; OS agent and other sessions survive |
