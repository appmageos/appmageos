---
title: Sound Settings
description: Volume, the speaker and microphone in use, system sounds, and tests for both.
guide: user
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/audio.md by just agent-catalogue. Edit that source, not this publication input. -->


# Sound Settings

Volume, the speaker and microphone in use, system sounds, and tests for both.

## Open Sound settings

Open **Settings → Sound**.

## Devices and volume

- **Output Volume** and **Output Device**: how loud, and which speaker or headset plays.
- **Input Volume** and **Input Device**: the microphone and how sensitive it is.
- The speaker and microphone buttons mute and unmute.

Every device keeps its own volume: choosing another one changes no volume. A change is saved when the
sound system has taken it over; if it has not, the page says so and shows what is in use.

## Sound categories

**Sound Categories & Volumes** sets how loud media, notifications, calls and the Assistant's voice are,
each on its own. Quick Settings shows the same four volumes.

## Tests

- **Speaker Test** plays a tone on the left or the right speaker.
- **Microphone Test** shows how loud the microphone hears you. It stops when you leave the page.

If a test can't start, or the sound is muted, the page says so.

## System sounds

**Settings → Sound → System sounds** decides which events make a sound. The sounds come from
your desktop style; an event the style has no sound for uses the AppMage set.

- **Notification and Assistant sounds** (on by default): new messages, the Assistant starting to
  listen, the camera shutter, a screenshot. A focus mode still keeps quiet apps silent.
- **Feedback sounds** (off by default): signing in and out, changing the volume, and a device or the charger being plugged in or out.
- **Reduce sounds**: only calls and urgent alerts (a low battery, an urgent notification) make a
  sound.

The play button next to a switch plays a sample, even while that switch is off. The volume of
system sounds is the **Notifications & Ring** volume, and calls use **Calls & Communication**.
The Assistant changes the same switches when asked ("turn off notification sounds").

The phone ringtone is chosen per account in **Settings → Phone**: **The style's ringtone**
follows the desktop style, or pick Classic, Pulse or Chime.
