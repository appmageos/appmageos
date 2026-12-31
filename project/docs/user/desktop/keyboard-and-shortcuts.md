---
title: Keyboard Shortcuts Reference
description: Complete reference table for AppMageOS global hotkeys and keyboard shortcuts.
guide: user
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Keyboard Shortcuts Reference

Complete reference table for AppMageOS global hotkeys and keyboard shortcuts.



## Global Keyboard Shortcuts Table

Below is the reference matrix for global keyboard shortcuts in AppMageOS:

| Shortcut | System Action |
|---|---|
| `Super` (press and release) or `Super + R` | Open the app launcher |
| `Super + W` | Open the workspace overview |
| `Super + /` | Show all keyboard shortcuts |
| `Alt + Tab` / `Alt + Shift + Tab` | Switch to the next / previous window |
| `Super + E` | Open Files |
| `Super + Enter` | Open the Terminal |
| `Super + A` | Open the Assistant |
| `Super + S` | Open quick settings |
| `Super + N` | Open notifications |
| `Super + P` | Choose how the displays are used, and presentation mode |
| `Super + Shift + D` | Open Phone |
| `Super + D` | Show the desktop |
| `Super + L` | Lock the screen |
| `Super + Shift + L` | Log out |
| `Super + Shift + S` | Take a screenshot |
| `Super + Shift + P` | Open Resources (the system monitor) |
| `Super + Alt + Left` / `Super + Alt + Right` | Go back / forward in the media that is playing |
| `Ctrl + Alt + Left / Right` | Switch to the workspace on the left / right |
| `Ctrl + Alt + 1` / `Ctrl + Alt + 2` | Go to workspace 1 / 2 |
| `Super + Left / Right` | Put the window on the left / right side; press again for another width |
| `Super + Shift + Left / Right / Up / Down` | Move the window to the monitor on that side |
| `Super + Up` | Maximize the focused window |
| `Super + Down` | Minimize the focused window |
| `Super + F` | Full screen |
| `Alt + Space` | Open the window menu |
| `Super + 1` ... `Super + 4` | Open the first ... fourth app in the dock |

These are the bindings in the desktop's `wayfire.ini` (a lone `Super` press is handled by the desktop's compositor plugin); a test keeps the shortcuts written in the guides equal to them.

## Volume, Microphone and Brightness Keys

The keys for louder, quieter, mute, microphone mute, brighter and darker on your keyboard work everywhere, also on the
lock screen. Hold a volume or brightness key to go on. A small display shows the new level for a moment.

- **Brightness** changes the screen of your laptop. While only outside monitors are on, for example with the lid closed,
  it changes the monitor you are using. Some monitors can't be changed from the computer; the display then says so.
- **Mute** switches the sound off, **microphone mute** the microphone. During a call the microphone key silences your
  voice, and the call shows it too; press the key again to go on talking.
  On the lock screen it only switches the microphone off; unlock the screen to switch it on again.
- The keys never turn a screen black: they stop at 5 %.
- On many laptops you hold `Fn` for these keys, or the other way round. That is a setting of the laptop itself.

## Several Keyboard Layouts

With two or more keyboard layouts (**Settings → Language & Region**), Super+Space goes to the next
one, or the key you picked there. The panel shows the active layout; a click on it does the same.
You can also ask the Assistant, for example "switch my keyboard to English" or "add a Tamil keyboard".
Shortcuts work in every layout, also in one without the letters a to z.

## The Shortcut Sheet

Press `Super + /` to see every shortcut that is set right now, grouped into apps, windows,
workspaces, sound and media, and system. It reads the same bindings the desktop uses, so a
shortcut you change in Settings shows up there straight away. Type to search; the arrow keys
move through the list; `Esc` clears the search, and a second `Esc` closes the sheet.

## Using Menus and Panels from the Keyboard

The app launcher, Quick Settings, notifications, the right-click menus and the shortcut sheet
all work without a mouse: `Tab` moves between controls, the arrow keys move within a list or
menu, `Enter` opens or chooses, and `Esc` closes. The focus ring only shows when you use the
keyboard.

## Customizing Hotkeys

Open **Settings → Keyboard Shortcuts**, select the keys next to an action and press the new ones. `Enter` saves them, `Esc` cancels. The new shortcut works at once and after every sign-in, and the old keys do nothing any more.

- **Keys that are taken:** Settings names what uses them before you can save. Change that shortcut first, or choose other keys. Keys for typing and selecting text, and the keys that switch your keyboard layout, cannot be used.
- **Keyboard layouts:** a shortcut belongs to the key itself, not to the letter on it. It stays on the same key when you switch to a Russian, Arabic or any other layout. It is named by what is printed on your own keyboard: on a French keyboard the key left of Z is shown as A. With a layout without the letters a to z, the names come from your first layout that has them.
- **Back to the default:** the arrow next to a changed shortcut resets that one, **Reset All to Defaults** resets them all.

You can also ask the Assistant: "open Files with Super + J".

