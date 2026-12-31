---
title: Lock Screen & Session Control
description: Screen locking, logging out, switching user sessions, and shutting down.
guide: user
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Lock Screen & Session Control

Screen locking, logging out, switching user sessions, and shutting down.



## Open Session Controls

- Press `Super + L` to lock the screen immediately.
- In the Terminal, `loginctl lock-session` locks it too. `loginctl unlock-session` does nothing: only your password
  opens the screen.
- Click the Power icon in Quick Settings or top panel.

## Using Lock Screen & Session Menu

### Lock Screen
Displays active user avatar, clock, and password entry field. Prevents unauthorized desktop access while preserving running applications and open windows in the background.

The power button on the lock screen suspends the computer, signs you out so that someone else can sign in, restarts or
shuts down. Except for Suspend this works only when nothing is unsaved or running; otherwise the lock screen asks to
unlock first. An administrator can switch it off in **Settings > Login Screen**.

### Session Menu Options
- **Lock**: Engage lock screen.
- **Wi-Fi on the sign-in screen**: the network button lists the networks and switches Wi-Fi on or off. When that
  fails, the list says so.
- **Log Out**: Terminate current user session and return to `OsLoginShell`.
- **Restart**: Safely reboot system hardware.
- **Power Off**: Safely shut down system hardware.

When something of yours is unsaved or still running, you are asked first. **Another person** may be signed in too, for
example in a remote session. If they have unsaved or unfinished work, Restart and Power Off say so, without telling you
who it is or what they are working on. You can still go on; their unsaved work is then lost.

The computer knows only what apps report. Work in a Linux or Windows program, or in an app that doesn't report it, isn't
noticed, and work that began in the last second may be missed. The login screen doesn't show this warning.

