---
schemaVersion: 1
id: architecture/design/ui/monitors
title: Monitors
description: Everything about using one or more monitors - panels, virtual desktops, moving windows, ultrawide screens, picture settings, laptops and projectors, hardware limits - what is required, how each part is done and what Wayfire 0.11.0 allows.
guide: architecture
version: 0.1.0
created: 2026-12-23T00:00:00.000Z
updated: 2026-12-23T00:00:00.000Z
tags: [monitors, wayfire, compositor, panels, display]
links:
  - architecture/design/ui/desktop-shell-integration-architecture
  - architecture/design/ui/window-placement-tiling-and-layouts
last_updated: 2026-12-23
maturity: planned
---
# Monitors

Requirement: using monitors is complete. Any number the hardware can run works, of any shape: laptop, projector,
portrait, ultrawide and curved. Everything is translated, reachable from the keyboard, right in right-to-left text,
and available to the Assistant through the shared commands.

Parent task: TASK-1022. Each section names its task. **Addition** marks what goes beyond the requirement. The facts
about Wayfire were read in its 0.11.0 source; a sentence says so where something was also tried.

What exists already is in [Desktop Shell Integration](desktop-shell-integration-architecture.md): wallpaper on
every monitor, arrangement in Settings, remembered sets, overlays on the clicked monitor beside the clicked applet.

## 1. Fixes (0.3.1)

### Remote desktop shows one monitor and controls that one (TASK-1031)

Requirement: a session starts on the main monitor. A click or touch lands where it was made in the picture. When the
shown monitor is unplugged the session goes on, on the new main monitor. Another monitor being unplugged changes nothing.

- **The fault**: positions arrive as fractions of the picture, which is one monitor. The virtual pointer had no
  output, so the compositor spread them over all monitors together. The shown monitor was the first in a list.
- **By name**: `appmage-streamd` works out the main monitor by the desktop's own rule and asks the portal's chooser
  for it by name. Without a request the chooser also gives the main monitor.
- **Pointer**: `appmage-streamd` names the monitor to the input broker (`pointer-output`), which binds the virtual
  pointer to it (`create_virtual_pointer_with_output`). Wayfire then maps with its place, scale and rotation. A
  phone's touchpad steps stay on it too. The viewer sends touches as pointer positions, so there is one path.
- **Menus and the sign that says the computer is being viewed**: menus open on the monitor that was clicked, which is
  the shown one. The sign is in the main monitor's panel, so in the picture.
- **Rotation**: the captured frame is what is sent to the monitor, so it lies on its side; it is turned upright.
- **Unplugged**: a capture whose monitor is gone ends silently and the last frame would stay. The broker program
  tells every change of the monitors (`--watch-monitors`), so nothing is polled. The worker sends `monitor-changed`
  and ends. Its replacement shows the new main monitor. Between the two, no position reaches any monitor.
- Turning the shown monitor or changing its resolution also starts the picture again (**addition**: the running
  capture has the old shape).

### A remote session closes at once and shows a still screen

Requirement: a connected session ends within a second, however it is closed. A screen on which nothing moves is shown
too, also to a viewer that joins later, after a pause, after the screen slept and after its size changed.

- **Closing**: the capture waited without a limit for its first frame. It now stops waiting when it is told to stop.
  If closing still takes longer than 0.8 seconds, for example because the sound server does not answer, the worker
  ends itself (**addition**).
- **A still screen**: the compositor sends a capture only what changed since that client's last frame. The portal's
  client lives as long as the desktop, so only the first session after sign-in got a full picture. The worker now has
  the compositor draw the monitors once more, by a request to the magnifier plugin (`appmage-a11y/set`) that sets
  nothing. That plugin is in every desktop, so no new plugin code is needed.

### A question is seen, or it was not asked

Requirement: what a person asks for never stays invisible, and a question that could not be shown is not a refusal.

- When the overlay does not reach the monitor it was called from, or is on none, it goes to the main one within about
  a second.
- The overlay reports a question once it is drawn and on a monitor. Without that report within five seconds the
  question ends as `QUESTION_NOT_SHOWN` (`server/desktop/PersonQuestion.js`) and is logged. The caller says "could not
  ask": `COULD_NOT_ASK` to an app, `DEVICE_QUESTION_NOT_SHOWN` to a device (`DEVICE_SCREEN_LOCKED` when the screen is locked), `CAMERA_QUESTION_NOT_SHOWN` to the phone's camera. Nothing is allowed,
  nothing is remembered, and it may be asked again at once. A question that waited behind another one until its time
  was up counts the same.
- Only an answer the person chose lets anything in (a device, a phone camera, a
  site or an app). Every other ending refuses.

### Screenshot of an area (TASK-915)

The area is chosen on the monitor the tool opened on. The overlay knows its monitor, so its origin is that monitor's
position plus the panels' strips. An area does not span two monitors; the whole desktop is a separate choice.

### Mirroring keeps the picture's shape (TASK-1021)

Wayfire draws the main monitor's last frame over the whole other monitor and has no option for it. It then commits
that frame. wlroots announces every commit just before it is made (`wlr_output.events.precommit`), with the buffer.
Our plugin draws the picture again into that buffer: black, then the picture at its own shape, centred and turned
upright. Wayfire stays unchanged, and the copy stays a copy: no window, panel or pointer can be on it.

### Windows return to a monitor that comes back (TASK-1015)

Decision: they return. A window goes back to its place when its monitor is plugged in again or mirroring ends. It
stays where it is if the person meanwhile moved it to another monitor or virtual desktop.

- Our plugin notes each window's place when Wayfire announces that a monitor is going (`output_pre_remove`), and
  moves it back when the same monitor (maker, model, serial, connector) is added.
- Wayfire's own `preserve-output` plugin is not used. It takes the windows away with the monitor, so they cannot be
  reached until it is back.
- Places are kept for this session only.

## 2. Panels on each monitor (TASK-1023)

Requirement: a monitor has no panel, the same panels as the main monitor, or its own with their own position and
applets. The dock shows all windows or only its monitor's. The choice is in Settings > Display and in the panel's
menu. Desktop icons and widgets stay on the main monitor unless chosen. Default: the same panels on every monitor.

- **Model**: `display.json` `monitors[].panels` is `"same"` (default), `"none"` or a list like `panel.json`'s, so it
  is remembered per set of monitors. `monitors[].dockWindows` is `"all"` or `"monitor"`.
- **Surfaces**: `panel_<id>` on the main monitor, `panel_<id>@<output>` on others. The native shell pins a surface to
  the output it is created for. When its monitor goes, the surface is destroyed; it does not move to the main one.
- **No panel frees its space**: without the surface there is no exclusive zone.
- **Each copy**: clock, launcher button, tray, Quick Settings, workspaces of its monitor, dock. **Main monitor
  only**: notifications, Assistant pill opened without a click, desktop icons.
- **One action, one actor**: broadcasts reach every panel page. What acts on one (writing settings, the recording
  timer) is done by the main monitor's copy; the others only draw.
- **Cost**: to be measured before building, one web process per panel against `related-view` pages in one process.

## 3. Virtual desktops (TASK-1024)

Requirement: by default all monitors switch together. Settings offers two other ways: "Only the main monitor
switches" and "Each monitor on its own".

In Wayfire each output has its own set of workspaces and switches alone; this is what happens today.

- **Together**: a loop in our plugin sets the same workspace on every output in one go. "Go to desktop 2" then has
  one meaning for the keyboard, the Assistant and the overview. A monitor plugged in later joins on the desktop shown.
- **Only the main monitor**: the others keep what they show.
- **Each on its own**: the switcher and the overview name the monitor they act on.

Panels and other programs learn about desktops through the standard `ext-workspace-v1` protocol: one group with every
output when they switch together, one group for each output otherwise. We make no protocol of our own for this.

## 4. Moving windows (TASK-1025)

- Super+Shift+arrow moves the window to the next monitor in that direction, keeping its share of the screen. This
  key now moves nothing across monitors; check the shortcut list for conflicts before binding.
- The title bar menu has "Move to monitor" with each name.
- `appmage/set-view-geometry` and `appmage/place-next` take an `output`. This one path serves keys, menus, layouts,
  remembered places and the Assistant.
- An app reopens on the monitor it was on (with `rememberPosition`), else on the active one.

## 5. Ultrawide (TASK-1026)

A curved monitor needs nothing in software. For 21:9 and 32:9:

- **Zones by width**: `WindowSlots.js` stays the one place slots are computed. The set offered depends on the work
  area's shape: halves and quarters always, thirds and two thirds from 2:1, four columns and a centre column with two
  sides from 3:1.
- **Snap keys** go through sensible widths: Super+Left again and again gives half, two thirds, one third.
- **Zone picker** while dragging and from the keyboard. Wayfire's `grid` only knows halves and quarters, so the
  preview and drop of other zones need our plugin.
- **Where the person looks**: dialogs, launcher, Quick Settings and notifications have a maximum width. Launcher and
  Quick Settings open at the clicked applet; notifications can be moved to the centre third.
- **Panel width**: optional limit, centred. A panel narrower than its edge still reserves the whole strip.
- **Wallpaper**: cropped around a chosen focus point; default the centre.
- **Splitting one monitor into two or three**: not offered. An output is one connector in wlroots and Wayfire, and
  no Wayland compositor was found that splits one (searched December 2026). A pretend output would need its own
  frames, pointer edges, scale and screen capture. Zones and sharing one zone cover the use.
- **Sharing or recording one zone**: the region capture that screenshots and recordings use.

## 6. Picture settings (TASK-1027)

| Setting | How | Shown when |
|---|---|---|
| Refresh rate | `mode` | the monitor lists more than one |
| Variable refresh rate | `vrr` in `[output:…]` | the kernel says `vrr_capable` |
| 10-bit colour, HDR | `depth`, `hdr`; marked experimental | the monitor's EDID names it, and the renderer can (`hdr` needs colour transforms, which today means Vulkan) |
| Colour profile | `icc_profile` | always; the file is copied to the person's settings |
| Night light per monitor | one `wlsunset -o <name>` per monitor | more than one monitor |
| Brightness of an external monitor | DDC/CI, VCP code 0x10 | the monitor answers |

**Brightness and permissions.** `/dev/i2c-*` also reaches other chips, so no person or app gets access to it, and the
common `i2c` group and `uaccess` rules are not used. `org.appmage.Root1` gets two methods: read the brightness of a
connector, and set it to 0-100. The service finds the bus from the connector's own DRM device, writes only address
0x37 and code 0x10, and accepts no address, code or bus from outside. Writes are limited in rate, because monitors
keep the value in memory that wears.

## 7. Laptops and projectors (TASK-1028)

- **Lid closed** with an external monitor on: the session keeps running and the laptop's screen goes off. Without
  one it sleeps as today.
- **Super+P**: laptop only, mirror, extend, second only. A small overlay with four choices, usable by key.
- **Presentation mode**: no sleep, no lock, no notifications, until switched off or the projector is unplugged.
- **Presenter view**: an app can ask for a window on the other monitor through the app SDK.

## 8. Hardware limits (TASK-1029)

- We set no number of our own. The graphics driver's answer to a test of the wanted arrangement decides.
- When it refuses, Settings says in plain words that the graphics card cannot run one more monitor, or this
  resolution at this rate, and keeps the arrangement that worked.
- Docks and DisplayPort chains appear as more connectors. Two graphics cards, rotated and very high-resolution
  screens are checked on real hardware (TASK-1015).
- Memory and start-up time per extra monitor are measured and written here.

## 9. The Assistant and recording (TASK-1030)

Every action above is a shared command (`os-cfg` and the `os` tool from one definition): arrange, mirror, panels per
monitor, move a window to a monitor, picture settings, presentation mode. Screen sharing, recording and the Assistant
choose a monitor in the same way as remote desktop.

## 10. Choosing a monitor in remote desktop (TASK-1032)

Requirement: the viewer has a picker with the monitors' names, a small map of the layout and "All monitors" as one
picture scaled to fit. Following the active monitor is an option. A person with several screens can open one browser
window per monitor. A keyboard shortcut and a phone gesture change the monitor. A private session can have as many
screens as the viewer has, limited by the machine. The sign that says the computer is being viewed (the panel's
purple mark) is on the monitor being viewed, also when that one has no panel.

### Messages

Both sides ignore message types and fields they do not know. Nothing changes for a person until both sides are new.

| Message | From | Content |
|---|---|---|
| `worker-ready` (exists) | computer | `capabilities.monitor`: name of the monitor shown (0.3.1). `capabilities.monitorChoice: true`: the computer understands the messages below |
| `monitor-changed` (0.3.1) | computer | `monitor`, `reason`: `unplugged` or `reshaped`. `worker-disconnected` and a new `worker-ready` follow, as after any restart |
| `stream-pause` (0.3.1) | viewer | `paused`: true or false (also `stream-resume`). No video is captured, encoded or sent while paused; sound, input, clipboard, camera and the connection stay. Resuming needs no new offer and starts with a keyframe. Allowed from `worker-ready` on, also before the first offer. A new worker starts not paused. `capabilities.streamPause: true` announces it |
| `stream-paused` (0.3.1) | computer | `paused`: the answer |
| `monitors` | computer | after `worker-ready` and on every change: `list` of `{name, label, x, y, width, height, main}` in the layout's units, `shown`, `following` |
| `view-monitor` | viewer | `name`, or `all: true`, or `follow: true` |
| `view-monitor-result` | computer | `ok`, `shown`, or `code` with a message key |

| Viewer | Computer | What happens |
|---|---|---|
| old | new | the main monitor, clicks right; after unplugging, the viewer's usual "Restarting remote display" |
| new | old | no `monitorChoice`: the picker is hidden |
| new | new | everything |

- **Changing the monitor** keeps the connection: the computer replaces the capture behind the encoder and binds the
  pointer again before the first new frame leaves. Input made on the old picture is dropped by its sequence number.
- **All monitors** is one picture composed by the layout. Its input is an unbound pointer, whose space is the layout.
- **One window per monitor** is one session per window, each with its own capture and pointer.
- **Private sessions**: `display-target` gains an optional `screens` list. The computer answers with the number it
  could make.

### To change in the viewer (AppBuilder, MageLink)

- `OspRemoteDisplay.js`: a plain text for `monitor-changed` ("The monitor was unplugged. Showing the main monitor.");
  the picker, map and shortcut; send `view-monitor`.
- `RemoteInputSession.js`: the same messages, and the gesture on the phone.
- A page address that names a monitor, for one window per monitor.
- The signaling relay: check that it passes unknown signal types on in both directions.

## Tests

`just test-multi-monitor` runs the real shell and compositor on headless outputs from a table: 1 to 4 outputs;
1366x768, 1920x1080, 2560x1440, 3440x1440, 5120x1440, 3840x2160 and a portrait one; scales 1, 1.25, 1.5 and 2; the
panel at each edge; plugging and unplugging in each. Headless outputs cannot show a real cable, a real driver limit,
variable refresh rate, HDR or DDC/CI; those stay live checks.

`just test-monitor-plugin` reads the pixels of a mirroring monitor for several shapes and rotations, and unplugs and plugs
a monitor with windows on it (also on its second virtual desktop, full screen, moved or closed meanwhile).

`just test-remote-input-pointer` checks where a remote click lands, for a table of arrangements.
