---
title: Power Settings
description: Power mode, when the screen turns off and locks, automatic suspend, the lid and power button, battery options and remote sessions.
guide: user
category: settings
version: 0.3.0
last_updated: 2026-12-16
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/power.md by just agent-catalogue. Edit that source, not this publication input. -->


# Power Settings

Open **Settings → System → Power**, or ask the Assistant ("turn the screen off after 10 minutes").
Every change applies at once and stays after a restart. Rows for a lid, a battery or screen
dimming only appear on a computer that has them.

## Power mode

**Performance**, **Balanced** or **Power saver**. A mode your computer doesn't offer is greyed out.
If the computer is limiting performance (it is hot, or on your lap), the panel says so.
The same switch is in Quick Settings.

## Battery

- **Show the battery percentage in the panel** next to the battery icon.
- **Warn when the battery is low**: a notification at 10% and again at 5%.
- **Switch to Power saver when the battery is low**: at 20%. Your previous mode comes back
  when you plug in.

## Screen

- **Turn the screen off after** a number of idle minutes, or never. A full-screen video keeps
  the screen on.
- **Dim the screen before it turns off** (screens with adjustable brightness).
- **Lock when the screen turns off**. This also locks before the computer suspends, even when the screen never turns off.

## Automatic suspend

Suspend after a number of idle minutes, set separately **on battery** and **plugged in**
(off by default when plugged in). Suspend waits while a remote session keeps the computer
awake, or while another program asks it to.

## Lid and power button

- **When the lid is closed**: Suspend, Lock the screen, or Do nothing, separately on battery
  and plugged in. With an external screen connected (docked), closing the lid does nothing.
- **When the power button is pressed**: Ask what to do (opens the power menu), Suspend,
  Shut down, or Do nothing. Holding the button down still forces the computer off.

## Suspend and remote sessions

- **Allow suspend**: on by default on a real computer, off on a virtual machine or a computer
  with no display, because nothing could wake those. When it is off, Suspend disappears from
  the power menus, the Assistant can't suspend, and the computer never suspends when idle.
  **Use the default** goes back to the automatic choice.
- **Keep this computer awake while a remote session is connected** (on by default). A computer
  that is asleep can't be reached from the portal: it stays asleep until someone wakes it at
  the machine. AppMageOS has no network wake.

If you choose Suspend while a remote session is connected (from the menu, the power button,
the lid or the Assistant), you are warned first and can still go ahead with **Suspend anyway**.

## For agents

`os-cfg power status`, `power mode <mode>`, `power set <setting> <value>` and `power suspend`
(the Assistant's `os power …` is the same command). Each setting is also `setting:power.<key>`
in the catalogue. Suspend is refused with `SUSPEND_NOT_ALLOWED` where Allow suspend is off, and
returns `REMOTE_SESSION_CONNECTED` while a remote session is connected: the person answers on
screen; never repeat it.
