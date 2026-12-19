---
title: Audio & Sound Settings
description: PipeWire volume controls, input/output device selection, and audio stream routing.
guide: user
version: 0.1.0
last_updated: 2026-12-16
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/audio.md by just agent-catalogue. Edit that source, not this publication input. -->


# Audio & Sound Settings

PipeWire volume controls, input/output device selection, and audio stream routing.



## Open Audio Settings

Open **Settings → Audio**.

## PipeWire Audio Controls

- **Output Devices**: Select active playback device (Headphones, Speakers, HDMI Audio).
- **Input Devices**: Select active microphone device and adjust input gain levels.
- **Application Volume Mix**: Adjust volume levels independently for individual running media apps.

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
