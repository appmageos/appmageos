---
schemaVersion: 1
id: architecture/design/ui/settings-history-and-privacy-indicators
title: Settings history (undo) and the camera indicator
description: How every settings change is recorded and undone by the person or the Assistant, how the panel shows camera use, and the launcher's window and clipboard results.
guide: architecture
version: 0.1.0
created: 2026-12-06T00:00:00.000Z
updated: 2026-12-08T00:00:00.000Z
tags: [settings, undo, privacy, camera, search, assistant]
links: []
last_updated: 2026-12-08
maturity: implemented
---

# Settings history (undo) and the camera indicator

## Settings history: "undo that"

**One recording point.** Every settings save goes through
`OSConfigurationService._saveSettingsUnlocked`: the Settings app, `setSetting`, `setPanel`,
`setDesktopStyle`, quick settings. Before writing, it reads the user file it replaces. After
writing, `helpers/settings-history.js` diffs the two by top-level key. It then adds an entry to
`~/.config/desktop-config/settings-history.json` (newest first, at most 100 entries; written
atomically under a file lock).

**An entry** has `{ id, at, by, group, changes: [{ key, label?, from | unset, to | removed }], undoOf?, undone? }`.

- `by` is `assistant` when the save runs inside the Assistant's RPC call context (the
  `elevationNeeds` AsyncLocalStorage its `os_rpc_call` already opens). It is `you` otherwise.
- Repeated saves of the same keys by the same actor within 15 s, such as a dragged slider,
  become one entry that runs from the first value to the last. If the value returns to where it
  started, the entry is dropped.

**Never recorded:**
- secret-looking keys (password, token, API key, credential, private key, cookie);
- the groups `online_accounts`, `supernet`, `wallpaper-state` and `desktop-canvas`, and any group
  name with secret, credential, token or cache in it;
- keys the settings schema marks internal;
- the camera in recordings, which only its own switch in Screenshot turns on.

A value over 64 KB is noted, but it can't be put back.

**Undo** (`OSConfigurationRpc.undoSettingsChange`, everyday) restores either one entry by id or
the latest entry not yet undone. It runs under the settings file's lock:
1. Restore each key whose current value is still the entry's `to`. A key changed again since is
   reported and left alone.
2. Save the file. The save is recorded as the undo of that entry, and the entry is marked
   `undone`.
3. Read the file back. `ok` and `verified` are true only when every restored key reads back.

Undoing an undo is a redo. Light/dark also re-applies the GTK colour scheme.

**Listing changes:** `OSConfigurationRpc.listSettingsChanges` (everyday read; filter with `by`).
Settings > System > Recent Changes shows the same list, each with Undo (or Redo).

**Not yet covered:** volume, brightness and microphone levels (`SystemRpc` controls). They live
in the audio and backlight devices, not in settings files.

## Camera-in-use indicator

`helpers/os-config/CameraPrivacy.js` (auto-loaded as an OSConfigurationService helper) checks
every 4 s while a `/dev/video*` device exists, and every 15 s otherwise. All I/O is async.
1. **Direct users:** scan `/proc/*/fd` for descriptors pointing at `/dev/video*`. Processes the
   session can't read are skipped.
2. **PipeWire users:** when a PipeWire daemon holds the device, read `pw-dump`. The users are the
   streams with an active link from a camera source (`Video/Source` with `device.api` v4l2 or
   libcamera). A screen-share source is not a camera.
3. **Never hidden:** if PipeWire holds the camera but no stream can be named, it still shows, as
   "Another application".

A change emits `camera-privacy-changed` with `{ active, count, users: [{ app, pid, via }] }`.
`SystemRpc.getSystemControls` reports `cameraInUse` and `cameraUsers`. The panel's Quick Settings
applet shows a green pulsing camera, the convention phones use; the microphone is orange and
remote streaming purple. Its tooltip names the apps, and a click opens Settings > Security.

## Launcher: open windows and clipboard history

There are two more OmniSearch providers:
- **`windows`** matches open windows by title or app. The Assistant's own window is left out.
  Enter un-minimizes the window and activates it.
- **`clipboard`** searches the clipboard history service. Typing "clipboard" lists the latest
  entries; words of at least 3 letters match copied text. Enter copies the entry again
  (`ClipboardService.restore`, read back). The history is read at most once every 3 s, not on
  every keystroke. It never holds password-manager secrets, because `ClipboardService` filters
  them when storing.

## The Assistant's actions on screen and "show me how"

The person sees each step the Assistant takes where it happens, and can undo or stop it.

- **Source.** The agent loop already reports each step as tool activity (started/finished, with
  its result). `helpers/assistant-actions.js` derives `assistant:action` from it
  (`{threadId, callId, status, label, target, rect?}`); `AIAgentService` emits it. Nothing under
  `src/server/ai/` changed. Reads, lookups and steps with nothing on screen are not shown. A
  window step that worked carries the window's rectangle (compositor view of the named app).
- **Undo.** When the Assistant's change is recorded in the settings history,
  `OSConfigurationService` emits `assistant:settings-change` (the history entry). The strip
  attaches its id to the step; Undo calls `undoSettingsChange({id})`, the same path as
  "undo that" and the Recent Changes panel.
- **Desktop.** `desktop-shell/.../overlays/AssistantActionOverlay.js` in the system overlay:
  a click-through outline on the changed window, and a strip (the last three steps, ✓/✗,
  Undo, Stop while running via `AiAgentRpc.stopTurn`). Only the strip and the show-how card
  register input regions. Theme tokens only; no pulse, spin or slide with reduced motion
  (media query or Settings' Reduce motion).
- **Settings row.** The Settings window listens for the same events and outlines the row of
  the changed setting when its panel is open (`panels/helpers/settingRowHighlight.js`: a row's
  `data-setting="group.key"`, else the control whose id names the key, else the label).
- **Browser.** `browser.page.type/click/submit` draw a short outline over the element on top
  of the page (never restyling it), in the OS accent; reads and dry runs draw nothing.
- **Off switch.** `desktop-behavior.showAssistantActions` (Settings > Default Applications,
  "Show what the Assistant does"); also a schema setting the Assistant can change.
- **Show me how.** `DesktopWindowRpc.showMeHow({caption, steps?, app?, setting?, rect?})`
  (everyday, risk read) emits `assistant:show-how`: a caption card with numbered steps and an
  outline on the app's window, the spot, or the setting's row. It changes nothing and says
  what it could not point at (no such window open, unknown setting). `control` (an applet id,
  `dock:<appId>` or `dock:apps`) adds `targets` to the payload: the system overlay covers only
  the workarea, so each panel outlines its own control (`panel/tourHighlight.js`).
- **Welcome tour.** `server/desktop/WelcomeTour.js` holds six steps (launcher and search, dock
  and tray, Quick Settings, the Assistant, Settings with its lock and the AppMage Account, App
  Center), each a show-me-how payload with `tour: {index, count, last}`, a title, a caption
  (i18n keys, all five languages), `targets` (first match on each panel) and optional `also`
  (every match: the dock step also outlines the tray, on whichever panel it sits). Steps whose
  control may not be pinned fall back (Settings: its dock icon, else Quick Settings; App Center:
  its dock icon, else the launcher). `DesktopWindowRpc.startWelcomeTour({auto?, resume?})`
  (everyday, "show me the welcome tour", "show me around") shows a step; `welcomeTourStep` and
  `endWelcomeTour` (agent: false) are the card's Next/Back and Skip/Done;
  `getWelcomeTourState` reads seen/completed/step/`canResume`. The last step offers three
  "Try asking the Assistant" chips; `welcomeTourAsk({chip})` (agent: false) takes only a chip
  id from `TOUR_CHIPS`, translates its question with `serverText`, ends the tour as completed,
  starts a new Assistant conversation and opens it (like App Center's fix-with-the-Assistant).
  The card has a × (skip) on every step, Skip/Back/Next, progress dots and an `aria-label`ed
  "Step n of m", `aria-labelledby`/`aria-describedby` on title and caption, arrow keys
  (mirrored in RTL), Enter and Escape, focuses Next, slides in unless Reduce motion is on, and
  takes its colours from the theme tokens; it shows even when "Show what the Assistant does"
  is off. Only the card is an input region, so the rest of the screen keeps working. State is
  per user in the app state for `org.appmage.WelcomeTour` (`helpers/app-state-store.js`):
  `inProgress` + `step` on every shown step, `seenVersion`, `completed`, `lastStep` on the end.
  The system overlay asks `startWelcomeTour({auto: true})` 4 s after it starts, except on a
  phone-sized screen (< 600 px); the server starts it only when it has not been seen and no
  remote session is live (`RemoteSessionService.listActive`), and at the saved step when a
  logout cut it short. The greeter has no system overlay, so it never shows there. Settings >
  About has "Take the tour" and, after a skip part way, "Continue the tour". Bump
  `TOUR_VERSION` to show a changed tour once more. Practice it follows: GNOME 40 stopped
  forcing GNOME Tour and offers it from a first-run dialog; product-tour guidance keeps tours
  to about five steps, always skippable, and anchored to the real control.
- **Limits.** Main display only; a settings row is outlined only when Settings already shows
  its panel.

### Welcome tour v2: Spark hosts it, the person does each step (review 2026-12-17)

A test on an installed system found: the card's × did nothing, the card was small, and the
outline on the panel went unnoticed. The tour becomes something the person does, hosted by
Spark (the desktop avatar), in under two minutes, every step skippable.

**Why the × failed.** The system overlay registers its input regions in its own CSS pixels;
the native input region is in logical pixels. On a fractionally scaled output (125%: 1 logical
px = 1.18 CSS px) the region drifted down and left of the card, so the card's top row (the ×)
took no clicks while Next/Back at its bottom still did. `OverlayInteractionRegionManager`
converts every region to logical pixels (`setOverlayRegionScale`, from the overlay's measured
`cssPerLogical`), the card re-registers once its slide-in has settled, and a closed card
releases its region (`releaseOverlayRegion`) instead of leaving an invisible rectangle.

**What every step has.** A larger card (scales with the screen, fits 1280×720, narrow layout
under 600 px), progress dots and "n of m", Back/Next/Skip and the × always reachable. The
spot it points at: the workarea dims (click-through; the panel is a separate surface, so it
stays bright), an animated arrow in the Studio highlight style (curved stroke with a glow, a
chevron head, a dotted trail, a gentle nudge toward the target) runs from the card to the
control, and the panel's own ring around the control pulses wider. The panel reports the
control's rectangle in output pixels over the shared `localStorage` bus
(`os-tour-target`), so the arrow lands on the real control wherever the panel sits. Reduce
motion: the arrow and ring are drawn still, no flight or nudge. RTL: the card mirrors; the
arrow follows screen geometry.

When the tour ends, by its last step, "Not now" or the cross, Spark goes back to where it stood before. It
would otherwise stay in the middle and take the clicks of the windows that open there. Somebody who moved
Spark meanwhile keeps the place they chose.

**Steps** (Spark's line is the step's translated caption; "does" is what the person does):

| # | Spark says / does | The person does | Advances on |
|---|---|---|---|
| 1 Welcome | Appears beside the card and waves: "Hi, I'm Spark. Let me show you around; it takes about a minute." | Show me around / Not now | the button |
| 2 Launcher | Points at the launcher; caption as today | clicks the launcher (or presses Super) | the real click (✓ "That's it"), or Next |
| 3 Dock and tray | Points at the dock | clicks any dock icon | the real click, or Next |
| 4 Quick Settings | Points at it | opens Quick Settings | the real click, or Next |
| 5 The Assistant | Points at the Assistant button | clicks it | the real click, or Next |
| 6 Wake word (only when it is off and readiness says voice works) | "You can also call me hands-free: say 'Hey AppMage'. Listening for those words stays on this computer; nothing is sent until you say them." | Turn on (the same `WakeWordRpc.setEnabled` as the panel's Assistant menu) / Not now, then says "Hey AppMage" | "Heard you" when the wake word fires, or Next |
| 7 Settings and account | Points at Settings | Next | Next |
| 8 Get more apps | Points at App Center; offers the three "Try asking" chips | a chip or Done | the button |

**Voice and fallbacks** (never silent, first-run spec §1 "no silent substitutes"): the card
always says which mode it is in, before any sound plays, with a Mute / "Read instead" switch
that is remembered for the tour.

- Spark on, `AssistantReadiness.voice` true, language with a voice (English, Spanish):
  Spark speaks each caption (the avatar's own speech, through the AppMage Account or the
  person's Deepgram) and points; the card shows the caption as text too.
- Voice not ready (signed out, offline, network sign-in, allowance used up): the card shows
  one plain line for a newcomer, chosen from readiness's action (the step's `voice.why`):
  signed out "Sign in to your AppMage Account to hear Spark. For now I'll show the steps as
  text."; offline "You're offline, so Spark can't speak yet. …"; anything else "Spark can't
  speak right now, so the tour is text only." No provider names: a provider of one's own is
  a Settings matter, not the welcome's (review 2026-12-17). Spark still appears and
  points, silently.
- Hindi, Tamil, Arabic: "Spoken narration isn't available in your language yet." Text tour.
- Spark off: card, arrow and spotlight only; one line says Spark can be turned on in
  Settings › Assistant. The tour never turns Spark on by itself.
- No microphone, or the microphone muted, on the wake-word step: one plain sentence (no
  microphone found / the microphone is muted, unmute it in Quick Settings); Turn on stays off.
- The wake-word step is left out when the wake word is already on or readiness says voice
  does not work.
- Where Spark stands: in clear space beside the card or below/beside the target, never over
  an open window's content (the compositor state's windows on this workspace) and never on the
  card or the target. When a maximized window leaves no clear space, Spark stays beside the
  card (review 2026-12-17: Spark stood on the installer's text).

