---
schemaVersion: 1
id: architecture/design/ui/accessibility
title: Accessibility — Screen Reader, Magnifier, Colour Filters, Pointer Size, Live Captions and Voice Control
description: How Settings > Accessibility reaches the compositor (appmage-a11y Wayfire plugin over IPC), the pointer theme, and the speech engine for live captions; how the Assistant controls the same settings; how the Orca screen reader is run; and how first-party apps get names a screen reader can read.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: implemented
created: 2026-12-06T00:00:00.000Z
updated: 2026-12-16T00:00:00.000Z
---

# Accessibility

Every accessibility feature is one setting in the `accessibility` group
(`src/server/defaults/accessibility.json`, described in `settings-schema.json` with intents).
Settings > Accessibility and the Assistant both change it through
`OSConfigurationRpc.setSetting`; the helper `helpers/os-config/Accessibility.js`
(`boundSettingsName = "accessibility"`) applies a change on save and again at session start.

| Setting | Applied by | Mechanism |
|---|---|---|
| `magnifier`, `magnifierZoom` (2–8) | compositor | `appmage-a11y/set {zoom}` over Wayfire IPC |
| `magnifierFollow` (`pointer`/`focus`), `magnifierMode` (`full`/`lens`), `magnifierLensSize` (200–800) | compositor | `appmage-a11y/set {follow, mode, lensSize}` |
| `colorFilter` | compositor | `appmage-a11y/set {filter}` |
| `cursorSize` (24/32/48/64 px) | wayfire.ini + GTK | `[input] cursor_size` (Wayfire reloads the ini live), `gsettings org.gnome.desktop.interface cursor-size`, `XCURSOR_SIZE` in the user manager environment for apps started later |
| `liveCaptions`, `liveCaptionsSource` | `LiveCaptionService` | `pw-cat` capture → Deepgram realtime STT → `live-captions:*` events → desktop overlay |

All are off by default. Nothing turns on until the person (or the Assistant on their
request) changes the setting.

## The `appmage-a11y` Wayfire plugin

`subsystems/wayfire-remote/src/a11y/appmage-a11y.cpp`, built with the other AppMage plugins
(`just build-remote-capture-poc`, `scripts/install-user-session-server.sh`), listed in the skel
`wayfire.ini` and added to existing users' plugin lists by `appmage-compositor-prepare`.

Why a plugin of our own: Wayfire's stock `zoom` and `invert` plugins are driven only by key
bindings and ini options, have no IPC, and offer no colour-blindness correction. Driving them
from the settings service would mean rewriting the user's ini and toggling bindings.

- **IPC:** `appmage-a11y/set {zoom?: 1..20, filter?: name, follow?: "pointer"|"focus",
  mode?: "full"|"lens", lensSize?: 100..2000, center?: {x, y}}` and `appmage-a11y/get-state`.
  Both answer `{result, zoom, filter, filters[], follow, mode, lensSize, center, outputs}`
  (`center` is null unless a centred point is in use). Bad input answers `{error}` and changes
  nothing (every field is checked before any is applied).
- **What it follows (`follow`):** `pointer` keeps the pointer's spot under the pointer (the
  upstream zoom mapping). `focus` also listens to `wf::keyboard_focus_changed_signal` on core
  (as `wayfire-remote`'s event stream does) and centres a toplevel that gets focus, and accepts
  `{center: {x, y}}` (global layout coordinates) for any point to centre, meant for the text
  caret. A centred point stays until the pointer moves (the plugin remembers where the pointer
  was and compares every frame), then the pointer is followed again. A focus change with the
  pointer already over the new window (a click) is not centred, so clicking never makes the view
  jump. In `pointer` mode `center` is ignored. Each output centres only points inside it.
- **How it shows it (`mode`):** `full` blits the zoomed area over the whole output. `lens`
  blits the frame unchanged, draws a 3 px amber rectangle (a `wlr_render_pass` rect, so it works
  on GLES2, Vulkan and pixman), then blits the area `lensSize / zoom` around the followed point
  into a `lensSize` square centred on it, both kept inside the output.
- **Magnifier:** a render post-hook that blits the area around the pointer scaled up (the
  upstream zoom method), with a 200 ms animation. Keys work even when the setting is off:
  Super+Alt+= / Super+Alt+- / Super+Alt+0 and Super+Alt+scroll. The bindings are built in code,
  not read from ini options, so a missing ini section cannot crash the compositor.
- **Colour filters:** a second post-hook running a 3×3 colour matrix plus offset in a GLES2
  shader: invert, greyscale (Rec. 709 luma), greyscale inverted, and daltonize correction for
  protanopia, deuteranopia and tritanopia (Machado et al. 2009 simulation matrices; correction
  C = I + E·(I − S)). Filters need the GLES2 renderer; on pixman the plugin logs an error and
  draws without the filter.
- Hooks are attached only while an effect is on, so the plugin costs nothing when idle.
- `just test-a11y-plugin` builds it and loads it into a headless Wayfire (GLES2 on the host's
  render node) with `ipc`, `stipc` (moves the pointer) and `ipc-rules` (places and focuses
  windows). `scripts/test/a11y-plugin/a11y-probe.c` (built in the container with
  wayland-scanner) opens two solid-colour windows and takes output screenshots over
  `ext-image-copy-capture-v1`; `ipc-check.py` checks every IPC answer and pixels for full zoom,
  the lens (unchanged screen outside, amber border, magnified inside), focus following, a
  centred point, and the pointer taking over again. PNGs go to
  `.runtime/test-artifacts/a11y-plugin/`. `--plugin-ref <git-ref>` tests an older plugin source
  (the 2026-12-06 plugin fails 15 of the 36 checks).
- **Text caret (built 2026-12-07):** with the magnifier on and `magnifierFollow = focus`, the
  magnifier follows the text caret in first-party surfaces. No plugin change: it uses `{center}`.
  - **Client** (`client/core/CaretFollow.js`, installed by `installUiController` on every
    first-party surface): the server sends `a11y:caret-follow {active}` to every socket when the
    state changes, and answers a surface's `a11y:caret-follow:query` (sent once per connection)
    only while active. While inactive no DOM listener exists. While active it listens to
    `selectionchange`, `focusin`, `input` and `scroll` (capture), measures at most once per
    animation frame, and sends `a11y:caret {rect, viewport}` only when the rounded rectangle
    changed and the page has the keyboard (`document.hasFocus()`) in an editable field. A
    `focusin` or the window's `focus` is a fresh report: the caret is sent again even unchanged,
    marked `refocus: true`, because the compositor may have centred another window meanwhile
    (found live 2026-12-07: back in a field after Alt+Tab, the view stayed on the window). The
    caret: in an `<input>`/`<textarea>` a hidden mirror copy of the field measures the text up to
    `selectionEnd` (password fields are laid out as dots); in editable content the collapsed
    selection range's client rect (an empty line uses its element's top-left); otherwise the
    field's own rectangle. Pinch zoom (`visualViewport`) is applied.
  - **Server** (`server/desktop/CaretFollow.js`, owned by the `Accessibility` helper, switched by
    `followsCaret(settings)` on every save and at session start): the reporting socket's
    UI Controller registration says which surface it is. An app window (`windowInstanceId`) is
    the compositor view whose title has `| <windowInstanceId> - AppMageOS - ` in
    `appmage/list-views` (global layout x/y, cached 300 ms); only the `activated` window counts, so
    a background window never moves the view. Native chrome above the page (the installer's GTK
    header bar) is `view.height − innerHeight` (capped at 120 px); the point is clamped to the
    window. A layer-shell surface (desktop, panel, overlays) is output-relative: the focused
    window's output `layoutX/Y` from `appmage/get-state`, plus the panel insets when the report
    comes from the transient host (`system_overlay`/`dialog_overlay`). CSS pixels are logical
    pixels (WebKit renders at the output scale itself) and Wayfire's layout is logical, so no
    scale factor applies. The caret's centre goes out as `appmage-a11y/set {center}`; one
    request in flight, latest report wins, an unchanged point is not resent unless the report
    is a `refocus`.
  - **Session inbound events:** the session server dispatches only the client topics listed in
    `INBOUND_EVENTS` (`user-session-server/src/session/main.js`); `a11y:caret-follow:query` and
    `a11y:caret` (schema `caretReport`) are listed there. Without them every report was refused
    with `EVENT_NOT_ALLOWED` and the magnifier never moved, while the turn-on broadcast still
    reached the pages (found in the live check, 2026-12-07).
  - **Why a session socket and not the shell bridge:** a Wayland client cannot learn its own
    global position, so the native shell does not know it either; only the compositor does, and
    the session server already talks to it (`AppMageCompositorService`) and already knows which
    socket is which surface (UI Controller). A fire-and-forget socket event costs less than an
    RPC (no schema, permission or reply) and adds nothing to the agent catalogue.
  - **Limits:** multi-output layer surfaces assume the focused window's output; iframes (and
    WebKit pages that are not ours) are not followed; AT-SPI caret events would cover other apps.
  - **Tests:** `tests/caret-follow.test.js` (21: conversion, gating, coalescing, the per-frame
    sender, listener attach/detach, refocus on both sides); the helper test fails on the old
    `Accessibility.js`, the rest cannot import on the old tree, the two refocus tests fail on the
    previous `CaretFollow.js` pair. `user-session-server/tests/unit/session-inbound-caret-events.test.js`
    sends the topics the client source emits through a real `SessionServer` with `INBOUND_EVENTS`
    (fails on the old `main.js` with `EVENT_NOT_ALLOWED`).

Adding a plugin to the list is picked up by Wayfire's config reload; replacing an already loaded
plugin's code needs a fresh login (see the Wayfire plugin reload note in the dev workflow).

## Live captions

`services/LiveCaptionService.js`, loaded only when captions are on.

- **Capture:** `pw-cat --record` at 16 kHz mono s16. For "this computer's sound" the stream sets
  `stream.capture.sink=true` (records the default output's monitor, not the microphone). For
  "the microphone" it records the default input.
- **Speech-to-text:** the backend that answers `AI_CAPABILITIES.STT_REALTIME` (Deepgram, the same
  realtime STT as the Assistant's voice). A silence gate (RMS 0.006, 600 ms hangover) sends only
  sound to the service. Errors restart the stream with a 1/2/4/8/15 s backoff.
- **Events:** `live-captions:state` and `live-captions:text` (`{lines, partial}`, the last 6
  finished lines). `LiveCaptionRpc.getState` gives the current state to a surface that opens
  later.
- **Privacy:** while captions run, the overlay's badge reads "Live captions · listening to …".
  `Audio.getRunningCaptureSources` counts a sink-monitor capture as monitor playback, not
  microphone use, and gives captions of the microphone the purpose `captions`, so the panel's
  microphone indicator is truthful in both cases. Nothing is stored.
- **Overlay:** `desktop-shell/.../overlays/LiveCaptionsOverlay.js`, mounted by the system overlay:
  click-through, near the bottom of the screen, last two lines, `role=log` + `aria-live=polite`,
  cleared after 8 s of quiet, hidden at once when the setting turns off.

## Voice control

The Assistant is the voice control. Each accessibility setting is in the generated agent
catalogue as `setting:accessibility.<key>` with plain-language intents ("turn on the magnifier",
"make the cursor bigger", "make the screen black and white", "turn on live captions"), so the
same generic settings tool the Assistant uses for every setting changes them. There is no
accessibility-specific Assistant command. The task corpus has `a11y.*` cases that say these
phrases through the real voice turn path and check the setting afterwards.

Coverage (2026-12-07): magnifier on/off and zoom, follow mode (`magnifierFollow`; its label and
intents name the text cursor, since `focus` also follows the caret), view (`magnifierMode`), lens
size, colour filter, pointer size, live captions and their source, the screen reader, and Reduce
motion (`appearance.reducedMotion`). `system-ui-server/tests/accessibility-voice-control.test.js`
rebuilds the setting entries from the schema and checks that requests by need ("follow the text
cursor", "the movement on screen makes me dizzy") find the right setting first. Corpus:
`g.a11y.*` (by need) and `g.a11y2.*` (follow mode, lens, reduce motion, spoken variants) in
`scripts/test/assistant-corpus-generate.py`.

## Screen readers

`tests/ui/eval/a11y-check.js` runs through `os-cfg ui eval` on any first-party surface and
reports: controls with no accessible name, images without `alt`, fields named only by a
placeholder, positive `tabindex`, duplicate ids, and focusable elements inside
`aria-hidden`. It is read-only. The first run (2026-12-06) found the desktop search field and
the Assistant's message box named only by their placeholders; both now have `aria-label`.

### Orca

Orca ships in the image (`mkosi.conf`: `orca`, which brings speech-dispatcher, espeak-ng, brltty
and liblouis). `accessibility.screenReader` (Settings toggle, intents, Super+Alt+S through
`DesktopShortcutService` action `screen_reader`) starts Orca as the transient user unit
`appmage-screen-reader` (`systemd-run --user … orca --replace`) and sets
`org.gnome.desktop.a11y.applications screen-reader-enabled`; off stops the unit. The setting is
applied again at session start. The unit restarts after a crash but not after SIGKILL, which is
how `orca --replace` hands over to another instance; otherwise two Orcas would replace each other
in a loop (seen live 2026-12-06).

WebKitGTK 6 exposes every surface to the AT-SPI bus with no extra environment: a `pyatspi`/`Atspi`
dump of the `shell` application shows each window as a frame holding a `document web` with the
page's landmarks, buttons and their names. Orca's debug log (`orca --debug-file`) is the evidence
that it reads them: on 2026-12-06 it spoke "Show apps button", "Assistant button" in the panel and
"Theme Selector combo box Orion", "Contrast combo box Normal", "Interface & Labels: Font size
entry 14", "Locked (Click to Unlock) button" in Settings.

speech-dispatcher refuses to start when `setlocale()` fails, so Orca was silent while the session
had `LANG=en` (the UI language code). `getNativeEnvironmentForUser` now sets `LANG`/`LC_MESSAGES`
to a real locale (`PosixLocale.js`: the code's usual region when `locale -a` has it, else
`en_US.UTF-8`) and keeps the code in `LANGUAGE`; `NativePreferences.repairLocale` rewrites an old
`~/.config/environment.d/10-locale.conf` once at startup.

### Names for every control

`client/core/AccessibleNames.js` is installed with the UI Controller on every first-party surface.
It watches the page (a MutationObserver batched into idle time) and gives a control with no
accessible name one from what a sighted person sees: its tooltip, a tooltip on its icon, its
placeholder, the leading text of its `.settings-row`, the text of the small group around a field
("Stroke: [colour]"), or a well-known Bootstrap icon (`ICON_NAMES`). It never replaces a name the
markup gives, and refreshes only names it gave (a lock icon that becomes an unlock icon).
`ComponentBase.bindCommand` names an icon-only command button from the command (`commandLabel`:
its label, else the first clause of its description). Fields are left to their labels, because
several fields often share one command.

The audit still reports what the markup lacks: a fix in the app is better than the safety net.

### Focus ring

A focus ring shows only when the person moves around with the keyboard (reported
2026-12-16: a tall rectangle of accent lines around the panel's round Assistant orb after a click,
and the same on the selected Settings page). On WebKitGTK a clicked button matched `:focus-visible`
in a layer surface or window (the press focuses it, then the surface takes the keyboard and focus
is restored as if from the keyboard), and scripts that call `focus()` when a panel, menu or page
opens get the ring as well. So `:focus-visible` alone is not enough.

- `client/core/FocusModality.js`, installed by `ApplicationClient` on every first-party page, keeps
  `<html data-input-modality="pointer|keyboard">`. It starts as `pointer`. A pointer, pen or touch
  press sets `pointer`. A key that moves around (Tab, arrows, Home/End, Page Up/Down, Enter, Space,
  Escape, F6) sets `keyboard`. A shortcut held with Ctrl, Alt or Super doesn't, except Tab and the
  arrows.
- `framework-base.css` is the one place that decides. With the keyboard, controls get the accent
  ring (`--os-focus-outline-width`, `--os-focus-border`, following the control's border radius) and
  text fields get it at the lowest weight, so a field that shows focus its own way can opt out. With
  `pointer`, every `:focus-visible` element except a text field loses its outline and the ring
  tokens (`--os-focus-ring`, `--ab-focus-ring`). A container that a
  script focuses (a landmark, dialog card or menu with `tabindex="-1"`) never shows a ring.
- A component that draws its own ring with an inset shadow, on a child (the orb's round ring) or
  through `:has(:focus-visible)` starts that selector with
  `:root:not([data-input-modality="pointer"])`, or uses the token. It never uses `!important` on a
  shared ring and never draws a ring on a bare `:focus` or `:focus-within` of a control.
- `system-ui-server/tests/focus-ring-keyboard-only.test.js` checks every first-party app's client
  styles for these rules. An exception says why in the rule's own
  `/* focus-ring-on-click: reason */` comment.

### Audit results (2026-12-06, default VM, after the fixes)

All 26 first-party apps with a window were opened, audited and closed by
`os-cfg ui eval tests/ui/eval/a11y-check.js` through a loop over `DesktopAppRegistryRpc.listApps`.
25 report no problems. Wallet refuses raw evaluation by design (a sealed surface that holds
secrets), so it is checked through its own semantic commands, not this audit. Before the fixes,
14 apps had problems: placeholder-only search fields (Assistant, Browser, Calendar, Chat,
Contacts, Phone, Files, Mail, Media), icon-only buttons (Files, Photos, App Center, Settings),
unlabelled sliders and pickers (Media, Draw, Settings' Appearance), unlabelled selects (Office,
Camera) and duplicate ids (Chat, Contacts).

### Pointer size

Wayfire 0.11 offers `wp_cursor_shape_v1` and GTK 4.24 uses it, so the compositor draws the pointer
for our WebKitGTK surfaces at its own `cursor_size`: a change applies at once (checked with
`grim -c` screenshots, 2026-12-06). Clients that draw their own pointer image (GTK 3, Qt, Xwayland)
read `XCURSOR_SIZE`/the GTK setting when they start, so they change when reopened.
