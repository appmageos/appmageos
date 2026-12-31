---
schemaVersion: 1
id: architecture/design/ui/level-keys-and-display
title: The level keys and their display
description: What the volume, mute, microphone and brightness keys of a keyboard do, on which monitor, on the lock screen, and the small display that says the new level.
guide: architecture
version: 0.1.0
created: 2026-12-25T00:00:00.000Z
updated: 2026-12-25T00:00:00.000Z
tags: [keyboard, shortcuts, brightness, volume, microphone, overlay]
links:
  - architecture/design/ui/monitors
last_updated: 2026-12-25
maturity: implemented
---

# The level keys and their display

Requirement: the brightness keys of a laptop change the brightness of its screen, like the volume keys change the
loudness. A key press shows the new level for a moment. The microphone key switches the microphone off and on.

## The keys

| Key | Does | Held |
|---|---|---|
| `KEY_VOLUMEUP`, `KEY_VOLUMEDOWN` | 5 % louder or quieter, 150 % at most | repeats |
| `KEY_MUTE` | sound off or on | |
| `KEY_MICMUTE` | microphone off or on | |
| `KEY_BRIGHTNESSUP`, `KEY_BRIGHTNESSDOWN` | 5 % brighter or darker | repeats |

- They are ordinary shortcuts: in `wayfire.ini`, in Settings › Keyboard Shortcuts and on the shortcut sheet. A
  `wayfire.ini` from before gets the missing ones at the next sign-in (`CAPTURE_BINDINGS`); a key that a person uses
  for something else keeps that.
- They also work on the lock screen (`SessionLock.js`). Nothing is drawn there. The microphone key only switches the
  microphone off there, never on, however often it is pressed: nobody can open the microphone of a locked computer or
  lift the mute of a running call. A lock state that can't be read counts as locked.
- Nothing makes the computer's own screen darker than 5 %: not the keys, not the slider in Quick Settings, not the
  Assistant (`DARKEST` in `desktop/ScreenBrightness.js`). On many laptops 0 is black, and nobody finds the slider then.
- `DesktopShortcutService` hands them to `desktop/LevelKeys.js`. Presses that come while a change is under way are
  added up and done in one step, so a slow monitor doesn't run on after the key is let go.

## Which screen gets brighter

- The computer's own screen, when it is on. Quick Settings, the Assistant and the keys set it the
  same way (`desktop/ScreenBrightness.js`): through logind, which takes it only from the account that is at the screen.
  Only a real screen backlight counts.
- With only outside monitors on, for example with the lid closed: the monitor in use, over its cable
  ([Monitors](monitors.md), "Picture settings").
- A monitor that can't be set from the computer changes nothing, and the display says so.
- The keys never make a screen darker than 5 %. A screen that was made darker than that elsewhere stays as it is.

## The small display

Addition: before 0.4 the volume keys showed nothing but the panel's icon, so all of these keys got one display.

- One `LevelDisplay` in the system overlay: a sign, a bar and the number, or a sentence. It takes no keyboard and no
  pointer, and goes away after 1.5 seconds. A held key updates it.
- It is on the monitor in use. An open menu or panel keeps the overlay where it is.
- It is drawn from the event `system-controls-changed` with `level`: `{ kind, percent, muted, unavailable, output }`. The
  level is changed first and shown after; the display never delays a key.
- A screen reader hears the last level of a held key once (`role="status"`). Reduced motion removes the fading.

## During a call

Requirement: sound off and microphone off are two separate things. While the microphone is off, a call sends silence,
and the call and the small display say the same; pressing the key again brings the voice back.

- `helpers/sound-switches.js` is the one place that follows the computer's two switches, whatever turned them: a key,
  Quick Settings, Settings, another program or another device. The Assistant's conversation (`PipeWireVoiceSession`)
  and phone calls (`VoipService`) use it.
- The Assistant's conversation passes nothing on to speech recognition while the microphone is off. The phone engine
  switches off the microphone of every connected or held call as well (`appmage_mute <call-id> on`), so silence
  doesn't depend on the sound server alone. The Assistant's own voice on a phone call doesn't come from the microphone
  and is still heard.
- A call says "Microphone off" only when the engine answered so for that very call. Without an answer it says that it
  isn't known whether the other side hears the person.
- A call can also be muted in its own window; that is for this call alone and leaves the computer's switch as it is. Turning the microphone on there
  switches on the computer's microphone too, because the button would do nothing otherwise.
- The call window, the Phone app and the Assistant's pill say "Microphone off" and, separately, "Sound is off".
- Addition: a call muted in its window stays muted at the first press of the key, which switches the computer's
  microphone off; the second press switches everything on. No single press opens a microphone the display calls off.
- Typing to the Assistant pauses its microphone. That never changes the computer's switch.

## Not covered

The airplane mode key and the keys for the keyboard's light have no binding. The Linux kernel or the computer's
firmware may handle them.
