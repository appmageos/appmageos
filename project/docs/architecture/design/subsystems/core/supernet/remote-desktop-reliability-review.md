---
title: Remote Desktop Reliability Review
description: End-to-end review of the remote desktop path as implemented (browser to OSPortal to machine agent to Root1 to the media worker), the failure modes measured on 2026-12-04, and the architecture changes for a reliable experience.
status: active
author: architecture-team
date: 2026-12-04
guide: architecture
version: 0.1.0
last_updated: 2026-12-04
maturity: concept
---

# Remote Desktop Reliability Review

Written from the implementation and live measurements on the test laptop (2026-12-04),
not from [Remote Desktop Architecture](remote-desktop-architecture.md), which
has drifted from the code in places (see W3).

## The path as implemented

```
Viewer (OspRemoteDisplay, browser)
  RPC -> OSPortal (RemoteSessionRpc)            35 s request timeout
    Redis -> OSPortalAgentManager               session registry in memory
      agent WS -> appmage-machine-agent (Bun)   RemoteSessionService, registry in /run
        D-Bus -> appmage-dbus-server (Root1)    remote_sessions.py: descriptor, systemctl
          systemd -> appmage-remote-media@<id>  root unit, KillMode=control-group
            bash appmage-remote-sessionctl media    supervisor loops, descriptor edits
              runuser -> appmage-remote-sessiond -> appmage-streamd (Rust, GStreamer)
                portal ScreenCast -> xdg-desktop-portal-wlr -> PipeWire (video)
                pulsesrc (desktop audio), pactl modules (remote microphone)
                WS -> AgentManager relay <- WS viewer       (SDP/ICE, one browser socket)
  WebRTC media/data channels: viewer <-> streamd
```

A browser reconnect (reload, network blip, ICE failure) runs the whole chain and
**restarts the media worker**: new portal session, new PipeWire streams, new
Pulse modules, new encoder, new `webrtcbin`.

## Failure modes found

### Control plane

- **C1. Every reconnect rebuilds all media resources.** The worker restart is
  the amplifier for every other fault: hundreds of portal sessions, PipeWire
  streams and Pulse modules were created and destroyed during one restart loop.
  It also makes recovery slow (2 s best case, 30 s when capture stalls).
- **C2. A timeout was treated as "session gone".** The manager deleted the
  session on any reconnect error and the viewer then opened a new session,
  which closed its window. Fixed (fb4d11f7): no answer keeps the session and
  the viewer retries.
- **C3. No end-to-end visibility.** The machine agent and Root1 log nothing
  per reconnect; browser logs never reach a server; there is no attempt ID
  across the hops. A 24 s gap could only be placed by elimination.
- **C4. Unaligned timeouts.** OSPortal and the manager both use 35 s, Root1's
  `systemctl` 30 s, the worker's PLAYING wait 30 s; the viewer has no bound of
  its own.

### Worker lifecycle

- **W1. The worker escapes its unit.** `runuser` opens a logind session scope,
  so streamd and its children run outside the unit's cgroup; stopping the unit
  cannot reap them. Measured: an orphaned `pactl subscribe` under PID 1 per
  killed worker.
- **W2. Server-side resources are not owned by the worker.** The remote
  microphone is two Pulse modules (null-sink, remap-source) plus a default
  source switch. A worker that is killed or crashes leaves them loaded; the
  next one loads duplicates with the same names. Measured: two full sets.
- **W3. Worker start restarts the desktop portal.** In the shadow path,
  `sessionctl` runs `systemctl --user restart xdg-desktop-portal-wlr
  xdg-desktop-portal` whenever a user is logged in, contrary to the documented
  contract. It ends every capture in progress and churns the portal
  (`xdg-desktop-portal-wlr` grew from 11.6 MB to 136 MB).
- **W4. A media unit outlives its session.** With no start limit, a unit whose
  descriptor is gone restarts forever (status 2 every 1 to 30 s). Measured.
- **W5. Signaling waits on capture.** streamd sends the SDP answer only after
  the pipeline reaches PLAYING; a stalled capture held it 30 s and the viewer
  showed "negotiating media" with no error.
- **W6. No health signal.** A worker whose capture is dead stays `active`.
- **W7. Supervisor in shell.** The session state machine is split across bash
  (polling `/run/user/*` every 0.5 s, inline Python descriptor edits,
  `chown -R`), Python Root1, Bun and Rust.

### Host

- **H1. The audio server wedged.** New Pulse and PipeWire streams created no
  data while existing ones ran; echo-cancel nodes showed ~62 000 errors. A
  user audio-stack restart cleared it. This is also why the 2026-12-04
  in-process pipeline rebuild "failed": both capture sources timed out on a
  degraded host, so that measurement does not show a per-process limit and must
  be repeated on a healthy stack.
- **H2. Wi-Fi power saving was on** (test laptop, iwlwifi). A ~24 s stall started
  the day's failures. Turned off live; not persistent.

### Viewer

- **B1. Zombie viewers.** A reconnect announced a close; the overlay destroyed
  the viewer while the reconnect connected it anyway. Two viewers then took
  turns restarting the worker every 5.0 s. Fixed (fb4d11f7).
- **B2. Many independent reconnect triggers** (ICE failed 3 s, worker restart
  wait 4 s, input channel 1 s, tab visibility, backoff), each able to start a
  reconnect. Now serialized, but still not one state machine.

## Session modes

The three modes run on three different runtime models; each finding applies
as marked.

| | Shadow | Virtual (private) | VM console |
|---|---|---|---|
| Created by | Root1, `appmage-remote-media@` | Root1, `appmage-remote-session@` (login supervisor, Python) + `-media@` + `-input@` | machine agent → system `appmage-streamd` daemon over its control socket; no unit per session |
| Worker launch | `runuser` as the desktop user (W1) | pre-login `runuser -u appmage-agent`, authenticated `runuser` as the user (W1) | inside the shared daemon |
| Reconnect | restarts the media unit (C1) | restarts the media unit; pre-login worker replaced by design | Root1 has no descriptor for it: reconnect answers "not found", so the manager ends the session (to verify) |
| Portal | must attach to the running one; `sessionctl` restarts it (W3) | restarts the new user's own portal at login (allowed) | none (SPICE) |
| Audio leftovers | remote-mic modules (W2) | per-session null sink, unloaded only on the supervisor's normal path; remote mic too | inside the daemon |
| Cleanup on close | units stopped, directory removed | units stopped, PAM login ended, directory removed | `CloseSession` over the socket; a lost close leaves the session in the daemon |

Shadow has two sub-paths: a user logged in (the worker runs as that user) and
the greeter (`sessionctl` runs the worker in the background and polls
`/run/user/*` every 0.5 s to hand over to the user who logs in, writing the
descriptor and restarting the portal). Private sessions go pre-login worker →
authenticated worker → back to pre-login on logout, each a media-unit restart.

Mode-specific risks:

- **V1.** A private session's login supervisor owns the PAM-started compositor
  and its audio sink; the sink is removed only when the supervisor sees the
  compositor exit. A supervisor killed by a unit stop leaves it to the user
  manager's own end.
- **M1.** VM sessions share one daemon process: one crash ends every VM
  stream, and nothing outside the daemon can see or reap a VM session.
- **M2.** VM reconnect goes through Root1's descriptor lookup, which only
  shadow and private sessions have.

## Target architecture

1. **A session's media service is long-lived; peers are cheap.** Capture,
   desktop audio and encoders start once per session. Each browser peer gets
   its own `webrtcbin` branch off a `tee` after the encoder; a reconnect adds or
   replaces that branch and requests a keyframe. The worker restarts only when
   the worker itself fails. (Repeat the rebuild measurement first: H1.)
2. **Every resource has an owner that cleans up without the worker's help.**
   - Worker processes stay in the unit's cgroup: drop privileges with
     `setpriv` (as the input worker already does), never `runuser`.
   - The remote microphone becomes a PipeWire node owned by streamd's own
     connection (it disappears when the process does), or at minimum: idempotent
     creation (unload same-named leftovers first) plus an `ExecStopPost` sweep.
   - Child processes die with their parent (`kill_on_drop`, `PR_SET_PDEATHSIG`).
   - A media unit exits for good (`RestartPreventExitStatus=`) when its
     session descriptor is gone.
3. **The desktop portal is never restarted by a session.** Shadow attaches to
   the running portal; only a private session's own new compositor may
   restart its own user's portal.
4. **Fast, explicit failure instead of silent waits.** `worker-ready` only
   after the first captured frame; a capture that does not start within 5 s is
   reported to the viewer (`media-failed` with the reason) and ends the worker;
   a systemd watchdog fed by frame arrival catches capture that dies later.
5. **One attempt ID through every hop** (viewer, OSPortal, manager, agent,
   Root1, streamd), logged at each step with its duration; viewer warnings
   forwarded to the server log.
6. **Host settings for hosts that serve sessions:** Wi-Fi power saving off.
7. **Viewer: one connection state machine** with a single reconnect
   scheduler; every trigger reports into it.
8. **One runtime model for all three modes.** Every session, VM consoles
   included, is a systemd-supervised worker with a descriptor that Root1 owns,
   so reconnect, close, cleanup and health work the same way. The shared
   daemon keeps only what is truly shared, if anything.

## Progress

- **Steps 1 to 3 (2026-12-04, 775e3ffa):** done and verified on the test laptop. A `kill -9` of streamd
  leaves no modules or processes; the unit restarts once; the viewer renegotiates in 1.5 s.
- **Step 4 (2026-12-04): a reconnect keeps the worker.** Measured on a healthy stack: an
  in-process `webrtcbin` swap works; the H1 failure was the host. The manager asks Root1 to rejoin a
  worker with a live relay link; streamd replaces only the `webrtcbin` (25 to 30 ms), capture
  and encoders keep running. Three reloads: 0 worker restarts, connected 0.25 to 1.2 s after the
  offer, desktop visible about 2 s after the page loads. One trap, found by the first live test:
  a replacement peer answered while H264 already flows matches the browser's offer against the
  live caps (exact `profile-level-id`, High on VA encoders) and answers video `inactive`. It is
  answered with the capsfilter's generic caps before its inputs are linked
  (`swap_webrtcbin`, test `a_replacement_peer_answers_like_the_first`). A single `tee` for
  several simultaneous viewers is not needed while a session has one browser.

- **VM consoles (2026-12-04):** a reload rejoins the console in the shared daemon (`RemoteSessionService._reconnectVmSession`); a console whose relay link failed is closed and recreated with a fresh token. The daemon no longer exits on a fatal media error: it ends only that session (`end_session`, exit only for a per-session worker). Frames are letterboxed (`videoscale add-borders=true`) and pointer input is mapped through the letterbox (`letterbox_to_guest`).
- **Remote microphone (2026-12-04):** every source links the browser's audio track through `link_incoming_microphone`, for the first peer and each replacement (tests `a_replacement_peer_keeps_the_microphone`, with guest audio sharing the m-line). The viewer had dropped the microphone on every reconnect; it now keeps the user's choice per tab and session (sessionStorage) and re-attaches it on each new peer.
- **Deploy note:** VM consoles run in `appmage-streamd-system`; installing a new `appmage-streamd` binary by hand must restart that unit (`just sync` does), or VM consoles keep the old code.

Open follow-ups: VM console sharpness (encode at the guest's settled size, never upscale); remote clipboard (advertised but not implemented on the host); step 5 (viewer state machine); step 7 (VM consoles as per-session workers).

## Order of work

| Step | Change | Fixes |
|---|---|---|
| 1 | `setpriv` launch, child death signals, idempotent microphone + stop sweep, no portal restart, unit exits when descriptor gone | W1 W2 W3 W4 |
| 2 | Bounded start: ready after first frame, `media-failed` to the viewer, watchdog | W5 W6 |
| 3 | Attempt IDs and per-hop timing logs, aligned timeouts | C3 C4 |
| 4 | Persistent capture, per-peer `webrtcbin` (done 2026-12-04) | C1 |
| 5 | Viewer connection state machine; supervisor logic out of bash | B2 W7 |
| 6 | Persistent Wi-Fi power-save policy; audio-graph health check | H1 H2 |
| 7 | VM consoles as per-session workers with descriptors; verify VM reconnect first | M1 M2 |

Step 1 applies to shadow (both sub-paths) and to the pre-login and
authenticated private workers; each change is tested in all three modes.
