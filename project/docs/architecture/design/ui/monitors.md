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

- **Model**: `panel.json` has `monitors`: `{ "<monitor>": { "panels": "same" | "none" | [...], "dockWindows": "all" |
  "monitor" } }`. A monitor is known by its make, model and serial number, so its choice follows it to another port.
  Only choices other than the default are kept. While a monitor is the main one it has the panels of `panel.json`
  itself, and its choice rests. Two monitors that report the same identity share one choice.
  `system-ui-server/src/client/core/MonitorPanels.js` is the only code that knows this; the desktop page, panels,
  overlay, Settings and the server ask it.
- **Surfaces**: `panel_<id>` on the main monitor, `panel_<id>@<output>` on others (`desktop-shell/src/client/PanelWindows.js`
  makes and closes them). The native shell pins a surface to the output it is created for. When its monitor goes, the
  surface is destroyed; it does not move to the main one.
- **No panel frees its space**: without the surface there is no exclusive zone.
- **Each copy**: clock, launcher button, tray, Quick Settings, workspaces, dock. **Main monitor only**: notifications,
  Assistant pill opened without a click, desktop icons.
- **One action, one actor**: broadcasts reach every panel page. What acts on one (writing settings, the tour's outline)
  is done by the main monitor's panels; the others only draw.
- **Cost**: a copy's page lives in the web process of the main monitor's panel (`related-view`). Measured with
  `panel-cost.py`, two empty panels on a second monitor: 33 MB more with a process for each, nothing measurable when
  shared. A panel page's own content comes on top. The process ends with the last panel that uses it.
- **Commands**: `OSConfigurationRpc.setMonitorPanels`, `setPanel` with `monitor`, `getPanels`.

## 3. Virtual desktops (TASK-1024)

Requirement: by default all monitors switch together. Settings offers two other ways: "Only the main monitor
switches" and "Each monitor on its own".

In Wayfire each output has its own set of workspaces and switches alone. `workspace-mode.cpp` in our plugin makes them
belong together; `appmage/workspace-mode {mode, main}` sets it.

- **Together** (`together`): when one output switches, by any path (shortcut, overview, Assistant), the others go to the
  same workspace. The number of workspaces is that of all of them. A monitor plugged in later joins on the one shown.
- **Only the main monitor** (`main`): the others have one workspace, so their windows stay in view. A shortcut pressed
  there, or a switch asked for there, is for the main one. When the main monitor is unplugged, the first one stands in.
- **Each on its own** (`each`): as in Wayfire. The overview names its monitor.

The choice is `workspaces.monitors`; it stays on this computer and does not sync. `OSConfigurationService.applyWorkspaceMode()`
sends it with the main monitor's name when it is saved, when the monitors change, and when the compositor starts.
The compositor's state carries `workspaceMode` and `mainOutput`; the panel, dock, overview and commands ask
`MonitorWorkspaces.js` which monitor's workspaces they are about, and do not decide it themselves.

Other programs learn about desktops through the standard `ext-workspace-v1` protocol (`workspace-protocol.cpp`, on
wlroots' own support; Wayfire 0.11 offers none): one group with every output when they switch together, one group for
each output otherwise. They may ask to switch, not to add, remove or rename. We make no protocol of our own for this.

## 4. Moving windows (TASK-1025)

- `appmage/move-to-output {id?, output | direction, focus?}` (`move-window.cpp`) is the one way: shortcut, window menu,
  `placeWindow` and the Assistant use it. The window keeps its share of the work area; full screen, maximised and
  snapped stay so; its dialogs go with it. A monitor counts as being on a side when it lies mostly on that side; the
  nearest one is taken.
- Super+Shift+arrow moves the window in front to the monitor on that side, with the keyboard. The four shortcuts are
  ordinary ones: they can be changed in Settings, and a person's older `wayfire.ini` gets them unless the keys are used.
- The window menu has "Move to Display" with each other monitor's name, only when there are several.
- `DesktopWindowRpc.placeWindow` takes `monitor` (main, a side, next, or a name), alone or with a slot on that monitor.
- `appmage/place-next` takes an `output`. An app opens again on the monitor it was on when Settings remembers positions;
  otherwise, or when that monitor is not connected, on the one in use.

## 5. Ultrawide (TASK-1026)

A curved monitor needs nothing in software. For 21:9 and 32:9:

- **Zones by width**: `WindowSlots.js` stays the one place slots are named. The columns depend on the work area's shape
  (`columnsOf`): two, three from 2:1, four from 3:1. Slots for four columns and a centre half are new.
- **Snap keys**: Super+Left and Super+Right go through sensible widths (`nextSnap`): half, two thirds, one third on an
  ordinary monitor; from a third on 21:9; from a quarter on 32:9. Wayfire runs every binding of a key, so the shipped
  `wayfire.ini` leaves the `grid` plugin only its number pad keys (`freeSnapKeys` does it for an older file).
- **Zone picker** while dragging: Shift held (`zone-drag.cpp`). It answers the signal of Wayfire's `move` plugin before
  `grid` does, with the same column rule; `grid` keeps the plain edges. From the keyboard: "Move to" in the window
  menu.
- **Where the person looks**: dialogs, launcher, Quick Settings and notifications have a maximum width. Launcher and
  Quick Settings open at the clicked applet; notifications can come up near the middle of a monitor of
  2:1 or wider (`notifications.wideScreens`: `edge` or `middle`).
- **Panel width**: optional limit, centred (`maxWidth` of a panel along the top or bottom). A panel narrower than its edge still reserves the whole strip.
- **Wallpaper**: a picture that fills a monitor of another shape is cut. The layouts `cover-top`, `cover-bottom`,
  `cover-left` and `cover-right` say which side stays; `cover` keeps the centre.
- **Splitting one monitor into two or three**: not offered. An output is one connector in wlroots and Wayfire, and
  no Wayland compositor was found that splits one (searched December 2026). A pretend output would need its own
  frames, pointer edges, scale and screen capture. Zones and sharing one zone cover the use.
- **Sharing or recording one zone**: the region capture that screenshots and recordings use.

## 6. Picture settings (TASK-1027)

| Setting | How | Shown when |
|---|---|---|
| Refresh rate | `mode` | the monitor lists more than one |
| Variable refresh rate | `vrr` in `[output:…]` | the graphics driver takes it for this monitor |
| 10-bit colour (experimental) | `depth = 10` | the monitor's own data (EDID) names 10 bits and the driver takes a 10-bit picture |
| Night light per monitor | `nightLightOff` in the quick settings; one `wlsunset` with `-o <name>` for each monitor that has it | more than one monitor |
| Brightness of an external monitor | DDC/CI, VCP code 0x10 | the monitor answers |

**What a monitor can do** is asked once when the page opens (`OSConfigurationRpc.getMonitorPicture`): the compositor
plugin tests the wanted state with the driver without showing it (`appmage/output-picture`), and a question over the
video cable reads the brightness. A setting the monitor cannot do is not shown. `setMonitorPicture` changes one
monitor and reads the result back; the Assistant and `os-cfg` use the same method. In Settings, variable refresh rate
and 10-bit colour go through Keep / Revert like a resolution; brightness and night light apply at once. Night light is
kept by what the monitor is, not by its port.

**HDR and colour profiles are not offered.** Both need colour changes while the picture is drawn, which wlroots does
only with its Vulkan renderer. The image draws with OpenGL ES, where the settings would be accepted and do nothing.

**Brightness and permissions.** `/dev/i2c-*` also reaches other chips, so no person or app gets access to it, and the
common `i2c` group and `uaccess` rules are not used. `org.appmage.Root1` has one method, `MonitorBrightness`: read the
brightness of a connector, or set it to 0-100. The service finds the bus from the connector's own DRM device, writes
only address 0x37 and code 0x10, and accepts no address, code or bus from outside. Writes are limited in rate, because
monitors keep the value in memory that wears.

### Changes by the Assistant

A display change that the Assistant or an automation makes shows at once, and the person is asked on the screen whether
to keep it, like after a change in Settings. Without a yes it goes back after 15 seconds. Several changes in a row are one
question, and all of them go back to what was there before the first.

`desktop/DisplayTrial.js` does this where every save of the display settings passes, so it covers `setMonitor`,
`setDisplayMode`, variable refresh rate, 10-bit colour and the scale setting. It also covers the brightness of an
external monitor below 10 percent. The countdown runs in the session server: a question that nobody can see, or a desktop
that is not there, still ends in the old picture. `display-trial.json` in the settings folder holds what was there before,
written before the change is shown: when the server ends or the desktop crashes on the new picture, it goes back then or
at the next start; the server looks for the note itself, because a desktop that ran on tells it nothing. While an older
change still waits to go back, a new one joins it: what goes back is what was there before the first change nobody
kept. Only a person can answer (`answerDisplayQuestion`, `agent: false`). The
command's result has `askedPerson`, and `getMonitors` has `waitsForPersonsYes` while the question is open.

- What goes back is the **saved** arrangement; what the screens show counts only when nothing is saved for one of them.
  Displays that are asleep read as off, so then the change is refused (`DISPLAYS_ASLEEP`). A closed lid does not make the
  laptop's own screen "off" in the settings.
- A newer change makes the older question worthless: a yes to that one keeps nothing, and the question comes again.
- Going back is in nobody's name. Arrangements are not in the settings history, so no Undo brings an unkept one back.
- An external monitor that does not tell its brightness is not made darker than 10 percent by the Assistant.
- A change by hand (Settings, Super+P) takes the place of an open question. Settings asks its own question; Super+P asks
  none, because its keys bring the first screen back without seeing it.
- When a monitor was plugged in or unplugged meanwhile, the monitors that are there keep what they show. The earlier set
  remembers the arrangement from before the change.
- `os-cfg monitors` typed by a person in a terminal counts as a change by hand and is not asked about.

## 7. Laptops and projectors (TASK-1028)

- **Lid closed** with an external monitor connected: the session keeps running and the laptop's screen goes off.
  Without one it sleeps as today.
- **Super+P**: laptop only, mirror, extend, second only. A small overlay with four choices, usable by key.
- **Presentation mode**: no sleep, no lock, no notifications, until switched off or the projector is unplugged. Without a
  projector it ends after two hours. The panel shows a sign while it is on, and one press ends it.
- **Presenter view**: an app can ask for a window on the other monitor through the app SDK.

**The lid** changes only what is shown. `PowerService` reads it from UPower and tells the display helper, which switches
the own screen off with `wlr-randr`. Settings, the remembered set and `wayfire.ini` keep that screen on: a computer
restarted with the lid open must not come up dark. If no other monitor was on, one is switched on. The compositor lights
the screen again whenever it reads its file; the helper then switches it off again. Opening the lid restores the
arrangement and keeps what was changed on the other monitors meanwhile. When the last external monitor is unplugged under
a closed lid, the own screen comes on (never no screen at all) and the lid's action from Settings > Power is asked again.
logind does not sleep while an external monitor is connected.

**The four choices** are pure functions in `DisplayArrangement.js` (`displayMode`, `withDisplayMode`), saved like any
arrangement, so each set of monitors remembers its own. `OSConfigurationRpc.setDisplayMode` reads the result back; the
overlay is `OsDisplayModes`. The first screen is the laptop's own one, else the main monitor. With the lid closed only the
last choice is offered. Super+P opened Phone before; Phone moved to Super+Shift+D, except where a person had chosen
Super+P for it. **Addition:** `KEY_SWITCHVIDEOMODE`, the key many laptops have for this.

**Presentation mode** lives in `PowerService` and is not saved. It holds the same `sleep:idle` inhibitor as a remote
session, and turns off the idle timers, because `swayidle` and the compositor's screen-off timer do not ask logind.
Notifications go through the focus rules as Do Not Disturb, before any other focus mode. Locking or sleeping by hand,
the lid and the power button work as always. **Addition:** turning Do Not Disturb off ends it.
`PowerRpc.setPresentation`, `os-cfg power present on|off`.

With another display connected, unplugging it is the end. Without one there is none, and the Assistant can switch the
mode on too, so `PowerService` ends it after two hours and a notification says so. Switching it on again renews the two
hours; a display connected meanwhile lifts the limit. `PresentationApplet` is a system applet like the recording
indicator (`withSystemApplets`): every panel with a status area has it, and a press ends the mode. A full-screen
presentation covers it with the panel. `PowerRpc.getState` has `presentation` and `presentationMinutesLeft` (null: no limit).

**Presenter view**: `openOnOtherMonitor(component, { appId, filePath, tab })` from `@appmage/app-sdk/surfaces` opens a
second window of an app on the next monitor, full screen, and leaves the keyboard in the window that asked. With one
monitor, or the same picture on all, it answers `NO_MONITOR_THERE` and opens nothing. Built-in apps can use it; an installed
app has no permission for it yet. No app uses it yet: the slide editor in Office has no slide show to put there.

## 8. Hardware limits (TASK-1029)

- We set no number of our own. The graphics driver's answer to a test of the wanted arrangement decides.
- When it refuses, Settings says in plain words that the graphics card cannot run one more monitor, or this
  resolution at this rate, and keeps the arrangement that worked.
- Docks and DisplayPort chains appear as more connectors. Two graphics cards, rotated and very high-resolution
  screens are checked on real hardware (TASK-1015).
- Memory and start-up time per extra monitor are measured and written here.

**Measured** with the real shell on headless outputs of 1920x1080, a wallpaper and one panel on each (`COST=1
ONLY=matrix.py scripts/test/multi-monitor/headless.sh`, debug build, software drawing, 23 December 2026):

| Monitors | Until every panel is drawn | Shell | Web processes |
| --- | --- | --- | --- |
| 1 | 1.2 s | 91 MB | 86 MB |
| 2 | 0.9 s | 97 MB | 87 MB |
| 3 | 1.1 s | 102 MB | 87 MB |
| 4 | 1.2 s | 107 MB | 88 MB |

So one more monitor costs about 6 MB and no time that can be seen. The panel here is a small stand-in page; the real one
costs more. What the compositor and the graphics card need for a monitor is not in these numbers.

**Asking first.** Wayfire applies an arrangement without checking and reports success even when the driver refused it, so
`wlr-randr` cannot tell. The compositor method `appmage/test-arrangement` asks the driver about the whole arrangement and
changes nothing. The display helper asks it before an arrangement is shown, and shows it before it is saved: a refused one
reaches neither the screens nor `display.json`, and the save fails with `TOO_MANY_DISPLAYS` (the same monitors at their
smallest size are refused too) or `DISPLAY_MODE_REFUSED`. Settings and Super+P have a translated sentence for each. When the
compositor cannot be asked, the arrangement is applied as before.

**A monitor connected beyond what the card can run** gets a picture of at most 1920x1080 at 60 Hz if that helps, else it
stays off, and a notification names it. The monitors that were already on keep theirs. **Addition**, the requirement
covers Settings only.

## 9. The Assistant and recording (TASK-1030)

Every action above is a shared command (`os-cfg` and the `os` tool from one definition): arrange, mirror, panels per
monitor, move a window to a monitor, picture settings, presentation mode. Screen sharing, recording and the Assistant
choose a monitor in the same way as remote desktop.

`os-cfg monitors list|set|mode|panels|picture|move` and `os-cfg record start --monitor` are one definition for both sides
(`cli/monitors.js`). A monitor is named as people do: main, second, laptop, external, left, right, or a part of its name;
when two fit, the answer lists them and nothing is changed. `desktop/MonitorArrangement.js` works out the new arrangement
(pure), `OSConfigurationRpc.setMonitor` saves it as Settings does and reads it back. The last monitor that shows the
desktop cannot be switched off.

**Open:** another program that asks to share the screen through the portal gets the main monitor
(`appmage-capture-chooser`); nobody is asked which one, or whether. A question on the screen is needed there.

## 10. Choosing a monitor in remote desktop (TASK-1032)

Requirement: the viewer has a picker with the monitors' names, a small map of the layout and "All monitors" as one
picture scaled to fit. Following the active monitor is an option. A person with several screens can open one browser
window per monitor. A keyboard shortcut and a phone gesture change the monitor. A private session can have as many
screens as the viewer has, limited by the machine. The sign that says the computer is being viewed (the panel's
purple mark) is on every monitor, also on one without a panel, whichever is being viewed.

### Messages

Both sides ignore message types and fields they do not know. Nothing changes for a person until both sides are new.

| Message | From | Content |
|---|---|---|
| `worker-ready` (exists) | computer | `capabilities.monitor`: name of the monitor shown (0.3.1). `capabilities.monitorChoice: true`: the computer understands the messages below |
| `monitor-changed` (0.3.1) | computer | `monitor`, `reason`: `unplugged` or `reshaped`. `worker-disconnected` and a new `worker-ready` follow, as after any restart |
| `stream-pause` (0.3.1) | viewer | `paused`: true or false (also `stream-resume`). No video is captured, encoded or sent while paused; sound, input, clipboard, camera and the connection stay. Resuming needs no new offer and starts with a keyframe. Allowed from `worker-ready` on, also before the first offer. A new worker starts not paused. `capabilities.streamPause: true` announces it |
| `stream-paused` (0.3.1) | computer | `paused`: the answer |
| `monitors` | computer | after `worker-ready` and on every change: `list` of `{name, label, builtIn, x, y, width, height, main}` in the layout's units, `shown` (a name; null while all are shown), `all`, `following`. `label` is maker and model, and can be empty |
| `view-monitor` | viewer | `name`, or `all: true`, or `follow: true`. A name or `all` ends following |
| `view-monitor-result` | computer | `ok`, `shown`, `all`; when not `ok`, `code`: `monitor-not-connected` or `monitor-not-shown`, and the picture stays as it was |

| Viewer | Computer | What happens |
|---|---|---|
| old | new | the main monitor, clicks right; after unplugging, the viewer's usual "Restarting remote display" |
| new | old | no `monitorChoice`: the picker is hidden |
| new | new | everything |

The computer's side of `monitors` and `view-monitor` is built (`appmage-streamd`, `source/captures.rs`), and checked with
real pictures and pointer positions by `just test-remote-desktop-monitors` (`choose.py`). The viewer's side is not.

- **Changing the monitor** keeps the connection, the sound and the numbering of the video: only the capture is replaced,
  and the first new picture is a keyframe. The pointer is bound to the new monitor before the next input is used, and
  buttons held on the old one are let go. The viewer sends no pointer input between `view-monitor` and its result, so
  that no click made on the old picture lands on the new one.
- **All monitors** is one picture composed by the layout, at most 3840x2160. Composing and encoding it costs
  the more, the larger the desk: without a hardware encoder, on two processors, a desk of 3024x1280 came many seconds
  late in a test, and one of 1512x640 within the second. Its input is an unbound pointer, whose
  space is the layout. A monitor that is plugged in, unplugged or moved changes the picture while it runs.
- **Following** asks the compositor once a second which monitor is in use.
- **After a restart of the worker** (the shown monitor was unplugged or turned) the main monitor is shown. The viewer
  sends its `view-monitor` again after `worker-ready` when the person had chosen one.
- **One window per monitor** is one session per window, each with its own capture and pointer.
- **Private sessions** (not built): `display-target` gains an optional `screens` list, and the computer answers with the
  number it could make. Today a private session has one screen.
- **The sign** (not built): it is shown on every monitor or in the main monitor's panel. With a choice of monitors it must
  be on the one being viewed too, so each monitor without a visible panel needs its own.

### To change in the viewer (AppBuilder, MageLink)

- `OspRemoteDisplay.js`: a plain text for `monitor-changed` ("The monitor was unplugged. Showing the main monitor.");
  the picker, map and shortcut; send `view-monitor`; texts for its two codes; hold pointer input until the answer.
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
