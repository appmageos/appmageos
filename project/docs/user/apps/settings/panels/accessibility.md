---
title: Accessibility Settings
description: Screen reader, magnifier, colour filters, a bigger pointer, live captions, and controlling the computer by voice.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-07
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/accessibility.md by just agent-catalogue. Edit that source, not this publication input. -->


# Accessibility Settings

Screen reader, magnifier, colour filters, a bigger pointer, live captions, and controlling the computer by voice.

## Open Accessibility Settings

Open **Settings → Accessibility**, or ask the Assistant ("open accessibility settings").

## Seeing

| Setting | What it does | Default |
|---|---|---|
| **Screen reader** | Reads out what is on the screen and what you move to with the keyboard, using the Orca screen reader. | Off |
| **Magnifier** | Enlarges the screen around the pointer. | Off |
| **Zoom level** | How far the magnifier zooms in, from 2× to 8×. | 2× |
| **Magnifier follows** | **The pointer**: the view moves with the mouse. **The pointer and keyboard focus**: when you switch to a window with the keyboard (for example <kbd>Alt</kbd> + <kbd>Tab</kbd>, or a window that opens), the view jumps to the middle of that window and stays there until you move the mouse. While you type in an AppMageOS app, the view keeps the text cursor in the middle too. Clicking a window does not move the view. | The pointer |
| **Magnifier view** | **Whole screen**: the enlarged area fills the screen. **Lens around the pointer**: the screen stays as it is and a square with a yellow border, centred on the pointer, shows the enlarged area. | Whole screen |
| **Lens size** | How big the lens is, from 200 to 800 pixels on each side. Shown when the view is a lens. | 400 |
| **Colour filter** | Changes the colours of everything on screen: greyscale, inverted, greyscale inverted, or a correction for red–green (protanopia, deuteranopia) or blue–yellow (tritanopia) colour blindness. | None |
| **Pointer size** | Normal, large, larger or largest. The desktop and AppMageOS apps change at once. Some other apps (older GTK, Qt or Windows apps) pick up the new size when they next open. | Normal |

The magnifier also works from the keyboard, even when it is switched off in Settings:

| Keys | Action |
|---|---|
| <kbd>Super</kbd> + <kbd>Alt</kbd> + <kbd>=</kbd> | Zoom in |
| <kbd>Super</kbd> + <kbd>Alt</kbd> + <kbd>-</kbd> | Zoom out |
| <kbd>Super</kbd> + <kbd>Alt</kbd> + <kbd>0</kbd> | Back to normal size |
| <kbd>Super</kbd> + <kbd>Alt</kbd> + scroll | Zoom in or out |

For high contrast and reduced motion, use **Settings → Appearance**. To make everything bigger, change the scale in **Settings → Display**.

## Hearing: live captions

**Live captions** turns speech into text on screen, near the bottom, over every window. Choose
what it listens to:

- **This computer's sound**: videos, calls and anything else playing. This does not use the
  microphone.
- **The microphone**: people speaking in the room. The microphone-in-use indicator in the panel
  shows while captions listen to it.

While captions are on, a badge above the text reads **Live captions · listening to …**, so you
always know audio is being turned into text. Turn captions off and the recording stops at once.

Live captions use the same speech-to-text service as the Assistant's voice, so they need an
online speech account (set up in **Settings → Online Accounts**). Audio is sent to that service
only while sound is playing or someone is speaking; silence is not sent. Nothing is saved.

## Controlling the computer by voice

The **Assistant** is the voice control for AppMageOS. Press <kbd>Super</kbd> + <kbd>A</kbd> or
say the wake word (set in **Settings → AI Agent**) and say what you want. It can do what you
could do with the mouse and keyboard, for example:

- "turn on the magnifier", "zoom in more", "turn off the magnifier"
- "use a magnifying glass", "make the lens bigger", "zoom the whole screen",
  "make the magnifier follow the keyboard", "make the magnifier follow where I type"
- "make the cursor bigger", "use the largest pointer"
- "turn on the colour filter for red-green colour blindness", "make the screen greyscale",
  "turn off colour filters"
- "turn on live captions", "caption the microphone", "turn off live captions"
- "turn on the screen reader", "turn off the screen reader"
- "turn off the animations", "the movement on screen makes me dizzy" (Reduce motion, in
  **Settings → Appearance**)
- "open Files", "move this window to the left", "switch to workspace 2", "close this window"
- "read me my latest email", "what's on my calendar today"

Every accessibility setting on this page can be changed this way, and the Assistant shows what
it changed and lets you undo it.

## Screen reader

Turn on **Screen reader** in **Settings → Accessibility**, press <kbd>Super</kbd> + <kbd>Alt</kbd> +
<kbd>S</kbd>, or ask the Assistant ("turn on the screen reader"). The same keys or words turn it
off. It says "Screen reader on" when it starts.

The screen reader is Orca. It reads the desktop, the panel, Settings and every first-party app:
buttons, fields, lists and headings have names it can read, and controls that only show an icon
are named after what they do. Orca's own keys work as usual; press <kbd>Insert</kbd> + <kbd>H</kbd>
for its help. Speech uses the built-in eSpeak voice and works offline. A braille display is
supported through Orca.

The screen reader stays on after you log out and back in, until you turn it off.
