---
title: Capture Backend (Screens, Windows, Cameras, Audio)
description: One capture path for recording, streaming, previews and Studio — compositor mirrors, per-window capture through the portal, GPU recording in appmage-streamd, and the source model that includes webcams.
guide: architecture
version: 0.1.2
last_updated: 2026-12-23
maturity: preview
---

# Capture Backend

Every consumer that needs pixels from the desktop — the Screenshot
recorder, remote-desktop streaming, Studio capture, dock and overview
previews — uses the pieces below. Nothing else may open its own capture path
(no `wf-recorder`, no direct `zwlr_screencopy` client).

## Pieces

| Piece | Where | Does |
|---|---|---|
| Frame renderer | `subsystems/wayfire-remote/src/common/frame-renderer.hpp` | Renders one view, or one workspace, into an offscreen buffer; tracks damage and keeps off-screen surfaces ticking |
| Mirrors | `wayfire-remote/src/mirror/` (`appmage/mirror-set`, `-remove`, `-clear`) | A live, input-transparent copy of a window or workspace drawn by the compositor into a rectangle above everything; optional card background and padding. Zero copy, no capture client |
| Event stream | `wayfire-remote/src/events/` (`appmage/list-views`, `appmage/subscribe-input`) | Views with ids/geometry/state; pointer, button, axis, key (printable keys reported only as `char`) and view events on `CLOCK_MONOTONIC` ms |
| Window capture | `wayfire-remote/src/capture/appmage-capture.cpp` (plugin `appmage-capture`, not unloadable) | `ext-foreign-toplevel-list` + `ext-foreign-toplevel-image-capture-source`, so the screen-share portal can share one window. Restricts capture globals to trusted clients |
| Source chooser | `mkosi.extra/usr/lib/appmage/appmage-capture-chooser` | xdg-desktop-portal-wlr `dmenu` chooser: answers `appmage-streamd` only, which offers its target on a socket in `$XDG_RUNTIME_DIR/appmage/capture-offers/`; without one, nothing |
| Screen-share question | `appmage-streamd --capture-portal` (`src/capture_portal.rs`, `appmage-capture-portal.service`), `helpers/os-config/ScreenShare.js` | The portal's ScreenCast and Screenshot backend: asks the person before any other program gets the screen |
| Recorder | `appmage-streamd --record-out` (`src/record.rs`) | Portal/camera → PipeWire → GPU encoder → MP4, plus audio tracks |
| Source list | `DesktopWindowRpc.listCaptureSources` (`helpers/capture-sources.js`) | Screens, windows, cameras, microphones, desktop audio — each with the `spec` the recorder takes |

## Source model

One shape for every source: `{ kind, id, label, spec, ... }`.

| kind | spec (`--record-video` / `--record-audio`) | discovered from |
|---|---|---|
| screen | `screen:<output>` (or `screen`) | compositor state (`appmage/get-state` targets, `layoutX/Y`, logical size) |
| window | `window:<identifier>` | `appmage-capture/list-windows` (ext-foreign-toplevel identifier) |
| camera | `camera:/dev/videoN`, or `camera:pw:<node>` for PipeWire-only cameras (libcamera) | `/sys/class/video4linux/*/{index,name}` (index 0 only — the other nodes are metadata); `pw-dump` |
| microphone | `mic` or `mic:<source>` | `pactl -f json list sources` |
| desktop-audio | `desktop` | default sink monitor |

Cameras with a V4L2 node are recorded through V4L2: WirePlumber only lets
portal-approved clients open its camera nodes (`target not found` otherwise).

## Recording

```
appmage-streamd --record-out FILE --record-video SPEC [--record-audio SPEC]...
  [--record-cursor hidden|embedded|metadata] [--record-fps 60] [--record-bitrate-kbps N]
  [--record-crop x,y,w,h --record-crop-reference W,H] [--record-encoder auto|hardware|software]
  [--record-source auto|pipewiresrc|appmage] [--record-max-seconds N]
```

- Portal sources offer the target to the chooser, then open a ScreenCast
  session (`types` 1 screen / 2 window, `cursor_mode` as asked).
- Video: upstream `pipewiresrc` (dma-buf, straight to the GPU) first, then our
  `appmagepipewiresrc` (system memory; also used for crops, `videocrop`).
  A crop begins at the area's own first pixel at every scale; only its size is made
  even, for the encoders (`crop_edges`).
  Encode `vapostproc → NV12 bt709 → vah264enc` (High), else `x264enc`/`openh264enc`.
  BT.709 limited range is converted explicitly.
- Container: robust MP4 (`mp4mux reserved-moov-update-period=1s`): the header
  is rewritten every second, so a killed recorder leaves a playable file.
  Fragmented MP4 was dropped: one-frame fragments from still windows trip a
  qtmux rounding bug.
- Status on stdout, one JSON object per line: `started` (with
  `baseTimeMonotonicNs`, `firstFrameMonotonicNs`, `encoder`, `source`),
  `stopped` (`frames`, `seconds`) or `error`. File PTS + `baseTimeMonotonicNs`
  = capture time on the same clock as the compositor event stream.
- Stop with SIGINT/SIGTERM. A watchdog exits if the file has not finished
  12 s after a stop, or no frame arrived in 45 s (a GStreamer source can block
  in its start, where nothing else is checked).
- Variants that fail before the first frame fall through to the next; a source
  that will not start is not retried with other encoders.

The Screenshot app's recorder (`SystemRpc.startScreencast` →
`helpers/screencast-session.js`) runs this with `--record-cursor embedded`. A
region is recorded from the output holding its centre and cropped; readiness is
the recorder's `started` line, not the file appearing.

## Window capture details

- The source advertises exactly the size the renderer allocates (Wayfire
  truncates the box to whole logical pixels before scaling). Computing it
  separately (`ceil(692.4 × 1.25)` = 866 vs 865) failed every copy.
- An idle window produces no damage. While a frame is requested the source
  re-sends the window every 500 ms: xdg-desktop-portal-wlr 0.8 can lose a frame
  when its PipeWire stream pauses mid-copy and would otherwise wait forever.
- The chooser keeps its last decision in
  `$XDG_RUNTIME_DIR/appmage/capture-chooser.json` (offered lines, request,
  chosen line) for diagnosis.
- In-shell app windows all carry the shell's app id; their title ends with
  ` - <appId>`. `DesktopWindowRpc.setPreviewMirror` matches on that.

## Trusted clients

`appmage-capture` hides screencopy, export-dmabuf, the ext image-capture and
toplevel-list globals from every client except: `/usr/bin/shell`,
`/usr/lib/xdg-desktop-portal-wlr`, `/usr/lib/xdg-desktop-portal`,
`/usr/bin/appmage-*`, `/usr/lib/appmage/*`, `grim`, `wf-recorder`, uid 0, and
prefixes listed in `/etc/appmage/capture-trusted-clients`. Others use the
portal. `APPMAGE_CAPTURE_UNRESTRICTED=1` disables the filter.

## Other programs: the question

A program or website that asks the desktop portal for the screen gets it only
after the person at the computer said yes.

- **Every time, for one time.** The question lists the monitors; "Don't share"
  is the default. No answer within 60 s, Escape, a locked screen, the login
  screen and every error are a no. After a no nothing is asked for 5 s, and
  there is one question at a time. When the request ends, so does its question.
- **The name** a program gives itself is shown as not verified, with its
  program file.
- **Pictures** through the Screenshot portal: the same question. When the
  person draws the region or picks the colour, that is the yes. Pictures go to
  `$XDG_RUNTIME_DIR/appmage/portal-pictures/`, readable by the person only, a
  new name each time, removed after 10 minutes.
- **Our own captures are not asked about.** They are recognised by the program
  file of the asking process, never by a name, a target or the environment.
  They don't depend on the question: when its program is missing, crashes or
  hangs, `appmage-streamd` goes to the wlr backend itself, and other programs
  get nothing.
- Installed apps have no session bus, so they can't start a capture of ours
  (`tests/installed-app-session-bus.test.js`).

Limits: this covers the portal. A program that runs without a sandbox has the
person's own rights and is not held back by it. Single windows can't be chosen
yet. A website is asked about twice, by the Browser and here.

## Cursor

Software cursors draw the pointer into every frame, so nothing can leave it out.
`appmage-compositor-prepare` runs at every login and picks hardware cursors on
physical GPUs (amdgpu, i915, xe, nouveau, …) and software cursors otherwise
(QEMU, VMware, simpledrm); `/etc/appmage/compositor-cursor` overrides. The
session scripts set `WLR_NO_HARDWARE_CURSORS` to `0` or `1` explicitly — never
unset: a systemd user manager that outlives a logout keeps the value it started
with, and `unset-environment` cannot remove it. The login screen
(`start-login-shell`) applies the same decision; it used to inherit `1` from
`/etc/environment`, which no longer sets it.

For a capture that shows the pointer, wlroots draws it into the screen's picture
and leaves it there afterwards, until the pointer's image changes; every capture
without the pointer would have it too. `appmage-capture` gives the pointer back to
the hardware within about half a second after the last such capture ended
(`pointer-after-capture.hpp`, `just test-pointer-after-capture`).

VMs keep software cursors. With QEMU's GL virtio GPU a hardware cursor reaches
QEMU as a top-down GL resource and is shown upside down and offset
([qemu#2315](https://gitlab.com/qemu-project/qemu/-/issues/2315), fixed upstream
in 2026, not in Ubuntu's QEMU 8.2), and the viewer keeps showing that image
after login. The dev VM launcher also passes `-spice agent-mouse=off`: SPICE's
agent mouse injects positions through spice-vdagent's uinput device sized to the
(scaled) Xwayland screen, so at 1.25 scale the guest pointer drifted away from
the host one; the virtio tablet maps correctly at any scale.

## Previews

- Dock window previews (`OsWindowPreview`, overlay component
  `window_preview`): hovering a running app's dock icon opens a card with one
  live tile per window (title, icon, close button; click focuses that exact
  window, × closes it through `DesktopWindowRpc.performAction`). Each tile's
  picture is a compositor mirror (`window-preview:<n>`) placed over it.
  - The card lives in the shared system overlay, so it works whatever the
    dock's surface size (a dock inside a 48 px panel cannot show an HTML popup).
  - It is a *passive* transient (`lane: "passive"`, no keyboard grab, no
    full-screen input): only the card's own rectangle takes the pointer
    (`OverlayInteractionRegionManager`, released with `releaseOverlayRegion`
    on close). The dock underneath keeps its hover, so moving to another icon
    swaps the card, and the panel ignores passive surfaces for its
    `activeOverlay` state.
  - The dock reports `anchorHover` as the pointer enters and leaves its icon;
    the card closes 280 ms after the pointer is on neither. Any menu or panel
    opening replaces it.
  - Group icons by installed application ID. Preserve each native app ID
    from the window list through the dock state and transient request. Use
    that identity for both measuring and drawing, including guest windows.
    Shared shell hosts still use the logical app ID embedded in the title.
    Within a group rank duplicate titles separately per compositor app ID.
    Activating and closing use the original toplevel and incarnation.
  - Windows with identical titles and native IDs are matched by order, so their
    thumbnails may swap; window ids are not yet shared between the dock's
    toplevel list and Wayfire view ids.
- Workspace overview: one workspace mirror per card (`overview:<n>`), cleared
  on deactivate. Known defect: the mirror uses Wayfire's
  `workspace_stream_node_t`, which renders every layer including OVERLAY, so
  each preview contains the overview itself and the other mirrors (recursion,
  wrong scale). Fix written, not yet live: `appmage::workspace_layers_node_t`
  (`src/common/workspace-layers-node.hpp`) renders only WORKSPACE, BOTTOM and
  BACKGROUND, like GNOME's thumbnails, and regenerates on scene-root changes.
  Deploying it needs a new login: the plugin has `GNU_UNIQUE` symbols, so
  `dlclose` is a no-op and editing the plugin list reloads the old code.
- Mirrors belong to the IPC connection that created them; the session server
  holds one long-lived connection (`helpers/compositor-session.js`). If it
  drops, `compositor-mirrors-reset` is emitted and owners set them again.

## Measured (test laptop, Ryzen/amdgpu, 1920×1080 at 1.25)

10 s full-screen recording with continuous motion and desktop audio:
recorder 6 % of one core, compositor 5 %, portal ≈0; 306 frames (the CSS test
animation itself ran at ~30 fps; the portal negotiates 60). Idle window: ~2 fps
keepalive.

Frame rate is damage-driven: the memory path (`appmagepipewiresrc`) records
up to ~60 fps while the screen changes (an avatar walk measured 328 frames in
5.5 s, median gap 17 ms); the GPU path (`pipewiresrc`, dma-buf) measured 30.
A low take frame rate means the recorded surface redrew slowly — e.g. the
avatar renderer dropping to its 20/8 fps tiers (fixed: ACTIVE while speaking).

## Open

- Studio capture command with the event log, recording indicator.
- Dock preview titles update live while the card is open (as on Ubuntu): the
  card renders the titles from when it opened; subscribe it to the dock's
  running-state updates and patch titles in place.
- VM validation (software cursors, software encode).
- Multi-output: mirrors use the output passed (or the focused one); the dock
  origin heuristic assumes the dock's output.
- The screen-share question: choosing a single window, and a sign while another
  program has the screen.
