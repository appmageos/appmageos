---
title: Keyboard Layouts
description: Several keyboard layouts for one person, how they are switched and shown, and why a Latin one is always reachable.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Keyboard Layouts

A person can type with two or more keyboard layouts (English with Tamil, Hindi,
Arabic or Russian), switch with a key or by clicking an indicator, and is never
locked out by the layout: wherever a name or a password is asked for, the active
layout is visible and can be changed, and one that types a to z is in the list.

## 1. The rule for every list

`/usr/lib/appmage/appmage_keyboard.py` holds it, for the settings, the login
screen, a new session and the installed system alike:

- One to four layouts (what an xkb keymap can hold), each with its variant.
- When none of them types every letter a to z, `us` is added at the end. The
  order, so also the first and active layout, stays. libxkbcommon is asked, the
  library the compositor uses; there is no list of "Latin layouts" to maintain.
- With two or more there is a switch key, an xkb option: `grp:win_space_toggle`
  (Super+Space, the default), `grp:alt_shift_toggle`, `grp:ctrl_shift_toggle` or
  `grp:caps_toggle`. With `win_space_toggle` xkb gives the space bar other
  levels, so a layout that types more than spaces there (Persian: Shift+Space is
  the zero-width non-joiner) would lose them. There Alt+Shift is the default.
- Other xkb options, and a `grp:` option written by hand, are kept.

## 2. Where it is stored and applied

| Where | What |
| --- | --- |
| `~/.config/wayfire.ini` `[input]` | `xkb_layout`, `xkb_variant`, `xkb_options`: what is used. Wayfire reads a change at once; no new login. |
| Settings group `keyboard-layout` | `{ layout, variant, layouts, switchKey }`; `layout` and `variant` are the first of `layouts`. A save with another `layout` alone is one picked layout (the installer). |
| `/etc/vconsole.conf` | The computer's layouts (localed), for the login screen and new people. |

`appmage-compositor-prepare` completes a person's list before Wayfire starts. A
list with a Latin layout is not changed, so existing accounts keep their
keyboard; one without gets `us` after their own.

The login screen starts with the Latin layout first, because names and passwords
are typed there. "More keyboard layouts…" in its menu gives the compositor
another list until somebody signs in, for a person whose keyboard is not the
computer's.

## 3. The active layout

xkb keeps the active layout per keyboard, and a laptop has several (volume keys,
power button, a USB keyboard). Wayfire's own `wayfire/set-keyboard-state` changes
the one used last, and Wayfire goes back to the first layout on every keyboard
whenever it reads its configuration, so any saved setting would change what a
person types with. The `appmage-remote` plugin (`src/keyboard/`) therefore:

- keeps every keyboard with the session's layouts on the same one, also one
  plugged in later;
- keeps the active layout, by name, when the configuration is read again;
- leaves a program's keyboard (remote control) alone;
- answers `appmage/keyboard-state`, `appmage/set-keyboard-layout` and
  `appmage/keyboard-configure`, and sends `appmage/keyboard-layout#`.

The keys are xkb's own; nothing here translates a key that is typed.

`OSConfigurationRpc.getActiveKeyboard` and `switchKeyboardLayout` pass this on,
and `keyboard-layout-changed` tells the pages. `KeyboardLayoutButton` (app-sdk)
is the one indicator: the panel, the login and lock screens, the keyring prompt
and the installer's account step use it. The shell's trusted password dialog has
no page of the OS behind it and asks the compositor itself
(`shell/src/keyboard_layout.rs`). With a compositor from before an update the
indicator is hidden, and typing is as before.

## 4. Shortcuts

Wayfire's bindings are key codes, so they do not depend on the layout. In our
pages, a key pressed with Ctrl, Alt or Super in a layout without a to z gets the
letter it has on the person's Latin layout before any handler sees it
(`client/core/LatinShortcutKeys.js`). `event.code` stays as it is.

Shortcuts are stored as physical keys and named by what is printed on them. The
compositor's `latinKeys` lists the letter and sign keys of the person's first
Latin layout that differ from a US keyboard (`{ KeyQ: "a", Semicolon: "m" }` on
a French one). `client/core/ShortcutKeys.js` takes that map as `letters` when it
writes a name and when it reads one back; a name that is on no key without
Shift, or on two, is refused. The digit row keeps its digits. Apps look for the
letter M for their menu, so its default is the key that has M.

## 5. Limits

- The recovery key prompt at startup always uses the English (US) keyboard and
  says so. It runs from the one signed startup image all computers share. The
  key's letters are in the same place on QWERTY, QWERTZ and AZERTY keyboards.
- Remote control types with its own US layout.
